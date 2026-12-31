#include "services/StateNodes.h"

#include "services/SchemaJson.h"

#include "gfx/schema/GfxSchema.h"

#include <algorithm>
#include <string>
#include <string_view>

namespace studio
{
namespace
{
Json member(const Json& o, const std::string& key)
{
	const auto it = o.is_object() ? o.find(key) : o.end();
	return it != o.end() && it->is_object() ? *it : Json::object();
}

// つないだノードの設定。つないでいないか、ノードがなければ null
Json linkedNode(const Json& editor, const std::string& pass, const std::string& port, const char* nodes)
{
	const Json links = member(member(editor, "stateLinks"), pass);
	const auto it    = links.find(port);
	if (it == links.end() || !it->is_string()) {
		return nullptr;
	}
	const Json all  = member(editor, nodes);
	const auto node = all.find(it->get<std::string>());
	return node != all.end() && node->is_object() ? *node : Json(nullptr);
}
Json blendNode(const Json& editor, const std::string& pass, uint32_t target)
{
	const Json own = linkedNode(editor, pass, "blend" + std::to_string(target), "blends");
	return own.is_null() ? linkedNode(editor, pass, "blend", "blends") : own;
}

// node の中の fields だけを value に上書きする
template<typename T>
void overlay(const Json& node, std::initializer_list<const char*> fields, T& value)
{
	Json picked = Json::object();
	for (const char* f : fields) {
		if (node.contains(f)) {
			picked[f] = node[f];
		}
	}
	applyJson(picked, value);
}

template<typename T>
bool same(const T& a, const T& b)
{
	return structToJson(gfxStructInfo<T>(), &a) == structToJson(gfxStructInfo<T>(), &b);
}

bool blendable(const gfx::rg::GraphDesc& graph, const gfx::rg::PassResourceRef& ref)
{
	GfxFormat f = ref.viewFormat;
	if (f == GfxFormat::Unknown) {
		for (const auto& r : graph.resources) {
			if (r.name == ref.res) {
				f = r.format;
			}
		}
	}
	const char* n = f == GfxFormat::Unknown ? nullptr : gfxEnumName(gfxEnumInfo<GfxFormat>(), static_cast<uint64_t>(f));
	return !n || !std::string_view(n).ends_with("int");   // _Uint / _Sint
}
} // namespace

bool applyStateNodes(const gfx::rg::GraphDesc& graph, const gfx::rg::PassDesc& pass, const Json& now, const Json& before,
                     GfxBlendDesc& blend, GfxDepthStencilStateDesc& depth)
{
	using gfx::rg::Access;
	const GfxBlendDesc             blend0 = blend;
	const GfxDepthStencilStateDesc depth0 = depth;

	// ---- 重ね方 ----
	bool linked = false, enabled0 = false, enabled = false;
	GfxRenderTargetBlendDesc want[GFX_MAX_RENDER_TARGETS];
	std::vector<uint32_t> targets;
	for (const auto& o : pass.outputs) {
		if (o.as != Access::RTV || o.rtvIndex >= GFX_MAX_RENDER_TARGETS) {
			continue;
		}
		const uint32_t i = o.rtvIndex;
		targets.push_back(i);
		want[i] = blend0.renderTarget[blend0.independentBlendEnable ? i : 0];
		enabled0 |= want[i].blendEnable;
		const Json node = blendNode(now, pass.name, i);
		const bool cut  = node.is_null() && !blendNode(before, pass.name, i).is_null();
		linked |= cut || !node.is_null();
		if (cut) {
			want[i].blendEnable = false;
		}
		if (!node.is_null()) {
			overlay(node, { "blendEnable", "srcBlend", "destBlend", "blendOp", "srcBlendAlpha", "destBlendAlpha", "blendOpAlpha" }, want[i]);
			want[i].blendEnable = want[i].blendEnable && blendable(graph, o);
		}
		enabled |= want[i].blendEnable;
	}
	if (linked) {
		blend.independentBlendEnable = std::any_of(targets.begin(), targets.end(), [&](uint32_t i) { return !same(want[i], want[targets[0]]); });
		for (uint32_t i : targets) {
			blend.renderTarget[i] = want[i];
		}
		if (!blend.independentBlendEnable) {
			blend.renderTarget[0] = want[targets[0]];
		}
	}

	// ---- 深度 ----
	const bool writes = std::any_of(pass.outputs.begin(), pass.outputs.end(), [](const auto& r) { return r.as == Access::DSV; });
	const bool reads  = std::any_of(pass.inputs.begin(), pass.inputs.end(), [](const auto& r) { return r.as == Access::DSVRead; });
	if (writes || reads) {
		const Json node = linkedNode(now, pass.name, "depth", "depths");
		if (!node.is_null()) {
			depth.depthEnable    = true;
			depth.depthFunc      = GfxCompareFunc::Less;
			depth.depthWriteMask = GfxDepthWriteMask::All;
			overlay(node, { "depthFunc", "depthWriteMask" }, depth);
			if (!writes) {
				depth.depthWriteMask = GfxDepthWriteMask::Zero;
			}
		} else if (!linkedNode(before, pass.name, "depth", "depths").is_null()) {
			depth.depthFunc      = GfxCompareFunc::Less;
			depth.depthWriteMask = writes && !enabled ? GfxDepthWriteMask::All : GfxDepthWriteMask::Zero;
		} else if (linked && enabled != enabled0 && depth.depthEnable && pass.content.kind == gfx::rg::ContentKind::DrawList) {
			depth.depthWriteMask = writes && !enabled ? GfxDepthWriteMask::All : GfxDepthWriteMask::Zero;
		}
	}
	return !same(blend, blend0) || !same(depth, depth0);
}
} // namespace studio
