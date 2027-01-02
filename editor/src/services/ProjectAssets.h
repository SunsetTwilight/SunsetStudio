#pragma once
// ============================================================
//  editor/src/services/ProjectAssets.h
//
//  プロジェクトのアセットのライブラリ: SunsetAsset のデータベースを、プロジェクトの assets/ にかぶせる。
//    assets/            取り込んだファイル (モデル、テクスチャ) と .meta (ID と取り込みの設定。git で管理する)
//    Cache/assets/      取り込んだ結果 (<id>.bin。消してもよい。古ければ作り直す)
//
//    importCopy  ファイルを assets/ にコピーして取り込む。モデルは assets/<名前>/ のフォルダに入れ、
//                参照しているテクスチャなども同じ相対パスでコピーする (元のフォルダの外のものはコピーせず、警告)
//    importLink  コピーせず、外部のファイルを参照する .meta だけを assets/ に作る
//    loadModel   取り込み (古ければ作り直す) とモデルの読み込み。データベースを触らないので、別のスレッドから呼んでよい
//    storeEmbedded  モデルに埋め込まれた画像 (GLB など) を、.meta の隣の <モデル>.textures/ に書き出してテクスチャのアセットにする。
//                   .meta の settings.embeddedHash に書き出した内容のハッシュを残し、手を入れたファイルは上書きしない
//
//  シーンはモデルを "asset:<ID>" で参照する (Scene.h)。GPU も webview も使わないので単体テストできる。
//  scan / importCopy / importLink / storeEmbedded は 1 つのスレッド (UI スレッド) から呼ぶこと。
// ============================================================

#include "sunset/asset/AssetDatabase.h"
#include "sunset/asset/model/Model.h"
#include "sunset/asset/texture/Texture.h"
#include "Text.h"

#include <nlohmann/json.hpp>

#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace Studio
{
	// 取り込みや読み込みの結果の文
	struct AssetDiagnostics
	{
		std::vector<Text> errors;
		std::vector<Text> warnings;

		void add(const Sunset::Asset::Diagnostics& d)
		{
			errors.insert(errors.end(), d.errors.begin(), d.errors.end());
			warnings.insert(warnings.end(), d.warnings.begin(), d.warnings.end());
		}
	};

	class ProjectAssets
	{
	public:
		ProjectAssets();

		// projectDir/assets と projectDir/Cache/assets を使う (assets/ がなければ作る)。scan もする
		void open(const std::filesystem::path& projectDir, AssetDiagnostics& diag);
		void close();
		bool isOpen() const { return !m_root.empty(); }

		const std::filesystem::path& root() const     { return m_root; }
		const std::filesystem::path& cacheDir() const { return m_cache; }

		// assets/ を走査し直す (.meta のないファイルには作る)
		Sunset::Asset::AssetDatabase::ScanResult rescan(AssetDiagnostics& diag);

		const Sunset::Asset::AssetDatabase& database() const { return *m_db; }
		const Sunset::Asset::AssetRecord*   find(const std::string& id) const;

		// 一覧 (UI 用): [{ id, path, importer, external, source?, missing, cached }]。パスの順
		nlohmann::json listJson() const;

		struct ImportResult
		{
			std::string              id;        // 取り込んだアセットの ID
			std::string              path;      // assets/ からの相対パス
			std::vector<std::string> copied;    // 一緒にコピーしたファイル (assets/ からの相対パス)
			std::vector<Text> warnings;
		};
		bool importCopy(const std::filesystem::path& file, ImportResult& result, Text& error);
		bool importLink(const std::filesystem::path& file, ImportResult& result, Text& error);

		// 取り込める拡張子 (".fbx" など。ファイルの選択の絞り込み用)
		std::vector<std::string> extensions(const std::string& importer = {}) const;

		// モデルを読む (キャッシュが古ければ取り込み直す)。record と cacheDir はコピーしたものを渡す。
		// embedded には、書き出しが要る画像 (取り込み直したときと、書き出したファイルがないとき) を入れる。storeEmbedded に渡す。
		// 失敗したら nullptr (diag に理由)。どのスレッドから呼んでもよい (同じ ID を同時に読まないこと。取り込みの登録だけを使う)
		std::shared_ptr<const Sunset::Asset::Model> loadModel(const Sunset::Asset::AssetRecord& record,
		                                                       const std::filesystem::path& cacheDir,
		                                                       AssetDiagnostics& diag,
		                                                       std::vector<Sunset::Asset::EmbeddedFile>* embedded = nullptr) const;

		// loadModel の embedded を書き出す。新しく書いた / 書き直したテクスチャの ID を返す (UI スレッド)
		std::vector<std::string> storeEmbedded(const std::string& modelId, const std::vector<Sunset::Asset::EmbeddedFile>& files,
		                                       AssetDiagnostics& diag);

		// テクスチャを読む (loadModel と同じく、どのスレッドから呼んでもよい)
		std::shared_ptr<const Sunset::Asset::Texture> loadTexture(const Sunset::Asset::AssetRecord& record,
		                                                           const std::filesystem::path& cacheDir,
		                                                           AssetDiagnostics& diag) const;

		// モデルが参照しているテクスチャのアセット (埋め込まれた画像は、書き出したもの)。なければ nullptr
		const Sunset::Asset::AssetRecord* findReferenced(const Sunset::Asset::AssetRecord& model, const Sunset::Asset::TextureRef& texture) const;

	private:
		Sunset::Asset::ImporterRegistry               m_registry;
		std::unique_ptr<Sunset::Asset::AssetDatabase> m_db;
		std::filesystem::path                         m_root;
		std::filesystem::path                         m_cache;
	};

	// "asset:<ID>" の ID (小文字の 16 進 32 文字)。形が違えば nullopt
	std::optional<std::string> assetIdOfModel(const std::string& model);
} // namespace Studio
