// ============================================================
//  editor/src/app/LinkageJson.cpp
//
//  パスの入力 / 出力とシェーダーの宣言のつながりを、UI に送る JSON にする。形は LinkageJson.h。
// ============================================================
#include "LinkageJson.h"
#include "GraphPrepare.h"
#include "PassInfo.h"

#include "services/SchemaJson.h"
#include "services/ShaderIo.h"

#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <map>
#include <set>

namespace Studio
{
	namespace
	{
		Json declJson(const ShaderDecl& d)
		{
			return { { "name", d.name }, { "type", d.type }, { "cls", std::string(1, d.cls) }, { "reg", d.reg }, { "space", d.space },
			         { "register", regName(d.cls, d.reg, d.space) }, { "used", d.used }, { "file", d.file }, { "line", d.line } };
		}

		std::string formatName(GfxFormat f)
		{
			const char* n = f == GfxFormat::Unknown ? nullptr : gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(f));
			return n ? n : "";
		}

		// 入力 / 出力のフォーマット: 参照の format、つないだリソースのフォーマット、未接続の出力ならエンジンが作るテクスチャ。
		// インポート ($backbuffer など) と未接続の入力は分からない (空)
		std::string refFormat(ViewportRenderer& scene, const Gfx::Rg::PassDesc& pass, const Gfx::Rg::PassResourceRef& r, size_t index, bool output)
		{
			if (r.viewFormat != GfxFormat::Unknown) {
				return formatName(r.viewFormat);
			}
			const Gfx::Rg::GraphAsset& g = scene.graph();
			if (!r.res.empty()) {
				const std::string base = r.res.substr(0, r.res.find('@'));   // name@prev
				for (const auto& d : g.desc().resources) {
					if (d.name == base && d.kind == Gfx::Rg::ResourceKind::Texture) {
						return formatName(d.format);
					} else if (d.name == base && d.kind == Gfx::Rg::ResourceKind::Imported && base[0] != '$') {
						// 指定した画像 (ViewportRenderer::importImages)
						const Json e = editorOf(g.desc());
						const Json images = e.value("images", Json::object());
						const Json image  = images.value(base, Json::object());
						return image.value("srgb", true) ? "R8G8B8A8_Unorm_sRGB" : "R8G8B8A8_Unorm";
					}
				}
				return {};
			}
			if (!output) {
				return {};
			}
			const std::string gen = pass.name + "." + (r.name.empty() ? "out" + std::to_string(index) : r.name);
			if (const Gfx::Rg::ResourceInfo* info = g.compiled().findResource(gen)) {
				if (const Gfx::Rg::ResourceDesc* d = g.compiled().resourceDesc(g.desc(), *info)) {
					return formatName(d->format);
				}
			}
			return {};
		}

