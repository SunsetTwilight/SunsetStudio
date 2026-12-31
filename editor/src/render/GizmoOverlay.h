#pragma once
// ============================================================
//  editor/src/render/GizmoOverlay.h
//
//  ギズモ (services/Gizmo の形) をバックバッファに重ねて描く。グラフの記録のあとに、同じコマンドバッファで描くので、
//  ノードの処理には影響しない。深度は見ない (物体に隠れない)。
//  形は画面の座標の線と三角形の並び。定数バッファに詰め、頂点シェーダーが SV_VertexID から四角 (線) と三角形を作る。
//  線の縁はピクセルシェーダーで滑らかにする。
//
//  描画スレッドだけが使う。
// ============================================================

#include "services/Gizmo.h"

#include "gfx/core/GraphicsEngine.h"
#include "services/Text.h"

#include <string>
#include <vector>

namespace Studio
{
	class GizmoOverlay
	{
	public:
		bool init(GraphicsEngine& engine, Text& error);
		void shutdown(GraphicsEngine& engine);
		// 1 フレームに 1 回だけ呼ぶ (定数バッファは 1 つ)
		void record(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t w, uint32_t h, const std::vector<GizmoShape>& shapes);

	private:
		ShaderHandle        m_vs, m_ps;
		BindingLayoutHandle m_layout;
		PipelineHandle      m_pipe;
		BufferHandle        m_cb;
	};
} // namespace Studio
