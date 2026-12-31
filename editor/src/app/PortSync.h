#pragma once
// ============================================================
//  editor/src/app/PortSync.h
//
//  ノードの入力 / 出力 (〇) をシェーダーに合わせる。どの関数も描画スレッドで呼ぶ。
//    ・入力: グラフのテーブルが指す t レジスタの宣言 → SRV。出力: u レジスタ → UAV、PS の SV_Target<n> → RTV<n>、深度を使うパイプライン → DSV
//    ・グラフのテーブル: 描画ノード (drawList) はグラフがつないでいるテーブルだけ (ほかは物体ごとのリソース)、ほかのパスはすべてのテーブル
//    ・Copy のパスは、コピー元 (CopySrc) と先 (CopyDst) を 1 つずつ
//    ・足すだけ。シェーダーから消えた宣言の入力 / 出力は残し、graph.portTypes の missing で ⚠ を出す
// ============================================================
#include "render/ViewportRenderer.h"

namespace Studio
{
	// 定義名のない入力 / 出力に既定の名前を入れる (シェーダーの変数名など)
	void fillPortNames(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph);
	// 〇を、シェーダーの宣言に合わせて足す。変えたら true
	bool syncPortsWithShaders(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph);
} // namespace Studio
