// ============================================================
//  同じ相手に書くパスの重ね方 (load と深度の共有) の単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/TargetSharing.h"

#include "gfx/rendergraph/GraphJson.h"

#include <filesystem>
#include <fstream>
#include <sstream>

using namespace Studio;
using namespace Gfx::Rg;

namespace
{
	GraphDesc load(const std::string& text)
	{
		GraphDesc g;
		REQUIRE(graphFromString(text, g));
		return g;
	}
	std::string draw(const std::string& name, const std::string& outputs)
	{
		return R"({ "name": ")" + name + R"(", "type": "Raster", "pipeline": "p.json", "outputs": [ )" + outputs + R"( ], "content": { "drawList": { "layer": ")" + name + R"(" } } })";
	}
	std::string graph(const std::string& resources, const std::string& passes) { return R"({ "resources": { )" + resources + R"( }, "passes": [ )" + passes + " ] }"; }
	const std::string k_Background =
	    R"({ "name": "Background", "type": "Raster", "pipeline": "b.json", "outputs": [ { "res": "$backbuffer", "as": "RTV0", "load": "dontCare" } ], "content": { "fullscreen": true } })";
} // namespace

TEST_CASE("重ね方: $backbuffer に描く 2 つの描画ノードは、深度を共有して前の結果を残す")
{
	const std::string color = R"({ "res": "$backbuffer", "as": "RTV0", "load": "clear" })";
	const GraphDesc   before = load(graph("", k_Background + "," + draw("A", color) + "," + draw("B", color)));
	GraphDesc         g      = before;   // 開いただけでも直る (深度の〇がまだない)
	const TargetSharing s = shareTargets(before, g);
	CHECK(s.changed);
	CHECK(s.enableDepth == std::vector<std::string>{ "A", "B" });
	CHECK(g.passes[0].outputs[0].load == LoadOp::DontCare);   // 最初に書くパスはそのまま
	REQUIRE(g.resources.size() == 1);
	CHECK(g.resources[0].name == "depth");
	for (int i : { 1, 2 }) {
		REQUIRE(g.passes[i].outputs.size() == 2);
		CHECK(g.passes[i].outputs[0].load == LoadOp::Auto);
		CHECK(g.passes[i].outputs[1].as == Access::DSV);
		CHECK(g.passes[i].outputs[1].res == "depth");
		CHECK(g.passes[i].outputs[1].load == LoadOp::Auto);
	}
	// もう一度通しても変わらない
	GraphDesc again = g;
	CHECK_FALSE(shareTargets(g, again).changed);
	CHECK(again == g);

	// 深度の線を切ったら、そのままにする。色をつなぎ直したら、また共有する
	GraphDesc cut = g;
	cut.passes[2].outputs[1].res.clear();
	const GraphDesc cutBefore = cut;
	shareTargets(g, cut);
	CHECK(cut.passes[2].outputs[1].res.empty());
	GraphDesc off = cut;
	off.passes[2].outputs[0].res.clear();
	GraphDesc re = cutBefore;
	CHECK(shareTargets(off, re).changed);
	CHECK(re.passes[2].outputs[1].res == "depth");
}

TEST_CASE("重ね方: 色と深度を一緒に切ったら、手前のパスに深度を付け直さない")
{
	const std::string res = R"("c": { "format": "R8G8B8A8_Unorm", "size": { "relative": 1 } }, "c2": { "format": "R8G8B8A8_Unorm", "size": { "relative": 1 } },
	  "depth": { "format": "D32_Float", "size": { "relative": 1 } })";
	auto outs = [](const std::string& color, const std::string& depth) {
		return R"({ "name": "color", "res": ")" + color + R"(", "as": "RTV0", "load": "auto" }, { "name": "depth", )" + depth + R"("as": "DSV", "load": "auto" })";
	};
	const std::string shared = R"("res": "depth", )";
	const GraphDesc   before = load(graph(res, draw("A", outs("c", shared)) + "," + draw("B", outs("c", shared))));
	GraphDesc         cut    = load(graph(res, draw("A", outs("c2", "")) + "," + draw("B", outs("c", shared))));
	shareTargets(before, cut);
	CHECK(cut.passes[0].outputs[1].res.empty());
	CHECK(cut.passes[1].outputs[1].res == "depth");
}

