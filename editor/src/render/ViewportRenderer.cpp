// ============================================================
//  editor/src/render/ViewportRenderer.cpp
// ============================================================
#include "ViewportRenderer.h"

#include "services/ProjectAssets.h"

#include <algorithm>
#include <cmath>

namespace Studio
{
	namespace
	{
		const char* k_ShadowPass = "Shadow";   // 影のパスの drawList の layer (描画レイヤーによらず、影を落とす物体を描く)
		const char* k_GridLayer  = "Grid";     // エディターのグリッド (物体は描かない)

		// assets/shaders/common.hlsli の Object と合わせる
		struct ObjectConstants
		{
			Mat4     world;
			float    color[4];
			uint32_t lightMask[4];   // x = ライトリンクのマスク (G-Buffer に書く)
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

		// 重ねて描くものやライトは、作れなくてもビューポートは描く (理由はログに出す)
		auto optional = [&](auto& part, auto&&... args) {
			std::string reason;
			const bool ok = part.init(engine, args..., reason);
			if (!ok) { addError(reason); }
			return ok;
		};
		// ライトの種類: Lighting シェーダーが include する shaders/generated/lights.hlsli を先に書く
		optional(m_lights, assetRoot);

		m_graph = std::make_unique<Gfx::Rg::GraphAsset>(assetRoot / Gfx::Rg::pathFromUtf8(graphFile));
		if (!m_graph->load(m_options)) {
			error = "ビューポートのグラフ (" + graphFile + ") を読めませんでした";
			for (const auto& m : m_graph->messages()) {
				error += "\n" + m;
			}
			return false;
		}

		m_viewerOk = optional(m_viewer);

		// ---- メッシュと定数バッファ ----
		std::vector<MeshVertex> vertices;
		std::vector<uint16_t>   indices;
		makeCube(vertices, indices);
		m_vb = engine.createBuffer({ vertices.size() * sizeof(MeshVertex), BufferUsage::Vertex, vertices.data(), sizeof(MeshVertex) });
		m_ib = engine.createBuffer({ indices.size() * sizeof(uint16_t), BufferUsage::Index, indices.data(), sizeof(uint16_t) });
		if (!m_frame.init(engine) || !m_vb.valid() || !m_ib.valid()) {
			error = "ビューポートのバッファを作れませんでした";
			return false;
		}

		m_outlineOk    = optional(m_outline);
		m_unassignedOk = optional(m_unassigned);
		optional(m_gizmo);
		m_engine = &engine;
		m_nodeRes.init(engine, shaders, *m_pipelines);
		// 物体はシーンのファイルから (setScene)
		return true;
	}

