// ============================================================
//  editor/src/app/PassInfo.cpp
//
//  パスのシェーダーの宣言を集める。
// ============================================================
#include "PassInfo.h"

#include "services/Project.h"
#include "services/ShaderIo.h"
#include "services/TextLines.h"

#include "gfx/rendergraph/GraphAsset.h"

#include <algorithm>
#include <map>
#include <regex>
#include <sstream>

namespace Studio
{
	namespace
	{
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
			const std::filesystem::path path = root / Gfx::Rg::pathFromUtf8(file);
			std::string text;
			if (!Gfx::Rg::readTextFile(path, text)) {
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
	} // namespace

	PassInfo collectPassInfo(ViewportRenderer& scene, const Gfx::Rg::PassDesc& pass, bool reflect)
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

		struct Stage { const char* name; const Gfx::Rg::ShaderStageAsset* asset; ShaderStage stage; };
		std::vector<Stage> stages;
		if (info.asset->compute) {
			stages.push_back({ "cs", &info.asset->cs, ShaderStage::Compute });
		} else {
			stages.push_back({ "vs", &info.asset->vs, ShaderStage::Vertex });
			stages.push_back({ "ps", &info.asset->ps, ShaderStage::Fragment });
		}
		for (const Stage& sg : stages) {
			const std::string stage = sg.name;
			const Gfx::Rg::ShaderStageAsset& st = *sg.asset;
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

	PassInfo collectPassInfo(ViewportRenderer& scene, const std::string& passName)
	{
		for (const auto& p : scene.graph().desc().passes) {
			if (p.name == passName) {
				return collectPassInfo(scene, p);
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

	std::string regName(char cls, uint32_t reg, uint32_t space)
	{
		return std::string(1, cls) + std::to_string(reg) + (space ? " (space" + std::to_string(space) + ")" : "");
	}
} // namespace Studio
