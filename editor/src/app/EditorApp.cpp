// ============================================================
//  editor/src/app/EditorApp.cpp
//
//  起動と終了、メソッドの登録、エンジンの状態とメッセージ、ログ。
//  メソッド: ui.ready / app.info / app.ping / viewport.setRect
// ============================================================
#include "EditorApp.h"

#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <iostream>
#include <string_view>
#include <thread>

#ifndef STUDIO_VERSION
#define STUDIO_VERSION "0.0.0"
#endif

namespace Studio
{
namespace
{
// JS とやり取りする形式のバージョン。互換性のない変更をしたら上げる
constexpr int k_ProtocolVersion = 1;

std::string getEnv(const char* name)
{
	char*  value = nullptr;
	size_t len   = 0;
	if (_dupenv_s(&value, &len, name) != 0 || !value) {
		return {};
	}
	std::string s(value);
	free(value);
	return s;
}

const char* severityName(GfxMessageSeverity s)
{
	switch (s) {
	case GfxMessageSeverity::Corruption: return "error";
	case GfxMessageSeverity::Error:      return "error";
	case GfxMessageSeverity::Warning:    return "warning";
	default:                             return "info";
	}
}

// メッセージの id から出どころを決める (負の id はエンジン自身のメッセージ)
const char* sourceName(int32_t id)
{
	if (id == GFX_MESSAGE_ID_SHADER_COMPILE) { return "shader"; }
	if (id == GFX_MESSAGE_ID_PIPELINE)       { return "pipeline"; }
	if (id < 0)                              { return "engine"; }
	return "d3d12";
}

const char* apiName(GraphicsAPI api)
{
	switch (api) {
	case GraphicsAPI::DirectX12: return "DirectX 12";
	case GraphicsAPI::Vulkan:    return "Vulkan";
	default:                     return "";
	}
}
} // namespace

EditorOptions EditorOptions::fromEnvironment(int argc, char** argv)
{
	EditorOptions o;
	o.uiDevUrl = getEnv("STUDIO_UI_DEV_URL");
#ifndef NDEBUG
	o.devTools = true;
#endif
	if (getEnv("STUDIO_DEVTOOLS") == "1") {
		o.devTools = true;
	}
	if (getEnv("STUDIO_ADAPTER") == "software") {
		o.software = true;
	}
	if (getEnv("STUDIO_NATIVE_TITLEBAR") == "1") {
		o.nativeTitleBar = true;
	}
	for (int i = 1; i < argc; ++i) {
		const std::string_view a = argv[i];
		if (a == "--software")   { o.software  = true; }
		if (a == "--smoke-test") { o.smokeTest = true; }
		if (a == "--devtools")   { o.devTools  = true; }
		if (a == "--native-titlebar") { o.nativeTitleBar = true; }
	}
	return o;
}

int EditorApp::run()
{
	// ---- ウィンドウと WebView ----
	WebHost::Config hostConfig;
	hostConfig.devTools = m_options.devTools;
	std::string error;
	if (!m_host.create(hostConfig, error)) {
		std::cerr << "[SunsetEditor] " << error << "\n";
		return 1;
	}
	// タイトルバーは UI が描く (メニューバーを兼ねる)。--native-titlebar なら OS のまま
	if (!m_options.nativeTitleBar) {
		m_host.enableCustomFrame([this](bool maximized) { m_host.emit("window.state", { { "maximized", maximized } }); });
	}
	m_viewport.onKey = [this](unsigned key, bool ctrl, bool shift) { return onViewportKey(key, ctrl, shift); };
	if (!m_viewport.create(m_host.nativeWindow())) {
		std::cerr << "[SunsetEditor] ビューポートのウィンドウを作れませんでした\n";
		return 1;
	}
	registerMethods();
	registerPipelineMethods();
	registerGraphMethods();
	registerProjectMethods();
	registerEditMethods();
	registerViewerMethods();
	registerWindowMethods();
	registerAssetMethods();
	registerSceneMethods();
	registerSaveMethods();
	registerLibraryMethods();
	registerProjectFileMethods();
	registerLinkageMethods();
	m_recent.load();

	// ---- エンジン (描画スレッド) ----
	RenderThread::Config renderConfig;
	renderConfig.device.appName = "SunsetEditor";
	renderConfig.device.adapter = m_options.software ? GfxAdapterType::Software : GfxAdapterType::Hardware;
#ifdef STUDIO_GFX_VALIDATION
	renderConfig.device.validation = true;
#endif

	RenderThread::Callbacks callbacks;
	callbacks.message = [this](GfxMessageSeverity s, int32_t id, const std::string& text) { onEngineMessage(s, id, text); };
	callbacks.init    = [this](const RenderThread::InitResult& r) { onEngineInit(r); };
	callbacks.stats   = [this](const RenderThread::FrameStats& st) { onStats(st); };
	callbacks.log     = [this](const std::string& level, const std::string& text) {
		if (level == "error") {
			++m_viewportErrors;   // スモークテスト: テンプレートのシェーダー / パイプラインが動くか
		}
		log(level.c_str(), "viewport", text);
	};
	callbacks.graphChanged = [this](uint64_t revision) {
		m_host.emit("graph.changed", { { "revision", revision } });
		m_host.post([this] { refreshUnsaved(); });   // 編集 / 読み直しで、保存していない変更が変わる
	};
	callbacks.assetsReloaded = [this] { m_host.post([this] { refreshUnsaved(); }); };
	callbacks.viewer = [this](const ResourceViewer::Probe& p, const std::string& status) {
		Json j = { { "status", status } };
		if (p.valid) {
			j["pixel"] = { { "resource", p.resource }, { "x", p.x }, { "y", p.y }, { "mip", p.mip },
			               { "value", { p.value[0], p.value[1], p.value[2], p.value[3] } } };
			if (p.depth) {
				j["pixel"]["distance"] = p.distance;
			}
		}
		{
			std::lock_guard lock(m_viewerMutex);
			m_viewerPixel = j;
		}
		m_host.emit("viewer.pixel", j);
	};
	callbacks.picked = [this](const std::string& id) {
		m_host.post([this, id] {
			m_sceneSelection = id;
			m_render.postScene([id](GraphicsEngine&, ViewportRenderer* scene) { if (scene) { scene->setSelection(id); } });
			m_host.emit("scene.picked", { { "id", id } });
		});
	};
	callbacks.gizmo = [this](const SceneObject& o, bool done) {
		m_host.post([this, o, done] { onGizmo(o, done); });
	};
	callbacks.texturesNeeded = [this](const std::vector<std::string>& ids) {
		m_host.post([this, ids] {
			for (const auto& id : ids) {
				if (!m_textureStates.contains(id)) {
					requestTexture(id);
				}
			}
		});
	};
	callbacks.shaderReloaded = [this](const std::string& path, bool ok) {
		if (ok) {
			m_host.post([this, path] { onShaderStatus(path, true, {}); });
		}
	};
	callbacks.previewStatus = [this](uint32_t id, const std::string& status) {
		m_host.post([this, id, status] { onPreviewStatus(id, status); });
	};
	m_render.start(renderConfig, std::move(callbacks));
	m_render.attachViewport(&m_viewport);

	// ×ボタンで閉じるときは、ビューポートのスワップチェーンを先に解放してからウィンドウを閉じる
	// 別ウィンドウ (プレビュー、ビューポートの枠) もメインのウィンドウと一緒に壊れるので、先にスワップチェーンを解放する
	// 保存していない変更があれば、UI に確認を出してもらう (答えは app.closeAnswer)
	m_host.setCloseHandler([this](std::function<void()> proceed) {
		const bool unsaved = m_project && (m_unsavedGraph || !m_unsavedPipelines.empty() || m_sceneDirty);
		if (unsaved && !m_closeConfirmed && !m_options.smokeTest) {
			m_host.emit("app.closeRequested", unsavedJson());
			return;   // proceed を呼ばない (cancelClose か、答えのあとの closeWindow で続く)
		}
		releaseWindows([this, proceed] { m_render.detachViewport([this, proceed] { m_host.post(proceed); }); });
	});

	// ---- プロジェクト: スモークテストは一時フォルダにテンプレートから作る。コマンドラインで渡されたものを開く ----
	if (m_options.smokeTest) {
		std::error_code ec;
		m_smokeDir = std::filesystem::temp_directory_path() / ("sunset_editor_smoke_" + std::to_string(_getpid()));
		std::filesystem::remove_all(m_smokeDir, ec);
		m_host.bridge().callLocal("project.create",
			{ { "location", pathToUtf8(m_smokeDir) }, { "name", "Smoke" }, { "template", "deferred" }, { "remember", false } },
			[this](int status, const Json& r) {
				m_host.post([this, status, r] {
					if (status != 0) {
						log("error", "smoke", "テンプレートからプロジェクトを作れません: " + r.dump());
						m_smokeProjectFailed = true;
						return checkSmokeTest();
					}
					// テンプレートのシーンは地面と平行光源だけ (立方体なし)。
					// あとの確認は中央の立方体を使うので、既定のシーン (立方体 49 個 + 地面 + 平行光源) に置き換えて保存する
					if (m_sceneData.objects.size() != 2 || !m_sceneData.find("ground") || !m_sceneData.find("sun")) {
						log("error", "smoke", "テンプレートのシーンが地面と平行光源だけではありません");
						m_smokeProjectFailed = true;
						return checkSmokeTest();
					}
					m_host.bridge().callLocal("scene.set", { { "scene", sceneToJson(defaultScene()) }, { "label", "既定のシーン" } },
						[this](int s1, const Json& r1) {
							m_host.post([this, s1, r1] {
								if (s1 != 0) {
									log("error", "smoke", "scene.set (既定のシーン): " + r1.dump());
									m_smokeProjectFailed = true;
									return checkSmokeTest();
								}
								m_host.bridge().callLocal("scene.save", Json::object(), [this](int s2, const Json& r2) {
									m_host.post([this, s2, r2] {
										if (s2 != 0) {
											log("error", "smoke", "scene.save (既定のシーン): " + r2.dump());
											m_smokeProjectFailed = true;
										}
										m_smokeSceneReady = true;
										checkSmokeTest();
									});
								});
							});
						});
				});
			});
	} else if (!m_options.projectFile.empty()) {
		m_host.bridge().callLocal("project.open", { { "file", pathToUtf8(m_options.projectFile) } }, [this](int status, const Json& r) {
			if (status != 0) {
				m_host.post([this, r] { log("error", "project", "プロジェクトを開けません: " + r.value("message", r.dump())); });
			}
		});
	}

	// ---- UI ----
	if (!m_host.loadUi(m_options.uiIndex, m_options.uiDevUrl, error)) {
		log("error", "app", error);
		if (m_options.smokeTest) {
			m_render.stop();
			return 3;
		}
	} else {
		log("info", "app", m_options.uiDevUrl.empty() ? "UI: " + m_options.uiIndex.string() : "UI (開発サーバー): " + m_options.uiDevUrl);
	}

	// ---- スモークテストの時間切れ ----
	std::mutex              watchdogMutex;
	std::condition_variable watchdogCv;
	bool                    finished = false;
	std::thread watchdog;
	if (m_options.smokeTest) {
		watchdog = std::thread([&] {
			std::unique_lock lock(watchdogMutex);
			if (!watchdogCv.wait_for(lock, std::chrono::seconds(m_options.smokeTimeoutSec), [&] { return finished; })) {
				m_host.post([this] {
					std::cerr << "[SunsetEditor] smoke test: 時間切れ (ui.ready=" << m_uiReady << ", app.info=" << m_infoRequested
					          << ", engine=" << m_engineDone << ", frames=" << m_framesDrawn << ")\n";
					m_exitCode = 2;
					m_host.terminate();
				});
			}
		});
	}

	m_host.run();

	if (watchdog.joinable()) {
		{
			std::lock_guard lock(watchdogMutex);
			finished = true;
		}
		watchdogCv.notify_one();
		watchdog.join();
	}
	// 取り込みのスレッドを止めてから (結果は捨てる)、エンジン (とスワップチェーン) を終了し、ビューポートのウィンドウと WebView を破棄する
	m_libraryWorker.stop();
	m_render.stop();
	m_previews.clear();
	m_viewport.destroy();
	m_viewportFrame.reset();
	if (!m_smokeDir.empty()) {
		std::error_code ec;
		std::filesystem::remove_all(m_smokeDir, ec);
	}
	return m_exitCode;
}

void EditorApp::registerMethods()
{
	Bridge& b = m_host.bridge();

	// フロントエンドの準備ができた。ためていたイベントを送る
	b.registerMethod("ui.ready", [this](const Json&, Bridge::Reply r) {
		r.ok({ { "protocol", k_ProtocolVersion } });
		m_host.markReady();
		m_uiReady = true;
		checkSmokeTest();
	});

	// アプリとエンジンの情報
	b.registerMethod("app.info", [this](const Json&, Bridge::Reply r) {
		Json engine;
		{
			std::lock_guard lock(m_engineMutex);
			engine = engineJson();
		}
		r.ok({
			{ "app",      "SunsetEditor" },
			{ "version",  STUDIO_VERSION },
			{ "protocol", k_ProtocolVersion },
			{ "engine",   engine },
			{ "methods",  m_host.bridge().methods() },
			{ "window",   { { "customFrame", m_host.customFrame() }, { "maximized", m_host.isMaximized() },
			                { "devTools", m_options.devTools } } },
		});
		m_infoRequested = true;
		checkSmokeTest();
	});

	// ビューポートの矩形 (WebView のクライアント座標の CSS px) と devicePixelRatio。
	// 物理ピクセルに直して子ウィンドウを動かす。描画スレッドはその大きさに合わせてスワップチェーンを作り直す
	b.registerMethod("viewport.setRect", [this](const Json& p, Bridge::Reply r) {
		if (m_viewportFrame || m_viewportBusy) {   // 別ウィンドウにしているあいだは、Web の矩形を覚えるだけ
			const double d = p.value("dpr", 1.0);
			m_viewportWebRect = { static_cast<int>(std::lround(p.at("x").get<double>() * d)), static_cast<int>(std::lround(p.at("y").get<double>() * d)),
			                      static_cast<int>(std::lround(p.at("width").get<double>() * d)), static_cast<int>(std::lround(p.at("height").get<double>() * d)),
			                      p.value("visible", true) };
			return r.ok({ { "width", m_viewport.width() }, { "height", m_viewport.height() }, { "visible", m_viewport.visible() }, { "floating", true } });
		}
		const double dpr     = p.value("dpr", 1.0);
		const bool   visible = p.value("visible", true);
		const int x  = static_cast<int>(std::lround(p.at("x").get<double>() * dpr));
		const int y  = static_cast<int>(std::lround(p.at("y").get<double>() * dpr));
		const int x2 = static_cast<int>(std::lround((p.at("x").get<double>() + p.at("width").get<double>()) * dpr));
		const int y2 = static_cast<int>(std::lround((p.at("y").get<double>() + p.at("height").get<double>()) * dpr));
		m_viewportWebRect = { x, y, std::max(0, x2 - x), std::max(0, y2 - y), visible };
		m_viewport.setRect(x, y, std::max(0, x2 - x), std::max(0, y2 - y), visible);
		// Web のメニューなどが重なる部分 (WebView のクライアント座標の CSS px) をビューポートから切り抜く
		std::vector<ViewportWindow::Hole> holes;
		if (p.contains("holes") && p.at("holes").is_array()) {
			for (const Json& h : p.at("holes")) {
				const int hx  = static_cast<int>(std::lround(h.value("x", 0.0) * dpr)) - x;
				const int hy  = static_cast<int>(std::lround(h.value("y", 0.0) * dpr)) - y;
				const int hx2 = static_cast<int>(std::lround((h.value("x", 0.0) + h.value("width", 0.0)) * dpr)) - x;
				const int hy2 = static_cast<int>(std::lround((h.value("y", 0.0) + h.value("height", 0.0)) * dpr)) - y;
				if (hx2 > hx && hy2 > hy) {
					holes.push_back({ hx, hy, hx2 - hx, hy2 - hy });
				}
			}
		}
		m_viewport.setHoles(holes);
		m_render.wake();
		r.ok({ { "width", m_viewport.width() }, { "height", m_viewport.height() }, { "visible", m_viewport.visible() } });
	});

	// 疎通の確認。params をそのまま返す
	b.registerMethod("app.ping", [this](const Json& p, Bridge::Reply r) {
		const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - m_startTime).count();
		r.ok({ { "echo", p }, { "uptimeMs", ms } });
	});
}