		// 入力 / 出力の型 (届く先のシェーダーの変数 / SV_Target の型)、フォーマット、型のずれ
		Json portTypeJson(ViewportRenderer& scene, const PassInfo& info, const Gfx::Rg::PassResourceRef& r, size_t index, bool output)
		{
			Json x = { { "index", index } };
			std::string type;
			if (output && r.as == Gfx::Rg::Access::RTV) {
				for (const TargetDecl& t : info.targets) {
					if (t.index == r.rtvIndex) { type = t.type; }
				}
			} else if (r.bind.valid() && info.asset) {
				if (const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset)) {
					if (const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space)) { type = d->type; }
				}
			}
			// シェーダーにない (宣言を消した): RTV の SV_Target、bind の届く先の変数
			Text        missing;
			if (info.asset && !info.stages.empty()) {
				if (output && r.as == Gfx::Rg::Access::RTV) {
					if (std::none_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == r.rtvIndex; })) {
						missing = tr(Msg::OutputNotDeclared, r.rtvIndex);
					}
				} else if (r.bind.valid()) {
					const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset);
					if (!slot) {
						missing = tr(Msg::BindOutsideTable);
					} else if (!findDecl(info, slot->cls, slot->reg, slot->space)) {
						missing = tr(Msg::RegisterNotDeclared, regName(slot->cls, slot->reg, slot->space));
					}
				}
			}
			if (!missing.empty()) { x["missing"] = missing; }
			const std::string format = refFormat(scene, *info.pass, r, index, output);
			if (!type.empty())   { x["type"]   = type; }
			if (!format.empty()) { x["format"] = format; }
			if (const Text mm = typeMismatch(type, format); !mm.empty()) {
				x["mismatch"] = mm;
			}
			return x;
		}

		// パスのシェーダーがライトをどう使うか: "all" = cbuffer Lights (すべてのライト)、"direction" = フレームの gLightDir だけ
		// (最初の平行光源の向き)、使わなければ null。cbuffer Lights は宣言を読んでいれば "all" (ライトをつないでから、中で使えるように。
		// 使っていないとコンパイルした結果には残らないので、ファイルの宣言も見る)。cbuffer の変数ごとの使用は分からないので、
		// gLightDir はファイルの文字で見る
		const char* lightUse(ViewportRenderer& scene, const PassInfo& info)
		{
			if (!info.asset) {
				return nullptr;
			}
			const GfxBindingLayoutDesc& l = info.asset->layout;
			bool frame = false;
			for (const auto& c : info.pass->constants) {
				frame = frame || c.source == "frame";
				if (c.source != "lights" || !c.bind.valid() || static_cast<uint32_t>(c.bind.param) >= l.numParameters) {
					continue;
				}
				const GfxRootParameter& rp = l.parameters[c.bind.param];
				const auto slot = tableSlotRegister(l, static_cast<uint32_t>(c.bind.param), c.bind.offset);
				const uint32_t reg = slot ? slot->reg : rp.shaderRegister, space = slot ? slot->space : rp.registerSpace;
				const bool declared = std::any_of(info.decls.begin(), info.decls.end(), [&](const ShaderDecl& d) { return isLights(d) && d.reg == reg && d.space == space; });
				if (declared || !scene.nodeResources().cbufferLayout(*info.pass, reg, space).vars.empty()) {
					return "all";
				}
			}
			return frame && info.sun ? "direction" : nullptr;
		}

		// graph.portTypes: 定数とサンプラーの〇、入出力の宣言ファイル、同じシェーダーを使うほかのパス
		void addIoJson(ViewportRenderer& scene, const PassInfo& info, Json& out)
		{
			const Gfx::Rg::PassDesc& pass = *info.pass;
			Json constants = Json::array(), samplers = Json::array(), shared = Json::array();
			if (info.asset && !info.asset->compute) {   // 深度と重ね方の〇に出す、パイプラインの今の設定
				const auto& st    = info.asset->state;
				Json        blend = Json::array();
				for (const auto& o : pass.outputs) {
					if (o.as == Gfx::Rg::Access::RTV && o.rtvIndex < GFX_MAX_RENDER_TARGETS) {
						Json b      = structToJson(gfxStructInfo<GfxRenderTargetBlendDesc>(), &st.blendState.renderTarget[st.blendState.independentBlendEnable ? o.rtvIndex : 0]);
						b["target"] = o.rtvIndex;
						blend.push_back(std::move(b));
					}
				}
				out["state"] = { { "depth", structToJson(gfxStructInfo<GfxDepthStencilStateDesc>(), &st.depthStencilState) }, { "blend", std::move(blend) } };
			}
			if (info.asset) {
				const GfxBindingLayoutDesc& l = info.asset->layout;
				for (size_t i = 0; i < pass.constants.size(); ++i) {
					const auto& c = pass.constants[i];
					if (!c.bind.valid() || static_cast<uint32_t>(c.bind.param) >= l.numParameters) {
						continue;
					}
					const GfxRootParameter& rp = l.parameters[c.bind.param];
					const auto     slot  = tableSlotRegister(l, static_cast<uint32_t>(c.bind.param), c.bind.offset);
					const uint32_t reg   = slot ? slot->reg : rp.shaderRegister, space = slot ? slot->space : rp.registerSpace;
					const ShaderDecl* d  = findDecl(info, 'b', reg, space);
					Json x = { { "index", i }, { "name", d ? d->name : regName('b', reg, space) }, { "register", regName('b', reg, space) } };
					if (!d) {
						x["missing"] = tr(Msg::RegisterNotDeclared, regName('b', reg, space));
					}
					constants.push_back(std::move(x));
				}
				std::set<uint32_t> seen;
				for (const ShaderDecl& d : info.decls) {
					if (d.cls != 's' || d.space != 0 || !seen.insert(d.reg).second) {
						continue;
					}
					Json x = { { "register", "s" + std::to_string(d.reg) }, { "name", d.name }, { "comparison", d.type.find("Comparison") != std::string::npos } };
					for (uint32_t i = 0; i < l.numStaticSamplers; ++i) {
						if (l.staticSamplers[i].shaderRegister == d.reg && l.staticSamplers[i].registerSpace == 0) {
							x["filter"]  = gfxEnumName(gfxEnumInfo<GfxFilter>(), static_cast<uint64_t>(l.staticSamplers[i].filter));
							x["address"] = gfxEnumName(gfxEnumInfo<GfxTextureAddressMode>(), static_cast<uint64_t>(l.staticSamplers[i].addressU));
						}
					}
					samplers.push_back(std::move(x));
				}
				const std::string file = info.asset->compute ? info.asset->cs.file : info.asset->ps.file;
				out["shader"] = file;
				for (const auto& p : scene.graph().desc().passes) {
					if (p.name != pass.name && !p.pipeline.empty()) {
						if (const Gfx::Rg::PipelineAsset* a = scene.pipelines().asset(p.pipeline)) {
							if ((a->compute ? a->cs.file : a->ps.file) == file) {
								shared.push_back(p.name);
							}
						}
					}
				}
			}
			if (const char* light = lightUse(scene, info)) {
				out["light"] = light;
			}
			out["constants"] = std::move(constants);
			out["samplers"]  = std::move(samplers);
			out["shared"]    = std::move(shared);
			out["io"]        = info.io;
		}

		// 自作の定数のノード → 値の欄 (つないだ cbuffer の変数。シェーダーが使っているものだけ分かる)
		Json constNodesJson(ViewportRenderer& scene)
		{
			Json out = Json::object();
			for (const auto& pass : scene.graph().desc().passes) {
				for (const auto& c : pass.constants) {
					const size_t at = c.source.rfind("@b");
					if (c.source.rfind("const:", 0) != 0 || at == std::string::npos) {
						continue;
					}
					Json& vars = out[c.source.substr(6, at - 6)];
					if (vars.is_null()) { vars = Json::array(); }
					for (const CBufferVar& v : scene.nodeResources().cbufferLayout(pass, static_cast<uint32_t>(std::stoul(c.source.substr(at + 2))), 0).vars) {
						if (std::none_of(vars.begin(), vars.end(), [&](const Json& x) { return x["name"] == v.name; })) {
							vars.push_back({ { "name", v.name }, { "type", cbufferKindName(v.kind) }, { "rows", v.rows }, { "columns", v.columns }, { "elements", v.elements } });
						}
					}
				}
			}
			return out;
		}
	} // namespace

	Json linkageJson(ViewportRenderer& scene, const std::string& passName)
	{
		const PassInfo info = collectPassInfo(scene, passName);
		Json j = { { "pass", passName } };
		if (!info.pass) {
			return j["error"] = info.error, j;
		}
		j["pipeline"] = info.pass->pipeline;
		if (!info.error.empty()) {
			j["error"] = info.error;
		}
		Json stages = Json::array();
		for (const auto& s : info.stages) {
			stages.push_back({ { "stage", s.stage }, { "file", s.file } });
		}
		j["stages"] = std::move(stages);

		const GfxBindingLayoutDesc* layout = info.asset ? &info.asset->layout : nullptr;
		std::set<std::string> covered;   // つないでいるレジスタ ("t0" など)
		auto refJson = [&](const Gfx::Rg::PassResourceRef& r, size_t index, bool output) {
			Json x = portTypeJson(scene, info, r, index, output);
			const std::string as = std::string(Gfx::Rg::nameOf(r.as));
			if (output && r.as == Gfx::Rg::Access::RTV) {
				x["target"] = r.rtvIndex;
				const auto t = std::find_if(info.targets.begin(), info.targets.end(), [&](const TargetDecl& d) { return d.index == r.rtvIndex; });
				if (t != info.targets.end()) {
					x["status"] = "ok";
					x["var"]    = { { "name", t->name.empty() ? "SV_Target" + std::to_string(t->index) : t->name }, { "line", t->line } };
				} else {
					x["status"] = info.targets.empty() && info.stages.empty() ? "none" : "noDecl";
				}
				return x;
			}
			if (!r.bind.valid() || !layout) {
				return x["status"] = "none", x;
			}
			const auto slot = tableSlotRegister(*layout, static_cast<uint32_t>(r.bind.param), r.bind.offset);
			if (!slot) {
				return x["status"] = "noSlot", x;
			}
			x["register"] = regName(slot->cls, slot->reg, slot->space);
			covered.insert(std::string(1, slot->cls) + std::to_string(slot->reg) + "/" + std::to_string(slot->space));
			const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space);
			if (!d) {
				return x["status"] = "noDecl", x;
			}
			x["var"]    = declJson(*d);
			x["status"] = d->used ? "ok" : "unused";
			(void)as;
			return x;
		};
		Json inputs = Json::array(), outputs = Json::array();
		for (size_t i = 0; i < info.pass->inputs.size(); ++i) {
			inputs.push_back(refJson(info.pass->inputs[i], i, false));
		}
		for (size_t i = 0; i < info.pass->outputs.size(); ++i) {
			outputs.push_back(refJson(info.pass->outputs[i], i, true));
		}
		j["inputs"]  = std::move(inputs);
		j["outputs"] = std::move(outputs);

		// どの入力 / 出力もつないでいないテクスチャ / UAV の宣言 (物体ごとのリソースのテーブルが指すものは除く)
		std::set<std::string> perObject;
		if (layout) {
			for (uint32_t p = 0; p < layout->numParameters; ++p) {
				if (info.graphBound.count(p) || layout->parameters[p].parameterType != GfxRootParameterType::DescriptorTable) {
					continue;
				}
				for (uint32_t off = 0; off < 256; ++off) {
					const auto s = tableSlotRegister(*layout, p, off);
					if (!s) { break; }
					perObject.insert(std::string(1, s->cls) + std::to_string(s->reg) + "/" + std::to_string(s->space));
				}
			}
		}
		Json unconnected = Json::array();
		for (const ShaderDecl& d : info.decls) {
			if (d.cls != 't' && d.cls != 'u') {
				continue;
			}
			const std::string key = std::string(1, d.cls) + std::to_string(d.reg) + "/" + std::to_string(d.space);
			if (covered.count(key) || perObject.count(key)) {
				continue;
			}
			Json x = declJson(d);
			x["perObject"] = false;
			unconnected.push_back(std::move(x));
		}
		j["unconnected"] = std::move(unconnected);

		// SV_Target で、どの RTV も書いていないもの
		Json targets = Json::array();
		for (const TargetDecl& t : info.targets) {
			bool connected = false;
			for (const auto& o : info.pass->outputs) {
				if (o.as == Gfx::Rg::Access::RTV && o.rtvIndex == t.index) {
					connected = true;
				}
			}
			targets.push_back({ { "index", t.index }, { "name", t.name }, { "line", t.line }, { "connected", connected } });
		}
		j["targets"] = std::move(targets);
		return j;
	}

	Json portTypesJson(ViewportRenderer& scene)
	{
		Json passes = Json::object();
		for (const auto& pass : scene.graph().desc().passes) {
			const PassInfo info = collectPassInfo(scene, pass, false);
			Json inputs = Json::array(), outputs = Json::array();
			for (size_t i = 0; i < pass.inputs.size(); ++i) {
				inputs.push_back(portTypeJson(scene, info, pass.inputs[i], i, false));
			}
			for (size_t i = 0; i < pass.outputs.size(); ++i) {
				outputs.push_back(portTypeJson(scene, info, pass.outputs[i], i, true));
			}
			passes[pass.name] = { { "inputs", std::move(inputs) }, { "outputs", std::move(outputs) } };
			addIoJson(scene, info, passes[pass.name]);
		}
		return { { "revision", scene.graph().revision() }, { "passes", std::move(passes) }, { "constants", constNodesJson(scene) } };
	}
} // namespace Studio
