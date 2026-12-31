// ============================================================
//  editor/src/app/EditorViewer.cpp
//
//  リソースビューアー (途中の結果の表示) の設定と、ピクセルの値。
//    viewer.get / viewer.set / viewer.pixel.get
// ============================================================
#include "EditorApp.h"

namespace Studio
{
	Json EditorApp::viewerJson(const ResourceViewer::Settings& v)
	{
		return {
			{ "enabled", v.enabled }, { "resource", v.resource }, { "after", v.after }, { "group", v.group }, { "mip", v.mip }, { "channels", v.channels },
			{ "depthLinear", v.depthLinear }, { "exposure", v.exposure }, { "rangeMin", v.rangeMin },
			{ "rangeMax", v.rangeMax }, { "gamma", v.gamma }, { "pin", v.pinX >= 0 ? Json{ v.pinX, v.pinY } : Json(nullptr) },
		};
	}

	bool EditorApp::applyViewerPatch(const Json& p, ResourceViewer::Settings& v, Text& error)
	{
		try {
			if (p.contains("enabled"))     { v.enabled     = p.at("enabled").get<bool>(); }
			if (p.contains("resource")) {
				v.resource = p.at("resource").get<std::string>();
				v.after.clear();   // 時点を書かなければ、フレームの最後の内容
				v.group.clear();
			}
			if (p.contains("after"))       { v.after       = p.at("after").get<std::string>(); }
			if (p.contains("group"))       { v.group       = p.at("group").get<std::string>(); }
			if (p.contains("mip"))         { v.mip         = p.at("mip").get<uint32_t>(); }
			if (p.contains("channels"))    { v.channels    = p.at("channels").get<uint32_t>() & 0xF; }
			if (p.contains("depthLinear")) { v.depthLinear = p.at("depthLinear").get<bool>(); }
			if (p.contains("exposure"))    { v.exposure    = p.at("exposure").get<float>(); }
			if (p.contains("rangeMin"))    { v.rangeMin    = p.at("rangeMin").get<float>(); }
			if (p.contains("rangeMax"))    { v.rangeMax    = p.at("rangeMax").get<float>(); }
			if (p.contains("gamma"))       { v.gamma       = p.at("gamma").get<bool>(); }
			if (p.contains("pin")) {
				const Json& pin = p.at("pin");
				v.pinX = pin.is_array() ? pin.at(0).get<int>() : -1;
				v.pinY = pin.is_array() ? pin.at(1).get<int>() : -1;
			}
		} catch (const std::exception& e) {
			error = tr(Msg::ValueInvalidReason, e.what());
			return false;
		}
		return true;
	}

	void EditorApp::registerViewerMethods()
	{
		Bridge& b = m_host.bridge();
		// 最新の viewer.pixel (イベントと同じ形)
		b.registerMethod("viewer.pixel.get", [this](const Json&, Bridge::Reply r) {
			std::lock_guard lock(m_viewerMutex);
			r.ok(m_viewerPixel.is_null() ? Json{ { "status", "" } } : m_viewerPixel);
		});
		b.registerMethod("viewer.get", [this](const Json&, Bridge::Reply r) {
			m_render.postScene([r](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
				}
				r.ok(viewerJson(scene->viewer().settings()));
			});
		});
		// 書かれた項目だけを変える
		b.registerMethod("viewer.set", [this](const Json& p, Bridge::Reply r) {
			m_render.postScene([r, p](GraphicsEngine&, ViewportRenderer* scene) {
				if (!scene) {
					return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
				}
				if (!scene->viewerOk()) {
					return r.error(BridgeError::Unavailable, tr(Msg::ViewerUnavailable));
				}
				ResourceViewer::Settings v = scene->viewer().settings();
				Text error;
				if (!applyViewerPatch(p, v, error)) {
					return r.error(BridgeError::InvalidParams, error);
				}
				scene->viewer().settings() = v;
				r.ok(viewerJson(v));
			});
		});
	}
} // namespace Studio
