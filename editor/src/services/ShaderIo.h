#pragma once
// ============================================================
//  editor/src/services/ShaderIo.h
//
//  シェーダーの入出力の宣言ファイル (<名前>.io.hlsli、2026-12-23)。ノードの〇とパイプラインのテーブルの軸になる。
//    ・宣言 (Texture2D / RWTexture2D / cbuffer / SamplerState) と、PS の出力の構造体 (SV_Target) だけを書いた普通の HLSL。
//      本体 (<名前>.ps.hlsl) が #include する。手で書いても、ノードの「＋」が書き足してもよい (必要な行だけを足す)
//    ・`// [graph]` のあとはグラフの入出力 (ノードの〇)、`// [object]` のあとは物体ごとのリソース。
//      描画ノード (drawList) だけで使う区別で、書いていなければ今までどおり (グラフがつないでいなければ物体ごと)
//    ・splitShaderIo     本体から宣言を抜き出して .io.hlsli に移す (すでにあれば足す)
//    ・ensureLayout      宣言に合わせて、パイプラインのレイアウトに足りない場所 (テーブル / ルート CBV / 静的サンプラー) を足す
//  GPU も webview も使わない (tests/test_shader_io.cpp)。
// ============================================================

#include "services/PassLinkage.h"

#include <set>
#include <string>
#include <vector>

namespace Studio
{
	bool isIoFile(const std::string& path);
	// "shaders/lighting.ps.hlsl" → "shaders/lighting.io.hlsli"
	std::string ioPathFor(const std::string& shader);

	struct IoSplit
	{
		bool        ok = false;
		bool        changed = false;   // 移すものがあった
		std::string error;
		std::string shader;            // 本体の新しい中身
		std::string io;                // .io.hlsli の新しい中身
	};
	// text (本体) の宣言を io (今の .io.hlsli。なければ空) に移す。includeName は本体に書く #include の名前。
	// drawList のとき、graphRegs ("b0" / "t2" …) にあるものを [graph]、ほかを [object] に入れる (drawList でなければすべて [graph])
	IoSplit splitShaderIo(const std::string& text, const std::string& io, const std::string& includeName, const std::string& entry,
	                      bool pixel, bool drawList, const std::set<std::string>& graphRegs);

	// io に宣言 (何行でもよい) を足す。section の欄の最後の宣言の次、欄がなければ欄ごと作る
	std::string insertIoDecl(const std::string& io, const std::string& section, const std::string& decl, int* insertedLine = nullptr);

	// cls のレジスタで、宣言にもレイアウトにも使われていない最初の番号 (space0)
	uint32_t nextFreeRegister(const GfxBindingLayoutDesc& layout, const std::vector<ShaderDecl>& decls, char cls);

	// レジスタがレイアウトのどこかにある (テーブル、ルートのディスクリプタ / 定数、静的サンプラー)
	bool layoutHas(const GfxBindingLayoutDesc& layout, char cls, uint32_t reg, uint32_t space);
	// ルート CBV (かテーブルの CBV) の場所
	std::optional<TablePos> constantPos(const GfxBindingLayoutDesc& layout, uint32_t reg, uint32_t space);

	// 宣言 (本体と .io.hlsli のもの。ほかの #include は共通の宣言なので見ない) の場所を足す。変えたら true。足せなければ error
	bool ensureLayout(GfxBindingLayoutDesc& layout, const std::vector<ShaderDecl>& decls, bool drawList, const std::set<uint32_t>& graphBound,
	                  std::string* error = nullptr);

	// 未接続のサンプラー: Linear / Wrap (SamplerComparisonState なら比較、範囲の外は 1)
	GfxStaticSamplerDesc defaultSampler(const ShaderDecl& decl);
} // namespace Studio
