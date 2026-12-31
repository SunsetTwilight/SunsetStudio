// ============================================================
//  言語 (文のテーブル、切り替え、設定の保存) の単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/Text.h"

#include "sunset/asset/Text.h"

#include <nlohmann/json.hpp>

#include <filesystem>
#include <fstream>
#include <iterator>

using namespace Studio;
namespace fs = std::filesystem;

// 値の数は、コンパイル時に数える
static_assert(gfxTextArgCount("なし") == 0);
static_assert(gfxTextArgCount("{} と {}") == 2);
static_assert(gfxTextArgCount("line {1} of {0}") == 2);
static_assert(gfxTextArgCount("{{}}") == 0);

TEST_CASE("文: ID と値で持ち、読むときの言語の文になる")
{
	const Text saved = tr(Msg::Saved, "a.json");
	CHECK(saved.str(Language::Japanese) == "保存しました: a.json");
	CHECK(saved.str(Language::English) == "Saved: a.json");
	setCurrentLanguage(Language::English);
	CHECK(saved.str() == "Saved: a.json");   // 作ったあとに言語を変えても変わる
	setCurrentLanguage(Language::Japanese);
	CHECK(saved.str() == "保存しました: a.json");

	const Text nested = tr(Msg::TextureProblem, std::string("id1"), tr(Msg::AssetNotFound));
	CHECK(nested.str(Language::English) == "Texture id1: the asset does not exist");
	CHECK(nested.json() == nlohmann::json::parse(R"({ "id": "TextureProblem", "args": ["id1", { "id": "AssetNotFound", "args": [] }] })"));
	CHECK(tr(Msg::ModelLoaded, "m", size_t { 12 }, 3).str(Language::English) == "Model loaded: m (12 triangles, 3 ms)");

	CHECK(Text("そのまま {}").str(Language::English) == "そのまま {}");   // テーブルにない文
	CHECK(Text("raw").json() == "raw");
}

TEST_CASE("エラーの文: 行、理由、JSON との行き来")
{
	setCurrentLanguage(Language::English);
	Text e;
	CHECK(e.empty());
	addLine(e, tr(Msg::GraphSaveFailed, "a"));
	addLine(e, tr(Msg::NeedString, "objects[0].id"));
	CHECK(e.str() == "Could not save the graph: a\nobjects[0].id: a string is required");
	CHECK(withReason(tr(Msg::WriteFailed, "a"), "denied").str() == "Could not write: a (denied)");
	CHECK(withReason(tr(Msg::WriteFailed, "a"), {}) == tr(Msg::WriteFailed, "a"));

	CHECK(Text::fromJson(e.json()) == e);
	CHECK(Text::fromJson("そのまま") == Text("そのまま"));
	const nlohmann::json j = { { "errors", std::vector<Text>{ e, "x" } } };
	CHECK(j["errors"][0]["id"] == "TwoLines");
	CHECK(j["errors"][1] == "x");

	// 文字列でエラーを返す関数: 文字列が入ったときだけ書き換える
	auto fail = [](const char* text, std::string* error) { *error = text; };
	fail("", RawError(e));
	CHECK(e.str().find("graph") != std::string::npos);
	fail("disk full", RawError(e));
	CHECK(e == Text("disk full"));
	setCurrentLanguage(Language::Japanese);
}

TEST_CASE("文: 値の入れ方")
{
	CHECK(formatMessage("line {1} of {0}", { "a", "3" }) == "line 3 of a");
	CHECK(formatMessage("{{{}}}", { "x" }) == "{x}");
	CHECK(formatMessage("{}", { "{0} {" }) == "{0} {");   // 値の中の {} は、そのまま出る
}

TEST_CASE("文: UI に送るテーブルは、どの言語にも同じ ID がある")
{
	const nlohmann::json table = messageTableJson();
	REQUIRE(table.size() == k_Languages.size());
	CHECK(table["en"]["Saved"] == "Saved: {}");
	CHECK(table["ja"].size() == table["en"].size());
	for (const auto& [id, text] : table["ja"].items()) {
		CHECK(table["en"].contains(id));
	}
}

TEST_CASE("言語: 設定に保存し、ほかの項目は残す")
{
	const fs::path dir  = fs::temp_directory_path() / "sunset_test_language";
	const fs::path file = dir / "settings.json";
	std::error_code ec;
	fs::remove_all(dir, ec);

	CHECK(loadLanguage(file) == Language::Japanese);   // ファイルがない
	Text error;
	CHECK(saveLanguage(file, Language::English, error));
	CHECK(loadLanguage(file) == Language::English);

	std::ofstream(file) << R"({ "other": 3, "language": "fr" })";
	CHECK(loadLanguage(file) == Language::Japanese);   // 知らない言語
	CHECK(saveLanguage(file, Language::English, error));
	std::ifstream in(file);
	const std::string text((std::istreambuf_iterator<char>(in)), {});
	in.close();
	CHECK(text.find("\"other\": 3") != std::string::npos);

	std::ofstream(file) << "{ broken";
	CHECK(loadLanguage(file) == Language::Japanese);
	fs::remove_all(dir, ec);
}

TEST_CASE("エンジンの文: ID と値の文字列を Text に戻す")
{
	gfxSetTextMode(GfxTextMode::Encoded);
	const std::string raw = "error: passes[Draw]: " + gfxText(GfxMsg::ParameterMissing, "a");
	gfxSetTextMode(GfxTextMode::Japanese);

	const Text t = tr(Msg::GraphMessage, raw);
	CHECK(t.str(Language::Japanese).find("error: passes[Draw]: パラメーター 'a' はありません") != std::string::npos);
	CHECK(t.str(Language::English).find("error: passes[Draw]: There is no parameter 'a'") != std::string::npos);
	CHECK(Text::fromJson(t.json()) == t);

	const Text broken = std::string("\x02" "abc");   // 形が崩れていれば、そのままの文字列
	CHECK(broken.str() == "\x02" "abc");
	CHECK(messageTableJson()["en"].contains("gfx.ParameterMissing"));
}

TEST_CASE("SunsetAsset の文: 値の中の文も Text に戻す")
{
	namespace sa = Sunset::Asset;
	sa::setTextMode(sa::TextMode::Encoded);
	const std::string raw = "a.glb: " + sa::assetText(sa::Msg::GltfBuffer, sa::assetText(sa::Msg::GltfOutOfMemory));
	sa::setTextMode(sa::TextMode::Japanese);

	const Text t = raw;
	CHECK(t.str(Language::Japanese) == "a.glb: glTF のバッファ: メモリが足りません");
	CHECK(t.str(Language::English) == "a.glb: glTF buffer: Out of memory");
	CHECK(Text::fromJson(t.json()) == t);
}
