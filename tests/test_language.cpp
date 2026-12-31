// ============================================================
//  ログの言語 (切り替え、設定の保存) の単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/Language.h"

#include <filesystem>
#include <fstream>
#include <iterator>

using namespace Studio;
namespace fs = std::filesystem;

TEST_CASE("ログの言語: tr は今の言語の文を返す")
{
	setLogLanguage(Language::Japanese);
	CHECK(tr("保存しました: {}", "Saved: {}", std::string("a.json")) == "保存しました: a.json");
	setLogLanguage(Language::English);
	CHECK(tr("保存しました: {}", "Saved: {}", std::string("a.json")) == "Saved: a.json");
	CHECK(tr("{0} の {1} 行目", "line {1} of {0}", std::string("a.hlsl"), 12) == "line 12 of a.hlsl");
	CHECK(tr("値", "Value: {{}}") == "Value: {}");
	// 値の中の {} は、そのまま出る
	CHECK(tr("{}", "{}", std::string("{0} {")) == "{0} {");
	setLogLanguage(Language::Japanese);
}

TEST_CASE("ログの言語: 設定に保存し、ほかの項目は残す")
{
	const fs::path dir  = fs::temp_directory_path() / "sunset_test_language";
	const fs::path file = dir / "settings.json";
	std::error_code ec;
	fs::remove_all(dir, ec);

	CHECK(loadLogLanguage(file) == Language::Japanese);   // ファイルがない
	std::string error;
	CHECK(saveLogLanguage(file, Language::English, error));
	CHECK(loadLogLanguage(file) == Language::English);

	std::ofstream(file) << R"({ "other": 3, "logLanguage": "fr" })";
	CHECK(loadLogLanguage(file) == Language::Japanese);   // 知らない言語
	CHECK(saveLogLanguage(file, Language::English, error));
	std::ifstream in(file);
	const std::string text((std::istreambuf_iterator<char>(in)), {});
	in.close();
	CHECK(text.find("\"other\": 3") != std::string::npos);

	std::ofstream(file) << "{ broken";
	CHECK(loadLogLanguage(file) == Language::Japanese);
	fs::remove_all(dir, ec);
}
