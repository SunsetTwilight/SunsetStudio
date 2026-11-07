// ============================================================
//  editor/src/app/EditorLinkage.cpp
//
//  パスの入力 / 出力と、パイプライン、シェーダーの宣言のつながり (2026-10-22)。
//    pass.linkage  { pass } → { pipeline, stages: [{ stage, file }], inputs: [{ index, slot?, var?, status }],
//                  outputs: [{ index, target? / slot?, var?, status }], unconnected: [{ name, type, cls, reg, space, used, file, line }],
//                  targets: [{ index, name, line, connected }] }。入力 / 出力には type (シェーダーの型)、format、mismatch (型のずれ) も
//    graph.portTypes {} → { revision, passes: { <パス>: { inputs: [{ index, type?, format?, mismatch? }], outputs: [...] } } }
//                  status: "ok" / "noDecl" (届く先の宣言がない) / "unused" (宣言しているがシェーダーが使っていない) /
//                          "noSlot" (bind がテーブルの外) / "none" (シェーダーの変数を使わない使い方)
//    pass.declare  { pass, kind: "input" | "output", index } → シェーダーのファイルに宣言を書き足す (ホットリロードで反映)
//                  入力 (SRV) は `Texture2D <名前> : register(tN);`、出力の RTV は SV_Target のメンバー、UAV は RWTexture2D
//    graph.syncPorts {} → { changed }。入力 / 出力をシェーダーに合わせて足す (変えたら履歴に入れる)。シェーダーの再読み込みのあとに呼ぶ
//  ノードの入力 / 出力 (〇) はシェーダーで決まる (syncPortsWithShaders。graph.set でも行う):
//    ・入力: グラフのテーブルが指す t レジスタの宣言 → SRV。出力: u レジスタ → UAV、PS の SV_Target<n> → RTV<n>、深度を使うパイプライン → DSV
//    ・グラフのテーブル: 描画ノード (drawList) はグラフがつないでいるテーブルだけ (ほかは物体ごとのリソース)、ほかのパスはすべてのテーブル
//    ・Copy のパスは、コピー元 (CopySrc) と先 (CopyDst) を 1 つずつ
//    ・足すだけ。シェーダーから消えた宣言の入力 / 出力は残し、graph.portTypes の missing で ⚠ を出す
//  シェーダーの宣言は、ファイル (と 1 段の #include) の文字と、リフレクションの両方から集める (services/PassLinkage.h)。
// ============================================================
#include "EditorApp.h"

#include "services/PassLinkage.h"

#include "gfx/rendergraph/GraphAsset.h"
#include "gfx/rendergraph/GraphJson.h"
#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <map>
#include <sstream>
#include <regex>
#include <set>

