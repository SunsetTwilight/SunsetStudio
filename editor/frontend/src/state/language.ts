// ============================================================
//  言語の切り替え。ログ以外の文は、受け取ったときに文字列にしている (bridge/client.ts) ので、
//  出したままになる状態 (シーンやモデルのエラー、〇の ⚠ など) は読み直して、新しい言語の文にする
// ============================================================
import { call, redispatchStatus } from '../bridge/client';
import { loadShaderErrors } from './assets';
import { loadGraph } from './graph';
import { loadLibrary } from './library';
import { loadLightTypes } from './light';
import { loadPortTypes } from './portTypes';
import { loadScene } from './scene';
import { studioStore } from './store';

export async function switchLanguage(language: string): Promise<void> {
  studioStore.setLanguage((await call('app.setLanguage', { language })).language);
  redispatchStatus();
  await Promise.allSettled([loadLibrary(), loadLightTypes(), loadPortTypes(), loadShaderErrors(), ...(studioStore.get().graph ? [loadGraph()] : []), ...(studioStore.get().scene ? [loadScene()] : [])]);
}
