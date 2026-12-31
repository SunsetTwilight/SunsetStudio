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
#include "services/Project.h"
#include "services/SchemaJson.h"
#include "services/ShaderIo.h"
#include "services/TextLines.h"
#include "services/StateNodes.h"
#include "services/TargetSharing.h"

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
Json editorOf(const gfx::rg::GraphDesc& g);   // グラフの editor (エディターだけが使う情報)
struct StageText
{
	std::string stage;   // "vs" / "ps" / "cs"
	std::string file;    // アセットのパス
	std::string text;
};

char clsOf(GfxShaderInputType t)
{
	switch (t) {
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
	std::string                    io;         // 入出力の宣言ファイル (.io.hlsli)。なければ空
	std::string                    ioText;
	bool                           sun = false; // シェーダーがフレームの gLightDir を使っている
};

// シェーダーのファイルの宣言、出力、#include。グラフを編集するたびに全パスの分を読むので、中身が同じなら前の結果を使う
// (描画スレッドだけが使う)
struct FileDecls
{
	std::string              text;
	std::vector<ShaderDecl>  decls;
	std::vector<TargetDecl>  targets;
	std::vector<std::string> includes;
	int                      lightsReg = -1;   // LIGHTS_REGISTER で決めた番号
	bool                     sun = false;   // gLightDir を使っている (宣言だけではない)
};
const FileDecls* readDecls(const std::filesystem::path& root, const std::string& file)
{
	static std::map<std::string, FileDecls> cache;
	const std::filesystem::path path = root / gfx::rg::pathFromUtf8(file);
	std::string text;
	if (!gfx::rg::readTextFile(path, text)) {
		return nullptr;
	}
	const auto [it, added] = cache.try_emplace(pathToUtf8(path));
	FileDecls& f = it->second;
	if (!added && f.text == text) {
		return &f;
	}
	static const std::regex inc(R"re(^\s*#\s*include\s*"([^"]+)")re");
	f.decls   = parseShaderDecls(text, file);
	f.targets = parseTargets(text);
	for (TargetDecl& t : f.targets) { t.file = file; }
	f.includes.clear();
	f.lightsReg = lightsRegister(text);
	f.sun = false;
	static const std::regex sunUse(R"re((^|[^\w\s])\s*gLightDir\b)re");   // 宣言は前が型の名前なので、当てはまらない
	bool inBlock = false;
	std::istringstream lines(text);
	for (std::string line; std::getline(lines, line);) {
		const std::string code = stripComments(line, inBlock);
		f.sun = f.sun || (code.find("gLightDir") != std::string::npos && std::regex_search(code, sunUse));
		std::smatch m;
		if (line.find("include") != std::string::npos && std::regex_search(line, m, inc)) {
			f.includes.push_back(m[1].str());
		}
	}
	f.text = std::move(text);
	return &f;
}

// reflect = false ならファイルの文字だけ読む (シェーダーをコンパイルしない)
PassInfo collectFor(ViewportRenderer& scene, const gfx::rg::PassDesc& pass, bool reflect = true)
{
	PassInfo info;
	info.pass = &pass;
	for (const auto& c : info.pass->constants) {
		if (c.bind.valid()) { info.graphBound.insert(static_cast<uint32_t>(c.bind.param)); }
	}
	for (const auto* refs : { &info.pass->inputs, &info.pass->outputs }) {
		for (const auto& r : *refs) {
			if (r.bind.valid()) { info.graphBound.insert(static_cast<uint32_t>(r.bind.param)); }
		}
	}
	if (info.pass->pipeline.empty()) {
		return info;   // Copy のパス
	}
	info.asset = scene.pipelines().asset(info.pass->pipeline);
	if (!info.asset) {
		return info.error = "パイプライン '" + info.pass->pipeline + "' を読めません", info;
	}

	struct Stage { const char* name; const gfx::rg::ShaderStageAsset* asset; ShaderStage stage; };
	std::vector<Stage> stages;
	if (info.asset->compute) {
		stages.push_back({ "cs", &info.asset->cs, ShaderStage::Compute });
	} else {
		stages.push_back({ "vs", &info.asset->vs, ShaderStage::Vertex });
		stages.push_back({ "ps", &info.asset->ps, ShaderStage::Fragment });
	}
	for (const Stage& sg : stages) {
		const std::string stage = sg.name;
		const gfx::rg::ShaderStageAsset& st = *sg.asset;
		if (!st.used()) {
			continue;
		}
		StageText t{ stage, st.file, {} };
		if (const FileDecls* f = readDecls(scene.assetRoot(), st.file)) {
			t.text = f->text;
			info.sun = info.sun || f->sun;
			info.decls.insert(info.decls.end(), f->decls.begin(), f->decls.end());
			// 1 段の #include (ファイルと同じフォルダからの相対パス)
			const std::string dir = st.file.find('/') != std::string::npos ? st.file.substr(0, st.file.rfind('/') + 1) : std::string();
			for (const std::string& name : f->includes) {
				const FileDecls* h = readDecls(scene.assetRoot(), dir + name);
				if (!h) {
					continue;
				}
				info.sun = info.sun || h->sun;
				const bool io = isIoFile(name);
				for (ShaderDecl d : h->decls) {
					d.shared = !io;
					if (isLights(d) && f->lightsReg >= 0) {
						d.reg = static_cast<uint32_t>(f->lightsReg);
					}
					info.decls.push_back(std::move(d));
				}
				if (!io || stage == "vs") {
					continue;
				}
				info.io     = dir + name;
				info.ioText = h->text;
				if (stage == "ps") {
					info.targets.insert(info.targets.end(), h->targets.begin(), h->targets.end());
				}
			}
			if (stage == "ps") {
				info.targets.insert(info.targets.end(), f->targets.begin(), f->targets.end());
			}
		}
		// リフレクション: 使っている変数に印。ファイルで分からなかったもの (register を書いていない) を足す
		std::string err;
		if (!reflect) {
			info.stages.push_back(std::move(t));
			continue;
		}
		if (auto r = scene.nodeResources().reflectStage(st, sg.stage, err)) {
			for (uint32_t b = 0; b < r->bindingCount && b < GFX_MAX_SHADER_BINDINGS; ++b) {
				const GfxShaderBinding& bd = r->bindings[b];
				const char cls = clsOf(bd.type);
				auto it = std::find_if(info.decls.begin(), info.decls.end(), [&](const ShaderDecl& d) {
					return d.cls == cls && d.reg == bd.bindPoint && d.space == bd.space;
				});
				if (it != info.decls.end()) {
					it->used = true;
				} else {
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
		} else if (info.error.empty()) {
			info.error = err;
		}
		info.stages.push_back(std::move(t));
	}
	return info;
}

PassInfo collect(ViewportRenderer& scene, const std::string& passName)
{
	for (const auto& p : scene.graph().desc().passes) {
		if (p.name == passName) {
			return collectFor(scene, p);
		}
	}
	PassInfo info;
	info.error = "パス " + passName + " はありません";
	return info;
}

const ShaderDecl* findDecl(const PassInfo& info, char cls, uint32_t reg, uint32_t space)
{
	for (const ShaderDecl& d : info.decls) {
		if (d.cls == cls && d.reg == reg && d.space == space) {
			return &d;
		}
	}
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
	if (r.viewFormat != GfxFormat::Unknown) {
		return formatName(r.viewFormat);
	}
	const gfx::rg::GraphAsset& g = scene.graph();
	if (!r.res.empty()) {
		const std::string base = r.res.substr(0, r.res.find('@'));   // name@prev
		for (const auto& d : g.desc().resources) {
			if (d.name == base && d.kind == gfx::rg::ResourceKind::Texture) {
				return formatName(d.format);
			} else if (d.name == base && d.kind == gfx::rg::ResourceKind::Imported && base[0] != '$') {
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
	if (const gfx::rg::ResourceInfo* info = g.compiled().findResource(gen)) {
		if (const gfx::rg::ResourceDesc* d = g.compiled().resourceDesc(g.desc(), *info)) {
			return formatName(d->format);
		}
	}
	return {};
}

// 入力 / 出力の型 (届く先のシェーダーの変数 / SV_Target の型)、フォーマット、型のずれ
Json portTypeJson(ViewportRenderer& scene, const PassInfo& info, const gfx::rg::PassResourceRef& r, size_t index, bool output)
{
	Json x = { { "index", index } };
	std::string type;
	if (output && r.as == gfx::rg::Access::RTV) {
		for (const TargetDecl& t : info.targets) {
			if (t.index == r.rtvIndex) { type = t.type; }
		}
	} else if (r.bind.valid() && info.asset) {
		if (const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset)) {
			if (const ShaderDecl* d = findDecl(info, slot->cls, slot->reg, slot->space)) { type = d->type; }
		}
	}
	// シェーダーにない (宣言を消した): RTV の SV_Target、bind の届く先の変数
	std::string missing;
	if (info.asset && !info.stages.empty()) {
		if (output && r.as == gfx::rg::Access::RTV) {
			if (std::none_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == r.rtvIndex; })) {
				missing = "シェーダーに SV_Target" + std::to_string(r.rtvIndex) + " がありません";
			}
		} else if (r.bind.valid()) {
			const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(r.bind.param), r.bind.offset);
			if (!slot) {
				missing = "bind がパイプラインのテーブルの外です";
			} else if (!findDecl(info, slot->cls, slot->reg, slot->space)) {
				missing = "シェーダーに " + regName(slot->cls, slot->reg, slot->space) + " の宣言がありません";
			}
		}
	}
	if (!missing.empty()) { x["missing"] = missing; }
	const std::string format = refFormat(scene, *info.pass, r, index, output);
	if (!type.empty())   { x["type"]   = type; }
	if (!format.empty()) { x["format"] = format; }
	if (const std::string mm = typeMismatch(type, format); !mm.empty()) {
		x["mismatch"] = mm;
	}
	return x;
}

Json linkageJson(ViewportRenderer& scene, const std::string& passName)
{
	const PassInfo info = collect(scene, passName);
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
	auto refJson = [&](const gfx::rg::PassResourceRef& r, size_t index, bool output) {
		Json x = portTypeJson(scene, info, r, index, output);
		const std::string as = std::string(gfx::rg::nameOf(r.as));
		if (output && r.as == gfx::rg::Access::RTV) {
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
	for (size_t i = 0; i < info.pass->inputs.size(); ++i)  {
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
			if (o.as == gfx::rg::Access::RTV && o.rtvIndex == t.index) {
				connected = true;
			}
		}
		targets.push_back({ { "index", t.index }, { "name", t.name }, { "line", t.line }, { "connected", connected } });
	}
	j["targets"] = std::move(targets);
	return j;
}

// リソースのフォーマットから、宣言の型
std::string srvTypeFor(const gfx::rg::GraphDesc& g, const std::string& res)
{
	for (const auto& r : g.resources) {
		if (r.name == res) {
			const std::string f = gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(r.format)) ? gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(r.format)) : "";
			if (f.rfind("D", 0) == 0 || f == "R32_Float" || f == "R16_Float") { return "Texture2D<float>"; }
			if (f.find("Uint") != std::string::npos) { return "Texture2D<uint>"; }
			return "Texture2D";
		}
	}
	return "Texture2D";
}
// 出力のフォーマット (つないだリソース、未接続なら参照の format) から、SV_Target のメンバーの型
std::string rtvTypeFor(const gfx::rg::GraphDesc& g, const gfx::rg::PassResourceRef& ref)
{
	GfxFormat f = ref.viewFormat;
	for (const auto& r : g.resources) {
		if (r.name == ref.res) {
			f = r.format;
		}
	}
	const char* n = gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(f));
	return n && std::string(n).find("Uint") != std::string::npos ? "uint" : "float4";
}
} // namespace

// 定義名のない入力 / 出力に、既定の名前を入れる: 届く先のシェーダーの変数 (入力 / UAV は register の変数、
// RTV は SV_Target のメンバー)、なければつないだリソースの名前、なければ in<番号> / out<番号>。パスの中で重ならないようにする
void fillPortNames(ViewportRenderer& scene, gfx::rg::GraphDesc& graph)
{
	for (auto& pass : graph.passes) {
		const bool missing = std::any_of(pass.inputs.begin(), pass.inputs.end(), [](const auto& r) { return r.name.empty(); }) ||
		                     std::any_of(pass.outputs.begin(), pass.outputs.end(), [](const auto& r) { return r.name.empty(); });
		if (!missing) {
			continue;
		}
		const PassInfo info = collectFor(scene, pass, false);
		const GfxBindingLayoutDesc* layout = info.asset ? &info.asset->layout : nullptr;
		auto fill = [&](std::vector<gfx::rg::PassResourceRef>& refs, bool output) {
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
				if (output && r.as == gfx::rg::Access::RTV) {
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

namespace
{
// 名前を refs の中で重ならないようにする
std::string uniquePortName(const std::vector<gfx::rg::PassResourceRef>& refs, const std::string& base)
{
	auto taken = [&](const std::string& n) { return std::any_of(refs.begin(), refs.end(), [&](const auto& r) { return r.name == n; }); };
	std::string name = base;
	for (int k = 2; taken(name); ++k) {
		name = base + std::to_string(k);
	}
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

	const PassInfo info = collectFor(scene, pass, false);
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

bool syncPortsWithShaders(ViewportRenderer& scene, gfx::rg::GraphDesc& graph)
{
	bool changed = false;
	for (auto& pass : graph.passes) {
		changed |= syncPass(scene, pass);
	}
	return changed;
}

// ---- グラフを切り替える前の準備 ----
namespace
{
Json assetJson(const gfx::rg::PipelineAsset& a)
{
	return Json::parse(gfxJsonStringify(gfx::rg::pipelineAssetToJson(a)));
}

bool commitPipeline(ViewportRenderer& scene, const std::string& id, const gfx::rg::PipelineAsset& next, PipelineEdits& edits)
{
	Json before = assetJson(*scene.pipelines().asset(id));
	if (!scene.pipelines().set(id, next)) {
		return edits.warnings.push_back(id + ": シェーダーの宣言に合わせてパイプラインを変えられませんでした (理由はログ)"), false;
	}
	scene.invalidateResources();
	const auto it = edits.items.find(id);
	edits.items[id] = { it != edits.items.end() ? it->second.first : std::move(before), assetJson(*scene.pipelines().asset(id)) };
	return true;
}

Json editorOf(const gfx::rg::GraphDesc& g)
{
	Json e = Json::parse(g.editor, nullptr, false);
	return e.is_object() ? e : Json::object();
}
Json member(const Json& o, const std::string& key)
{
	const auto it = o.is_object() ? o.find(key) : o.end();
	return it != o.end() && it->is_object() ? *it : Json::object();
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
	const Json p  = member(links, pass);
	const auto it = p.find(reg);
	return it != p.end() && it->is_string() ? it->get<std::string>() : std::string();
}

// editor.samplerLinks (パス → { "s0": ノード名 }) をパイプラインの静的サンプラーに、editor.stateLinks を深度とブレンドのステートに反映する。
// 同じパイプラインを使うほかのパスと設定が違えば、このパスのためにパイプラインを分ける
void applySettingNodes(ViewportRenderer& scene, gfx::rg::GraphDesc& graph, PipelineEdits& edits)
{
	const Json now = editorOf(graph), old = editorOf(scene.graph().desc());
	const Json links = member(now, "samplerLinks"), oldLinks = member(old, "samplerLinks"), nodes = member(now, "samplers");
	const Json states = member(now, "stateLinks"), oldStates = member(old, "stateLinks");
	for (auto& pass : graph.passes) {
		const bool stated = states.contains(pass.name) || oldStates.contains(pass.name);
		if (pass.pipeline.empty() || (!stated && !links.contains(pass.name) && !oldLinks.contains(pass.name))) {
			continue;
		}
		const PassInfo info = collectFor(scene, pass, false);
		if (!info.asset) {
			continue;
		}
		gfx::rg::PipelineAsset next = *info.asset;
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
			const GfxStaticSamplerDesc want = link.empty() ? defaultSampler(d) : samplerFromNode(d, member(nodes, link));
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
		for (int k = 2; std::filesystem::exists(scene.assetRoot() / gfx::rg::pathFromUtf8(id), ec); ++k) {
			id = stem + std::to_string(k) + ".json";
		}
		std::string error;
		if (!gfx::rg::writeTextFileAtomic(scene.assetRoot() / gfx::rg::pathFromUtf8(id), assetJson(next).dump(2) + "\n", &error)) {
			edits.warnings.push_back("パイプラインを分けられません: " + id + " " + error);
			continue;
		}
		pass.pipeline = id;
	}
}
} // namespace

bool setPipelineJson(ViewportRenderer& scene, const std::string& id, const Json& json)
{
	GfxJson gj;
	std::string error;
	gfx::rg::PipelineAsset next;
	if (!gfxJsonParse(json.dump(), gj, &error) || !gfx::rg::pipelineAssetFromJson(gj, next) || !scene.pipelines().set(id, next)) {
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

UndoStack::Entry graphEntry(const std::string& label, Json before, Json after, const PipelineEdits& edits)
{
	if (edits.items.empty()) {
		return { label, "graph", "", std::move(before), std::move(after) };
	}
	Json pb = Json::object(), pa = Json::object();
	for (const auto& [id, e] : edits.items) {
		pb[id] = e.first;
		pa[id] = e.second;
	}
	return { label, "graphPipelines", "", { { "graph", std::move(before) }, { "pipelines", std::move(pb) } },
	         { { "graph", std::move(after) }, { "pipelines", std::move(pa) } } };
}

void prepareGraph(ViewportRenderer& scene, gfx::rg::GraphDesc& graph, PipelineEdits& edits)
{
	// 1. 宣言に合わせて、パイプラインに足りない場所を足す
	for (const auto& pass : graph.passes) {
		if (pass.type == gfx::rg::PassType::Copy) {
			continue;
		}
		const PassInfo info = collectFor(scene, pass, false);
		if (!info.asset) {
			continue;
		}
		gfx::rg::PipelineAsset next = *info.asset;
		std::string error;
		if (ensureLayout(next.layout, info.decls, pass.content.kind == gfx::rg::ContentKind::DrawList, info.graphBound, &error)) {
			commitPipeline(scene, pass.pipeline, next, edits);
		}
		if (!error.empty()) {
			edits.warnings.push_back(pass.pipeline + ": " + error);
		}
	}
	// 2. 〇
	syncPortsWithShaders(scene, graph);
	// 同じ相手に書くパスは、前の結果を残し、深度を共有する
	for (const std::string& name : shareTargets(scene.graph().desc(), graph).enableDepth) {
		for (const auto& pass : graph.passes) {
			if (const gfx::rg::PipelineAsset* a = pass.name == name ? scene.pipelines().asset(pass.pipeline) : nullptr;
			    a && !a->compute && !a->state.depthStencilState.depthEnable) {
				gfx::rg::PipelineAsset next = *a;
				next.state.depthStencilState.depthEnable    = true;
				next.state.depthStencilState.depthWriteMask = GfxDepthWriteMask::All;
				commitPipeline(scene, pass.pipeline, next, edits);
			}
		}
	}
	// 深度の使い方 (R/W = DSV の出力、R = DSVRead の入力) を切り替えたら、パイプラインの書き込みも合わせる
	auto usesDepth = [](const gfx::rg::PassDesc& p, gfx::rg::Access as) {
		const auto& refs = as == gfx::rg::Access::DSV ? p.outputs : p.inputs;
		return std::any_of(refs.begin(), refs.end(), [&](const auto& r) { return r.as == as; });
	};
	for (const auto& pass : graph.passes) {
		const gfx::rg::PassDesc* old = scene.graph().desc().findPass(pass.name);
		if (!old || old->pipeline != pass.pipeline) {
			continue;
		}
		const bool toRead  = usesDepth(*old, gfx::rg::Access::DSV) && usesDepth(pass, gfx::rg::Access::DSVRead);
		const bool toWrite = usesDepth(*old, gfx::rg::Access::DSVRead) && usesDepth(pass, gfx::rg::Access::DSV);
		const gfx::rg::PipelineAsset* a = toRead || toWrite ? scene.pipelines().asset(pass.pipeline) : nullptr;
		if (!a || a->compute || (toWrite && a->state.blendState.renderTarget[0].blendEnable)) {   // 半透明などは書かないまま
			continue;
		}
		gfx::rg::PipelineAsset next = *a;
		next.state.depthStencilState.depthEnable    = true;
		next.state.depthStencilState.depthWriteMask = toWrite ? GfxDepthWriteMask::All : GfxDepthWriteMask::Zero;
		commitPipeline(scene, pass.pipeline, next, edits);
	}
	fillPortNames(scene, graph);
	// 3. 自作の定数は、どの b レジスタにつないだかを source に入れる (同じノードを別の cbuffer につなげるように)
	for (auto& pass : graph.passes) {
		const gfx::rg::PipelineAsset* a = pass.pipeline.empty() ? nullptr : scene.pipelines().asset(pass.pipeline);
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

namespace
{
// パスのシェーダーがライトをどう使うか: "all" = cbuffer Lights (すべてのライト)、"direction" = フレームの gLightDir だけ
// (最初の平行光源の向き)、使わなければ null。cbuffer Lights はコンパイルした結果で見る (使っていなければ残らない)。cbuffer の変数ごとの使用は分からないので、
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
		if (!scene.nodeResources().cbufferLayout(*info.pass, slot ? slot->reg : rp.shaderRegister, slot ? slot->space : rp.registerSpace).vars.empty()) {
			return "all";
		}
	}
	return frame && info.sun ? "direction" : nullptr;
}

// graph.portTypes: 定数とサンプラーの〇、入出力の宣言ファイル、同じシェーダーを使うほかのパス
void addIoJson(ViewportRenderer& scene, const PassInfo& info, Json& out)
{
	const gfx::rg::PassDesc& pass = *info.pass;
	Json constants = Json::array(), samplers = Json::array(), shared = Json::array();
	if (info.asset && !info.asset->compute) {   // 深度と重ね方の〇に出す、パイプラインの今の設定
		const auto& st    = info.asset->state;
		Json        blend = Json::array();
		for (const auto& o : pass.outputs) {
			if (o.as == gfx::rg::Access::RTV && o.rtvIndex < GFX_MAX_RENDER_TARGETS) {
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
				x["missing"] = "シェーダーに " + regName('b', reg, space) + " の宣言がありません";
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
				if (const gfx::rg::PipelineAsset* a = scene.pipelines().asset(p.pipeline)) {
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

std::string includeNameOf(const std::string& io) { return io.substr(io.rfind('/') == std::string::npos ? 0 : io.rfind('/') + 1); }
} // namespace

void EditorApp::registerLinkageMethods()
{
	Bridge& b = m_host.bridge();

	// すべてのパスの入力 / 出力の型とフォーマット (ノードエディターに出す。ファイルの文字だけを読む)
	b.registerMethod("graph.portTypes", [this](const Json&, Bridge::Reply r) {
		m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			Json passes = Json::object();
			for (const auto& pass : scene->graph().desc().passes) {
				const PassInfo info = collectFor(*scene, pass, false);
				Json inputs = Json::array(), outputs = Json::array();
				for (size_t i = 0; i < pass.inputs.size(); ++i)  {
					inputs.push_back(portTypeJson(*scene, info, pass.inputs[i], i, false));
				}
				for (size_t i = 0; i < pass.outputs.size(); ++i) {
					outputs.push_back(portTypeJson(*scene, info, pass.outputs[i], i, true));
				}
				passes[pass.name] = { { "inputs", std::move(inputs) }, { "outputs", std::move(outputs) } };
				addIoJson(*scene, info, passes[pass.name]);
			}
			r.ok({ { "revision", scene->graph().revision() }, { "passes", std::move(passes) }, { "constants", constNodesJson(*scene) } });
		});
	});

	// 入力 / 出力をシェーダーに合わせる (シェーダーやパイプラインを変えたあと、プロジェクトを開いたとき)。変えたら履歴に入れる
	b.registerMethod("graph.syncPorts", [this](const Json&, Bridge::Reply r) {
		m_render.postScene([this, r](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			gfx::rg::GraphDesc desc = scene->graph().desc();
			PipelineEdits edits;
			prepareGraph(*scene, desc, edits);
			for (const auto& w : edits.warnings) {
				log("warning", "graph", w);
			}
			gfx::rg::GraphDesc named = scene->graph().desc();
			fillPortNames(*scene, named);   // 定義名が入るだけなら、変更にしない (開いただけで「未保存」にしない)
			if (desc == named && edits.items.empty()) {
				return r.ok({ { "changed", false } });
			}
			Json before = Json::parse(gfx::rg::graphToString(scene->graph().desc()));
			const bool ok = scene->graph().set(std::move(desc), scene->compileOptions());
			scene->graph().clearStatus();
			if (!ok) {
				return revertPipelines(*scene, edits), r.error(BridgeError::InvalidParams, "シェーダーに合わせた入力 / 出力では、グラフをコンパイルできません");
			}
			m_render.notifyGraph();
			recordEdit(graphEntry("シェーダーに合わせて〇を足す", std::move(before), Json::parse(gfx::rg::graphToString(scene->graph().desc())), edits));
			r.ok({ { "changed", true } });
		});
	});

	b.registerMethod("pass.linkage", [this](const Json& p, Bridge::Reply r) {
		const std::string pass = p.value("pass", std::string());
		m_render.postScene([r, pass](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			r.ok(linkageJson(*scene, pass));
		});
	});

	b.registerMethod("pass.declare", [this](const Json& p, Bridge::Reply r) {
		const std::string pass  = p.value("pass", std::string());
		const std::string kind  = p.value("kind", std::string("input"));
		const size_t      index = p.value("index", 0u);
		m_render.postScene([this, r, pass, kind, index](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			const PassInfo info = collect(*scene, pass);
			if (!info.pass || !info.asset) {
				return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
			}
			const auto& refs = kind == "output" ? info.pass->outputs : info.pass->inputs;
			if (index >= refs.size()) {
				return r.error(BridgeError::InvalidParams, "その入力 / 出力はありません");
			}
			const gfx::rg::PassResourceRef& ref = refs[index];
			// 書き足すステージ: Compute は CS、ほかは PS
			const std::string stageName = info.asset->compute ? "cs" : "ps";
			const auto st = std::find_if(info.stages.begin(), info.stages.end(), [&](const StageText& s) { return s.stage == stageName; });
			if (st == info.stages.end()) {
				return r.error(BridgeError::InvalidParams, "パイプラインに " + stageName + " のシェーダーがありません");
			}
			const std::string target = info.io.empty() ? st->file : info.io;   // 入出力の宣言ファイルがあれば、そこへ書く
			std::string text = info.io.empty() ? st->text : info.ioText;
			std::string name;
			int line = 0;
			// 変数名の元: 定義名、なければつないだリソースの名前、なければ in<番号> / out<番号>
			const std::string base = !ref.name.empty() ? ref.name : !ref.res.empty() ? ref.res : (kind == "output" ? "out" : "in") + std::to_string(index);
			const std::string from = ref.res.empty() ? "未接続" : ref.res;
			if (kind == "output" && ref.as == gfx::rg::Access::RTV) {
				if (std::any_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == ref.rtvIndex; })) {
					return r.error(BridgeError::InvalidParams, "SV_Target" + std::to_string(ref.rtvIndex) + " はもう宣言しています");
				}
				name = shaderIdentifierFor(base, text);
				const auto next = insertTargetMember(text, rtvTypeFor(scene->graph().desc(), ref), name, ref.rtvIndex, &line);
				if (!next) {
					return r.error(BridgeError::InvalidParams,
					               "SV_Target のメンバーを持つ構造体がないので、自動では足せません。PS の戻り値を構造体にしてください (" + target + ")");
				}
				text = *next;
			} else {
				if (!ref.bind.valid()) {
					return r.error(BridgeError::InvalidParams, "この入力 / 出力は bind (シェーダーの変数) を使いません");
				}
				const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(ref.bind.param), ref.bind.offset);
				if (!slot) {
					return r.error(BridgeError::InvalidParams, "bind がパイプラインのテーブルの外です");
				}
				if (findDecl(info, slot->cls, slot->reg, slot->space)) {
					return r.error(BridgeError::InvalidParams, regName(slot->cls, slot->reg, slot->space) + " はもう宣言しています");
				}
				name = shaderIdentifierFor(base, text);
				const std::string type = slot->cls == 'u' ? "RWTexture2D<float4>" : srvTypeFor(scene->graph().desc(), ref.res);
				const std::string reg  = std::string(1, slot->cls) + std::to_string(slot->reg) + (slot->space ? ", space" + std::to_string(slot->space) : "");
				text = insertResourceDecl(text, type + " " + name + " : register(" + reg + ");   // " + from + " (" + pass + " の" +
				                                (kind == "output" ? "出力" : "入力") + ")", &line);
			}
			std::string error;
			if (!gfx::rg::writeTextFileAtomic(scene->assetRoot() / gfx::rg::pathFromUtf8(target), text, &error)) {
				return r.error(BridgeError::Internal, "書けません: " + target + " " + error);
			}
			log("info", "shader", target + ": " + name + " の宣言を書き足しました (" + std::to_string(line) + " 行目)");
			r.ok({ { "file", target }, { "name", name }, { "line", line } });
		});
	});

	// パスのシェーダー (PS / CS) の宣言を、入出力の宣言ファイル (.io.hlsli) に分ける (本体に書き足した宣言を移すのも同じ)。
	// 分けたものがコンパイルできなければ、ファイルを元に戻してエラー
	//  pass.splitIo { pass } → { io, shader, changed }
	b.registerMethod("pass.splitIo", [this](const Json& p, Bridge::Reply r) {
		const std::string pass = p.value("pass", std::string());
		m_render.postScene([this, r, pass](GraphicsEngine& engine, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			const PassInfo info = collect(*scene, pass);
			if (!info.pass || !info.asset) {
				return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
			}
			const bool compute = info.asset->compute;
			const gfx::rg::ShaderStageAsset& st = compute ? info.asset->cs : info.asset->ps;
			const auto stage = std::find_if(info.stages.begin(), info.stages.end(), [&](const StageText& s) { return s.stage == (compute ? "cs" : "ps"); });
			if (stage == info.stages.end()) {
				return r.error(BridgeError::InvalidParams, "このパスには PS / CS がありません");
			}
			auto pathOf = [&](const std::string& rel) { return scene->assetRoot() / gfx::rg::pathFromUtf8(rel); };
			std::error_code ec;
			std::string io = info.io;
			if (io.empty()) {
				io = ioPathFor(st.file);
				if (std::filesystem::exists(pathOf(io), ec)) {   // ほかのシェーダーのもの (gbuffer.vs と gbuffer.ps など)
					io = st.file.substr(0, st.file.rfind(".hlsl")) + ".io.hlsli";
				}
				if (std::filesystem::exists(pathOf(io), ec)) {
					return r.error(BridgeError::InvalidParams, "すでにあります: " + io);
				}
			}
			std::set<std::string> regs;
			for (const auto& c : info.pass->constants) {
				if (c.bind.valid() && static_cast<uint32_t>(c.bind.param) < info.asset->layout.numParameters) {
					regs.insert("b" + std::to_string(info.asset->layout.parameters[c.bind.param].shaderRegister));
				}
			}
			for (const auto* refs : { &info.pass->inputs, &info.pass->outputs }) {
				for (const auto& x : *refs) {
					if (x.bind.valid()) {
						if (const auto slot = tableSlotRegister(info.asset->layout, static_cast<uint32_t>(x.bind.param), x.bind.offset)) {
							regs.insert(std::string(1, slot->cls) + std::to_string(slot->reg));
						}
					}
				}
			}
			const IoSplit s = splitShaderIo(stage->text, info.ioText, includeNameOf(io), st.entry, !compute,
			                                info.pass->content.kind == gfx::rg::ContentKind::DrawList, regs);
			if (!s.ok) {
				return r.error(BridgeError::InvalidParams, "入出力を分けられません (" + st.file + "): " + s.error);
			}
			if (!s.changed) {
				return r.ok({ { "io", io }, { "shader", st.file }, { "changed", false } });
			}
			std::string error;
			auto restore = [&] {
				gfx::rg::writeTextFileAtomic(pathOf(st.file), stage->text, nullptr);
				if (info.io.empty()) {
					std::filesystem::remove(pathOf(io), ec);
				} else                 {
					gfx::rg::writeTextFileAtomic(pathOf(io), info.ioText, nullptr);
				}
			};
			// 今のシェーダーがコンパイルできていないときは、分けたあとの確かめをしない (元からのエラーと区別できない)
			auto compiles = [&](const std::string& text) {
				const std::string name = pathToUtf8(pathOf(st.file)), dir1 = pathToUtf8(pathOf(st.file).parent_path()),
				                  dir2 = pathToUtf8(scene->assetRoot() / "shaders");
				const char* includes[] = { dir1.c_str(), dir2.c_str() };
				ShaderDesc d;
				d.stage           = compute ? ShaderStage::Compute : ShaderStage::Fragment;
				d.source          = text.c_str();
				d.entryPoint      = st.entry.c_str();
				d.sourceName      = name.c_str();
				d.targetProfile   = st.profile.empty() ? nullptr : st.profile.c_str();
				d.includeDirs     = includes;
				d.includeDirCount = 2;
				const ShaderHandle h = engine.compileShader(d);
				const bool ok = h.valid();
				if (ok) { engine.destroyShader(h); }
				return ok;
			};
			const bool check = st.defines.empty() && compiles(stage->text);
			if (!gfx::rg::writeTextFileAtomic(pathOf(io), s.io, &error)) {
				return r.error(BridgeError::Internal, "書けません: " + io + " " + error);
			}
			if (check && !compiles(s.shader)) {
				return restore(), r.error(BridgeError::InvalidParams, "分けるとコンパイルできないので、元に戻しました (理由はログ): " + st.file);
			}
			if (!gfx::rg::writeTextFileAtomic(pathOf(st.file), s.shader, &error)) {
				return restore(), r.error(BridgeError::Internal, "書けません: " + st.file + " " + error);
			}
			log("info", "shader", st.file + " の入出力の宣言を " + io + " に分けました");
			r.ok({ { "io", io }, { "shader", st.file }, { "changed", true } });
		});
	});

	// ノードの「＋」: 入出力の宣言ファイルに宣言を書き足し、〇を足す。link があれば、そのままつなぐ
	//  pass.addPort { pass, kind: "input" | "output" | "constant" | "sampler", name, link? (リソース / 定数の source / サンプラーのノード),
	//                 graph? (link 先のノードを足したグラフ) } → { file, line, name, register }
	b.registerMethod("pass.addPort", [this](const Json& p, Bridge::Reply r) {
		const std::string pass = p.value("pass", std::string()), kind = p.value("kind", std::string("input")),
		                  want = p.value("name", std::string()), link = p.value("link", std::string());
		const std::string graphText = p.contains("graph") && p.at("graph").is_object() ? p.at("graph").dump() : std::string();
		m_render.postScene([this, r, pass, kind, want, link, graphText](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			const PassInfo info = collect(*scene, pass);
			if (!info.pass || !info.asset) {
				return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
			}
			if (info.io.empty()) {
				return r.error(BridgeError::InvalidParams, "入出力の宣言ファイル (.io.hlsli) がありません");
			}
			gfx::rg::GraphDesc desc = scene->graph().desc();
			if (!graphText.empty() && !gfx::rg::graphFromString(graphText, desc, nullptr)) {
				return r.error(BridgeError::InvalidParams, "グラフの JSON が不正です");
			}
			std::string all = info.ioText;
			for (const auto& s : info.stages) { all += "\n" + s.text; }
			const std::string name = shaderIdentifierFor(want.empty() ? kind : want, all);
			const GfxBindingLayoutDesc& l = info.asset->layout;
			std::string decl, reg, text;
			int line = 0;
			if (kind == "output" && !info.asset->compute) {
				uint32_t index = 0;
				while (std::any_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == index; })) {
					++index;
				}
				if (index >= GFX_MAX_RENDER_TARGETS) {
					return r.error(BridgeError::InvalidParams, "出力 (SV_Target) は 8 つまでです");
				}
				gfx::rg::PassResourceRef ref;
				ref.res = link;
				const auto next = insertTargetMember(info.ioText, rtvTypeFor(desc, ref), name, index, &line);
				if (!next) {
					return r.error(BridgeError::InvalidParams, info.io + " に SV_Target の構造体がありません。`struct PSOut { float4 color : SV_Target0; };` の形で書いて、PS の戻り値にしてください");
				}
				text = *next;
				reg  = "SV_Target" + std::to_string(index);
			} else {
				const char cls = kind == "constant" ? 'b' : kind == "sampler" ? 's' : kind == "output" ? 'u' : 't';
				reg = std::string(1, cls) + std::to_string(nextFreeRegister(l, info.decls, cls));
				const std::string at = " : register(" + reg + ")";
				decl = cls == 'b' ? "cbuffer " + name + at + "\n{\n\tfloat4 " + name + "Value;\n};"
				     : cls == 's' ? "SamplerState " + name + at + ";"
				     : cls == 'u' ? "RWTexture2D<float4> " + name + at + ";"
				                  : srvTypeFor(desc, link) + " " + name + at + ";";
				text = insertIoDecl(info.ioText, "graph", decl, &line);
			}
			const auto file = scene->assetRoot() / gfx::rg::pathFromUtf8(info.io);
			std::string error;
			if (!gfx::rg::writeTextFileAtomic(file, text, &error)) {
				return r.error(BridgeError::Internal, "書けません: " + info.io + " " + error);
			}

			// 〇を足して、つなぐ
			PipelineEdits edits;
			prepareGraph(*scene, desc, edits);
			for (auto& ps : desc.passes) {
				if (ps.name != pass || link.empty()) {
					continue;
				}
				if (kind == "constant") {
					const auto* a   = scene->pipelines().asset(ps.pipeline);
					const auto  pos = a ? constantPos(a->layout, static_cast<uint32_t>(std::stoul(reg.substr(1))), 0) : std::nullopt;
					for (auto& c : ps.constants) {
						if (pos && c.bind.param == static_cast<int32_t>(pos->param) && c.bind.offset == pos->offset) {
							c.source = link;
						}
					}
				} else if (kind == "sampler") {
					Json e = editorOf(desc);
					e["samplerLinks"][pass][reg] = link;
					desc.editor = e.dump();
				} else {
					for (auto& x : kind == "output" ? ps.outputs : ps.inputs) {
						if (x.name == name) {
							x.res        = link;
							x.viewFormat = GfxFormat::Unknown;
						}
					}
				}
			}
			if (!link.empty()) {
				prepareGraph(*scene, desc, edits);
			}
			for (const auto& w : edits.warnings) {
				log("warning", "graph", w);
			}
			Json before = Json::parse(gfx::rg::graphToString(scene->graph().desc()));
			const bool ok = scene->graph().set(std::move(desc), scene->compileOptions());
			std::string message = "〇を足せません。ファイルは元に戻しました";
			for (const auto& m : scene->graph().messages()) {
				if (m.rfind("error", 0) == 0) { message += "\n" + m; }
			}
			scene->graph().clearStatus();
			if (!ok) {
				revertPipelines(*scene, edits);
				gfx::rg::writeTextFileAtomic(file, info.ioText, nullptr);
				return r.error(BridgeError::InvalidParams, message);
			}
			m_render.notifyGraph();
			recordEdit(graphEntry(pass + " に " + name + " (" + reg + ") を足す", std::move(before), Json::parse(gfx::rg::graphToString(scene->graph().desc())), edits));
			for (const auto& [id, e] : edits.items) {
				m_host.emit("pipeline.changed", { { "id", id } });
			}
			log("info", "shader", info.io + ": " + name + " (" + reg + ") を書き足しました (" + std::to_string(line) + " 行目)");
			r.ok({ { "file", info.io }, { "line", line }, { "name", name }, { "register", reg } });
		});
	});
}
} // namespace studio
