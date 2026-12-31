// ============================================================
//  editor/src/app/EditorLinkage.cpp
//
//  パスの入力 / 出力と、シェーダーの宣言のつながりを扱うメソッド。
//    graph.portTypes  {} → すべてのパスの入力 / 出力の型 (LinkageJson.h)
//    graph.syncPorts  {} → { changed }。入力 / 出力をシェーダーに合わせて足す (PortSync.h)。シェーダーの再読み込みのあとに呼ぶ
//    pass.linkage     { pass } → 1 つのパスのつながり (LinkageJson.h)
//    pass.declare     { pass, kind: "input" | "output", index } → シェーダーのファイルに宣言を書き足す (ホットリロードで反映)
//                     入力 (SRV) は `Texture2D <名前> : register(tN);`、出力の RTV は SV_Target のメンバー、UAV は RWTexture2D
//    pass.splitIo     { pass } → { io, shader, changed }。宣言を入出力の宣言ファイル (.io.hlsli) に分ける
//    pass.addPort     宣言を書き足し、〇を足す (ノードの「＋」)
// ============================================================
#include "EditorApp.h"
#include "GraphPrepare.h"
#include "LinkageJson.h"
#include "PassInfo.h"
#include "PortSync.h"

#include "services/Language.h"
#include "services/Project.h"
#include "services/ShaderIo.h"

#include "gfx/rendergraph/GraphAsset.h"
#include "gfx/rendergraph/GraphJson.h"

#include <algorithm>
#include <set>

namespace Studio
{
	struct AddPortRequest
	{
		std::string pass;
		std::string kind;    // "input" / "output" / "constant" / "sampler"
		std::string name;
		std::string link;    // つなぐ相手 (リソース / 定数の source / サンプラーのノード)。空ならつながない
		std::string graph;   // link 先のノードを足したグラフの JSON。空なら今のグラフ
	};

	namespace
	{
		// リソースのフォーマットから、宣言の型
		std::string srvTypeFor(const Gfx::Rg::GraphDesc& g, const std::string& res)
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
		std::string rtvTypeFor(const Gfx::Rg::GraphDesc& g, const Gfx::Rg::PassResourceRef& ref)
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

		std::string includeNameOf(const std::string& io)
		{
			return io.substr(io.rfind('/') == std::string::npos ? 0 : io.rfind('/') + 1);
		}

		// グラフがつないでいるレジスタ ("b0"、"t1" など)
		std::set<std::string> boundRegisters(const PassInfo& info)
		{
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
			return regs;
		}

		// text に差し替えたステージがコンパイルできるか
		bool compiles(GraphicsEngine& engine, ViewportRenderer& scene, const Gfx::Rg::ShaderStageAsset& st, bool compute, const std::string& text)
		{
			const std::filesystem::path file = scene.assetRoot() / Gfx::Rg::pathFromUtf8(st.file);
			const std::string name = pathToUtf8(file), dir1 = pathToUtf8(file.parent_path()),
			                  dir2 = pathToUtf8(scene.assetRoot() / "shaders");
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
		}

		struct NewPort
		{
			std::string name;
			std::string reg;    // "t0" / "SV_Target1" など
			std::string text;   // 宣言を書き足した、入出力の宣言ファイルの内容
			int         line = 0;
		};

