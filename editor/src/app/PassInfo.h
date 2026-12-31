#pragma once
// ============================================================
//  editor/src/app/PassInfo.h
//
//  パスのシェーダーの宣言。ファイル (と 1 段の #include) の文字と、リフレクションの両方から集める
//  (services/PassLinkage.h)。どの関数も描画スレッドで呼ぶ。
// ============================================================
#include "render/ViewportRenderer.h"
#include "services/PassLinkage.h"
#include "services/Text.h"

#include <set>
#include <string>
#include <vector>

namespace Studio
{
	struct StageText
	{
		std::string stage;   // "vs" / "ps" / "cs"
		std::string file;    // アセットのパス
		std::string text;
	};

	// 1 つのパスと、そのパイプラインの宣言
	struct PassInfo
	{
		const Gfx::Rg::PassDesc*       pass  = nullptr;
		const Gfx::Rg::PipelineAsset*  asset = nullptr;
		std::vector<StageText>         stages;
		std::vector<ShaderDecl>        decls;     // ファイルとリフレクションをまとめたもの
		std::vector<TargetDecl>        targets;   // PS の SV_Target
		std::set<uint32_t>             graphBound;
		Text                    error;
		std::string                    io;         // 入出力の宣言ファイル (.io.hlsli)。なければ空
		std::string                    ioText;
		bool                           sun = false; // シェーダーがフレームの gLightDir を使っている
	};

	// パスと、そのパイプラインの宣言を集める。reflect = false ならファイルの文字だけ読む (シェーダーをコンパイルしない)
	PassInfo collectPassInfo(ViewportRenderer& scene, const Gfx::Rg::PassDesc& pass, bool reflect = true);
	PassInfo collectPassInfo(ViewportRenderer& scene, const std::string& passName);

	const ShaderDecl* findDecl(const PassInfo& info, char cls, uint32_t reg, uint32_t space);
	// 画面に出すレジスタの名前 ("t0" / "t0 (space1)")
	std::string regName(char cls, uint32_t reg, uint32_t space);
} // namespace Studio
