#pragma once
// ============================================================
//  editor/src/app/EditorApp.h
//
//  エディター全体の寿命。UI スレッド (main) で WebHost とビューポートのウィンドウを動かし、
//  描画スレッドでエンジンを動かす。JS から呼べるメソッド (Bridge) と、JS に送るイベントをここで登録する。
//
//  メソッド:  ui.ready / app.info / app.ping / viewport.setRect /
//             app.texts / app.setLanguage                                      (言語と、文のテーブル)
//             schema.types / schema.describe /
//             pipeline.list / pipeline.get / pipeline.update / pipeline.allocInput / pipeline.save   (パイプラインのアセット)
//             graph.get / graph.set / graph.save                               (ビューポートのレンダーグラフ)
//             project.info / project.recent / project.templates / project.open / project.create / project.close /
//             project.layout.get / project.layout.set / dialog.openProject / dialog.pickFolder   (プロジェクト)
//             project.migrate (Assets/ の古い構成を、直下に並べる構成に移す)
//             scene.get / scene.set / scene.save / scene.select / scene.pickAt (シーンのファイル)
//             edit.undo / edit.redo / edit.state                               (編集の履歴)
//             viewer.get / viewer.set                                          (リソースビューアー)
//             preview.open / preview.set / preview.setRect / preview.close / preview.list
//                                                                              (プレビュー: 別ウィンドウ / タブ)
//             viewport.float / viewport.state                                  (ビューポートを別ウィンドウにする)
//             window.minimize / window.toggleMaximize / window.close / window.startDrag / window.startResize /
//             window.devTools                                                  (UI が描くタイトルバー)
//             asset.list / asset.read / asset.write / asset.templates / asset.create / asset.openExternal /
//             shader.compile / shader.usages / shader.status                   (シェーダー / パイプラインの編集)
//             pass.linkage / pass.declare   (パスの入力 / 出力とシェーダーの宣言のつながり)
//             light.types / project.migrateMaterials                             (ライトの種類 / 古いプロジェクトの移行)
//             library.list / library.import / library.refresh / library.reimport / library.load
//                                                                              (アセットのライブラリ)
//  イベント:  log (エンジンとアプリのメッセージ) / engine.status (エンジンの初期化の結果) /
//             stats (フレーム時間とパスごとの GPU 時間) / graph.changed (グラフが切り替わった) /
//             project.changed (プロジェクトを開いた / 閉じた) / edit.changed (履歴の状態) /
//             pipeline.changed (元に戻す / やり直すでパイプラインが変わった) /
//             viewer.pixel (リソースビューアーのピクセルの値と状態) /
//             preview.changed (プレビューの一覧) / viewport.changed (ビューポートが別ウィンドウか) /
//             shader.status (シェーダーのコンパイルの成否が変わった) / shader.reloaded (コンパイルし直せた) /
//             scene.changed (シーンの版と保存の状態) / scene.picked (ビューポートのクリックで選んだ物体) /
//             library.changed (アセットの一覧かモデルの読み込みの状態が変わった) /
//             window.state (最大化の状態が変わった)
// ============================================================

#include "host/WebHost.h"
#include "services/BackgroundQueue.h"
#include "services/ProjectAssets.h"
#include "services/Project.h"
#include "services/Scene.h"
#include "services/Text.h"
#include "services/UndoStack.h"
#include "render/RenderThread.h"
#include "viewport/FloatingWindow.h"
#include "viewport/ViewportWindow.h"

