#pragma once
// ============================================================
//  editor/src/services/Language.h
//
//  ログの言語 (日本語 / 英語)。ログの文は両方をその場に書く:
//    tr("保存しました: {}", "Saved: {}", path)
//  {} は std::format の書き方 (語順が違えば {1} {0} のように番号で書ける)。書き方や数の間違いはコンパイルエラーになる。
//
//  言語はアプリに 1 つ。どのスレッドから呼んでもよい (UI スレッドで変え、描画スレッドも読む)。
//  出したあとの文は変わらないので、切り替えは次に作る文から効く。
//  GPU も webview も使わないので単体テストできる。
// ============================================================
#include <filesystem>
#include <format>
#include <optional>
#include <string>

namespace Studio
{
	enum class Language { Japanese, English };

	void     setLogLanguage(Language language);
	Language logLanguage();

	// 設定と UI での書き方 ("ja" / "en")。知らない文字列は nullopt
	const char*             languageCode(Language language);
	std::optional<Language> languageFromCode(const std::string& code);

	template<class... Args>
	std::string tr(std::format_string<const Args&...> japanese, std::format_string<const Args&...> english, const Args&... args)
	{
		return std::vformat((logLanguage() == Language::English ? english : japanese).get(), std::make_format_args(args...));
	}

	// アプリの設定 (settings.json) の logLanguage。ファイルがない、壊れているときは日本語
	std::filesystem::path settingsFile();   // %LOCALAPPDATA%/SunsetStudio/settings.json
	Language loadLogLanguage(const std::filesystem::path& file);
	bool     saveLogLanguage(const std::filesystem::path& file, Language language, std::string& error);   // ほかの項目は残す
} // namespace Studio
