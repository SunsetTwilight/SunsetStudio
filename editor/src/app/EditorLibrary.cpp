// ============================================================
//  editor/src/app/EditorLibrary.cpp
//
//  アセットのライブラリ: プロジェクトの assets/ を SunsetAsset で管理し、モデルをシーンに置けるようにする。
//    library.list      アセットの一覧 (ID、パス、種類、外部の参照か、キャッシュが新しいか、モデルの読み込みの状態)
//    library.import    ファイルを取り込む (mode: "copy" = assets/ にコピー / "link" = 外部のファイルを参照)。
//                      file がなければファイルの選択ダイアログを開く
//    library.refresh   assets/ を走査し直し、元のファイルが変わったモデルを読み直す
//    library.reimport  キャッシュを消して取り込み直す (.meta の設定を変えたあとなど)
//    library.load      モデルを (まだなら) 読む。シーンに置く前に境界を知るため、情報を見るため
//  イベント: library.changed
//  モデルの取り込みと読み込みは別のスレッド (m_libraryWorker) で行い、結果を描画スレッドの ViewportRenderer に渡す。
//  シーンが "asset:<ID>" のモデルを使うと、まだ読んでいなければ読む (requestSceneModels)。
// ============================================================
#include "EditorApp.h"
#include "services/Text.h"
#include "services/NodeParams.h"

#include "host/FileDialog.h"

#include "sunset/asset/model/Model.h"

#include <algorithm>
#include <cmath>

namespace Studio
{
	namespace sa = Sunset::Asset;

	namespace
	{
		std::string base64(const std::string& in)
		{
			static const char* k = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
			std::string out;
			out.reserve((in.size() + 2) / 3 * 4);
			for (size_t i = 0; i < in.size(); i += 3) {
				uint32_t v = 0;
				for (size_t j = 0; j < 3; ++j) { v = v << 8 | (i + j < in.size() ? static_cast<uint8_t>(in[i + j]) : 0); }
				for (size_t j = 0; j < 4; ++j) { out += j <= in.size() - i ? k[v >> (18 - 6 * j) & 63] : '='; }
			}
			return out;
		}
		// 半透明 (Blend) のスロットの取り込んだ値で、描かないアルファの境目 (ディファードでは混ぜられないので、ほぼ透明なところだけ捨てる)
		constexpr float k_BlendAlphaCutoff = 0.01f;

		Json modelInfo(const sa::Model& m)
		{
			size_t vertices = 0, triangles = 0, morphs = 0;
			for (const sa::ModelMesh& mesh : m.meshes) {
				vertices  += mesh.vertexCount;
				triangles += mesh.indices.size() / 3;
				morphs    += mesh.morphs.size();
			}
			return {
				{ "nodes", m.nodes.size() }, { "meshes", m.meshes.size() }, { "vertices", vertices }, { "triangles", triangles },
				{ "slots", m.slots.size() }, { "skins", m.skins.size() }, { "morphs", morphs },
				{ "boundsMin", m.boundsMin }, { "boundsMax", m.boundsMax },
				{ "slotNames", [&] { Json a = Json::array(); for (const auto& s : m.slots) { a.push_back(s.name); } return a; }() },
			};
		}
	} // namespace

	void EditorApp::openLibrary()
	{
		++m_library.generation;
		m_library.models.clear();
		m_library.textures.clear();
		m_library.assets.close();
		if (m_project) {
			AssetDiagnostics diag;
			m_library.assets.open(m_project->dir(), diag);
			for (const auto& w : diag.warnings) { log("warning", "library", w); }
			for (const auto& e : diag.errors)   { log("error", "library", e); }
		}
		m_host.emit("library.changed", Json::object());
	}

