// ============================================================
//  editor/src/services/ProjectAssets.cpp
// ============================================================
#include "ProjectAssets.h"

#include "services/StringUtil.h"

#include "sunset/asset/model/ModelImporter.h"
#include "sunset/asset/texture/Texture.h"

#include <algorithm>
#include <format>

namespace Studio
{
	namespace fs = std::filesystem;
	namespace sa = Sunset::Asset;

	namespace
	{
		bool taken(const fs::path& p)
		{
			std::error_code ec;
			return fs::exists(p, ec) || fs::exists(sa::metaPathFor(p), ec);
		}

		// dir/<stem><ext> が使われていれば dir/<stem>-2<ext>、-3 … (ファイルにも .meta にも重ならない名前)
		fs::path uniqueName(const fs::path& dir, const std::string& stem, const std::string& ext)
		{
			fs::path p = dir / sa::pathFromUtf8(stem + ext);
			for (int n = 2; taken(p); ++n) {
				p = dir / sa::pathFromUtf8(stem + "-" + std::to_string(n) + ext);
			}
			return p;
		}

		// ファイル名の末尾から、登録されている拡張子 (".tar.gz" のような 2 段も) を除いた名前と拡張子
		std::pair<std::string, std::string> splitName(const fs::path& file, const sa::Importer& importer)
		{
			const std::string name = sa::pathToUtf8(file.filename());
			const std::string lower = toLowerAscii(name);
			for (const std::string& ext : importer.extensions()) {
				if (lower.size() > ext.size() && lower.ends_with(ext)) {
					return { name.substr(0, name.size() - ext.size()), name.substr(name.size() - ext.size()) };
				}
			}
			return { sa::pathToUtf8(file.stem()), sa::pathToUtf8(file.extension()) };
		}

		// テクスチャの .meta の settings に残す、書き出した内容のハッシュ
		constexpr const char* k_EmbeddedHash = "embeddedHash";
		std::string hashText(const std::string& bytes) { return std::format("{:016x}", sa::hash64(bytes)); }

		// 埋め込まれた画像を書き出す先。外部の参照でも、元のファイルの隣ではなく assets/ の中 (.meta の隣)
		fs::path embeddedDir(const sa::AssetRecord& model)
		{
			fs::path dir = sa::assetPathForMeta(model.metaFile);
			dir += ".textures";
			return dir;
		}

		// モデルが参照しているテクスチャのファイル
		fs::path texturePath(const sa::AssetRecord& model, const sa::TextureRef& texture)
		{
			const fs::path dir = texture.isEmbedded ? embeddedDir(model) : model.source.parent_path();
			return (dir / sa::pathFromUtf8(texture.path)).lexically_normal();
		}

		bool isMissingEmbedded(const sa::AssetRecord& record, const sa::Model& model)
		{
			for (const sa::MaterialSlot& s : model.slots) {
				for (const sa::TextureRef* t : { &s.baseColorTexture, &s.normalTexture, &s.metallicRoughnessTexture,
				                                 &s.occlusionTexture, &s.emissiveTexture }) {
					std::error_code ec;
					if (t->isEmbedded && !fs::is_regular_file(texturePath(record, *t), ec)) {
						return true;
					}
				}
			}
			return false;
		}
	} // namespace