	void ViewportRenderer::shutdown(GraphicsEngine& engine)
	{
		m_frame.shutdown(engine);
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
		m_gizmo.shutdown(engine);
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
		m_vb = m_ib = {};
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

	void ViewportRenderer::addError(const std::string& message)
	{
		m_errors += (m_errors.empty() ? "" : "\n") + message;
	}

	std::vector<std::string> ViewportRenderer::takeNewErrors()
	{
		std::vector<std::string> out;
		if (!m_errors.empty()) {
			out.push_back(m_errors);
			m_errors.clear();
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
		if (viewerActive()) {
			points.push_back(ResourceViewer::point(m_viewer.settings()));
		}
		std::erase_if(points, [](const ResultPoint& p) { return p.after.empty(); });
		if (points.empty()) {
			return false;
		}
		if (points != m_points.points || m_points.revision != m_graph->revision()) {
			m_points.points   = std::move(points);
			m_points.revision = m_graph->revision();
			m_points.desc     = m_graph->desc();
			m_points.ok       = addResultPoints(m_points.desc, m_points.points, GfxFormat::B8G8R8A8_Unorm);   // ビューポートとオフスクリーンの形式
			if (m_points.ok) {
				m_points.compiled = Gfx::Rg::compile(m_points.desc, m_options);
				m_points.ok       = m_points.compiled.ok;
			}
		}
		return m_points.ok;
	}

	void ViewportRenderer::render(GraphicsEngine& engine, IRenderTarget* rt, uint32_t width, uint32_t height, const OrbitCamera& camera,
	                              int cursorX, int cursorY)
	{
		if (!rt || width == 0 || height == 0 || !m_graph || !m_graph->valid()) {
			return;
		}

		const Mat4 viewProj = m_frame.update(engine, camera, width, height, m_graph->desc());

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
			m_executor->record(cb, m_points.desc, m_points.compiled, in);
		} else {
			m_executor->record(cb, m_graph->desc(), m_graph->compiled(), in);
		}
		// リソースビューアーで別のものを表示しているときは、印を描かない
		if (!viewerActive()) {
			recordUnassigned(engine, cb, rt, width, height, viewProj);
			recordMarks(cb, rt, width, height, viewProj);
		}
		// 選んでいるライトの範囲と、ギズモ
		if (m_gizmo.ok() && !m_selection.empty()) {
			m_gizmo.record(engine, cb, rt, width, height, camera, gizmoTarget());
		}
		if (m_viewerOk) {
			m_viewer.record(engine, cb, *m_executor, rt, width, height, cursorX, cursorY, camera.zNear(), camera.zFar());
		}
		cb->end();
		engine.submitCommandBuffers({ cb });
		cb->release();
	}

	void ViewportRenderer::recordUnassigned(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height,
	                                        const Mat4& viewProj)
	{
		if (!m_unassignedOk) {
			return;
		}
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
		m_unassigned.record(engine, cb, rt, width, height, viewProj, pink);
	}

	void ViewportRenderer::recordMarks(ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height, const Mat4& viewProj)
	{
		if (!m_outlineOk) {
			return;
		}
		static const float lightColor[4] = { 0.95f, 0.85f, 0.35f, 1.0f };
		for (const Object& o : m_objects) {
			if (o.light && o.visible && o.id != m_selection) {
				m_outline.record(cb, rt, width, height, viewProj, o.box, lightColor);
			}
		}
		if (!m_selection.empty()) {
			for (const Object& o : m_objects) {
				if (o.id == m_selection && o.visible) {
					m_outline.record(cb, rt, width, height, viewProj, o.box);
				}
			}
		}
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
				addError(error);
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

	// 物体の描くもの 1 つ (立方体、またはモデルの (ノード, サブメッシュ))
	struct ViewportRenderer::DrawSource
	{
		BufferHandle vb, ib;
		GfxFormat    format = GfxFormat::R32_Uint;
		uint32_t     count = 0, offset = 0;
		Mat4         world;
		std::vector<std::string> layers;
		std::string  slot;
		const Json*  imported = nullptr;
	};

	std::vector<ViewportRenderer::DrawSource> ViewportRenderer::drawSources(const SceneObject& so, Object& o) const
	{
		std::vector<DrawSource> out;
		if (so.model == "builtin:cube") {
			out.push_back({ m_vb, m_ib, GfxFormat::R16_Uint, 36, 0, o.world, drawLayersOf(so, "Default"), "Default", nullptr });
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
					out.push_back({ mesh.vb, mesh.ib, GfxFormat::R32_Uint, d.indexCount, d.indexOffset, o.world * d.node,
					                  drawLayersOf(so, slot), slot, imported });
				}
			}
		}
		return out;
	}

	void ViewportRenderer::updateDraws(GraphicsEngine& engine, const SceneObject& so, uint32_t lightMask, Object& o)
	{
		const std::vector<DrawSource> wants = drawSources(so, o);
		releaseDraws(engine, o, wants.size());
		o.draws.resize(wants.size());
		for (size_t k = 0; k < wants.size(); ++k) {
			DrawItem&         d = o.draws[k];
			const DrawSource& w = wants[k];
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
			c.lightMask[0] = lightMask;
			c.lightMask[1] = c.lightMask[2] = c.lightMask[3] = 0;
			if (d.cb.valid()) {
				engine.updateBuffer(d.cb, &c, sizeof(c));
			}
		}
	}

	// シーンのライトを、ライトの定数、平行光源の向き、影に渡す
	void ViewportRenderer::updateLights(const std::vector<Matrix>& world, const std::vector<bool>& visible, const LightLinks& links)
	{
		std::vector<LightSystem::Light>  lights;
		std::vector<FrameConstants::Sun> suns;
		const SceneLight*    shadowLight = nullptr;
		std::array<float, 3> shadowDir {};
		for (size_t i = 0; i < m_sceneDesc.objects.size(); ++i) {
			const SceneObject& so = m_sceneDesc.objects[i];
			if (!so.light || !visible[i]) {
				continue;
			}
			const auto d = lightDirection(world[i]);
			LightSystem::Light l;
			l.type      = so.light->type;
			l.position  = { world[i][12], world[i][13], world[i][14] };
			l.direction = { d[0], d[1], d[2] };
			l.params    = so.light->params;
			l.mask      = links.lightMasks[i];
			l.excludePasses = so.light->excludePasses;
			const LightTypeDef* t = m_lights.type(so.light->type);
			const bool directional = t && (t->shape == "directional" || t->id == "directional");
			if (directional) {
				suns.push_back({ { d[0], d[1], d[2] }, so.light->excludePasses });
			}
			// 影: 影を落とす設定の、最初の平行光源 (今はこれだけ)
			if (directional && so.light->shadow.enabled && !shadowLight) {
				l.shadow    = true;
				shadowLight = &*so.light;
				shadowDir   = d;
			}
			lights.push_back(std::move(l));
		}
		m_frame.setSuns(std::move(suns));
		m_lights.setLights(std::move(lights));
		m_shadowActive = shadowLight != nullptr;
		if (shadowLight) {
			updateShadow(*shadowLight, shadowDir);
		}
	}

