// ============================================================
//  editor/src/app/EditorScene.cpp
//
//  シーンのファイル: 何を描くか。データは UI スレッドが持ち (m_scene.data)、描画スレッドにはコピーを渡す。
//    scene.get      シーンの JSON、ファイル、版、保存していない変更があるか
//    scene.set      シーン全体の JSON を受け取り、検証して描画に反映する (元に戻す / やり直すの対象。保存はしない)
//    scene.save     ファイルに書く
//    scene.select   選んでいる物体 (ビューポートの辺の印)
//    scene.pickAt   ビューポートのピクセルの下の物体 (テスト用。クリックの選択と同じ判定)
//    gizmo.get / gizmo.set   ギズモの種類 (move / rotate / scale) と軸 (world / local)
//  イベント: gizmo.changed (種類と軸) / scene.gizmo (ギズモで動かしている物体の値) / viewport.key (元に戻すなど)
//            scene.changed (版と保存の状態が変わった) / scene.picked (ビューポートのクリックで選んだ物体)
//  ファイルがなければ、既定のシーンを書く。
// ============================================================
#include "EditorApp.h"

#include "services/Language.h"

#include "gfx/rendergraph/GraphAsset.h"

namespace Studio
{
	Json EditorApp::sceneInfoJson() const
	{
		Json j = {
			{ "file", m_scene.file }, { "revision", m_scene.revision }, { "dirty", m_scene.dirty },
			{ "scene", sceneToJson(m_scene.data) },
		};
		if (!m_scene.error.empty()) {
			j["error"] = m_scene.error;
		}
		return j;
	}

	void EditorApp::emitSceneChanged()
	{
		m_host.emit("scene.changed", { { "revision", m_scene.revision }, { "dirty", m_scene.dirty } });
		m_host.emit("unsaved.changed", unsavedJson());
	}

	void EditorApp::pushSceneToRenderer()
	{
		requestSceneModels();
		SceneDesc copy = m_scene.data;
		const std::string selection = m_scene.selection;
		m_render.postScene([copy = std::move(copy), selection](GraphicsEngine& engine, ViewportRenderer* scene) {
			if (!scene) {
				return;
			}
			scene->setScene(engine, copy);
			scene->setSelection(selection);
		});
	}

	void EditorApp::loadProjectScene()
	{
		openLibrary();
		m_scene.data = {};
		m_scene.error.clear();
		m_scene.dirty = false;
		m_scene.selection.clear();
		++m_scene.revision;
		if (!m_project) {
			m_scene.file.clear();
			return;
		}
		m_scene.file = m_project->desc.viewportScene;
		const std::filesystem::path file = m_project->assetRoot() / Gfx::Rg::pathFromUtf8(m_scene.file);
		std::error_code ec;
		if (!std::filesystem::exists(file, ec)) {
			// シーンのファイルがないプロジェクトには、既定のシーンを書く
			m_scene.data = defaultScene();
			std::string error;
			if (Gfx::Rg::writeTextFileAtomic(file, sceneToJson(m_scene.data).dump(2) + "\n", &error)) {
				log("info", "scene", tr("シーンがないので、既定のシーンを作りました: {}", "No scene file, so the default scene was created: {}", m_scene.file));
			} else {
				log("error", "scene", tr("既定のシーンを書けません: {} {}", "Could not write the default scene: {} {}", m_scene.file, error));
			}
		} else {
			std::string text;
			SceneDiagnostics diag;
			Json json;
			bool ok = Gfx::Rg::readTextFile(file, text);
			if (ok) {
				try {
					json = Json::parse(text);
				} catch (const std::exception& e) {
					diag.errors.push_back(std::string("JSON: ") + e.what());
					ok = false;
				}
			} else {
				diag.errors.push_back("読めません");
			}
			if (ok && sceneFromJson(json, m_scene.data, diag)) {
				for (const auto& w : diag.warnings) {
					log("warning", "scene", m_scene.file + ": " + w);
				}
			} else {
				// 読めないシーンは空にして、上書きしない (保存を断る)
				m_scene.data  = {};
				m_scene.error = m_scene.file + " を読めません";
				for (const auto& e : diag.errors) {
					m_scene.error += "\n" + e;
				}
				log("error", "scene", m_scene.error);
			}
		}
		pushSceneToRenderer();
		setGizmo(m_gizmo);
		emitSceneChanged();
	}