namespace studio
{
namespace
{
struct StageText
{
	std::string stage;   // "vs" / "ps" / "cs"
	std::string file;    // アセットのパス
	std::string text;
};

char clsOf(GfxShaderInputType t)
{
	switch (t)
	{
	case GfxShaderInputType::CBuffer: return 'b';
	case GfxShaderInputType::Sampler: return 's';
	case GfxShaderInputType::Texture:
	case GfxShaderInputType::TBuffer:
	case GfxShaderInputType::Structured:
	case GfxShaderInputType::ByteAddress:
	case GfxShaderInputType::RTAccelerationStructure: return 't';
	default: return 'u';
	}
}

std::string regName(char cls, uint32_t reg, uint32_t space)
{
	return std::string(1, cls) + std::to_string(reg) + (space ? " (space" + std::to_string(space) + ")" : "");
}

// パスと、そのパイプラインの宣言を集める
struct PassInfo
{
	const gfx::rg::PassDesc*       pass  = nullptr;
	const gfx::rg::PipelineAsset*  asset = nullptr;
	std::vector<StageText>         stages;
	std::vector<ShaderDecl>        decls;     // ファイルとリフレクションをまとめたもの
	std::vector<TargetDecl>        targets;   // PS の SV_Target
	std::set<uint32_t>             graphBound;
	std::string                    error;
};

// reflect = false ならファイルの文字だけ読む (シェーダーをコンパイルしない)
PassInfo collectFor(ViewportRenderer& scene, const gfx::rg::PassDesc& pass, bool reflect = true)
{
	PassInfo info;
	info.pass = &pass;
	for (const auto& c : info.pass->constants) if (c.bind.valid()) info.graphBound.insert(static_cast<uint32_t>(c.bind.param));
	for (const auto* refs : { &info.pass->inputs, &info.pass->outputs })
		for (const auto& r : *refs) if (r.bind.valid()) info.graphBound.insert(static_cast<uint32_t>(r.bind.param));
	if (info.pass->pipeline.empty())
		return info;   // Copy のパス
	info.asset = scene.pipelines().asset(info.pass->pipeline);
	if (!info.asset)
		return info.error = "パイプライン '" + info.pass->pipeline + "' を読めません", info;

	struct Stage { const char* name; const gfx::rg::ShaderStageAsset* asset; ShaderStage stage; };
	std::vector<Stage> stages;
	if (info.asset->compute)
		stages.push_back({ "cs", &info.asset->cs, ShaderStage::Compute });
	else
	{
		stages.push_back({ "vs", &info.asset->vs, ShaderStage::Vertex });
		stages.push_back({ "ps", &info.asset->ps, ShaderStage::Fragment });
	}
	static const std::regex inc(R"re(^\s*#\s*include\s*"([^"]+)")re");
	for (const Stage& sg : stages)
	{
		const std::string stage = sg.name;
		const gfx::rg::ShaderStageAsset& st = *sg.asset;
		if (!st.used())
			continue;
		StageText t{ stage, st.file, {} };
		gfx::rg::readTextFile(scene.assetRoot() / gfx::rg::pathFromUtf8(st.file), t.text);
		for (auto& d : parseShaderDecls(t.text, st.file))
			info.decls.push_back(d);
		// 1 段の #include (ファイルと同じフォルダからの相対パス)
		const std::string dir = st.file.find('/') != std::string::npos ? st.file.substr(0, st.file.rfind('/') + 1) : std::string();
		std::istringstream lines(t.text);
		for (std::string line; std::getline(lines, line);)
		{
			std::smatch m;
			if (!std::regex_search(line, m, inc))
				continue;
			const std::string rel = dir + m[1].str();
			std::string text;
			if (gfx::rg::readTextFile(scene.assetRoot() / gfx::rg::pathFromUtf8(rel), text))
				for (auto& d : parseShaderDecls(text, rel))
					info.decls.push_back(d);
		}
		if (stage == "ps")
			info.targets = parseTargets(t.text);
		// リフレクション: 使っている変数に印。ファイルで分からなかったもの (register を書いていない) を足す
		std::string err;
		if (!reflect)
		{
			info.stages.push_back(std::move(t));
			continue;
		}
		if (auto r = scene.nodeResources().reflectStage(st, sg.stage, err))
		{
			for (uint32_t b = 0; b < r->bindingCount && b < GFX_MAX_SHADER_BINDINGS; ++b)
			{
				const GfxShaderBinding& bd = r->bindings[b];
				const char cls = clsOf(bd.type);
				auto it = std::find_if(info.decls.begin(), info.decls.end(), [&](const ShaderDecl& d) {
					return d.cls == cls && d.reg == bd.bindPoint && d.space == bd.space;
				});
				if (it != info.decls.end())
					it->used = true;
				else
				{
					ShaderDecl d;
					d.name  = bd.name;
					d.cls   = cls;
					d.reg   = bd.bindPoint;
					d.space = bd.space;
					d.used  = true;
					d.type  = cls == 't' ? "Texture" : cls == 'u' ? "RWTexture" : cls == 'b' ? "cbuffer" : "Sampler";
					info.decls.push_back(d);
				}
			}
		}
		else if (info.error.empty())
			info.error = err;
		info.stages.push_back(std::move(t));
	}
	return info;
}

PassInfo collect(ViewportRenderer& scene, const std::string& passName)
{
	for (const auto& p : scene.graph().desc().passes)
		if (p.name == passName)
			return collectFor(scene, p);
	PassInfo info;
	info.error = "パス " + passName + " はありません";
	return info;
}

const ShaderDecl* findDecl(const PassInfo& info, char cls, uint32_t reg, uint32_t space)
{
	for (const ShaderDecl& d : info.decls)
		if (d.cls == cls && d.reg == reg && d.space == space)
			return &d;
	return nullptr;
}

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
std::string refFormat(ViewportRenderer& scene, const gfx::rg::PassDesc& pass, const gfx::rg::PassResourceRef& r, size_t index, bool output)
{
	if (r.viewFormat != GfxFormat::Unknown)
		return formatName(r.viewFormat);
	const gfx::rg::GraphAsset& g = scene.graph();
	if (!r.res.empty())
	{
		const std::string base = r.res.substr(0, r.res.find('@'));   // name@prev
		for (const auto& d : g.desc().resources)
			if (d.name == base && d.kind == gfx::rg::ResourceKind::Texture)
				return formatName(d.format);
		return {};
	}
	if (!output)
		return {};
	const std::string gen = pass.name + "." + (r.name.empty() ? "out" + std::to_string(index) : r.name);
	if (const gfx::rg::ResourceInfo* info = g.compiled().findResource(gen))
		if (const gfx::rg::ResourceDesc* d = g.compiled().resourceDesc(g.desc(), *info))
			return formatName(d->format);
	return {};
}

// 入力 / 出力の型 (届く先のシェーダーの変数 / SV_Target の型)、フォーマット、型のずれ
Json portTypeJson(ViewportRenderer& scene, const PassInfo& info, const gfx::rg::PassResourceRef& r, size_t index, bool output)
{
	Json x = { { "index", index } };
	std::string type;
	if (output && r.as == gfx::rg::Access::RTV)
	{
		for (const TargetDecl& t : info.targets)
			if (t.index == r.rtvIndex) type = t.type;
	}
	else if (r.bind.valid() && info.asset)
	{
		if (const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset))
			if (const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space)) type = d->type;
	}
	// シェーダーにない (宣言を消した): RTV の SV_Target、bind の届く先の変数
	std::string missing;
	if (info.asset && !info.stages.empty())
	{
		if (output && r.as == gfx::rg::Access::RTV)
		{
			if (std::none_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == r.rtvIndex; }))
				missing = "シェーダーに SV_Target" + std::to_string(r.rtvIndex) + " がありません";
		}
		else if (r.bind.valid())
		{
			const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset);
			if (!slot)
				missing = "bind がパイプラインのテーブルの外です";
			else if (!findDecl(info, slot->cls, slot->reg, slot->space))
				missing = "シェーダーに " + regName(slot->cls, slot->reg, slot->space) + " の宣言がありません";
		}
	}
	if (!missing.empty()) x["missing"] = missing;
	const std::string format = refFormat(scene, *info.pass, r, index, output);
	if (!type.empty())   x["type"]   = type;
	if (!format.empty()) x["format"] = format;
	if (const std::string mm = typeMismatch(type, format); !mm.empty())
		x["mismatch"] = mm;
	return x;
}

