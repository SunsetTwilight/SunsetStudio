// ============================================================
//  editor/src/render/ViewportRenderer.cpp
// ============================================================
#include "ViewportRenderer.h"

#include "services/ProjectAssets.h"

#include <algorithm>
#include <chrono>
#include <cmath>

namespace Studio
{
	namespace
	{
		const char* k_ShadowPass = "Shadow";   // 影のパスの drawList の layer (描画レイヤーによらず、影を落とす物体を描く)
		const char* k_GridLayer  = "Grid";     // エディターのグリッド (物体は描かない)

		// assets/shaders/common.hlsli の Frame と合わせる
		struct FrameConstants
		{
			Mat4  viewProj;
			Mat4  invViewProj;
			float cameraPos[4];
			float lightDir[4];
			float viewportSize[4];
			float time[4];   // x: 起動してからの秒数
		};

		// assets/shaders/common.hlsli の Object と合わせる
		struct ObjectConstants
		{
			Mat4     world;
			float    color[4];
			uint32_t lightMask[4];   // x = ライトリンクのマスク (M5-5。G-Buffer に書く)
		};

		// 面ごとに法線の違う 24 頂点の立方体 (-0.5〜0.5)。UV は面ごとに 0〜1、接線は u の向き
		void makeCube(std::vector<MeshVertex>& vertices, std::vector<uint16_t>& indices)
		{
			const float n[6][3] = { { 1, 0, 0 }, { -1, 0, 0 }, { 0, 1, 0 }, { 0, -1, 0 }, { 0, 0, 1 }, { 0, 0, -1 } };
			for (int f = 0; f < 6; ++f) {
				const Float3 nn{ n[f][0], n[f][1], n[f][2] };
				// 法線に垂直な 2 軸 (u × v = n になる向き)
				const Float3 u = std::fabs(nn.y) > 0.5f ? Float3{ 1, 0, 0 } : normalize(cross({ 0, 1, 0 }, nn));
				const Float3 v = cross(nn, u);
				const uint16_t base = static_cast<uint16_t>(vertices.size());
				const float corners[4][2] = { { -1, -1 }, { 1, -1 }, { 1, 1 }, { -1, 1 } };
				for (const auto& c : corners) {
					const Float3 p = nn * 0.5f + u * (c[0] * 0.5f) + v * (c[1] * 0.5f);
					// UV は左上が原点 (v は下向き)。接線 = UV の u の向き、従法線 (n × t) = UV の v が減る向き
					vertices.push_back({ { p.x, p.y, p.z }, { nn.x, nn.y, nn.z }, { u.x, u.y, u.z, -1 },
					                     { (c[0] + 1) * 0.5f, 1 - (c[1] + 1) * 0.5f } });
				}
				// 反時計回りが表 (pipelines/gbuffer.json の frontCounterClockwise = true)
				static const uint16_t order[] = { 0, 1, 2, 0, 2, 3 };
				for (uint16_t i : order) {
					indices.push_back(static_cast<uint16_t>(base + i));
				}
			}
		}
	} // namespace

	bool ViewportRenderer::init(GraphicsEngine& engine, ShaderLibrary& shaders, const std::filesystem::path& assetRoot,
	                            const std::string& graphFile, std::string& error)
	{
		m_root      = assetRoot;
		m_graphFile = graphFile;
		m_reportedPipelineErrors = m_reportedExecutorErrors = 0;
		m_pipelines = std::make_unique<Gfx::Rg::PipelineLibrary>(engine, shaders);
		m_pipelines->setRoot(assetRoot);
		m_executor  = std::make_unique<Gfx::Rg::Executor>(engine, *m_pipelines);
		m_options.bindingLayout = [this](const std::string& p) { return m_pipelines->bindingLayout(p); };

		// ライトの種類 (M5-5): Lighting シェーダーが include する shaders/generated/lights.hlsli を先に書く
		{
			std::string lightError;
			if (!m_lights.init(engine, assetRoot, lightError)) {
				m_viewerError += (m_viewerError.empty() ? "" : "\n") + lightError;
			}
		}

		m_graph = std::make_unique<Gfx::Rg::GraphAsset>(assetRoot / Gfx::Rg::pathFromUtf8(graphFile));
		if (!m_graph->load(m_options)) {
			error = "ビューポートのグラフ (" + graphFile + ") を読めませんでした";
			for (const auto& m : m_graph->messages()) {
				error += "\n" + m;
			}
			return false;
		}

		// ---- リソースビューアー (作れなくてもビューポートは描く) ----
		{
			std::string viewerError;
			m_viewerOk = m_viewer.init(engine, viewerError);
			if (!m_viewerOk) {
				m_viewerError = viewerError;
			}
		}

		// ---- メッシュと定数バッファ ----
		std::vector<MeshVertex> vertices;
		std::vector<uint16_t>   indices;
		makeCube(vertices, indices);
		m_vb = engine.createBuffer({ vertices.size() * sizeof(MeshVertex), BufferUsage::Vertex, vertices.data(), sizeof(MeshVertex) });
		m_ib = engine.createBuffer({ indices.size() * sizeof(uint16_t), BufferUsage::Index, indices.data(), sizeof(uint16_t) });
		m_frameCB = engine.createBuffer({ sizeof(FrameConstants), BufferUsage::Uniform });
		m_shadowFrameCB = engine.createBuffer({ sizeof(FrameConstants), BufferUsage::Uniform });
		if (!m_vb.valid() || !m_ib.valid() || !m_frameCB.valid()) {
			error = "ビューポートのバッファを作れませんでした";
			return false;
		}

		// ---- 選択の印 (作れなくてもビューポートは描く) ----
		{
			std::string outlineError;
			m_outlineOk = m_outline.init(engine, outlineError);
			if (!m_outlineOk) {
				m_viewerError += (m_viewerError.empty() ? "" : "\n") + outlineError;
			}
			std::string gizmoError;
			m_gizmoOk = m_gizmoOverlay.init(engine, gizmoError);
			if (!m_gizmoOk) {
				m_viewerError += (m_viewerError.empty() ? "" : "\n") + gizmoError;
			}
			std::string overlayError;
			m_unassignedOk = m_unassigned.init(engine, overlayError);
			if (!m_unassignedOk) {
				m_viewerError += (m_viewerError.empty() ? "" : "\n") + overlayError;
			}
		}
		m_engine = &engine;
		m_nodeRes.init(engine, shaders, *m_pipelines);
		// 物体はシーンのファイルから (setScene)
		return true;
	}

