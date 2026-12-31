// ============================================================
//  editor/src/app/EditorApp.cpp
// ============================================================
#include "EditorApp.h"
#include "services/SchemaJson.h"
#include "services/PassLinkage.h"

#include "gfx/rendergraph/GraphJson.h"
#include "gfx/schema/GfxSchema.h"
#include "host/FileDialog.h"

#include <fstream>
#include <process.h>   // _getpid
#include <map>
#include <optional>
#include <set>
#include <sstream>

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <iostream>
#include <string_view>
#include <thread>

#ifndef STUDIO_VERSION
#define STUDIO_VERSION "0.0.0"
#endif
#ifndef STUDIO_GFX_VERSION
#define STUDIO_GFX_VERSION ""
#endif

namespace studio
{
namespace
{
// JS とやり取りする形式のバージョン。互換性のない変更をしたら上げる
constexpr int k_ProtocolVersion = 1;

std::string getEnv(const char* name)
{
	char*  value = nullptr;
	size_t len   = 0;
	if (_dupenv_s(&value, &len, name) != 0 || !value) {
		return {};
	}
	std::string s(value);
	free(value);
	return s;
}

const char* severityName(GfxMessageSeverity s)
{
	switch (s) {
	case GfxMessageSeverity::Corruption: return "error";
	case GfxMessageSeverity::Error:      return "error";
	case GfxMessageSeverity::Warning:    return "warning";
	default:                             return "info";
	}
}

// メッセージの id から出どころを決める (負の id はエンジン自身のメッセージ)
const char* sourceName(int32_t id)
{
	if (id == GFX_MESSAGE_ID_SHADER_COMPILE) { return "shader"; }
	if (id == GFX_MESSAGE_ID_PIPELINE)       { return "pipeline"; }
	if (id < 0)                              { return "engine"; }
	return "d3d12";
}

const char* skipReasonName(gfx::rg::SkippedPass::Reason r)
{
	switch (r) {
	case gfx::rg::SkippedPass::Reason::Disabled:  return "disabled";
	case gfx::rg::SkippedPass::Reason::Condition: return "condition";
	case gfx::rg::SkippedPass::Reason::Culled:    return "culled";
	case gfx::rg::SkippedPass::Reason::Unconnected: return "unconnected";
	}
	return "";
}

// UI に送るグラフの情報 (描画スレッドで作る)
Json graphJson(ViewportRenderer& scene)
{
	gfx::rg::GraphAsset& g = scene.graph();
	const gfx::rg::CompiledGraph& c = g.compiled();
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
		diagnostics.push_back({ { "level", d.severity == gfx::rg::Diagnostic::Severity::Error ? "error" : "warning" },
		                        { "path", d.path }, { "text", d.message } });
	}
	Json resources = Json::array();
	for (const auto& r : c.resources) {
		Json x = { { "name", r.name }, { "kind", gfx::rg::nameOf(r.kind) }, { "used", r.used() },
		           { "firstPass", r.firstPass }, { "lastPass", r.lastPass } };
		// 未接続の出力のためにコンパイラーが作ったテクスチャ (プレビューで見られる)
		if (r.descIndex >= static_cast<int32_t>(g.desc().resources.size())) {
			if (const gfx::rg::ResourceDesc* d = c.resourceDesc(g.desc(), r)) {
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
		{ "graph",       Json::parse(gfx::rg::graphToString(g.desc())) },
		{ "order",       order },
		{ "skipped",     skipped },
		{ "diagnostics", diagnostics },
		{ "resources",   resources },
		{ "pipelines",   scene.pipelineFiles() },
	};
}

// 編集の結果 (描画スレッドで作る)
struct EditOutcome
{
	bool                     ok   = false;
	BridgeError              code = BridgeError::InvalidParams;
	std::string              message;
	Json                     result;
	Json                     before, after;   // 履歴に入れる内容
	std::vector<std::string> warnings;
	PipelineEdits            pipelines;       // グラフと一緒に変えたパイプライン
};

// グラフ全体の JSON に切り替える
// fillNames: 定義名のない入力 / 出力に既定の名前を入れる (編集のとき。元に戻すときは入れない)
EditOutcome applyGraphEdit(ViewportRenderer& scene, const std::string& text, bool fillNames = false)
{
	EditOutcome o;
	gfx::rg::GraphDesc desc;
	GfxJsonDiagnostics diag;
	if (!gfx::rg::graphFromString(text, desc, &diag)) {
		o.message = "グラフの JSON が不正です";
		for (const auto& e : diag.errors) { o.message += "\n" + e; }
		return o;
	}
	if (fillNames) {
		prepareGraph(scene, desc, o.pipelines);
		o.warnings = o.pipelines.warnings;
	}
	gfx::rg::GraphAsset& g = scene.graph();
	o.before = Json::parse(gfx::rg::graphToString(g.desc()));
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
	o.after  = Json::parse(gfx::rg::graphToString(g.desc()));
	o.result = graphJson(scene);
	return o;
}

// パイプラインのアセットの state に desc を上書きする (書かれていないフィールドは今の値のまま)
EditOutcome applyPipelineEdit(ViewportRenderer& scene, const std::string& id, const Json& json)
{
	EditOutcome o;
	const gfx::rg::PipelineAsset* current = scene.pipelines().asset(id);
	if (!current || current->compute) {
		o.message = "パイプラインのアセット '" + id + "' を読めません";
		return o;
	}
	gfx::rg::PipelineAsset next = *current;
	o.before = structToJson(gfxStructInfo<GfxGraphicsPipelineDesc>(), &current->state);
	const ApplyResult applied = applyJson(json, next.state);
	o.warnings = applied.warnings;
	if (!applied.ok) {
		o.message = "値が不正です";
		for (const auto& e : applied.errors) { o.message += "\n" + e; }
		return o;
	}
	if (!scene.pipelines().set(id, next)) {
		o.code    = BridgeError::Internal;
		o.message = "パイプラインを作り直せませんでした (理由はログを確認してください)。元の設定のままです";
		return o;
	}
	o.ok    = true;
	o.after = structToJson(gfxStructInfo<GfxGraphicsPipelineDesc>(), &scene.pipelines().asset(id)->state);
	o.result = { { "id", id }, { "desc", o.after }, { "warnings", applied.warnings } };
	return o;
}

// パイプラインのアセット全体 (shaders / layout / state) の JSON
Json pipelineAssetJson(const gfx::rg::PipelineAsset& asset)
{
	return Json::parse(gfxJsonStringify(gfx::rg::pipelineAssetToJson(asset)));
}

// パイプラインのアセット全体を json に差し替える (元に戻す / やり直すの "pipelineAsset")
EditOutcome applyPipelineAssetEdit(ViewportRenderer& scene, const std::string& id, const Json& json)
{
	EditOutcome o;
	GfxJson gj;
	std::string error;
	gfx::rg::PipelineAsset next;
	if (!gfxJsonParse(json.dump(), gj, &error) || !gfx::rg::pipelineAssetFromJson(gj, next)) {
		o.message = "パイプラインのアセットの JSON が不正です: " + id;
		return o;
	}
	if (!scene.pipelines().set(id, next)) {
		o.code    = BridgeError::Internal;
		o.message = "パイプラインを作り直せませんでした (理由はログを確認してください)。元の設定のままです";
		return o;
	}
	o.ok = true;
	return o;
}

// パス passName に入力 (SRV) を 1 つ加えるための、パイプラインの記述子テーブルの空きを確保する。
//   ・want の param が、パスがつないでいる SRV のテーブルなら、want の offset まで広げて使う
//   ・そうでなければ、パスがつないでいる SRV のテーブルの、今の入力の次の位置を使う (広げる)
//   ・それもなければ、新しい SRV のテーブル (空いている t レジスタ、数 1) をパイプラインに足す
// 物体ごとのリソースのテーブル (グラフがつないでいないもの) は使わない。変えたら changed = true (履歴に入れる)
EditOutcome allocInputSlot(ViewportRenderer& scene, const std::string& id, const std::string& passName, int32_t wantParam,
                           uint32_t wantOffset, uint32_t& outParam, uint32_t& outOffset, bool& changed, int32_t wantRegister = -1)
{
	EditOutcome o;
	changed = false;
	const gfx::rg::PipelineAsset* current = scene.pipelines().asset(id);
	if (!current) {
		return o.message = "パイプラインのアセット '" + id + "' を読めません", o;
	}
	gfx::rg::PipelineAsset next = *current;
	GfxBindingLayoutDesc&  l    = next.layout;

	// パスがつないでいるルートパラメーターと、param ごとの入力の最後の offset
	std::set<uint32_t>              graphBound;
	std::map<uint32_t, uint32_t>    nextOffset;
	for (const auto& p : scene.graph().desc().passes) {
		if (p.name == passName) {
			for (const auto& c : p.constants) {
				if (c.bind.valid()) { graphBound.insert(static_cast<uint32_t>(c.bind.param)); }
			}
			for (const auto* refs : { &p.inputs, &p.outputs }) {
				for (const auto& r : *refs) {
					if (r.bind.valid()) {
						const uint32_t prm = static_cast<uint32_t>(r.bind.param);
						graphBound.insert(prm);
						nextOffset[prm] = std::max(nextOffset[prm], r.bind.offset + 1);
					}
				}
			}
		}
	}
	auto isSrvTable = [&](uint32_t prm) {
		if (prm >= l.numParameters) { return false; }
		const GfxRootParameter& rp = l.parameters[prm];
		if (rp.parameterType != GfxRootParameterType::DescriptorTable || rp.numRanges == 0 || rp.firstRange + rp.numRanges > l.numRanges) {
			return false;
		}
		for (uint32_t i = rp.firstRange; i < rp.firstRange + rp.numRanges; ++i) {
			if (l.ranges[i].rangeType != GfxDescriptorRangeType::SRV) {
				return false;
			}
		}
		return true;
	};

	// t レジスタの指定 (シェーダーの変数から入力を作るとき): そのレジスタを指す場所を確保する
	std::optional<uint32_t> newTableRegister;
	if (wantRegister >= 0) {
		const uint32_t reg = static_cast<uint32_t>(wantRegister);
		const std::vector<uint32_t> bound(graphBound.begin(), graphBound.end());
		if (const auto pos = tablePosOfRegister(l, bound, 't', reg)) {
			outParam  = pos->param;
			outOffset = pos->offset;
			return o.ok = true, o;   // もう指している (広げなくてよい)
		}
		// パスがつないでいる SRV のテーブルの最後のレンジのすぐ次なら、そのレンジを 1 つ伸ばす
		for (uint32_t prm : graphBound) {
			if (isSrvTable(prm)) {
				const GfxRootParameter& rp0 = l.parameters[prm];
				GfxDescriptorRange& lastRange = l.ranges[rp0.firstRange + rp0.numRanges - 1];
				if (lastRange.numDescriptors != 0xFFFFFFFFu && lastRange.registerSpace == 0 &&
				    lastRange.baseShaderRegister + lastRange.numDescriptors == reg) {
					uint32_t total = 0;
					for (uint32_t i = rp0.firstRange; i < rp0.firstRange + rp0.numRanges; ++i) {
						total += l.ranges[i].numDescriptors;
					}
					outParam  = prm;
					outOffset = total;   // 下で total + 1 個に広げる
					wantParam = -2;      // 下の選び方を飛ばす
					break;
				}
			}
		}
		if (wantParam != -2) {
			newTableRegister = reg;   // 新しいテーブルを、そのレジスタから作る
		}
	}

	if (wantParam == -2) {
		// 上で決めた
	} else if (!newTableRegister && wantParam >= 0 && graphBound.count(static_cast<uint32_t>(wantParam)) && isSrvTable(static_cast<uint32_t>(wantParam))) {
		outParam  = static_cast<uint32_t>(wantParam);
		outOffset = wantOffset;
	} else {
		bool found = false;
		for (uint32_t prm : graphBound) {
			if (!newTableRegister && isSrvTable(prm)) {
				outParam  = prm;
				outOffset = nextOffset[prm];
				found = true;
				break;
			}
		}
		if (!found) {
			// 新しいテーブル: t レジスタは、今あるどの SRV (テーブルとルート) とも重ならない番号
			if (l.numParameters >= GFX_MAX_ROOT_PARAMETERS || l.numRanges >= GFX_MAX_DESCRIPTOR_RANGES) {
				return o.message = "パイプライン '" + id + "' にルートパラメーターを足せません (数の上限)", o;
			}
			uint32_t reg = 0;
			for (uint32_t i = 0; !newTableRegister && i < l.numRanges; ++i) {
				if (l.ranges[i].rangeType == GfxDescriptorRangeType::SRV && l.ranges[i].registerSpace == 0 && l.ranges[i].numDescriptors != 0xFFFFFFFFu) {
					reg = std::max(reg, l.ranges[i].baseShaderRegister + l.ranges[i].numDescriptors);
				}
			}
			for (uint32_t i = 0; !newTableRegister && i < l.numParameters; ++i) {
				if (l.parameters[i].parameterType == GfxRootParameterType::SRV && l.parameters[i].registerSpace == 0) {
					reg = std::max(reg, l.parameters[i].shaderRegister + 1);
				}
			}
			if (newTableRegister) {
				reg = *newTableRegister;
			}
			GfxDescriptorRange& dr = l.ranges[l.numRanges];
			dr = {};
			dr.rangeType          = GfxDescriptorRangeType::SRV;
			dr.numDescriptors     = 0;   // 下で offset + 1 まで広げる
			dr.baseShaderRegister = reg;
			dr.flags              = GfxDescriptorRangeFlags::DescriptorsVolatile;
			GfxRootParameter& rp = l.parameters[l.numParameters];
			rp = {};
			rp.parameterType    = GfxRootParameterType::DescriptorTable;
			rp.shaderVisibility = GfxShaderVisibility::All;
			rp.firstRange       = l.numRanges;
			rp.numRanges        = 1;
			outParam  = l.numParameters;
			outOffset = 0;
			++l.numRanges;
			++l.numParameters;
			changed = true;
		}
	}

	// offset + 1 個まで広げる (最後のレンジを増やす。上限なしなら広げなくてよい)
	const GfxRootParameter& rp = l.parameters[outParam];
	uint64_t total = 0;
	bool unbounded = false;
	for (uint32_t i = rp.firstRange; i < rp.firstRange + rp.numRanges; ++i) {
		if (l.ranges[i].numDescriptors == 0xFFFFFFFFu) {
			unbounded = true;
		} else {
			total += l.ranges[i].numDescriptors;
		}
	}
	if (!unbounded && total < static_cast<uint64_t>(outOffset) + 1) {
		l.ranges[rp.firstRange + rp.numRanges - 1].numDescriptors += static_cast<uint32_t>(outOffset + 1 - total);
		changed = true;
	}
	if (!changed) {
		return o.ok = true, o;
	}
	o.before = pipelineAssetJson(*current);
	if (!scene.pipelines().set(id, next)) {
		o.code    = BridgeError::Internal;
		o.message = "パイプラインを作り直せませんでした (理由はログを確認してください)。元の設定のままです";
		return o;
	}
	o.after = pipelineAssetJson(*scene.pipelines().asset(id));
	o.ok    = true;
	return o;
}

const char* apiName(GraphicsAPI api)
{
	switch (api) {
	case GraphicsAPI::DirectX12: return "DirectX 12";
	case GraphicsAPI::Vulkan:    return "Vulkan";
	default:                     return "";
	}
}
} // namespace

EditorOptions EditorOptions::fromEnvironment(int argc, char** argv)
{
	EditorOptions o;
	o.uiDevUrl = getEnv("STUDIO_UI_DEV_URL");
#ifndef NDEBUG
	o.devTools = true;
#endif
	if (getEnv("STUDIO_DEVTOOLS") == "1") {
		o.devTools = true;
	}
	if (getEnv("STUDIO_ADAPTER") == "software") {
		o.software = true;
	}
	if (getEnv("STUDIO_NATIVE_TITLEBAR") == "1") {
		o.nativeTitleBar = true;
	}
	for (int i = 1; i < argc; ++i) {
		const std::string_view a = argv[i];
		if (a == "--software")   { o.software  = true; }
		if (a == "--smoke-test") { o.smokeTest = true; }
		if (a == "--devtools")   { o.devTools  = true; }
		if (a == "--native-titlebar") { o.nativeTitleBar = true; }
	}
	return o;
}

int EditorApp::run()
{
	// ---- ウィンドウと WebView ----
	WebHost::Config hostConfig;
	hostConfig.devTools = m_options.devTools;
	std::string error;
	if (!m_host.create(hostConfig, error)) {
		std::cerr << "[SunsetEditor] " << error << "\n";
		return 1;
	}
	// タイトルバーは UI が描く (メニューバーを兼ねる)。--native-titlebar なら OS のまま
	if (!m_options.nativeTitleBar) {
		m_host.enableCustomFrame([this](bool maximized) { m_host.emit("window.state", { { "maximized", maximized } }); });
	}
	m_viewport.onKey = [this](unsigned key, bool ctrl, bool shift) { return onViewportKey(key, ctrl, shift); };
	if (!m_viewport.create(m_host.nativeWindow())) {
		std::cerr << "[SunsetEditor] ビューポートのウィンドウを作れませんでした\n";
		return 1;
	}
	registerMethods();
	registerProjectMethods();
	registerEditMethods();
	registerViewerMethods();
	registerWindowMethods();
	registerAssetMethods();
	registerSceneMethods();
	registerSaveMethods();
	registerLibraryMethods();
	registerProjectFileMethods();
	registerLinkageMethods();
	m_recent.load();

	// ---- エンジン (描画スレッド) ----
	RenderThread::Config renderConfig;
	renderConfig.device.appName = "SunsetEditor";
	renderConfig.device.adapter = m_options.software ? GfxAdapterType::Software : GfxAdapterType::Hardware;
#ifdef STUDIO_GFX_VALIDATION
	renderConfig.device.validation = true;
#endif

	RenderThread::Callbacks callbacks;
	callbacks.message = [this](GfxMessageSeverity s, int32_t id, const std::string& text) { onEngineMessage(s, id, text); };
	callbacks.init    = [this](const RenderThread::InitResult& r) { onEngineInit(r); };
	callbacks.stats   = [this](const RenderThread::FrameStats& st) { onStats(st); };
	callbacks.log     = [this](const std::string& level, const std::string& text) {
		if (level == "error") {
			++m_viewportErrors;   // スモークテスト: テンプレートのシェーダー / パイプラインが動くか
		}
		log(level.c_str(), "viewport", text);
	};
	callbacks.graphChanged = [this](uint64_t revision) {
		m_host.emit("graph.changed", { { "revision", revision } });
		m_host.post([this] { refreshUnsaved(); });   // 編集 / 読み直しで、保存していない変更が変わる
	};
	callbacks.assetsReloaded = [this] { m_host.post([this] { refreshUnsaved(); }); };
	callbacks.viewer = [this](const ResourceViewer::Probe& p, const std::string& status) {
		Json j = { { "status", status } };
		if (p.valid) {
			j["pixel"] = { { "resource", p.resource }, { "x", p.x }, { "y", p.y }, { "mip", p.mip },
			               { "value", { p.value[0], p.value[1], p.value[2], p.value[3] } } };
			if (p.depth) {
				j["pixel"]["distance"] = p.distance;
			}
		}
		{
			std::lock_guard lock(m_viewerMutex);
			m_viewerPixel = j;
		}
		m_host.emit("viewer.pixel", j);
	};
	callbacks.picked = [this](const std::string& id) {
		m_host.post([this, id] {
			m_sceneSelection = id;
			m_render.postScene([id](GraphicsEngine&, ViewportRenderer* scene) { if (scene) { scene->setSelection(id); } });
			m_host.emit("scene.picked", { { "id", id } });
		});
	};
	callbacks.gizmo = [this](const SceneObject& o, bool done) {
		m_host.post([this, o, done] { onGizmo(o, done); });
	};
	callbacks.texturesNeeded = [this](const std::vector<std::string>& ids) {
		m_host.post([this, ids] {
			for (const auto& id : ids) {
				if (!m_textureStates.contains(id)) {
					requestTexture(id);
				}
			}
		});
	};
	callbacks.shaderReloaded = [this](const std::string& path, bool ok) {
		if (ok) {
			m_host.post([this, path] { onShaderStatus(path, true, {}); });
		}
	};
	callbacks.previewStatus = [this](uint32_t id, const std::string& status) {
		m_host.post([this, id, status] { onPreviewStatus(id, status); });
	};
	m_render.start(renderConfig, std::move(callbacks));
	m_render.attachViewport(&m_viewport);

	// ×ボタンで閉じるときは、ビューポートのスワップチェーンを先に解放してからウィンドウを閉じる
	// 別ウィンドウ (プレビュー、ビューポートの枠) もメインのウィンドウと一緒に壊れるので、先にスワップチェーンを解放する
	// 保存していない変更があれば、UI に確認を出してもらう (答えは app.closeAnswer)
	m_host.setCloseHandler([this](std::function<void()> proceed) {
		const bool unsaved = m_project && (m_unsavedGraph || !m_unsavedPipelines.empty() || m_sceneDirty);
		if (unsaved && !m_closeConfirmed && !m_options.smokeTest) {
			m_host.emit("app.closeRequested", unsavedJson());
			return;   // proceed を呼ばない (cancelClose か、答えのあとの closeWindow で続く)
		}
		releaseWindows([this, proceed] { m_render.detachViewport([this, proceed] { m_host.post(proceed); }); });
	});

	// ---- プロジェクト: スモークテストは一時フォルダにテンプレートから作る。コマンドラインで渡されたものを開く ----
	if (m_options.smokeTest) {
		std::error_code ec;
		m_smokeDir = std::filesystem::temp_directory_path() / ("sunset_editor_smoke_" + std::to_string(_getpid()));
		std::filesystem::remove_all(m_smokeDir, ec);
		m_host.bridge().callLocal("project.create",
			{ { "location", pathToUtf8(m_smokeDir) }, { "name", "Smoke" }, { "template", "deferred" }, { "remember", false } },
			[this](int status, const Json& r) {
				m_host.post([this, status, r] {
					if (status != 0) {
						log("error", "smoke", "テンプレートからプロジェクトを作れません: " + r.dump());
						m_smokeProjectFailed = true;
						return checkSmokeTest();
					}
					// テンプレートのシーンは地面と平行光源だけ (立方体なし)。
					// あとの確認は中央の立方体を使うので、既定のシーン (立方体 49 個 + 地面 + 平行光源) に置き換えて保存する
					if (m_sceneData.objects.size() != 2 || !m_sceneData.find("ground") || !m_sceneData.find("sun")) {
						log("error", "smoke", "テンプレートのシーンが地面と平行光源だけではありません");
						m_smokeProjectFailed = true;
						return checkSmokeTest();
					}
					m_host.bridge().callLocal("scene.set", { { "scene", sceneToJson(defaultScene()) }, { "label", "既定のシーン" } },
						[this](int s1, const Json& r1) {
							m_host.post([this, s1, r1] {
								if (s1 != 0) {
									log("error", "smoke", "scene.set (既定のシーン): " + r1.dump());
									m_smokeProjectFailed = true;
									return checkSmokeTest();
								}
								m_host.bridge().callLocal("scene.save", Json::object(), [this](int s2, const Json& r2) {
									m_host.post([this, s2, r2] {
										if (s2 != 0) {
											log("error", "smoke", "scene.save (既定のシーン): " + r2.dump());
											m_smokeProjectFailed = true;
										}
										m_smokeSceneReady = true;
										checkSmokeTest();
									});
								});
							});
						});
				});
			});
	} else if (!m_options.projectFile.empty()) {
		m_host.bridge().callLocal("project.open", { { "file", pathToUtf8(m_options.projectFile) } }, [this](int status, const Json& r) {
			if (status != 0) {
				m_host.post([this, r] { log("error", "project", "プロジェクトを開けません: " + r.value("message", r.dump())); });
			}
		});
	}

	// ---- UI ----
	if (!m_host.loadUi(m_options.uiIndex, m_options.uiDevUrl, error)) {
		log("error", "app", error);
		if (m_options.smokeTest) {
			m_render.stop();
			return 3;
		}
	} else {
		log("info", "app", m_options.uiDevUrl.empty() ? "UI: " + m_options.uiIndex.string() : "UI (開発サーバー): " + m_options.uiDevUrl);
	}

	// ---- スモークテストの時間切れ ----
	std::mutex              watchdogMutex;
	std::condition_variable watchdogCv;
	bool                    finished = false;
	std::thread watchdog;
	if (m_options.smokeTest) {
		watchdog = std::thread([&] {
			std::unique_lock lock(watchdogMutex);
			if (!watchdogCv.wait_for(lock, std::chrono::seconds(m_options.smokeTimeoutSec), [&] { return finished; })) {
				m_host.post([this] {
					std::cerr << "[SunsetEditor] smoke test: 時間切れ (ui.ready=" << m_uiReady << ", app.info=" << m_infoRequested
					          << ", engine=" << m_engineDone << ", frames=" << m_framesDrawn << ")\n";
					m_exitCode = 2;
					m_host.terminate();
				});
			}
		});
	}

	m_host.run();

	if (watchdog.joinable()) {
		{
			std::lock_guard lock(watchdogMutex);
			finished = true;
		}
		watchdogCv.notify_one();
		watchdog.join();
	}
	// 取り込みのスレッドを止めてから (結果は捨てる)、エンジン (とスワップチェーン) を終了し、ビューポートのウィンドウと WebView を破棄する
	m_libraryWorker.stop();
	m_render.stop();
	m_previews.clear();
	m_viewport.destroy();
	m_viewportFrame.reset();
	if (!m_smokeDir.empty()) {
		std::error_code ec;
		std::filesystem::remove_all(m_smokeDir, ec);
	}
	return m_exitCode;
}

void EditorApp::registerMethods()
{
	Bridge& b = m_host.bridge();

	// フロントエンドの準備ができた。ためていたイベントを送る
	b.registerMethod("ui.ready", [this](const Json&, Bridge::Reply r) {
		r.ok({ { "protocol", k_ProtocolVersion } });
		m_host.markReady();
		m_uiReady = true;
		checkSmokeTest();
	});

	// アプリとエンジンの情報
	b.registerMethod("app.info", [this](const Json&, Bridge::Reply r) {
		Json engine;
		{
			std::lock_guard lock(m_engineMutex);
			engine = engineJson();
		}
		r.ok({
			{ "app",      "SunsetEditor" },
			{ "version",  STUDIO_VERSION },
			{ "protocol", k_ProtocolVersion },
			{ "engine",   engine },
			{ "methods",  m_host.bridge().methods() },
			{ "window",   { { "customFrame", m_host.customFrame() }, { "maximized", m_host.isMaximized() },
			                { "devTools", m_options.devTools } } },
		});
		m_infoRequested = true;
		checkSmokeTest();
	});

	// ビューポートの矩形 (WebView のクライアント座標の CSS px) と devicePixelRatio。
	// 物理ピクセルに直して子ウィンドウを動かす。描画スレッドはその大きさに合わせてスワップチェーンを作り直す
	b.registerMethod("viewport.setRect", [this](const Json& p, Bridge::Reply r) {
		if (m_viewportFrame || m_viewportBusy) {   // 別ウィンドウにしているあいだは、Web の矩形を覚えるだけ
			const double d = p.value("dpr", 1.0);
			m_viewportWebRect = { static_cast<int>(std::lround(p.at("x").get<double>() * d)), static_cast<int>(std::lround(p.at("y").get<double>() * d)),
			                      static_cast<int>(std::lround(p.at("width").get<double>() * d)), static_cast<int>(std::lround(p.at("height").get<double>() * d)),
			                      p.value("visible", true) };
			return r.ok({ { "width", m_viewport.width() }, { "height", m_viewport.height() }, { "visible", m_viewport.visible() }, { "floating", true } });
		}
		const double dpr     = p.value("dpr", 1.0);
		const bool   visible = p.value("visible", true);
		const int x  = static_cast<int>(std::lround(p.at("x").get<double>() * dpr));
		const int y  = static_cast<int>(std::lround(p.at("y").get<double>() * dpr));
		const int x2 = static_cast<int>(std::lround((p.at("x").get<double>() + p.at("width").get<double>()) * dpr));
		const int y2 = static_cast<int>(std::lround((p.at("y").get<double>() + p.at("height").get<double>()) * dpr));
		m_viewportWebRect = { x, y, std::max(0, x2 - x), std::max(0, y2 - y), visible };
		m_viewport.setRect(x, y, std::max(0, x2 - x), std::max(0, y2 - y), visible);
		// Web のメニューなどが重なる部分 (WebView のクライアント座標の CSS px) をビューポートから切り抜く
		std::vector<ViewportWindow::Hole> holes;
		if (p.contains("holes") && p.at("holes").is_array()) {
			for (const Json& h : p.at("holes")) {
				const int hx  = static_cast<int>(std::lround(h.value("x", 0.0) * dpr)) - x;
				const int hy  = static_cast<int>(std::lround(h.value("y", 0.0) * dpr)) - y;
				const int hx2 = static_cast<int>(std::lround((h.value("x", 0.0) + h.value("width", 0.0)) * dpr)) - x;
				const int hy2 = static_cast<int>(std::lround((h.value("y", 0.0) + h.value("height", 0.0)) * dpr)) - y;
				if (hx2 > hx && hy2 > hy) {
					holes.push_back({ hx, hy, hx2 - hx, hy2 - hy });
				}
			}
		}
		m_viewport.setHoles(holes);
		m_render.wake();
		r.ok({ { "width", m_viewport.width() }, { "height", m_viewport.height() }, { "visible", m_viewport.visible() } });
	});

	// 疎通の確認。params をそのまま返す
	b.registerMethod("app.ping", [this](const Json& p, Bridge::Reply r) {
		const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - m_startTime).count();
		r.ok({ { "echo", p }, { "uptimeMs", ms } });
	});