Json linkageJson(ViewportRenderer& scene, const std::string& passName)
{
	const PassInfo info = collect(scene, passName);
	Json j = { { "pass", passName } };
	if (!info.pass)
		return j["error"] = info.error, j;
	j["pipeline"] = info.pass->pipeline;
	if (!info.error.empty())
		j["error"] = info.error;
	Json stages = Json::array();
	for (const auto& s : info.stages)
		stages.push_back({ { "stage", s.stage }, { "file", s.file } });
	j["stages"] = std::move(stages);

	const GfxBindingLayoutDesc* layout = info.asset ? &info.asset->layout : nullptr;
	std::set<std::string> covered;   // つないでいるレジスタ ("t0" など)
	auto refJson = [&](const gfx::rg::PassResourceRef& r, size_t index, bool output) {
		Json x = portTypeJson(scene, info, r, index, output);
		const std::string as = std::string(gfx::rg::nameOf(r.as));
		if (output && r.as == gfx::rg::Access::RTV)
		{
			x["target"] = r.rtvIndex;
			const auto t = std::find_if(info.targets.begin(), info.targets.end(), [&](const TargetDecl& d) { return d.index == r.rtvIndex; });
			if (t != info.targets.end())
			{
				x["status"] = "ok";
				x["var"]    = { { "name", t->name.empty() ? "SV_Target" + std::to_string(t->index) : t->name }, { "line", t->line } };
			}
			else
				x["status"] = info.targets.empty() && info.stages.empty() ? "none" : "noDecl";
			return x;
		}
		if (!r.bind.valid() || !layout)
			return x["status"] = "none", x;
		const auto slot = tableSlotRegister(*layout, static_cast<uint32_t>(r.bind.param), r.bind.offset);
		if (!slot)
			return x["status"] = "noSlot", x;
		x["register"] = regName(slot->cls, slot->reg, slot->space);
		covered.insert(std::string(1, slot->cls) + std::to_string(slot->reg) + "/" + std::to_string(slot->space));
		const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space);
		if (!d)
			return x["status"] = "noDecl", x;
		x["var"]    = declJson(*d);
		x["status"] = d->used ? "ok" : "unused";
		(void)as;
		return x;
	};
	Json inputs = Json::array(), outputs = Json::array();
	for (size_t i = 0; i < info.pass->inputs.size(); ++i)  inputs.push_back(refJson(info.pass->inputs[i], i, false));
	for (size_t i = 0; i < info.pass->outputs.size(); ++i) outputs.push_back(refJson(info.pass->outputs[i], i, true));
	j["inputs"]  = std::move(inputs);
	j["outputs"] = std::move(outputs);

	// どの入力 / 出力もつないでいないテクスチャ / UAV の宣言 (物体ごとのリソースのテーブルが指すものは除く)
	std::set<std::string> perObject;
	if (layout)
		for (uint32_t p = 0; p < layout->numParameters; ++p)
		{
			if (info.graphBound.count(p) || layout->parameters[p].parameterType != GfxRootParameterType::DescriptorTable)
				continue;
			for (uint32_t off = 0; off < 256; ++off)
			{
				const auto s = tableSlotRegister(*layout, p, off);
				if (!s) break;
				perObject.insert(std::string(1, s->cls) + std::to_string(s->reg) + "/" + std::to_string(s->space));
			}
		}
	Json unconnected = Json::array();
	for (const ShaderDecl& d : info.decls)
	{
		if (d.cls != 't' && d.cls != 'u')
			continue;
		const std::string key = std::string(1, d.cls) + std::to_string(d.reg) + "/" + std::to_string(d.space);
		if (covered.count(key) || perObject.count(key))
			continue;
		Json x = declJson(d);
		x["perObject"] = false;
		unconnected.push_back(std::move(x));
	}
	j["unconnected"] = std::move(unconnected);

	// SV_Target で、どの RTV も書いていないもの
	Json targets = Json::array();
	for (const TargetDecl& t : info.targets)
	{
		bool connected = false;
		for (const auto& o : info.pass->outputs)
			if (o.as == gfx::rg::Access::RTV && o.rtvIndex == t.index)
				connected = true;
		targets.push_back({ { "index", t.index }, { "name", t.name }, { "line", t.line }, { "connected", connected } });
	}
	j["targets"] = std::move(targets);
	return j;
}

