// ============================================================
//  editor/src/app/EditorProject.cpp
//
//  プロジェクトを作る、開く、閉じる。UI のレイアウトの保存と、ファイルを選ぶダイアログ。
//    project.info / project.recent / project.templates / project.open / project.migrate / project.create /
//    project.close / project.layout.get / project.layout.set
//    dialog.openProject / dialog.pickFolder
// ============================================================
#include "EditorApp.h"

#include "services/Language.h"
#include "host/FileDialog.h"

#include "gfx/rendergraph/GraphAsset.h"

#include <fstream>

#ifndef STUDIO_GFX_VERSION
#define STUDIO_GFX_VERSION ""
#endif

namespace Studio
{
	Json EditorApp::projectJson() const
	{
		if (!m_project) {
			return { { "open", false } };
		}
		return {
			{ "open",      true },
			{ "name",      m_project->desc.name },
			{ "file",      pathToUtf8(m_project->file) },
			{ "dir",       pathToUtf8(m_project->dir()) },
			{ "assetRoot", pathToUtf8(m_project->assetRoot()) },
			{ "engine",    m_project->desc.engine },
			{ "graph",     m_project->desc.viewportGraph },
			{ "legacyLayout", m_project->desc.legacyLayout() },
			{ "materialMigration", materialMigrationJson() },   // 古い形式のマテリアルを使うプロジェクトなら、移すもの
			{ "scene",     m_project->desc.viewportScene },
		};
	}

	void EditorApp::openProject(const std::filesystem::path& file, std::function<void(bool, const Json&, const std::string&)> done)
	{
		if (m_projectBusy) {
			return done(false, {}, "ほかのプロジェクトを開いています");
		}
		Project project;
		ProjectDiagnostics diag;
		if (!loadProject(file, project, diag, STUDIO_GFX_VERSION)) {
			std::string message = "プロジェクトを開けません: " + pathToUtf8(file);
			for (const auto& e : diag.errors) { message += "\n" + e; }
			return done(false, {}, message);
		}
		for (const auto& w : diag.warnings) {
			log("warning", "project", w);
		}

		ensureProjectSupport(project);   // ライトの種類のファイルがないプロジェクトに足す
		m_projectBusy = true;
		closeAllPreviews();   // 前のプロジェクトのリソースを表示している
		m_shaderErrors.clear();
		m_render.openProject(project.assetRoot(), project.desc.viewportGraph,
			[this, project, done](bool ok, const std::string& error) {
				// 描画スレッドから呼ばれる
				m_host.post([this, project, done, ok, error] {
					m_projectBusy = false;
					if (!ok) {
						m_project.reset();
						m_host.setTitle("SunsetEditor");
						m_host.emit("project.changed", projectJson());
						return done(false, {}, "プロジェクトのビューポートを作れません: " + error);
					}
					m_project = project;
					m_undo.clear();
					emitEditState();
					loadProjectScene();
					m_host.setTitle(project.desc.name + " - SunsetEditor");
					log("info", "project", tr("プロジェクトを開きました: {}", "Project opened: {}", pathToUtf8(project.file)));
					const Json info = projectJson();
					m_host.emit("project.changed", info);
					done(true, info, {});
				});
			});
	}

	void EditorApp::registerProjectMethods()
	{
		Bridge& b = m_host.bridge();
		auto reply = [](Bridge::Reply r) {
			return [r](bool ok, const Json& result, const std::string& error) {
				if (ok) {
					r.ok(result);
				} else    {
					r.error(BridgeError::InvalidParams, error);
				}
			};
		};

		b.registerMethod("project.info", [this](const Json&, Bridge::Reply r) { r.ok(projectJson()); });

		b.registerMethod("project.recent", [this](const Json&, Bridge::Reply r) {
			m_recent.load();
			Json list = Json::array();
			for (const auto& e : m_recent.entries()) {
				list.push_back({ { "file", pathToUtf8(e.file) }, { "name", e.name }, { "exists", e.exists } });
			}
			const std::filesystem::path docs = documentsFolder();
			r.ok({ { "projects", list }, { "defaultLocation", docs.empty() ? std::string() : pathToUtf8(docs / "SunsetStudio") } });
		});

		b.registerMethod("project.templates", [this](const Json&, Bridge::Reply r) {
			Json list = Json::array();
			std::error_code ec;
			for (const auto& e : std::filesystem::directory_iterator(m_options.templateRoot, ec)) {
				if (e.is_directory(ec)) {
					const std::string id = pathToUtf8(e.path().filename());
					const std::string label = id == "deferred" ? "ディファード (G-Buffer → ライティング → グリッド → 合成)"
					                        : id == "empty"    ? "空 (背景だけのグラフ、空のシーン)"
					                                           : id;
					list.push_back({ { "id", id }, { "label", label } });
				}
			}
			r.ok(list);
		});

		b.registerMethod("project.open", [this, reply](const Json& p, Bridge::Reply r) {
			const std::filesystem::path file = pathFromUtf8(p.at("file").get<std::string>());
			openProject(file, [this, r, reply](bool ok, const Json& result, const std::string& error) {
				if (ok) {
					m_recent.add(*m_project);
					m_recent.save();
				}
				reply(r)(ok, result, error);
			});
		});

		// 古い構成 (version 1、Assets/) のプロジェクトを、直下に並べる構成 (version 2) に移す。
		// 描画スレッドのシーンを閉じてから移し、開き直す (編集の履歴は消える)
		b.registerMethod("project.migrate", [this, reply](const Json&, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			if (m_projectBusy) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いています");
			}
			if (!m_project->desc.legacyLayout()) {
				return r.error(BridgeError::InvalidParams, "すでに新しい構成です");
			}
			closeAllPreviews();
			m_shaderErrors.clear();
			if (m_windows.viewportFrame) {
				floatViewport(false, -1, -1, [](bool, const std::string&) {});
			}
			m_projectBusy = true;
			m_render.closeProject([this, r, reply] {
				m_host.post([this, r, reply] {
					m_projectBusy = false;
					Project p = *m_project;
					std::vector<std::string> moved;
					std::string error;
					const bool migrated = migrateProjectLayout(p, moved, error);
					if (migrated) {
						std::string list;
						for (const auto& m : moved) { list += (list.empty() ? "" : ", ") + m; }
						log("info", "project", tr("新しい構成に移しました (Assets/ から直下へ: {})", "Moved to the new layout (from Assets/ to the project root: {})", list));
					} else {
						log("error", "project", tr("新しい構成に移せませんでした: {}", "Could not move to the new layout: {}", error));
					}
					// 移せても移せなくても開き直す
					openProject(p.file, [this, r, reply, migrated, error](bool ok, const Json& result, const std::string& err) {
						if (ok) {
							m_recent.add(*m_project);
							m_recent.save();
						}
						if (!migrated) {
							return r.error(BridgeError::InvalidParams, error);
						}
						reply(r)(ok, result, err);
					});
				});
			});
		});