	void ViewportRenderer::shutdown(GraphicsEngine& engine)
	{
		for (auto& [name, cb] : m_passFrameCBs) {
			if (cb.valid()) { engine.destroyBuffer(cb); }
		}
		m_passFrameCBs.clear();
		m_ownFrame.clear();
		for (auto& [key, c] : m_customCBs) {
			if (c.buffer.valid()) { engine.destroyBuffer(c.buffer); }
		}
		m_customCBs.clear();
		if (m_zeroCB.valid()) { engine.destroyBuffer(m_zeroCB); }
		m_zeroCB = {};
		m_constRevision = ~0ull;
		m_imageRevision = ~0ull;
		if (m_executor)  { m_executor->clear(); }
		if (m_pipelines) { m_pipelines->clear(); }
		m_executor.reset();
		m_pipelines.reset();
		m_graph.reset();
		m_viewer.shutdown(engine);
		m_viewerOk = false;
		m_outline.shutdown(engine);
		m_outlineOk = false;
		m_gizmoOverlay.shutdown(engine);
		m_gizmoOk = false;
		m_drag.end();
		m_gizmoHot = GizmoPart::None;
		m_unassigned.shutdown(engine);
		m_unassignedOk = false;
		m_sceneDesc = {};
		m_selection.clear();
		for (auto& o : m_objects) {
			releaseDraws(engine, o, 0);
		}
		m_objects.clear();
		m_models.clear(engine);
		m_lights.shutdown(engine);
		m_nodeRes.shutdown(engine);
		m_imported.clear();
		m_engine = nullptr;
		engine.destroyBuffer(m_vb);
		engine.destroyBuffer(m_ib);
		engine.destroyBuffer(m_frameCB);
		if (m_shadowFrameCB.valid()) {
			engine.destroyBuffer(m_shadowFrameCB);
		}
		m_shadowFrameCB = {};
		m_vb = m_ib = m_frameCB = {};
	}

	ViewportRenderer::PollResult ViewportRenderer::pollAssets()
	{
		PollResult r;
		const Gfx::Rg::PipelineLibrary::PollResult pr = m_pipelines->poll();
		r.reloadedPipelines = pr.reloaded;
		r.failedPipelines   = pr.failed;
		r.graphReloaded     = m_graph->poll(m_options);
		r.graphFailed       = m_graph->lastFailed();
		// パイプラインのレイアウトが変わると bind の検証の結果も変わるので、コンパイルし直す
		if (!r.graphReloaded && !r.graphFailed && !pr.reloaded.empty()) {
			r.graphRecompiled = m_graph->recompile(m_options);
			r.graphFailed     = m_graph->lastFailed();
		}
		// ライトの種類の変更。パイプラインが変わったら、描画ノードのリソースを調べ直す
		m_lights.poll();
		if (!pr.reloaded.empty() || r.graphReloaded) {
			m_nodeRes.invalidate();
		}
		if (r.graphReloaded || r.graphRecompiled || r.graphFailed) {
			r.graphMessages = m_graph->messages();
		}
		m_graph->clearStatus();
		return r;
	}

	std::vector<std::string> ViewportRenderer::takeNewErrors()
	{
		std::vector<std::string> out;
		if (!m_viewerError.empty()) {
			out.push_back(m_viewerError);
			m_viewerError.clear();
		}
		if (!m_pipelines || !m_executor) {
			return out;
		}
		for (auto& e : m_lights.takeErrors()) {
			out.push_back(std::move(e));
		}
		for (auto& e : m_nodeRes.takeErrors()) {
			out.push_back(std::move(e));
		}
		const auto& pe = m_pipelines->errors();
		for (; m_reportedPipelineErrors < pe.size(); ++m_reportedPipelineErrors) {
			out.push_back(pe[m_reportedPipelineErrors]);
		}
		const auto& ee = m_executor->errors();
		for (; m_reportedExecutorErrors < ee.size(); ++m_reportedExecutorErrors) {
			out.push_back(ee[m_reportedExecutorErrors]);
		}
		return out;
	}

	std::vector<std::string> ViewportRenderer::pipelineFiles() const
	{
		std::vector<std::string> out;
		std::error_code ec;
		for (const auto& e : std::filesystem::directory_iterator(m_root / "pipelines", ec)) {
			if (e.is_regular_file(ec) && e.path().extension() == ".json") {
				const std::u8string name = e.path().filename().u8string();
				out.push_back("pipelines/" + std::string(name.begin(), name.end()));
			}
		}
		std::sort(out.begin(), out.end());
		return out;
	}

