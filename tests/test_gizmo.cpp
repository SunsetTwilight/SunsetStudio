// ============================================================
//  ギズモ (形、掴む判定、ドラッグの計算) の単体テスト (GPU / webview 不要)
// ============================================================
#include <doctest/doctest.h>
#include "services/Gizmo.h"

#include <algorithm>
#include <cmath>

using namespace Studio;

namespace
{
	constexpr uint32_t W = 1280, H = 720;

	GizmoView view(float pixel = 1) { return GizmoView::from(OrbitCamera{}, W, H, pixel); }

	SceneObject cube(std::array<float, 3> p = { 0, 1, 0 })
	{
		SceneObject o;
		o.id = "a";
		o.position = p;
		return o;
	}
	Matrix identity()
	{
		Matrix m {};
		m[0] = m[5] = m[10] = m[15] = 1;
		return m;
	}
	struct Pt { float x = 0, y = 0; };
	Pt at(const GizmoView& v, Float3 p)
	{
		Pt r;
		REQUIRE(v.project(p, r.x, r.y));
		return r;
	}
	Float3 worldPos(const SceneObject& o, const Matrix& parent)
	{
		const auto p = transformPoint(parent, o.position);
		return { p[0], p[1], p[2] };
	}
	// 親 × 回転 (ワールドでの物体の軸)
	std::array<Float3, 3> worldAxes(const SceneObject& o, const Matrix& parent)
	{
		GizmoSettings s;
		s.space = GizmoSpace::Local;
		const GizmoFrame f = gizmoFrame(o, parent, s, view());
		return { f.axes[0], f.axes[1], f.axes[2] };
	}
	bool near3(Float3 a, Float3 b, float e = 1e-3f)
	{
		return std::fabs(a.x - b.x) < e && std::fabs(a.y - b.y) < e && std::fabs(a.z - b.z) < e;
	}
} // namespace

TEST_CASE("gizmo: 画面の点とワールドの点が行き来できる")
{
	const GizmoView v = view();
	const Float3 p { 1.5f, 2, -0.7f };
	const Pt s = at(v, p);
	const Float3 d = v.ray(s.x, s.y);
	CHECK(near3(v.eye + d * dot(p - v.eye, d), p, 5e-3f));
	// 1 ピクセルの長さ
	const Float3 right = normalize(cross(v.forward, { 0, 1, 0 }));
	const Pt t = at(v, p + right * (100 * v.unitsPerPixel(p)));
	CHECK(std::hypot(t.x - s.x, t.y - s.y) == doctest::Approx(100).epsilon(0.02));
}

TEST_CASE("gizmo: 見えている矢印、四角、輪、中央が掴める")
{
	const GizmoView v = view();
	for (GizmoMode mode : { GizmoMode::Move, GizmoMode::Rotate, GizmoMode::Scale }) {
		GizmoSettings s;
		s.mode = mode;
		const GizmoFrame f = gizmoFrame(cube(), identity(), s, v);
		const auto shapes = buildGizmo(f, mode, v);
		for (int i = 0; i < 3; ++i) {
			const GizmoPart want = static_cast<GizmoPart>(1 + i);
			if (mode == GizmoMode::Rotate) {
				// 手前の半分の、ほかの輪と重ならないところ
				const Float3 e = normalize(v.eye - f.origin);
				const Float3 d = normalize(e - f.axes[i] * dot(e, f.axes[i]));
				const Pt p = at(v, f.origin + d * (f.size * 0.9f));
				CHECK((hitGizmo(shapes, p.x, p.y, 1) == want));
				const Pt q = at(v, f.origin - d * (f.size * 0.9f));   // 裏側は、この輪としては掴めない
				CHECK((hitGizmo(shapes, q.x, q.y, 1) != want));
			} else {
				const Pt p = at(v, f.origin + f.axes[i] * (f.size * 0.8f));
				CHECK((hitGizmo(shapes, p.x, p.y, 1) == want));
			}
			if (mode == GizmoMode::Move) {
				const Float3 c = (f.axes[(i + 1) % 3] + f.axes[(i + 2) % 3]) * (f.size * 0.38f);
				const Pt p = at(v, f.origin + c);
				CHECK((hitGizmo(shapes, p.x, p.y, 1) == static_cast<GizmoPart>(static_cast<int>(GizmoPart::Yz) + i)));
			}
		}
		const Pt o = at(v, f.origin);
		CHECK((hitGizmo(shapes, o.x, o.y, 1) == (mode == GizmoMode::Scale ? GizmoPart::All : GizmoPart::None)));
		CHECK((hitGizmo(shapes, o.x + 300, o.y, 1) == GizmoPart::None));
	}
}