	// ---- スキーマ (インスペクターのフォームを作るための型の説明) ----
	b.registerMethod("schema.types", [](const Json&, Bridge::Reply r) {
		r.ok(listTypes());
	});
	b.registerMethod("schema.describe", [](const Json& p, Bridge::Reply r) {
		const std::string type = p.at("type").get<std::string>();
		Json d = describeType(type);
		if (d.is_null()) {
			r.error(BridgeError::InvalidParams, "型 '" + type + "' はスキーマにありません");
		} else {
			r.ok(std::move(d));
		}
	});

	// ---- パイプラインのアセット (描画スレッドが持つので、描画スレッドで処理して返答する) ----
	//  id はアセットのパス ("pipelines/gbuffer.json")。desc はアセットの state (GfxGraphicsPipelineDesc)。
	//  RTV / DSV のフォーマットはパスの出力から決まるので、ここで変えても使われない
	auto noScene = [](const Bridge::Reply& r) {
		r.error(BridgeError::Unavailable, "ビューポートのシーンがありません (エンジンの初期化に失敗した可能性があります)");
	};

	b.registerMethod("pipeline.list", [this, noScene](const Json&, Bridge::Reply r) {
		m_render.postScene([r, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			Json list = Json::array();
			for (const auto& path : scene->pipelineFiles()) {
				const gfx::rg::PipelineAsset* a = scene->pipelines().asset(path);
				if (a && !a->compute) {
					list.push_back({ { "id", path }, { "label", path }, { "type", "GfxGraphicsPipelineDesc" } });
				}
			}
			r.ok(list);
		});
	});

