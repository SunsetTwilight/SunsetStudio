#pragma once
// ============================================================
//  editor/src/app/EditOutcome.h
//
//  グラフとパイプラインの編集の結果。編集のメソッドと、元に戻す / やり直すの両方で使う。
//  どの関数も描画スレッドで呼ぶ。失敗したら、前の内容のままにする。
// ============================================================
#include "EditorApp.h"
#include "GraphPrepare.h"
#include "services/Text.h"

namespace Studio
{
	// 編集の結果 (描画スレッドで作る)
	struct EditOutcome
	{
		bool                     ok   = false;
		BridgeError              code = BridgeError::InvalidParams;
		Text              message;
		Json                     result;
		Json                     before, after;   // 履歴に入れる内容
		std::vector<Text> warnings;
		PipelineEdits            pipelines;       // グラフと一緒に変えたパイプライン
	};

	// EditorGraph.cpp
	EditOutcome applyGraphEdit(ViewportRenderer& scene, const std::string& text, bool fillNames = false);

	// EditorPipelines.cpp
	EditOutcome applyPipelineEdit(ViewportRenderer& scene, const std::string& id, const Json& json);
	EditOutcome applyPipelineAssetEdit(ViewportRenderer& scene, const std::string& id, const Json& json);
	// ビューポートのシーンがないときの返答
	void replyNoScene(const Bridge::Reply& r);
} // namespace Studio
