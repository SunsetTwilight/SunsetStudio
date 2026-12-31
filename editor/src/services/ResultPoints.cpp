#include "ResultPoints.h"

#include <algorithm>

namespace Studio
{
	using namespace Gfx::Rg;

	namespace
	{
		const std::string k_Prefix = "result:";
	}

	std::string resultPointName(const ResultPoint& p) { return k_Prefix + p.resource + ":" + p.after + ":"; }
	bool        isResultPointName(const std::string& name) { return name.rfind(k_Prefix, 0) == 0; }

	bool addResultPoints(GraphDesc& graph, const std::vector<ResultPoint>& points, GfxFormat backbuffer)
	{
		bool added = false;
		for (const ResultPoint& p : points) {
			const std::string name = resultPointName(p);
			const auto pass = std::find_if(graph.passes.begin(), graph.passes.end(), [&](const PassDesc& x) { return x.name == p.after; });
			if (pass == graph.passes.end() || !pass->enabled || graph.findResource(name)) {
				continue;
			}
			ResourceDesc copy;
			if (const ResourceDesc* r = graph.findResource(p.resource); r && !isImportedName(p.resource)) {
				copy = *r;
			} else if (p.resource == "$backbuffer") {
				copy.format = backbuffer;
			} else {
				continue;
			}
			if (copy.kind != ResourceKind::Texture) {
				continue;
			}
			copy.name    = name;
			copy.history = false;

			PassDesc c;
			c.name = name;
			c.type = PassType::Copy;
			c.keep = true;   // だれも読まないので、除かれないように
			PassResourceRef src, dst;
			src.res = p.resource;
			src.as  = Access::CopySrc;
			dst.res = name;
			dst.as  = Access::CopyDst;
			c.inputs.push_back(src);
			c.outputs.push_back(dst);
			// 並びの順に読み書きが決まるので、直後に置けば、次に書くパスより前の内容になる
			graph.passes.insert(pass + 1, std::move(c));
			graph.resources.push_back(std::move(copy));
			added = true;
		}
		return added;
	}
} // namespace Studio