	b.registerMethod("pipeline.get", [this, noScene](const Json& p, Bridge::Reply r) {
		const std::string id = p.at("id").get<std::string>();
		m_render.postScene([r, id, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			const gfx::rg::PipelineAsset* a = scene->pipelines().asset(id);
			if (!a || a->compute) {
				return r.error(BridgeError::InvalidParams, "パイプラインのアセット '" + id + "' を読めません (理由はログ)");
			}
			r.ok({ { "id", id }, { "type", "GfxGraphicsPipelineDesc" },
			       { "desc", structToJson(gfxStructInfo<GfxGraphicsPipelineDesc>(), &a->state) } });
		});
	});

	// desc は変えるフィールドだけでもよい (書かれていないフィールドは今の値のまま)。
	// 値が不正ならエラー (フィールドのパス付き)、PSO を作れなければエラー (理由はログ) で、どちらも元のまま。
	// ファイルには書かない (pipeline.save で書く)
	//  label は履歴に出す名前 (省略可)
	b.registerMethod("pipeline.update", [this, noScene](const Json& p, Bridge::Reply r) {
		const std::string id    = p.at("id").get<std::string>();
		const Json        json  = p.at("desc");
		const std::string label = p.value("label", id + " を編集");
		m_render.postScene([this, r, id, json, label, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			EditOutcome o = applyPipelineEdit(*scene, id, json);
			for (const auto& w : o.warnings) {
				log("warning", "inspector", id + ": " + w);
			}
			if (!o.ok) {
				log("error", "inspector", id + ": " + o.message);
				return r.error(o.code, o.message);
			}
			recordEdit({ label, "pipeline", id, std::move(o.before), std::move(o.after) });
			r.ok(o.result);
		});
	});

