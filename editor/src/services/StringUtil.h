#pragma once
// ============================================================
//  editor/src/services/StringUtil.h
//
//  文字列の小さな関数。
// ============================================================
#include <string>

namespace Studio
{
	// 英字だけを小文字にする。UTF-8 の日本語はそのまま残る (std::tolower はロケールによって 0x80 以上のバイトも変えるので使わない)
	inline std::string toLowerAscii(std::string s)
	{
		for (char& c : s) {
			if (c >= 'A' && c <= 'Z') { c = static_cast<char>(c - 'A' + 'a'); }
		}
		return s;
	}
} // namespace Studio