TEST_CASE("gizmo: 画面の上の大きさは、距離と DPI だけで決まる")
{
	const GizmoView v = view(), v2 = view(2);
	auto pixels = [](const GizmoView& vv, Float3 p) {
		SceneObject o = cube({ p.x, p.y, p.z });
		const GizmoFrame f = gizmoFrame(o, identity(), {}, vv);
		return f.size / vv.unitsPerPixel(f.origin);
	};
	CHECK(pixels(v, { 0, 0, 0 }) == doctest::Approx(90));
	CHECK(pixels(v, { -20, 0, -20 }) == doctest::Approx(90));
	CHECK(pixels(v2, { 0, 0, 0 }) == doctest::Approx(180));
	// カメラの後ろにあれば出ない
	const Float3 behind = v.eye - v.forward * 5;
	CHECK(buildGizmo(gizmoFrame(cube({ behind.x, behind.y, behind.z }), identity(), {}, v), GizmoMode::Move, v).empty());
}

TEST_CASE("gizmo: 矢印と四角で動かすと、マウスの下についてくる")
{
	const GizmoView v = view();
	const SceneObject o = cube({ 1, 1, 0.5f });
	const GizmoFrame f = gizmoFrame(o, identity(), {}, v);
	const Float3 grab = f.origin + f.axes[0] * (f.size * 0.7f);
	Pt a = at(v, grab), b = at(v, grab + Float3{ 2.3f, 0, 0 });
	GizmoDrag drag;
	drag.begin(GizmoPart::X, {}, f, v, a.x, a.y, o, identity());
	REQUIRE(drag.active());
	SceneObject out = o;
	REQUIRE(drag.update(v, a.x, a.y, false, out));
	CHECK((out.position == o.position));
	REQUIRE(drag.update(v, b.x, b.y, false, out));
	CHECK(out.position[0] == doctest::Approx(3.3f).epsilon(0.002));
	CHECK(out.position[1] == 1);
	CHECK(out.position[2] == 0.5f);
	REQUIRE(drag.update(v, b.x, b.y, true, out));   // 刻み 0.5
	CHECK(out.position[0] == doctest::Approx(3.5f));

	// XY の四角
	const Float3 c = f.origin + (f.axes[0] + f.axes[1]) * (f.size * 0.38f);
	a = at(v, c);
	b = at(v, c + Float3{ -1.2f, 0.8f, 0 });
	drag.begin(GizmoPart::Xy, {}, f, v, a.x, a.y, o, identity());
	REQUIRE(drag.update(v, b.x, b.y, false, out));
	CHECK(out.position[0] == doctest::Approx(-0.2f).epsilon(0.01));
	CHECK(out.position[1] == doctest::Approx(1.8f).epsilon(0.01));
	CHECK(out.position[2] == 0.5f);
}

TEST_CASE("gizmo: 回って拡大した親の中でも、ワールドの軸に沿って動く")
{
	const GizmoView v = view();
	SceneObject po = cube({ 1, 0, -1 });
	po.rotation = { 20, 50, -10 };
	po.scale    = { 2, 2, 2 };
	const Matrix parent = localMatrix(po);
	SceneObject o = cube({ 0.4f, 0.5f, 0.2f });
	const GizmoFrame f = gizmoFrame(o, parent, {}, v);
	const Float3 before = worldPos(o, parent), grab = f.origin + f.axes[1] * (f.size * 0.7f);
	const Pt a = at(v, grab), b = at(v, grab + Float3{ 0, 1.5f, 0 });
	GizmoDrag drag;
	drag.begin(GizmoPart::Y, {}, f, v, a.x, a.y, o, parent);
	SceneObject out = o;
	REQUIRE(drag.update(v, b.x, b.y, false, out));
	CHECK(near3(worldPos(out, parent), before + Float3{ 0, 1.5f, 0 }, 0.01f));
}

