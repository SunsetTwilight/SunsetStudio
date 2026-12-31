// ============================================================
//  editor/src/app/EditorSmokeTest.cpp
//
//  --smoke-test の自動テスト。フロントエンドと同じ Bridge のメソッドを呼び、結果を終了コードで返す。
//  UI スレッドで動き、段階 (SmokeStage) を 1 つずつ進める。
// ============================================================
#include "EditorApp.h"

#include <fstream>
#include <iostream>
#include <sstream>
#include <process.h>   // _getpid

namespace Studio
{
	// 一時フォルダにテンプレートからプロジェクトを作る。できたら checkSmokeTest が続きを進める
	void EditorApp::startSmokeTest()
	{
		std::error_code ec;
		m_smoke.dir = std::filesystem::temp_directory_path() / ("sunset_editor_smoke_" + std::to_string(_getpid()));
		std::filesystem::remove_all(m_smoke.dir, ec);
		m_host.bridge().callLocal("project.create",
			{ { "location", pathToUtf8(m_smoke.dir) }, { "name", "Smoke" }, { "template", "deferred" }, { "remember", false } },
			[this](int status, const Json& r) {
				m_host.post([this, status, r] {
					if (status != 0) {
						log("error", "smoke", "テンプレートからプロジェクトを作れません: " + r.dump());
						m_smoke.projectFailed = true;
						return checkSmokeTest();
					}
					// テンプレートのシーンは地面と平行光源だけ (立方体なし)。
					// あとの確認は中央の立方体を使うので、既定のシーン (立方体 49 個 + 地面 + 平行光源) に置き換えて保存する
					if (m_scene.data.objects.size() != 2 || !m_scene.data.find("ground") || !m_scene.data.find("sun")) {
						log("error", "smoke", "テンプレートのシーンが地面と平行光源だけではありません");
						m_smoke.projectFailed = true;
						return checkSmokeTest();
					}
					m_host.bridge().callLocal("scene.set", { { "scene", sceneToJson(defaultScene()) }, { "label", "既定のシーン" } },
						[this](int s1, const Json& r1) {
							m_host.post([this, s1, r1] {
								if (s1 != 0) {
									log("error", "smoke", "scene.set (既定のシーン): " + r1.dump());
									m_smoke.projectFailed = true;
									return checkSmokeTest();
								}
								m_host.bridge().callLocal("scene.save", Json::object(), [this](int s2, const Json& r2) {
									m_host.post([this, s2, r2] {
										if (s2 != 0) {
											log("error", "smoke", "scene.save (既定のシーン): " + r2.dump());
											m_smoke.projectFailed = true;
										}
										m_smoke.sceneReady = true;
										checkSmokeTest();
									});
								});
							});
						});
				});
			});
	}