#include <atomic>
#include <chrono>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace Studio
{
	// 起動時の設定 (コマンドラインと環境変数から作る)
	struct EditorOptions
	{
		std::filesystem::path              uiIndex;      // 配布用の UI (<exe>/ui/index.html)
		std::filesystem::path              templateRoot; // プロジェクトのテンプレートのフォルダ (開発時はソースの editor/templates)
		std::filesystem::path              projectFile;  // コマンドラインで渡されたプロジェクト (空なら起動画面)
		std::string uiDevUrl;            // STUDIO_UI_DEV_URL (Vite の開発サーバー)
		bool        devTools  = false;   // STUDIO_DEVTOOLS=1 / Debug ビルド
		bool        software  = false;   // --software / STUDIO_ADAPTER=software (WARP)
		bool        nativeTitleBar = false;   // --native-titlebar / STUDIO_NATIVE_TITLEBAR=1: OS のタイトルバーを使う (UI のタイトルバーを出さない)
		bool        smokeTest = false;   // --smoke-test: UI とエンジンとビューポートが動いたら終了する (自動テスト用)
		int         smokeTimeoutSec = 60;
		uint64_t    smokeFrames     = 30;   // スモークテストで描けたことにするフレーム数

		static EditorOptions fromEnvironment(int argc, char** argv);
	};

	struct AddPortRequest;   // EditorLinkage.cpp

	class EditorApp
	{
	public:
		explicit EditorApp(EditorOptions options) : m_options(std::move(options)) {}

		// ウィンドウを閉じるまで戻らない。戻り値はプロセスの終了コード
		int run();

	private:
		using Done       = std::function<void(bool ok, const Text& error)>;
		using ResultDone = std::function<void(bool ok, const Json& result, const Text& error)>;

		enum class EngineStatus { Starting, Ready, Failed };
		enum class SmokeStage { WaitProject, WaitFrames, Inspector, Graph, Viewer, Windows, Shader, WaitAfter, EmptyProject, EmptyFrames, EmptyShaders, Finished };

		// スモークテストの進み具合
		struct SmokeTest
		{
			SmokeStage stage          = SmokeStage::WaitProject;
			bool       uiReady        = false;
			bool       infoRequested  = false;
			bool       engineDone     = false;
			bool       engineOk       = false;
			bool       projectFailed  = false;
			bool       sceneReady     = false;   // テンプレートのシーンを既定のシーン (立方体 49 個) に置き換えた
			bool       viewerPinned   = false;
			int        windowStep     = 0;
			uint32_t   errorMark      = 0;       // 空のプロジェクトを開く前の、描画のエラーの数
			uint64_t   framesDrawn    = 0;
			uint64_t   frameMark      = 0;
			std::chrono::steady_clock::time_point viewerStart;
			std::chrono::steady_clock::time_point windowStart;
			std::filesystem::path                 dir;   // プロジェクトを作る一時フォルダ。終了時に消す
		};

		// シーン。描画スレッドにはコピーを渡す
		struct SceneState
		{
			SceneDesc   data;
			std::string file;
			Text error;           // 読めなかった理由 (空でなければ編集 / 保存を断る)
			std::string selection;
			uint64_t    revision = 0;
			bool        dirty    = false;
		};

		// 保存していない変更 (シーンの分は SceneState::dirty)
		struct UnsavedState
		{
			bool                     graph = false;
			std::vector<std::string> pipelines;
			bool                     busy           = false;
			bool                     again          = false;
			bool                     closeConfirmed = false;   // 閉じるときの確認に答えた (保存した / 破棄した)
		};

		struct ModelState
		{
			std::string       status;   // "loading" / "ready" / "error"
			Text       error;
			Json              info;     // ノード / メッシュ / 頂点 / 三角形 / スロットの数
			uint64_t          ticket = 0;
			std::vector<Json> imported;   // スロットごとの取り込んだ値 (描画ノードのリソースの既定)
		};
		struct TextureState
		{
			std::string status;   // "loading" / "ready" / "error"
			uint64_t    ticket = 0;
		};
		// アセットのライブラリ。取り込みは m_libraryWorker で行い、結果を UI スレッドで入れる
		struct LibraryState
		{
			ProjectAssets                       assets;
			uint64_t                            generation = 0;   // プロジェクトを開き直したら上げる (前のプロジェクトの結果を捨てる)
			std::map<std::string, ModelState>   models;
			std::map<std::string, TextureState> textures;
		};

		struct PreviewEntry
		{
			uint32_t                        id = 0;
			std::unique_ptr<FloatingWindow> window;
			ResourceViewer::Settings        settings;
			Text                            status;
			bool                            statusKnown = false;   // 描画スレッドから状態が届いた
			bool                            closing     = false;
		};
		struct PixelRect { int x = 0, y = 0, w = 0, h = 0; bool visible = false; };
		// 別ウィンドウ
		struct WindowState
		{
			std::vector<PreviewEntry>       previews;
			uint32_t                        nextPreviewId = 1;
			std::unique_ptr<FloatingWindow> viewportFrame;     // ビューポートを入れた別ウィンドウ (なければメインのウィンドウの中)
			bool                            viewportBusy = false;
			PixelRect                       viewportWebRect;   // Web のパネルの矩形 (戻すときに使う)
		};

		// 書いていないものは、UI スレッドから呼ぶ

		// ---- メソッドの登録 ----
		void registerMethods();
		void registerPipelineMethods();      // EditorPipelines.cpp
		void registerGraphMethods();         // EditorGraph.cpp
		void registerProjectMethods();       // EditorProject.cpp
		void registerEditMethods();          // EditorEdit.cpp
		void registerViewerMethods();        // EditorViewer.cpp
		void registerWindowMethods();        // EditorWindows.cpp
		void registerAssetMethods();         // EditorAssets.cpp
		void registerSceneMethods();         // EditorScene.cpp
		void registerSaveMethods();          // EditorSave.cpp
		void registerLibraryMethods();       // EditorLibrary.cpp
		void registerProjectFileMethods();   // EditorProjectFiles.cpp
		void registerLinkageMethods();       // EditorLinkage.cpp

		// ---- エンジンとログ (EditorApp.cpp) ----
		Json engineJson();   // m_engineMutex を取ってから呼ぶこと
		void onEngineInit(const RenderThread::InitResult& result);                                   // 描画スレッド
		void onEngineMessage(GfxMessageSeverity severity, int32_t id, const std::string& text);      // どのスレッドからでもよい
		void onStats(const RenderThread::FrameStats& stats);                                         // 描画スレッド
		// UI の log パネルと stderr に出す (どのスレッドからでもよい)
		void log(const char* level, const char* source, const Text& text, int32_t id = 0);

		// ---- プロジェクト (EditorProject.cpp / EditorProjectFiles.cpp) ----
		Json projectJson() const;
		void openProject(const std::filesystem::path& file, ResultDone done);
		void ensureProjectSupport(const Project& project);   // ライトの種類と common.hlsli がなければ、テンプレートから足す
		Json materialMigrationJson() const;                  // 古い形式のマテリアルを使うプロジェクトの移行 (なければ null)

		// ---- 編集の履歴 (EditorEdit.cpp) ----
		void recordEdit(UndoStack::Entry entry);   // どのスレッドからでもよい (UI スレッドで履歴に入れる)
		void emitEditState();

		// ---- 保存していない変更 (EditorSave.cpp) ----
		Json unsavedJson() const;
		void refreshUnsaved();   // 調べ直して unsaved.changed を送る
		void saveAll(ResultDone done);

		// ---- シーンとギズモ (EditorScene.cpp) ----
		Json sceneInfoJson() const;
		void emitSceneChanged();
		void pushSceneToRenderer();
		void loadProjectScene();   // プロジェクトを開いた / 閉じたとき
		void applySceneFromUndo(const SceneDesc& scene);
		void setGizmo(const GizmoSettings& s);   // 描画スレッドと UI に伝える
		void onGizmo(const SceneObject& object, bool done);
		bool onViewportKey(unsigned key, bool ctrl, bool shift);

		// ---- アセットのライブラリ (EditorLibrary.cpp) ----
		void openLibrary();   // プロジェクトを開いた / 閉じたとき
		Json libraryJson() const;
		void requestSceneModels();                    // シーンが使うモデルで、まだ読んでいないものを読む
		void requestModel(const std::string& id);     // 別のスレッドで取り込んで読み、描画スレッドに渡す
		void requestTexture(const std::string& id);   // 同じく、テクスチャ
		void onModelLoaded(uint64_t generation, const std::string& id, uint64_t ticket,
		                   std::shared_ptr<const Sunset::Asset::Model> model, const std::vector<Sunset::Asset::EmbeddedFile>& embedded,
		                   const AssetDiagnostics& diag, double ms);
		// モデルに埋め込まれた画像を assets/ に書き出し、読んであるテクスチャなら読み直す
		void storeEmbeddedImages(const std::string& modelId, const std::vector<Sunset::Asset::EmbeddedFile>& files);
		// 描画ノードのリソースの既定: モデルのスロットごとの取り込んだ値
		std::vector<Json> importedSlotValues(const std::string& modelId, const Sunset::Asset::Model& model) const;

		// ---- シェーダー (EditorAssets.cpp) ----
		// コンパイルのメッセージ (描画スレッド)。shader.compile の最中なら集めて true (ログに出さない)
		bool captureShaderMessage(int32_t id, const std::string& text);
		void onShaderStatus(const std::string& enginePath, bool ok, const std::string& text);

		// ---- シェーダーの宣言と〇 (EditorLinkage.cpp、描画スレッド) ----
		void declarePort(ViewportRenderer& scene, const std::string& pass, const std::string& kind, size_t index, const Bridge::Reply& r);
		void splitIo(GraphicsEngine& engine, ViewportRenderer& scene, const std::string& pass, const Bridge::Reply& r);
		void addPort(ViewportRenderer& scene, const AddPortRequest& request, const Bridge::Reply& r);

		// ---- リソースビューアー (EditorViewer.cpp) ----
		// 書かれた項目だけを settings に入れる。値が不正なら false (error に理由)
		static bool applyViewerPatch(const Json& patch, ResourceViewer::Settings& settings, Text& error);
		static Json viewerJson(const ResourceViewer::Settings& settings);

		// ---- 別ウィンドウ (EditorWindows.cpp) ----
		Json previewsJson() const;
		void emitPreviews();
		void updateWindowTitles();   // 言語を変えたとき
		void closePreview(uint32_t id);
		void closeAllPreviews();
		void onPreviewStatus(uint32_t id, const Text& status);
		// ビューポートを別ウィンドウにする / メインのウィンドウに戻す。x / y はスクリーン座標 (物理ピクセル、< 0 なら OS に任せる)
		void floatViewport(bool floating, int x, int y, Done done);
		// 終了の前に、別ウィンドウのスワップチェーンを解放してからウィンドウを壊す
		void releaseWindows(std::function<void()> done);

		// ---- 自動テスト (EditorSmokeTest.cpp) ----
		void startSmokeTest();
		void checkSmokeTest();
		void runInspectorSelfCheck(Done done);
		void runGraphSelfCheck(Done done);
		void runShaderSelfCheck(Done done);
		void runSceneSelfCheck(Done done);
		void compileSmokeShaders(std::vector<std::string> paths, Done done);

		// 宣言の順に意味がある: 後ろのものから壊すので、描画スレッド → ビューポート → WebView の順に終わる
		EditorOptions  m_options;
		WebHost        m_host;
		ViewportWindow m_viewport;
		RenderThread   m_render;
		int            m_exitCode = 0;
		std::chrono::steady_clock::time_point m_startTime = std::chrono::steady_clock::now();

		// ---- 描画スレッドも触る ----
		std::mutex               m_engineMutex;   // 下の 2 つ
		EngineStatus             m_engineStatus = EngineStatus::Starting;
		RenderThread::InitResult m_engineInfo;
		std::mutex               m_viewerMutex;   // 下の 1 つ
		Json                     m_viewerPixel;   // リソースビューアーの最新のピクセルの値
		std::atomic<uint32_t>    m_d3dProblems { 0 };      // D3D12 のエラー / 警告の数 (スモークテストで確認する)
		std::atomic<uint32_t>    m_viewportErrors { 0 };   // 描画のエラーのログの数 (スモークテストで、最初のフレームまでに 0 か確認する)

		// ---- UI スレッドだけが触る ----
		std::optional<Project>             m_project;
		RecentProjects                     m_recent { RecentProjects::defaultFile() };
		bool                               m_projectBusy = false;
		UndoStack                          m_undo;
		bool                               m_editBusy = false;
		std::map<std::string, std::string> m_shaderErrors;
		GizmoSettings                      m_gizmo;
		SceneState                         m_scene;
		UnsavedState                       m_unsaved;
		LibraryState                       m_library;
		WindowState                        m_windows;
		SmokeTest                          m_smoke;

		BackgroundQueue m_libraryWorker;   // 最後に置く (先に止まる)。run の終わりでも止める
	};
} // namespace Studio
