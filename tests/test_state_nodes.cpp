// ============================================================
//  深度の設定と重ね方のノードの単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/StateNodes.h"

#include "gfx/rendergraph/GraphJson.h"

using namespace Studio;
using namespace Gfx::Rg;
using Json = nlohmann::json;

namespace
{
	GraphDesc graph(const std::string& depth = R"("outputs": [ { "res": "a", "as": "RTV0" }, { "res": "n", "as": "RTV1" }, { "res": "m", "as": "RTV2" }, { "res": "d", "as": "DSV" } ])")
	{
		GraphDesc g;
		REQUIRE(graphFromString(R"({ "resources": { "a": { "format": "R8G8B8A8_Unorm" }, "n": { "format": "R16G16B16A16_Float" }, "m": { "format": "R8_Uint" }, "d": { "format": "D32_Float" } },
	  "passes": [ { "name": "Draw", "type": "Raster", "pipeline": "p.json", )" + depth + R"(, "content": { "drawList": { "layer": "Draw" } } } ] })", g));
		return g;
	}
	Json editor(const Json& links)
	{
		return { { "stateLinks", { { "Draw", links } } },
		         { "depths", { { "near", { { "depthFunc", "LessEqual" }, { "depthWriteMask", "All" } } } } },
		         { "blends", { { "alpha", { { "blendEnable", true }, { "srcBlend", "SrcAlpha" }, { "destBlend", "InvSrcAlpha" } } },
		                       { "add", { { "blendEnable", true }, { "srcBlend", "One" }, { "destBlend", "One" } } } } } };
	}
	struct State
	{
		GfxBlendDesc             blend;
		GfxDepthStencilStateDesc depth;
		bool apply(const GraphDesc& g, const Json& now, const Json& before = Json::object()) { return applyStateNodes(g, g.passes[0], now, before, blend, depth); }
	};
} // namespace

TEST_CASE("深度と重ね方: つないだことがなければ、パイプラインのまま")
{
	State s;
	s.depth.depthFunc = GfxCompareFunc::Greater;
	CHECK_FALSE(s.apply(graph(), Json::object()));
	CHECK_FALSE(s.apply(graph(), editor({ { "depth", "消したノード" } })));
	CHECK(s.depth.depthFunc == GfxCompareFunc::Greater);
}

TEST_CASE("深度と重ね方: 重ね方は全部の出力に効き、整数の出力は上書きのまま。深度の書き込みも合わせる")
{
	State s;
	const Json e = editor({ { "blend", "alpha" } });
	CHECK(s.apply(graph(), e));
	CHECK(s.blend.independentBlendEnable);   // 整数の出力だけ違う
	CHECK(s.blend.renderTarget[0].blendEnable);
	CHECK(s.blend.renderTarget[1].destBlend == GfxBlend::InvSrcAlpha);
	CHECK_FALSE(s.blend.renderTarget[2].blendEnable);
	CHECK(s.depth.depthWriteMask == GfxDepthWriteMask::Zero);
	CHECK_FALSE(s.apply(graph(), e, e));   // もう一度反映しても変わらない
	CHECK(s.apply(graph(), editor(Json::object()), e));   // 線を切ると上書きに戻る
	CHECK_FALSE(s.blend.renderTarget[0].blendEnable);
	CHECK(s.depth.depthWriteMask == GfxDepthWriteMask::All);
}

TEST_CASE("深度と重ね方: 出力ごとの重ね方が優先")
{
	State s;
	CHECK(s.apply(graph(), editor({ { "blend", "alpha" }, { "blend1", "add" } })));
	CHECK(s.blend.independentBlendEnable);
	CHECK(s.blend.renderTarget[0].destBlend == GfxBlend::InvSrcAlpha);
	CHECK(s.blend.renderTarget[1].destBlend == GfxBlend::One);
}

TEST_CASE("深度と重ね方: 深度のノードは比較と書き込みを決める。比べるだけのパスでは書かない")
{
	State s;
	const Json e = editor({ { "depth", "near" }, { "blend", "alpha" } });
	CHECK(s.apply(graph(), e));
	CHECK(s.depth.depthFunc == GfxCompareFunc::LessEqual);
	CHECK(s.depth.depthWriteMask == GfxDepthWriteMask::All);   // 重ね方より、深度のノードが優先
	const GraphDesc read = graph(R"("inputs": [ { "res": "d", "as": "DSVRead" } ], "outputs": [ { "res": "a", "as": "RTV0" } ])");
	CHECK(s.apply(read, e, e));
	CHECK(s.depth.depthWriteMask == GfxDepthWriteMask::Zero);
	CHECK(s.apply(read, editor({ { "blend", "alpha" } }), e));   // 深度の線を切ると Less
	CHECK(s.depth.depthFunc == GfxCompareFunc::Less);
	CHECK(s.depth.depthWriteMask == GfxDepthWriteMask::Zero);
}
