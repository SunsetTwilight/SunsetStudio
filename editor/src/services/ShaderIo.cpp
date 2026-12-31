// ============================================================
//  editor/src/services/ShaderIo.cpp
// ============================================================
#include "ShaderIo.h"

#include "services/TextLines.h"

#include <algorithm>
#include <regex>

namespace Studio
{
	namespace
	{
		constexpr uint32_t k_Unbounded = 0xFFFFFFFFu;

		std::string regKey(char cls, uint32_t reg) { return std::string(1, cls) + std::to_string(reg); }

		bool blank(const std::string& s) { return s.find_first_not_of(" \t") == std::string::npos; }

		// lines[from] から始まる { } のかたまりの最後の行 (後ろの ; も含む)。閉じていなければ -1
		int blockEnd(const std::vector<std::string>& lines, size_t from)
		{
			bool inBlock = false, opened = false;
			int  depth = 0;
			for (size_t i = from; i < lines.size(); ++i) {
				for (char c : stripComments(lines[i], inBlock)) {
					if (c == '{') {
						++depth;
						opened = true;
					} else if (c == '}') {
						--depth;
					}
				}
				if (opened && depth <= 0) {
					return static_cast<int>(i);
				}
			}
			return -1;
		}

		std::string sectionTitle(const std::string& section)
		{
			return section == "object" ? "// [object] 物体ごとに設定するリソース" : "// [graph] グラフの入出力 (ノードの〇)";
		}
	} // namespace

	bool isIoFile(const std::string& path)
	{
		static const std::string e = ".io.hlsli";
		return path.size() > e.size() && path.ends_with(e);
	}

	std::string ioPathFor(const std::string& shader)
	{
		static const std::regex ext(R"((\.(vs|ps|cs))?\.hlsl$)", std::regex::icase);
		return std::regex_replace(shader, ext, "") + ".io.hlsli";
	}

	std::string insertIoDecl(const std::string& io, const std::string& section, const std::string& decl, int* insertedLine)
	{
		std::vector<std::string> lines = splitLines(io);
		while (!lines.empty() && blank(lines.back())) {
			lines.pop_back();
		}
		static const std::regex head(R"(^\s*//\s*\[(graph|object)\])");
		int at = -1;   // この行の次に入れる
		bool inside = false;
		for (size_t i = 0; i < lines.size(); ++i) {
			std::smatch m;
			if (std::regex_search(lines[i], m, head)) {
				inside = m[1].str() == section;
			}
			if (inside && !blank(lines[i])) {
				at = static_cast<int>(i);
			}
		}
		std::vector<std::string> add = splitLines(decl);
		if (at < 0) {
			if (!lines.empty()) {
				lines.push_back("");
			}
			lines.push_back(sectionTitle(section));
			at = static_cast<int>(lines.size()) - 1;
		}
		lines.insert(lines.begin() + (at + 1), add.begin(), add.end());
		if (insertedLine) {
			*insertedLine = at + 2;
		}
		lines.push_back("");
		return joinLines(lines, newlineOf(io));
	}