Json EditorApp::engineJson()
{
	const char* status = m_engineStatus == EngineStatus::Ready  ? "ready"
	                   : m_engineStatus == EngineStatus::Failed ? "failed"
	                   :                                          "starting";
	Json j = { { "status", status }, { "abi", GFX_ABI_VERSION } };
	if (m_engineStatus == EngineStatus::Ready) {
		j["adapter"] = m_engineInfo.adapter;
		j["api"]     = apiName(m_engineInfo.api);
	}
	if (m_engineStatus == EngineStatus::Failed) {
		j["error"] = m_engineInfo.error;
	}
	return j;
}

void EditorApp::onEngineInit(const RenderThread::InitResult& result)
{
	// 描画スレッドから呼ばれる
	Json status;
	{
		std::lock_guard lock(m_engineMutex);
		m_engineInfo   = result;
		m_engineStatus = result.ok ? EngineStatus::Ready : EngineStatus::Failed;
		status         = engineJson();
	}
	if (result.ok) {
		log("info", "engine", "エンジンを初期化しました: " + result.adapter + " / " + apiName(result.api));
	} else {
		log("error", "engine", "エンジンを初期化できませんでした: " + result.error);
	}
	m_host.emit("engine.status", status);

	const bool ok = result.ok;
	m_host.post([this, ok] {
		m_engineDone = true;
		m_engineOk   = ok;
		checkSmokeTest();
	});
}

