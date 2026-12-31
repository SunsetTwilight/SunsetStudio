// 入出力の宣言ファイル (.io.hlsli): 分割、書き足し、パイプラインの場所
#include <doctest/doctest.h>

#include "services/ShaderIo.h"

using namespace Studio;

namespace
{
	const char* k_Main = "// 本体\n#include \"common.hlsli\"\n\nTexture2D gA : register(t0);\ncbuffer Params : register(b2)   // 値\n{\n\tfloat4 tint;\n};\nSamplerState gS : register(s0);\n\n"
	                     "float4 main(float4 pos : SV_Position, float2 uv : TEXCOORD0) : SV_Target\n{\n\treturn gA.Sample(gS, uv) * tint;\n}\n";
}

TEST_CASE("ShaderIo: ファイルの名前")
{
	CHECK(ioPathFor("shaders/lighting.ps.hlsl") == "shaders/lighting.io.hlsli");
	CHECK(ioPathFor("a.hlsl") == "a.io.hlsli");
	CHECK(isIoFile("shaders/lighting.io.hlsli"));
	CHECK_FALSE(isIoFile("shaders/common.hlsli"));
}

TEST_CASE("ShaderIo: 本体から宣言を分ける")
{
	const IoSplit s = splitShaderIo(k_Main, "", "x.io.hlsli", "main", true, false, {});
	REQUIRE(s.ok);
	CHECK(parseShaderDecls(s.shader, "").empty());
	const auto d = parseShaderDecls(s.io, "x.io.hlsli");
	REQUIRE(d.size() == 3);
	CHECK(d[0].section == "graph");
	CHECK(s.io.find("float4 tint;") != std::string::npos);
	CHECK(s.shader.find("#include \"x.io.hlsli\"") != std::string::npos);
	// 戻り値の SV_Target は、構造体で返す main で包む
	REQUIRE(parseTargets(s.io).size() == 1);
	CHECK(parseTargets(s.shader).empty());
	CHECK(s.shader.find("o.color = shade(pos, uv);") != std::string::npos);
	// もう一度分けても変わらない
	const IoSplit again = splitShaderIo(s.shader, s.io, "x.io.hlsli", "main", true, false, {});
	REQUIRE(again.ok);
	CHECK_FALSE(again.changed);
	CHECK(again.shader == s.shader);
}

TEST_CASE("ShaderIo: 描画ノードはグラフと物体ごとを分ける。構造体の出力は 0 で始める")
{
	const std::string text = "cbuffer Frame : register(b1) { float4 a; };\nTexture2D map : register(t0);\nstruct MRT\n{\n\tfloat4 c : SV_Target0;\n};\nMRT main()\n{\n\tMRT o;\n\to.c = 0;\n\treturn o;\n}\n";
	const IoSplit s = splitShaderIo(text, "", "d.io.hlsli", "main", true, true, { "b1" });
	REQUIRE(s.ok);
	const auto d = parseShaderDecls(s.io, "");
	REQUIRE(d.size() == 2);
	for (const auto& x : d) { CHECK(x.section == (x.cls == 'b' ? "graph" : "object")); }
	CHECK(s.shader.find("MRT o = (MRT)0;") != std::string::npos);
	CHECK(parseTargets(s.io).size() == 1);
	CHECK_FALSE(splitShaderIo("#if A\nTexture2D t : register(t0);\n#endif\n", "", "a", "main", true, false, {}).ok);
}

TEST_CASE("ShaderIo: 書き足しても、手で書いた行は残る")
{
	const std::string io = "// [graph] g\n// メモ\nTexture2D a : register(t0);\n\n// [object]\nTexture2D b : register(t1);\n";
	int line = 0;
	const std::string r = insertIoDecl(io, "graph", "Texture2D c : register(t2);", &line);
	CHECK(line == 4);
	const auto d = parseShaderDecls(r, "");
	REQUIRE(d.size() == 3);
	CHECK(d[1].name == "c");
	CHECK(d[1].section == "graph");
	CHECK(r.find("// メモ") != std::string::npos);
	CHECK(parseShaderDecls(insertIoDecl("", "object", "Texture2D c : register(t2);"), "")[0].section == "object");
}

TEST_CASE("ShaderIo: パイプラインに場所を足す")
{
	GfxBindingLayoutDesc l;
	auto d = parseShaderDecls("Texture2D a : register(t0);\nTexture2D b : register(t1);\nRWTexture2D<float4> u : register(u0);\ncbuffer C : register(b3) { float x; };\n"
	                          "SamplerState s : register(s0);\nSamplerComparisonState c : register(s1);\n", "x.ps.hlsl");
	CHECK(nextFreeRegister(l, d, 't') == 2);
	REQUIRE(ensureLayout(l, d, false, {}));
	CHECK(l.numParameters == 3);   // SRV 2 つのテーブル、UAV のテーブル、CBV
	CHECK(l.numRanges == 2);
	CHECK(l.ranges[0].numDescriptors == 2);
	CHECK(l.numStaticSamplers == 2);
	CHECK(l.staticSamplers[1].filter == GfxFilter::ComparisonMinMagMipLinear);
	REQUIRE(constantPos(l, 3, 0));
	CHECK_FALSE(ensureLayout(l, d, false, {}));   // もう足りている
	d[0].shared = true;
	GfxBindingLayoutDesc none;
	CHECK_FALSE(ensureLayout(none, { d[0] }, false, {}));   // 共通の #include の宣言は足さない
	auto lights = parseShaderDecls("cbuffer Lights : register(b2) { uint4 n; };\n", "lights.hlsli");
	lights[0].shared = true;
	lights[0].reg    = 4;
	REQUIRE(ensureLayout(none, lights, true, {}));   // シーンのライトは、include したシェーダーのパイプラインに足す
	CHECK(constantPos(none, 4, 0));
}

TEST_CASE("ShaderIo: 描画ノードでは、グラフのものを物体ごとのテーブルに入れない")
{
	GfxBindingLayoutDesc l;
	auto d = parseShaderDecls("// [object]\nTexture2D a : register(t0);\n// [graph]\nTexture2D g : register(t1);\n", "x.io.hlsli");
	REQUIRE(ensureLayout(l, d, true, {}));
	CHECK(l.numParameters == 2);
	auto more = parseShaderDecls("// [graph]\nTexture2D h : register(t2);\n", "x.io.hlsli");
	REQUIRE(ensureLayout(l, more, true, { 1 }));   // グラフのテーブル (1) の続き
	CHECK(l.numParameters == 2);
	CHECK(l.ranges[1].numDescriptors == 2);
}