	void EditorApp::checkSmokeTest()
	{
		if (!m_options.smokeTest || m_smoke.stage == SmokeStage::Finished || !m_smoke.uiReady || !m_smoke.infoRequested || !m_smoke.engineDone) {
			return;
		}

		auto finish = [this](int code, const std::string& what) {
			m_smoke.stage = SmokeStage::Finished;
			const uint32_t problems = m_d3dProblems.load();
			if (code == 0 && problems > 0) {
				code = 5;
			}
			m_exitCode = code;
			std::cerr << "[SunsetEditor] smoke test: " << (code == 0 ? "OK" : what.empty() ? "D3D12 のエラー / 警告がある" : what)
			          << " (frames=" << m_smoke.framesDrawn << ", d3d12=" << problems << ")\n";
			// すでに UI スレッドのキューに積んだイベントを送ってから閉じる
			m_host.post([this] { m_host.terminate(); });
		};

		if (!m_smoke.engineOk) {
			return finish(4, "エンジンの初期化に失敗");
		}

		switch (m_smoke.stage) {
		case SmokeStage::WaitProject:
			if (m_smoke.projectFailed) {
				return finish(8, "テンプレートからプロジェクトを作って開けない");
			}
			if (!m_project || !m_smoke.sceneReady) {
				return;
			}
			m_smoke.stage = SmokeStage::WaitFrames;
			[[fallthrough]];
		case SmokeStage::WaitFrames:
			// ビューポートが描けるまで待つ
			if (m_smoke.framesDrawn < m_options.smokeFrames) {
				return;
			}
			// テンプレートのグラフが、エラーなく描けている (シェーダーのコンパイル、パイプライン、マテリアル、ライト)
			if (m_viewportErrors.load() > 0) {
				return finish(13, "テンプレートのプロジェクトの描画でエラーが出た (ログの viewport を見る)");
			}
			m_smoke.stage = SmokeStage::Inspector;
			runInspectorSelfCheck([this, finish](bool ok, const std::string& error) {
				// 返答は描画スレッドから届くので、UI スレッドで続ける
				m_host.post([this, finish, ok, error] {
					if (!ok) {
						return finish(6, "インスペクターの経路の確認に失敗: " + error);
					}
					m_smoke.stage = SmokeStage::Graph;
					runGraphSelfCheck([this, finish](bool ok2, const std::string& error2) {
						m_host.post([this, finish, ok2, error2] {
							if (!ok2) {
								return finish(7, "グラフの経路の確認に失敗: " + error2);
							}
							m_smoke.stage = SmokeStage::Viewer;
							m_smoke.viewerStart = std::chrono::steady_clock::now();
							// 中央の立方体のアルベド (0.92, 0.55, 0.30) を、画面の中央のテクセルで読む
							m_host.bridge().callLocal("viewer.set",
								{ { "enabled", true }, { "resource", "gbAlbedo" }, { "pin", nullptr } }, [](int, const Json&) {});
							checkSmokeTest();
						});
					});
				});
			});
			return;
		case SmokeStage::Viewer:
		{
			// pin を画面の中央にする (テクスチャの大きさ = ビューポートの大きさ)
			if (!m_smoke.viewerPinned) {
				m_smoke.viewerPinned = true;
				const int cx = static_cast<int>(m_viewport.width() / 2), cy = static_cast<int>(m_viewport.height() / 2);
				m_host.bridge().callLocal("viewer.set", { { "pin", { cx, cy } } }, [](int, const Json&) {});
				return;
			}
			Json pixel;
			{
				std::lock_guard lock(m_viewerMutex);
				pixel = m_viewerPixel;
			}
			const auto elapsed = std::chrono::steady_clock::now() - m_smoke.viewerStart;
			if (pixel.contains("pixel") && pixel["pixel"]["resource"] == "gbAlbedo") {
				const auto& v = pixel["pixel"]["value"];
				const bool ok = std::fabs(v[0].get<float>() - 0.92f) < 0.02f && std::fabs(v[1].get<float>() - 0.55f) < 0.02f
				             && std::fabs(v[2].get<float>() - 0.30f) < 0.02f;
				if (!ok) {
					return finish(9, "リソースビューアーのピクセルの値が違う: " + pixel.dump());
				}
				log("info", "smoke", "viewer: gbAlbedo の中央のピクセル " + v.dump());
				m_host.bridge().callLocal("viewer.set", { { "resource", "depth" }, { "depthLinear", true }, { "rangeMax", 50.0f } },
					[this](int, const Json&) {
						m_host.post([this] {
							m_host.bridge().callLocal("viewer.set", { { "enabled", false }, { "pin", nullptr } }, [](int, const Json&) {});
						});
					});
				m_smoke.stage       = SmokeStage::Windows;
				m_smoke.windowStep  = 0;
				m_smoke.windowStart = std::chrono::steady_clock::now();
				return checkSmokeTest();
			}
			if (elapsed > std::chrono::seconds(15)) {
				return finish(9, "リソースビューアーのピクセルの値が届かない: " + pixel.dump() + " ");
			}
			return;
		}
		case SmokeStage::Windows:
		{
			// 別ウィンドウ: gbAlbedo のプレビューを開き、ビューポートを別ウィンドウにして描けること、戻せることを確かめる
			if (std::chrono::steady_clock::now() - m_smoke.windowStart > std::chrono::seconds(20)) {
				return finish(10, "別ウィンドウの確認が終わらない (step " + std::to_string(m_smoke.windowStep) + ")");
			}
			switch (m_smoke.windowStep) {
			case 0:
				m_smoke.windowStep = 1;
				m_host.bridge().callLocal("preview.open", { { "resource", "gbAlbedo" } }, [this, finish](int status, const Json& r) {
					m_host.post([this, finish, status, r] {
						if (status != 0) {
							return finish(10, "preview.open: " + r.dump());
						}
						// タブのプレビュー (メインのウィンドウの子) も、決まった矩形に開く
						m_host.bridge().callLocal("preview.open", { { "resource", "depth" }, { "mode", "panel" }, { "depthLinear", true }, { "rangeMax", 50.0f } },
							[this, finish](int status2, const Json& r2) {
								m_host.post([this, finish, status2, r2] {
									if (status2 != 0) {
										return finish(10, "preview.open (panel): " + r2.dump());
									}
									m_host.bridge().callLocal("preview.setRect",
										{ { "id", r2.at("id") }, { "x", 0 }, { "y", 0 }, { "width", 240 }, { "height", 160 }, { "dpr", 1.0 } },
										[this, finish](int status3, const Json& r3) {
											m_host.post([this, finish, status3, r3] {
												if (status3 != 0) {
													return finish(10, "preview.setRect: " + r3.dump());
												}
												m_smoke.windowStep = 2;
											});
										});
								});
							});
					});
				});
				return;
			case 2:
			{
				// 2 つのプレビューが描けた (表示できない理由が空) ことが描画スレッドから届くまで待つ
				size_t known = 0;
				for (const auto& e : m_windows.previews) {
					if (e.statusKnown) {
						if (!e.status.empty()) {
							return finish(10, "プレビューを表示できない: " + e.settings.resource + ": " + e.status);
						}
						++known;
					}
				}
				if (known < 2) {
					return;
				}
				log("info", "smoke", "preview: gbAlbedo を別ウィンドウに、depth をタブに表示");
				m_smoke.windowStep = 3;
				floatViewport(true, -1, -1, [this, finish](bool ok, const std::string& error) {
					if (!ok) {
						return finish(10, "ビューポートを別ウィンドウにできない: " + error);
					}
					m_smoke.frameMark  = m_smoke.framesDrawn;
					m_smoke.windowStep = 4;
				});
				return;
			}
			case 4:
				if (m_smoke.framesDrawn < m_smoke.frameMark + 10) {
					return;
				}
				log("info", "smoke", "viewport: 別ウィンドウで描画");
				m_smoke.windowStep = 5;
				floatViewport(false, -1, -1, [this, finish](bool ok, const std::string& error) {
					if (!ok) {
						return finish(10, "ビューポートを戻せない: " + error);
					}
					closeAllPreviews();
					m_smoke.windowStep = 6;
				});
				return;
			case 6:
				if (!m_windows.previews.empty()) {
					return;
				}
				m_smoke.stage = SmokeStage::Shader;
				runShaderSelfCheck([this, finish](bool ok, const std::string& error) {
					m_host.post([this, finish, ok, error] {
						if (!ok) {
							return finish(11, "シェーダー編集の経路の確認に失敗: " + error);
						}
						m_smoke.stage     = SmokeStage::WaitAfter;
						m_smoke.frameMark = m_smoke.framesDrawn;
					});
				});
				return;
			default:
				return;
			}
		}
		case SmokeStage::WaitAfter:
			// パイプラインとグラフを作り直したあとも描けていること
			if (m_smoke.framesDrawn < m_smoke.frameMark + 20) {
				return;
			}
			// 空のテンプレートからも作って開けること (背景だけのグラフ、空のシーン)
			m_smoke.stage     = SmokeStage::EmptyProject;
			m_smoke.errorMark = m_viewportErrors.load();
			m_host.bridge().callLocal("project.create",
				{ { "location", pathToUtf8(m_smoke.dir) }, { "name", "SmokeEmpty" }, { "template", "empty" }, { "remember", false } },
				[this, finish](int status, const Json& r) {
					m_host.post([this, finish, status, r] {
						if (status != 0) {
							return finish(14, "空のテンプレートからプロジェクトを作って開けない: " + r.dump());
						}
						m_smoke.stage     = SmokeStage::EmptyFrames;
						m_smoke.frameMark = m_smoke.framesDrawn;
					});
				});
			return;
		case SmokeStage::EmptyFrames:
			if (m_smoke.framesDrawn < m_smoke.frameMark + 20) {
				return;
			}
			if (m_viewportErrors.load() != m_smoke.errorMark) {
				return finish(14, "空のプロジェクトの描画でエラーが出た (ログの viewport を見る)");
			}
			if (!m_scene.error.empty() || !m_scene.data.objects.empty()) {
				return finish(14, "空のプロジェクトのシーンが空でない: " + m_scene.error);
			}
			log("info", "smoke", "project.create: 空のテンプレートから作って開き、エラーなく描けた");
			finish(0, "");
			return;
		default:
			return;
		}
	}