	// パスに入力 (SRV) を加える前に、パイプラインの記述子テーブルの空きを確保する (なければテーブルを足す)。
	// 変えたら履歴に入れる。result: { param, offset, changed } (新しい入力の bind に使う)
	b.registerMethod("pipeline.allocInput", [this, noScene](const Json& p, Bridge::Reply r) {
		const std::string id     = p.at("id").get<std::string>();
		const std::string pass   = p.at("pass").get<std::string>();
		const int32_t     param  = p.value("param", -1);
		const uint32_t    offset = p.value("offset", 0u);
		const int32_t     reg    = p.value("register", -1);   // シェーダーの t レジスタを指す場所にする
		const std::string label  = p.value("label", id + " に入力の場所を足す");
		m_render.postScene([this, r, id, pass, param, offset, reg, label, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			uint32_t outParam = 0, outOffset = 0;
			bool changed = false;
			EditOutcome o = allocInputSlot(*scene, id, pass, param, offset, outParam, outOffset, changed, reg);
			if (!o.ok) {
				return r.error(o.code, o.message);
			}
			if (changed) {
				recordEdit({ label, "pipelineAsset", id, std::move(o.before), std::move(o.after) });
				m_host.emit("pipeline.changed", { { "id", id } });
				log("info", "inspector", id + ": 入力の場所 (param " + std::to_string(outParam) + " の " + std::to_string(outOffset) + " 番目) を確保しました");
			}
			r.ok({ { "param", outParam }, { "offset", outOffset }, { "changed", changed } });
		});
	});

	b.registerMethod("pipeline.save", [this, noScene](const Json& p, Bridge::Reply r) {
		const std::string id = p.at("id").get<std::string>();
		m_render.postScene([this, r, id, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			if (!scene->pipelines().save(id)) {
				return r.error(BridgeError::Internal, "保存できませんでした: " + id + " (理由はログ)");
			}
			log("info", "inspector", "保存しました: " + id);
			r.ok({ { "id", id } });
		});
	});

	// ---- ビューポートのレンダーグラフ ----
	b.registerMethod("graph.get", [this, noScene](const Json&, Bridge::Reply r) {
		m_render.postScene([r, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			r.ok(graphJson(*scene));
		});
	});

