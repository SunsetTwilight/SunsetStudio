// ============================================================
//  editor/src/app/PortSync.cpp
//
//  ノードの入力 / 出力 (〇) をシェーダーに合わせる。決まりは PortSync.h。
// ============================================================
#include "PortSync.h"
#include "PassInfo.h"

#include "services/ShaderIo.h"

#include <algorithm>
#include <map>
#include <set>

namespace Studio
{
	namespace
	{
		// 名前を refs の中で重ならないようにする
		std::string uniquePortName(const std::vector<Gfx::Rg::PassResourceRef>& refs, const std::string& base)
		{
			auto taken = [&](const std::string& n) { return std::any_of(refs.begin(), refs.end(), [&](const auto& r) { return r.name == n; }); };
			std::string name = base;
			for (int k = 2; taken(name); ++k) {
				name = base + std::to_string(k);
			}
			return name;
		}

		bool syncPass(ViewportRenderer& scene, Gfx::Rg::PassDesc& pass)
		{
			using namespace Gfx::Rg;
			bool changed = false;
			auto add = [&](std::vector<PassResourceRef>& refs, PassResourceRef r) {
				r.name = uniquePortName(refs, r.name);
				refs.push_back(std::move(r));
				changed = true;
			};
			auto has = [](const std::vector<PassResourceRef>& refs, auto pred) { return std::any_of(refs.begin(), refs.end(), pred); };

			if (pass.type == PassType::Copy) {
				if (!has(pass.inputs, [](const auto& r) { return r.as == Access::CopySrc || r.as == Access::ResolveSrc; })) {
					PassResourceRef r;
					r.name = "src";
					r.as   = Access::CopySrc;
					add(pass.inputs, r);
				}
				if (!has(pass.outputs, [](const auto& r) { return r.as == Access::CopyDst || r.as == Access::ResolveDst; })) {
					PassResourceRef r;
					r.name = "dst";
					r.as   = Access::CopyDst;
					add(pass.outputs, r);
				}
				return changed;
			}

			const PassInfo info = collectPassInfo(scene, pass, false);
			if (!info.asset) {
				return false;
			}
			const GfxBindingLayoutDesc& l = info.asset->layout;

			// グラフのテーブル: 描画ノードはグラフがつないでいるものだけ (ほかは物体ごとのリソース)
			const bool drawList = pass.content.kind == ContentKind::DrawList;
			std::vector<uint32_t> tables, allTables;
			for (uint32_t prm = 0; prm < l.numParameters; ++prm) {
				if (l.parameters[prm].parameterType == GfxRootParameterType::DescriptorTable) {
					allTables.push_back(prm);
					if (!drawList || info.graphBound.count(prm)) {
						tables.push_back(prm);
					}
				}
			}

			// 今の入力 / 出力が指しているレジスタ
			auto key = [](char cls, uint32_t reg, uint32_t space) { return std::string(1, cls) + std::to_string(reg) + "/" + std::to_string(space); };
			std::set<std::string> covered;
			for (const auto* refs : { &pass.inputs, &pass.outputs }) {
				for (const auto& r : *refs) {
					if (r.bind.valid()) {
						if (const auto slot = tableSlotRegister(l, static_cast<uint32_t>(r.bind.param), r.bind.offset)) {
							covered.insert(key(slot->cls, slot->reg, slot->space));
						}
					}
				}
			}

			// t レジスタ → 入力の SRV、u レジスタ → 出力の UAV (宣言の順)
			for (const ShaderDecl& d : info.decls) {
				if (d.cls != 't' && d.cls != 'u') {
					continue;
				}
				if (covered.count(key(d.cls, d.reg, d.space))) {
					continue;
				}
				const auto pos = tablePosOfRegister(l, d.section == "graph" ? allTables : tables, d.cls, d.reg, d.space);
				if (!pos) {
					continue;   // グラフのテーブルの外 (物体ごとのリソース、またはパイプラインに場所がない)
				}
				covered.insert(key(d.cls, d.reg, d.space));
				PassResourceRef r;
				r.name = d.name;
				r.as   = d.cls == 'u' ? Access::UAV : Access::SRV;
				r.bind = { static_cast<int32_t>(pos->param), pos->offset };
				add(d.cls == 'u' ? pass.outputs : pass.inputs, r);
			}
			// b レジスタ → 定数。つなぐ相手は cbuffer の名前から選び、分からなければ "zero" (未接続。すべて 0)
			for (const ShaderDecl& d : info.decls) {
				if (d.cls != 'b' || (drawList && d.section != "graph" && !isLights(d))) {
					continue;   // 描画ノードでグラフがつないでいないものは、物体ごとの定数
				}
				const auto pos = constantPos(l, d.reg, d.space);
				if (!pos || std::any_of(pass.constants.begin(), pass.constants.end(), [&](const ConstantRef& c) {
						return c.bind.param == static_cast<int32_t>(pos->param) && c.bind.offset == pos->offset; })) {
					continue;
				}
				ConstantRef c;
				c.source = d.name == "Frame" ? "frame" : d.name == "Lights" ? "lights" : d.name == "Object" && drawList ? "object" : "zero";
				c.bind   = { static_cast<int32_t>(pos->param), pos->offset };
				pass.constants.push_back(std::move(c));
				changed = true;
			}
			if (info.asset->compute) {
				return changed;
			}

			// SV_Target<n> → 出力の RTV<n>。フォーマットはパイプラインの RTV のフォーマット (未接続のときのテクスチャ)
			const GfxGraphicsPipelineDesc& st = info.asset->state;
			for (const TargetDecl& t : info.targets) {
				if (has(pass.outputs, [&](const auto& r) { return r.as == Access::RTV && r.rtvIndex == t.index; })) {
					continue;
				}
				PassResourceRef r;
				r.name     = t.name.empty() ? "target" + std::to_string(t.index) : t.name;
				r.as       = Access::RTV;
				r.rtvIndex = t.index;
				r.load     = LoadOp::Auto;
				if (t.index < GFX_MAX_RENDER_TARGETS) {
					r.viewFormat = st.rtvFormats[t.index];
				}
				add(pass.outputs, r);
			}
			// 深度を使うパイプライン → 出力の DSV (読むだけの DSVRead があればそれでよい)
			if ((st.depthStencilState.depthEnable || st.depthStencilState.stencilEnable) &&
			    !has(pass.outputs, [](const auto& r) { return r.as == Access::DSV; }) &&
			    !has(pass.inputs, [](const auto& r) { return r.as == Access::DSVRead; })) {
				PassResourceRef r;
				r.name       = "depth";
				r.as         = Access::DSV;
				r.load       = LoadOp::Auto;
				r.viewFormat = st.dsvFormat;
				add(pass.outputs, r);
			}
			return changed;
		}
	} // namespace

