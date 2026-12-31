#pragma once
// 行ごとの文字の処理 (PassLinkage.cpp / ShaderIo.cpp)
#include <string>
#include <vector>

namespace Studio
{
	std::vector<std::string> splitLines(const std::string& text);
	// 行のコメント (// と /* */) を除く。行をまたぐ /* */ は inBlock で引き継ぐ
	std::string stripComments(const std::string& line, bool& inBlock);
	std::string newlineOf(const std::string& text);
	std::string joinLines(const std::vector<std::string>& lines, const std::string& nl);
} // namespace Studio