	Json EditorApp::libraryJson() const
	{
		Json assets = m_library.assets.listJson();
		for (Json& a : assets) {
			auto it = m_library.models.find(a.at("id").get<std::string>());
			if (it == m_library.models.end()) {
				continue;
			}
			Json m = { { "status", it->second.status } };
			if (!it->second.error.empty()) { m["error"] = it->second.error; }
			if (!it->second.info.is_null()) { m["info"] = it->second.info; }
			a["model"] = std::move(m);
		}
		return { { "assets", std::move(assets) }, { "extensions", m_library.assets.extensions() } };
	}

	void EditorApp::requestSceneModels()
	{
		for (const SceneObject& o : m_scene.data.objects) {
			if (const auto id = assetIdOfModel(o.model); id && !m_library.models.contains(*id)) {
				requestModel(*id);
			}
		}
	}

	void EditorApp::requestModel(const std::string& id)
	{
		ModelState& st = m_library.models[id];
		const uint64_t ticket = ++st.ticket;
		st.info = nullptr;
		const sa::AssetRecord* rec = m_library.assets.find(id);
		if (!rec || rec->missing || rec->meta.importer != "model") {
			st.status = "error";
			st.error  = !rec ? tr(Msg::AssetMetaMissing) : rec->missing ? tr(Msg::AssetSourceMissing, rec->path)
			                                                                        : tr(Msg::AssetNotModel, rec->path);
			log("warning", "library", tr(Msg::ModelProblem, id, st.error));
			m_render.postScene([id](GraphicsEngine& engine, ViewportRenderer* scene) {
				if (scene) { scene->setModel(engine, id, nullptr); }
			});
			m_host.emit("library.changed", Json::object());
			return;
		}
		st.status = "loading";
		st.error.clear();
		const uint64_t generation = m_library.generation;
		m_libraryWorker.post([this, rec = *rec, cache = m_library.assets.cacheDir(), generation, id, ticket] {
			const auto start = std::chrono::steady_clock::now();
			AssetDiagnostics diag;
			auto embedded = std::make_shared<std::vector<sa::EmbeddedFile>>();
			std::shared_ptr<const sa::Model> model = m_library.assets.loadModel(rec, cache, diag, embedded.get());
			const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
			m_host.post([this, generation, id, ticket, model, embedded, diag, ms] {
				onModelLoaded(generation, id, ticket, model, *embedded, diag, ms);
			});
		});
		m_host.emit("library.changed", Json::object());
	}

	void EditorApp::onModelLoaded(uint64_t generation, const std::string& id, uint64_t ticket,
	                              std::shared_ptr<const sa::Model> model, const std::vector<sa::EmbeddedFile>& embedded,
	                              const AssetDiagnostics& diag, double ms)
	{
		if (generation != m_library.generation) {
			return;   // 前のプロジェクトの結果
		}
		auto it = m_library.models.find(id);
		if (it == m_library.models.end() || it->second.ticket != ticket) {
			return;   // 読み直しを頼んだあとに届いた古い結果
		}
		ModelState& st = it->second;
		for (const auto& w : diag.warnings) { log("warning", "library", w); }
		if (!model) {
			st.status = "error";
			st.error.clear();
			for (const auto& e : diag.errors) { addLine(st.error, e); }
			log("error", "library", tr(Msg::ModelLoadFailed, st.error));
		} else {
			st.status = "ready";
			st.error.clear();
			st.info   = modelInfo(*model);
			storeEmbeddedImages(id, embedded);   // 取り込んだ値は、書き出したテクスチャの ID を使う
			st.imported = importedSlotValues(id, *model);
			st.info["loadMs"] = std::round(ms * 10) / 10;
			const sa::AssetRecord* rec = m_library.assets.find(id);
			log("info", "library", tr(Msg::ModelLoaded,
			                          rec ? rec->path : id, st.info["triangles"].get<size_t>(), static_cast<int>(ms)));
		}
		m_render.postScene([id, model, imported = st.imported](GraphicsEngine& engine, ViewportRenderer* scene) {
			if (scene) { scene->setModel(engine, id, model.get(), imported); }
		});
		m_host.emit("library.changed", Json::object());
	}