TEST_CASE("重ね方: 深度は、同じ色に描く相手のもの → 大きさの合う depth → 新しく作る、の順に選ぶ")
{
	const std::string res = R"("c": { "format": "R8G8B8A8_Unorm", "size": { "width": 64, "height": 64 } },
	  "depth": { "format": "D32_Float", "size": { "relative": 1 } }, "z": { "format": "D32_Float", "size": { "width": 64, "height": 64 } })";
	const std::string c = R"({ "res": "c", "as": "RTV0", "load": "clear" })";
	GraphDesc peer = load(graph(res, draw("A", c + R"(, { "res": "z", "as": "DSV", "load": "clear" })") + "," + draw("B", c)));
	shareTargets(GraphDesc{}, peer);
	CHECK(peer.passes[1].outputs[1].res == "z");
	CHECK(peer.passes[0].outputs[1].load == LoadOp::Clear);

	GraphDesc made = load(graph(res, draw("A", c)));   // depth は大きさが違う
	shareTargets(GraphDesc{}, made);
	CHECK(made.passes[0].outputs[1].res == "depth2");
	REQUIRE(made.resources.size() == 4);
	CHECK(made.resources.back().size.width == 64);

	GraphDesc back = load(graph(res, draw("A", R"({ "res": "$backbuffer", "as": "RTV0" })")));
	shareTargets(GraphDesc{}, back);
	CHECK(back.passes[0].outputs[1].res == "depth");
	CHECK(back.passes[0].outputs[0].load == LoadOp::Auto);   // 最初に書くのに load だった
}

TEST_CASE("重ね方: 間で読んでいる clear、無効なパス、深度のいらないパスは変えない")
{
	const std::string t = R"("t": { "format": "R8G8B8A8_Unorm", "size": { "relative": 1 } }, "u": { "format": "R8G8B8A8_Unorm", "size": { "relative": 1 } })";
	auto full = [](const std::string& name, const std::string& in, const std::string& out, const std::string& extra = "") {
		return R"({ "name": ")" + name + R"(", "type": "Raster", "pipeline": "p.json", )" + extra + R"("inputs": [ )" + in + R"( ], "outputs": [ { "res": ")" + out +
		       R"(", "as": "RTV0", "load": "clear" } ], "content": { "fullscreen": true } })";
	};
	const std::string readT = R"({ "res": "t", "as": "SRV", "bind": { "param": 0 } })";
	const GraphDesc   reuse = load(graph(t, full("A", "", "t") + "," + full("B", readT, "u") + "," + full("C", "", "t")));
	GraphDesc         g     = reuse;
	CHECK_FALSE(shareTargets(reuse, g).changed);

	const GraphDesc off = load(graph(t, full("A", "", "t", R"("enabled": false, )") + "," + full("C", "", "t")));
	g = off;
	CHECK_FALSE(shareTargets(off, g).changed);

	// 全画面のパスどうしは load だけ (深度は足さない)
	const GraphDesc two = load(graph(t, full("A", "", "t") + "," + full("C", "", "t")));
	g = two;
	CHECK(shareTargets(two, g).changed);
	CHECK(g.passes[1].outputs[0].load == LoadOp::Auto);
	CHECK(g.passes[1].outputs.size() == 1);
}

TEST_CASE("重ね方: テンプレートのグラフは、開いただけでは変わらない")
{
	int count = 0;
	for (const auto& e : std::filesystem::recursive_directory_iterator(STUDIO_TEMPLATE_SOURCE_DIR)) {
		if (e.path().parent_path().filename() != "graphs" || e.path().extension() != ".json") {
			continue;
		}
		std::ifstream     f(e.path(), std::ios::binary);
		std::stringstream ss;
		ss << f.rdbuf();
		const GraphDesc before = load(ss.str());
		GraphDesc       g      = before;
		CAPTURE(e.path().string());
		CHECK_FALSE(shareTargets(before, g).changed);
		++count;
	}
	CHECK(count >= 2);
}