	// グラフ全体の JSON (graph.get の graph と同じ形) に切り替える。読めない / コンパイルできなければ
	// エラー (理由とパス付き) で、ビューポートは前のグラフのまま。ファイルには書かない (graph.save で書く)
	//  label は履歴に出す名前 (省略可)
	b.registerMethod("graph.set", [this, noScene](const Json& p, Bridge::Reply r) {
		const std::string text  = p.at("graph").dump();
		const std::string label = p.value("label", std::string("グラフを編集"));
		m_render.postScene([this, r, text, label, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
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

	b.registerMethod("graph.save", [this, noScene](const Json&, Bridge::Reply r) {
		m_render.postScene([this, r, noScene](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return noScene(r);
			}
			gfx::rg::GraphAsset& g = scene->graph();
			const bool ok = g.save();
			std::string message = "保存できませんでした";
			for (const auto& m : g.messages()) { message += "\n" + m; }
			g.clearStatus();
			if (!ok) {
				return r.error(BridgeError::Internal, message);
			}
			log("info", "graph", "保存しました: " + g.file().filename().string());
			r.ok({ { "revision", g.revision() } });
		});
	});
}

Json EditorApp::engineJson()
{
	const char* status = m_engineStatus == EngineStatus::Ready  ? "ready"
	                   : m_engineStatus == EngineStatus::Failed ? "failed"
	                   :                                          "starting";
	Json j = { { "status", status }, { "abi", GFX_ABI_VERSION } };
	if (m_engineStatus == EngineStatus::Ready) {
		j["adapter"] = m_engineInfo.adapter;
		j["api"]     = apiName(m_engineInfo.api);
	}
	if (m_engineStatus == EngineStatus::Failed) {
		j["error"] = m_engineInfo.error;
	}
	return j;
}

void EditorApp::onEngineInit(const RenderThread::InitResult& result)
{
	// 描画スレッドから呼ばれる
	Json status;
	{
		std::lock_guard lock(m_engineMutex);
		m_engineInfo   = result;
		m_engineStatus = result.ok ? EngineStatus::Ready : EngineStatus::Failed;
		status         = engineJson();
	}
	if (result.ok) {
		log("info", "engine", "エンジンを初期化しました: " + result.adapter + " / " + apiName(result.api));
	} else {
		log("error", "engine", "エンジンを初期化できませんでした: " + result.error);
	}
	m_host.emit("engine.status", status);

	const bool ok = result.ok;
	m_host.post([this, ok] {
		m_engineDone = true;
		m_engineOk   = ok;
		checkSmokeTest();
	});
}

void EditorApp::onEngineMessage(GfxMessageSeverity severity, int32_t id, const std::string& text)
{
	// D3D12 のデバッグレイヤーのエラー / 警告 (id >= 0)。スモークテストでは 0 件であることを確認する
	if (id >= 0 && severity <= GfxMessageSeverity::Warning) {
		++m_d3dProblems;
	}
	if (captureShaderMessage(id, text)) {
		return;
	}
	log(severityName(severity), sourceName(id), text, id);
}

void EditorApp::onStats(const RenderThread::FrameStats& s)
{
	// 描画スレッドから呼ばれる
	Json passes = Json::array();
	for (const auto& t : s.passes) {
		passes.push_back({ { "name", t.name }, { "gpuMs", t.gpuMs } });
	}
	m_host.emit("stats", {
		{ "fps",     s.fps },
		{ "frameMs", s.frameMs },
		{ "cpuMs",   s.cpuMs },
		{ "width",   s.width },
		{ "height",  s.height },
		{ "frames",  s.frames },
		{ "gpuMs",   s.gpuMs },
		{ "passes",  passes },
	});
	const uint64_t frames = s.frames;
	m_host.post([this, frames] {
		m_framesDrawn = frames;
		checkSmokeTest();
	});
}

void EditorApp::log(const char* level, const char* source, const std::string& text, int32_t id)
{
	const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - m_startTime).count();
	std::cerr << "[" << source << " " << level << "] " << text << "\n";
	m_host.emit("log", { { "timeMs", ms }, { "level", level }, { "source", source }, { "id", id }, { "text", text } });
}

void EditorApp::checkSmokeTest()
{
	if (!m_options.smokeTest || m_smokeStage == SmokeStage::Finished || !m_uiReady || !m_infoRequested || !m_engineDone) {
		return;
	}

	auto finish = [this](int code, const std::string& what) {
		m_smokeStage = SmokeStage::Finished;
		const uint32_t problems = m_d3dProblems.load();
		if (code == 0 && problems > 0) {
			code = 5;
		}
		m_exitCode = code;
		std::cerr << "[SunsetEditor] smoke test: " << (code == 0 ? "OK" : what.empty() ? "D3D12 のエラー / 警告がある" : what)
		          << " (frames=" << m_framesDrawn << ", d3d12=" << problems << ")\n";
		// すでに UI スレッドのキューに積んだイベントを送ってから閉じる
		m_host.post([this] { m_host.terminate(); });
	};

	if (!m_engineOk) {
		return finish(4, "エンジンの初期化に失敗");
	}

	switch (m_smokeStage) {
	case SmokeStage::WaitProject:
		if (m_smokeProjectFailed) {
			return finish(8, "テンプレートからプロジェクトを作って開けない");
		}
		if (!m_project || !m_smokeSceneReady) {
			return;
		}
		m_smokeStage = SmokeStage::WaitFrames;
		[[fallthrough]];
	case SmokeStage::WaitFrames:
		// ビューポートが描けるまで待つ
		if (m_framesDrawn < m_options.smokeFrames) {
			return;
		}
		// テンプレートのグラフが、エラーなく描けている (シェーダーのコンパイル、パイプライン、マテリアル、ライト)
		if (m_viewportErrors.load() > 0) {
			return finish(13, "テンプレートのプロジェクトの描画でエラーが出た (ログの viewport を見る)");
		}
		m_smokeStage = SmokeStage::Inspector;
		runInspectorSelfCheck([this, finish](bool ok, const std::string& error) {
			// 返答は描画スレッドから届くので、UI スレッドで続ける
			m_host.post([this, finish, ok, error] {
				if (!ok) {
					return finish(6, "インスペクターの経路の確認に失敗: " + error);
				}
				m_smokeStage = SmokeStage::Graph;
				runGraphSelfCheck([this, finish](bool ok2, const std::string& error2) {
					m_host.post([this, finish, ok2, error2] {
						if (!ok2) {
							return finish(7, "グラフの経路の確認に失敗: " + error2);
						}
						m_smokeStage = SmokeStage::Viewer;
						m_viewerCheckStart = std::chrono::steady_clock::now();
						// 中央の立方体のアルベド (0.92, 0.55, 0.30) を、画面の中央のテクセルで読む
						m_host.bridge().callLocal("viewer.set",
							{ { "enabled", true }, { "resource", "gbAlbedo" }, { "pin", nullptr } }, [](int, const Json&) {});
						checkSmokeTest();
					});
				});
			});
		});
		return;
	case SmokeStage::Viewer:
	{
		// pin を画面の中央にする (テクスチャの大きさ = ビューポートの大きさ)
		if (!m_viewerPinned) {
			m_viewerPinned = true;
			const int cx = static_cast<int>(m_viewport.width() / 2), cy = static_cast<int>(m_viewport.height() / 2);
			m_host.bridge().callLocal("viewer.set", { { "pin", { cx, cy } } }, [](int, const Json&) {});
			return;
		}
		Json pixel;
		{
			std::lock_guard lock(m_viewerMutex);
			pixel = m_viewerPixel;
		}
		const auto elapsed = std::chrono::steady_clock::now() - m_viewerCheckStart;
		if (pixel.contains("pixel") && pixel["pixel"]["resource"] == "gbAlbedo") {
			const auto& v = pixel["pixel"]["value"];
			const bool ok = std::fabs(v[0].get<float>() - 0.92f) < 0.02f && std::fabs(v[1].get<float>() - 0.55f) < 0.02f
			             && std::fabs(v[2].get<float>() - 0.30f) < 0.02f;
			if (!ok) {
				return finish(9, "リソースビューアーのピクセルの値が違う: " + pixel.dump());
			}
			log("info", "smoke", "viewer: gbAlbedo の中央のピクセル " + v.dump());
			m_host.bridge().callLocal("viewer.set", { { "resource", "depth" }, { "depthLinear", true }, { "rangeMax", 50.0f } },
				[this](int, const Json&) {
					m_host.post([this] {
						m_host.bridge().callLocal("viewer.set", { { "enabled", false }, { "pin", nullptr } }, [](int, const Json&) {});
					});
				});
			m_smokeStage       = SmokeStage::Windows;
			m_smokeWindowStep  = 0;
			m_smokeWindowStart = std::chrono::steady_clock::now();
			return checkSmokeTest();
		}
		if (elapsed > std::chrono::seconds(15)) {
			return finish(9, "リソースビューアーのピクセルの値が届かない: " + pixel.dump() + " ");
		}
		return;
	}
	case SmokeStage::Windows:
	{
		// 別ウィンドウ: gbAlbedo のプレビューを開き、ビューポートを別ウィンドウにして描けること、戻せることを確かめる
		if (std::chrono::steady_clock::now() - m_smokeWindowStart > std::chrono::seconds(20)) {
			return finish(10, "別ウィンドウの確認が終わらない (step " + std::to_string(m_smokeWindowStep) + ")");
		}
		switch (m_smokeWindowStep) {
		case 0:
			m_smokeWindowStep = 1;
			m_host.bridge().callLocal("preview.open", { { "resource", "gbAlbedo" } }, [this, finish](int status, const Json& r) {
				m_host.post([this, finish, status, r] {
					if (status != 0) {
						return finish(10, "preview.open: " + r.dump());
					}
					// タブのプレビュー (メインのウィンドウの子) も、決まった矩形に開く
					m_host.bridge().callLocal("preview.open", { { "resource", "depth" }, { "mode", "panel" }, { "depthLinear", true }, { "rangeMax", 50.0f } },
						[this, finish](int status2, const Json& r2) {
							m_host.post([this, finish, status2, r2] {
								if (status2 != 0) {
									return finish(10, "preview.open (panel): " + r2.dump());
								}
								m_host.bridge().callLocal("preview.setRect",
									{ { "id", r2.at("id") }, { "x", 0 }, { "y", 0 }, { "width", 240 }, { "height", 160 }, { "dpr", 1.0 } },
									[this, finish](int status3, const Json& r3) {
										m_host.post([this, finish, status3, r3] {
											if (status3 != 0) {
												return finish(10, "preview.setRect: " + r3.dump());
											}
											m_smokeWindowStep = 2;
										});
									});
							});
						});
				});
			});
			return;
		case 2:
		{
			// 2 つのプレビューが描けた (表示できない理由が空) ことが描画スレッドから届くまで待つ
			size_t known = 0;
			for (const auto& e : m_previews) {
				if (e.statusKnown) {
					if (!e.status.empty()) {
						return finish(10, "プレビューを表示できない: " + e.settings.resource + ": " + e.status);
					}
					++known;
				}
			}
			if (known < 2) {
				return;
			}
			log("info", "smoke", "preview: gbAlbedo を別ウィンドウに、depth をタブに表示");
			m_smokeWindowStep = 3;
			floatViewport(true, -1, -1, [this, finish](bool ok, const std::string& error) {
				if (!ok) {
					return finish(10, "ビューポートを別ウィンドウにできない: " + error);
				}
				m_smokeFrameMark  = m_framesDrawn;
				m_smokeWindowStep = 4;
			});
			return;
		}
		case 4:
			if (m_framesDrawn < m_smokeFrameMark + 10) {
				return;
			}
			log("info", "smoke", "viewport: 別ウィンドウで描画");
			m_smokeWindowStep = 5;
			floatViewport(false, -1, -1, [this, finish](bool ok, const std::string& error) {
				if (!ok) {
					return finish(10, "ビューポートを戻せない: " + error);
				}
				closeAllPreviews();
				m_smokeWindowStep = 6;
			});
			return;
		case 6:
			if (!m_previews.empty()) {
				return;
			}
			m_smokeStage = SmokeStage::Shader;
			runShaderSelfCheck([this, finish](bool ok, const std::string& error) {
				m_host.post([this, finish, ok, error] {
					if (!ok) {
						return finish(11, "シェーダー編集の経路の確認に失敗: " + error);
					}
					m_smokeStage     = SmokeStage::WaitAfter;
					m_smokeFrameMark = m_framesDrawn;
				});
			});
			return;
		default:
			return;
		}
	}
	case SmokeStage::WaitAfter:
		// パイプラインとグラフを作り直したあとも描けていること
		if (m_framesDrawn < m_smokeFrameMark + 20) {
			return;
		}
		// 空のテンプレートからも作って開けること (背景だけのグラフ、空のシーン)
		m_smokeStage     = SmokeStage::EmptyProject;
		m_smokeErrorMark = m_viewportErrors.load();
		m_host.bridge().callLocal("project.create",
			{ { "location", pathToUtf8(m_smokeDir) }, { "name", "SmokeEmpty" }, { "template", "empty" }, { "remember", false } },
			[this, finish](int status, const Json& r) {
				m_host.post([this, finish, status, r] {
					if (status != 0) {
						return finish(14, "空のテンプレートからプロジェクトを作って開けない: " + r.dump());
					}
					m_smokeStage     = SmokeStage::EmptyFrames;
					m_smokeFrameMark = m_framesDrawn;
				});
			});
		return;
	case SmokeStage::EmptyFrames:
		if (m_framesDrawn < m_smokeFrameMark + 20) {
			return;
		}
		if (m_viewportErrors.load() != m_smokeErrorMark) {
			return finish(14, "空のプロジェクトの描画でエラーが出た (ログの viewport を見る)");
		}
		if (!m_sceneError.empty() || !m_sceneData.objects.empty()) {
			return finish(14, "空のプロジェクトのシーンが空でない: " + m_sceneError);
		}
		log("info", "smoke", "project.create: 空のテンプレートから作って開き、エラーなく描けた");
		finish(0, "");
		return;
	default:
		return;
	}
}

// ファイルを順に shader.compile し、最初の失敗で止める (スモークテストの空のプロジェクトの段階)
void EditorApp::compileSmokeShaders(std::vector<std::string> paths, std::function<void(bool ok, const std::string& error)> done)
{
	if (paths.empty()) {
		return done(true, "");
	}
	const std::string path = paths.front();
	paths.erase(paths.begin());
	m_host.bridge().callLocal("shader.compile", { { "path", path } }, [this, paths, path, done](int s, const Json& r) {
		if (s != 0 || !r.value("ok", false)) {
			return done(false, path + ": " + (s != 0 ? r.dump() : r.value("messages", std::string())));
		}
		m_host.post([this, paths, done] { compileSmokeShaders(paths, done); });
	});
}

// シェーダー編集の経路を、フロントエンドと同じ Bridge のメソッドで呼ぶ
//   1. asset.read で composite.ps.hlsl を読み、shader.compile が通ってリフレクション (t0 gScene) が返る
//   2. 壊した内容 (保存しない) はエラーになり、メッセージに行番号が付く。ログには出さない
//   3. テンプレートのシェーダーとパイプラインを作り、コンパイルが通る
void EditorApp::runShaderSelfCheck(std::function<void(bool ok, const std::string& error)> done)
{
	Bridge& b = m_host.bridge();
	b.callLocal("asset.read", { { "path", "shaders/composite.ps.hlsl" } }, [this, done](int s1, const Json& r1) {
		if (s1 != 0) {
			return done(false, "asset.read: " + r1.dump());
		}
		const std::string text = r1.at("text").get<std::string>();
		m_host.bridge().callLocal("shader.compile", { { "path", "shaders/composite.ps.hlsl" } }, [this, done, text](int s2, const Json& r2) {
			bool hasScene = false;
			if (s2 == 0 && r2.contains("reflection")) {
				for (const auto& bnd : r2["reflection"]["bindings"]) {
					hasScene = hasScene || bnd.value("name", std::string()) == "gScene";
				}
			}
			if (s2 != 0 || !r2.value("ok", false) || !hasScene) {
				return done(false, "shader.compile (正しい内容): " + r2.dump().substr(0, 400));
			}
			const std::string broken = text + "\nfloat4 broken( { return 0 }\n";
			m_host.bridge().callLocal("shader.compile", { { "path", "shaders/composite.ps.hlsl" }, { "text", broken } },
				[this, done](int s3, const Json& r3) {
					const std::string msg = r3.value("messages", std::string());
					if (s3 != 0 || r3.value("ok", true) || msg.find("composite.ps.hlsl") == std::string::npos) {
						return done(false, "shader.compile (壊した内容): " + r3.dump().substr(0, 400));
					}
					log("info", "smoke", "shader.compile: 正しい内容は通り、壊した内容はエラー");
					m_host.post([this, done] {
						const std::string ps = "shaders/smoke_new.ps.hlsl";
						m_host.bridge().callLocal("asset.create", { { "template", "shader.fullscreen.ps" }, { "path", ps } }, [this, done, ps](int s4, const Json& r4) {
							if (s4 != 0) {
								return done(false, "asset.create (shader): " + r4.dump());
							}
							m_host.bridge().callLocal("asset.create", { { "template", "pipeline.fullscreen" }, { "path", "pipelines/smoke_new.json" }, { "shader", ps } },
								[this, done, ps](int s5, const Json& r5) {
									if (s5 != 0) {
										return done(false, "asset.create (pipeline): " + r5.dump());
									}
									m_host.bridge().callLocal("shader.compile", { { "path", ps } }, [this, done](int s6, const Json& r6) {
										if (s6 != 0 || !r6.value("ok", false)) {
											return done(false, "テンプレートのシェーダーがコンパイルできない: " + r6.dump().substr(0, 400));
										}
										log("info", "smoke", "asset.create: テンプレートのシェーダーとパイプラインを作った");
										m_host.post([this, done] { runSceneSelfCheck(done); });
									});
								});
						});
					});
				});
		});
	});
}

// シーンの経路: 既定のシーン (立方体 49 個 + 地面 + 平行光源) が読めて、ビューポートの中央をクリックすると中央の立方体を選び、
// scene.set で動かして edit.undo で戻せる
void EditorApp::runSceneSelfCheck(std::function<void(bool ok, const std::string& error)> done)
{
	Bridge& b = m_host.bridge();
	b.callLocal("scene.get", Json::object(), [this, done](int s1, const Json& r1) {
		if (s1 != 0 || r1["scene"]["objects"].size() != 51) {
			return done(false, "scene.get: " + r1.dump().substr(0, 300));
		}
		const Json original = r1["scene"];
		const int cx = static_cast<int>(m_viewport.width() / 2), cy = static_cast<int>(m_viewport.height() / 2);
		m_host.bridge().callLocal("scene.pickAt", { { "x", cx }, { "y", cy } }, [this, done, original](int s2, const Json& r2) {
			if (s2 != 0 || r2.value("id", std::string()) != "center") {
				return done(false, "scene.pickAt (中央): " + r2.dump());
			}
			Json moved = original;
			moved["objects"][0]["position"] = { 0, 4.0, 0 };
			m_host.post([this, done, moved] {
				m_host.bridge().callLocal("scene.set", { { "scene", moved }, { "label", "Center を動かす" } }, [this, done](int s3, const Json& r3) {
					if (s3 != 0 || !r3.value("dirty", false)) {
						return done(false, "scene.set: " + r3.dump());
					}
					m_host.post([this, done] {
						m_host.bridge().callLocal("edit.undo", Json::object(), [this, done](int s4, const Json& r4) {
							m_host.post([this, done, s4, r4] {
								if (s4 != 0 || r4.value("kind", std::string()) != "scene" || m_sceneData.objects.empty()
								    || m_sceneData.objects[0].position[1] != 1.5f) {
									return done(false, "edit.undo (シーン): " + r4.dump());
								}
								log("info", "smoke", "scene: 51 個 (立方体 49 + 地面 + ライト) を読み、中央をクリックで選び、動かして元に戻した");
								done(true, {});
							});
						});
					});
				});
			});
		});
	});
}

// pipeline.get / pipeline.update を、フロントエンドと同じ経路 (Bridge のメソッド) で呼ぶ
//   1. 正しい変更 (カリングなし + ワイヤーフレーム) が反映される
//   2. 不正な値はエラーになる
//   3. 元に戻す
void EditorApp::runInspectorSelfCheck(std::function<void(bool ok, const std::string& error)> done)
{
	Bridge& b = m_host.bridge();
	const Json change  = { { "rasterizerState", { { "cullMode", "None" }, { "fillMode", "Wireframe" } } } };
	const Json invalid = { { "rasterizerState", { { "cullMode", "Sideways" } } } };
	const Json restore = { { "rasterizerState", { { "cullMode", "Back" }, { "fillMode", "Solid" } } } };

	const std::string id = "pipelines/gbuffer.json";
	b.callLocal("pipeline.update", { { "id", id }, { "desc", change } }, [this, done, invalid, restore, id](int status, const Json& r) {
		if (status != 0 || r["desc"]["rasterizerState"]["fillMode"] != "Wireframe") {
			return done(false, "変更が反映されない: " + r.dump());
		}
		log("info", "smoke", "pipeline.update: ワイヤーフレームに変更");
		m_host.bridge().callLocal("pipeline.update", { { "id", id }, { "desc", invalid } }, [this, done, restore, id](int status2, const Json& r2) {
			if (status2 == 0 || r2.value("code", 0) != static_cast<int>(BridgeError::InvalidParams)) {
				return done(false, "不正な値がエラーにならない: " + r2.dump());
			}
			m_host.bridge().callLocal("pipeline.update", { { "id", id }, { "desc", restore } }, [done](int status3, const Json& r3) {
				if (status3 != 0 || r3["desc"]["rasterizerState"]["cullMode"] != "Back") {
					return done(false, "元に戻せない: " + r3.dump());
				}
				done(true, {});
			});
		});
	});
}
// graph.get / graph.set を、フロントエンドと同じ経路で呼ぶ
//   1. Grid のパスを無効にすると、実行するパスから外れる
//   2. コンパイルできないグラフ (Composite のパイプラインがない) はエラーで、前のまま
//   3. 元に戻す
void EditorApp::runGraphSelfCheck(std::function<void(bool ok, const std::string& error)> done)
{
	m_host.bridge().callLocal("graph.get", Json::object(), [this, done](int status, const Json& g) {
		if (status != 0) {
			return done(false, "graph.get: " + g.dump());
		}
		const Json   original = g["graph"];
		const size_t full     = g["order"].size();   // すべてのパスの数 (テンプレートで変わる)
		auto withPass = [&](const std::string& name, const char* key, const Json& value) {
			Json j = original;
			for (auto& p : j["passes"]) {
				if (p["name"] == name) {
					p[key] = value;
				}
			}
			return j;
		};
		const Json noGrid     = withPass("Grid", "enabled", false);
		const Json noLighting = withPass("Lighting", "enabled", false);   // 深度を SRV で読まない形 (DSV / DSVRead だけ)
		const Json broken     = withPass("Composite", "pipeline", "");
		Bridge& b = m_host.bridge();
		b.callLocal("graph.set", { { "graph", noGrid } }, [this, done, noLighting, broken, original, full](int s1, const Json& r1) {
			const auto& order = r1["order"];
			if (s1 != 0 || std::find(order.begin(), order.end(), "Grid") != order.end()) {
				return done(false, "Grid を無効にできない: " + r1.dump());
			}
			log("info", "smoke", "graph.set: Grid のパスを無効に変更");
			m_host.bridge().callLocal("graph.set", { { "graph", noLighting } }, [this, done, broken, original, full](int s2, const Json& r2) {
				const auto& order2 = r2["order"];
				if (s2 != 0 || std::find(order2.begin(), order2.end(), "Lighting") != order2.end()) {
					return done(false, "Lighting を無効にできない: " + r2.dump());
				}
				log("info", "smoke", "graph.set: Lighting のパスを無効に変更");
				m_host.bridge().callLocal("graph.set", { { "graph", broken } }, [this, done, original, full](int s3, const Json& r3) {
					if (s3 == 0 || r3.value("code", 0) != static_cast<int>(BridgeError::InvalidParams)) {
						return done(false, "コンパイルできないグラフがエラーにならない: " + r3.dump());
					}
					m_host.bridge().callLocal("graph.set", { { "graph", original } }, [this, done, full](int s4, const Json& r4) {
						if (s4 != 0 || r4["order"].size() != full) {
							return done(false, "元に戻せない: " + r4.dump());
						}
						// 元に戻す (Lighting を無効にした状態) → やり直す (元のグラフ)。
						// この返事は描画スレッドで届き、履歴への記録 (recordEdit) は UI スレッドに積まれている。
						// 記録より先に元に戻すと 1 つ前の編集を戻してしまうので、UI スレッドに積んでから呼ぶ
						m_host.post([this, done, full] {
						Bridge& br = m_host.bridge();
						br.callLocal("edit.undo", Json::object(), [this, done, full](int u1, const Json& ru1) {
						if (u1 != 0) {
							return done(false, "edit.undo: " + ru1.dump());
						}
						m_host.bridge().callLocal("graph.get", Json::object(), [this, done, full](int g1, const Json& rg1) {
						const auto& order1 = rg1["order"];
						if (g1 != 0 || std::find(order1.begin(), order1.end(), "Lighting") != order1.end()) {
							return done(false, "元に戻したグラフが違う: " + rg1.dump());
						}
						m_host.post([this, done, full] {   // 元に戻した記録 (didUndo) のあとに
						m_host.bridge().callLocal("edit.redo", Json::object(), [this, done, full](int u2, const Json& ru2) {
						if (u2 != 0 || ru2["state"]["canRedo"] != false) {
							return done(false, "edit.redo: " + ru2.dump());
						}
						m_host.bridge().callLocal("graph.get", Json::object(), [this, done, full](int g2, const Json& rg2) {
						if (g2 != 0 || rg2["order"].size() != full) {
							return done(false, "やり直したグラフが違う: " + rg2.dump());
						}
						log("info", "smoke", "edit.undo / edit.redo: グラフを戻してやり直した");
						// 保存はプロジェクトのアセットの起点 (version 2 はプロジェクトのフォルダ) に書く
						m_host.bridge().callLocal("graph.save", Json::object(), [this, done](int s5, const Json& r5) {
							if (s5 != 0) {
								return done(false, "graph.save: " + r5.dump());
							}
							m_host.post([this, done] {
								std::error_code ec;
								const auto file = m_project ? m_project->assetRoot() / pathFromUtf8(m_project->desc.viewportGraph) : std::filesystem::path();
								const bool inProject = !file.empty() && std::filesystem::exists(file, ec) && !m_smokeDir.empty()
									&& pathToUtf8(file).rfind(pathToUtf8(m_smokeDir), 0) == 0;
								if (!inProject) {
									return done(false, "graph.save がプロジェクトに書いていない: " + pathToUtf8(file));
								}
								log("info", "smoke", "graph.save: プロジェクトに保存");
								done(true, {});
							});
						});
						});
						});
						});
						});
						});
						});
					});
				});
			});
		});
	});
}
// ============================================================
//  プロジェクト (M4a)
// ============================================================
Json EditorApp::projectJson() const
{
	if (!m_project) {
		return { { "open", false } };
	}
	return {
		{ "open",      true },
		{ "name",      m_project->desc.name },
		{ "file",      pathToUtf8(m_project->file) },
		{ "dir",       pathToUtf8(m_project->dir()) },
		{ "assetRoot", pathToUtf8(m_project->assetRoot()) },
		{ "engine",    m_project->desc.engine },
		{ "graph",     m_project->desc.viewportGraph },
		{ "legacyLayout", m_project->desc.legacyLayout() },
		{ "materialMigration", materialMigrationJson() },   // マテリアルのころのプロジェクトなら、移すもの
		{ "scene",     m_project->desc.viewportScene },
	};
}

void EditorApp::openProject(const std::filesystem::path& file, std::function<void(bool, const Json&, const std::string&)> done)
{
	if (m_projectBusy) {
		return done(false, {}, "ほかのプロジェクトを開いています");
	}
	Project project;
	ProjectDiagnostics diag;
	if (!loadProject(file, project, diag, STUDIO_GFX_VERSION)) {
		std::string message = "プロジェクトを開けません: " + pathToUtf8(file);
		for (const auto& e : diag.errors) { message += "\n" + e; }
		return done(false, {}, message);
	}
	for (const auto& w : diag.warnings) {
		log("warning", "project", w);
	}

	ensureProjectSupport(project);   // M5-5 より前のプロジェクトに、ライトの種類のファイルを足す
	m_projectBusy = true;
	closeAllPreviews();   // 前のプロジェクトのリソースを表示している
	m_shaderErrors.clear();
	m_render.openProject(project.assetRoot(), project.desc.viewportGraph,
		[this, project, done](bool ok, const std::string& error) {
			// 描画スレッドから呼ばれる
			m_host.post([this, project, done, ok, error] {
				m_projectBusy = false;
				if (!ok) {
					m_project.reset();
					m_host.setTitle("SunsetEditor");
					m_host.emit("project.changed", projectJson());
					return done(false, {}, "プロジェクトのビューポートを作れません: " + error);
				}
				m_project = project;
				m_undo.clear();
				emitEditState();
				loadProjectScene();
				m_host.setTitle(project.desc.name + " - SunsetEditor");
				log("info", "project", "プロジェクトを開きました: " + pathToUtf8(project.file));
				const Json info = projectJson();
				m_host.emit("project.changed", info);
				done(true, info, {});
			});
		});
}

void EditorApp::registerProjectMethods()
{
	Bridge& b = m_host.bridge();
	auto reply = [](Bridge::Reply r) {
		return [r](bool ok, const Json& result, const std::string& error) {
			if (ok) {
				r.ok(result);
			} else    {
				r.error(BridgeError::InvalidParams, error);
			}
		};
	};

	b.registerMethod("project.info", [this](const Json&, Bridge::Reply r) { r.ok(projectJson()); });

	b.registerMethod("project.recent", [this](const Json&, Bridge::Reply r) {
		m_recent.load();
		Json list = Json::array();
		for (const auto& e : m_recent.entries()) {
			list.push_back({ { "file", pathToUtf8(e.file) }, { "name", e.name }, { "exists", e.exists } });
		}
		const std::filesystem::path docs = documentsFolder();
		r.ok({ { "projects", list }, { "defaultLocation", docs.empty() ? std::string() : pathToUtf8(docs / "SunsetStudio") } });
	});

	b.registerMethod("project.templates", [this](const Json&, Bridge::Reply r) {
		Json list = Json::array();
		std::error_code ec;
		for (const auto& e : std::filesystem::directory_iterator(m_options.templateRoot, ec)) {
			if (e.is_directory(ec)) {
				const std::string id = pathToUtf8(e.path().filename());
				const std::string label = id == "deferred" ? "ディファード (G-Buffer → ライティング → グリッド → 合成)"
				                        : id == "empty"    ? "空 (背景だけのグラフ、空のシーン)"
				                                           : id;
				list.push_back({ { "id", id }, { "label", label } });
			}
		}
		r.ok(list);
	});

	b.registerMethod("project.open", [this, reply](const Json& p, Bridge::Reply r) {
		const std::filesystem::path file = pathFromUtf8(p.at("file").get<std::string>());
		openProject(file, [this, r, reply](bool ok, const Json& result, const std::string& error) {
			if (ok) {
				m_recent.add(*m_project);
				m_recent.save();
			}
			reply(r)(ok, result, error);
		});
	});

	// 古い構成 (version 1、Assets/) のプロジェクトを、直下に並べる構成 (version 2) に移す。
	// 描画スレッドのシーンを閉じてから移し、開き直す (編集の履歴は消える)
	b.registerMethod("project.migrate", [this, reply](const Json&, Bridge::Reply r) {
		if (!m_project) {
			return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
		}
		if (m_projectBusy) {
			return r.error(BridgeError::Unavailable, "プロジェクトを開いています");
		}
		if (!m_project->desc.legacyLayout()) {
			return r.error(BridgeError::InvalidParams, "すでに新しい構成です");
		}
		closeAllPreviews();
		m_shaderErrors.clear();
		if (m_viewportFrame) {
			floatViewport(false, -1, -1, [](bool, const std::string&) {});
		}
		m_projectBusy = true;
		m_render.closeProject([this, r, reply] {
			m_host.post([this, r, reply] {
				m_projectBusy = false;
				Project p = *m_project;
				std::vector<std::string> moved;
				std::string error;
				const bool migrated = migrateProjectLayout(p, moved, error);
				if (migrated) {
					std::string list;
					for (const auto& m : moved) { list += (list.empty() ? "" : ", ") + m; }
					log("info", "project", "新しい構成に移しました (Assets/ から直下へ: " + list + ")");
				} else {
					log("error", "project", "新しい構成に移せませんでした: " + error);
				}
				// 移せても移せなくても開き直す
				openProject(p.file, [this, r, reply, migrated, error](bool ok, const Json& result, const std::string& err) {
					if (ok) {
						m_recent.add(*m_project);
						m_recent.save();
					}
					if (!migrated) {
						return r.error(BridgeError::InvalidParams, error);
					}
					reply(r)(ok, result, err);
				});
			});
		});
	});

	// location の下に <name>/<name>.sunsetproj を作り、テンプレートの中身を直下にコピーして開く
	b.registerMethod("project.create", [this, reply](const Json& p, Bridge::Reply r) {
		const std::string           name     = p.at("name").get<std::string>();
		const std::filesystem::path location = pathFromUtf8(p.at("location").get<std::string>());
		const std::string           tmpl     = p.value("template", std::string("deferred"));
		const bool                  remember = p.value("remember", true);
		if (tmpl.find_first_of("/\\.") != std::string::npos) {
			return r.error(BridgeError::InvalidParams, "テンプレートの名前が不正です: " + tmpl);
		}
		Project created;
		std::string error;
		if (!createProject(location, name, m_options.templateRoot / pathFromUtf8(tmpl), STUDIO_GFX_VERSION, created, error)) {
			return r.error(BridgeError::InvalidParams, error);
		}
		log("info", "project", "プロジェクトを作りました: " + pathToUtf8(created.file));
		openProject(created.file, [this, r, reply, remember](bool ok, const Json& result, const std::string& err) {
			if (ok && remember) {
				m_recent.add(*m_project);
				m_recent.save();
			}
			reply(r)(ok, result, err);
		});
	});

	b.registerMethod("project.close", [this](const Json&, Bridge::Reply r) {
		if (m_projectBusy) {
			return r.error(BridgeError::Unavailable, "プロジェクトを開いています");
		}
		closeAllPreviews();
		m_shaderErrors.clear();
		if (m_viewportFrame) {
			floatViewport(false, -1, -1, [](bool, const std::string&) {});
		}
		m_render.closeProject([this, r] {
			m_host.post([this, r] {
				m_project.reset();
				m_undo.clear();
				emitEditState();
				loadProjectScene();
				m_host.setTitle("SunsetEditor");
				m_host.emit("project.changed", projectJson());
				r.ok(projectJson());
			});
		});
	});

	// パネルの配置 (UI が決めた JSON をそのまま Saved/Layout.json に置く)
	b.registerMethod("project.layout.get", [this](const Json&, Bridge::Reply r) {
		if (!m_project) {
			return r.ok({ { "layout", nullptr } });
		}
		std::ifstream f(m_project->layoutFile(), std::ios::binary);
		if (!f) {
			return r.ok({ { "layout", nullptr } });
		}
		std::stringstream ss;
		ss << f.rdbuf();
		try {
			r.ok({ { "layout", Json::parse(ss.str()) } });
		} catch (const std::exception&) {
			r.ok({ { "layout", nullptr } });   // 壊れていたら既定の配置
		}
	});
	b.registerMethod("project.layout.set", [this](const Json& p, Bridge::Reply r) {
		if (!m_project) {
			return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
		}
		std::error_code ec;
		std::filesystem::create_directories(m_project->savedDir(), ec);
		std::ofstream f(m_project->layoutFile(), std::ios::binary | std::ios::trunc);
		if (!f || !(f << p.at("layout").dump(1))) {
			return r.error(BridgeError::Internal, "書き込めません: " + pathToUtf8(m_project->layoutFile()));
		}
		r.ok();
	});

	// ---- OS のダイアログ (UI スレッドで、閉じるまで戻らない) ----
	b.registerMethod("dialog.openProject", [this](const Json&, Bridge::Reply r) {
		const auto file = openProjectDialog(m_host.nativeWindow());
		r.ok({ { "file", file ? Json(pathToUtf8(*file)) : Json(nullptr) } });
	});
	b.registerMethod("dialog.pickFolder", [this](const Json& p, Bridge::Reply r) {
		const auto folder = pickFolderDialog(m_host.nativeWindow(), pathFromUtf8(p.value("initial", std::string())));
		r.ok({ { "folder", folder ? Json(pathToUtf8(*folder)) : Json(nullptr) } });
	});
}
// ============================================================
//  編集の履歴 (M4)
// ============================================================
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
			return r.error(BridgeError::Unavailable, "元に戻す / やり直すを処理しています");
		}
		const UndoStack::Entry* top = undo ? m_undo.peekUndo() : m_undo.peekRedo();
		if (!top) {
			return r.error(BridgeError::Unavailable, undo ? "元に戻す編集がありません" : "やり直す編集がありません");
		}
		const UndoStack::Entry entry = *top;
		const Json target = undo ? entry.before : entry.after;
		m_editBusy = true;
		m_render.postScene([this, r, entry, target, undo](GraphicsEngine& engine, ViewportRenderer* scene) {
			EditOutcome o;
			if (!scene) {
				o.message = "ビューポートのシーンがありません";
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
					o.message = "パイプラインを戻せません (理由はログ)";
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
					o.message = "シーンを戻せません";
				}
			} else {
				o.message = "知らない種類の編集です: " + entry.kind;
			}
			m_host.post([this, r, entry, undo, o] {
				m_editBusy = false;
				if (!o.ok) {
					log("error", "edit", std::string(undo ? "元に戻せません: " : "やり直せません: ") + entry.label + "\n" + o.message);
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
				log("info", "edit", std::string(undo ? "元に戻しました: " : "やり直しました: ") + entry.label);
				r.ok({ { "label", entry.label }, { "kind", entry.kind }, { "target", entry.target }, { "state", m_undo.state() } });
			});
		});
	};
	b.registerMethod("edit.undo", [step](const Json&, Bridge::Reply r) { step(true, r); });
	b.registerMethod("edit.redo", [step](const Json&, Bridge::Reply r) { step(false, r); });
}
// ============================================================
//  リソースビューアー (M4)
// ============================================================
Json EditorApp::viewerJson(const ResourceViewer::Settings& v)
{
	return {
		{ "enabled", v.enabled }, { "resource", v.resource }, { "after", v.after }, { "group", v.group }, { "mip", v.mip }, { "channels", v.channels },
		{ "depthLinear", v.depthLinear }, { "exposure", v.exposure }, { "rangeMin", v.rangeMin },
		{ "rangeMax", v.rangeMax }, { "gamma", v.gamma }, { "pin", v.pinX >= 0 ? Json{ v.pinX, v.pinY } : Json(nullptr) },
	};
}

