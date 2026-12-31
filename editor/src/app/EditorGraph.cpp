// ============================================================
//  editor/src/app/EditorGraph.cpp
//
//  ビューポートのレンダーグラフの取得、編集、保存。グラフは描画スレッドが持つ。
//    graph.get / graph.set / graph.save
// ============================================================
#include "EditorApp.h"

#include "services/Language.h"
#include "EditOutcome.h"

#include "gfx/rendergraph/GraphJson.h"

namespace Studio
{
	namespace
	{
		const char* skipReasonName(Gfx::Rg::SkippedPass::Reason r)
		{
			switch (r) {
			case Gfx::Rg::SkippedPass::Reason::Disabled:  return "disabled";
			case Gfx::Rg::SkippedPass::Reason::Condition: return "condition";
			case Gfx::Rg::SkippedPass::Reason::Culled:    return "culled";
			case Gfx::Rg::SkippedPass::Reason::Unconnected: return "unconnected";
			}
			return "";
		}

		// UI に送るグラフの情報 (描画スレッドで作る)
		Json graphJson(ViewportRenderer& scene)
		{
			Gfx::Rg::GraphAsset& g = scene.graph();
			const Gfx::Rg::CompiledGraph& c = g.compiled();
			Json order = Json::array();
			for (const auto& p : c.passes) {
				order.push_back(p.name);
			}
			Json skipped = Json::array();
			for (const auto& sp : c.skipped) {
				skipped.push_back({ { "name", sp.name }, { "reason", skipReasonName(sp.reason) } });
			}
			Json diagnostics = Json::array();
			for (const auto& d : c.diagnostics) {
				diagnostics.push_back({ { "level", d.severity == Gfx::Rg::Diagnostic::Severity::Error ? "error" : "warning" },
				                        { "path", d.path }, { "text", d.message } });
			}
			Json resources = Json::array();
			for (const auto& r : c.resources) {
				Json x = { { "name", r.name }, { "kind", Gfx::Rg::nameOf(r.kind) }, { "used", r.used() },
				           { "firstPass", r.firstPass }, { "lastPass", r.lastPass } };
				// 未接続の出力のためにコンパイラーが作ったテクスチャ (プレビューで見られる)
				if (r.descIndex >= static_cast<int32_t>(g.desc().resources.size())) {
					if (const Gfx::Rg::ResourceDesc* d = c.resourceDesc(g.desc(), r)) {
						const char* f = gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(d->format));
						x["generated"] = true;
						x["format"]    = f ? f : "";
					}
				}
				resources.push_back(std::move(x));
			}
			const std::u8string file = (std::filesystem::path("graphs") / g.file().filename()).generic_u8string();
			return {
				{ "file",        std::string(file.begin(), file.end()) },
				{ "revision",    g.revision() },
				{ "graph",       Json::parse(Gfx::Rg::graphToString(g.desc())) },
				{ "order",       order },
				{ "skipped",     skipped },
				{ "diagnostics", diagnostics },
				{ "resources",   resources },
				{ "pipelines",   scene.pipelineFiles() },
			};
		}
	} // namespace

	// グラフ全体の JSON に切り替える
	// fillNames: 定義名のない入力 / 出力に既定の名前を入れる (編集のとき。元に戻すときは入れない)
	EditOutcome applyGraphEdit(ViewportRenderer& scene, const std::string& text, bool fillNames)
	{
		EditOutcome o;
		Gfx::Rg::GraphDesc desc;
		GfxJsonDiagnostics diag;
		if (!Gfx::Rg::graphFromString(text, desc, &diag)) {
			o.message = "グラフの JSON が不正です";
			for (const auto& e : diag.errors) { o.message += "\n" + e; }
			return o;
		}
		if (fillNames) {
			prepareGraph(scene, desc, o.pipelines);
			o.warnings = o.pipelines.warnings;
		}
		Gfx::Rg::GraphAsset& g = scene.graph();
		o.before = Json::parse(Gfx::Rg::graphToString(g.desc()));
		const bool ok = g.set(std::move(desc), scene.compileOptions());
		o.message = "グラフをコンパイルできません。ビューポートは前のグラフのままです";
		for (const auto& m : g.messages()) {
			if (m.rfind("error", 0) == 0) { o.message += "\n" + m; }
		}
		g.clearStatus();
		if (!ok) {
			revertPipelines(scene, o.pipelines);
			return o;
		}
		o.ok     = true;
		o.after  = Json::parse(Gfx::Rg::graphToString(g.desc()));
		o.result = graphJson(scene);
		return o;
	}

	void EditorApp::registerGraphMethods()
	{
		Bridge& b = m_host.bridge();

		// ---- ビューポートのレンダーグラフ ----
		b.registerMethod("graph.get", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				r.ok(graphJson(*scene));
			});
		});

		// グラフ全体の JSON (graph.get の graph と同じ形) に切り替える。読めない / コンパイルできなければ
		// エラー (理由とパス付き) で、ビューポートは前のグラフのまま。ファイルには書かない (graph.save で書く)
		//  label は履歴に出す名前 (省略可)
		b.registerMethod("graph.set", [this](const Json& p, Bridge::Reply r) {
			const std::string text  = p.at("graph").dump();
			const std::string label = p.value("label", std::string("グラフを編集"));
			m_render.postScene([this, r, text, label](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				EditOutcome o = applyGraphEdit(*scene, text, true);
				if (!o.ok) {
					return r.error(o.code, o.message);
				}
				m_render.notifyGraph();
				for (const auto& w : o.warnings) {
					log("warning", "graph", w);
				}
				recordEdit(graphEntry(label, std::move(o.before), std::move(o.after), o.pipelines));
				for (const auto& [id, e] : o.pipelines.items) {
					m_host.emit("pipeline.changed", { { "id", id } });
				}
				r.ok(o.result);
			});
		});

		b.registerMethod("graph.save", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([this, r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				Gfx::Rg::GraphAsset& g = scene->graph();
				const bool ok = g.save();
				std::string message = "保存できませんでした";
				for (const auto& m : g.messages()) { message += "\n" + m; }
				g.clearStatus();
				if (!ok) {
					return r.error(BridgeError::Internal, message);
				}
				log("info", "graph", tr("保存しました: {}", "Saved: {}", g.file().filename().string()));
				r.ok({ { "revision", g.revision() } });
			});
		});
	}
} // namespace Studio