	IoSplit splitShaderIo(const std::string& text, const std::string& io, const std::string& includeName, const std::string& entry, bool pixel,
	                      bool drawList, const std::set<std::string>& graphRegs)
	{
		IoSplit out;
		const std::string nl = newlineOf(text);
		std::vector<std::string> lines = splitLines(text);
		static const std::regex structRe(R"(^\s*struct\s+(\w+))"), cond(R"(^\s*#\s*if)"), endCond(R"(^\s*#\s*endif)");
		static const std::regex member(R"(\w+\s*:\s*SV_Target\d*\s*;)", std::regex::icase);
		const std::vector<ShaderDecl> decls = parseShaderDecls(text, "");
		struct Moved { size_t from, to; std::string section; };
		std::vector<Moved> moved;
		std::string outStruct;
		bool inBlock = false;
		int  condDepth = 0;
		auto add = [&](size_t from, size_t to, const std::string& section) {
			if (condDepth > 0) {
				out.error = std::to_string(from + 1) + " 行目の宣言が #if の中にあるので、自動では分けられません";
			}
			moved.push_back({ from, to, section });
		};
		for (size_t i = 0; i < lines.size() && out.error.empty(); ++i) {
			const std::string l = stripComments(lines[i], inBlock);
			if (std::regex_search(l, cond)) { ++condDepth; }
			if (std::regex_search(l, endCond)) { --condDepth; }
			const auto d = std::find_if(decls.begin(), decls.end(), [&](const ShaderDecl& x) { return x.line == static_cast<int>(i) + 1; });
			std::smatch m;
			if (d != decls.end()) {
				const std::string section = !drawList || graphRegs.count(regKey(d->cls, d->reg)) ? "graph" : "object";
				int end = static_cast<int>(i);
				if (d->cls == 'b' && (end = blockEnd(lines, i)) < 0) {
					return out.error = "cbuffer " + d->name + " の } が見つかりません", out;
				}
				add(i, static_cast<size_t>(end), section);
				i = static_cast<size_t>(end);
			} else if (pixel && std::regex_search(l, m, structRe)) {
				const int end = blockEnd(lines, i);
				bool target = false, b = false;
				for (int k = static_cast<int>(i); k <= end; ++k) {
					target = std::regex_search(stripComments(lines[static_cast<size_t>(k)], b), member) || target;
				}
				if (!target) {
					continue;
				}
				outStruct = m[1].str();
				add(i, static_cast<size_t>(end), "graph");
				i = static_cast<size_t>(end);
			}
		}
		if (!out.error.empty()) {
			return out;
		}

		std::string ioText = io;
		if (ioText.empty()) {
			ioText = "// 入出力の宣言 (エディターのノードの〇になる)。手で書き足しても、ノードの「＋」で足してもよい" + nl;
		}
		if (!ioText.empty() && io.empty() && drawList) {
			ioText += "// 下の欄 [graph] はグラフの入出力、欄 [object] は物体ごとにインスペクターで設定するもの" + nl;
		}
		for (const Moved& mv : moved) {
			std::string part;
			for (size_t k = mv.from; k <= mv.to; ++k) {
				part += (k > mv.from ? "\n" : "") + lines[k];
			}
			ioText = insertIoDecl(ioText, mv.section, part);
		}

		// 本体: 抜いた所の最初に #include を置く
		std::vector<std::string> body;
		static const std::regex inc(R"(^\s*#\s*include\b)");
		bool hasInclude = text.find("\"" + includeName + "\"") != std::string::npos;
		int lastInclude = -1;
		size_t next = 0;
		for (size_t i = 0; i < lines.size(); ++i) {
			if (next < moved.size() && i == moved[next].from) {
				if (!hasInclude) {
					body.push_back("#include \"" + includeName + "\"");
					hasInclude = true;
				}
				i = moved[next++].to;
				if (i + 1 < lines.size() && blank(lines[i + 1]) && !body.empty() && blank(body.back())) {
					++i;   // 空行が続かないようにする
				}
				continue;
			}
			body.push_back(lines[i]);
			if (std::regex_search(lines[i], inc)) {
				lastInclude = static_cast<int>(body.size()) - 1;
			}
		}

		// 出力: 構造体で返していれば 0 で始める。`: SV_Target` の関数なら、構造体で返す main で包む
		bool wrapped = false;
		if (pixel) {
			if (!outStruct.empty()) {
				const std::regex var("^(\\s*)" + outStruct + "(\\s+)(\\w+)\\s*;");
				for (std::string& l : body) {
					l = std::regex_replace(l, var, "$1" + outStruct + "$2$3 = (" + outStruct + ")0;");
				}
			} else {
				const std::regex fn("^\\s*(\\w+)\\s+" + entry + "\\s*\\((.*)\\)\\s*:\\s*SV_Target(\\d*)\\s*(\\{.*)?$", std::regex::icase);
				for (size_t i = 0; i < body.size(); ++i) {
					std::smatch m;
					if (!std::regex_match(body[i], m, fn)) {
						continue;
					}
					const std::string type = m[1].str(), params = m[2].str(), index = m[3].str().empty() ? "0" : m[3].str(), rest = m[4].str();
					std::string args, cur;
					int depth = 0;
					auto flush = [&] {
						static const std::regex name(R"((\w+)\s*(?:\[[^\]]*\])?\s*(?::.*)?$)");
						std::smatch a;
						if (std::regex_search(cur, a, name)) {
							args += (args.empty() ? "" : ", ") + a[1].str();
						}
						cur.clear();
					};
					for (char c : params) {
						if (c == '(' || c == '<') { ++depth; }
						if (c == ')' || c == '>') { --depth; }
						if (c == ',' && depth == 0) {
							flush();
						} else {
							cur += c;
						}
					}
					if (!blank(cur)) { flush(); }
					body[i] = type + " shade(" + params + ")" + (rest.empty() ? "" : " " + rest);
					while (!body.empty() && blank(body.back())) { body.pop_back(); }
					for (const std::string& s : { std::string(), std::string("// 出力 (PSOut は ") + includeName + ")。出力を足したら、ここで値を入れる",
					                              "PSOut " + entry + "(" + params + ")", std::string("{"), std::string("\tPSOut o = (PSOut)0;"),
					                              "\to.color = shade(" + args + ");", std::string("\treturn o;"), std::string("}"), std::string() }) {
						body.push_back(s);
					}
					ioText = insertIoDecl(ioText, "graph", "struct PSOut\n{\n\t" + type + " color : SV_Target" + index + ";\n};");
					wrapped = true;
					break;
				}
			}
		}
		if (!hasInclude) {   // 宣言がなくても、あとから足せるように #include は入れる
			int at = lastInclude + 1;
			if (lastInclude < 0) {
				while (at < static_cast<int>(body.size()) && body[static_cast<size_t>(at)].rfind("//", 0) == 0) { ++at; }
			}
			body.insert(body.begin() + at, "#include \"" + includeName + "\"");
		}
		out.ok      = true;
		out.changed = !moved.empty() || wrapped || io.empty();
		out.shader  = joinLines(body, nl);
		out.io      = ioText;
		return out;
	}