		// 空いているレジスタを選び、宣言を書き足した内容を作る (ファイルには書かない)
		bool makePort(const PassInfo& info, const Gfx::Rg::GraphDesc& desc, const AddPortRequest& q, NewPort& out, std::string& error)
		{
			std::string all = info.ioText;
			for (const auto& s : info.stages) { all += "\n" + s.text; }
			out.name = shaderIdentifierFor(q.name.empty() ? q.kind : q.name, all);
			const GfxBindingLayoutDesc& l = info.asset->layout;
			if (q.kind == "output" && !info.asset->compute) {
				uint32_t index = 0;
				while (std::any_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == index; })) {
					++index;
				}
				if (index >= GFX_MAX_RENDER_TARGETS) {
					error = "出力 (SV_Target) は 8 つまでです";
					return false;
				}
				Gfx::Rg::PassResourceRef ref;
				ref.res = q.link;
				const auto next = insertTargetMember(info.ioText, rtvTypeFor(desc, ref), out.name, index, &out.line);
				if (!next) {
					error = info.io + " に SV_Target の構造体がありません。`struct PSOut { float4 color : SV_Target0; };` の形で書いて、PS の戻り値にしてください";
					return false;
				}
				out.text = *next;
				out.reg  = "SV_Target" + std::to_string(index);
			} else {
				const char cls = q.kind == "constant" ? 'b' : q.kind == "sampler" ? 's' : q.kind == "output" ? 'u' : 't';
				out.reg = std::string(1, cls) + std::to_string(nextFreeRegister(l, info.decls, cls));
				const std::string at = " : register(" + out.reg + ")";
				const std::string decl =
					cls == 'b' ? "cbuffer " + out.name + at + "\n{\n\tfloat4 " + out.name + "Value;\n};" :
					cls == 's' ? "SamplerState " + out.name + at + ";" :
					cls == 'u' ? "RWTexture2D<float4> " + out.name + at + ";" :
					             srvTypeFor(desc, q.link) + " " + out.name + at + ";";
				out.text = insertIoDecl(info.ioText, "graph", decl, &out.line);
			}
			return true;
		}

		// 足した〇を q.link につなぐ
		void linkPort(ViewportRenderer& scene, Gfx::Rg::GraphDesc& desc, const AddPortRequest& q, const NewPort& port)
		{
			for (auto& ps : desc.passes) {
				if (ps.name != q.pass) {
					continue;
				}
				if (q.kind == "constant") {
					const auto* a   = scene.pipelines().asset(ps.pipeline);
					const auto  pos = a ? constantPos(a->layout, static_cast<uint32_t>(std::stoul(port.reg.substr(1))), 0) : std::nullopt;
					for (auto& c : ps.constants) {
						if (pos && c.bind.param == static_cast<int32_t>(pos->param) && c.bind.offset == pos->offset) {
							c.source = q.link;
						}
					}
				} else if (q.kind == "sampler") {
					Json e = editorOf(desc);
					e["samplerLinks"][q.pass][port.reg] = q.link;
					desc.editor = e.dump();
				} else {
					for (auto& x : q.kind == "output" ? ps.outputs : ps.inputs) {
						if (x.name == port.name) {
							x.res        = q.link;
							x.viewFormat = GfxFormat::Unknown;
						}
					}
				}
			}
		}
	} // namespace

	void EditorApp::declarePort(ViewportRenderer& scene, const std::string& pass, const std::string& kind, size_t index, const Bridge::Reply& r)
	{
		const PassInfo info = collectPassInfo(scene, pass);
		if (!info.pass || !info.asset) {
			return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
		}
		const auto& refs = kind == "output" ? info.pass->outputs : info.pass->inputs;
		if (index >= refs.size()) {
			return r.error(BridgeError::InvalidParams, "その入力 / 出力はありません");
		}
		const Gfx::Rg::PassResourceRef& ref = refs[index];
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
		if (kind == "output" && ref.as == Gfx::Rg::Access::RTV) {
			if (std::any_of(info.targets.begin(), info.targets.end(), [&](const TargetDecl& t) { return t.index == ref.rtvIndex; })) {
				return r.error(BridgeError::InvalidParams, "SV_Target" + std::to_string(ref.rtvIndex) + " はもう宣言しています");
			}
			name = shaderIdentifierFor(base, text);
			const auto next = insertTargetMember(text, rtvTypeFor(scene.graph().desc(), ref), name, ref.rtvIndex, &line);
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
			const std::string type = slot->cls == 'u' ? "RWTexture2D<float4>" : srvTypeFor(scene.graph().desc(), ref.res);
			const std::string reg  = std::string(1, slot->cls) + std::to_string(slot->reg) + (slot->space ? ", space" + std::to_string(slot->space) : "");
			text = insertResourceDecl(text, type + " " + name + " : register(" + reg + ");   // " + from + " (" + pass + " の" +
			                                (kind == "output" ? "出力" : "入力") + ")", &line);
		}
		std::string error;
		if (!Gfx::Rg::writeTextFileAtomic(scene.assetRoot() / Gfx::Rg::pathFromUtf8(target), text, &error)) {
			return r.error(BridgeError::Internal, "書けません: " + target + " " + error);
		}
		log("info", "shader", tr("{}: {} の宣言を書き足しました ({} 行目)", "{}: added the declaration of {} (line {})", target, name, line));
		r.ok({ { "file", target }, { "name", name }, { "line", line } });
	}

	void EditorApp::splitIo(GraphicsEngine& engine, ViewportRenderer& scene, const std::string& pass, const Bridge::Reply& r)
	{
		const PassInfo info = collectPassInfo(scene, pass);
		if (!info.pass || !info.asset) {
			return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
		}
		const bool compute = info.asset->compute;
		const Gfx::Rg::ShaderStageAsset& st = compute ? info.asset->cs : info.asset->ps;
		const auto stage = std::find_if(info.stages.begin(), info.stages.end(), [&](const StageText& s) { return s.stage == (compute ? "cs" : "ps"); });
		if (stage == info.stages.end()) {
			return r.error(BridgeError::InvalidParams, "このパスには PS / CS がありません");
		}
		auto pathOf = [&](const std::string& rel) { return scene.assetRoot() / Gfx::Rg::pathFromUtf8(rel); };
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
		const IoSplit s = splitShaderIo(stage->text, info.ioText, includeNameOf(io), st.entry, !compute,
		                                info.pass->content.kind == Gfx::Rg::ContentKind::DrawList, boundRegisters(info));
		if (!s.ok) {
			return r.error(BridgeError::InvalidParams, "入出力を分けられません (" + st.file + "): " + s.error);
		}
		if (!s.changed) {
			return r.ok({ { "io", io }, { "shader", st.file }, { "changed", false } });
		}
		std::string error;
		auto restore = [&] {
			Gfx::Rg::writeTextFileAtomic(pathOf(st.file), stage->text, nullptr);
			if (info.io.empty()) {
				std::filesystem::remove(pathOf(io), ec);
			} else {
				Gfx::Rg::writeTextFileAtomic(pathOf(io), info.ioText, nullptr);
			}
		};
		// 今のシェーダーがコンパイルできていないときは、分けたあとの確かめをしない (元からのエラーと区別できない)
		const bool check = st.defines.empty() && compiles(engine, scene, st, compute, stage->text);
		if (!Gfx::Rg::writeTextFileAtomic(pathOf(io), s.io, &error)) {
			return r.error(BridgeError::Internal, "書けません: " + io + " " + error);
		}
		if (check && !compiles(engine, scene, st, compute, s.shader)) {
			return restore(), r.error(BridgeError::InvalidParams, "分けるとコンパイルできないので、元に戻しました (理由はログ): " + st.file);
		}
		if (!Gfx::Rg::writeTextFileAtomic(pathOf(st.file), s.shader, &error)) {
			return restore(), r.error(BridgeError::Internal, "書けません: " + st.file + " " + error);
		}
		log("info", "shader", tr("{} の入出力の宣言を {} に分けました", "Moved the input/output declarations of {} to {}", st.file, io));
		r.ok({ { "io", io }, { "shader", st.file }, { "changed", true } });
	}

	void EditorApp::addPort(ViewportRenderer& scene, const AddPortRequest& request, const Bridge::Reply& r)
	{
		const PassInfo info = collectPassInfo(scene, request.pass);
		if (!info.pass || !info.asset) {
			return r.error(BridgeError::InvalidParams, info.error.empty() ? "このパスにはシェーダーがありません" : info.error);
		}
		if (info.io.empty()) {
			return r.error(BridgeError::InvalidParams, "入出力の宣言ファイル (.io.hlsli) がありません");
		}
		Gfx::Rg::GraphDesc desc = scene.graph().desc();
		if (!request.graph.empty() && !Gfx::Rg::graphFromString(request.graph, desc, nullptr)) {
			return r.error(BridgeError::InvalidParams, "グラフの JSON が不正です");
		}
		NewPort port;
		std::string error;
		if (!makePort(info, desc, request, port, error)) {
			return r.error(BridgeError::InvalidParams, error);
		}
		const auto file = scene.assetRoot() / Gfx::Rg::pathFromUtf8(info.io);
		if (!Gfx::Rg::writeTextFileAtomic(file, port.text, &error)) {
			return r.error(BridgeError::Internal, "書けません: " + info.io + " " + error);
		}

		// 〇を足して、つなぐ
		PipelineEdits edits;
		prepareGraph(scene, desc, edits);
		if (!request.link.empty()) {
			linkPort(scene, desc, request, port);
			prepareGraph(scene, desc, edits);
		}
		for (const auto& w : edits.warnings) {
			log("warning", "graph", w);
		}
		Json before = Json::parse(Gfx::Rg::graphToString(scene.graph().desc()));
		const bool ok = scene.graph().set(std::move(desc), scene.compileOptions());
		std::string message = "〇を足せません。ファイルは元に戻しました";
		for (const auto& m : scene.graph().messages()) {
			if (m.rfind("error", 0) == 0) { message += "\n" + m; }
		}
		scene.graph().clearStatus();
		if (!ok) {
			revertPipelines(scene, edits);
			Gfx::Rg::writeTextFileAtomic(file, info.ioText, nullptr);
			return r.error(BridgeError::InvalidParams, message);
		}
		m_render.notifyGraph();
		recordEdit(graphEntry(request.pass + " に " + port.name + " (" + port.reg + ") を足す", std::move(before), Json::parse(Gfx::Rg::graphToString(scene.graph().desc())), edits));
		for (const auto& [id, e] : edits.items) {
			m_host.emit("pipeline.changed", { { "id", id } });
		}
		log("info", "shader", tr("{}: {} ({}) を書き足しました ({} 行目)", "{}: added {} ({}) (line {})", info.io, port.name, port.reg, port.line));
		r.ok({ { "file", info.io }, { "line", port.line }, { "name", port.name }, { "register", port.reg } });
	}

	void EditorApp::registerLinkageMethods()
	{
		Bridge& b = m_host.bridge();

		// すべてのパスの入力 / 出力の型とフォーマット (ノードエディターに出す。ファイルの文字だけを読む)
		b.registerMethod("graph.portTypes", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
				}
				r.ok(portTypesJson(*scene));
			});
		});

		// 入力 / 出力をシェーダーに合わせる (シェーダーやパイプラインを変えたあと、プロジェクトを開いたとき)。変えたら履歴に入れる
		b.registerMethod("graph.syncPorts", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([this, r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
				}
				Gfx::Rg::GraphDesc desc = scene->graph().desc();
				PipelineEdits edits;
				prepareGraph(*scene, desc, edits);
				for (const auto& w : edits.warnings) {
					log("warning", "graph", w);
				}
				Gfx::Rg::GraphDesc named = scene->graph().desc();
				fillPortNames(*scene, named);   // 定義名が入るだけなら、変更にしない (開いただけで「未保存」にしない)
				if (desc == named && edits.items.empty()) {
					return r.ok({ { "changed", false } });
				}
				Json before = Json::parse(Gfx::Rg::graphToString(scene->graph().desc()));
				const bool ok = scene->graph().set(std::move(desc), scene->compileOptions());
				scene->graph().clearStatus();
				if (!ok) {
					return revertPipelines(*scene, edits), r.error(BridgeError::InvalidParams, "シェーダーに合わせた入力 / 出力では、グラフをコンパイルできません");
				}
				m_render.notifyGraph();
				recordEdit(graphEntry("シェーダーに合わせて〇を足す", std::move(before), Json::parse(Gfx::Rg::graphToString(scene->graph().desc())), edits));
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
				declarePort(*scene, pass, kind, index, r);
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
				splitIo(engine, *scene, pass, r);
			});
		});

		// ノードの「＋」: 入出力の宣言ファイルに宣言を書き足し、〇を足す。link があれば、そのままつなぐ
		//  pass.addPort { pass, kind: "input" | "output" | "constant" | "sampler", name, link? (リソース / 定数の source / サンプラーのノード),
		//                 graph? (link 先のノードを足したグラフ) } → { file, line, name, register }
		b.registerMethod("pass.addPort", [this](const Json& p, Bridge::Reply r) {
			AddPortRequest q;
			q.pass  = p.value("pass", std::string());
			q.kind  = p.value("kind", std::string("input"));
			q.name  = p.value("name", std::string());
			q.link  = p.value("link", std::string());
			q.graph = p.contains("graph") && p.at("graph").is_object() ? p.at("graph").dump() : std::string();
			m_render.postScene([this, r, q](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
				}
				addPort(*scene, q, r);
			});
		});
	}
} // namespace Studio