	// 影の行列: 影を落とす (描くものがある) 物体全体の箱に合わせる
	void ViewportRenderer::updateShadow(const SceneLight& light, const std::array<float, 3>& direction)
	{
		std::vector<Matrix> boxes;
		for (size_t i = 0; i < m_objects.size(); ++i) {
			const Object& o = m_objects[i];
			if (o.visible && !o.light && o.castShadow && !o.draws.empty()) {
				Matrix b;
				std::copy(o.box.m, o.box.m + 16, b.begin());
				boxes.push_back(b);
			}
		}
		const Matrix m = directionalShadowMatrix(direction, boxes);
		Mat4 viewProj;
		std::copy(m.begin(), m.end(), viewProj.m);
		m_frame.setShadowView(viewProj);
		m_lights.setShadow(viewProj, light.shadow.bias, light.shadow.normalBias, light.shadow.softness);
	}

	void ViewportRenderer::updateObjects(GraphicsEngine& engine)
	{
		++m_paramsVersion;   // 物体ごとのリソースの値を詰め直す
		const SceneDesc&          scene   = m_sceneDesc;
		const std::vector<Matrix> world   = worldMatrices(scene);
		const std::vector<bool>   visible = effectiveVisibility(scene);
		const LightLinks          links   = computeLightLinks(scene);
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
			if (o.light) {   // 描かず、印の箱 (0.5) だけ
				releaseDraws(engine, o, 0);
				o.box = o.world * Mat4::translateScale({ 0, 0, 0 }, { 0.5f, 0.5f, 0.5f });
			} else {
				updateDraws(engine, so, links.objectMasks[i], o);
			}
		}
		for (const auto& w : links.warnings) {
			addError(w);
		}
		updateLights(world, visible, links);   // 影は物体の箱を使うので、物体のあと
	}

	// ---- ギズモ ----
	ViewportGizmo::Target ViewportRenderer::gizmoTarget() const
	{
		ViewportGizmo::Target t;
		t.scene = &m_sceneDesc;
		if (!m_gizmo.ok() || m_selection.empty() || viewerActive()) {
			return t;
		}
		const auto o = std::find_if(m_objects.begin(), m_objects.end(), [&](const Object& x) { return x.id == m_selection; });
		if (o == m_objects.end() || !o->visible) {
			return t;
		}
		t.object = m_sceneDesc.find(m_selection);
		std::copy(o->world.m, o->world.m + 16, t.world.begin());
		if (t.object && t.object->light) {
			t.lightType = m_lights.type(t.object->light->type);
		}
		return t;
	}

	bool ViewportRenderer::gizmoMove(GraphicsEngine& engine, const GizmoView& v, float x, float y, bool snap)
	{
		if (!m_gizmo.move(m_sceneDesc, v, x, y, snap)) {
			return false;
		}
		updateObjects(engine);
		return true;
	}

	const SceneObject* ViewportRenderer::gizmoEnd(GraphicsEngine& engine, bool cancel)
	{
		const SceneObject* o = m_gizmo.end(m_sceneDesc, cancel);
		if (o && cancel) {
			updateObjects(engine);
		}
		return o;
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
		const Gfx::Rg::PassDesc& pass = ctx.pass->desc;
		if (source == "frame") {
			return m_frame.frame(pass.name, ctx.view() == "shadow");
		}
		if (source == "object" || !m_engine) {
			return {};   // draw の中でオブジェクトごとにつなぐ
		}
		if (source == "lights") {   // シーンのライト (cbuffer Lights)
			return m_lights.constants(*m_engine, pass.name);
		}
		if (source.rfind("const:", 0) == 0) {
			return m_frame.custom(*m_engine, source, pass, *m_graph, m_nodeRes);
		}
		return m_frame.zero(*m_engine);   // "zero" (つないでいない) と、知らない名前
	}
} // namespace Studio