	void EditorApp::storeEmbeddedImages(const std::string& modelId, const std::vector<sa::EmbeddedFile>& files)
	{
		if (files.empty()) {
			return;
		}
		AssetDiagnostics diag;
		const std::vector<std::string> written = m_library.assets.storeEmbedded(modelId, files, diag);
		for (const auto& w : diag.warnings) { log("warning", "library", w); }
		for (const auto& e : diag.errors)   { log("error", "library", e); }
		if (written.empty()) {
			return;
		}
		const sa::AssetRecord* rec = m_library.assets.find(modelId);
		log("info", "library", tr(Msg::EmbeddedImagesStored, rec ? rec->path : modelId, written.size()));
		for (const std::string& id : written) {
			if (m_library.textures.contains(id)) {   // 前の画像を読んである
				requestTexture(id);
			}
		}
	}

	std::vector<Json> EditorApp::importedSlotValues(const std::string& modelId, const sa::Model& model) const
	{
		std::vector<Json> out;
		const sa::AssetRecord* rec = m_library.assets.find(modelId);
		for (const sa::MaterialSlot& slot : model.slots) {
			ImportedSlot s;
			s.baseColor = slot.baseColor;
			s.metallic  = slot.metallic;
			s.roughness = slot.roughness;
			if (slot.alphaMode == sa::AlphaMode::Mask) {
				s.alphaCutoff = slot.alphaCutoff;
			} else if (slot.alphaMode == sa::AlphaMode::Blend) {
				s.alphaCutoff = k_BlendAlphaCutoff;
			}
			// 参照しているテクスチャが取り込まれていれば使う
			auto tex = [&](const sa::TextureRef& ref) -> std::string {
				if (!rec || !ref.used()) {
					return {};
				}
				const sa::AssetRecord* t = m_library.assets.findReferenced(*rec, ref);
				return t && t->meta.importer == "texture" ? t->id.toString() : std::string();
			};
			s.baseColorTexture         = tex(slot.baseColorTexture);
			s.normalTexture            = tex(slot.normalTexture);
			s.metallicRoughnessTexture = tex(slot.metallicRoughnessTexture);
			out.push_back(importedValues(s));
		}
		return out;
	}

	void EditorApp::requestTexture(const std::string& id)
	{
		TextureState& st = m_library.textures[id];
		const uint64_t ticket = ++st.ticket;
		const sa::AssetRecord* rec = m_library.assets.find(id);
		if (!rec || rec->missing || rec->meta.importer != "texture") {
			st.status = "error";
			const Text reason = !rec         ? tr(Msg::AssetNotFound)
			                  : rec->missing ? tr(Msg::AssetSourceMissing, rec->path)
			                                 : tr(Msg::AssetNotTexture, rec->path);
			log("warning", "library", tr(Msg::TextureProblem, id, reason));
			m_render.postScene([id](GraphicsEngine& engine, ViewportRenderer* scene) {
				if (scene) { scene->nodeResources().setTexture(engine, id, nullptr); }
			});
			return;
		}
		st.status = "loading";
		const uint64_t generation = m_library.generation;
		m_libraryWorker.post([this, rec = *rec, cache = m_library.assets.cacheDir(), generation, id, ticket] {
			AssetDiagnostics diag;
			std::shared_ptr<const sa::Texture> texture = m_library.assets.loadTexture(rec, cache, diag);
			m_host.post([this, generation, id, ticket, texture, diag] {
				if (generation != m_library.generation) {
					return;
				}
				auto it = m_library.textures.find(id);
				if (it == m_library.textures.end() || it->second.ticket != ticket) {
					return;
				}
				it->second.status = texture ? "ready" : "error";
				for (const auto& w : diag.warnings) { log("warning", "library", w); }
				for (const auto& e : diag.errors)   { log("error", "library", tr(Msg::TextureLoadFailed, e)); }
				m_render.postScene([id, texture](GraphicsEngine& engine, ViewportRenderer* scene) {
					if (scene) { scene->nodeResources().setTexture(engine, id, texture); }
				});
			});
		});
	}