	// 元に戻す / やり直すから (UI スレッド)。描画スレッドにはすでに渡してある
	void EditorApp::applySceneFromUndo(const SceneDesc& scene)
	{
		m_scene.data = scene;
		m_scene.dirty = true;
		requestSceneModels();
		++m_scene.revision;
		if (!m_scene.selection.empty() && !m_scene.data.find(m_scene.selection)) {
			m_scene.selection.clear();
		}
		emitSceneChanged();
	}

	// ---- ギズモ ----
	namespace
	{
		Json gizmoJson(const GizmoSettings& s) { return { { "mode", toString(s.mode) }, { "space", toString(s.space) } }; }
	} // namespace

	void EditorApp::setGizmo(const GizmoSettings& s)
	{
		m_gizmo = s;
		m_render.postScene([s](GraphicsEngine&, ViewportRenderer* scene) { if (scene) { scene->setGizmo(s); } });
		m_host.emit("gizmo.changed", gizmoJson(s));
	}

	// 描画スレッドではもう動いている。途中 (done = false) は表示だけ、離したらシーンに入れて履歴に 1 つ積む
	void EditorApp::onGizmo(const SceneObject& object, bool done)
	{
		m_host.emit("scene.gizmo", { { "id", object.id }, { "position", object.position }, { "rotation", object.rotation },
		                             { "scale", object.scale }, { "done", done } });
		if (!done || !m_project) {
			return;
		}
		for (SceneObject& o : m_scene.data.objects) {
			if (o.id != object.id) {
				continue;
			}
			const bool moved = o.position != object.position, turned = o.rotation != object.rotation, scaled = o.scale != object.scale;
			if (!moved && !turned && !scaled) {
				return;
			}
			Json before = sceneToJson(m_scene.data);
			o.position = object.position;
			o.rotation = object.rotation;
			o.scale    = object.scale;
			m_scene.dirty = true;
			++m_scene.revision;
			pushSceneToRenderer();
			recordEdit({ (o.name.empty() ? o.id : o.name) + (moved ? ": 移動" : turned ? ": 回転" : ": 拡大"), "scene", m_scene.file,
			             std::move(before), sceneToJson(m_scene.data) });
			emitSceneChanged();
			return;
		}
	}

	// ビューポートで押したキー (WebView には届かない)
	bool EditorApp::onViewportKey(unsigned key, bool ctrl, bool shift)
	{
		if (ctrl) {
			const char* name = key == 'Z' ? (shift ? "redo" : "undo") : key == 'Y' ? "redo" : key == 'S' && !shift ? "save" : nullptr;
			if (!name) {
				return false;
			}
			m_host.emit("viewport.key", { { "key", name } });
			return true;
		}
		GizmoSettings s = m_gizmo;
		switch (key) {
		case 'W': s.mode = GizmoMode::Move;   break;
		case 'E': s.mode = GizmoMode::Rotate; break;
		case 'R': s.mode = GizmoMode::Scale;  break;
		case 'X': s.space = s.space == GizmoSpace::World ? GizmoSpace::Local : GizmoSpace::World; break;
		default:  return false;
		}
		setGizmo(s);
		return true;
	}

