#pragma once
// ============================================================
//  editor/src/app/GraphPrepare.h
//
//  グラフを切り替える前の準備と、一緒に変えたパイプラインの記録。どの関数も描画スレッドで呼ぶ。
// ============================================================
#include "render/ViewportRenderer.h"
#include "services/UndoStack.h"

#include <map>
#include <string>
#include <utility>
#include <vector>

namespace Studio
{
	// グラフの editor (エディターだけが使う情報) を JSON で返す
	Json editorOf(const Gfx::Rg::GraphDesc& g);

	// グラフの編集と一緒に変えたパイプライン (id → 前 / 後のアセットの JSON)。元に戻すときはグラフと一緒に戻す
	struct PipelineEdits
	{
		std::map<std::string, std::pair<Json, Json>> items;
		std::vector<std::string>                     warnings;
	};

	// グラフを切り替える前の準備: シェーダーの宣言に合わせてパイプラインの場所を足し、〇を足し、定数とサンプラーのつながりを反映する
	void prepareGraph(ViewportRenderer& scene, Gfx::Rg::GraphDesc& graph, PipelineEdits& edits);
	// パイプラインのアセットを json に差し替える
	bool setPipelineJson(ViewportRenderer& scene, const std::string& id, const Json& json);
	// edits で変えたパイプラインを、前の内容に戻す
	void revertPipelines(ViewportRenderer& scene, const PipelineEdits& edits);
	// グラフと、一緒に変えたパイプラインの履歴
	UndoStack::Entry graphEntry(const std::string& label, Json before, Json after, const PipelineEdits& edits);
} // namespace Studio