	// ---- レイアウト ----
	bool layoutHas(const GfxBindingLayoutDesc& l, char cls, uint32_t reg, uint32_t space)
	{
		std::vector<uint32_t> all;
		for (uint32_t i = 0; i < l.numParameters; ++i) {
			const GfxRootParameter& rp = l.parameters[i];
			const char rc = rp.parameterType == GfxRootParameterType::SRV ? 't' : rp.parameterType == GfxRootParameterType::UAV ? 'u'
			              : rp.parameterType == GfxRootParameterType::DescriptorTable ? 0 : 'b';
			if (rc == 0) {
				all.push_back(i);
			} else if (rc == cls && rp.shaderRegister == reg && rp.registerSpace == space) {
				return true;
			}
		}
		if (cls == 's') {
			for (uint32_t i = 0; i < l.numStaticSamplers; ++i) {
				if (l.staticSamplers[i].shaderRegister == reg && l.staticSamplers[i].registerSpace == space) {
					return true;
				}
			}
		}
		return tablePosOfRegister(l, all, cls, reg, space).has_value();
	}

	std::optional<TablePos> constantPos(const GfxBindingLayoutDesc& l, uint32_t reg, uint32_t space)
	{
		std::vector<uint32_t> all;
		for (uint32_t i = 0; i < l.numParameters; ++i) {
			const GfxRootParameter& rp = l.parameters[i];
			if (rp.parameterType == GfxRootParameterType::CBV && rp.shaderRegister == reg && rp.registerSpace == space) {
				return TablePos{ i, 0 };
			}
			all.push_back(i);
		}
		return tablePosOfRegister(l, all, 'b', reg, space);
	}

	uint32_t nextFreeRegister(const GfxBindingLayoutDesc& l, const std::vector<ShaderDecl>& decls, char cls)
	{
		for (uint32_t reg = 0;; ++reg) {
			if (!layoutHas(l, cls, reg, 0) &&
			    std::none_of(decls.begin(), decls.end(), [&](const ShaderDecl& d) { return d.cls == cls && d.reg == reg && d.space == 0; })) {
				return reg;
			}
		}
	}

