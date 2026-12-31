// ============================================================
//  途中の時点の結果 (写しを取るパス) の単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/ResultPoints.h"

#include "gfx/rendergraph/Compiler.h"
#include "gfx/rendergraph/GraphJson.h"

using namespace Studio;
using namespace Gfx::Rg;

namespace
{
	const char* k_Graph = R"({
  "resources": { "color": { "format": "R16G16B16A16_Float", "size": { "relative": 1 } }, "depth": { "format": "D32_Float", "size": { "relative": 1 } } },
  "passes": [
    { "name": "A", "type": "Raster", "pipeline": "p.json", "outputs": [ { "res": "color", "as": "RTV0", "load": "clear" }, { "res": "depth", "as": "DSV", "load": "clear" } ], "content": { "drawList": { "layer": "A" } } },
    { "name": "B", "type": "Raster", "pipeline": "p.json", "outputs": [ { "res": "color", "as": "RTV0", "load": "load" }, { "res": "depth", "as": "DSV", "load": "load" } ], "content": { "drawList": { "layer": "B" } } },
    { "name": "Out", "type": "Raster", "pipeline": "p.json", "inputs": [ { "res": "color", "as": "SRV", "bind": { "param": 0, "offset": 0 } } ], "outputs": [ { "res": "$backbuffer", "as": "RTV0", "load": "clear" } ], "content": { "fullscreen": true } },
    { "name": "Ui", "type": "Raster", "pipeline": "p.json", "outputs": [ { "res": "$backbuffer", "as": "RTV0", "load": "load" } ], "content": { "drawList": { "layer": "Ui" } } }
  ] })";
	std::vector<std::string> order(const GraphDesc& g)
	{
		const CompiledGraph c = compile(g);
		for (const auto& d : c.errors()) { MESSAGE(d.text()); }
		REQUIRE(c.ok);
		std::vector<std::string> out;
		for (const auto& p : c.passes) { out.push_back(p.name); }
		return out;
	}
} // namespace

TEST_CASE("途中の結果: 見たいパスの直後に写しを取り、最後まで描く")
{
	GraphDesc g;
	REQUIRE(graphFromString(k_Graph, g));
	const ResultPoint color{ "color", "A" }, depth{ "depth", "A" }, screen{ "$backbuffer", "Out" };
	REQUIRE(addResultPoints(g, { color, depth, screen }, GfxFormat::B8G8R8A8_Unorm));
	const auto o  = order(g);
	auto       at = [&](const std::string& n) { return std::find(o.begin(), o.end(), n) - o.begin(); };
	CHECK(o.size() == 7);
	for (const ResultPoint& p : { color, depth }) {
		CHECK(at("A") < at(resultPointName(p)));
		CHECK(at(resultPointName(p)) < at("B"));
	}
	CHECK(at("Out") < at(resultPointName(screen)));
	CHECK(at(resultPointName(screen)) < at("Ui"));
	CHECK(g.findResource(resultPointName(depth))->format == GfxFormat::D32_Float);
	CHECK(g.findResource(resultPointName(screen))->format == GfxFormat::B8G8R8A8_Unorm);
	CHECK(isResultPointName(resultPointName(color)));
	CHECK_FALSE(isResultPointName("color"));
}

TEST_CASE("途中の結果: ないパス、ないリソース、無効のパスは飛ばす。同じものは 1 回だけ")
{
	GraphDesc g;
	REQUIRE(graphFromString(k_Graph, g));
	const GraphDesc before = g;
	CHECK_FALSE(addResultPoints(g, { { "color", "None" }, { "none", "A" }, { "$other", "A" } }, GfxFormat::B8G8R8A8_Unorm));
	CHECK(g == before);
	CHECK(addResultPoints(g, { { "color", "A" }, { "color", "A" } }, GfxFormat::B8G8R8A8_Unorm));
	CHECK(g.passes.size() == before.passes.size() + 1);
	g = before;
	g.passes[0].enabled = false;
	CHECK_FALSE(addResultPoints(g, { { "color", "A" } }, GfxFormat::B8G8R8A8_Unorm));
}
