#pragma once
// ============================================================
//  editor/src/render/FrameConstants.h
//
//  グラフのパスに渡す定数バッファ:
//    frame   カメラ、時間、平行光源の向き (common.hlsli の Frame)。影のパスは光の視点、最初の平行光源が照らさないパスは別の向き
//    const   自作の定数のノード (グラフの editor.constants)
//    zero    つないでいない定数 (すべて 0)
//  ライトの一覧 (cbuffer Lights) は LightSystem、物体の定数は ViewportRenderer が持つ。
//
//  描画スレッドだけが使う。
// ============================================================

#include "NodeResources.h"
#include "OrbitCamera.h"

#include "gfx/core/GraphicsEngine.h"
#include "gfx/rendergraph/GraphAsset.h"

#include <map>
#include <set>
#include <string>
#include <vector>

namespace Studio
{
	class FrameConstants
	{
	public:
		// 平行光源の向きと照らさないパス
		struct Sun
		{
			Float3                   direction;
			std::vector<std::string> excludePasses;
		};

		bool init(GraphicsEngine& engine);
		void shutdown(GraphicsEngine& engine);

		// シーンの順の平行光源。最初のものが gLightDir (ライトの定数を使わないシェーダー用) になる
		void setSuns(std::vector<Sun> suns) { m_suns = std::move(suns); }
		// 影のパス (view が "shadow") の view × projection
		void setShadowView(const Mat4& viewProj) { m_shadowViewProj = viewProj; }

		// 1 フレーム分を書く。カメラの view × projection を返す
		Mat4 update(GraphicsEngine& engine, const OrbitCamera& camera, uint32_t width, uint32_t height, const Gfx::Rg::GraphDesc& graph);

		BufferHandle frame(const std::string& pass, bool shadowView) const;
		BufferHandle zero(GraphicsEngine& engine);
		// source: "const:<名前>@b<番号>"。値はグラフの editor.constants.<名前>.values (変数名で合わせる)
		BufferHandle custom(GraphicsEngine& engine, const std::string& source, const Gfx::Rg::PassDesc& pass,
		                    const Gfx::Rg::GraphAsset& graph, NodeResources& resources);

	private:
		struct Custom
		{
			BufferHandle buffer;
			uint32_t     size = 0;
			uint64_t     revision = 0, generation = 0;
		};

		BufferHandle                        m_frame, m_shadowFrame, m_zero;
		std::vector<Sun>                    m_suns;
		Mat4                                m_shadowViewProj = Mat4::identity();
		std::map<std::string, BufferHandle> m_passFrames;   // パスの名前
		std::set<std::string>               m_ownFrame;     // 今 m_passFrames を使うパス
		std::map<std::string, Custom>       m_custom;       // パイプライン + source
		Json                                m_nodes;        // editor.constants
		uint64_t                            m_nodesRevision = ~0ull;
	};
} // namespace Studio
