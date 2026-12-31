// ============================================================
//  editor/src/services/Gizmo.cpp
// ============================================================
#include "Gizmo.h"

#include <algorithm>
#include <cmath>
#include <limits>

namespace Studio
{
	namespace
	{
		constexpr float k_Pi        = 3.14159265358979f;
		constexpr float k_Length    = 90.0f;   // 矢印の長さ (ピクセル)
		constexpr float k_MinScale  = 0.0001f;
		constexpr int   k_RingSteps = 64;

		constexpr uint32_t rgba(uint32_t r, uint32_t g, uint32_t b, uint32_t a) { return r | (g << 8) | (b << 16) | (a << 24); }
		constexpr uint32_t k_AxisColor[3] = { rgba(235, 72, 84, 255), rgba(126, 200, 60, 255), rgba(66, 140, 245, 255) };
		constexpr uint32_t k_Hot   = rgba(255, 214, 64, 255);
		constexpr uint32_t k_Gray  = rgba(225, 225, 225, 255);
		constexpr uint32_t k_Light = rgba(242, 217, 89, 200);

		uint32_t withAlpha(uint32_t c, uint32_t a) { return (c & 0x00FFFFFFu) | (a << 24); }

		GizmoPart axisPart(int i)  { return static_cast<GizmoPart>(static_cast<int>(GizmoPart::X) + i); }
		GizmoPart planePart(int i) { return static_cast<GizmoPart>(static_cast<int>(GizmoPart::Yz) + i); }   // i は面の法線の軸
		int axisOf(GizmoPart p)    { return p >= GizmoPart::X && p <= GizmoPart::Z ? static_cast<int>(p) - static_cast<int>(GizmoPart::X) : -1; }
		int normalOf(GizmoPart p)  { return p >= GizmoPart::Yz && p <= GizmoPart::Xy ? static_cast<int>(p) - static_cast<int>(GizmoPart::Yz) : -1; }

		// 線をカメラの手前の面で切って、画面の線にする
		void addLine(std::vector<GizmoPrim>& out, const GizmoView& v, Float3 a, Float3 b, float half, uint32_t color)
		{
			const float zn = 0.05f;
			const float da = dot(a - v.eye, v.forward) - zn, db = dot(b - v.eye, v.forward) - zn;
			if (da < 0 && db < 0) {
				return;
			}
			if (da < 0) { a = a + (b - a) * (da / (da - db)); }
			if (db < 0) { b = b + (a - b) * (db / (db - da)); }
			GizmoPrim p;
			if (!v.project(a, p.ax, p.ay) || !v.project(b, p.bx, p.by)) {
				return;
			}
			p.half  = half * v.pixel;
			p.color = color;
			out.push_back(p);
		}

		void addTriangle(std::vector<GizmoPrim>& out, float ax, float ay, float bx, float by, float cx, float cy, uint32_t color)
		{
			out.push_back({ ax, ay, bx, by, cx, cy, -1.0f, color });
		}

		void addSquare(std::vector<GizmoPrim>& out, float x, float y, float r, uint32_t color)
		{
			addTriangle(out, x - r, y - r, x + r, y - r, x + r, y + r, color);
			addTriangle(out, x - r, y - r, x + r, y + r, x - r, y + r, color);
		}

		void basis(Float3 n, Float3& u, Float3& w)
		{
			u = normalize(cross(std::fabs(n.y) > 0.9f ? Float3{ 1, 0, 0 } : Float3{ 0, 1, 0 }, n));
			w = cross(n, u);
		}

		void addCircle(std::vector<GizmoPrim>& out, const GizmoView& v, Float3 c, Float3 n, float r, float half, uint32_t color)
		{
			Float3 u, w;
			basis(n, u, w);
			Float3 prev = c + u * r;
			for (int i = 1; i <= k_RingSteps; ++i) {
				const float  a = 2 * k_Pi * i / k_RingSteps;
				const Float3 p = c + u * (r * std::cos(a)) + w * (r * std::sin(a));
				addLine(out, v, prev, p, half, color);
				prev = p;
			}
		}

		float segmentDistance(float px, float py, float ax, float ay, float bx, float by)
		{
			const float dx = bx - ax, dy = by - ay;
			const float len2 = dx * dx + dy * dy;
			const float t = len2 > 0 ? std::clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0.0f, 1.0f) : 0.0f;
			return std::hypot(px - (ax + dx * t), py - (ay + dy * t));
		}