	// 定義名のない入力 / 出力に、既定の名前を入れる: 届く先のシェーダーの変数 (入力 / UAV は register の変数、
	// RTV は SV_Target のメンバー)、なければつないだリソースの名前、なければ in<番号> / out<番号>。パスの中で重ならないようにする
	void fillPortNames(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph)
	{
		for (auto& pass : graph.passes) {
			const bool missing = std::any_of(pass.inputs.begin(), pass.inputs.end(), [](const auto& r) { return r.name.empty(); }) ||
			                     std::any_of(pass.outputs.begin(), pass.outputs.end(), [](const auto& r) { return r.name.empty(); });
			if (!missing) {
				continue;
			}
			const PassInfo info = collectPassInfo(scene, pass, false);
			const GfxBindingLayoutDesc* layout = info.asset ? &info.asset->layout : nullptr;
			auto fill = [&](std::vector<Gfx::Rg::PassResourceRef>& refs, bool output) {
				std::set<std::string> taken;
				for (const auto& r : refs) {
					if (!r.name.empty()) { taken.insert(r.name); }
				}
				for (size_t i = 0; i < refs.size(); ++i) {
					auto& r = refs[i];
					if (!r.name.empty()) {
						continue;
					}
					std::string name;
					if (output && r.as == Gfx::Rg::Access::RTV) {
						for (const TargetDecl& t : info.targets) {
							if (t.index == r.rtvIndex && !t.name.empty()) { name = t.name; }
						}
					} else if (r.bind.valid() && layout) {
						if (const auto slot = tableSlotRegister(*layout, static_cast<uint32_t>(r.bind.param), r.bind.offset)) {
							if (const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space)) { name = d->name; }
						}
					}
					if (name.empty() && !r.res.empty()) {
						name = shaderIdentifierFor(r.res[0] == '$' ? r.res.substr(1) : r.res, "");   // $backbuffer → backbuffer
					}
					if (name.empty()) {
						name = (output ? "out" : "in") + std::to_string(i);
					}
					std::string unique = name;
					for (int k = 2; taken.count(unique); ++k) {
						unique = name + std::to_string(k);
					}
					taken.insert(unique);
					r.name = unique;
				}
			};
			fill(pass.inputs, false);
			fill(pass.outputs, true);
		}
	}

	bool syncPortsWithShaders(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph)
	{
		bool changed = false;
		for (auto& pass : graph.passes) {
			changed |= syncPass(scene, pass);
		}
		return changed;
	}
} // namespace Studio