// リソースのフォーマットから、宣言の型
std::string srvTypeFor(const gfx::rg::GraphDesc& g, const std::string& res)
{
	for (const auto& r : g.resources)
		if (r.name == res)
		{
			const std::string f = gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(r.format)) ? gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(r.format)) : "";
			if (f.rfind("D", 0) == 0 || f == "R32_Float" || f == "R16_Float") return "Texture2D<float>";
			if (f.find("Uint") != std::string::npos) return "Texture2D<uint>";
			return "Texture2D";
		}
	return "Texture2D";
}
// 出力のフォーマット (つないだリソース、未接続なら参照の format) から、SV_Target のメンバーの型
std::string rtvTypeFor(const gfx::rg::GraphDesc& g, const gfx::rg::PassResourceRef& ref)
{
	GfxFormat f = ref.viewFormat;
	for (const auto& r : g.resources)
		if (r.name == ref.res)
			f = r.format;
	const char* n = gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(f));
	return n && std::string(n).find("Uint") != std::string::npos ? "uint" : "float4";
}
} // namespace

// 定義名のない入力 / 出力に、既定の名前を入れる: 届く先のシェーダーの変数 (入力 / UAV は register の変数、
// RTV は SV_Target のメンバー)、なければつないだリソースの名前、なければ in<番号> / out<番号>。パスの中で重ならないようにする
void fillPortNames(ViewportRenderer& scene, gfx::rg::GraphDesc& graph)
{
	for (auto& pass : graph.passes)
	{
		const bool missing = std::any_of(pass.inputs.begin(), pass.inputs.end(), [](const auto& r) { return r.name.empty(); }) ||
		                     std::any_of(pass.outputs.begin(), pass.outputs.end(), [](const auto& r) { return r.name.empty(); });
		if (!missing)
			continue;
		const PassInfo info = collectFor(scene, pass, false);
		const GfxBindingLayoutDesc* layout = info.asset ? &info.asset->layout : nullptr;
		auto fill = [&](std::vector<gfx::rg::PassResourceRef>& refs, bool output) {
			std::set<std::string> taken;
			for (const auto& r : refs)
				if (!r.name.empty()) taken.insert(r.name);
			for (size_t i = 0; i < refs.size(); ++i)
			{
				auto& r = refs[i];
				if (!r.name.empty())
					continue;
				std::string name;
				if (output && r.as == gfx::rg::Access::RTV)
				{
					for (const TargetDecl& t : info.targets)
						if (t.index == r.rtvIndex && !t.name.empty()) name = t.name;
				}
				else if (r.bind.valid() && layout)
				{
					if (const auto slot = tableSlotRegister(*layout, static_cast<uint32_t>(r.bind.param), r.bind.offset))
						if (const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space)) name = d->name;
				}
				if (name.empty() && !r.res.empty())
					name = shaderIdentifierFor(r.res[0] == '$' ? r.res.substr(1) : r.res, "");   // $backbuffer → backbuffer
				if (name.empty())
					name = (output ? "out" : "in") + std::to_string(i);
				std::string unique = name;
				for (int k = 2; taken.count(unique); ++k)
					unique = name + std::to_string(k);
				taken.insert(unique);
				r.name = unique;
			}
		};
		fill(pass.inputs, false);
		fill(pass.outputs, true);
	}
}

