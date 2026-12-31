// ============================================================
//  editor/src/app/GraphPrepare.cpp
//
//  グラフを切り替える前の準備: パイプラインの場所を足し、〇を足し、定数とサンプラー、深度、重ね方のノードを反映する。
// ============================================================
#include "GraphPrepare.h"
#include "PassInfo.h"
#include "PortSync.h"

#include "services/SchemaJson.h"
#include "services/ShaderIo.h"
#include "services/StateNodes.h"
#include "services/TargetSharing.h"

#include "gfx/rendergraph/GraphJson.h"
#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <map>
#include <set>

namespace Studio
{
	namespace
	{
		Json assetJson(const Gfx::Rg::PipelineAsset& a)
		{
			return Json::parse(gfxJsonStringify(Gfx::Rg::pipelineAssetToJson(a)));
		}

		bool commitPipeline(ViewportRenderer& scene, const std::string& id, const Gfx::Rg::PipelineAsset& next, PipelineEdits& edits)
		{
			Json before = assetJson(*scene.pipelines().asset(id));
			if (!scene.pipelines().set(id, next)) {
				return edits.warnings.push_back(tr(Msg::PipelineSyncFailed, id)), false;
			}
			scene.invalidateResources();
			const auto it = edits.items.find(id);
			edits.items[id] = { it != edits.items.end() ? it->second.first : std::move(before), assetJson(*scene.pipelines().asset(id)) };
			return true;
		}

		// サンプラーのノードの設定 { filter, address }。比較のサンプラー (SamplerComparisonState) につなぐと、比較のフィルターにする
		GfxStaticSamplerDesc samplerFromNode(const ShaderDecl& d, const Json& node)
		{
			GfxStaticSamplerDesc s = defaultSampler(d);
			std::string filter = node.value("filter", std::string("MinMagMipLinear"));
			if (d.type.find("Comparison") != std::string::npos) {
				filter = "Comparison" + filter;
			}
			const std::string address = node.value("address", std::string("Wrap"));
			applyJson(Json{ { "filter", filter }, { "addressU", address }, { "addressV", address }, { "addressW", address } }, s);
			return s;
		}

		std::string linkOf(const Json& links, const std::string& pass, const std::string& reg)
		{
			const Json p  = objectMember(links, pass);
			const auto it = p.find(reg);
			return it != p.end() && it->is_string() ? it->get<std::string>() : std::string();
		}