TEST_CASE("gizmo: オイラー角は行列と行き来でき、今の値に近い表し方を選ぶ")
{
	auto same = [](const Rot3& a, const Rot3& b) {
		for (int i = 0; i < 9; ++i) {
			if (std::fabs(a[i] - b[i]) > 2e-3f) {
				return false;
			}
		}
		return true;
	};
	for (float x : { -170.0f, -30.0f, 0.0f, 100.0f }) {
		for (float y : { -90.0f, -120.0f, 0.0f, 45.0f, 90.0f, 200.0f }) {
			for (float z : { -80.0f, 0.0f, 15.0f, 370.0f }) {
				const std::array<float, 3> e { x, y, z };
				const Rot3 r = rotationFromEuler(e);
				CHECK(same(rotationFromEuler(eulerFromRotation(r, { 0, 0, 0 })), r));
				const auto n = eulerFromRotation(r, e);   // 近い値 = 元の値
				for (int i = 0; i < 3; ++i) {
					CHECK(n[i] == doctest::Approx(e[i]).epsilon(0.01));
				}
			}
		}
	}
	// localMatrix (描画に使う行列) と同じ順
	SceneObject o = cube({ 0, 0, 0 });
	o.rotation = { 25, -40, 70 };
	const Matrix m = localMatrix(o);
	const Rot3   r = rotationFromEuler(o.rotation);
	for (int row = 0; row < 3; ++row) {
		for (int col = 0; col < 3; ++col) {
			CHECK(r[row * 3 + col] == doctest::Approx(m[col * 4 + row]).epsilon(0.001));
		}
	}
}

TEST_CASE("gizmo: 輪で、選んだ軸のまわりに回る")
{
	const GizmoView v = view();
	SceneObject po = cube({ 0, 0, 0 });
	po.rotation = { 0, 35, 0 };
	SceneObject mirrored = po;
	mirrored.scale = { -1, 1, 1 };
	for (const Matrix& parent : { identity(), localMatrix(po), localMatrix(mirrored) }) {
		for (GizmoSpace space : { GizmoSpace::World, GizmoSpace::Local }) {
			for (int i = 0; i < 3; ++i) {
				SceneObject o = cube({ 0, 1, 0 });
				o.rotation = { 10, 20, 30 };
				GizmoSettings s;
				s.mode  = GizmoMode::Rotate;
				s.space = space;
				const GizmoFrame f = gizmoFrame(o, parent, s, v);
				const Float3 n = f.axes[i], e = normalize(v.eye - f.origin);
				if (std::fabs(dot(e, n)) < 0.3f) {
					continue;   // 真横からの輪は次のテスト
				}
				const Float3 d = normalize(e - n * dot(e, n)), q = cross(n, d);
				const float  r = f.size * 0.9f, angle = 0.6f;
				const Pt a = at(v, f.origin + d * r), b = at(v, f.origin + d * (r * std::cos(angle)) + q * (r * std::sin(angle)));
				const auto before = worldAxes(o, parent);
				GizmoDrag drag;
				drag.begin(static_cast<GizmoPart>(1 + i), s, f, v, a.x, a.y, o, parent);
				SceneObject out = o;
				REQUIRE(drag.update(v, b.x, b.y, false, out));
				const auto after = worldAxes(out, parent);
				for (int k = 0; k < 3; ++k) {
					const Float3 w = before[k];   // ロドリゲスの式で回した向き
					const Float3 want = w * std::cos(angle) + cross(n, w) * std::sin(angle) + n * (dot(n, w) * (1 - std::cos(angle)));
					CHECK(near3(after[k], want, 0.01f));
				}
			}
		}
	}
}