namespace
{
// 名前を refs の中で重ならないようにする
std::string uniquePortName(const std::vector<gfx::rg::PassResourceRef>& refs, const std::string& base)
{
	auto taken = [&](const std::string& n) { return std::any_of(refs.begin(), refs.end(), [&](const auto& r) { return r.name == n; }); };
	std::string name = base;
	for (int k = 2; taken(name); ++k)
		name = base + std::to_string(k);
	return name;
}

bool syncPass(ViewportRenderer& scene, gfx::rg::PassDesc& pass)
{
	using namespace gfx::rg;
	bool changed = false;
	auto add = [&](std::vector<PassResourceRef>& refs, PassResourceRef r) {
		r.name = uniquePortName(refs, r.name);
		refs.push_back(std::move(r));
		changed = true;
	};
	auto has = [](const std::vector<PassResourceRef>& refs, auto pred) { return std::any_of(refs.begin(), refs.end(), pred); };

	if (pass.type == PassType::Copy)
	{
		if (!has(pass.inputs, [](const auto& r) { return r.as == Access::CopySrc || r.as == Access::ResolveSrc; }))
		{
			PassResourceRef r;
			r.name = "src";
			r.as   = Access::CopySrc;
			add(pass.inputs, r);
		}
		if (!has(pass.outputs, [](const auto& r) { return r.as == Access::CopyDst || r.as == Access::ResolveDst; }))
		{
			PassResourceRef r;
			r.name = "dst";
			r.as   = Access::CopyDst;
			add(pass.outputs, r);
		}
		return changed;
	}

	const PassInfo info = collectFor(scene, pass, false);
	if (!info.asset)
		return false;
	const GfxBindingLayoutDesc& l = info.asset->layout;

	// グラフのテーブル: 描画ノードはグラフがつないでいるものだけ (ほかは物体ごとのリソース)
	const bool drawList = pass.content.kind == ContentKind::DrawList;
	std::vector<uint32_t> tables;
	for (uint32_t prm = 0; prm < l.numParameters; ++prm)
		if (l.parameters[prm].parameterType == GfxRootParameterType::DescriptorTable && (!drawList || info.graphBound.count(prm)))
			tables.push_back(prm);

	// 今の入力 / 出力が指しているレジスタ
	auto key = [](char cls, uint32_t reg, uint32_t space) { return std::string(1, cls) + std::to_string(reg) + "/" + std::to_string(space); };
	std::set<std::string> covered;
	for (const auto* refs : { &pass.inputs, &pass.outputs })
		for (const auto& r : *refs)
			if (r.bind.valid())
				if (const auto slot = tableSlotRegister(l, static_cast<uint32_t>(r.bind.param), r.bind.offset))
					covered.insert(key(slot->cls, slot->reg, slot->space));

	// t レジスタ → 入力の SRV、u レジスタ → 出力の UAV (宣言の順)
	for (const ShaderDecl& d : info.decls)
	{
		if (d.cls != 't' && d.cls != 'u')
			continue;
		if (covered.count(key(d.cls, d.reg, d.space)))
			continue;
		const auto pos = tablePosOfRegister(l, tables, d.cls, d.reg, d.space);
		if (!pos)
			continue;   // グラフのテーブルの外 (物体ごとのリソース、またはパイプラインに場所がない)
		covered.insert(key(d.cls, d.reg, d.space));
		PassResourceRef r;
		r.name = d.name;
		r.as   = d.cls == 'u' ? Access::UAV : Access::SRV;
		r.bind = { static_cast<int32_t>(pos->param), pos->offset };
		add(d.cls == 'u' ? pass.outputs : pass.inputs, r);
	}
	if (info.asset->compute)
		return changed;

	// SV_Target<n> → 出力の RTV<n>。フォーマットはパイプラインの RTV のフォーマット (未接続のときのテクスチャ)
	const GfxGraphicsPipelineDesc& st = info.asset->state;
	for (const TargetDecl& t : info.targets)
	{
		if (has(pass.outputs, [&](const auto& r) { return r.as == Access::RTV && r.rtvIndex == t.index; }))
			continue;
		PassResourceRef r;
		r.name     = t.name.empty() ? "target" + std::to_string(t.index) : t.name;
		r.as       = Access::RTV;
		r.rtvIndex = t.index;
		r.load     = LoadOp::Clear;
		if (t.index < GFX_MAX_RENDER_TARGETS)
			r.viewFormat = st.rtvFormats[t.index];
		add(pass.outputs, r);
	}
	// 深度を使うパイプライン → 出力の DSV (読むだけの DSVRead があればそれでよい)
	if ((st.depthStencilState.depthEnable || st.depthStencilState.stencilEnable) &&
	    !has(pass.outputs, [](const auto& r) { return r.as == Access::DSV; }) &&
	    !has(pass.inputs, [](const auto& r) { return r.as == Access::DSVRead; }))
	{
		PassResourceRef r;
		r.name       = "depth";
		r.as         = Access::DSV;
		r.load       = LoadOp::Clear;
		r.viewFormat = st.dsvFormat;
		add(pass.outputs, r);
	}
	return changed;
}
} // namespace