	bool ViewportRenderer::usePoints()
	{
		std::vector<ResultPoint> points = m_previewPoints;
		if (m_viewerOk && m_viewer.settings().enabled) {
			points.push_back(ResourceViewer::point(m_viewer.settings()));
		}
		std::erase_if(points, [](const ResultPoint& p) { return p.after.empty(); });
		if (points.empty()) {
			return false;
		}
		if (points != m_points || m_pointsRevision != m_graph->revision()) {
			m_points         = std::move(points);
			m_pointsRevision = m_graph->revision();
			m_pointsDesc     = m_graph->desc();
			m_pointsOk       = addResultPoints(m_pointsDesc, m_points, GfxFormat::B8G8R8A8_Unorm);   // ビューポートとオフスクリーンの形式
			if (m_pointsOk) {
				m_pointsCompiled = Gfx::Rg::compile(m_pointsDesc, m_options);
				m_pointsOk       = m_pointsCompiled.ok;
			}
		}
		return m_pointsOk;
	}

	void ViewportRenderer::render(GraphicsEngine& engine, IRenderTarget* rt, uint32_t width, uint32_t height, const OrbitCamera& camera,
	                              int cursorX, int cursorY)
	{
		if (!rt || width == 0 || height == 0 || !m_graph || !m_graph->valid()) {
			return;
		}

		FrameConstants fc;
		fc.viewProj    = camera.projection(static_cast<float>(width) / static_cast<float>(height)) * camera.view();
		fc.invViewProj = Mat4::inverse(fc.viewProj);
		const Float3 eye = camera.eye();
		fc.cameraPos[0] = eye.x; fc.cameraPos[1] = eye.y; fc.cameraPos[2] = eye.z; fc.cameraPos[3] = 1;
		// 最初の平行光源の向き (ライトの定数を使わない古いシェーダー用。ライトがなければ今までの向き)
		fc.lightDir[0] = m_sunDirection.x; fc.lightDir[1] = m_sunDirection.y; fc.lightDir[2] = m_sunDirection.z; fc.lightDir[3] = 0;
		fc.viewportSize[0] = static_cast<float>(width);
		fc.viewportSize[1] = static_cast<float>(height);
		fc.viewportSize[2] = 1.0f / static_cast<float>(width);
		fc.viewportSize[3] = 1.0f / static_cast<float>(height);
		static const auto start = std::chrono::steady_clock::now();
		fc.time[0] = std::chrono::duration<float>(std::chrono::steady_clock::now() - start).count();
		fc.time[1] = fc.time[2] = fc.time[3] = 0;
		engine.updateBuffer(m_frameCB, &fc, sizeof(fc));
		// 最初の平行光源が照らさないパス: 照らす平行光源の向き (なければ 0 = 光なし)
		m_ownFrame.clear();
		for (const auto& pass : m_graph->desc().passes) {
			auto lit = [&](const Sun& s) { return std::find(s.excludePasses.begin(), s.excludePasses.end(), pass.name) == s.excludePasses.end(); };
			if (m_suns.empty() || lit(m_suns.front())) {
				continue;
			}
			BufferHandle& cb = m_passFrameCBs[pass.name];
			if (!cb.valid()) {
				cb = engine.createBuffer({ sizeof(FrameConstants), BufferUsage::Uniform });
			}
			if (!cb.valid()) {
				continue;
			}
			const auto sun = std::find_if(m_suns.begin(), m_suns.end(), lit);
			FrameConstants pc = fc;
			const Float3 d = sun != m_suns.end() ? sun->direction : Float3{ 0, 0, 0 };
			pc.lightDir[0] = d.x; pc.lightDir[1] = d.y; pc.lightDir[2] = d.z;
			engine.updateBuffer(cb, &pc, sizeof(pc));
			m_ownFrame.insert(pass.name);
		}
		// 影のパス (view "shadow") のフレームの定数: 光の視点の view × projection
		{
			FrameConstants sc = fc;
			sc.viewProj    = m_shadowViewProj;
			sc.invViewProj = Mat4::inverse(m_shadowViewProj);
			if (m_shadowFrameCB.valid()) {
				engine.updateBuffer(m_shadowFrameCB, &sc, sizeof(sc));
			}
		}

		Gfx::Rg::FrameInputs in;
		in.width    = width;
		in.height   = height;
		in.provider = this;
		in.imports["$backbuffer"] = Gfx::Rg::ImportedResource::fromRenderTarget(rt);
		importImages(engine, in);

		ICommandBuffer* cb = engine.allocCommandBuffer();
		if (!cb) {
			return;
		}
		cb->begin();
		if (usePoints()) {
			m_executor->record(cb, m_pointsDesc, m_pointsCompiled, in);
		} else {
			m_executor->record(cb, m_graph->desc(), m_graph->compiled(), in);
		}
		// どの描画ノードにも入らないメッシュ (レイヤーが空か、グラフにないレイヤーだけ) をピンクで重ねる
		if (m_unassignedOk && !(m_viewerOk && m_viewer.settings().enabled)) {
			std::vector<std::string> graphLayers;
			for (const auto& p : m_graph->desc().passes) {
				if (p.enabled && p.content.kind == Gfx::Rg::ContentKind::DrawList && p.content.drawList.layer != k_ShadowPass &&
				    p.content.drawList.layer != k_GridLayer) {
					graphLayers.push_back(p.content.drawList.layer);
				}
			}
			std::vector<UnassignedOverlay::Mesh> pink;
			for (const Object& o : m_objects) {
				if (o.visible && !o.light) {
					for (const DrawItem& d : o.draws) {
						if (std::none_of(d.layers.begin(), d.layers.end(), [&](const std::string& l) {
							    return std::find(graphLayers.begin(), graphLayers.end(), l) != graphLayers.end(); })) {
							pink.push_back({ d.vb, d.ib, d.indexFormat, d.indexCount, d.indexOffset, d.world });
						}
					}
				}
			}
			m_unassigned.record(engine, cb, rt, width, height, fc.viewProj, pink);
		}
		// ライトの印 (薄い黄) と、選んでいる物体の印 (橙)。リソースビューアーで別のものを表示しているときは描かない
		if (m_outlineOk && !(m_viewerOk && m_viewer.settings().enabled)) {
			static const float lightColor[4] = { 0.95f, 0.85f, 0.35f, 1.0f };
			for (const Object& o : m_objects) {
				if (o.light && o.visible && o.id != m_selection) {
					m_outline.record(cb, rt, width, height, fc.viewProj, o.box, lightColor);
				}
			}
			if (!m_selection.empty()) {
				for (const Object& o : m_objects) {
					if (o.id == m_selection && o.visible) {
						m_outline.record(cb, rt, width, height, fc.viewProj, o.box);
					}
				}
			}
		}
		// 選んでいるライトの範囲と、ギズモ
		if (m_gizmoOk && !m_selection.empty()) {
			const GizmoView v = GizmoView::from(camera, width, height, m_gizmoPixel);
			m_gizmoOverlay.record(engine, cb, rt, width, height, gizmoShapes(v, m_drag.active() ? m_drag.part() : m_gizmoHot));
		}
		if (m_viewerOk) {
			m_viewer.record(engine, cb, *m_executor, rt, width, height, cursorX, cursorY, camera.zNear(), camera.zFar());
		}
		cb->end();
		engine.submitCommandBuffers({ cb });
		cb->release();
	}

