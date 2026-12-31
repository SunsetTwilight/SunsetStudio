#pragma once
// ============================================================
//  editor/src/services/StateNodes.h
//
//  深度の設定と重ね方 (ブレンド) のノードを、パイプラインのステートに反映する (2026-12-27)。
//    editor.depths.<名前>     { depthFunc, depthWriteMask }
//    editor.blends.<名前>     { blendEnable, srcBlend, destBlend, blendOp, srcBlendAlpha, destBlendAlpha, blendOpAlpha }
//    editor.stateLinks.<パス> { "depth": 名前, "blend": 名前, "blend<n>": 名前 (SV_Target<n> だけ) }
//  決まり
//    ・つないだことのない〇は、パイプラインに書いてあるまま。線を切ったら既定 (Less で書く / 上書き) に戻す
//    ・深度を比べるだけのパス (DSVRead) では、ノードの設定によらず書かない
//    ・深度のノードをつないでいない描画ノードは、重ね方を変えたら深度の書き込みも合わせる (上書き以外は書かない)
//    ・整数のフォーマットの出力はブレンドできないので、上書きのままにする
//  GPU にもファイルにも触らない。
// ============================================================
#include "gfx/rendergraph/GraphDesc.h"
#include "gfx/schema/GfxJson.h"

#include <nlohmann/json.hpp>

namespace Studio
{
	// now / before: 編集のあとと前の、グラフの editor。変えたら true
	bool applyStateNodes(const Gfx::Rg::GraphDesc& graph, const Gfx::Rg::PassDesc& pass, const nlohmann::json& now, const nlohmann::json& before,
	                     GfxBlendDesc& blend, GfxDepthStencilStateDesc& depth);
} // namespace Studio
