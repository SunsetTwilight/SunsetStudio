#pragma once
// ============================================================
//  editor/src/render/ViewportGizmo.h
//
//  選んでいる物体を動かすギズモの状態 (種類と軸、カーソルの下、掴んでいる間)。形と計算は services/Gizmo、描くのは GizmoOverlay。
//  どの物体に出すかは ViewportRenderer が決めて、Target で渡す。
//
//  描画スレッドだけが使う。
// ============================================================

#include "GizmoOverlay.h"
#include "OrbitCamera.h"
#include "services/LightTypes.h"
#include "services/Scene.h"

#include "gfx/core/GraphicsEngine.h"
#include "services/Text.h"

#include <string>
#include <vector>

namespace Studio
{
	class ViewportGizmo
	{
	public:
		// ギズモを出す物体。object が nullptr なら出さない
		struct Target
		{
			const SceneDesc*    scene     = nullptr;
			const SceneObject*  object    = nullptr;
			Matrix              world {};
			const LightTypeDef* lightType = nullptr;   // ライトなら、その種類 (範囲を描く)
		};

		bool init(GraphicsEngine& engine, Text& error);
		void shutdown(GraphicsEngine& engine);
		bool ok() const { return m_ok; }

		// 掴んでいる間は変えない
		void          set(const GizmoSettings& s);
		GizmoSettings settings() const { return m_settings; }
		bool          dragging() const { return m_drag.active(); }

		// カーソルの下を明るくする (x < 0 なら外)
		void hover(const Target& target, const GizmoView& v, float x, float y);
		// 掴めるところなら始めて true
		bool begin(const Target& target, const GizmoView& v, float x, float y);
		// scene の中の掴んでいる物体を動かす。変わったら true
		bool move(SceneDesc& scene, const GizmoView& v, float x, float y, bool snap);
		// 終わる。cancel なら scene の中の物体を始める前に戻す。動かした物体 (いなければ nullptr) を返す
		const SceneObject* end(SceneDesc& scene, bool cancel);
		// 掴めるところの画面の位置 (テスト用): { "x": [px, py], … }
		Json handles(const Target& target, const GizmoView& v) const;

		void record(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height,
		            const OrbitCamera& camera, const Target& target);

	private:
		std::vector<GizmoShape> shapes(const Target& target, const GizmoView& v, GizmoPart hot) const;   // 出さないときは空

		GizmoOverlay  m_overlay;
		bool          m_ok = false;
		GizmoSettings m_settings;
		GizmoDrag     m_drag;
		GizmoPart     m_hot   = GizmoPart::None;
		float         m_pixel = 1;   // 画面の拡大率 (hover で覚える)
	};
} // namespace Studio