	void ViewportRenderer::setScene(GraphicsEngine& engine, const SceneDesc& scene)
	{
		m_sceneDesc = scene;
		updateObjects(engine);
	}

	void ViewportRenderer::setModel(GraphicsEngine& engine, const std::string& id, const Sunset::Asset::Model* model,
	                                std::vector<Json> imported)
	{
		if (model) {
			std::string error;
			if (!m_models.set(engine, id, *model, error)) {
				m_viewerError += (m_viewerError.empty() ? "" : "\n") + error;
			}
			m_imported[id] = std::move(imported);
		} else {
			m_models.remove(engine, id);
			m_imported.erase(id);
		}
		updateObjects(engine);
	}

	void ViewportRenderer::releaseDraws(GraphicsEngine& engine, Object& o, size_t keep)
	{
		while (o.draws.size() > keep) {
			if (o.draws.back().cb.valid()) {
				engine.destroyBuffer(o.draws.back().cb);
			}
			for (auto& [layer, cache] : o.draws.back().resources) {
				NodeResources::release(engine, cache);
			}
			o.draws.pop_back();
		}
	}

	void ViewportRenderer::updateObjects(GraphicsEngine& engine)
	{
		++m_paramsVersion;   // 物体ごとのリソースの値を詰め直す
		const SceneDesc&          scene   = m_sceneDesc;
		const std::vector<Matrix> world   = worldMatrices(scene);
		const std::vector<bool>   visible = effectiveVisibility(scene);
		const LightLinks          links   = computeLightLinks(scene);
		std::vector<LightSystem::Light> lights;
		bool sunFound = false;
		m_suns.clear();
		const SceneLight*    shadowLight = nullptr;
		std::array<float, 3> shadowDir {};
		// 定数バッファは使い回し、足りなければ作り、余れば消す (エンジンが GPU の使い終わりまで解放を遅らせる)
		while (m_objects.size() > scene.objects.size()) {
			releaseDraws(engine, m_objects.back(), 0);
			m_objects.pop_back();
		}
		m_objects.resize(scene.objects.size());
		for (size_t i = 0; i < scene.objects.size(); ++i) {
			const SceneObject& so = scene.objects[i];
			Object& o = m_objects[i];
			o.id      = so.id;
			o.visible = visible[i];
			std::copy(world[i].begin(), world[i].end(), o.world.m);
			o.box   = o.world;
			o.light = so.light.has_value();
			o.castShadow = so.castShadow;

			// ライト (M5-5): 描かず、印の箱 (0.5) と、ライトの定数に入れる
			if (so.light) {
				releaseDraws(engine, o, 0);
				o.box = o.world * Mat4::translateScale({ 0, 0, 0 }, { 0.5f, 0.5f, 0.5f });
				if (visible[i]) {
					const auto d = lightDirection(world[i]);
					LightSystem::Light l;
					l.type      = so.light->type;
					l.position  = { o.world.m[12], o.world.m[13], o.world.m[14] };
					l.direction = { d[0], d[1], d[2] };
					l.params    = so.light->params;
					l.mask      = links.lightMasks[i];
					l.excludePasses = so.light->excludePasses;
					const LightTypeDef* t = m_lights.type(so.light->type);
					const bool directional = t && (t->shape == "directional" || t->id == "directional");
					// 影: 影を落とす設定の、最初の平行光源 (今はこれだけ)
					if (directional && so.light->shadow.enabled && !shadowLight) {
						l.shadow      = true;
						shadowLight   = &*so.light;
						shadowDir     = d;
					}
					lights.push_back(std::move(l));
					if (directional) {
						m_suns.push_back({ { d[0], d[1], d[2] }, so.light->excludePasses });
					}
					if (!sunFound && directional) {
						m_sunDirection = { d[0], d[1], d[2] };
						sunFound = true;
					}
				}
				continue;
			}

			// 描くもの: 立方体は 1 つ (スロット "Default")、モデルは (ノード, サブメッシュ) ごと
			struct Want
			{
				BufferHandle vb, ib;
				GfxFormat    format = GfxFormat::R32_Uint;
				uint32_t     count = 0, offset = 0;
				Mat4         world;
				std::vector<std::string> layers;
				std::string  slot;
				const Json*  imported = nullptr;
			};
			std::vector<Want> wants;
			if (so.model == "builtin:cube") {
				wants.push_back({ m_vb, m_ib, GfxFormat::R16_Uint, 36, 0, o.world, drawLayersOf(so, "Default"), "Default", nullptr });
			} else if (const auto modelId = assetIdOfModel(so.model)) {
				if (const ModelCache::Gpu* gpu = m_models.find(*modelId)) {
					o.box = o.world * gpu->box;
					for (const ModelCache::Draw& d : gpu->draws) {
						const std::string slot = d.slot < gpu->slotNames.size() ? gpu->slotNames[d.slot] : std::string();
						const ModelCache::Mesh& mesh = gpu->meshes[d.mesh];
						const Json* imported = nullptr;
						if (const auto im = m_imported.find(*modelId); im != m_imported.end() && d.slot < im->second.size()) {
							imported = &im->second[d.slot];
						}
						wants.push_back({ mesh.vb, mesh.ib, GfxFormat::R32_Uint, d.indexCount, d.indexOffset, o.world * d.node,
						                  drawLayersOf(so, slot), slot, imported });
					}
				}
			}
			releaseDraws(engine, o, wants.size());
			o.draws.resize(wants.size());
			for (size_t k = 0; k < wants.size(); ++k) {
				DrawItem&   d = o.draws[k];
				const Want& w = wants[k];
				d.vb          = w.vb;
				d.ib          = w.ib;
				d.indexFormat = w.format;
				d.indexCount  = w.count;
				d.indexOffset = w.offset;
				d.layers      = w.layers;
				d.slot        = w.slot;
				d.imported    = w.imported;
				d.objectParams.clear();
				d.slotParams.clear();
				for (const auto& [layer, v] : so.nodeParams) {
					d.objectParams[layer] = v;
				}
				if (const auto sp = so.slotNodeParams.find(w.slot); sp != so.slotNodeParams.end()) {
					for (const auto& [layer, v] : sp->second) {
						d.slotParams[layer] = v;
					}
				}
				d.world       = w.world;
				if (!d.cb.valid()) {
					d.cb = engine.createBuffer({ sizeof(ObjectConstants), BufferUsage::Uniform });
				}
				ObjectConstants c;
				c.world = w.world;
				std::copy(so.color.begin(), so.color.end(), c.color);
				c.lightMask[0] = links.objectMasks[i];
				c.lightMask[1] = c.lightMask[2] = c.lightMask[3] = 0;
				if (d.cb.valid()) {
					engine.updateBuffer(d.cb, &c, sizeof(c));
				}
			}
		}
		if (!sunFound) {
			m_sunDirection = normalize({ -0.45f, -1.0f, -0.30f });
		}
		for (const auto& w : links.warnings) {
			m_viewerError += (m_viewerError.empty() ? "" : "\n") + w;
		}
		m_lights.setLights(std::move(lights));
		// 影の行列: 影を落とす (描くものがある) 物体全体の箱に合わせる
		m_shadowActive = shadowLight != nullptr;
		if (shadowLight) {
			std::vector<Matrix> boxes;
			for (size_t i = 0; i < m_objects.size(); ++i) {
				const Object& o = m_objects[i];
				if (o.visible && !o.light && o.castShadow && !o.draws.empty()) {
					Matrix b;
					std::copy(o.box.m, o.box.m + 16, b.begin());
					boxes.push_back(b);
				}
			}
			const Matrix m = directionalShadowMatrix(shadowDir, boxes);
			std::copy(m.begin(), m.end(), m_shadowViewProj.m);
			m_lights.setShadow(m_shadowViewProj, shadowLight->shadow.bias, shadowLight->shadow.normalBias, shadowLight->shadow.softness);
		}
	}