bool EditorApp::applyViewerPatch(const Json& p, ResourceViewer::Settings& v, std::string& error)
{
	try {
		if (p.contains("enabled"))     { v.enabled     = p.at("enabled").get<bool>(); }
		if (p.contains("resource")) {
			v.resource = p.at("resource").get<std::string>();
			v.after.clear();   // 時点を書かなければ、フレームの最後の内容
			v.group.clear();
		}
		if (p.contains("after"))       { v.after       = p.at("after").get<std::string>(); }
		if (p.contains("group"))       { v.group       = p.at("group").get<std::string>(); }
		if (p.contains("mip"))         { v.mip         = p.at("mip").get<uint32_t>(); }
		if (p.contains("channels"))    { v.channels    = p.at("channels").get<uint32_t>() & 0xF; }
		if (p.contains("depthLinear")) { v.depthLinear = p.at("depthLinear").get<bool>(); }
		if (p.contains("exposure"))    { v.exposure    = p.at("exposure").get<float>(); }
		if (p.contains("rangeMin"))    { v.rangeMin    = p.at("rangeMin").get<float>(); }
		if (p.contains("rangeMax"))    { v.rangeMax    = p.at("rangeMax").get<float>(); }
		if (p.contains("gamma"))       { v.gamma       = p.at("gamma").get<bool>(); }
		if (p.contains("pin")) {
			const Json& pin = p.at("pin");
			v.pinX = pin.is_array() ? pin.at(0).get<int>() : -1;
			v.pinY = pin.is_array() ? pin.at(1).get<int>() : -1;
		}
	} catch (const std::exception& e) {
		error = std::string("値が不正です: ") + e.what();
		return false;
	}
	return true;
}

