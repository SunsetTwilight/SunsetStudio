// ============================================================
//  editor/src/render/FrameConstants.cpp
// ============================================================
#include "FrameConstants.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>

namespace Studio
{
	namespace
	{
		// assets/shaders/common.hlsli の Frame と合わせる
		struct FrameData
		{
			Mat4  viewProj;
			Mat4  invViewProj;
			float cameraPos[4];
			float lightDir[4];
			float viewportSize[4];
			float time[4];   // x: 起動してからの秒数
		};

		FrameData cameraData(const OrbitCamera& camera, uint32_t width, uint32_t height, const Float3& sun)
		{
			static const auto start = std::chrono::steady_clock::now();
			FrameData d;
			d.viewProj    = camera.projection(static_cast<float>(width) / static_cast<float>(height)) * camera.view();
			d.invViewProj = Mat4::inverse(d.viewProj);
			const Float3 eye = camera.eye();
			d.cameraPos[0] = eye.x; d.cameraPos[1] = eye.y; d.cameraPos[2] = eye.z; d.cameraPos[3] = 1;
			d.lightDir[0]  = sun.x; d.lightDir[1]  = sun.y; d.lightDir[2]  = sun.z; d.lightDir[3]  = 0;
			d.viewportSize[0] = static_cast<float>(width);
			d.viewportSize[1] = static_cast<float>(height);
			d.viewportSize[2] = 1.0f / static_cast<float>(width);
			d.viewportSize[3] = 1.0f / static_cast<float>(height);
			d.time[0] = std::chrono::duration<float>(std::chrono::steady_clock::now() - start).count();
			d.time[1] = d.time[2] = d.time[3] = 0;
			return d;
		}

		void destroy(GraphicsEngine& engine, BufferHandle& b)
		{
			if (b.valid()) { engine.destroyBuffer(b); }
			b = {};
		}
	} // namespace

	bool FrameConstants::init(GraphicsEngine& engine)
	{
		m_frame       = engine.createBuffer({ sizeof(FrameData), BufferUsage::Uniform });
		m_shadowFrame = engine.createBuffer({ sizeof(FrameData), BufferUsage::Uniform });
		return m_frame.valid();
	}

	void FrameConstants::shutdown(GraphicsEngine& engine)
	{
		for (auto& [name, b] : m_passFrames) {
			destroy(engine, b);
		}
		m_passFrames.clear();
		m_ownFrame.clear();
		for (auto& [key, c] : m_custom) {
			destroy(engine, c.buffer);
		}
		m_custom.clear();
		m_nodesRevision = ~0ull;
		destroy(engine, m_zero);
		destroy(engine, m_frame);
		destroy(engine, m_shadowFrame);
	}

	Mat4 FrameConstants::update(GraphicsEngine& engine, const OrbitCamera& camera, uint32_t width, uint32_t height,
	                            const Gfx::Rg::GraphDesc& graph)
	{
		// 平行光源がなければ、決まった向き
		const Float3 sunDirection = m_suns.empty() ? normalize({ -0.45f, -1.0f, -0.30f }) : m_suns.front().direction;
		const FrameData main = cameraData(camera, width, height, sunDirection);
		engine.updateBuffer(m_frame, &main, sizeof(main));

		// 最初の平行光源が照らさないパス: 照らす平行光源の向き (なければ 0 = 光なし)
		m_ownFrame.clear();
		for (const auto& pass : graph.passes) {
			auto lit = [&](const Sun& s) {
				return std::find(s.excludePasses.begin(), s.excludePasses.end(), pass.name) == s.excludePasses.end();
			};
			if (m_suns.empty() || lit(m_suns.front())) {
				continue;
			}
			BufferHandle& b = m_passFrames[pass.name];
			if (!b.valid()) {
				b = engine.createBuffer({ sizeof(FrameData), BufferUsage::Uniform });
			}
			if (!b.valid()) {
				continue;
			}
			const auto sun = std::find_if(m_suns.begin(), m_suns.end(), lit);
			const Float3 d = sun != m_suns.end() ? sun->direction : Float3{ 0, 0, 0 };
			FrameData own = main;
			own.lightDir[0] = d.x; own.lightDir[1] = d.y; own.lightDir[2] = d.z;
			engine.updateBuffer(b, &own, sizeof(own));
			m_ownFrame.insert(pass.name);
		}

		// 影のパス: 光の視点
		if (m_shadowFrame.valid()) {
			FrameData shadow = main;
			shadow.viewProj    = m_shadowViewProj;
			shadow.invViewProj = Mat4::inverse(m_shadowViewProj);
			engine.updateBuffer(m_shadowFrame, &shadow, sizeof(shadow));
		}
		return main.viewProj;
	}

	BufferHandle FrameConstants::frame(const std::string& pass, bool shadowView) const
	{
		if (shadowView) {
			return m_shadowFrame;
		}
		return m_ownFrame.count(pass) ? m_passFrames.at(pass) : m_frame;
	}

	BufferHandle FrameConstants::zero(GraphicsEngine& engine)
	{
		if (!m_zero.valid()) {
			const std::vector<uint8_t> zero(65536, 0);
			m_zero = engine.createBuffer({ zero.size(), BufferUsage::Uniform });
			if (m_zero.valid()) {
				engine.updateBuffer(m_zero, zero.data(), zero.size());
			}
		}
		return m_zero;
	}

	BufferHandle FrameConstants::custom(GraphicsEngine& engine, const std::string& source, const Gfx::Rg::PassDesc& pass,
	                                    const Gfx::Rg::GraphAsset& graph, NodeResources& resources)
	{
		const uint64_t revision = graph.revision();
		if (m_nodesRevision != revision) {
			const Json editor = Json::parse(graph.desc().editor, nullptr, false);
			m_nodes         = editor.is_object() ? editor.value("constants", Json::object()) : Json::object();
			m_nodesRevision = revision;
		}
		const size_t at = source.rfind("@b");
		if (at == std::string::npos) {
			return {};
		}
		Custom& c = m_custom[pass.pipeline + "|" + source];
		if (c.buffer.valid() && c.revision == revision && c.generation == resources.generation()) {
			return c.buffer;
		}
		const std::string   name   = source.substr(6, at - 6);
		const uint32_t      reg    = static_cast<uint32_t>(std::strtoul(source.c_str() + at + 2, nullptr, 10));
		const CBufferLayout layout = resources.cbufferLayout(pass, reg, 0);
		const Json          node   = m_nodes.is_object() ? m_nodes.value(name, Json::object()) : Json::object();
		std::vector<uint8_t> bytes = packCBuffer(layout, node.is_object() ? node.value("values", Json::object()) : Json::object());
		bytes.resize(layout.size, 0);
		if (c.size != layout.size) {
			destroy(engine, c.buffer);
		}
		if (!c.buffer.valid()) {
			c.buffer = engine.createBuffer({ layout.size, BufferUsage::Uniform });
		}
		if (c.buffer.valid()) {
			engine.updateBuffer(c.buffer, bytes.data(), bytes.size());
		}
		c.size       = layout.size;
		c.revision   = revision;
		c.generation = resources.generation();
		return c.buffer;
	}
} // namespace Studio