	// ---- ギズモ ----
	const SceneObject* ViewportRenderer::gizmoObject() const
	{
		if (!m_gizmoOk || m_selection.empty() || (m_viewerOk && m_viewer.settings().enabled)) {
			return nullptr;
		}
		for (const Object& o : m_objects) {
			if (o.id == m_selection) {
				return o.visible ? m_sceneDesc.find(m_selection) : nullptr;
			}
		}
		return nullptr;
	}

	std::vector<GizmoShape> ViewportRenderer::gizmoShapes(const GizmoView& v, GizmoPart hot) const
	{
		std::vector<GizmoShape> out;
		const SceneObject* o = gizmoObject();
		if (!o) {
			return out;
		}
		const Matrix     parent = parentMatrix(m_sceneDesc, *o);
		const GizmoFrame f      = gizmoFrame(*o, parent, m_gizmo, v);
		if (o->light) {
			if (const LightTypeDef* t = m_lights.type(o->light->type)) {
				const std::vector<float> values = packLightParams(*t, o->light->params);
				auto param = [&](const char* name) {
					for (const LightParamDef& p : t->params) {
						if (p.name == name && p.offset < values.size()) {
							return values[p.offset];
						}
					}
					return 0.0f;
				};
				GizmoLight l;
				l.shape    = t->shape.empty() ? t->id : t->shape;
				l.position = f.origin;
				for (const Object& w : m_objects) {
					if (w.id == o->id) {
						Matrix m;
						std::copy(w.world.m, w.world.m + 16, m.begin());
						const auto d = lightDirection(m);
						l.direction = { d[0], d[1], d[2] };
					}
				}
				l.range = param("range");
				l.inner = param("innerAngle");
				l.outer = param("outerAngle");
				out.push_back(buildLightShape(l, v));
			}
		}
		if (o->light && m_gizmo.mode == GizmoMode::Scale) {
			return out;   // ライトの大きさは意味がない
		}
		for (GizmoShape& s : buildGizmo(f, m_gizmo.mode, v, hot)) {
			out.push_back(std::move(s));
		}
		return out;
	}

