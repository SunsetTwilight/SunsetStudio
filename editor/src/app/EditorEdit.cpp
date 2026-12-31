// ============================================================
//  editor/src/app/EditorEdit.cpp
//
//  編集の履歴。元に戻す / やり直すを、種類 (グラフ、パイプライン、シーン) ごとに反映する。
//    edit.state / edit.undo / edit.redo
// ============================================================
#include "EditorApp.h"

#include "services/Text.h"
#include "EditOutcome.h"

namespace Studio
{
	void EditorApp::recordEdit(UndoStack::Entry entry)
	{
		m_host.post([this, entry = std::move(entry)]() mutable {
			if (m_undo.push(std::move(entry))) {
				emitEditState();
			}
		});
	}

	void EditorApp::emitEditState()
	{
		m_host.emit("edit.changed", m_undo.state());
		refreshUnsaved();   // 編集、元に戻す / やり直すのあと
	}

	void EditorApp::registerEditMethods()
	{
		Bridge& b = m_host.bridge();

		b.registerMethod("edit.state", [this](const Json&, Bridge::Reply r) { r.ok(m_undo.state()); });

		// 元に戻す / やり直す: 履歴の before / after を、編集と同じ経路で適用する。
		// 適用できなければ (ファイルの外部での変更で、もう成り立たないなど) エラーで、履歴はそのまま
		auto step = [this](bool undo, Bridge::Reply r) {
			if (m_editBusy) {
				return r.error(BridgeError::Unavailable, tr(Msg::UndoBusy));
			}
			const UndoStack::Entry* top = undo ? m_undo.peekUndo() : m_undo.peekRedo();
			if (!top) {
				return r.error(BridgeError::Unavailable, undo ? tr(Msg::NothingToUndo) : tr(Msg::NothingToRedo));
			}
			const UndoStack::Entry entry = *top;
			const Json target = undo ? entry.before : entry.after;
			m_editBusy = true;
			m_render.postScene([this, r, entry, target, undo](GraphicsEngine& engine, ViewportRenderer* scene) {
				EditOutcome o;
				if (!scene) {
					o.message = tr(Msg::SceneMissing);
				} else if (entry.kind == "graph") {
					o = applyGraphEdit(*scene, target.dump());
					if (o.ok) { m_render.notifyGraph(); }
				} else if (entry.kind == "graphPipelines") {
					PipelineEdits done;
					bool ok = true;
					for (const auto& [id, json] : target.at("pipelines").items()) {
						ok = ok && setPipelineJson(*scene, id, json);
						if (ok) {
							done.items[id] = { undo ? entry.after.at("pipelines").at(id) : entry.before.at("pipelines").at(id), json };
						}
					}
					if (ok) {
						o = applyGraphEdit(*scene, target.at("graph").dump());
					} else    {
						o.message = tr(Msg::UndoPipelineFailed);
					}
					if (o.ok) {
						m_render.notifyGraph();
					} else      {
						revertPipelines(*scene, done);
					}
				} else if (entry.kind == "pipeline") {
					o = applyPipelineEdit(*scene, entry.target, target);
				} else if (entry.kind == "pipelineAsset") {
					o = applyPipelineAssetEdit(*scene, entry.target, target);
					if (o.ok) { m_render.notifyGraph(); }
				} else if (entry.kind == "scene") {
					SceneDesc desc;
					SceneDiagnostics diag;
					if (sceneFromJson(target, desc, diag)) {
						scene->setScene(engine, desc);
						o.ok = true;
					} else {
						o.message = tr(Msg::UndoSceneFailed);
					}
				} else {
					o.message = tr(Msg::UndoKindUnknown, entry.kind);
				}
				m_host.post([this, r, entry, undo, o] {
					m_editBusy = false;
					if (!o.ok) {
						log("error", "edit", undo ? tr(Msg::UndoFailed, entry.label, o.message)
						                          : tr(Msg::RedoFailed, entry.label, o.message));
						return r.error(o.code, o.message);
					}
					if (undo) {
						m_undo.didUndo();
					} else      {
						m_undo.didRedo();
					}
					emitEditState();
					if (entry.kind == "pipeline" || entry.kind == "pipelineAsset") {
						m_host.emit("pipeline.changed", { { "id", entry.target } });
					}
					if (entry.kind == "graphPipelines") {
						for (const auto& item : entry.after.at("pipelines").items()) {
							m_host.emit("pipeline.changed", { { "id", item.key() } });
						}
					}
					if (entry.kind == "scene") {
						SceneDesc desc;
						SceneDiagnostics diag;
						if (sceneFromJson(undo ? entry.before : entry.after, desc, diag)) {
							applySceneFromUndo(desc);
						}
					}
					log("info", "edit", undo ? tr(Msg::Undone, entry.label) : tr(Msg::Redone, entry.label));
					r.ok({ { "label", entry.label }, { "kind", entry.kind }, { "target", entry.target }, { "state", m_undo.state() } });
				});
			});
		};
		b.registerMethod("edit.undo", [step](const Json&, Bridge::Reply r) { step(true, r); });
		b.registerMethod("edit.redo", [step](const Json&, Bridge::Reply r) { step(false, r); });
	}
} // namespace Studio