	// ファイルを順に shader.compile し、最初の失敗で止める (スモークテストの空のプロジェクトの段階)
	void EditorApp::compileSmokeShaders(std::vector<std::string> paths, std::function<void(bool ok, const std::string& error)> done)
	{
		if (paths.empty()) {
			return done(true, "");
		}
		const std::string path = paths.front();
		paths.erase(paths.begin());
		m_host.bridge().callLocal("shader.compile", { { "path", path } }, [this, paths, path, done](int s, const Json& r) {
			if (s != 0 || !r.value("ok", false)) {
				return done(false, path + ": " + (s != 0 ? r.dump() : r.value("messages", std::string())));
			}
			m_host.post([this, paths, done] { compileSmokeShaders(paths, done); });
		});
	}

	// シェーダー編集の経路を、フロントエンドと同じ Bridge のメソッドで呼ぶ
	//   1. asset.read で composite.ps.hlsl を読み、shader.compile が通ってリフレクション (t0 gScene) が返る
	//   2. 壊した内容 (保存しない) はエラーになり、メッセージに行番号が付く。ログには出さない
	//   3. テンプレートのシェーダーとパイプラインを作り、コンパイルが通る
	void EditorApp::runShaderSelfCheck(std::function<void(bool ok, const std::string& error)> done)
	{
		Bridge& b = m_host.bridge();
		b.callLocal("asset.read", { { "path", "shaders/composite.ps.hlsl" } }, [this, done](int s1, const Json& r1) {
			if (s1 != 0) {
				return done(false, "asset.read: " + r1.dump());
			}
			const std::string text = r1.at("text").get<std::string>();
			m_host.bridge().callLocal("shader.compile", { { "path", "shaders/composite.ps.hlsl" } }, [this, done, text](int s2, const Json& r2) {
				bool hasScene = false;
				if (s2 == 0 && r2.contains("reflection")) {
					for (const auto& bnd : r2["reflection"]["bindings"]) {
						hasScene = hasScene || bnd.value("name", std::string()) == "gScene";
					}
				}
				if (s2 != 0 || !r2.value("ok", false) || !hasScene) {
					return done(false, "shader.compile (正しい内容): " + r2.dump().substr(0, 400));
				}
				const std::string broken = text + "\nfloat4 broken( { return 0 }\n";
				m_host.bridge().callLocal("shader.compile", { { "path", "shaders/composite.ps.hlsl" }, { "text", broken } },
					[this, done](int s3, const Json& r3) {
						const std::string msg = r3.value("messages", std::string());
						if (s3 != 0 || r3.value("ok", true) || msg.find("composite.ps.hlsl") == std::string::npos) {
							return done(false, "shader.compile (壊した内容): " + r3.dump().substr(0, 400));
						}
						log("info", "smoke", "shader.compile: 正しい内容は通り、壊した内容はエラー");
						m_host.post([this, done] {
							const std::string ps = "shaders/smoke_new.ps.hlsl";
							m_host.bridge().callLocal("asset.create", { { "template", "shader.fullscreen.ps" }, { "path", ps } }, [this, done, ps](int s4, const Json& r4) {
								if (s4 != 0) {
									return done(false, "asset.create (shader): " + r4.dump());
								}
								m_host.bridge().callLocal("asset.create", { { "template", "pipeline.fullscreen" }, { "path", "pipelines/smoke_new.json" }, { "shader", ps } },
									[this, done, ps](int s5, const Json& r5) {
										if (s5 != 0) {
											return done(false, "asset.create (pipeline): " + r5.dump());
										}
										m_host.bridge().callLocal("shader.compile", { { "path", ps } }, [this, done](int s6, const Json& r6) {
											if (s6 != 0 || !r6.value("ok", false)) {
												return done(false, "テンプレートのシェーダーがコンパイルできない: " + r6.dump().substr(0, 400));
											}
											log("info", "smoke", "asset.create: テンプレートのシェーダーとパイプラインを作った");
											m_host.post([this, done] { runSceneSelfCheck(done); });
										});
									});
							});
						});
					});
			});
		});
	}

