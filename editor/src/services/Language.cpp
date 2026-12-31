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

		constexpr const char* k_LanguageKey = "language";

		std::atomic<Language> g_language { Language::Japanese };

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

	void setCurrentLanguage(Language language) { g_language = language; }
	Language currentLanguage() { return g_language; }

	const char* languageCode(Language language) { return k_Languages[static_cast<size_t>(language)].code; }

	std::optional<Language> languageFromCode(const std::string& code)
	{
		for (size_t i = 0; i < k_Languages.size(); ++i) {
			if (code == k_Languages[i].code) { return static_cast<Language>(i); }
		}
		return std::nullopt;
	}

	std::filesystem::path settingsFile()
	{
		return RecentProjects::defaultFile().parent_path() / "settings.json";
	}

	Language loadLanguage(const std::filesystem::path& file)
	{
		const Json j  = readSettings(file);
		const auto it = j.find(k_LanguageKey);
		if (it == j.end() || !it->is_string()) {
			return Language::Japanese;
		}
		return languageFromCode(it->get<std::string>()).value_or(Language::Japanese);
	}

	bool saveLanguage(const std::filesystem::path& file, Language language, std::string& error)
	{
		Json j = readSettings(file);
		j[k_LanguageKey] = languageCode(language);
		return writeTextAtomic(file, j.dump(2) + "\n", error);
	}
} // namespace Studio
