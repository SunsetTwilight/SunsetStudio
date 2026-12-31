#pragma once
// ============================================================
//  editor/src/render/ViewportRenderer.h
//
//  ビューポートをレンダーグラフで描く (M3d)。描画の流れはすべて、開いたプロジェクトのアセットの JSON にある:
//    Assets/graphs/viewport.json   GBuffer → Lighting → Grid → Composite (プロジェクトファイルの viewport.graph)
//    Assets/pipelines/*.json       パイプライン (シェーダー、バインディングレイアウト、ステート)
//    Assets/shaders/*.hlsl         シェーダー
//  プロジェクトを開くたびに init し直す (M4a)。
//  このクラスは、シーン (シーンのファイルの物体と地面のグリッド) とフレームの定数を IDrawListProvider としてグラフに渡し、
//  M5-4: drawList の layer をマテリアルパスとして、そのパスを持つマテリアルの物体をマテリアルのパイプラインで描く。
//  描画レイヤー: 物体 (やスロット) の layers に入っているレイヤーのノードだけが、そのメッシュを描く。マテリアルが
//  そのレイヤーのパイプラインを持たなければノードのパイプラインで描く。どのノードにも入らないメッシュはピンクで重ねる。
//  アセットの変更 (ファイルの保存、インスペクターの編集) をその場で反映する。
//
//  描画スレッドだけが使う。
// ============================================================

#include "FrameConstants.h"
#include "LightSystem.h"
#include "ModelCache.h"
#include "NodeResources.h"
#include "OrbitCamera.h"
#include "ResourceViewer.h"
#include "SelectionOutline.h"
#include "UnassignedOverlay.h"
#include "ViewportGizmo.h"
#include "services/Scene.h"

#include "gfx/core/GraphicsEngine.h"
#include "gfx/core/ShaderLibrary.h"
#include "gfx/rendergraph/Executor.h"
#include "gfx/rendergraph/GraphAsset.h"

