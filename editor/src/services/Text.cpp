#include "Text.h"

#include <nlohmann/json.hpp>

namespace Studio
{
	namespace
	{
		struct Row
		{
			const char* id;
			const char* text[k_Languages.size()];   // k_Languages の順
		};

		constexpr Row k_Rows[] = {
#define STUDIO_MESSAGE(id, ja, en) { #id, { ja, en } },
#include "Messages.def"
#undef STUDIO_MESSAGE
		};
	} // namespace

	std::string formatMessage(std::string_view text, const std::vector<std::string>& args)
	{
		std::string out;
		size_t      next = 0;
		for (size_t i = 0; i < text.size(); ++i) {
			const char c = text[i];
			if (c != '{' && c != '}') {
				out += c;
				continue;
			}
			if (i + 1 < text.size() && text[i + 1] == c) {   // {{ と }}
				out += c;
				++i;
				continue;
			}
			size_t index = 0, digits = 0;
			for (++i; i < text.size() && text[i] != '}'; ++i, ++digits) {
				index = index * 10 + static_cast<size_t>(text[i] - '0');
			}
			if (digits == 0) { index = next++; }
			if (index < args.size()) { out += args[index]; }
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
			for (size_t i = 0; i < std::size(k_Rows); ++i) {
				if (j["id"] != k_Rows[i].id) {
					continue;
				}
				std::vector<Text> args;
				for (const auto& a : j["args"]) { args.push_back(fromJson(a)); }
				return Text(static_cast<int>(i), std::move(args));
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
