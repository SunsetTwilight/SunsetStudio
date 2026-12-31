#pragma once
// ============================================================
//  editor/src/services/Text.h
//
//  言語で変わる文。文字列ではなく「テーブルの ID と値」で持ち、読むときに今の言語の文にする:
//    log("info", "asset", tr(Msg::Saved, path));
//  そのまま UI に送るので、出したあとの文も言語の切り替えで変わる。文は services/Messages.def に書く。
//
//  ・値には文字列、整数、ほかの Text を渡せる (エラーの理由などを入れ子にできる)
//  ・テーブルにない文 (エンジンや OS のメッセージ) は、文字列のまま Text にできる
//  GPU も webview も使わないので単体テストできる。
// ============================================================
#include "Language.h"

#include <nlohmann/json_fwd.hpp>

#include <concepts>
#include <string>
#include <string_view>
#include <vector>

namespace Studio
{
	// 文に入る値の数 (一番大きい番号 + 1)。書き方の間違いは throw で、コンパイル時ならエラーになる
	constexpr int messageArgCount(std::string_view text)
	{
		int count = 0, next = 0;
		for (size_t i = 0; i < text.size(); ++i) {
			if (text[i] != '{' && text[i] != '}') {
				continue;
			}
			if (i + 1 < text.size() && text[i + 1] == text[i]) {   // {{ と }}
				++i;
				continue;
			}
			if (text[i] == '}') { throw "対になる { がない"; }
			int index = 0, digits = 0;
			for (++i; i < text.size() && text[i] >= '0' && text[i] <= '9'; ++i, ++digits) {
				index = index * 10 + (text[i] - '0');
			}
			if (i >= text.size() || text[i] != '}') { throw "{} の中は番号だけ"; }
			if (digits == 0) { index = next++; }
			count = index + 1 > count ? index + 1 : count;
		}
		return count;
	}

	template<int ArgCount>
	struct MessageKey
	{
		int index;   // テーブルの何行目か
	};

	namespace Detail
	{
		enum class MessageIndex
		{
#define STUDIO_MESSAGE(id, ja, en) id,
#include "Messages.def"
#undef STUDIO_MESSAGE
			Count
		};
	} // namespace Detail

	namespace Msg
	{
#define STUDIO_MESSAGE(id, ja, en)                                                                 \
	static_assert(messageArgCount(ja) == messageArgCount(en), #id ": 値の数が言語どうしで違います"); \
	inline constexpr MessageKey<messageArgCount(ja)> id { static_cast<int>(Detail::MessageIndex::id) };
#include "Messages.def"
#undef STUDIO_MESSAGE
	} // namespace Msg

	class Text
	{
	public:
		Text() = default;
		Text(std::string raw) : m_raw(std::move(raw)) {}
		Text(const char* raw) : m_raw(raw) {}
		template<std::integral T>
		Text(T value) : m_raw(std::to_string(value)) {}
		Text(int index, std::vector<Text> args) : m_index(index), m_args(std::move(args)) {}

		std::string    str(Language language) const;
		std::string    str() const { return str(currentLanguage()); }
		nlohmann::json json() const;   // 文字列、または { "id": "Saved", "args": [ … ] }
		static Text    fromJson(const nlohmann::json& j);   // json() の逆。知らない形は JSON のまま文にする
		bool           empty() const { return m_index < 0 && m_raw.empty(); }
		void           clear() { *this = {}; }
		bool           operator==(const Text&) const = default;

	private:
		int               m_index = -1;   // テーブルの行。-1 = テーブルにない文 (m_raw)
		std::string       m_raw;
		std::vector<Text> m_args;
	};

	template<int ArgCount, class... Args>
	Text tr(MessageKey<ArgCount> key, Args&&... args)
	{
		static_assert(sizeof...(Args) == ArgCount, "文の {} の数と、渡した値の数が違います");
		return Text(key.index, std::vector<Text>{ Text(std::forward<Args>(args))... });
	}

	// エラーを文字列で返す関数 (エンジンや SunsetAsset) に渡す受け皿。呼び出しが終わったとき、文字列があれば to に入れる:
	//   writeTextFileAtomic(file, text, RawError(error))
	class RawError
	{
	public:
		explicit RawError(Text& to) : m_to(to) {}
		~RawError() { if (!m_raw.empty()) { m_to = std::move(m_raw); } }
		RawError(const RawError&) = delete;
		RawError& operator=(const RawError&) = delete;
		operator std::string*() { return &m_raw; }
		operator std::string&() { return m_raw; }

	private:
		Text&       m_to;
		std::string m_raw;
	};

	// 「文 (理由)」。理由がなければ文だけ
	Text withReason(Text message, Text reason);
	// 次の行に足す
	void addLine(Text& text, Text line);
	// JSON の中に、そのまま値として書けるようにする (nlohmann::json が呼ぶ)
	void to_json(nlohmann::json& j, const Text& text);

	// {} に値を入れる
	std::string formatMessage(std::string_view text, const std::vector<std::string>& args);

	// UI に送るテーブル: { 言語: { ID: 文 } }
	nlohmann::json messageTableJson();
} // namespace Studio
