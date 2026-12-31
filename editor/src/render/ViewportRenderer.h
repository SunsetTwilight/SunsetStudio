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

#include "GizmoOverlay.h"
#include "LightSystem.h"
#include "ModelCache.h"
#include "NodeResources.h"
#include "OrbitCamera.h"
#include "ResourceViewer.h"
#include "SelectionOutline.h"
#include "UnassignedOverlay.h"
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
#include <set>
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

		// シーンの物体を置き換える (M5-2)。asset:<ID> のモデルは setModel で届いてから描く。届くまでは何も描かない
		void setScene(GraphicsEngine& engine, const SceneDesc& scene);
		// 取り込んだモデルを入れる / 入れ替える (M5-3)。model が nullptr なら外す。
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

		// ---- ギズモ (選んでいる物体を動かす。形と計算は services/Gizmo) ----
		void          setGizmo(const GizmoSettings& s);
		GizmoSettings gizmo() const { return m_gizmo; }
		bool          gizmoDragging() const { return m_drag.active(); }
		// カーソルの下を明るくする (毎フレーム。x < 0 なら外)
		void          gizmoHover(const GizmoView& v, float x, float y);
		// 掴めるところなら始めて true
		bool          gizmoBegin(const GizmoView& v, float x, float y);
		// 動かして、描く物体に反映する。変わったら true
		bool          gizmoMove(GraphicsEngine& engine, const GizmoView& v, float x, float y, bool snap);
		// 終わる。cancel なら始める前に戻す。動かした物体 (いなければ nullptr) を返す
		const SceneObject* gizmoEnd(GraphicsEngine& engine, bool cancel);
		const SceneObject* gizmoObject() const;
		// 掴めるところの画面の位置 (テスト用): { "x": [px, py], … }
		Json          gizmoHandles(const GizmoView& v) const;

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
		// 自作の定数のノード: "const:<名前>@b<番号>"。値はグラフの editor.constants.<名前>.values (変数名で合わせる)
		BufferHandle customConstants(const std::string& source, const Gfx::Rg::DrawContext& ctx);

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
			bool                  light = false;   // ライトの物体 (描かず、印を描く。M5-5)
			bool                  castShadow = true;
		};
		static void releaseDraws(GraphicsEngine& engine, Object& o, size_t keep);
		void updateObjects(GraphicsEngine& engine);   // m_sceneDesc と m_models から m_objects を作り直す

		std::filesystem::path                     m_root;
		std::string                               m_graphFile;
		std::unique_ptr<Gfx::Rg::PipelineLibrary> m_pipelines;
		std::unique_ptr<Gfx::Rg::Executor>        m_executor;
		std::unique_ptr<Gfx::Rg::GraphAsset>      m_graph;
		Gfx::Rg::CompileOptions                   m_options;

		ResourceViewer      m_viewer;
		// 途中の時点の写しを取るグラフ (見ているときだけ。グラフか時点が変わったら作り直す)
		bool                      usePoints();
		std::vector<ResultPoint>  m_previewPoints, m_points;
		uint64_t                  m_pointsRevision = 0;
		bool                      m_pointsOk = false;
		Gfx::Rg::GraphDesc        m_pointsDesc;
		Gfx::Rg::CompiledGraph    m_pointsCompiled;
		bool                m_viewerOk = false;
		SelectionOutline    m_outline;
		bool                m_outlineOk = false;
		GizmoOverlay        m_gizmoOverlay;
		bool                m_gizmoOk = false;
		GizmoSettings       m_gizmo;
		GizmoDrag           m_drag;
		GizmoPart           m_gizmoHot = GizmoPart::None;
		float               m_gizmoPixel = 1;                    // 画面の拡大率 (gizmoHover で覚える)
		std::vector<GizmoShape> gizmoShapes(const GizmoView& v, GizmoPart hot) const;   // 出さないときは空
		UnassignedOverlay   m_unassigned;
		bool                m_unassignedOk = false;
		SceneDesc           m_sceneDesc;     // 選択の判定に使う
		std::string         m_selection;
		std::string         m_viewerError;
		BufferHandle        m_vb, m_ib, m_frameCB;
		std::vector<Object> m_objects;
		ModelCache          m_models;
		LightSystem         m_lights;
		NodeResources       m_nodeRes;
		std::map<std::string, std::vector<Json>> m_imported;   // モデルの ID → スロットごとの取り込んだ値
		uint64_t            m_paramsVersion = 1;                // 物体を作り直すたびに上げる (リソースの値の版)
		Float3              m_sunDirection { -0.396f, -0.880f, -0.264f };   // フレームの gLightDir (最初の平行光源。古いシェーダー用)
		// 平行光源の向きと照らさないパス (シーンの順)。最初の平行光源が照らさないパスには、照らすものの向きを入れたフレームの定数を渡す
		struct Sun { Float3 direction; std::vector<std::string> excludePasses; };
		std::vector<Sun>                    m_suns;
		std::map<std::string, BufferHandle> m_passFrameCBs;   // パスの名前
		std::set<std::string>               m_ownFrame;       // 今 m_passFrameCBs を使うパス
		// 影 (平行光源 1 つ、シーン全体に 1 枚): パスの view が "shadow" のとき、フレームの定数を光の視点にする
		bool                m_shadowActive = false;
		Mat4                m_shadowViewProj = Mat4::identity();
		BufferHandle        m_shadowFrameCB;
		struct CustomCB { BufferHandle buffer; uint32_t size = 0; uint64_t revision = 0, generation = 0; };
		std::map<std::string, CustomCB> m_customCBs;   // パイプライン + source
		// グラフのリソースに指定した画像 (editor.images) を渡す
		void importImages(GraphicsEngine& engine, Gfx::Rg::FrameInputs& in);
		struct GraphImage { std::string resource, asset; bool srgb = true; };
		std::vector<GraphImage> m_images;
		uint64_t                m_imageRevision = ~0ull;
		Json                m_constNodes;               // editor.constants
		uint64_t            m_constRevision = ~0ull;
		BufferHandle        m_zeroCB;                   // つないでいない定数 (すべて 0)
		GraphicsEngine*     m_engine = nullptr;   // draw の中で使う (init から shutdown まで)
		size_t              m_reportedPipelineErrors = 0;
		size_t              m_reportedExecutorErrors = 0;
	};
} // namespace Studio