		// editor.samplerLinks (パス → { "s0": ノード名 }) をパイプラインの静的サンプラーに、editor.stateLinks を深度とブレンドのステートに反映する。
		// 同じパイプラインを使うほかのパスと設定が違えば、このパスのためにパイプラインを分ける
		void applySettingNodes(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph, PipelineEdits& edits)
		{
			const Json now = editorOf(graph), old = editorOf(scene.graph().desc());
			const Json links = objectMember(now, "samplerLinks"), oldLinks = objectMember(old, "samplerLinks"), nodes = objectMember(now, "samplers");
			const Json states = objectMember(now, "stateLinks"), oldStates = objectMember(old, "stateLinks");
			for (auto& pass : graph.passes) {
				const bool stated = states.contains(pass.name) || oldStates.contains(pass.name);
				if (pass.pipeline.empty() || (!stated && !links.contains(pass.name) && !oldLinks.contains(pass.name))) {
					continue;
				}
				const PassInfo info = collectPassInfo(scene, pass, false);
				if (!info.asset) {
					continue;
				}
				Gfx::Rg::PipelineAsset next = *info.asset;
				bool changed = false, split = false;
				std::set<uint32_t> seen;
				for (const ShaderDecl& d : info.decls) {
					if (d.cls != 's' || d.space != 0 || !seen.insert(d.reg).second) {
						continue;
					}
					const std::string reg = "s" + std::to_string(d.reg), link = linkOf(links, pass.name, reg);
					if (link.empty() && linkOf(oldLinks, pass.name, reg).empty()) {
						continue;   // つないだことがない: パイプラインに書いてあるまま
					}
					const GfxStaticSamplerDesc want = link.empty() ? defaultSampler(d) : samplerFromNode(d, objectMember(nodes, link));
					for (uint32_t i = 0; i < next.layout.numStaticSamplers; ++i) {
						GfxStaticSamplerDesc& s = next.layout.staticSamplers[i];
						if (s.shaderRegister != d.reg || s.registerSpace != 0) {
							continue;
						}
						if (s.filter == want.filter && s.addressU == want.addressU && s.addressV == want.addressV && s.addressW == want.addressW) {
							continue;
						}
						const GfxShaderVisibility vis = s.shaderVisibility;
						s = want;
						s.shaderVisibility = vis;
						changed = true;
						for (const auto& other : graph.passes) {
							if (&other != &pass && other.pipeline == pass.pipeline && linkOf(links, other.name, reg) != link) {
								split = true;
							}
						}
					}
				}
				if (stated && !next.compute && applyStateNodes(graph, pass, now, old, next.state.blendState, next.state.depthStencilState)) {
					changed = true;
					for (const auto& other : graph.passes) {   // 同じ設定になるパスとは、パイプラインを共有したまま
						if (&other != &pass && other.pipeline == pass.pipeline) {
							GfxGraphicsPipelineDesc theirs = info.asset->state;
							applyStateNodes(graph, other, now, old, theirs.blendState, theirs.depthStencilState);
							split |= structToJson(gfxStructInfo<GfxGraphicsPipelineDesc>(), &theirs) != structToJson(gfxStructInfo<GfxGraphicsPipelineDesc>(), &next.state);
						}
					}
				}
				if (!changed) {
					continue;
				}
				if (!split) {
					commitPipeline(scene, pass.pipeline, next, edits);
					continue;
				}
				std::string stem = pass.pipeline.substr(0, pass.pipeline.rfind(".json")) + "_";
				for (char c : pass.name) {
					stem += std::isalnum(static_cast<unsigned char>(c)) ? static_cast<char>(std::tolower(static_cast<unsigned char>(c))) : '_';
				}
				std::string id = stem + ".json";
				std::error_code ec;
				for (int k = 2; std::filesystem::exists(scene.assetRoot() / Gfx::Rg::pathFromUtf8(id), ec); ++k) {
					id = stem + std::to_string(k) + ".json";
				}
				Text error;
				if (!Gfx::Rg::writeTextFileAtomic(scene.assetRoot() / Gfx::Rg::pathFromUtf8(id), assetJson(next).dump(2) + "\n", RawError(error))) {
					edits.warnings.push_back(withReason(tr(Msg::PipelineSplitFailed, id), error));
					continue;
				}
				pass.pipeline = id;
			}
		}
	} // namespace

	Json editorOf(const Gfx::Rg::GraphDesc& g)
	{
		Json e = Json::parse(g.editor, nullptr, false);
		return e.is_object() ? e : Json::object();
	}

	bool setPipelineJson(ViewportRenderer& scene, const std::string& id, const Json& json)
	{
		GfxJson gj;
		Text error;
		Gfx::Rg::PipelineAsset next;
		if (!gfxJsonParse(json.dump(), gj, RawError(error)) || !Gfx::Rg::pipelineAssetFromJson(gj, next) || !scene.pipelines().set(id, next)) {
			return false;
		}
		scene.invalidateResources();
		return true;
	}

	void revertPipelines(ViewportRenderer& scene, const PipelineEdits& edits)
	{
		for (const auto& [id, e] : edits.items) {
			setPipelineJson(scene, id, e.first);
		}
	}

	UndoStack::Entry graphEntry(Text label, Json before, Json after, const PipelineEdits& edits)
	{
		if (edits.items.empty()) {
			return { std::move(label), "graph", "", std::move(before), std::move(after) };
		}
		Json pb = Json::object(), pa = Json::object();
		for (const auto& [id, e] : edits.items) {
			pb[id] = e.first;
			pa[id] = e.second;
		}
		return { std::move(label), "graphPipelines", "", { { "graph", std::move(before) }, { "pipelines", std::move(pb) } },
		         { { "graph", std::move(after) }, { "pipelines", std::move(pa) } } };
	}

