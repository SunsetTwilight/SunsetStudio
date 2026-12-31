// ============================================================
//  editor/src/host/FileDialog_win32.cpp  (IFileOpenDialog)
// ============================================================
#include "FileDialog.h"
#include "../services/Text.h"

#include <windows.h>
#include <shlobj.h>
#include <shobjidl.h>

namespace Studio
{
	namespace
	{
		template<typename T>
		struct ComPtr
		{
			T* p = nullptr;
			~ComPtr() { if (p) { p->Release(); } }
			T** operator&() { return &p; }
			T*  operator->() const { return p; }
			explicit operator bool() const { return p != nullptr; }
		};

		// COM は WebView2 が UI スレッドで初期化している。念のため、ここでも初期化する (同じモードなら参照が増えるだけ)
		struct ComScope
		{
			HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
			~ComScope() { if (SUCCEEDED(hr)) { CoUninitialize(); } }
		};

		std::wstring wide(const std::string& utf8)
		{
			std::wstring out(static_cast<size_t>(MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0)), L'\0');
			MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), static_cast<int>(out.size()));
			return out;
		}
		std::wstring wide(const Text& text) { return wide(text.str()); }

		std::optional<std::filesystem::path> runDialog(void* owner, bool folders, const std::filesystem::path& initial,
		                                               const std::vector<std::string>* assetExtensions = nullptr)
		{
			ComScope com;
			ComPtr<IFileOpenDialog> dlg;
			if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dlg)))) {
				return std::nullopt;
			}
			DWORD opts = 0;
			dlg->GetOptions(&opts);
			opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
			if (folders) {
				opts |= FOS_PICKFOLDERS;
			} else {
				opts |= FOS_FILEMUSTEXIST;
			}
			dlg->SetOptions(opts);
			std::string  extensions;
			std::wstring spec, label, all;   // 絞り込みの文字列は Show が終わるまで残す
			if (folders) {
				dlg->SetTitle(wide(tr(Msg::DialogProjectFolder)).c_str());
			} else if (assetExtensions) {
				dlg->SetTitle(wide(tr(Msg::DialogImport)).c_str());
				for (const std::string& e : *assetExtensions) {
					extensions += (extensions.empty() ? "*" : ";*") + e;
				}
				spec  = wide(extensions);
				label = wide(tr(Msg::DialogImportable, extensions));
				all   = wide(tr(Msg::DialogAllFiles));
				const COMDLG_FILTERSPEC filters[] = { { label.c_str(), spec.c_str() }, { all.c_str(), L"*.*" } };
				dlg->SetFileTypes(2, filters);
			} else {
				dlg->SetTitle(wide(tr(Msg::DialogOpenProject)).c_str());
				label = wide(tr(Msg::DialogProjectFiles));
				const COMDLG_FILTERSPEC filters[] = { { label.c_str(), L"*.sunsetproj" } };
				dlg->SetFileTypes(1, filters);
			}
			if (!initial.empty()) {
				ComPtr<IShellItem> folder;
				if (SUCCEEDED(SHCreateItemFromParsingName(initial.c_str(), nullptr, IID_PPV_ARGS(&folder)))) {
					dlg->SetFolder(folder.p);
				}
			}
			if (FAILED(dlg->Show(static_cast<HWND>(owner)))) {
				return std::nullopt;   // キャンセルも含む
			}
			ComPtr<IShellItem> item;
			if (FAILED(dlg->GetResult(&item))) {
				return std::nullopt;
			}
			PWSTR path = nullptr;
			if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) || !path) {
				return std::nullopt;
			}
			std::filesystem::path result(path);
			CoTaskMemFree(path);
			return result;
		}
	} // namespace

	std::optional<std::filesystem::path> openProjectDialog(void* ownerWindow)
	{
		return runDialog(ownerWindow, false, {});
	}

	std::optional<std::filesystem::path> pickFolderDialog(void* ownerWindow, const std::filesystem::path& initial)
	{
		return runDialog(ownerWindow, true, initial);
	}

	std::optional<std::filesystem::path> openAssetDialog(void* ownerWindow, const std::vector<std::string>& extensions)
	{
		return runDialog(ownerWindow, false, {}, &extensions);
	}

	std::filesystem::path documentsFolder()
	{
		PWSTR path = nullptr;
		std::filesystem::path result;
		if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Documents, 0, nullptr, &path)) && path) {
			result = path;
		}
		CoTaskMemFree(path);
		return result;
	}
} // namespace Studio
