// ============================================================
//  アセットのライブラリ (ProjectAssets) の単体テスト (GPU / webview 不要)
//  取り込むファイル (OBJ + .mtl + テクスチャ) はテストの中で書く。
// ============================================================
#include <doctest/doctest.h>
#include "services/ProjectAssets.h"
#include "services/Scene.h"

#include <algorithm>
#include <fstream>

using namespace Studio;
namespace fs = std::filesystem;

namespace
{
	fs::path freshDir(const char* name)
	{
		const fs::path p = fs::temp_directory_path() / name;
		std::error_code ec;
		fs::remove_all(p, ec);
		fs::create_directories(p);
		return p;
	}

	void writeText(const fs::path& p, const std::string& text)
	{
		fs::create_directories(p.parent_path());
		std::ofstream(p, std::ios::binary).write(text.data(), static_cast<std::streamsize>(text.size()));
	}

	// 2 × 2 の非圧縮 TGA
	std::string tga()
	{
		std::string t(18, '\0');
		t[2] = 2; t[12] = 2; t[14] = 2; t[16] = 32; t[17] = 0x28;
		t.append(16, '\x7f');
		return t;
	}

	bool contains(const std::vector<std::string>& v, const std::string& s)
	{
		return std::find(v.begin(), v.end(), s) != v.end();
	}
} // namespace

TEST_CASE("ライブラリ: OBJ をコピーで取り込み、.mtl とテクスチャも一緒にコピーする")
{
	const fs::path src = freshDir("studio_lib_src"), project = freshDir("studio_lib_project");
	writeText(src / "box.obj", "mtllib box.mtl\nv 0 0 0\nv 2 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nusemtl Red\nf 1/1 2/2 3/3\n");
	writeText(src / "box.mtl", "newmtl Red\nKd 1 0 0\nmap_Kd tex/red.tga\n");
	writeText(src / "tex" / "red.tga", tga());

	ProjectAssets lib;
	AssetDiagnostics diag;
	lib.open(project, diag);
	REQUIRE(lib.isOpen());
	CHECK(fs::is_directory(project / "assets"));

	ProjectAssets::ImportResult r;
	Text error;
	REQUIRE_MESSAGE(lib.importCopy(src / "box.obj", r, error), error);
	CHECK(r.path == "box/box.obj");
	CHECK(contains(r.copied, "box/box.mtl"));
	CHECK(contains(r.copied, "box/tex/red.tga"));
	CHECK(fs::exists(project / "assets" / "box" / "box.obj.meta"));
	CHECK(fs::exists(project / "assets" / "box" / "tex" / "red.tga.meta"));   // テクスチャもアセットになる
	REQUIRE(r.id.size() == 32);
	CHECK(assetIdOfModel("asset:" + r.id) == r.id);

	// 一覧
	const nlohmann::json list = lib.listJson();
	REQUIRE(list.size() == 2);
	CHECK(list[0]["path"] == "box/box.obj");
	CHECK(list[0]["importer"] == "model");
	CHECK(list[0]["cached"] == false);
	CHECK(list[1]["importer"] == "texture");

	// 同じものをもう一度: 名前を変えて別のフォルダに
	ProjectAssets::ImportResult r2;
	REQUIRE(lib.importCopy(src / "box.obj", r2, error));
	CHECK(r2.path == "box-2/box.obj");
	CHECK(r2.id != r.id);

	// モデルを読む (キャッシュに入れる)
	const Sunset::Asset::AssetRecord* rec = lib.find(r.id);
	REQUIRE(rec);
	const auto model = lib.loadModel(*rec, lib.cacheDir(), diag);
	const std::string firstError = diag.errors.empty() ? std::string() : diag.errors[0].str();
	REQUIRE_MESSAGE(model, firstError);
	REQUIRE(model->slots.size() == 1);
	CHECK(model->slots[0].baseColor[0] == doctest::Approx(1.0f));
	CHECK(model->boundsMax[0] == doctest::Approx(2.0f));
	CHECK(fs::exists(project / "Cache" / "assets" / (r.id + ".bin")));
	for (const auto& a : lib.listJson()) {   // パスの順 ("box-2/" が "box/" より前)
		CHECK(a["cached"] == (a["id"] == r.id));
	}

	// テクスチャはモデルとして読めない
	const Sunset::Asset::AssetRecord* texRec = lib.database().findByPath("box/tex/red.tga");
	REQUIRE(texRec);
	AssetDiagnostics texDiag;
	CHECK_FALSE(lib.loadModel(*texRec, lib.cacheDir(), texDiag));
	CHECK_FALSE(texDiag.errors.empty());

	// 閉じて開き直しても同じ ID (.meta から)
	lib.close();
	CHECK_FALSE(lib.isOpen());
	lib.open(project, diag);
	REQUIRE(lib.find(r.id));
	CHECK(lib.find(r.id)->path == "box/box.obj");

	std::error_code ec;
	fs::remove_all(src, ec);
	fs::remove_all(project, ec);
}

