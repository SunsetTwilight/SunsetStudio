#include "services/TargetSharing.h"

#include "gfx/rendergraph/Compiler.h"

#include <algorithm>

namespace Studio
{
	namespace
	{
		using namespace Gfx::Rg;

		bool isTarget(const PassResourceRef& r) { return r.as == Access::RTV || r.as == Access::DSV; }
		bool sameRange(const PassResourceRef& a, const PassResourceRef& b) { return a.res == b.res && a.mip == b.mip && a.slice == b.slice; }

		template <class V, class F>
		auto* findIf(V& v, F f)
		{
			const auto it = std::find_if(v.begin(), v.end(), f);
			return it == v.end() ? nullptr : &*it;
		}
		template <class G>
		auto* passOf(G& g, const std::string& name)
		{
			return findIf(g.passes, [&](const auto& p) { return p.name == name; });
		}
		const ResourceDesc* resourceOf(const GraphDesc& g, const std::string& name)
		{
			return findIf(g.resources, [&](const auto& r) { return r.name == name; });
		}

		// メッシュを描くパス。影 (別の大きさの深度だけに描く) とエディターのグリッドは除く
		bool drawsMeshes(const PassDesc& p)
		{
			return p.type == PassType::Raster && p.content.kind == ContentKind::DrawList && p.content.drawList.layer != "Shadow" && p.content.drawList.layer != "Grid";
		}
		const PassResourceRef* colorOf(const PassDesc& p)
		{
			return findIf(p.outputs, [](const auto& r) { return r.as == Access::RTV && r.rtvIndex == 0; });
		}
		const PassResourceRef* depthOf(const PassDesc& p)
		{
			if (const auto* r = findIf(p.outputs, [](const auto& x) { return x.as == Access::DSV; })) { return r; }
			return findIf(p.inputs, [](const auto& x) { return x.as == Access::DSVRead; });
		}

		// 色 color と一緒に使える深度か (大きさとサンプル数)
		bool fits(const ResourceDesc* color, const ResourceDesc& depth)
		{
			if (depth.kind != ResourceKind::Texture || !isDepthFormat(depth.format) || depth.layers() != 1 || depth.mipLevels != 1) {
				return false;
			}
			if (!color || color->kind != ResourceKind::Texture) {   // $backbuffer: ビューポートと同じ大きさ
				return depth.size == SizeSpec{} && depth.sampleCount == 1;
			}
			return depth.size == color->size && depth.sampleCount == color->sampleCount;
		}

		std::string depthFor(GraphDesc& g, const PassDesc& pass, const std::string& color)
		{
			auto readByPass = [&](const std::string& res) { return findIf(pass.inputs, [&](const auto& r) { return r.res == res; }) != nullptr; };
			for (const auto& p : g.passes) {
				if (p.name != pass.name && p.enabled && drawsMeshes(p)) {
					if (const auto* c = colorOf(p); c && c->res == color) {
						if (const auto* d = depthOf(p); d && !d->res.empty() && !readByPass(d->res)) {
							return d->res;
						}
					}
				}
			}
			const ResourceDesc* c = resourceOf(g, color);
			if (const ResourceDesc* d = resourceOf(g, "depth"); d && fits(c, *d) && !readByPass(d->name)) {
				return d->name;
			}
			ResourceDesc d;
			d.name = "depth";
			for (int i = 2; resourceOf(g, d.name); ++i) { d.name = "depth" + std::to_string(i); }
			d.format = GfxFormat::D32_Float;
			if (c && c->kind == ResourceKind::Texture) {
				d.size        = c->size;
				d.sampleCount = c->sampleCount;
			}
			d.clear.hasDepth = true;
			d.clear.depth    = 1.0f;
			g.resources.push_back(d);
			return d.name;
		}

		void shareDepth(const GraphDesc& before, GraphDesc& g, TargetSharing& out)
		{
			for (auto& p : g.passes) {
				if (!p.enabled || !drawsMeshes(p)) {
					continue;
				}
				const PassDesc* old = passOf(before, p.name);
				const auto*     d   = depthOf(p);
				if (d && !d->res.empty()) {
					// 深度の〇がなかったパスに、手で深度をつないだ
					if (old && !depthOf(*old) && d->as == Access::DSV) {
						out.enableDepth.push_back(p.name);
					}
					continue;
				}
				const auto* color = colorOf(p);
				if (!color || color->res.empty() || !color->mip.all() || !color->slice.all()) {
					continue;
				}
				const auto* c      = resourceOf(g, color->res);
				if (c && c->kind == ResourceKind::Texture && (c->layers() != 1 || c->mipLevels != 1)) {
					continue;
				}
				const auto* oldC   = old ? colorOf(*old) : nullptr;
				const bool  linked = !oldC || oldC->res != color->res;
				// 色と深度の線を一緒に切ると、手前のパスは色の出力先も変わる。この編集で外れた深度は、つなぎ直しと見なさない
				const auto* oldD = old ? depthOf(*old) : nullptr;
				const bool  cut  = oldD && !oldD->res.empty();
				if (d && (!linked || cut || d->as != Access::DSV)) {
					continue;   // 手で切った深度
				}
				const std::string res = depthFor(g, p, color->res);
				auto* port = findIf(p.outputs, [](const auto& r) { return r.as == Access::DSV; });
				if (!port) {
					PassResourceRef r;
					r.as = Access::DSV;
					if (!findIf(p.outputs, [](const auto& x) { return x.name == "depth"; })) { r.name = "depth"; }
					p.outputs.push_back(r);
					port = &p.outputs.back();
					out.enableDepth.push_back(p.name);
				}
				port->res        = res;
				port->load       = LoadOp::Auto;
				port->viewFormat = GfxFormat::Unknown;
				out.changed      = true;
			}
		}

		void keepEarlierResults(GraphDesc& g, TargetSharing& out)
		{
			for (size_t i = 0; i < g.passes.size(); ++i) {
				if (!g.passes[i].enabled) {
					continue;
				}
				for (auto& r : g.passes[i].outputs) {
					if (!isTarget(r) || r.res.empty() || isPrevName(r.res) || r.load == LoadOp::Auto) {
						continue;
					}
					const ResourceDesc* desc = resourceOf(g, r.res);
					if (desc && desc->history) {
						continue;
					}
					bool written = false, read = false;
					for (size_t k = i; k-- > 0 && !written;) {
						if (!g.passes[k].enabled) {
							continue;
						}
						for (const auto& o : g.passes[k].outputs) { written |= !o.res.empty() && sameRange(o, r); }
						// 書いたパス自身より後ろで読んでいれば、前の結果は使われている
						if (!written) {
							for (const auto& in : g.passes[k].inputs) { read |= in.res == r.res; }
						}
					}
					const bool partial = !r.mip.all() || !r.slice.all();   // ほかの範囲の指定と重なるかもしれないので触らない
					if (written ? (r.load != LoadOp::Load && !read) : (r.load == LoadOp::Load && !partial)) {
						r.load      = LoadOp::Auto;
						out.changed = true;
					}
				}
			}
		}
	} // namespace

	TargetSharing shareTargets(const GraphDesc& before, GraphDesc& graph)
	{
		TargetSharing out;
		shareDepth(before, graph, out);
		keepEarlierResults(graph, out);
		return out;
	}
} // namespace Studio