#include <algorithm>
#include <array>
#include <filesystem>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace Studio
{
	class ViewportRenderer final : public Gfx::Rg::IDrawListProvider
	{
	public:
		// 失敗したら false (error に理由)。graphFile は assetRoot からの相対パス
		bool init(GraphicsEngine& engine, ShaderLibrary& shaders, const std::filesystem::path& assetRoot,
		          const std::string& graphFile, std::string& error);
		void shutdown(GraphicsEngine& engine);

		// アセットの変更を反映する (毎フレーム)。結果はログに出す内容
		struct PollResult
		{
			std::vector<std::string> reloadedPipelines;
			std::vector<std::string> failedPipelines;
			bool                     graphReloaded   = false;   // ファイルを読み直した
			bool                     graphRecompiled = false;   // パイプラインが変わったのでコンパイルし直した
			bool                     graphFailed     = false;   // 読めない / コンパイルできないので前のまま
			std::vector<std::string> graphMessages;
		};
		PollResult pollAssets();

		// rt (バックバッファ) に描いて submit する。リソースビューアーが有効なら、グラフの結果の代わりにリソースを表示する
		// (cursorX < 0 ならカーソルはビューポートの外)
		void render(GraphicsEngine& engine, IRenderTarget* rt, uint32_t width, uint32_t height, const OrbitCamera& camera,
		            int cursorX = -1, int cursorY = -1);

		// render のあとで、プレビューのウィンドウ (rt) に settings のリソースを描いて submit する。表示できなければ status に理由
		void drawPreview(GraphicsEngine& engine, IRenderTarget* rt, uint32_t width, uint32_t height,
		                 const ResourceViewer::Settings& settings, ResourceViewer::ViewCache& cache, const OrbitCamera& camera,
		                 std::string& status);

		// シーンの物体を置き換える 。asset:<ID> のモデルは setModel で届いてから描く。届くまでは何も描かない
		void setScene(GraphicsEngine& engine, const SceneDesc& scene);
		// 取り込んだモデルを入れる / 入れ替える 。model が nullptr なら外す。
		// imported はスロットごとの取り込んだ値 (services/NodeParams の importedValues。描画ノードのリソースの既定)
		void setModel(GraphicsEngine& engine, const std::string& id, const Sunset::Asset::Model* model,
		              std::vector<Json> imported = {});
		LightSystem&   lights()        { return m_lights; }
		NodeResources& nodeResources() { return m_nodeRes; }
		// 物体の描画ノードのリソースの説明 (UI 用): [{ layer, pass, pipeline, ok, error?, cbuffers, textures,
		//   imported: { スロット: 取り込んだ値 } }]。物体の描画レイヤー (と、影を落とすなら Shadow) の描画ノードごと
		Json describeNodeResources(const std::string& objectId);
		// 選んでいる物体 (空なら選んでいない)。render で辺の印を描く
		void setSelection(const std::string& id) { m_selection = id; }
		// ビューポートのピクセル (x, y) の下の物体の id (なければ空)
		std::string pick(int x, int y, uint32_t width, uint32_t height, const OrbitCamera& camera) const;

		// ---- ギズモ (ViewportGizmo。ここでは選んでいる物体に出し、動かしたら描く物体に反映する) ----
		void setGizmo(const GizmoSettings& s) { m_gizmo.set(s); }
		bool gizmoDragging() const { return m_gizmo.dragging(); }
		// カーソルの下を明るくする (毎フレーム。x < 0 なら外)
		void gizmoHover(const GizmoView& v, float x, float y) { m_gizmo.hover(gizmoTarget(), v, x, y); }
		// 掴めるところなら始めて true
		bool gizmoBegin(const GizmoView& v, float x, float y) { return m_gizmo.begin(gizmoTarget(), v, x, y); }
		// 動かして、描く物体に反映する。変わったら true
		bool gizmoMove(GraphicsEngine& engine, const GizmoView& v, float x, float y, bool snap);
		// 終わる。cancel なら始める前に戻す。動かした物体 (いなければ nullptr) を返す
		const SceneObject* gizmoEnd(GraphicsEngine& engine, bool cancel);
		const SceneObject* gizmoObject() const { return gizmoTarget().object; }
		// 掴めるところの画面の位置 (テスト用): { "x": [px, py], … }
		Json gizmoHandles(const GizmoView& v) const { return m_gizmo.handles(gizmoTarget(), v); }

		ResourceViewer& viewer() { return m_viewer; }
		// プレビューが表示する途中の時点。ビューポートの分は viewer() の設定から取る。render の前に呼ぶ
		void            setPreviewPoints(std::vector<ResultPoint> points) { m_previewPoints = std::move(points); }
		bool            viewerOk() const { return m_viewerOk; }

		Gfx::Rg::GraphAsset&            graph()     { return *m_graph; }
		Gfx::Rg::PipelineLibrary&       pipelines() { return *m_pipelines; }
		Gfx::Rg::Executor&              executor()  { return *m_executor; }
		const Gfx::Rg::CompileOptions&  compileOptions() const { return m_options; }
		const std::filesystem::path&    assetRoot() const { return m_root; }
		const std::string&              graphFile() const { return m_graphFile; }

		// プロジェクトのパイプラインのアセット (pipelines/*.json。区切りは "/")
		std::vector<std::string> pipelineFiles() const;

		// エラーの記録の新しい分 (ログに出す)
		std::vector<std::string> takeNewErrors();

		// ---- IDrawListProvider ----
		void         draw(const Gfx::Rg::DrawListQuery& query, const Gfx::Rg::DrawContext& ctx) override;
		BufferHandle constants(const std::string& source, const Gfx::Rg::DrawContext& ctx) override;

		// パイプラインのレイアウトを変えた (物体ごとのリソースを調べ直す)
		void invalidateResources() { m_nodeRes.invalidate(); }

	private:
		// 1 回の描画 (立方体、またはモデルの (ノード, サブメッシュ))
		struct DrawItem
		{
			BufferHandle vb, ib;
			GfxFormat    indexFormat = GfxFormat::R32_Uint;
			uint32_t     indexCount  = 0;
			uint32_t     indexOffset = 0;
			BufferHandle cb;          // ワールド行列と色 (common.hlsli の Object)
			std::vector<std::string> layers;   // 描くレイヤー (Scene の drawLayersOf)
			std::string  slot;        // スロットの名前 (立方体は "Default")
			const Json*  imported = nullptr;   // スロットの取り込んだ値 (m_imported の中。なければ null)
			std::map<std::string, Json> objectParams, slotParams;   // 描画ノードの layer → 物体 / スロットの値
			std::map<std::string, NodeResources::Cache> resources;  // 描画ノードの layer → 物体ごとのリソース
			Mat4         world;       // どこにも描かれないときの印に使う
		};
		struct Object
		{
			std::string           id;
			bool                  visible = true;
			Mat4                  world;
			Mat4                  box;   // 選択の判定と印の箱 (単位の箱をワールドへ)
			std::vector<DrawItem> draws;
			bool                  light = false;   // ライトの物体 (描かず、印を描く)
			bool                  castShadow = true;
		};
		struct DrawSource;   // ViewportRenderer.cpp
		// グラフのリソースに指定した画像 (editor.images)
		struct GraphImage
		{
			std::string resource, asset;
			bool        srgb = true;
		};
		// 途中の時点の写しを取るグラフ (見ているときだけ。グラフか時点が変わったら作り直す)
		struct PointGraph
		{
			std::vector<ResultPoint> points;
			uint64_t                 revision = 0;
			bool                     ok = false;
			Gfx::Rg::GraphDesc       desc;
			Gfx::Rg::CompiledGraph   compiled;
		};

		void addError(const std::string& message);   // takeNewErrors で出す
		// リソースビューアーで、グラフの結果の代わりに別のものを表示している
		bool viewerActive() const { return m_viewerOk && m_viewer.settings().enabled; }

		// ---- シーンの物体 (m_sceneDesc と m_models から m_objects を作り直す) ----
		void updateObjects(GraphicsEngine& engine);
		void updateDraws(GraphicsEngine& engine, const SceneObject& so, uint32_t lightMask, Object& o);
		void updateLights(const std::vector<Matrix>& world, const std::vector<bool>& visible, const LightLinks& links);
		void updateShadow(const SceneLight& light, const std::array<float, 3>& direction);
		// 物体の描くもの。モデルなら o.box も合わせる
		std::vector<DrawSource> drawSources(const SceneObject& so, Object& o) const;
		static void releaseDraws(GraphicsEngine& engine, Object& o, size_t keep);

		// ---- 描画 ----
		bool usePoints();   // 途中の時点を見ているなら m_points を用意して true
		void importImages(GraphicsEngine& engine, Gfx::Rg::FrameInputs& in);
		// どの描画ノードにも入らないメッシュ (レイヤーが空か、グラフにないレイヤーだけ) をピンクで重ねる
		void recordUnassigned(GraphicsEngine& engine, ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height,
		                      const Mat4& viewProj);
		// ライトの印 (薄い黄) と、選んでいる物体の印 (橙)
		void recordMarks(ICommandBuffer* cb, IRenderTarget* rt, uint32_t width, uint32_t height, const Mat4& viewProj);
		ViewportGizmo::Target gizmoTarget() const;   // 出さないときは object が nullptr

		GraphicsEngine* m_engine = nullptr;   // draw の中で使う (init から shutdown まで)

		// プロジェクトのアセット
		std::filesystem::path                     m_root;
		std::string                               m_graphFile;
		std::unique_ptr<Gfx::Rg::PipelineLibrary> m_pipelines;
		std::unique_ptr<Gfx::Rg::Executor>        m_executor;
		std::unique_ptr<Gfx::Rg::GraphAsset>      m_graph;
		Gfx::Rg::CompileOptions                   m_options;

		// シーン
		SceneDesc           m_sceneDesc;
		std::string         m_selection;
		std::vector<Object> m_objects;
		BufferHandle        m_vb, m_ib;   // 立方体
		ModelCache          m_models;
		std::map<std::string, std::vector<Json>> m_imported;   // モデルの ID → スロットごとの取り込んだ値
		uint64_t            m_paramsVersion = 1;                // 物体を作り直すたびに上げる (リソースの値の版)

		// パスに渡すもの
		FrameConstants          m_frame;
		LightSystem             m_lights;
		NodeResources           m_nodeRes;
		std::vector<GraphImage> m_images;
		uint64_t                m_imageRevision = ~0ull;
		bool                    m_shadowActive  = false;   // 影を落とすライトがある (平行光源 1 つ、シーン全体に 1 枚)

		// 重ねて描くもの、途中の結果の表示
		ResourceViewer           m_viewer;
		bool                     m_viewerOk = false;
		SelectionOutline         m_outline;
		bool                     m_outlineOk = false;
		UnassignedOverlay        m_unassigned;
		bool                     m_unassignedOk = false;
		ViewportGizmo            m_gizmo;
		std::vector<ResultPoint> m_previewPoints;
		PointGraph               m_points;

		// ログに出すエラー
		std::string m_errors;
		size_t      m_reportedPipelineErrors = 0;
		size_t      m_reportedExecutorErrors = 0;
	};
} // namespace Studio