TEST_CASE("ライブラリ: 外部のファイルを参照する (コピーしない)")
{
	const fs::path src = freshDir("studio_lib_ext_src"), project = freshDir("studio_lib_ext_project");
	writeText(src / "tri.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
	ProjectAssets lib;
	AssetDiagnostics diag;
	lib.open(project, diag);
	ProjectAssets::ImportResult r;
	Text error;
	REQUIRE_MESSAGE(lib.importLink(src / "tri.obj", r, error), error);
	CHECK(r.path == "tri.obj");
	CHECK_FALSE(fs::exists(project / "assets" / "tri.obj"));
	CHECK(fs::exists(project / "assets" / "tri.obj.meta"));
	const nlohmann::json list = lib.listJson();
	REQUIRE(list.size() == 1);
	CHECK(list[0]["external"] == true);
	CHECK(list[0]["missing"] == false);

	// 取り込めない種類
	writeText(src / "notes.txt", "x");
	CHECK_FALSE(lib.importLink(src / "notes.txt", r, error));
	CHECK_FALSE(lib.importCopy(src / "notes.txt", r, error));

	// 元のファイルがなくなると missing
	fs::remove(src / "tri.obj");
	lib.rescan(diag);
	CHECK(lib.listJson()[0]["missing"] == true);

	std::error_code ec;
	fs::remove_all(src, ec);
	fs::remove_all(project, ec);
}

TEST_CASE("ライブラリ: モデルに埋め込まれた画像を書き出して、テクスチャのアセットにする")
{
	const std::string red  = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	const std::string blue = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";
	auto gltf = [](const std::string& png) {
		return R"({"asset":{"version":"2.0"},"images":[{"name":"albedo","uri":"data:image/png;base64,)" + png +
		       R"("}],"textures":[{"source":0}],"materials":[{"pbrMetallicRoughness":{"baseColorTexture":{"index":0}}}]})";
	};
	const fs::path src = freshDir("studio_lib_emb_src"), project = freshDir("studio_lib_emb_project");
	writeText(src / "hero.gltf", gltf(red));

	ProjectAssets lib;
	AssetDiagnostics diag;
	lib.open(project, diag);

	// 読んで書き出し、スロットのテクスチャの ID を返す
	struct Loaded { std::string textureId; size_t embedded = 0, written = 0; };
	auto load = [&](const std::string& id) {
		Loaded out;
		std::vector<Sunset::Asset::EmbeddedFile> files;
		const auto model = lib.loadModel(*lib.find(id), lib.cacheDir(), diag, &files);
		REQUIRE(model);
		out.embedded = files.size();
		out.written  = lib.storeEmbedded(id, files, diag).size();
		const auto* t = lib.findReferenced(*lib.find(id), model->slots.at(0).baseColorTexture);
		out.textureId = t ? t->id.toString() : std::string();
		return out;
	};
	auto firstPixel = [&](const std::string& id) {
		const auto t = lib.loadTexture(*lib.find(id), lib.cacheDir(), diag);
		REQUIRE(t);
		return std::vector<int>{ t->rgba[0], t->rgba[1], t->rgba[2] };
	};

	ProjectAssets::ImportResult r;
	Text error;
	REQUIRE_MESSAGE(lib.importCopy(src / "hero.gltf", r, error), error);
	const fs::path texture = project / "assets" / "hero" / "hero.gltf.textures" / "albedo.png";
	const Loaded first = load(r.id);
	CHECK(first.written == 1);
	REQUIRE(first.textureId.size() == 32);
	CHECK(fs::is_regular_file(texture));
	CHECK(firstPixel(first.textureId) == std::vector<int>{ 255, 0, 0 });

	// キャッシュが新しければ取り出さない。キャッシュを消しても、同じ内容なら書かない
	CHECK(load(r.id).embedded == 0);
	fs::remove_all(lib.cacheDir());
	const Loaded again = load(r.id);
	CHECK(again.embedded == 1);
	CHECK(again.written == 0);
	CHECK(again.textureId == first.textureId);

	// 書き出したファイルを消すと、同じ ID で書き直す
	fs::remove(texture);
	lib.rescan(diag);
	const Loaded restored = load(r.id);
	CHECK(restored.written == 1);
	CHECK(restored.textureId == first.textureId);

	// モデルの中の画像が変わると、同じ ID のまま書き直す
	writeText(project / "assets" / "hero" / "hero.gltf", gltf(blue) + "\n");
	const Loaded changed = load(r.id);
	CHECK(changed.written == 1);
	CHECK(changed.textureId == first.textureId);
	CHECK(firstPixel(first.textureId) == std::vector<int>{ 0, 0, 255 });

	// 手を入れたファイルは上書きしない (モデルの画像も変わったときは警告)
	writeText(texture, tga());
	diag = {};
	fs::remove_all(lib.cacheDir());
	CHECK(load(r.id).written == 0);
	CHECK(diag.warnings.size() == 1);   // メッシュがない、だけ
	writeText(project / "assets" / "hero" / "hero.gltf", gltf(red) + "\n\n");
	diag = {};
	CHECK(load(r.id).written == 0);
	CHECK(diag.warnings.size() == 2);
	CHECK(fs::file_size(texture) == tga().size());

	// 外部の参照: 元のファイルの隣ではなく assets/ の中に書き出す
	ProjectAssets::ImportResult linked;
	REQUIRE_MESSAGE(lib.importLink(src / "hero.gltf", linked, error), error);
	const Loaded ext = load(linked.id);
	CHECK(ext.written == 1);
	CHECK(ext.textureId.size() == 32);
	CHECK(ext.textureId != first.textureId);
	CHECK(fs::is_regular_file(project / "assets" / "hero.gltf.textures" / "albedo.png"));
	CHECK_FALSE(fs::exists(src / "hero.gltf.textures"));

	std::error_code ec;
	fs::remove_all(src, ec);
	fs::remove_all(project, ec);
}

TEST_CASE("ライブラリ: シーンは asset:<ID> のモデルを受け付ける")
{
	CHECK(assetIdOfModel("asset:0123456789abcdef0123456789abcdef") == "0123456789abcdef0123456789abcdef");
	CHECK_FALSE(assetIdOfModel("asset:0123"));
	CHECK_FALSE(assetIdOfModel("asset:0123456789ABCDEF0123456789abcdef"));   // 小文字だけ
	CHECK_FALSE(assetIdOfModel("builtin:cube"));

	const nlohmann::json j = { { "version", 1 },
		{ "objects", { { { "id", "m" }, { "name", "M" }, { "model", "asset:0123456789abcdef0123456789abcdef" } },
		               { { "id", "x" }, { "name", "X" }, { "model", "hero.fbx" } } } } };
	SceneDesc scene;
	SceneDiagnostics diag;
	REQUIRE(sceneFromJson(j, scene, diag));
	REQUIRE(diag.warnings.size() == 1);   // 知らない形は x だけ
	CHECK(diag.warnings[0].str().rfind("objects[1].model", 0) == 0);
}
