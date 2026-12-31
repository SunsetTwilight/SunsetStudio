#include "Text.h"

#include <nlohmann/json.hpp>

#include <iterator>

namespace Studio
{
	namespace
	{
		struct Row
		{
			const char* id;
			const char* text[k_Languages.size()];   // k_Languages の順
		};

		// Studio の文 (Msg の番号と同じ並び) のあとに、エンジンと SunsetAsset の文を続ける
		constexpr Row k_Rows[] = {
#define STUDIO_MESSAGE(id, ja, en) { #id, { ja, en } },
#include "Messages.def"
#undef STUDIO_MESSAGE
#define GFX_MESSAGE(id, ja, en) { "gfx." #id, { ja, en } },
#include "gfx/schema/GfxMessages.def"
#undef GFX_MESSAGE
#define SASSET_MESSAGE(id, ja, en) { "asset." #id, { ja, en } },
#include "sunset/asset/Messages.def"
#undef SASSET_MESSAGE
		};

		// 見つからなければ -1
		int rowIndex(std::string_view id)
		{
			for (size_t i = 0; i < std::size(k_Rows); ++i) {
				if (id == k_Rows[i].id) {
					return static_cast<int>(i);
				}
			}
			return -1;
		}
	} // namespace

	std::string formatMessage(std::string_view text, const std::vector<std::string>& args)
	{
		return gfxTextFormat(text, args);
	}

	Text::Text(std::string raw)
	{
		if (raw.find(GfxTextDetail::k_Begin) == std::string::npos) {
			m_raw = std::move(raw);
		} else {
			*this = fromEngine(gfxTextParse(raw));
		}
	}

	Text Text::fromEngine(const std::vector<GfxTextPart>& parts)
	{
		Text out;
		for (const GfxTextPart& p : parts) {
			Text piece;
			// SunsetAsset の ID には、初めから "asset." が付いている
			const std::string id = p.id.starts_with("asset.") ? p.id : "gfx." + p.id;
			piece.m_index = p.id.empty() ? -1 : rowIndex(id);
			piece.m_raw   = piece.m_index < 0 ? p.id + p.raw : std::string();
			for (const auto& a : p.args) { piece.m_args.push_back(fromEngine(a)); }
			out = out.empty() ? std::move(piece) : tr(Msg::Joined, std::move(out), std::move(piece));
		}
		return out;
	}

	std::string Text::str(Language language) const
	{
		if (m_index < 0) {
			return m_raw;
		}
		std::vector<std::string> args;
		args.reserve(m_args.size());
		for (const Text& a : m_args) { args.push_back(a.str(language)); }
		return formatMessage(k_Rows[m_index].text[static_cast<size_t>(language)], args);
	}

	nlohmann::json Text::json() const
	{
		if (m_index < 0) {
			return m_raw;
		}
		nlohmann::json args = nlohmann::json::array();
		for (const Text& a : m_args) { args.push_back(a.json()); }
		return { { "id", k_Rows[m_index].id }, { "args", std::move(args) } };
	}

	Text Text::fromJson(const nlohmann::json& j)
	{
		if (j.is_string()) {
			return j.get<std::string>();
		}
		if (j.is_object() && j.contains("id") && j.contains("args") && j["args"].is_array()) {
			const int index = j["id"].is_string() ? rowIndex(j["id"].get<std::string>()) : -1;
			if (index >= 0) {
				std::vector<Text> args;
				for (const auto& a : j["args"]) { args.push_back(fromJson(a)); }
				return Text(index, std::move(args));
			}
		}
		return j.dump();
	}

	Text withReason(Text message, Text reason)
	{
		return reason.empty() ? message : tr(Msg::WithReason, std::move(message), std::move(reason));
	}

	void addLine(Text& text, Text line)
	{
		text = text.empty() ? std::move(line) : tr(Msg::TwoLines, std::move(text), std::move(line));
	}

	void to_json(nlohmann::json& j, const Text& text)
	{
		j = text.json();
	}

	nlohmann::json messageTableJson()
	{
		nlohmann::json out = nlohmann::json::object();
		for (size_t i = 0; i < k_Languages.size(); ++i) {
			nlohmann::json& table = out[k_Languages[i].code] = nlohmann::json::object();
			for (const Row& r : k_Rows) { table[r.id] = r.text[i]; }
		}
		return out;
	}
} // namespace Studio