	void EditorApp::registerLibraryMethods()
	{
		Bridge& b = m_host.bridge();

		b.registerMethod("library.list", [this](const Json&, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			r.ok(libraryJson());
		});

		b.registerMethod("library.import", [this](const Json& p, Bridge::Reply r) {
			if (!m_project || !m_library.assets.isOpen()) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			const std::string mode = p.value("mode", std::string("copy"));
			if (mode != "copy" && mode != "link") {
				return r.error(BridgeError::InvalidParams, tr(Msg::ImportModeInvalid));
			}
			std::filesystem::path file;
			if (p.contains("file") && p.at("file").is_string()) {
				file = pathFromUtf8(p.at("file").get<std::string>());
			} else {
				const auto picked = openAssetDialog(m_host.nativeWindow(), m_library.assets.extensions());
				if (!picked) {
					return r.ok({ { "canceled", true } });
				}
				file = *picked;
			}
			ProjectAssets::ImportResult result;
			Text error;
			const bool ok = mode == "copy" ? m_library.assets.importCopy(file, result, error) : m_library.assets.importLink(file, result, error);
			if (!ok) {
				return r.error(BridgeError::InvalidParams, tr(Msg::ImportFailed, error));
			}
			for (const auto& w : result.warnings) {
				log("warning", "library", w);
			}
			Text done = mode == "copy" ? tr(Msg::AssetImported, result.path)
			                           : tr(Msg::AssetLinked, result.path);
			if (!result.copied.empty()) {
				done = tr(Msg::AssetAlsoCopied, done, result.copied.size());
			}
			log("info", "library", done);
			m_host.emit("library.changed", Json::object());
			r.ok({ { "id", result.id }, { "path", result.path }, { "copied", result.copied }, { "warnings", result.warnings } });
		});

		// ノードとインスペクターに出す小さな画像 (長い辺が 128 まで)
		b.registerMethod("library.thumbnail", [this](const Json& p, Bridge::Reply r) {
			if (!m_project || !m_library.assets.isOpen()) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			const sa::AssetRecord* rec = m_library.assets.find(p.value("id", std::string()));
			if (!rec || rec->missing || rec->meta.importer != "texture") {
				return r.error(BridgeError::InvalidParams, tr(Msg::ImageAssetMissing));
			}
			m_libraryWorker.post([this, r, rec = *rec, cache = m_library.assets.cacheDir()] {
				AssetDiagnostics diag;
				const std::shared_ptr<const sa::Texture> t = m_library.assets.loadTexture(rec, cache, diag);
				Json out;
				if (t && t->width > 0 && t->height > 0 && t->rgba.size() >= size_t(t->width) * t->height * 4) {
					const uint32_t w = t->width, h = t->height, longest = std::max(w, h);
					const uint32_t tw = longest <= 128 ? w : std::max(1u, w * 128 / longest);
					const uint32_t th = longest <= 128 ? h : std::max(1u, h * 128 / longest);
					std::string px(size_t(tw) * th * 4, '\0');
					for (uint32_t y = 0; y < th; ++y) {
						for (uint32_t x = 0; x < tw; ++x) {
							// 縮める範囲の平均
							const uint32_t x0 = uint32_t(uint64_t(x) * w / tw), x1 = std::max(x0 + 1, uint32_t(uint64_t(x + 1) * w / tw));
							const uint32_t y0 = uint32_t(uint64_t(y) * h / th), y1 = std::max(y0 + 1, uint32_t(uint64_t(y + 1) * h / th));
							uint64_t sum[4] = {};
							for (uint32_t sy = y0; sy < y1; ++sy) {
								for (uint32_t sx = x0; sx < x1; ++sx) {
									for (int c = 0; c < 4; ++c) { sum[c] += t->rgba[(size_t(sy) * w + sx) * 4 + c]; }
								}
							}
							const uint64_t n = uint64_t(x1 - x0) * (y1 - y0);
							for (int c = 0; c < 4; ++c) {
								px[(size_t(y) * tw + x) * 4 + c] = static_cast<char>(sum[c] / n);
							}
						}
					}
					out = { { "width", tw }, { "height", th }, { "sourceWidth", w }, { "sourceHeight", h }, { "rgba", base64(px) } };
				}
				m_host.post([r, out] {
					if (out.is_null()) {
						return r.error(BridgeError::Internal, tr(Msg::ImageUnreadable));
					}
					r.ok(out);
				});
			});
		});

		b.registerMethod("library.refresh", [this](const Json&, Bridge::Reply r) {
			if (!m_project || !m_library.assets.isOpen()) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			AssetDiagnostics diag;
			const auto scan = m_library.assets.rescan(diag);
			for (const auto& w : diag.warnings) { log("warning", "library", w); }
			for (const auto& e : diag.errors)   { log("error", "library", e); }
			// 読んだことのあるモデルで、元のファイル / 設定が変わったもの (や、消えた / 戻ったもの) を読み直す
			std::vector<std::string> reload;
			for (const auto& [id, st] : m_library.models) {
				const sa::AssetRecord* rec = m_library.assets.find(id);
				const bool stale = !rec || rec->missing ? st.status != "error"
				                                        : st.status == "error" || !m_library.assets.database().upToDate(*rec, m_library.assets.cacheDir());
				if (stale && st.status != "loading") {
					reload.push_back(id);
				}
			}
			for (const auto& id : reload) {
				requestModel(id);
			}
			// 読んだことのあるテクスチャで、元のファイル / 設定が変わったもの
			std::vector<std::string> reloadTextures;
			for (const auto& [id, st] : m_library.textures) {
				const sa::AssetRecord* rec = m_library.assets.find(id);
				if (st.status != "loading" && rec && !rec->missing && !m_library.assets.database().upToDate(*rec, m_library.assets.cacheDir())) {
					reloadTextures.push_back(id);
				}
			}
			for (const auto& id : reloadTextures) {
				requestTexture(id);
			}
			m_host.emit("library.changed", Json::object());
			r.ok({ { "created", scan.created }, { "reIded", scan.reIded }, { "reloaded", reload } });
		});

		b.registerMethod("library.load", [this](const Json& p, Bridge::Reply r) {
			if (!m_project || !m_library.assets.isOpen()) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			const std::string id = p.value("id", std::string());
			if (!m_library.assets.find(id)) {
				return r.error(BridgeError::InvalidParams, tr(Msg::AssetIdMissing, id));
			}
			auto it = m_library.models.find(id);
			if (it == m_library.models.end() || it->second.status == "error") {
				requestModel(id);
			}
			r.ok({ { "id", id }, { "status", m_library.models[id].status } });
		});

		b.registerMethod("library.reimport", [this](const Json& p, Bridge::Reply r) {
			if (!m_project || !m_library.assets.isOpen()) {
				return r.error(BridgeError::Unavailable, tr(Msg::ProjectNotOpen));
			}
			const std::string id = p.value("id", std::string());
			const sa::AssetRecord* rec = m_library.assets.find(id);
			if (!rec) {
				return r.error(BridgeError::InvalidParams, tr(Msg::AssetIdMissing, id));
			}
			std::error_code ec;
			std::filesystem::remove(sa::AssetDatabase::artifactPath(m_library.assets.cacheDir(), rec->id), ec);
			if (rec->meta.importer == "model") {
				requestModel(id);
			} else if (rec->meta.importer == "texture" && m_library.textures.contains(id)) {
				requestTexture(id);
			}
			m_host.emit("library.changed", Json::object());
			r.ok({ { "id", id } });
		});
	}
} // namespace Studio