	void ViewportRenderer::setGizmo(const GizmoSettings& s)
	{
		if (!m_drag.active()) {
			m_gizmo = s;
		}
	}

	void ViewportRenderer::gizmoHover(const GizmoView& v, float x, float y)
	{
		m_gizmoPixel = v.pixel;
		m_gizmoHot   = x < 0 || y < 0 ? GizmoPart::None : hitGizmo(gizmoShapes(v, GizmoPart::None), x, y, v.pixel);
	}

	bool ViewportRenderer::gizmoBegin(const GizmoView& v, float x, float y)
	{
		const GizmoPart part = hitGizmo(gizmoShapes(v, GizmoPart::None), x, y, v.pixel);
		const SceneObject* o = gizmoObject();
		if (part == GizmoPart::None || !o) {
			return false;
		}
		const Matrix parent = parentMatrix(m_sceneDesc, *o);
		m_drag.begin(part, m_gizmo, gizmoFrame(*o, parent, m_gizmo, v), v, x, y, *o, parent);
		return m_drag.active();
	}

	bool ViewportRenderer::gizmoMove(GraphicsEngine& engine, const GizmoView& v, float x, float y, bool snap)
	{
		if (!m_drag.active()) {
			return false;
		}
		for (SceneObject& o : m_sceneDesc.objects) {
			if (o.id == m_drag.original().id) {
				const SceneObject before = o;
				if (!m_drag.update(v, x, y, snap, o) ||
				    (o.position == before.position && o.rotation == before.rotation && o.scale == before.scale)) {
					return false;
				}
				updateObjects(engine);
				return true;
			}
		}
		m_drag.end();   // 物体がなくなった
		return false;
	}

	const SceneObject* ViewportRenderer::gizmoEnd(GraphicsEngine& engine, bool cancel)
	{
		if (!m_drag.active()) {
			return nullptr;
		}
		const SceneObject start = m_drag.original();
		m_drag.end();
		for (SceneObject& o : m_sceneDesc.objects) {
			if (o.id == start.id) {
				if (cancel) {
					o.position = start.position;
					o.rotation = start.rotation;
					o.scale    = start.scale;
					updateObjects(engine);
				}
				return &o;
			}
		}
		return nullptr;
	}

	Json ViewportRenderer::gizmoHandles(const GizmoView& v) const
	{
		Json j = Json::object();
		const SceneObject* o = gizmoObject();
		if (!o || (o->light && m_gizmo.mode == GizmoMode::Scale)) {
			return j;
		}
		const auto shapes = buildGizmo(gizmoFrame(*o, parentMatrix(m_sceneDesc, *o), m_gizmo, v), m_gizmo.mode, v);
		for (const GizmoShape& s : shapes) {
			if (s.part == GizmoPart::None) {
				continue;
			}
			// その部分として掴める点を 1 つ選ぶ (先のほうから)
			for (auto p = s.prims.rbegin(); p != s.prims.rend(); ++p) {
				const bool  tri = p->half < 0;
				const float x = tri ? (p->ax + p->bx + p->cx) / 3 : (p->ax + p->bx) / 2, y = tri ? (p->ay + p->by + p->cy) / 3 : (p->ay + p->by) / 2;
				if (hitGizmo(shapes, x, y, v.pixel) == s.part) {
					j[toString(s.part)] = { x, y };
					break;
				}
			}
		}
		return j;
	}