		float primDistance(const GizmoPrim& p, float x, float y)
		{
			if (p.half >= 0) {
				return std::max(0.0f, segmentDistance(x, y, p.ax, p.ay, p.bx, p.by) - p.half);
			}
			auto side = [&](float ax, float ay, float bx, float by) { return (bx - ax) * (y - ay) - (by - ay) * (x - ax); };
			const float a = side(p.ax, p.ay, p.bx, p.by), b = side(p.bx, p.by, p.cx, p.cy), c = side(p.cx, p.cy, p.ax, p.ay);
			if ((a >= 0 && b >= 0 && c >= 0) || (a <= 0 && b <= 0 && c <= 0)) {
				return 0;
			}
			return std::min({ segmentDistance(x, y, p.ax, p.ay, p.bx, p.by), segmentDistance(x, y, p.bx, p.by, p.cx, p.cy),
			                  segmentDistance(x, y, p.cx, p.cy, p.ax, p.ay) });
		}

		Rot3 multiply(const Rot3& a, const Rot3& b)
		{
			Rot3 r {};
			for (int i = 0; i < 3; ++i) {
				for (int j = 0; j < 3; ++j) {
					for (int k = 0; k < 3; ++k) {
						r[i * 3 + j] += a[i * 3 + k] * b[k * 3 + j];
					}
				}
			}
			return r;
		}

		Rot3 axisAngle(Float3 n, float a)
		{
			const float c = std::cos(a), s = std::sin(a), t = 1 - c;
			return { t * n.x * n.x + c,       t * n.x * n.y - s * n.z, t * n.x * n.z + s * n.y,
			         t * n.x * n.y + s * n.z, t * n.y * n.y + c,       t * n.y * n.z - s * n.x,
			         t * n.x * n.z - s * n.y, t * n.y * n.z + s * n.x, t * n.z * n.z + c };
		}

		// 行列の 3 つの列を直交させる (親の拡大を取り除く)。鏡映なら det = -1
		void orthonormal(const Matrix& m, Float3 (&c)[3], float& det)
		{
			const Float3 x { m[0], m[1], m[2] }, y { m[4], m[5], m[6] }, z { m[8], m[9], m[10] };
			c[0] = normalize(x);
			c[1] = normalize(y - c[0] * dot(y, c[0]));
			c[2] = cross(c[0], c[1]);
			det  = dot(c[2], z) < 0 ? -1.0f : 1.0f;
			c[2] = c[2] * det;
		}

