// ============================================================
//  メニューから呼ぶ操作 (タイトルバー兼メニューバー)
//
//  失敗はログのパネルに出し、タイトルバーにも短く出す (studioStore.setCommandError)。
//  ツールバーにあった操作 (プロジェクトを閉じる、元に戻す / やり直す、ビューポートの切り離し …) もここに集めた。
// ============================================================
import { call, isConnected } from '../bridge/client';
import type { RecentProject } from '../bridge/protocol';
import { showPanel } from './dock';
import { errorText } from './graph';
import { loadLibrary } from './library';
import { studioStore } from './store';
import { tr } from '../i18n';

export function reportError(e: unknown) {
  const text = errorText(e);
  studioStore.addLog({ timeMs: performance.now(), level: 'error', source: 'ui', id: 0, text });
  studioStore.setCommandError(text);
}

async function run(fn: () => Promise<void>) {
  try {
    studioStore.setCommandError('');
    await fn();
  } catch (e) {
    reportError(e);
  }
}

// ---- 保存 ----
// 保存していないものをすべて書く (レンダーグラフ、パイプライン、シーン)。Ctrl+S
export const saveAll = () =>
  run(async () => {
    if (!studioStore.get().project?.open) return;
    const r = await call('project.saveAll');
    studioStore.setNotice(r.saved.length ? tr('savedList', r.saved.join(', ')) : tr('nothingUnsaved'));
  });

// 保存していない変更があれば確認を出し、答えのあとで next を続ける (プロジェクトを閉じる / 開く)
let afterPrompt: (() => Promise<void>) | null = null;
async function confirmUnsaved(next: () => Promise<void>) {
  if (studioStore.get().project?.open && studioStore.get().unsaved?.any) {
    afterPrompt = next;
    studioStore.setClosePrompt('project');
    return;
  }
  await next();
}

// 確認の答え。window はウィンドウを閉じるとき (C++ が app.closeRequested で頼んだもの)
export const answerClosePrompt = (action: 'save' | 'discard' | 'cancel') =>
  run(async () => {
    const kind = studioStore.get().closePrompt;
    studioStore.setClosePrompt(null);
    if (kind === 'window') {
      await call('app.closeAnswer', { action });
      return;
    }
    const next = afterPrompt;
    afterPrompt = null;
    if (action === 'cancel' || !next) return;
    if (action === 'save') await call('project.saveAll');
    await next();
  });

// ---- プロジェクト ----
export const closeProject = () =>
  run(() =>
    confirmUnsaved(async () => {
      studioStore.setProject(await call('project.close'));
    }),
  );

// 開いているプロジェクトがあれば閉じてから開く (別のプロジェクトのパネルやプレビューを残さない)
async function openFile(file: string) {
  await confirmUnsaved(async () => {
    if (studioStore.get().project?.open) studioStore.setProject(await call('project.close'));
    studioStore.setProject(await call('project.open', { file }));
  });
}

export const openProjectDialog = () =>
  run(async () => {
    const r = await call('dialog.openProject');
    if (r.file) await openFile(r.file);
  });

export const openRecent = (p: RecentProject) => run(() => openFile(p.file));

// 新しいプロジェクトは起動画面で作る (テンプレート、場所、名前を選ぶ)
export const newProject = closeProject;

export async function recentProjects(): Promise<RecentProject[]> {
  if (!isConnected()) return [];
  try {
    return (await call('project.recent')).projects;
  } catch {
    return [];
  }
}

export const saveScene = () =>
  run(async () => {
    await call('scene.save');
    const cur = studioStore.get().scene;
    if (cur) studioStore.setScene({ ...cur, dirty: false });
  });

export const importAsset = (mode: 'copy' | 'link') =>
  run(async () => {
    const r = await call('library.import', { mode });
    if (r.canceled) return;
    await loadLibrary();
    showPanel('library');
  });

// 古い構成のプロジェクトを、直下に並べる構成に移す (ファイルを動かすので確認する)
export const migrateProject = () =>
  run(async () => {
    const ok = window.confirm(
      tr('migrateAsk1') +
        tr('migrateAsk2') +
        tr('migrateAsk3'),
    );
    if (!ok) return;
    studioStore.setProject(await call('project.migrate'));
  });

// マテリアル (M5-4) のころのプロジェクトを、マテリアルなしの描画に移す (確認してから。ファイルを書き換えるので)
export const migrateMaterials = () =>
  run(async () => {
    const m = studioStore.get().project?.materialMigration;
    if (!m || m.changes.length === 0) return;
    const ok = window.confirm(
      tr('materialsAsk1') +
        tr('materialsAsk2') +
        m.changes.map((c) => `・${c}`).join('\n') +
        (m.manual.length ? tr('materialsAsk3') + m.manual.map((c) => `・${c}`).join('\n') : '') +
        tr('materialsAsk4'),
    );
    if (!ok) return;
    const r = await call('project.migrateMaterials');
    studioStore.setNotice(tr('materialsMigrated', r.written.length));
  });

// ---- 編集 ----
export const undoRedo = (undo: boolean) =>
  run(async () => {
    const r = await call(undo ? 'edit.undo' : 'edit.redo');
    studioStore.setEdit(r.state);
  });

// ---- ウィンドウ ----
export const floatViewport = (floating: boolean) =>
  run(async () => {
    const r = await call('viewport.float', { floating });
    studioStore.setViewportFloating(r.floating);
  });

export const minimizeWindow = () => run(async () => void (await call('window.minimize')));
export const toggleMaximize = () =>
  run(async () => {
    const r = await call('window.toggleMaximize');
    studioStore.setWindowMaximized(r.maximized);
  });
export const closeWindow = () => run(async () => void (await call('window.close')));
export const openDevTools = () => run(async () => void (await call('window.devTools')));

// ---- ヘルプ ----
export async function ping(): Promise<string> {
  const t0 = performance.now();
  try {
    await call('app.ping', { t: t0 });
    return `${(performance.now() - t0).toFixed(1)} ms`;
  } catch (e) {
    return errorText(e);
  }
}