	// シーンの経路: 既定のシーン (立方体 49 個 + 地面 + 平行光源) が読めて、ビューポートの中央をクリックすると中央の立方体を選び、
	// scene.set で動かして edit.undo で戻せる
	void EditorApp::runSceneSelfCheck(std::function<void(bool ok, const std::string& error)> done)
	{
		Bridge& b = m_host.bridge();
		b.callLocal("scene.get", Json::object(), [this, done](int s1, const Json& r1) {
			if (s1 != 0 || r1["scene"]["objects"].size() != 51) {
				return done(false, "scene.get: " + r1.dump().substr(0, 300));
			}
			const Json original = r1["scene"];
			const int cx = static_cast<int>(m_viewport.width() / 2), cy = static_cast<int>(m_viewport.height() / 2);
			m_host.bridge().callLocal("scene.pickAt", { { "x", cx }, { "y", cy } }, [this, done, original](int s2, const Json& r2) {
				if (s2 != 0 || r2.value("id", std::string()) != "center") {
					return done(false, "scene.pickAt (中央): " + r2.dump());
				}
				Json moved = original;
				moved["objects"][0]["position"] = { 0, 4.0, 0 };
				m_host.post([this, done, moved] {
					m_host.bridge().callLocal("scene.set", { { "scene", moved }, { "label", "Center を動かす" } }, [this, done](int s3, const Json& r3) {
						if (s3 != 0 || !r3.value("dirty", false)) {
							return done(false, "scene.set: " + r3.dump());
						}
						m_host.post([this, done] {
							m_host.bridge().callLocal("edit.undo", Json::object(), [this, done](int s4, const Json& r4) {
								m_host.post([this, done, s4, r4] {
									if (s4 != 0 || r4.value("kind", std::string()) != "scene" || m_scene.data.objects.empty()
									    || m_scene.data.objects[0].position[1] != 1.5f) {
										return done(false, "edit.undo (シーン): " + r4.dump());
									}
									log("info", "smoke", "scene: 51 個 (立方体 49 + 地面 + ライト) を読み、中央をクリックで選び、動かして元に戻した");
									done(true, {});
								});
							});
						});
					});
				});
			});
		});
	}