	GfxStaticSamplerDesc defaultSampler(const ShaderDecl& d)
	{
		GfxStaticSamplerDesc s;
		const bool cmp = d.type.find("Comparison") != std::string::npos;
		s.filter         = cmp ? GfxFilter::ComparisonMinMagMipLinear : GfxFilter::MinMagMipLinear;
		s.addressU = s.addressV = s.addressW = cmp ? GfxTextureAddressMode::Border : GfxTextureAddressMode::Wrap;
		s.comparisonFunc = GfxCompareFunc::LessEqual;
		s.borderColor    = GfxStaticBorderColor::OpaqueWhite;
		s.shaderRegister = d.reg;
		s.registerSpace  = d.space;
		return s;
	}

	bool ensureLayout(GfxBindingLayoutDesc& l, const std::vector<ShaderDecl>& decls, bool drawList, const std::set<uint32_t>& graphBound, std::string* error)
	{
		bool changed = false;
		auto fail = [&](const std::string& e) { if (error) { *error = e; } };
		for (const ShaderDecl& d : decls) {
			// 共通の #include のうち、ライトは使うときだけ include するので、場所を足す
			if (d.file.empty() || (d.shared && !isLights(d)) || layoutHas(l, d.cls, d.reg, d.space)) {
				continue;
			}
			if (d.cls == 's') {
				if (l.numStaticSamplers >= GFX_MAX_STATIC_SAMPLERS) {
					fail("静的サンプラーを足せません (数の上限)");
					continue;
				}
				l.staticSamplers[l.numStaticSamplers++] = defaultSampler(d);
				changed = true;
				continue;
			}
			if (d.cls == 'b') {
				if (l.numParameters >= GFX_MAX_ROOT_PARAMETERS) {
					fail("ルートパラメーターを足せません (数の上限)");
					continue;
				}
				GfxRootParameter& rp = l.parameters[l.numParameters++];
				rp = {};
				rp.parameterType    = GfxRootParameterType::CBV;
				rp.shaderVisibility = GfxShaderVisibility::All;
				rp.shaderRegister   = d.reg;
				rp.registerSpace    = d.space;
				changed = true;
				continue;
			}
			// テクスチャ / UAV: 同じ役割のテーブルの最後のレンジのすぐ次なら伸ばし、そうでなければ新しいテーブル
			const auto type = d.cls == 'u' ? GfxDescriptorRangeType::UAV : GfxDescriptorRangeType::SRV;
			const bool graphOwned = !drawList || d.cls == 'u' || d.section == "graph";
			bool done = false;
			for (uint32_t i = 0; i < l.numParameters && !done; ++i) {
				const GfxRootParameter& rp = l.parameters[i];
				if (rp.parameterType != GfxRootParameterType::DescriptorTable || rp.numRanges == 0 || (drawList && (graphBound.count(i) != 0) != graphOwned)) {
					continue;
				}
				GfxDescriptorRange& r = l.ranges[rp.firstRange + rp.numRanges - 1];
				if (r.rangeType == type && r.registerSpace == d.space && r.numDescriptors != k_Unbounded && r.baseShaderRegister + r.numDescriptors == d.reg) {
					++r.numDescriptors;
					done = true;
				}
			}
			if (!done) {
				if (l.numParameters >= GFX_MAX_ROOT_PARAMETERS || l.numRanges >= GFX_MAX_DESCRIPTOR_RANGES) {
					fail("テーブルを足せません (数の上限)");
					continue;
				}
				GfxDescriptorRange& r = l.ranges[l.numRanges];
				r = {};
				r.rangeType          = type;
				r.numDescriptors     = 1;
				r.baseShaderRegister = d.reg;
				r.registerSpace      = d.space;
				r.flags              = GfxDescriptorRangeFlags::DescriptorsVolatile;
				GfxRootParameter& rp = l.parameters[l.numParameters++];
				rp = {};
				rp.parameterType    = GfxRootParameterType::DescriptorTable;
				rp.shaderVisibility = GfxShaderVisibility::All;
				rp.firstRange       = l.numRanges++;
				rp.numRanges        = 1;
			}
			changed = true;
		}
		return changed;
	}
} // namespace Studio