		// location の下に <name>/<name>.sunsetproj を作り、テンプレートの中身を直下にコピーして開く
		b.registerMethod("project.create", [this, reply](const Json& p, Bridge::Reply r) {
			const std::string           name     = p.at("name").get<std::string>();
			const std::filesystem::path location = pathFromUtf8(p.at("location").get<std::string>());
			const std::string           tmpl     = p.value("template", std::string("deferred"));
			const bool                  remember = p.value("remember", true);
			if (tmpl.find_first_of("/\\.") != std::string::npos) {
				return r.error(BridgeError::InvalidParams, "テンプレートの名前が不正です: " + tmpl);
			}
			Project created;
			std::string error;
			if (!createProject(location, name, m_options.templateRoot / pathFromUtf8(tmpl), STUDIO_GFX_VERSION, created, error)) {
				return r.error(BridgeError::InvalidParams, error);
			}
			log("info", "project", tr("プロジェクトを作りました: {}", "Project created: {}", pathToUtf8(created.file)));
			openProject(created.file, [this, r, reply, remember](bool ok, const Json& result, const std::string& err) {
				if (ok && remember) {
					m_recent.add(*m_project);
					m_recent.save();
				}
				reply(r)(ok, result, err);
			});
		});

		b.registerMethod("project.close", [this](const Json&, Bridge::Reply r) {
			if (m_projectBusy) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いています");
			}
			closeAllPreviews();
			m_shaderErrors.clear();
			if (m_windows.viewportFrame) {
				floatViewport(false, -1, -1, [](bool, const std::string&) {});
			}
			m_render.closeProject([this, r] {
				m_host.post([this, r] {
					m_project.reset();
					m_undo.clear();
					emitEditState();
					loadProjectScene();
					m_host.setTitle("SunsetEditor");
					m_host.emit("project.changed", projectJson());
					r.ok(projectJson());
				});
			});
		});

		// パネルの配置 (UI が決めた JSON をそのまま Saved/Layout.json に置く)
		b.registerMethod("project.layout.get", [this](const Json&, Bridge::Reply r) {
			if (!m_project) {
				return r.ok({ { "layout", nullptr } });
			}
			std::string text;
			if (!Gfx::Rg::readTextFile(m_project->layoutFile(), text)) {
				return r.ok({ { "layout", nullptr } });
			}
			try {
				r.ok({ { "layout", Json::parse(text) } });
			} catch (const std::exception&) {
				r.ok({ { "layout", nullptr } });   // 壊れていたら既定の配置
			}
		});
		b.registerMethod("project.layout.set", [this](const Json& p, Bridge::Reply r) {
			if (!m_project) {
				return r.error(BridgeError::Unavailable, "プロジェクトを開いていません");
			}
			std::error_code ec;
			std::filesystem::create_directories(m_project->savedDir(), ec);
			std::ofstream f(m_project->layoutFile(), std::ios::binary | std::ios::trunc);
			if (!f || !(f << p.at("layout").dump(1))) {
				return r.error(BridgeError::Internal, "書き込めません: " + pathToUtf8(m_project->layoutFile()));
			}
			r.ok();
		});

		// ---- OS のダイアログ (UI スレッドで、閉じるまで戻らない) ----
		b.registerMethod("dialog.openProject", [this](const Json&, Bridge::Reply r) {
			const auto file = openProjectDialog(m_host.nativeWindow());
			r.ok({ { "file", file ? Json(pathToUtf8(*file)) : Json(nullptr) } });
		});
		b.registerMethod("dialog.pickFolder", [this](const Json& p, Bridge::Reply r) {
			const auto folder = pickFolderDialog(m_host.nativeWindow(), pathFromUtf8(p.value("initial", std::string())));
			r.ok({ { "folder", folder ? Json(pathToUtf8(*folder)) : Json(nullptr) } });
		});
	}
} // namespace Studio