bool syncPortsWithShaders(ViewportRenderer& scene, gfx::rg::GraphDesc& graph)
{
	bool changed = false;
	for (auto& pass : graph.passes)
		changed |= syncPass(scene, pass);
	return changed;
}

void EditorApp::registerLinkageMethods()
{
	Bridge& b = m_host.bridge();

	// すべてのパスの入力 / 出力の型とフォーマット (ノードエディターに出す。ファイルの文字だけを読む)
	b.registerMethod("graph.portTypes", [this](const Json&, Bridge::Reply r) {
		m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene)
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			Json passes = Json::object();
			for (const auto& pass : scene->graph().desc().passes)
			{
				const PassInfo info = collectFor(*scene, pass, false);
				Json inputs = Json::array(), outputs = Json::array();
				for (size_t i = 0; i < pass.inputs.size(); ++i)  inputs.push_back(portTypeJson(*scene, info, pass.inputs[i], i, false));
				for (size_t i = 0; i < pass.outputs.size(); ++i) outputs.push_back(portTypeJson(*scene, info, pass.outputs[i], i, true));
				passes[pass.name] = { { "inputs", std::move(inputs) }, { "outputs", std::move(outputs) } };
			}
			r.ok({ { "revision", scene->graph().revision() }, { "passes", std::move(passes) } });
		});
	});

	// 入力 / 出力をシェーダーに合わせる (シェーダーやパイプラインを変えたあと、プロジェクトを開いたとき)。変えたら履歴に入れる
	b.registerMethod("graph.syncPorts", [this](const Json&, Bridge::Reply r) {
		m_render.postScene([this, r](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene)
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			gfx::rg::GraphDesc desc = scene->graph().desc();
			if (!syncPortsWithShaders(*scene, desc))
				return r.ok({ { "changed", false } });
			fillPortNames(*scene, desc);
			Json before = Json::parse(gfx::rg::graphToString(scene->graph().desc()));
			const bool ok = scene->graph().set(std::move(desc), scene->compileOptions());
			scene->graph().clearStatus();
			if (!ok)
				return r.error(BridgeError::InvalidParams, "シェーダーに合わせた入力 / 出力では、グラフをコンパイルできません");
			m_render.notifyGraph();
			recordEdit({ "シェーダーに合わせて入力 / 出力を足す", "graph", "", std::move(before), Json::parse(gfx::rg::graphToString(scene->graph().desc())) });
			r.ok({ { "changed", true } });
		});
	});

	b.registerMethod("pass.linkage", [this](const Json& p, Bridge::Reply r) {
		const std::string pass = p.value("pass", std::string());
		m_render.postScene([r, pass](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene)
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			r.ok(linkageJson(*scene, pass));
		});
	});

	b.registerMethod("pass.declare", [this](const Json& p, Bridge::Reply r) {
		const std::string pass  = p.value("pass", std::string());
		const std::string kind  = p.value("kind", std::string("input"));
		const size_t      index = p.value("index", 0u);
		m_render.postScene([this, r, pass, kind, index](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene)
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			const PassInfo info = collect(*scene, pass);
			if (!info.pass || !info.asset)
				return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
			const auto& refs = kind == "output" ? info.pass->outputs : info.pass->inputs;
			if (index >= refs.size())
				return r.error(BridgeError::InvalidParams, "その入力 / 出力はありません");
			const gfx::rg::PassResourceRef& ref = refs[index];
			// 書き足すステージ: Compute は CS、ほかは PS
			const std::string stageName = info.asset->compute ? "cs" : "ps";
			const auto st = std::find_if(info.stages.begin(), info.stages.end(), [&](const StageText& s) { return s.stage == stageName; });
			if (st == info.stages.end())
				return r.error(BridgeError::InvalidParams, "パイプラインに " + stageName + " のシェーダーがありません");
			std::string text = st->text;
			std::string name;
			int line = 0;
			// 変数名の元: 定義名、なければつないだリソースの名前、なければ in<番号> / out<番号>
			const std::string base = !ref.name.empty() ? ref.name : !ref.res.empty() ? ref.res : (kind == "output" ? "out" : "in") + std::to_string(index);
			const std::string from = ref.res.empty() ? "未接続" : ref.res;
			if (kind == "output" && ref.as == gfx::rg::Access::RTV)
			{
				if (std::any_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == ref.rtvIndex; }))
					return r.error(BridgeError::InvalidParams, "SV_Target" + std::to_string(ref.rtvIndex) + " はもう宣言しています");
				name = shaderIdentifierFor(base, text);
				const auto next = insertTargetMember(text, rtvTypeFor(scene->graph().desc(), ref), name, ref.rtvIndex, &line);
				if (!next)
					return r.error(BridgeError::InvalidParams,
					               "SV_Target のメンバーを持つ構造体がないので、自動では足せません。PS の戻り値を構造体にしてください (" + st->file + ")");
				text = *next;
			}
			else
			{
				if (!ref.bind.valid())
					return r.error(BridgeError::InvalidParams, "この入力 / 出力は bind (シェーダーの変数) を使いません");
				const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(ref.bind.param), ref.bind.offset);
				if (!slot)
					return r.error(BridgeError::InvalidParams, "bind がパイプラインのテーブルの外です");
				if (findDecl(info, slot->cls, slot->reg, slot->space))
					return r.error(BridgeError::InvalidParams, regName(slot->cls, slot->reg, slot->space) + " はもう宣言しています");
				name = shaderIdentifierFor(base, text);
				const std::string type = slot->cls == 'u' ? "RWTexture2D<float4>" : srvTypeFor(scene->graph().desc(), ref.res);
				const std::string reg  = std::string(1, slot->cls) + std::to_string(slot->reg) + (slot->space ? ", space" + std::to_string(slot->space) : "");
				text = insertResourceDecl(text, type + " " + name + " : register(" + reg + ");   // " + from + " (" + pass + " の" +
				                                (kind == "output" ? "出力" : "入力") + ")", &line);
			}
			std::string error;
			if (!gfx::rg::writeTextFileAtomic(scene->assetRoot() / gfx::rg::pathFromUtf8(st->file), text, &error))
				return r.error(BridgeError::Internal, "書けません: " + st->file + " " + error);
			log("info", "shader", st->file + ": " + name + " の宣言を書き足しました (" + std::to_string(line) + " 行目)");
			r.ok({ { "file", st->file }, { "name", name }, { "line", line } });
		});
	});
}
} // namespace studio
