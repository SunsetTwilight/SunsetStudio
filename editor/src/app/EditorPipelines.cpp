// ============================================================
//  editor/src/app/EditorPipelines.cpp
//
//  パイプラインのアセットの編集と、インスペクターのフォームに使う型の説明。
//  アセットは描画スレッドが持つので、描画スレッドで処理して返答する。
//    schema.types / schema.describe
//    pipeline.list / pipeline.get / pipeline.update / pipeline.allocInput / pipeline.save
// ============================================================
#include "EditorApp.h"
#include "EditOutcome.h"
#include "services/Language.h"
#include "services/PassLinkage.h"
#include "services/SchemaJson.h"

#include "gfx/rendergraph/GraphJson.h"
#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <set>

namespace Studio
{
	namespace
	{
		// パイプラインのアセット全体 (shaders / layout / state) の JSON
		Json pipelineAssetJson(const Gfx::Rg::PipelineAsset& asset)
		{
			return Json::parse(gfxJsonStringify(Gfx::Rg::pipelineAssetToJson(asset)));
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
			const Gfx::Rg::PipelineAsset* current = scene.pipelines().asset(id);
			if (!current) {
				return o.message = "パイプラインのアセット '" + id + "' を読めません", o;
			}
			Gfx::Rg::PipelineAsset next = *current;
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
	} // namespace

	// パイプラインのアセットの state に desc を上書きする (書かれていないフィールドは今の値のまま)
	EditOutcome applyPipelineEdit(ViewportRenderer& scene, const std::string& id, const Json& json)
	{
		EditOutcome o;
		const Gfx::Rg::PipelineAsset* current = scene.pipelines().asset(id);
		if (!current || current->compute) {
			o.message = "パイプラインのアセット '" + id + "' を読めません";
			return o;
		}
		Gfx::Rg::PipelineAsset next = *current;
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

	// パイプラインのアセット全体を json に差し替える (元に戻す / やり直すの "pipelineAsset")
	EditOutcome applyPipelineAssetEdit(ViewportRenderer& scene, const std::string& id, const Json& json)
	{
		EditOutcome o;
		GfxJson gj;
		std::string error;
		Gfx::Rg::PipelineAsset next;
		if (!gfxJsonParse(json.dump(), gj, &error) || !Gfx::Rg::pipelineAssetFromJson(gj, next)) {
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

	void replyNoScene(const Bridge::Reply& r)
	{
		r.error(BridgeError::Unavailable, "ビューポートのシーンがありません (エンジンの初期化に失敗した可能性があります)");
	}

	void EditorApp::registerPipelineMethods()
	{
		Bridge& b = m_host.bridge();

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
		b.registerMethod("pipeline.list", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				Json list = Json::array();
				for (const auto& path : scene->pipelineFiles()) {
					const Gfx::Rg::PipelineAsset* a = scene->pipelines().asset(path);
					if (a && !a->compute) {
						list.push_back({ { "id", path }, { "label", path }, { "type", "GfxGraphicsPipelineDesc" } });
					}
				}
				r.ok(list);
			});
		});

		b.registerMethod("pipeline.get", [this](const Json& p, Bridge::Reply r) {
			const std::string id = p.at("id").get<std::string>();
			m_render.postScene([r, id](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				const Gfx::Rg::PipelineAsset* a = scene->pipelines().asset(id);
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
		b.registerMethod("pipeline.update", [this](const Json& p, Bridge::Reply r) {
			const std::string id    = p.at("id").get<std::string>();
			const Json        json  = p.at("desc");
			const std::string label = p.value("label", id + " を編集");
			m_render.postScene([this, r, id, json, label](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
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
		b.registerMethod("pipeline.allocInput", [this](const Json& p, Bridge::Reply r) {
			const std::string id     = p.at("id").get<std::string>();
			const std::string pass   = p.at("pass").get<std::string>();
			const int32_t     param  = p.value("param", -1);
			const uint32_t    offset = p.value("offset", 0u);
			const int32_t     reg    = p.value("register", -1);   // シェーダーの t レジスタを指す場所にする
			const std::string label  = p.value("label", id + " に入力の場所を足す");
			m_render.postScene([this, r, id, pass, param, offset, reg, label](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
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
					log("info", "inspector", tr("{}: 入力の場所 (param {} の {} 番目) を確保しました", "{}: reserved an input slot (param {}, offset {})", id, outParam, outOffset));
				}
				r.ok({ { "param", outParam }, { "offset", outOffset }, { "changed", changed } });
			});
		});

		b.registerMethod("pipeline.save", [this](const Json& p, Bridge::Reply r) {
			const std::string id = p.at("id").get<std::string>();
			m_render.postScene([this, r, id](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return replyNoScene(r);
				}
				if (!scene->pipelines().save(id)) {
					return r.error(BridgeError::Internal, "保存できませんでした: " + id + " (理由はログ)");
				}
				log("info", "inspector", tr("保存しました: {}", "Saved: {}", id));
				r.ok({ { "id", id } });
			});
		});
	}
} // namespace Studio
