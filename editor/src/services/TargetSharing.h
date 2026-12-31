#pragma once
// ============================================================
//  editor/src/services/TargetSharing.h
//
//  同じ相手 ($backbuffer / リソース) に書くパスどうしの重ね方 (2026-12-23)。
//    ・load: 2 番目以降に書くパスが clear / dontCare だと、前のパスの結果が (だれも読まないまま) 消える。
//      間に読むパスがなければ auto にして残す。最初に書くパスの load も auto にする (前の中身はないので消す)
//    ・深度: 色をつないだ描画ノード (drawList) に、同じ色に描くほかの描画ノードと共通の深度をつなぐ。
//      なければ、大きさの同じ "depth" か、新しく作った深度を使う
//      深度の線を手で切ったもの (未接続の〇がある) は、色をつなぎ直すまでそのままにする
//  GPU にもファイルにも触らない (パイプラインの深度を有効にするのは呼び出し側)。
// ============================================================
#include "gfx/rendergraph/GraphDesc.h"

#include <string>
#include <vector>

namespace Studio
{
	struct TargetSharing
	{
		bool                     changed = false;
		std::vector<std::string> enableDepth;   // 深度の〇を足したパス (パイプラインの深度テストを有効にする)
	};

	// before: 編集の前のグラフ (つなぎ直したかどうかを見る)
	TargetSharing shareTargets(const Gfx::Rg::GraphDesc& before, Gfx::Rg::GraphDesc& graph);
} // namespace Studio
