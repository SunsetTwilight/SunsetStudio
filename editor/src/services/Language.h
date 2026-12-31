#pragma once
// ============================================================
//  editor/src/services/Language.h
//
//  アプリの言語と、その保存。文のテーブルは services/Messages.def、文の型は services/Text.h。
//  言語はアプリに 1 つ。どのスレッドから呼んでもよい。
//  GPU も webview も使わないので単体テストできる。
// ============================================================
#include <array>
#include <filesystem>
#include <optional>
#include <string>

namespace Studio
{
	class Text;

	enum class Language { Japanese, English };

	struct LanguageInfo
	{
		const char* code;   // 設定と UI での書き方
		const char* name;   // 選ぶ欄に出す、その言語での名前
	};
	inline constexpr std::array<LanguageInfo, 2> k_Languages { { { "ja", "日本語" }, { "en", "English" } } };   // Language の順

	void     setCurrentLanguage(Language language);
	Language currentLanguage();

	const char*             languageCode(Language language);
	std::optional<Language> languageFromCode(const std::string& code);   // 知らない文字列は nullopt

	// アプリの設定 (settings.json) の language。ファイルがない、壊れているときは日本語
	std::filesystem::path settingsFile();   // %LOCALAPPDATA%/SunsetStudio/settings.json
	Language loadLanguage(const std::filesystem::path& file);
	bool     saveLanguage(const std::filesystem::path& file, Language language, Text& error);   // ほかの項目は残す
} // namespace Studio