		float roundTo(float v, float step) { return std::round(v / step) * step; }
		// 表示の桁に合わせる (小数の端数を残さない)
		float tidy(float v, double digits) { return static_cast<float>(std::round(static_cast<double>(v) * digits) / digits); }
		float tidyScale(float v)
		{
			if (v == 0) {
				return 0;
			}
			const double d = std::pow(10.0, 4 - std::floor(std::log10(std::fabs(v))));
			return static_cast<float>(std::round(v * d) / d);
		}
	} // namespace

	const char* toString(GizmoMode m)
	{
		return m == GizmoMode::Move ? "move" : m == GizmoMode::Rotate ? "rotate" : "scale";
	}
	const char* toString(GizmoSpace s) { return s == GizmoSpace::World ? "world" : "local"; }
	const char* toString(GizmoPart p)
	{
		static const char* names[] = { "", "x", "y", "z", "yz", "zx", "xy", "all" };
		return names[static_cast<int>(p)];
	}
	std::optional<GizmoMode> gizmoModeFrom(const std::string& s)
	{
		for (GizmoMode m : { GizmoMode::Move, GizmoMode::Rotate, GizmoMode::Scale }) {
			if (s == toString(m)) {
				return m;
			}
		}
		return std::nullopt;
	}
	std::optional<GizmoSpace> gizmoSpaceFrom(const std::string& s)
	{
		for (GizmoSpace m : { GizmoSpace::World, GizmoSpace::Local }) {
			if (s == toString(m)) {
				return m;
			}
		}
		return std::nullopt;
	}

	// ---- 画面とワールド ----
	GizmoView GizmoView::from(const OrbitCamera& camera, uint32_t w, uint32_t h, float pixel)
	{
		GizmoView v;
		v.width      = static_cast<float>(std::max(1u, w));
		v.height     = static_cast<float>(std::max(1u, h));
		v.viewProj   = camera.projection(v.width / v.height) * camera.view();
		v.inverse    = Mat4::inverse(v.viewProj);
		v.eye        = camera.eye();
		v.forward    = camera.forward();
		v.tanHalfFov = std::tan(camera.fovY() * 0.5f);
		v.pixel      = pixel > 0 ? pixel : 1.0f;
		return v;
	}

	Float3 GizmoView::ray(float x, float y) const
	{
		const float nx = x / width * 2 - 1, ny = 1 - y / height * 2;
		float r[4];
		for (int row = 0; row < 4; ++row) {
			r[row] = inverse.at(row, 0) * nx + inverse.at(row, 1) * ny + inverse.at(row, 2) * 0.5f + inverse.at(row, 3);
		}
		return normalize(Float3{ r[0] / r[3], r[1] / r[3], r[2] / r[3] } - eye);
	}

	bool GizmoView::project(Float3 p, float& x, float& y) const
	{
		float r[4];
		for (int row = 0; row < 4; ++row) {
			r[row] = viewProj.at(row, 0) * p.x + viewProj.at(row, 1) * p.y + viewProj.at(row, 2) * p.z + viewProj.at(row, 3);
		}
		if (r[3] < 1e-3f) {
			return false;
		}
		x = (r[0] / r[3] * 0.5f + 0.5f) * width;
		y = (0.5f - r[1] / r[3] * 0.5f) * height;
		return true;
	}

	float GizmoView::unitsPerPixel(Float3 p) const
	{
		return 2 * std::max(0.01f, dot(p - eye, forward)) * tanHalfFov / height;
	}

	// ---- 回転 ----
	Rot3 rotationFromEuler(const std::array<float, 3>& d)
	{
		const float k = k_Pi / 180;
		return multiply(axisAngle({ 0, 0, 1 }, d[2] * k), multiply(axisAngle({ 0, 1, 0 }, d[1] * k), axisAngle({ 1, 0, 0 }, d[0] * k)));
	}

	std::array<float, 3> eulerFromRotation(const Rot3& r, const std::array<float, 3>& near)
	{
		const float k = 180 / k_Pi;
		const float sy = std::clamp(-r[6], -1.0f, 1.0f);
		std::array<float, 3> a {};
		if (std::fabs(sy) > 0.99999f) {
			// Y が ±90 度: X と Z は同じ回転になるので、Z を今の値に保つ
			const float s = sy > 0 ? 1.0f : -1.0f;
			const float both = std::atan2(s * r[1], s * r[2]) * k;   // X - s * Z
			a = { both + s * near[2], s * 90, near[2] };
		} else {
			a = { std::atan2(r[7], r[8]) * k, std::asin(sy) * k, std::atan2(r[3], r[0]) * k };
		}
		// 同じ回転の別の表し方 (X + 180, 180 - Y, Z + 180) と、360 度の回り込みから、今の値に近いものを選ぶ
		auto closest = [&](std::array<float, 3> e, float& cost) {
			cost = 0;
			for (int i = 0; i < 3; ++i) {
				e[i] += 360 * std::round((near[i] - e[i]) / 360);
				cost += std::fabs(e[i] - near[i]);
			}
			return e;
		};
		float ca = 0, cb = 0;
		const auto ea = closest(a, ca);
		const auto eb = closest({ a[0] + 180, 180 - a[1], a[2] + 180 }, cb);
		return cb < ca - 1e-3f ? eb : ea;
	}

	// ---- 形 ----
	Matrix parentMatrix(const SceneDesc& scene, const SceneObject& o)
	{
		if (!o.parent.empty()) {
			const std::vector<Matrix> world = worldMatrices(scene);
			for (size_t i = 0; i < scene.objects.size(); ++i) {
				if (scene.objects[i].id == o.parent) {
					return world[i];
				}
			}
		}
		Matrix id {};
		id[0] = id[5] = id[10] = id[15] = 1;
		return id;
	}

	GizmoFrame gizmoFrame(const SceneObject& o, const Matrix& parent, const GizmoSettings& s, const GizmoView& v)
	{
		GizmoFrame f;
		const auto c = transformPoint(parent, o.position);
		f.origin = { c[0], c[1], c[2] };
		f.size   = k_Length * v.pixel * v.unitsPerPixel(f.origin);
		const Float3 world[3] = { { 1, 0, 0 }, { 0, 1, 0 }, { 0, 0, 1 } };
		const Rot3   r = rotationFromEuler(o.rotation);
		for (int i = 0; i < 3; ++i) {
			f.axes[i] = world[i];
			if (s.space == GizmoSpace::World && s.mode != GizmoMode::Scale) {
				continue;
			}
			// 物体の軸: 親 × 回転 の列 (拡大の符号では裏返さない)
			const float a[3] = { r[i], r[3 + i], r[6 + i] };
			const Float3 w = Float3{ parent[0], parent[1], parent[2] } * a[0] + Float3{ parent[4], parent[5], parent[6] } * a[1] +
			                 Float3{ parent[8], parent[9], parent[10] } * a[2];
			if (dot(w, w) > 1e-20f) {
				f.axes[i] = normalize(w);
			}
		}
		return f;
	}

	std::vector<GizmoShape> buildGizmo(const GizmoFrame& f, GizmoMode mode, const GizmoView& v, GizmoPart hot)
	{
		std::vector<GizmoShape> out;
		float ox = 0, oy = 0;
		if (dot(f.origin - v.eye, v.forward) < 0.1f || !v.project(f.origin, ox, oy)) {
			return out;
		}
		const Float3 toEye = normalize(v.eye - f.origin);
		auto color = [&](GizmoPart p, uint32_t c) { return p == hot ? (k_Hot & 0x00FFFFFFu) | (c & 0xFF000000u) : c; };

		if (mode == GizmoMode::Rotate) {
			for (int i = 0; i < 3; ++i) {
				GizmoShape front { axisPart(i), {} }, back;
				Float3 u, w;
				basis(f.axes[i], u, w);
				const float r = f.size * 0.9f;
				Float3 prev = u;
				for (int k = 1; k <= k_RingSteps; ++k) {
					const float  a = 2 * k_Pi * k / k_RingSteps;
					const Float3 d = u * std::cos(a) + w * std::sin(a);
					// 手前の半分だけ掴める。裏側は薄く描く
					const bool facing = dot(normalize(d + prev), toEye) > -0.05f;
					addLine(facing ? front.prims : back.prims, v, f.origin + prev * r, f.origin + d * r, facing ? 1.5f : 1.0f,
					        facing ? color(front.part, k_AxisColor[i]) : withAlpha(k_AxisColor[i], 70));
					prev = d;
				}
				out.push_back(std::move(back));
				out.push_back(std::move(front));
			}
			return out;
		}

		// 2 方向の四角 (移動)。真横から見ているものは出さない
		if (mode == GizmoMode::Move) {
			for (int i = 0; i < 3; ++i) {
				if (std::fabs(dot(toEye, f.axes[i])) < 0.2f) {
					continue;
				}
				GizmoShape s { planePart(i), {} };
				const Float3 a = f.axes[(i + 1) % 3] * f.size, b = f.axes[(i + 2) % 3] * f.size;
				const float  lo = 0.28f, hi = 0.48f;
				const Float3 q[4] = { f.origin + a * lo + b * lo, f.origin + a * hi + b * lo, f.origin + a * hi + b * hi, f.origin + a * lo + b * hi };
				float x[4], y[4];
				bool  ok = true;
				for (int k = 0; k < 4; ++k) {
					ok = v.project(q[k], x[k], y[k]) && ok;
				}
				if (!ok) {
					continue;
				}
				const uint32_t fill = color(s.part, withAlpha(k_AxisColor[i], s.part == hot ? 190 : 110));
				addTriangle(s.prims, x[0], y[0], x[1], y[1], x[2], y[2], fill);
				addTriangle(s.prims, x[0], y[0], x[2], y[2], x[3], y[3], fill);
				out.push_back(std::move(s));
			}
		}

		for (int i = 0; i < 3; ++i) {
			GizmoShape s { axisPart(i), {} };
			const uint32_t c = color(s.part, k_AxisColor[i]);
			const Float3   tip = f.origin + f.axes[i] * f.size;
			float tx = 0, ty = 0;
			if (!v.project(tip, tx, ty)) {
				continue;
			}
			// 画面の奥 (手前) を向いた軸は点に見えて動かせないので出さない
			const float len = std::hypot(tx - ox, ty - oy);
			if (len < 12 * v.pixel) {
				continue;
			}
			const float dx = (tx - ox) / len, dy = (ty - oy) / len;
			const float from = std::min(10 * v.pixel / len, 0.5f);   // 中心のすぐ近くでは、どの軸か選べないので空ける
			if (mode == GizmoMode::Move) {
				const float head = std::min(15 * v.pixel, len * 0.5f), wing = 5.5f * v.pixel;
				addLine(s.prims, v, f.origin + f.axes[i] * (f.size * from), f.origin + f.axes[i] * (f.size * (1 - head / len)), 1.5f, c);
				const float bx = tx - dx * head, by = ty - dy * head;
				addTriangle(s.prims, tx, ty, bx - dy * wing, by + dx * wing, bx + dy * wing, by - dx * wing, c);
			} else {
				addLine(s.prims, v, f.origin + f.axes[i] * (f.size * from), tip, 1.5f, c);
				addSquare(s.prims, tx, ty, 5 * v.pixel, c);
			}
			out.push_back(std::move(s));
		}
		if (mode == GizmoMode::Scale) {
			GizmoShape s { GizmoPart::All, {} };
			addSquare(s.prims, ox, oy, 6 * v.pixel, color(s.part, k_Gray));
			out.push_back(std::move(s));
		}
		return out;
	}

	GizmoPart hitGizmo(const std::vector<GizmoShape>& shapes, float x, float y, float pixel)
	{
		GizmoPart best  = GizmoPart::None;
		float     bestD = 6 * pixel;
		for (const GizmoShape& s : shapes) {
			if (s.part == GizmoPart::None) {
				continue;
			}
			for (const GizmoPrim& p : s.prims) {
				if (const float d = primDistance(p, x, y); d < bestD || (d == bestD && s.part == GizmoPart::All)) {
					bestD = d;
					best  = s.part;
				}
			}
		}
		return best;
	}

	GizmoShape buildLightShape(const GizmoLight& l, const GizmoView& v)
	{
		GizmoShape s;
		const Float3 d = normalize(l.direction);
		Float3 u, w;
		basis(d, u, w);
		if (l.shape == "directional") {
			const float  px  = v.pixel * v.unitsPerPixel(l.position);
			const Float3 tip = l.position + d * (110 * px);
			addCircle(s.prims, v, l.position, d, 16 * px, 1.0f, k_Light);
			for (const Float3& o : { u, u * -1.0f, w, w * -1.0f }) {
				addLine(s.prims, v, l.position + o * (16 * px), l.position + o * (16 * px) + d * (70 * px), 1.0f, k_Light);
			}
			addLine(s.prims, v, l.position, tip, 1.5f, k_Light);
			for (const Float3& o : { u, u * -1.0f, w, w * -1.0f }) {
				addLine(s.prims, v, tip, tip - d * (14 * px) + o * (6 * px), 1.5f, k_Light);
			}
		} else if (l.shape == "point" && l.range > 0) {
			for (const Float3& n : { Float3{ 1, 0, 0 }, Float3{ 0, 1, 0 }, Float3{ 0, 0, 1 } }) {
				addCircle(s.prims, v, l.position, n, l.range, 1.0f, k_Light);
			}
		} else if (l.shape == "spot" && l.range > 0) {
			const float k = k_Pi / 180;
			// 届く範囲は光源からの距離なので、円は球の上 (range * cos, range * sin) に置く
			auto cone = [&](float deg, uint32_t color, bool sides) {
				const float  a = std::clamp(deg, 0.0f, 89.0f) * k;
				const Float3 c = l.position + d * (l.range * std::cos(a));
				const float  r = l.range * std::sin(a);
				addCircle(s.prims, v, c, d, r, 1.0f, color);
				if (sides) {
					for (const Float3& o : { u, u * -1.0f, w, w * -1.0f }) {
						addLine(s.prims, v, l.position, c + o * r, 1.0f, color);
					}
				}
			};
			cone(l.outer, k_Light, true);
			if (l.inner > 0 && l.inner < l.outer) {
				cone(l.inner, withAlpha(k_Light, 90), false);
			}
		}
		return s;
	}

	// ---- ドラッグ ----
	// 光線に一番近い、軸 (原点を通る) の上の位置
	bool GizmoDrag::axisParam(const GizmoView& v, float x, float y, Float3 axis, float& t) const
	{
		const Float3 d = v.ray(x, y), w = m_frame.origin - v.eye;
		const float  b = dot(axis, d), k = 1 - b * b;
		if (k < 1e-4f) {
			return false;
		}
		const float aw = dot(axis, w), dw = dot(d, w);
		const float s = (dw - b * aw) / k;   // 光線の上の位置 (カメラの前だけ)
		if (s <= 0) {
			return false;
		}
		t = (b * dw - aw) / k;
		return std::isfinite(t);
	}

	bool GizmoDrag::planePoint(const GizmoView& v, float x, float y, Float3 n, Float3& p) const
	{
		const Float3 d = v.ray(x, y);
		const float  k = dot(d, n);
		if (std::fabs(k) < 0.02f) {
			return false;
		}
		const float s = dot(m_frame.origin - v.eye, n) / k;
		if (s <= 0) {
			return false;
		}
		p = v.eye + d * s;
		return true;
	}

	void GizmoDrag::begin(GizmoPart part, const GizmoSettings& s, const GizmoFrame& f, const GizmoView& v, float x, float y,
	                      const SceneObject& o, const Matrix& parent)
	{
		m_part   = part;
		m_mode   = s.mode;
		m_frame  = f;
		m_start  = o;
		m_parent = parent;
		m_x = x;
		m_y = y;
		m_t = 0;
		m_p = f.origin;
		m_angle   = 0;
		m_tangent = false;
		const int axis = axisOf(part), normal = normalOf(part);
		if (m_mode == GizmoMode::Rotate) {
			if (axis < 0) {
				return m_part = GizmoPart::None, void();
			}
			const Float3 n = f.axes[axis];
			m_tangent = std::fabs(dot(normalize(v.eye - f.origin), n)) < 0.25f || !planePoint(v, x, y, n, m_p);
			if (m_tangent) {
				// 掴んだところに一番近い、手前の輪の点での、輪の向き
				Float3 u, w, at = {};
				basis(n, u, w);
				float best = std::numeric_limits<float>::max();
				const Float3 toEye = normalize(v.eye - f.origin);
				for (int k = 0; k < 256; ++k) {
					const float  a = 2 * k_Pi * k / 256;
					const Float3 d = u * std::cos(a) + w * std::sin(a);
					float px = 0, py = 0;
					if (dot(d, toEye) < 0 || !v.project(f.origin + d * (f.size * 0.9f), px, py)) {
						continue;
					}
					if (const float dist = std::hypot(px - x, py - y); dist < best) {
						best = dist;
						at   = d;
					}
				}
				const float  e = 0.01f;
				const Float3 p = f.origin + at * (f.size * 0.9f);
				const Float3 q = p + cross(n, at) * (f.size * 0.9f * e);
				float px = 0, py = 0, qx = 0, qy = 0;
				if (!v.project(p, px, py) || !v.project(q, qx, qy) || std::hypot(qx - px, qy - py) < 1e-4f) {
					return m_part = GizmoPart::None, void();
				}
				const float len = std::hypot(qx - px, qy - py);
				m_tx = (qx - px) / len;
				m_ty = (qy - py) / len;
				m_pixelsPerRadian = std::max(1.0f, len / e);
			}
		} else if (axis >= 0) {
			if (!axisParam(v, x, y, f.axes[axis], m_t) || (m_mode == GizmoMode::Scale && std::fabs(m_t) < f.size * 0.05f)) {
				m_part = GizmoPart::None;
			}
		} else if (normal >= 0 && !planePoint(v, x, y, f.axes[normal], m_p)) {
			m_part = GizmoPart::None;
		}
	}

	bool GizmoDrag::update(const GizmoView& v, float x, float y, bool snap, SceneObject& out)
	{
		if (!active()) {
			return false;
		}
		const int axis = axisOf(m_part), normal = normalOf(m_part);

		if (m_mode == GizmoMode::Move) {
			Float3 delta;
			if (axis >= 0) {
				float t = 0;
				if (!axisParam(v, x, y, m_frame.axes[axis], t)) {
					return false;
				}
				t -= m_t;
				delta = m_frame.axes[axis] * (snap ? roundTo(t, 0.5f) : t);
			} else {
				Float3 p;
				if (normal < 0 || !planePoint(v, x, y, m_frame.axes[normal], p)) {
					return false;
				}
				for (int k = 1; k <= 2; ++k) {
					const Float3 a = m_frame.axes[(normal + k) % 3];
					const float  t = dot(p - m_p, a);
					delta = delta + a * (snap ? roundTo(t, 0.5f) : t);
				}
			}
			// ワールドの動きを、親の座標に直す
			Mat4 parent;
			std::copy(m_parent.begin(), m_parent.end(), parent.m);
			const Mat4 inv = Mat4::inverse(parent);
			for (int r = 0; r < 3; ++r) {
				const float d = inv.at(r, 0) * delta.x + inv.at(r, 1) * delta.y + inv.at(r, 2) * delta.z;
				const float p = m_start.position[r] + d;
				if (!std::isfinite(p) || std::fabs(p) > 1e6f) {
					return false;
				}
				// 動かしていない成分は、元の値のまま (端数を丸めない)
				out.position[r] = std::fabs(d) < 1e-6f ? m_start.position[r] : tidy(p, 1e4);
			}
			return true;
		}

		if (m_mode == GizmoMode::Rotate) {
			const Float3 n = m_frame.axes[axis];
			if (m_tangent) {
				m_angle = ((x - m_x) * m_tx + (y - m_y) * m_ty) / m_pixelsPerRadian;
			} else {
				Float3 p;
				if (!planePoint(v, x, y, n, p)) {
					return false;
				}
				const Float3 a = m_p - m_frame.origin, b = p - m_frame.origin;
				if (dot(b, b) < 1e-12f || dot(a, a) < 1e-12f) {
					return false;
				}
				const float now = std::atan2(dot(cross(a, b), n), dot(a, b));
				m_angle = now + 2 * k_Pi * std::round((m_angle - now) / (2 * k_Pi));   // 180 度を越えても続ける
			}
			const float angle = snap ? roundTo(m_angle, 15 * k_Pi / 180) : m_angle;
			if (std::fabs(angle) < 1e-6f) {
				out.rotation = m_start.rotation;
				return true;
			}
			// ワールドの軸を親の座標に直して、今の回転の前に掛ける (親が鏡映なら回る向きが逆になる)
			Float3 c[3];
			float  det = 1;
			orthonormal(m_parent, c, det);
			const Float3 local = normalize({ dot(n, c[0]), dot(n, c[1]), dot(n, c[2]) });
			const Rot3   r = multiply(axisAngle(local, angle * det), rotationFromEuler(m_start.rotation));
			const auto   e = eulerFromRotation(r, out.rotation);
			for (int i = 0; i < 3; ++i) {
				out.rotation[i] = tidy(e[i], 1e3);
			}
			return true;
		}

		// 拡大
		float factor = 1;
		if (axis >= 0) {
			float t = 0;
			if (!axisParam(v, x, y, m_frame.axes[axis], t)) {
				return false;
			}
			factor = t / m_t;
		} else {
			factor = std::exp(((x - m_x) - (y - m_y)) / (120 * v.pixel));   // 右上で大きく、左下で小さく
		}
		if (!std::isfinite(factor)) {
			return false;
		}
		for (int i = 0; i < 3; ++i) {
			out.scale[i] = m_start.scale[i];
			if (axis >= 0 && i != axis) {
				continue;
			}
			// 裏返さない (0 以下にしない)。刻みは、1 方向ならその大きさ、全体なら倍率にかける (形を保つ)
			float s = m_start.scale[i];
			if (axis >= 0) {
				s = std::fabs(s) * std::max(factor, 0.0f);
				if (snap) { s = std::max(roundTo(s, 0.1f), 0.1f); }
				s = std::copysign(std::max(s, k_MinScale), m_start.scale[i]);
			} else {
				s *= snap ? std::max(roundTo(factor, 0.1f), 0.1f) : factor;
			}
			out.scale[i] = tidyScale(std::clamp(s, -1e6f, 1e6f));
		}
		return true;
	}
} // namespace Studio
