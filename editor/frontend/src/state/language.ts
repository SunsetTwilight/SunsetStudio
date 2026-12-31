// ============================================================
//  言語の切り替え。画面の文 (i18n) は、部品が自分で描き直す。C++ から届く文は、ログのほかは受け取ったときに
//  文字列にしている (bridge/client.ts) ので、出したままになる状態 (シーンやモデルのエラー、〇の ⚠ など) は読み直して、新しい言語の文にする
// ============================================================
import { call, redispatchStatus } from '../bridge/client';
import { loadShaderErrors } from './assets';
import { loadGraph } from './graph';
import { loadLibrary } from './library';
import { loadLightTypes } from './light';
import { loadPortTypes } from './portTypes';
import { retitlePanels } from './dock';
import { loadScene } from './scene';
import { studioStore } from './store';

export async function switchLanguage(language: string): Promise<void> {
  studioStore.setLanguage((await call('app.setLanguage', { language })).language);
  retitlePanels();
  redispatchStatus();
  await Promise.allSettled([call('edit.state').then(studioStore.setEdit), loadLibrary(), loadLightTypes(), loadPortTypes(), loadShaderErrors(), ...(studioStore.get().graph ? [loadGraph()] : []), ...(studioStore.get().scene ? [loadScene()] : [])]);
}
