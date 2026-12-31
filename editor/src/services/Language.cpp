#include "Language.h"

#include "Project.h"

#include "gfx/rendergraph/GraphAsset.h"

#include <nlohmann/json.hpp>

#include <atomic>

namespace Studio
{
	namespace
	{
		using Json = nlohmann::json;

		constexpr const char* k_LogLanguageKey = "logLanguage";

		std::atomic<Language> g_logLanguage { Language::Japanese };

		// 設定のファイル。ない、壊れている、オブジェクトでないときは空のオブジェクト
		Json readSettings(const std::filesystem::path& file)
		{
			std::string text;
			if (!Gfx::Rg::readTextFile(file, text)) {
				return Json::object();
			}
			Json j = Json::parse(text, nullptr, false);
			return j.is_object() ? j : Json::object();
		}
	} // namespace

	void setLogLanguage(Language language) { g_logLanguage = language; }
	Language logLanguage() { return g_logLanguage; }

	const char* languageCode(Language language) { return language == Language::English ? "en" : "ja"; }

	std::optional<Language> languageFromCode(const std::string& code)
	{
		if (code == "ja") { return Language::Japanese; }
		if (code == "en") { return Language::English; }
		return std::nullopt;
	}

	std::filesystem::path settingsFile()
	{
		return RecentProjects::defaultFile().parent_path() / "settings.json";
	}

	Language loadLogLanguage(const std::filesystem::path& file)
	{
		const Json j  = readSettings(file);
		const auto it = j.find(k_LogLanguageKey);
		if (it == j.end() || !it->is_string()) {
			return Language::Japanese;
		}
		return languageFromCode(it->get<std::string>()).value_or(Language::Japanese);
	}

	bool saveLogLanguage(const std::filesystem::path& file, Language language, std::string& error)
	{
		Json j = readSettings(file);
		j[k_LogLanguageKey] = languageCode(language);
		return writeTextAtomic(file, j.dump(2) + "\n", error);
	}
} // namespace Studio