TEST_CASE("gizmo: 真横から見た輪、180 度を越える回転、15 度の刻み")
{
	const GizmoView v = view();
	SceneObject o = cube();
	GizmoSettings s;
	s.mode = GizmoMode::Rotate;
	GizmoFrame f = gizmoFrame(o, identity(), s, v);
	// Y の輪を 1 周半: 少しずつ動かす
	const Float3 n { 0, 1, 0 }, d = normalize(Float3{ v.eye.x, 0, v.eye.z }), q = cross(n, d);
	auto ring = [&](float a) { return at(v, f.origin + (d * std::cos(a) + q * std::sin(a)) * (f.size * 0.9f)); };
	GizmoDrag drag;
	drag.begin(GizmoPart::Y, s, f, v, ring(0).x, ring(0).y, o, identity());
	SceneObject out = o;
	for (int k = 1; k <= 54; ++k) {
		REQUIRE(drag.update(v, ring(k * 0.17453f).x, ring(k * 0.17453f).y, false, out));
	}
	CHECK(out.rotation[1] == doctest::Approx(540).epsilon(0.01));
	const Pt p = ring(0.7f);   // 40 度 → 45 度
	drag.begin(GizmoPart::Y, s, f, v, ring(0).x, ring(0).y, o, identity());
	out = o;
	REQUIRE(drag.update(v, p.x, p.y, true, out));
	CHECK(out.rotation[1] == doctest::Approx(45).epsilon(0.001));

	// 輪の面を真横から: カメラの右の向きを軸にする
	f.axes[0] = normalize(cross(v.forward, { 0, 1, 0 }));
	const Float3 e = normalize(v.eye - f.origin);
	const Pt g = at(v, f.origin + e * (f.size * 0.9f)), h = at(v, f.origin + (e + cross(f.axes[0], e) * 0.05f) * (f.size * 0.9f));
	drag.begin(GizmoPart::X, s, f, v, g.x, g.y, o, identity());
	REQUIRE(drag.active());
	out = o;
	REQUIRE(drag.update(v, g.x + (h.x - g.x) * 4, g.y + (h.y - g.y) * 4, false, out));
	const auto ax = worldAxes(out, identity());
	const float angle = std::acos(std::clamp((dot(ax[0], { 1, 0, 0 }) + dot(ax[1], { 0, 1, 0 }) + dot(ax[2], { 0, 0, 1 }) - 1) / 2, -1.0f, 1.0f));
	CHECK(angle == doctest::Approx(0.2f).epsilon(0.05));
}

TEST_CASE("gizmo: 拡大は 1 方向と全体、裏返らない")
{
	const GizmoView v = view();
	SceneObject o = cube();
	o.scale = { 2, 1, -3 };
	GizmoSettings s;
	s.mode = GizmoMode::Scale;
	const GizmoFrame f = gizmoFrame(o, identity(), s, v);
	const Pt a = at(v, f.origin + f.axes[0] * f.size), b = at(v, f.origin + f.axes[0] * (f.size * 1.5f)), back = at(v, f.origin - f.axes[0] * f.size);
	GizmoDrag drag;
	drag.begin(GizmoPart::X, s, f, v, a.x, a.y, o, identity());
	SceneObject out = o;
	REQUIRE(drag.update(v, b.x, b.y, false, out));
	CHECK(out.scale[0] == doctest::Approx(3).epsilon(0.005));
	CHECK(out.scale[1] == 1);
	CHECK(out.scale[2] == -3);
	REQUIRE(drag.update(v, back.x, back.y, false, out));
	CHECK(out.scale[0] > 0);
	// 全体: 比率を保つ
	const Pt c = at(v, f.origin);
	drag.begin(GizmoPart::All, s, f, v, c.x, c.y, o, identity());
	REQUIRE(drag.update(v, c.x + 60, c.y - 60, false, out));
	CHECK(out.scale[0] == doctest::Approx(2 * std::exp(1.0f)).epsilon(0.001));
	CHECK(out.scale[2] / out.scale[0] == doctest::Approx(-1.5f).epsilon(0.001));
	REQUIRE(drag.update(v, c.x + 13, c.y, true, out));
	CHECK(out.scale[0] == doctest::Approx(2.2f));
}

TEST_CASE("gizmo: ライトの形")
{
	const GizmoView v = view();
	GizmoLight l;
	l.position  = { 0, 2, 0 };
	l.direction = { 0, -1, 0 };
	l.shape     = "directional";
	CHECK(!buildLightShape(l, v).prims.empty());
	l.shape = "point";
	CHECK(buildLightShape(l, v).prims.empty());   // 範囲がなければ出さない
	l.range = 3;
	CHECK(buildLightShape(l, v).prims.size() == 3 * 64);
	l.shape = "spot";
	l.outer = 30;
	l.inner = 20;
	CHECK(buildLightShape(l, v).prims.size() == 2 * 64 + 4);
	CHECK((buildLightShape(l, v).part == GizmoPart::None));
	// カメラが球の中にあっても壊れない
	l.shape = "point";
	l.range = 100;
	for (const auto& p : buildLightShape(l, v).prims) {
		CHECK(std::isfinite(p.ax + p.ay + p.bx + p.by));
	}
}