	void EditorApp::registerSceneMethods()
	{
		Bridge& b = m_host.bridge();

		// handles は掴めるところのビューポートのピクセル (テスト用)
		b.registerMethod("gizmo.get", [this](const Json&, Bridge::Reply r) {
			const Json j = gizmoJson(m_gizmo);
			const uint32_t w = m_viewport.width(), h = m_viewport.height();
			const float dpi = m_viewport.dpiScale();
			m_render.postScene([this, r, j, w, h, dpi](GraphicsEngine&, ViewportRenderer* scene) {
				Json out = j;
				out["handles"] = scene && w && h ? scene->gizmoHandles(GizmoView::from(m_render.camera(), w, h, dpi)) : Json::object();
				r.ok(out);
			});
		});
		b.registerMethod("gizmo.set", [this](const Json& p, Bridge::Reply r) {
			const auto mode  = gizmoModeFrom(p.value("mode", std::string(toString(m_gizmo.mode))));
			const auto space = gizmoSpaceFrom(p.value("space", std::string(toString(m_gizmo.space))));
			if (!mode || !space) {
				return r.error(BridgeError::InvalidParams, "mode は move / rotate / scale、space は world / local です");
			}
			setGizmo({ *mode, *space });
			r.ok(gizmoJson(m_gizmo));
		});

		b.registerMethod("scene.get", [this](const Json&, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			r.ok(sceneInfoJson());
		});

		// シーン全体を置き換える。label は履歴の名前
		b.registerMethod("scene.set", [this](const Json& p, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			if (!m_scene.error.empty()) {
				return r.error(BridgeError::Unavailable, "シーンのファイルを読めなかったので、編集できません (ファイルを直して開き直してください)");
			}
			SceneDesc next;
			SceneDiagnostics diag;
			if (!p.contains("scene") || !sceneFromJson(p.at("scene"), next, diag)) {
				std::string message = "シーンが正しくありません";
				for (const auto& e : diag.errors) { message += "\n" + e; }
				return r.error(BridgeError::InvalidParams, message);
			}
			Json before = sceneToJson(m_scene.data);
			Json after  = sceneToJson(next);
			if (before == after) {
				return r.ok({ { "revision", m_scene.revision }, { "dirty", m_scene.dirty }, { "warnings", diag.warnings } });
			}
			m_scene.data = std::move(next);
			m_scene.dirty = true;
			++m_scene.revision;
			if (!m_scene.selection.empty() && !m_scene.data.find(m_scene.selection)) {
				m_scene.selection.clear();
			}
			pushSceneToRenderer();
			recordEdit({ p.value("label", std::string("シーンを編集")), "scene", m_scene.file, std::move(before), std::move(after) });
			emitSceneChanged();
			r.ok({ { "revision", m_scene.revision }, { "dirty", m_scene.dirty }, { "warnings", diag.warnings } });
		});

		b.registerMethod("scene.save", [this](const Json&, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			if (!m_scene.error.empty()) {
				return r.error(BridgeError::Unavailable, "シーンのファイルを読めなかったので、上書きしません");
			}
			const std::filesystem::path file = m_project->assetRoot() / Gfx::Rg::pathFromUtf8(m_scene.file);
			std::string error;
			if (!Gfx::Rg::writeTextFileAtomic(file, sceneToJson(m_scene.data).dump(2) + "\n", &error)) {
				return r.error(BridgeError::Internal, "保存できません: " + m_scene.file + " " + error);
			}
			m_scene.dirty = false;
			log("info", "scene", tr("保存しました: {}", "Saved: {}", m_scene.file));
			emitSceneChanged();
			r.ok({ { "revision", m_scene.revision }, { "dirty", m_scene.dirty } });
		});

		b.registerMethod("scene.select", [this](const Json& p, Bridge::Reply r) {
			m_scene.selection = p.value("id", std::string());
			const std::string id = m_scene.selection;
			m_render.postScene([id](GraphicsEngine&, ViewportRenderer* scene) {
				if (scene) {
					scene->setSelection(id);
				}
			});
			r.ok({ { "id", id } });
		});

		// ビューポートの (x, y) (物理ピクセル) の下の物体。クリックの選択と同じ判定 (テスト用)
		b.registerMethod("scene.pickAt", [this](const Json& p, Bridge::Reply r) {
			const int x = p.value("x", -1), y = p.value("y", -1);
			const uint32_t w = m_viewport.width(), h = m_viewport.height();
			m_render.postScene([this, r, x, y, w, h](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
				}
				r.ok({ { "id", scene->pick(x, y, w, h, m_render.camera()) } });
			});
		});

		// 物体の描画ノードのリソース (シェーダーの cbuffer とテクスチャ)。インスペクターの欄を作るため。
		// 値はシーンの nodeParams / slotNodeParams に scene.set で書く
		b.registerMethod("scene.nodeResources", [this](const Json& p, Bridge::Reply r) {
			const std::string id = p.value("id", std::string());
			m_render.postScene([r, id](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
				}
				r.ok({ { "id", id }, { "nodes", scene->describeNodeResources(id) } });
			});
		});
	}
} // namespace Studio