	// pipeline.get / pipeline.update を、フロントエンドと同じ経路 (Bridge のメソッド) で呼ぶ
	//   1. 正しい変更 (カリングなし + ワイヤーフレーム) が反映される
	//   2. 不正な値はエラーになる
	//   3. 元に戻す
	void EditorApp::runInspectorSelfCheck(std::function<void(bool ok, const std::string& error)> done)
	{
		Bridge& b = m_host.bridge();
		const Json change  = { { "rasterizerState", { { "cullMode", "None" }, { "fillMode", "Wireframe" } } } };
		const Json invalid = { { "rasterizerState", { { "cullMode", "Sideways" } } } };
		const Json restore = { { "rasterizerState", { { "cullMode", "Back" }, { "fillMode", "Solid" } } } };

		const std::string id = "pipelines/gbuffer.json";
		b.callLocal("pipeline.update", { { "id", id }, { "desc", change } }, [this, done, invalid, restore, id](int status, const Json& r) {
			if (status != 0 || r["desc"]["rasterizerState"]["fillMode"] != "Wireframe") {
				return done(false, "変更が反映されない: " + r.dump());
			}
			log("info", "smoke", "pipeline.update: ワイヤーフレームに変更");
			m_host.bridge().callLocal("pipeline.update", { { "id", id }, { "desc", invalid } }, [this, done, restore, id](int status2, const Json& r2) {
				if (status2 == 0 || r2.value("code", 0) != static_cast<int>(BridgeError::InvalidParams)) {
					return done(false, "不正な値がエラーにならない: " + r2.dump());
				}
				m_host.bridge().callLocal("pipeline.update", { { "id", id }, { "desc", restore } }, [done](int status3, const Json& r3) {
					if (status3 != 0 || r3["desc"]["rasterizerState"]["cullMode"] != "Back") {
						return done(false, "元に戻せない: " + r3.dump());
					}
					done(true, {});
				});
			});
		});
	}
	// graph.get / graph.set を、フロントエンドと同じ経路で呼ぶ
	//   1. Grid のパスを無効にすると、実行するパスから外れる
	//   2. コンパイルできないグラフ (Composite のパイプラインがない) はエラーで、前のまま
	//   3. 元に戻す
	void EditorApp::runGraphSelfCheck(std::function<void(bool ok, const std::string& error)> done)
	{
		m_host.bridge().callLocal("graph.get", Json::object(), [this, done](int status, const Json& g) {
			if (status != 0) {
				return done(false, "graph.get: " + g.dump());
			}
			const Json   original = g["graph"];
			const size_t full     = g["order"].size();   // すべてのパスの数 (テンプレートで変わる)
			auto withPass = [&](const std::string& name, const char* key, const Json& value) {
				Json j = original;
				for (auto& p : j["passes"]) {
					if (p["name"] == name) {
						p[key] = value;
					}
				}
				return j;
			};
			const Json noGrid     = withPass("Grid", "enabled", false);
			const Json noLighting = withPass("Lighting", "enabled", false);   // 深度を SRV で読まない形 (DSV / DSVRead だけ)
			const Json broken     = withPass("Composite", "pipeline", "");
			Bridge& b = m_host.bridge();
			b.callLocal("graph.set", { { "graph", noGrid } }, [this, done, noLighting, broken, original, full](int s1, const Json& r1) {
				const auto& order = r1["order"];
				if (s1 != 0 || std::find(order.begin(), order.end(), "Grid") != order.end()) {
					return done(false, "Grid を無効にできない: " + r1.dump());
				}
				log("info", "smoke", "graph.set: Grid のパスを無効に変更");
				m_host.bridge().callLocal("graph.set", { { "graph", noLighting } }, [this, done, broken, original, full](int s2, const Json& r2) {
					const auto& order2 = r2["order"];
					if (s2 != 0 || std::find(order2.begin(), order2.end(), "Lighting") != order2.end()) {
						return done(false, "Lighting を無効にできない: " + r2.dump());
					}
					log("info", "smoke", "graph.set: Lighting のパスを無効に変更");
					m_host.bridge().callLocal("graph.set", { { "graph", broken } }, [this, done, original, full](int s3, const Json& r3) {
						if (s3 == 0 || r3.value("code", 0) != static_cast<int>(BridgeError::InvalidParams)) {
							return done(false, "コンパイルできないグラフがエラーにならない: " + r3.dump());
						}
						m_host.bridge().callLocal("graph.set", { { "graph", original } }, [this, done, full](int s4, const Json& r4) {
							if (s4 != 0 || r4["order"].size() != full) {
								return done(false, "元に戻せない: " + r4.dump());
							}
							// 元に戻す (Lighting を無効にした状態) → やり直す (元のグラフ)。
							// この返事は描画スレッドで届き、履歴への記録 (recordEdit) は UI スレッドに積まれている。
							// 記録より先に元に戻すと 1 つ前の編集を戻してしまうので、UI スレッドに積んでから呼ぶ
							m_host.post([this, done, full] {
							Bridge& br = m_host.bridge();
							br.callLocal("edit.undo", Json::object(), [this, done, full](int u1, const Json& ru1) {
							if (u1 != 0) {
								return done(false, "edit.undo: " + ru1.dump());
							}
							m_host.bridge().callLocal("graph.get", Json::object(), [this, done, full](int g1, const Json& rg1) {
							const auto& order1 = rg1["order"];
							if (g1 != 0 || std::find(order1.begin(), order1.end(), "Lighting") != order1.end()) {
								return done(false, "元に戻したグラフが違う: " + rg1.dump());
							}
							m_host.post([this, done, full] {   // 元に戻した記録 (didUndo) のあとに
							m_host.bridge().callLocal("edit.redo", Json::object(), [this, done, full](int u2, const Json& ru2) {
							if (u2 != 0 || ru2["state"]["canRedo"] != false) {
								return done(false, "edit.redo: " + ru2.dump());
							}
							m_host.bridge().callLocal("graph.get", Json::object(), [this, done, full](int g2, const Json& rg2) {
							if (g2 != 0 || rg2["order"].size() != full) {
								return done(false, "やり直したグラフが違う: " + rg2.dump());
							}
							log("info", "smoke", "edit.undo / edit.redo: グラフを戻してやり直した");
							// 保存はプロジェクトのアセットの起点 (version 2 はプロジェクトのフォルダ) に書く
							m_host.bridge().callLocal("graph.save", Json::object(), [this, done](int s5, const Json& r5) {
								if (s5 != 0) {
									return done(false, "graph.save: " + r5.dump());
								}
								m_host.post([this, done] {
									std::error_code ec;
									const auto file = m_project ? m_project->assetRoot() / pathFromUtf8(m_project->desc.viewportGraph) : std::filesystem::path();
									const bool inProject = !file.empty() && std::filesystem::exists(file, ec) && !m_smoke.dir.empty()
										&& pathToUtf8(file).rfind(pathToUtf8(m_smoke.dir), 0) == 0;
									if (!inProject) {
										return done(false, "graph.save がプロジェクトに書いていない: " + pathToUtf8(file));
									}
									log("info", "smoke", "graph.save: プロジェクトに保存");
									done(true, {});
								});
							});
							});
							});
							});
							});
							});
							});
						});
					});
				});
			});
		});
	}
} // namespace Studio
