#pragma once
// ============================================================
//  editor/src/services/ResultPoints.h
//
//  グラフの途中の時点の結果 (2026-12-29)。
//  いくつものパスが同じテクスチャに重ねて描くので、フレームの終わりには途中の結果が残っていない。
//  見たいパスの直後にコピーのパスを挟み、写しをリソースビューアーで表示する。
//  描くときだけ使うグラフを作り、編集しているグラフ (ファイル) には入れない。GPU には触らない。
// ============================================================
#include "gfx/rendergraph/GraphDesc.h"

#include <string>
#include <vector>

namespace Studio
{
	struct ResultPoint
	{
		std::string resource;   // "$backbuffer" も使える
		std::string after;      // このパスのあとの内容
		bool operator==(const ResultPoint&) const = default;
	};

	// 写しのテクスチャの名前 (挟むパスも同じ名前)
	std::string resultPointName(const ResultPoint& p);
	bool        isResultPointName(const std::string& name);

	// graph に、写しを取るパスを足す。パスかリソースがないものは飛ばす。1 つでも足したら true
	bool addResultPoints(Gfx::Rg::GraphDesc& graph, const std::vector<ResultPoint>& points, GfxFormat backbuffer);
} // namespace Studio