void EditorApp::registerViewerMethods()
{
	Bridge& b = m_host.bridge();
	// 最新の viewer.pixel (イベントと同じ形)
	b.registerMethod("viewer.pixel.get", [this](const Json&, Bridge::Reply r) {
		std::lock_guard lock(m_viewerMutex);
		r.ok(m_viewerPixel.is_null() ? Json{ { "status", "" } } : m_viewerPixel);
	});
	b.registerMethod("viewer.get", [this](const Json&, Bridge::Reply r) {
		m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			r.ok(viewerJson(scene->viewer().settings()));
		});
	});
	// 書かれた項目だけを変える
	b.registerMethod("viewer.set", [this](const Json& p, Bridge::Reply r) {
		m_render.postScene([r, p](GraphicsEngine&, ViewportRenderer* scene) {
			if (!scene) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			if (!scene->viewerOk()) {
				return r.error(BridgeError::Unavailable, "リソースビューアーを使えません (理由はログ)");
			}
			ResourceViewer::Settings v = scene->viewer().settings();
			std::string error;
			if (!applyViewerPatch(p, v, error)) {
				return r.error(BridgeError::InvalidParams, error);
			}
			scene->viewer().settings() = v;
			r.ok(viewerJson(v));
		});
	});
}
} // namespace studio
