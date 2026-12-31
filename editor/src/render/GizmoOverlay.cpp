// ============================================================
//  editor/src/render/GizmoOverlay.cpp
// ============================================================
#include "GizmoOverlay.h"

#include <algorithm>
#include <cstring>

namespace Studio
{
	namespace
	{
		constexpr size_t k_MaxPrims = 2000;   // 1 つ 32 バイト (定数バッファは 64 KB まで)

		const char* k_GizmoHlsl = R"hlsl(
cbuffer Info  : register(b0) { float2 gInvSize; };
cbuffer Prims : register(b1) { float4 gPrims[4000]; };   // [a.xy, b.xy] [c.xy, half, 色]
struct V2P
{
	float4 pos   : SV_Position;
	float4 color : COLOR0;
	float2 edge  : TEXCOORD0;   // 線の中心からの距離、太さの半分 (ピクセル)
};
)hlsl";

		const char* k_GizmoVS = R"hlsl(
V2P main(uint vid : SV_VertexID)
{
	const uint   i = vid / 6, k = vid % 6;
	const float4 p = gPrims[i * 2], q = gPrims[i * 2 + 1];
	const uint   c = asuint(q.w);
	V2P o;
	o.color = float4(c & 255, (c >> 8) & 255, (c >> 16) & 255, c >> 24) / 255.0;
	float2 s;
	if (q.z < 0)
	{
		s = k == 0 ? p.xy : k == 1 ? p.zw : q.xy;   // 三角形 (残りの 3 頂点は面積 0)
		o.edge = float2(0, 1);
	}
	else
	{
		const float2 d = p.zw - p.xy;
		const float  l = length(d);
		const float2 t = l > 1e-4 ? d / l : float2(1, 0), n = float2(-t.y, t.x);
		const float  w = q.z + 1;
		const bool   end = k == 1 || k == 2 || k == 4, up = k == 2 || k == 4 || k == 5;
		// 端を太さの半分だけ延ばして、折れ線の継ぎ目を埋める
		s = (end ? p.zw + t * q.z * 0.5 : p.xy - t * q.z * 0.5) + n * (up ? w : -w);
		o.edge = float2(up ? w : -w, q.z);
	}
	o.pos = float4(s.x * gInvSize.x * 2 - 1, 1 - s.y * gInvSize.y * 2, 0, 1);
	return o;
}
)hlsl";

		const char* k_GizmoPS = R"hlsl(
float4 main(V2P i) : SV_Target
{
	return float4(i.color.rgb, i.color.a * saturate(i.edge.y + 0.5 - abs(i.edge.x)));
}
)hlsl";

		struct GpuPrim
		{
			float    ax, ay, bx, by, cx, cy, half;
			uint32_t color;
		};
		static_assert(sizeof(GpuPrim) == 32);
	} // namespace

	bool GizmoOverlay::init(GraphicsEngine& engine, std::string& error)
	{
		const std::string vsText = std::string(k_GizmoHlsl) + k_GizmoVS, psText = std::string(k_GizmoHlsl) + k_GizmoPS;
		ShaderDesc vs; vs.stage = ShaderStage::Vertex;   vs.source = vsText.c_str(); vs.sourceName = "GizmoOverlay.vs";
		ShaderDesc ps; ps.stage = ShaderStage::Fragment; ps.source = psText.c_str(); ps.sourceName = "GizmoOverlay.ps";
		m_vs = engine.compileShader(vs);
		m_ps = engine.compileShader(ps);
		GfxBindingLayoutDesc layout;
		layout.addConstants(0, 2, 0, GfxShaderVisibility::All);
		layout.addRootDescriptor(GfxRootParameterType::CBV, 1);
		layout.debugName = "GizmoOverlay";
		m_layout = engine.createBindingLayout(layout);
		m_cb     = engine.createBuffer({ k_MaxPrims * sizeof(GpuPrim), BufferUsage::Uniform });

		GfxGraphicsPipelineDesc pd;
		pd.bindingLayout                    = m_layout;
		pd.vs                               = m_vs;
		pd.ps                               = m_ps;
		pd.rasterizerState.cullMode         = GfxCullMode::None;
		pd.depthStencilState.depthEnable    = false;
		pd.depthStencilState.depthWriteMask = GfxDepthWriteMask::Zero;
		auto& b = pd.blendState.renderTarget[0];
		b.blendEnable    = true;
		b.srcBlend       = GfxBlend::SrcAlpha;
		b.destBlend      = GfxBlend::InvSrcAlpha;
		b.srcBlendAlpha  = GfxBlend::Zero;
		b.destBlendAlpha = GfxBlend::One;
		pd.primitiveTopologyType            = GfxPrimitiveTopologyType::Triangle;
		pd.primitiveTopology                = GfxPrimitiveTopology::TriangleList;
		pd.numRenderTargets                 = 1;
		pd.rtvFormats[0]                    = GfxFormat::B8G8R8A8_Unorm;   // ビューポート / オフスクリーンのバックバッファ
		pd.debugName                        = "GizmoOverlay";
		m_pipe = engine.createPipeline(pd);
		if (!m_vs.valid() || !m_ps.valid() || !m_layout.valid() || !m_pipe.valid() || !m_cb.valid()) {
			error = "ギズモのパイプラインを作れませんでした";
			return false;
		}
		return true;
	}

	void GizmoOverlay::shutdown(GraphicsEngine& engine)
	{
		if (m_cb.valid()) {
			engine.destroyBuffer(m_cb);
		}
		engine.destroyPipeline(m_pipe);
		engine.destroyBindingLayout(m_layout);
		engine.destroyShader(m_vs);
		engine.destroyShader(m_ps);
		m_cb = {};
		m_pipe = {};
		m_layout = {};
		m_vs = m_ps = {};
	}

	void GizmoOverlay::record(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t w, uint32_t h,
	                          const std::vector<GizmoShape>& shapes)
	{
		if (!m_pipe.valid() || !cb || !rt || w == 0 || h == 0) {
			return;
		}
		std::vector<GpuPrim> prims;
		for (const GizmoShape& s : shapes) {
			for (const GizmoPrim& p : s.prims) {
				if (prims.size() < k_MaxPrims) {
					prims.push_back({ p.ax, p.ay, p.bx, p.by, p.cx, p.cy, p.half, p.color });
				}
			}
		}
		if (prims.empty()) {
			return;
		}
		engine.updateBuffer(m_cb, prims.data(), prims.size() * sizeof(GpuPrim));
		cb->beginEvent("GizmoOverlay");
		cb->setRenderTargets(1, &rt, nullptr, false, false);
		GfxViewport vp;
		vp.width  = static_cast<float>(w);
		vp.height = static_cast<float>(h);
		cb->setViewports(1, &vp);
		GfxRect sc;
		sc.right  = static_cast<int32_t>(w);
		sc.bottom = static_cast<int32_t>(h);
		cb->setScissors(1, &sc);
		cb->bindPipeline(m_pipe);
		const float inv[2] = { 1.0f / static_cast<float>(w), 1.0f / static_cast<float>(h) };
		cb->setRootConstants(0, 2, inv);
		cb->setRootDescriptor(1, m_cb);
		cb->drawInstanced(static_cast<uint32_t>(prims.size()) * 6);
		cb->endEvent();
	}
} // namespace Studio