	void prepareGraph(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph, PipelineEdits& edits)
	{
		// 1. 宣言に合わせて、パイプラインに足りない場所を足す
		for (const auto& pass : graph.passes) {
			if (pass.type == Gfx::Rg::PassType::Copy) {
				continue;
			}
			const PassInfo info = collectPassInfo(scene, pass, false);
			if (!info.asset) {
				continue;
			}
			Gfx::Rg::PipelineAsset next = *info.asset;
			Text error;
			if (ensureLayout(next.layout, info.decls, pass.content.kind == Gfx::Rg::ContentKind::DrawList, info.graphBound, &error)) {
				commitPipeline(scene, pass.pipeline, next, edits);
			}
			if (!error.empty()) {
				edits.warnings.push_back(tr(Msg::Located, pass.pipeline, error));
			}
		}
		// 2. 〇
		syncPortsWithShaders(scene, graph);
		// 同じ相手に書くパスは、前の結果を残し、深度を共有する
		for (const std::string& name : shareTargets(scene.graph().desc(), graph).enableDepth) {
			for (const auto& pass : graph.passes) {
				if (const Gfx::Rg::PipelineAsset* a = pass.name == name ? scene.pipelines().asset(pass.pipeline) : nullptr;
				    a && !a->compute && !a->state.depthStencilState.depthEnable) {
					Gfx::Rg::PipelineAsset next = *a;
					next.state.depthStencilState.depthEnable    = true;
					next.state.depthStencilState.depthWriteMask = GfxDepthWriteMask::All;
					commitPipeline(scene, pass.pipeline, next, edits);
				}
			}
		}
		// 深度の使い方 (R/W = DSV の出力、R = DSVRead の入力) を切り替えたら、パイプラインの書き込みも合わせる
		auto usesDepth = [](const Gfx::Rg::PassDesc& p, Gfx::Rg::Access as) {
			const auto& refs = as == Gfx::Rg::Access::DSV ? p.outputs : p.inputs;
			return std::any_of(refs.begin(), refs.end(), [&](const auto& r) { return r.as == as; });
		};
		for (const auto& pass : graph.passes) {
			const Gfx::Rg::PassDesc* old = scene.graph().desc().findPass(pass.name);
			if (!old || old->pipeline != pass.pipeline) {
				continue;
			}
			const bool toRead  = usesDepth(*old, Gfx::Rg::Access::DSV) && usesDepth(pass, Gfx::Rg::Access::DSVRead);
			const bool toWrite = usesDepth(*old, Gfx::Rg::Access::DSVRead) && usesDepth(pass, Gfx::Rg::Access::DSV);
			const Gfx::Rg::PipelineAsset* a = toRead || toWrite ? scene.pipelines().asset(pass.pipeline) : nullptr;
			if (!a || a->compute || (toWrite && a->state.blendState.renderTarget[0].blendEnable)) {   // 半透明などは書かないまま
				continue;
			}
			Gfx::Rg::PipelineAsset next = *a;
			next.state.depthStencilState.depthEnable    = true;
			next.state.depthStencilState.depthWriteMask = toWrite ? GfxDepthWriteMask::All : GfxDepthWriteMask::Zero;
			commitPipeline(scene, pass.pipeline, next, edits);
		}
		fillPortNames(scene, graph);
		// 3. 自作の定数は、どの b レジスタにつないだかを source に入れる (同じノードを別の cbuffer につなげるように)
		for (auto& pass : graph.passes) {
			const Gfx::Rg::PipelineAsset* a = pass.pipeline.empty() ? nullptr : scene.pipelines().asset(pass.pipeline);
			for (auto& c : pass.constants) {
				if (c.source.rfind("const:", 0) == 0 && a && c.bind.valid() && static_cast<uint32_t>(c.bind.param) < a->layout.numParameters) {
					const GfxRootParameter& rp = a->layout.parameters[c.bind.param];
					const auto slot = tableSlotRegister(a->layout, static_cast<uint32_t>(c.bind.param), c.bind.offset);
					c.source = c.source.substr(0, c.source.rfind("@b")) + "@b" + std::to_string(slot ? slot->reg : rp.shaderRegister);
				}
			}
		}
		// 4. サンプラー、深度の設定、重ね方
		applySettingNodes(scene, graph, edits);
	}
} // namespace Studio
