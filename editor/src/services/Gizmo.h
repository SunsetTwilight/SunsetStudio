#pragma once
// ============================================================
//  editor/src/services/Gizmo.h
//
//  ビューポートのギズモ (選んだ物体を掴んで動かす矢印など) の形、掴む判定、ドラッグの計算。
//  GPU もウィンドウも使わないので単体テストできる。
//
//  形は画面の座標 (ピクセル、左上が原点) の線と三角形で作る。描くもの (render/GizmoOverlay) と、
//  マウスの下にあるかの判定 (hitGizmo) が同じ形を使うので、見えているところがそのまま掴める。
//  大きさは画面の上で一定。
//
//    移動   矢印 = 1 方向、四角 = 2 方向      (世界の軸 / 物体の軸)
//    回転   輪                                (世界の軸 / 物体の軸)
//    拡大   先が四角の棒 = 1 方向、中央 = 全体 (いつも物体の軸)
//
//  ドラッグは始めたときの値から計算する (少しずつ足さないので、誤差がたまらず、刻みもずれない)。
// ============================================================

#include "render/OrbitCamera.h"
#include "services/Scene.h"

#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace Studio
{
	enum class GizmoMode { Move, Rotate, Scale };
	enum class GizmoSpace { World, Local };
	// Yz / Zx / Xy は四角 (その 2 軸の面)、All は中央 (全体の拡大)
	enum class GizmoPart { None, X, Y, Z, Yz, Zx, Xy, All };

	const char* toString(GizmoMode m);
	const char* toString(GizmoSpace s);
	const char* toString(GizmoPart p);
	std::optional<GizmoMode>  gizmoModeFrom(const std::string& s);
	std::optional<GizmoSpace> gizmoSpaceFrom(const std::string& s);

	struct GizmoSettings
	{
		GizmoMode  mode  = GizmoMode::Move;
		GizmoSpace space = GizmoSpace::World;
	};

	// カメラと画面。pixel は「ピクセル」の倍率 (高 DPI の画面で大きくする)
	struct GizmoView
	{
		Mat4   viewProj, inverse;
		Float3 eye, forward;
		float  tanHalfFov = 0.4f;
		float  width = 1, height = 1, pixel = 1;

		static GizmoView from(const OrbitCamera& camera, uint32_t width, uint32_t height, float pixel);
		Float3 ray(float x, float y) const;                      // 画面の点を通る光線の向き (正規化。始点は eye)
		bool   project(Float3 p, float& x, float& y) const;      // カメラの後ろなら false
		float  unitsPerPixel(Float3 p) const;                    // p の深さで、1 ピクセルのワールドの長さ
	};

	// 線 (a → b) か三角形 (a, b, c)。half は線の太さの半分 (負なら三角形)。色は 0xAABBGGRR
	struct GizmoPrim
	{
		float    ax = 0, ay = 0, bx = 0, by = 0, cx = 0, cy = 0;
		float    half = 1;
		uint32_t color = 0;
	};
	struct GizmoShape
	{
		GizmoPart              part = GizmoPart::None;   // None は掴めない (輪の裏側など)
		std::vector<GizmoPrim> prims;
	};

	// 物体の位置に置いたギズモ
	struct GizmoFrame
	{
		Float3 origin;
		Float3 axes[3];      // 使う軸 (ワールド、正規化)
		float  size = 1;     // 矢印の長さ (ワールド)
	};
	// parent は親のワールドの行列 (なければ単位行列)
	GizmoFrame gizmoFrame(const SceneObject& o, const Matrix& parent, const GizmoSettings& s, const GizmoView& v);
	// hot は明るく描く部分 (カーソルの下か、ドラッグ中)
	std::vector<GizmoShape> buildGizmo(const GizmoFrame& f, GizmoMode mode, const GizmoView& v, GizmoPart hot = GizmoPart::None);
	GizmoPart hitGizmo(const std::vector<GizmoShape>& shapes, float x, float y, float pixel);

	// ライトの範囲の形 (掴めない): 平行光源 = 向きの矢印、ポイント = 届く範囲の球、スポット = 円錐
	struct GizmoLight
	{
		std::string shape;                       // "directional" / "point" / "spot"
		Float3      position, direction;
		float       range = 0, inner = 0, outer = 0;   // m、度
	};
	GizmoShape buildLightShape(const GizmoLight& l, const GizmoView& v);

	// 親のワールドの行列 (なければ単位行列)
	Matrix parentMatrix(const SceneDesc& scene, const SceneObject& o);

	class GizmoDrag
	{
	public:
		bool      active() const { return m_part != GizmoPart::None; }
		GizmoPart part() const { return m_part; }
		const SceneObject& original() const { return m_start; }

		void begin(GizmoPart part, const GizmoSettings& s, const GizmoFrame& f, const GizmoView& v, float x, float y,
		           const SceneObject& o, const Matrix& parent);
		// マウスの位置から、物体の位置 / 回転 / 大きさを決める。snap は決まった幅 (移動 0.5、回転 15 度、拡大 0.1)。
		// 決められないとき (軸の消失点を越えたなど) は false で、out は変えない
		bool update(const GizmoView& v, float x, float y, bool snap, SceneObject& out);
		void end() { m_part = GizmoPart::None; }

	private:
		bool axisParam(const GizmoView& v, float x, float y, Float3 axis, float& t) const;
		bool planePoint(const GizmoView& v, float x, float y, Float3 normal, Float3& p) const;

		GizmoPart   m_part = GizmoPart::None;
		GizmoMode   m_mode = GizmoMode::Move;
		GizmoFrame  m_frame;
		SceneObject m_start;
		Matrix      m_parent {};
		float       m_x = 0, m_y = 0;          // 押した位置
		float       m_t = 0;                   // 軸の上の、押した位置
		Float3      m_p;                       // 面の上の、押した位置
		// 回転: 面の上の角度 (足し込む)。輪をほぼ真横から見ているときは、画面での輪の向きに沿って動かす
		bool        m_tangent = false;
		float       m_tx = 0, m_ty = 0, m_pixelsPerRadian = 1;
		float       m_angle = 0;
	};

	// 回転の行列 (3x3、行優先) ⇔ オイラー角 (度、X → Y → Z の順)。near に近い方の表し方を選ぶ
	using Rot3 = std::array<float, 9>;
	Rot3 rotationFromEuler(const std::array<float, 3>& degrees);
	std::array<float, 3> eulerFromRotation(const Rot3& r, const std::array<float, 3>& near);
} // namespace Studio