void EditorApp::onEngineMessage(GfxMessageSeverity severity, int32_t id, const std::string& text)
{
	// D3D12 のデバッグレイヤーのエラー / 警告 (id >= 0)。スモークテストでは 0 件であることを確認する
	if (id >= 0 && severity <= GfxMessageSeverity::Warning) {
		++m_d3dProblems;
	}
	if (captureShaderMessage(id, text)) {
		return;
	}
	log(severityName(severity), sourceName(id), text, id);
}

void EditorApp::onStats(const RenderThread::FrameStats& s)
{
	// 描画スレッドから呼ばれる
	Json passes = Json::array();
	for (const auto& t : s.passes) {
		passes.push_back({ { "name", t.name }, { "gpuMs", t.gpuMs } });
	}
	m_host.emit("stats", {
		{ "fps",     s.fps },
		{ "frameMs", s.frameMs },
		{ "cpuMs",   s.cpuMs },
		{ "width",   s.width },
		{ "height",  s.height },
		{ "frames",  s.frames },
		{ "gpuMs",   s.gpuMs },
		{ "passes",  passes },
	});
	const uint64_t frames = s.frames;
	m_host.post([this, frames] {
		m_framesDrawn = frames;
		checkSmokeTest();
	});
}

void EditorApp::log(const char* level, const char* source, const std::string& text, int32_t id)
{
	const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - m_startTime).count();
	std::cerr << "[" << source << " " << level << "] " << text << "\n";
	m_host.emit("log", { { "timeMs", ms }, { "level", level }, { "source", source }, { "id", id }, { "text", text } });
}
} // namespace Studio
