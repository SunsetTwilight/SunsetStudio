#pragma once
// ============================================================
//  editor/src/app/LinkageJson.h
//
//  パスの入力 / 出力とシェーダーの宣言のつながりを、UI に送る JSON にする。どの関数も描画スレッドで呼ぶ。
//  
//    status: "ok" / "noDecl" (届く先の宣言がない) / "unused" (宣言しているがシェーダーが使っていない) /
//            "noSlot" (bind がテーブルの外) / "none" (シェーダーの変数を使わない使い方)
// ============================================================
#include "render/ViewportRenderer.h"

#include <nlohmann/json.hpp>

namespace Studio
{
	// 1 つのパスのつながり (pass.linkage)
	//  { pipeline, stages: [{ stage, file }], inputs: [{ index, slot?, var?, status }],
	//    outputs: [{ index, target? / slot?, var?, status }], unconnected: [{ name, type, cls, reg, space, used, file, line }],
	//    targets: [{ index, name, line, connected }] }。入力 / 出力には type (シェーダーの型)、format、mismatch (型のずれ) も入る
	Json linkageJson(ViewportRenderer& scene, const std::string& passName);

	// すべてのパスの入力 / 出力の型とフォーマット (graph.portTypes)
	//  { revision, passes: { <パス>: { inputs: [{ index, type?, format?, mismatch? }], outputs: [...] } }, constants }
	Json portTypesJson(ViewportRenderer& scene);
} // namespace Studio
