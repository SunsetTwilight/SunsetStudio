#pragma once
// ============================================================
//  editor/src/services/Text.h
//
//  言語で変わる文。文字列ではなく「テーブルの ID と値」で持ち、読むときに今の言語の文にする:
//    log("info", "asset", tr(Msg::Saved, path));
//  そのまま UI に送るので、出したあとの文も言語の切り替えで変わる。文は services/Messages.def に書く。
//
//  ・値には文字列、整数、ほかの Text を渡せる (エラーの理由などを入れ子にできる)
//  ・エンジンのメッセージは、エンジンのテーブル (gfx/schema/GfxMessages.def) の ID に "gfx." を付けて同じように扱う
//  ・SunsetAsset のメッセージ (sunset/asset/Messages.def、"asset." 付きの ID) も同じ
//  ・どちらにもない文 (OS や外部のライブラリのメッセージ) は、文字列のまま Text にできる
//  GPU も webview も使わないので単体テストできる。
// ============================================================
#include "Language.h"
#include "gfx/schema/GfxText.h"

#include <nlohmann/json_fwd.hpp>

#include <concepts>
#include <string>
#include <string_view>
#include <vector>

namespace Studio
{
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
	static_assert(gfxTextArgCount(ja) == gfxTextArgCount(en), #id ": 値の数が言語どうしで違います"); \
	inline constexpr MessageKey<gfxTextArgCount(ja)> id { static_cast<int>(Detail::MessageIndex::id) };
#include "Messages.def"
#undef STUDIO_MESSAGE
	} // namespace Msg

	class Text
	{
	public:
		Text() = default;
		Text(std::string raw);   // エンジンと SunsetAsset の Encoded の文字列 (GfxText.h) なら、ID と値に戻す
		Text(const char* raw) : Text(std::string(raw)) {}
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
		static Text fromEngine(const std::vector<GfxTextPart>& parts);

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
