// ============================================================
//  editor/src/render/ViewportGizmo.cpp
// ============================================================
#include "ViewportGizmo.h"

#include <utility>

namespace Studio
{
	namespace
	{
		// ライトの範囲の形
		GizmoShape lightShape(const SceneLight& light, const LightTypeDef& type, const Matrix& world, const Float3& origin, const GizmoView& v)
		{
			const std::vector<float> values = packLightParams(type, light.params);
			auto param = [&](const char* name) {
				for (const LightParamDef& p : type.params) {
					if (p.name == name && p.offset < values.size()) {
						return values[p.offset];
					}
				}
				return 0.0f;
			};
			const auto d = lightDirection(world);
			GizmoLight l;
			l.shape     = type.shape.empty() ? type.id : type.shape;
			l.position  = origin;
			l.direction = { d[0], d[1], d[2] };
			l.range     = param("range");
			l.inner     = param("innerAngle");
			l.outer     = param("outerAngle");
			return buildLightShape(l, v);
		}
	} // namespace

	bool ViewportGizmo::init(GraphicsEngine& engine, std::string& error)
	{
		m_ok = m_overlay.init(engine, error);
		return m_ok;
	}

	void ViewportGizmo::shutdown(GraphicsEngine& engine)
	{
		m_overlay.shutdown(engine);
		m_ok = false;
		m_drag.end();
		m_hot = GizmoPart::None;
	}

	std::vector<GizmoShape> ViewportGizmo::shapes(const Target& target, const GizmoView& v, GizmoPart hot) const
	{
		std::vector<GizmoShape> out;
		const SceneObject* o = target.object;
		if (!o) {
			return out;
		}
		const GizmoFrame f = gizmoFrame(*o, parentMatrix(*target.scene, *o), m_settings, v);
		if (o->light && target.lightType) {
			out.push_back(lightShape(*o->light, *target.lightType, target.world, f.origin, v));
		}
		if (o->light && m_settings.mode == GizmoMode::Scale) {
			return out;   // ライトの大きさは意味がない
		}
		for (GizmoShape& s : buildGizmo(f, m_settings.mode, v, hot)) {
			out.push_back(std::move(s));
		}
		return out;
	}

	void ViewportGizmo::set(const GizmoSettings& s)
	{
		if (!m_drag.active()) {
			m_settings = s;
		}
	}

	void ViewportGizmo::hover(const Target& target, const GizmoView& v, float x, float y)
	{
		m_pixel = v.pixel;
		m_hot   = x < 0 || y < 0 ? GizmoPart::None : hitGizmo(shapes(target, v, GizmoPart::None), x, y, v.pixel);
	}

	bool ViewportGizmo::begin(const Target& target, const GizmoView& v, float x, float y)
	{
		const GizmoPart part = hitGizmo(shapes(target, v, GizmoPart::None), x, y, v.pixel);
		const SceneObject* o = target.object;
		if (part == GizmoPart::None || !o) {
			return false;
		}
		const Matrix parent = parentMatrix(*target.scene, *o);
		m_drag.begin(part, m_settings, gizmoFrame(*o, parent, m_settings, v), v, x, y, *o, parent);
		return m_drag.active();
	}

	bool ViewportGizmo::move(SceneDesc& scene, const GizmoView& v, float x, float y, bool snap)
	{
		if (!m_drag.active()) {
			return false;
		}
		for (SceneObject& o : scene.objects) {
			if (o.id == m_drag.original().id) {
				const SceneObject before = o;
				return m_drag.update(v, x, y, snap, o) &&
				       !(o.position == before.position && o.rotation == before.rotation && o.scale == before.scale);
			}
		}
		m_drag.end();   // 物体がなくなった
		return false;
	}

	const SceneObject* ViewportGizmo::end(SceneDesc& scene, bool cancel)
	{
		if (!m_drag.active()) {
			return nullptr;
		}
		const SceneObject start = m_drag.original();
		m_drag.end();
		for (SceneObject& o : scene.objects) {
			if (o.id == start.id) {
				if (cancel) {
					o.position = start.position;
					o.rotation = start.rotation;
					o.scale    = start.scale;
				}
				return &o;
			}
		}
		return nullptr;
	}

	Json ViewportGizmo::handles(const Target& target, const GizmoView& v) const
	{
		Json j = Json::object();
		const SceneObject* o = target.object;
		if (!o || (o->light && m_settings.mode == GizmoMode::Scale)) {
			return j;
		}
		const auto list = buildGizmo(gizmoFrame(*o, parentMatrix(*target.scene, *o), m_settings, v), m_settings.mode, v);
		for (const GizmoShape& s : list) {
			if (s.part == GizmoPart::None) {
				continue;
			}
			// その部分として掴める点を 1 つ選ぶ (先のほうから)
			for (auto p = s.prims.rbegin(); p != s.prims.rend(); ++p) {
				const bool  tri = p->half < 0;
				const float x = tri ? (p->ax + p->bx + p->cx) / 3 : (p->ax + p->bx) / 2;
				const float y = tri ? (p->ay + p->by + p->cy) / 3 : (p->ay + p->by) / 2;
				if (hitGizmo(list, x, y, v.pixel) == s.part) {
					j[toString(s.part)] = { x, y };
					break;
				}
			}
		}
		return j;
	}

	void ViewportGizmo::record(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height,
	                           const OrbitCamera& camera, const Target& target)
	{
		const GizmoView v = GizmoView::from(camera, width, height, m_pixel);
		m_overlay.record(engine, cb, rt, width, height, shapes(target, v, m_drag.active() ? m_drag.part() : m_hot));
	}
} // namespace Studio