	std::optional<std::string> assetIdOfModel(const std::string& model)
	{
		constexpr std::string_view prefix = "asset:";
		if (!model.starts_with(prefix) || model.size() != prefix.size() + 32) {
			return std::nullopt;
		}
		const std::string id = model.substr(prefix.size());
		if (!std::all_of(id.begin(), id.end(), [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); })) {
			return std::nullopt;
		}
		return id;
	}

	ProjectAssets::ProjectAssets()
	{
		m_registry.add(sa::makeModelImporter());
		m_registry.add(sa::makeTextureImporter());
		m_db = std::make_unique<sa::AssetDatabase>(m_registry);
	}

	void ProjectAssets::open(const fs::path& projectDir, AssetDiagnostics& diag)
	{
		m_root  = projectDir / "assets";
		m_cache = projectDir / "Cache" / "assets";
		std::error_code ec;
		fs::create_directories(m_root, ec);
		if (ec) {
			diag.errors.push_back(tr(Msg::AssetsFolderFailed, ec.message()));
		}
		rescan(diag);
	}

	void ProjectAssets::close()
	{
		m_db = std::make_unique<sa::AssetDatabase>(m_registry);
		m_root.clear();
		m_cache.clear();
	}

	sa::AssetDatabase::ScanResult ProjectAssets::rescan(AssetDiagnostics& diag)
	{
		if (!isOpen()) {
			return {};
		}
		sa::Diagnostics d;
		auto result = m_db->scan(m_root, d);
		diag.add(d);
		return result;
	}

	const sa::AssetRecord* ProjectAssets::find(const std::string& id) const
	{
		const std::optional<sa::Guid> g = sa::Guid::parse(id);
		return g ? m_db->find(*g) : nullptr;
	}

	nlohmann::json ProjectAssets::listJson() const
	{
		std::vector<const sa::AssetRecord*> records;
		for (const sa::AssetRecord& r : m_db->records()) {
			records.push_back(&r);
		}
		std::sort(records.begin(), records.end(), [](auto* a, auto* b) { return a->path < b->path; });
		nlohmann::json out = nlohmann::json::array();
		for (const sa::AssetRecord* r : records) {
			nlohmann::json j = {
				{ "id", r->id.toString() }, { "path", r->path }, { "importer", r->meta.importer },
				{ "external", r->meta.external() }, { "missing", r->missing },
				{ "cached", isOpen() && m_db->upToDate(*r, m_cache) },
			};
			if (r->meta.external()) {
				j["source"] = r->meta.source;
			}
			out.push_back(std::move(j));
		}
		return out;
	}

	std::vector<std::string> ProjectAssets::extensions(const std::string& importer) const
	{
		std::vector<std::string> out;
		for (const sa::Importer* imp : m_registry.all()) {
			if (importer.empty() || imp->name() == importer) {
				for (const std::string& e : imp->extensions()) {
					out.push_back(e);
				}
			}
		}
		return out;
	}

	bool ProjectAssets::importCopy(const fs::path& file, ImportResult& result, Text& error)
	{
		result = {};
		if (!isOpen()) {
			return error = tr(Msg::ProjectNotOpen), false;
		}
		std::error_code ec;
		if (!fs::is_regular_file(file, ec)) {
			return error = tr(Msg::FileMissing, sa::pathToUtf8(file)), false;
		}
		const sa::Importer* imp = m_registry.forFile(file);
		if (!imp) {
			return error = tr(Msg::ImportTypeUnsupported, sa::pathToUtf8(file.filename())), false;
		}

		// 参照しているファイル (モデルのテクスチャ、glTF の .bin)
		sa::Diagnostics refDiag;
		const std::vector<std::string> refs = imp->referencedFiles(file, refDiag);
		for (auto& w : refDiag.warnings) { result.warnings.push_back(w); }
		for (auto& e : refDiag.errors)   { result.warnings.push_back(e); }

		const auto [stem, ext] = splitName(file, *imp);
		// モデル (や参照のあるファイル) はフォルダにまとめる: assets/<名前>/<元のファイル名>
		fs::path dest;
		fs::path destDir = m_root;
		if (imp->name() == "model" || !refs.empty()) {
			destDir = uniqueName(m_root, stem, "");
			dest    = destDir / file.filename();
		} else {
			dest = uniqueName(m_root, stem, ext);
		}
		fs::create_directories(destDir, ec);
		if (!fs::copy_file(file, dest, fs::copy_options::overwrite_existing, ec)) {
			return error = tr(Msg::CopyFailed, sa::pathToUtf8(file), ec.message()), false;
		}

		const fs::path srcDir = file.parent_path();
		for (const std::string& ref : refs) {
			const fs::path rel = sa::pathFromUtf8(ref).lexically_normal();
			if (rel.empty() || rel.is_absolute() || rel.has_root_name() || *rel.begin() == "..") {
				result.warnings.push_back(tr(Msg::ImportOutsideSkipped, ref));
				continue;
			}
			const fs::path from = srcDir / rel;
			if (!fs::is_regular_file(from, ec)) {
				result.warnings.push_back(tr(Msg::ImportReferenceMissing, ref));
				continue;
			}
			const fs::path to = destDir / rel;
			if (fs::exists(to, ec)) {
				continue;   // 同じファイルを 2 回参照している
			}
			fs::create_directories(to.parent_path(), ec);
			if (!fs::copy_file(from, to, ec)) {
				result.warnings.push_back(tr(Msg::CopyFailed, ref, ec.message()));
				continue;
			}
			result.copied.push_back(sa::genericUtf8(to.lexically_relative(m_root)));
		}

		AssetDiagnostics diag;
		rescan(diag);
		for (auto& w : diag.warnings) { result.warnings.push_back(w); }
		result.path = sa::genericUtf8(dest.lexically_relative(m_root));
		const sa::AssetRecord* r = m_db->findByPath(result.path);
		if (!r) {
			return error = tr(Msg::ImportNotListed, result.path), false;
		}
		result.id = r->id.toString();
		return true;
	}

	bool ProjectAssets::importLink(const fs::path& file, ImportResult& result, Text& error)
	{
		result = {};
		if (!isOpen()) {
			return error = tr(Msg::ProjectNotOpen), false;
		}
		const sa::Importer* imp = m_registry.forFile(file);
		if (!imp) {
			return error = tr(Msg::ImportTypeUnsupported, sa::pathToUtf8(file.filename())), false;
		}
		const auto [stem, ext] = splitName(file, *imp);
		const std::string metaName = sa::genericUtf8(uniqueName(m_root, stem, ext).lexically_relative(m_root));
		sa::Guid id;
		if (!m_db->linkExternal(file, metaName, id, RawError(error))) {
			return false;
		}
		AssetDiagnostics diag;
		rescan(diag);
		for (auto& w : diag.warnings) { result.warnings.push_back(w); }
		result.id   = id.toString();
		result.path = metaName;
		return true;
	}

	std::shared_ptr<const sa::Model> ProjectAssets::loadModel(const sa::AssetRecord& record, const fs::path& cacheDir, AssetDiagnostics& diag,
	                                                          std::vector<sa::EmbeddedFile>* embedded) const
	{
		if (record.meta.importer != "model") {
			return diag.errors.push_back(tr(Msg::RecordNotModel, record.path, record.meta.importer)), nullptr;
		}
		// import はデータベースの表を使わないので、別の入れ物で呼ぶ (UI スレッドの scan と同時でもよい)
		const sa::AssetDatabase db(m_registry);
		const bool wasUpToDate = db.upToDate(record, cacheDir);
		fs::path artifact;
		sa::Diagnostics d;
		const bool imported = db.import(record, cacheDir, artifact, d);
		diag.add(d);
		if (!imported) {
			return nullptr;
		}
		auto model = std::make_shared<sa::Model>();
		Text error;
		if (!sa::loadModel(artifact, *model, RawError(error))) {
			return diag.errors.push_back(tr(Msg::CacheUnreadable, record.path, error)), nullptr;
		}
		if (embedded && (!wasUpToDate || isMissingEmbedded(record, *model))) {
			sa::Diagnostics embeddedDiag;
			*embedded = record.importer->embeddedFiles(record.source, embeddedDiag);
			diag.add(embeddedDiag);
		}
		return model;
	}

	std::vector<std::string> ProjectAssets::storeEmbedded(const std::string& modelId, const std::vector<sa::EmbeddedFile>& files,
	                                                      AssetDiagnostics& diag)
	{
		std::vector<std::string> written;
		const sa::AssetRecord* model = find(modelId);
		if (!model || files.empty()) {
			return written;
		}
		const fs::path dir = embeddedDir(*model);
		for (const sa::EmbeddedFile& f : files) {
			const fs::path    path     = dir / sa::pathFromUtf8(f.name);
			const fs::path    metaFile = sa::metaPathFor(path);
			const std::string shown    = sa::genericUtf8(path.lexically_relative(m_root));
			const std::string newHash  = hashText(f.bytes);

			// 前に書き出していれば、同じ ID のまま書き直す
			sa::AssetMeta   meta;
			sa::Diagnostics metaDiag;
			std::error_code ec;
			if (!fs::exists(metaFile, ec)) {
				meta.id       = sa::Guid::generate();
				meta.importer = "texture";
			} else if (!sa::readMeta(metaFile, meta, metaDiag)) {
				continue;   // 壊れた .meta は上書きしない (理由は scan が出している)
			}

			std::string current;
			if (fs::is_regular_file(path, ec) && sa::readFile(path, current)) {
				if (current == f.bytes) {
					continue;
				}
				const auto        it     = meta.settings.find(k_EmbeddedHash);
				const std::string stored = it != meta.settings.end() && it->is_string() ? it->get<std::string>() : std::string();
				if (stored != hashText(current)) {
					if (stored != newHash) {   // モデルの中の画像も変わった
						diag.warnings.push_back(tr(Msg::EmbeddedImageKept, shown));
					}
					continue;
				}
			}

			meta.settings[k_EmbeddedHash] = newHash;
			Text error;
			if (!sa::writeFileAtomic(path, f.bytes, RawError(error)) || !sa::writeMeta(metaFile, meta, RawError(error))) {
				diag.errors.push_back(tr(Msg::EmbeddedImageFailed, shown, error));
				continue;
			}
			written.push_back(meta.id.toString());
		}
		if (!written.empty()) {
			rescan(diag);
		}
		return written;
	}

	std::shared_ptr<const sa::Texture> ProjectAssets::loadTexture(const sa::AssetRecord& record, const fs::path& cacheDir, AssetDiagnostics& diag) const
	{
		if (record.meta.importer != "texture") {
			return diag.errors.push_back(tr(Msg::RecordNotTexture, record.path, record.meta.importer)), nullptr;
		}
		const sa::AssetDatabase db(m_registry);
		fs::path artifact;
		sa::Diagnostics d;
		const bool imported = db.import(record, cacheDir, artifact, d);
		diag.add(d);
		if (!imported) {
			return nullptr;
		}
		auto texture = std::make_shared<sa::Texture>();
		Text error;
		if (!sa::loadTexture(artifact, *texture, RawError(error))) {
			return diag.errors.push_back(tr(Msg::CacheUnreadable, record.path, error)), nullptr;
		}
		return texture;
	}

	const sa::AssetRecord* ProjectAssets::findReferenced(const sa::AssetRecord& model, const sa::TextureRef& texture) const
	{
		if (!texture.used()) {
			return nullptr;
		}
		// コピーで取り込んだモデルも外部の参照も、元のファイルの隣から探す (取り込んだテクスチャの source と比べる)
		const fs::path want = texturePath(model, texture);
		for (const sa::AssetRecord& r : m_db->records()) {
			if (!r.missing && r.source.lexically_normal() == want) {
				return &r;
			}
		}
		return nullptr;
	}
} // namespace Studio