	std::string ViewportRenderer::pick(int x, int y, uint32_t width, uint32_t height, const OrbitCamera& camera) const
	{
		if (width == 0 || height == 0 || x < 0 || y < 0) {
			return {};
		}
		const Mat4 viewProj = camera.projection(static_cast<float>(width) / static_cast<float>(height)) * camera.view();
		const Mat4 inv      = Mat4::inverse(viewProj);
		const float nx = (x + 0.5f) / width * 2.0f - 1.0f;
		const float ny = 1.0f - (y + 0.5f) / height * 2.0f;
		auto unproject = [&](float z) {
			const float v[4] = { nx, ny, z, 1 };
			float r[4] = {};
			for (int row = 0; row < 4; ++row) {
				for (int k = 0; k < 4; ++k) {
					r[row] += inv.m[k * 4 + row] * v[k];
				}
			}
			return std::array<float, 3>{ r[0] / r[3], r[1] / r[3], r[2] / r[3] };
		};
		const auto n = unproject(0.0f), f = unproject(1.0f);
		std::array<float, 3> dir = { f[0] - n[0], f[1] - n[1], f[2] - n[2] };
		const float len = std::sqrt(dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]);
		if (len <= 0) {
			return {};
		}
		for (float& d : dir) { d /= len; }
		// 判定は物体ごとの箱 (立方体はそのもの、モデルは境界の箱)
		std::vector<Matrix> world;
		for (const Object& o : m_objects) {
			Matrix m;
			std::copy(o.box.m, o.box.m + 16, m.begin());
			world.push_back(m);
		}
		const int i = pickObject(m_sceneDesc, world, n, dir);
		return i >= 0 ? m_sceneDesc.objects[static_cast<size_t>(i)].id : std::string();
	}

	void ViewportRenderer::drawPreview(GraphicsEngine& engine, IRenderTarget* rt, uint32_t width, uint32_t height,
	                                   const ResourceViewer::Settings& settings, ResourceViewer::ViewCache& cache,
	                                   const OrbitCamera& camera, std::string& status)
	{
		status.clear();
		if (!m_viewerOk) {
			return void(status = "リソースビューアーを使えません (理由はログ)");
		}
		if (!rt || width == 0 || height == 0 || !m_graph || !m_graph->valid()) {
			return;
		}
		ICommandBuffer* cb = engine.allocCommandBuffer();
		if (!cb) {
			return;
		}
		cb->begin();
		cb->beginEvent("Preview");
		if (!m_viewer.draw(engine, cb, *m_executor, settings, cache, rt, width, height, camera.zNear(), camera.zFar(), status)) {
			// 表示できないときは暗い色で塗る (前の画像を残さない)
			const float clear[4] = { 0.08f, 0.08f, 0.09f, 1.0f };
			cb->setRenderTargets(1, &rt, nullptr, false, false);
			cb->clearRenderTarget(rt, clear);
		}
		cb->endEvent();
		cb->end();
		engine.submitCommandBuffers({ cb });
		cb->release();
	}

	void ViewportRenderer::draw(const Gfx::Rg::DrawListQuery& query, const Gfx::Rg::DrawContext& ctx)
	{
		if (query.layer == k_GridLayer) {
			ctx.cb->drawInstanced(6);   // y = 0 の大きな四角形 (assets/shaders/grid.vs.hlsl)
			return;
		}
		if (!m_engine) {
			return;
		}
		// 物体 (スロット) の描画レイヤーにこの layer があるメッシュを、パスのパイプラインで描く
		// (パイプラインとフレームなどの定数は Executor がつないでいる。ここでは物体の定数と頂点 / インデックスだけ)。
		// 影のパス: 描画レイヤーによらず、影を落とす物体だけ
		const std::string& layer = query.layer;
		const bool shadowPass = layer == k_ShadowPass;
		if (shadowPass && !m_shadowActive) {
			return;   // 影を落とすライトがない
		}
		// 描画ノードのリソース: パイプラインのルートパラメーターで、グラフがつながないものは物体ごとにつなぐ
		// (CBV = 定数、SRV のテーブル = テクスチャ)。つなげない種類があれば描かない (GPU が初期化していない値を読まないように)
		const NodeResources::Interface& itf = m_nodeRes.interfaceOf(ctx.pass->desc);
		if (!itf.ok) {
			return;
		}
		const int32_t objectParam = ctx.paramOf("object");
		uint64_t lastVb = 0, lastIb = 0;
		for (const Object& o : m_objects) {
			if (!o.visible || (shadowPass && !o.castShadow)) {
				continue;
			}
			for (const DrawItem& d : o.draws) {
				if (!shadowPass && std::find(d.layers.begin(), d.layers.end(), layer) == d.layers.end()) {
					continue;
				}
				if (d.vb.id != lastVb) {
					const GfxVertexBufferBinding vb{ d.vb, 0, 0, sizeof(MeshVertex) };
					ctx.cb->setVertexBuffers(0, 1, &vb);
					lastVb = d.vb.id;
				}
				if (d.ib.id != lastIb) {
					GfxIndexBufferBinding ib;
					ib.buffer = d.ib;
					ib.format = d.indexFormat;
					ctx.cb->setIndexBuffer(ib);
					lastIb = d.ib.id;
				}
				if (objectParam >= 0) {
					ctx.cb->setRootDescriptor(static_cast<uint32_t>(objectParam), d.cb, 0);
				}
				if (!itf.empty()) {
					// 決まった値: 取り込んだ値 → 物体 → スロット
					DrawItem& dm = const_cast<DrawItem&>(d);
					NodeResources::Cache& cache = dm.resources[layer];
					if (m_nodeRes.stale(itf, cache, m_paramsVersion)) {
						const auto op = d.objectParams.find(layer);
						const auto sp = d.slotParams.find(layer);
						const Json values = mergeNodeParams(d.imported ? *d.imported : Json(), op != d.objectParams.end() ? op->second : Json(),
						                                    sp != d.slotParams.end() ? sp->second : Json());
						m_nodeRes.prepare(*m_engine, itf, values, m_paramsVersion, cache);
					}
					NodeResources::bind(ctx.cb, itf, cache);
				}
				ctx.cb->drawIndexedInstanced(d.indexCount, 1, d.indexOffset, 0, 0);
			}
		}
	}

	Json ViewportRenderer::describeNodeResources(const std::string& objectId)
	{
		Json out = Json::array();
		const SceneObject* so = m_sceneDesc.find(objectId);
		if (!so || so->light || !m_graph || !m_graph->valid()) {
			return out;
		}
		// 物体のメッシュが描かれる layer (スロットの上書きも含む) と、影を落とすなら Shadow
		std::vector<std::string> layers;
		Json imported = Json::object();
		for (const Object& o : m_objects) {
			if (o.id == objectId) {
				for (const DrawItem& d : o.draws) {
					for (const auto& l : d.layers) {
						if (std::find(layers.begin(), layers.end(), l) == layers.end()) {
							layers.push_back(l);
						}
					}
					if (d.imported && !imported.contains(d.slot)) {
						imported[d.slot] = *d.imported;
					}
				}
			}
		}
		if (so->castShadow) {
			layers.push_back(k_ShadowPass);
		}
		for (const std::string& layer : layers) {
			const Gfx::Rg::PassDesc* pass = nullptr;
			for (const auto& p : m_graph->desc().passes) {
				if (p.enabled && p.content.kind == Gfx::Rg::ContentKind::DrawList && p.content.drawList.layer == layer) {
					pass = &p;
					break;
				}
			}
			if (!pass) {
				continue;   // グラフにない layer (ピンクで描く)
			}
			Json j = NodeResources::describe(m_nodeRes.interfaceOf(*pass));
			j["layer"]    = layer;
			j["pass"]     = pass->name;
			j["pipeline"] = pass->pipeline;
			j["imported"] = imported;
			out.push_back(std::move(j));
		}
		return out;
	}

	void ViewportRenderer::importImages(GraphicsEngine& engine, Gfx::Rg::FrameInputs& in)
	{
		if (m_imageRevision != m_graph->revision()) {
			m_imageRevision = m_graph->revision();
			m_images.clear();
			const Json editor = Json::parse(m_graph->desc().editor, nullptr, false);
			const Json images = editor.is_object() ? editor.value("images", Json::object()) : Json::object();
			for (const auto& r : m_graph->desc().resources) {
				if (r.kind != Gfx::Rg::ResourceKind::Imported || r.name.empty() || r.name[0] == '$') {
					continue;
				}
				// 画像の情報がなくても白を渡す (渡さないと、グラフ全体を描けない)
				GraphImage g{ r.name, {}, true };
				if (const auto it = images.find(r.name); it != images.end() && it->is_object()) {
					if (const auto a = it->find("asset"); a != it->end() && a->is_string()) {
						g.asset = a->get<std::string>();
					}
					if (const auto s = it->find("srgb"); s != it->end() && s->is_boolean()) { g.srgb = s->get<bool>(); }
				}
				m_images.push_back(std::move(g));
			}
		}
		for (const GraphImage& g : m_images) {
			in.imports[g.resource] = Gfx::Rg::ImportedResource::fromTexture(m_nodeRes.image(engine, g.asset, g.srgb));
		}
	}

	BufferHandle ViewportRenderer::constants(const std::string& source, const Gfx::Rg::DrawContext& ctx)
	{
		if (source == "frame") {
			if (ctx.view() == "shadow") {
				return m_shadowFrameCB;
			}
			return m_ownFrame.count(ctx.pass->desc.name) ? m_passFrameCBs[ctx.pass->desc.name] : m_frameCB;
		}
		if (source == "lights" && m_engine) {   // M5-5: シーンのライト (cbuffer Lights)
			return m_lights.constants(*m_engine, ctx.pass->desc.name);
		}
		if (source == "object" || !m_engine) {
			return {};   // draw の中でオブジェクトごとにつなぐ
		}
		if (source.rfind("const:", 0) == 0) {
			return customConstants(source, ctx);
		}
		if (!m_zeroCB.valid()) {
			const std::vector<uint8_t> zero(65536, 0);
			m_zeroCB = m_engine->createBuffer({ zero.size(), BufferUsage::Uniform });
			if (m_zeroCB.valid()) {
				m_engine->updateBuffer(m_zeroCB, zero.data(), zero.size());
			}
		}
		return m_zeroCB;   // "zero" (つないでいない) と、知らない名前
	}

	BufferHandle ViewportRenderer::customConstants(const std::string& source, const Gfx::Rg::DrawContext& ctx)
	{
		const uint64_t rev = m_graph->revision();
		if (m_constRevision != rev) {
			const Json editor = Json::parse(m_graph->desc().editor, nullptr, false);
			m_constNodes    = editor.is_object() ? editor.value("constants", Json::object()) : Json::object();
			m_constRevision = rev;
		}
		const size_t at = source.rfind("@b");
		if (at == std::string::npos) {
			return {};
		}
		CustomCB& c = m_customCBs[ctx.pass->desc.pipeline + "|" + source];
		if (c.buffer.valid() && c.revision == rev && c.generation == m_nodeRes.generation()) {
			return c.buffer;
		}
		const std::string name = source.substr(6, at - 6);
		const CBufferLayout l = m_nodeRes.cbufferLayout(ctx.pass->desc, static_cast<uint32_t>(std::strtoul(source.c_str() + at + 2, nullptr, 10)), 0);
		const Json node = m_constNodes.is_object() ? m_constNodes.value(name, Json::object()) : Json::object();
		std::vector<uint8_t> bytes = packCBuffer(l, node.is_object() ? node.value("values", Json::object()) : Json::object());
		bytes.resize(l.size, 0);
		if (c.size != l.size && c.buffer.valid()) {
			m_engine->destroyBuffer(c.buffer);
			c.buffer = {};
		}
		if (!c.buffer.valid()) {
			c.buffer = m_engine->createBuffer({ l.size, BufferUsage::Uniform });
		}
		if (c.buffer.valid()) {
			m_engine->updateBuffer(c.buffer, bytes.data(), bytes.size());
		}
		c.size       = l.size;
		c.revision   = rev;
		c.generation = m_nodeRes.generation();
		return c.buffer;
	}
} // namespace Studio
