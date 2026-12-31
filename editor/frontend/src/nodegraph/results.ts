// ============================================================
//  途中の時点の結果 (2026-12-29)
//
//  いくつものパスが同じテクスチャに重ねて描くので、パスやグループの結果は「どのパスのあとか」まで決めて表示する
//  (viewer.set / preview.open の after。C++ がそのパスの直後の写しを取る)。
//    groupTargets  グループの結果として表示できるテクスチャ (中のパスが最後に書いた時点)
//    followGroup   グループの中身やグラフが変わったあとの、同じテクスチャの時点
// ============================================================
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject } from '../state/graph';
import { previewTargets, type PreviewTarget } from './model';
import { tr } from '../i18n';

export function groupTargets(graph: JsonObject, members: string[]): PreviewTarget[] {
  const found = new Map<string, PreviewTarget>();
  for (const p of asArray(graph.passes).map(asObject)) {
    const id = `pass:${String(p.name ?? '')}`;
    if (!members.includes(id) || p.enabled === false) continue;
    // 並びの順に見るので、同じテクスチャは最後に書いたパスのものが残る
    for (const t of previewTargets(graph, id)) {
      if (t.role !== 'output') continue;
      found.delete(t.resource);
      found.set(t.resource, t);
    }
  }
  const rank = (t: PreviewTarget) => (t.resource === '$backbuffer' ? 0 : t.format.startsWith('D') ? 2 : 1);
  // 最後に描いたものを先頭にする (深度は後ろ)
  return [...found.values()].reverse().sort((a, b) => rank(a) - rank(b));
}

export function membersOf(graph: JsonObject, group: string): string[] {
  return asArray(asObject(asObject(graph.editor).groups)[group]).map(String);
}

// 表示しているグループの時点が今のグラフと違えば、直す内容を返す。同じなら null
export function followGroup(graph: JsonObject, shown: { resource: string; after: string; group: string }): { resource: string; after: string; group: string } | null {
  if (!shown.after) return null;
  const exists = asArray(graph.passes).some((p) => asObject(p).name === shown.after);
  if (!shown.group || membersOf(graph, shown.group).length === 0) {
    // グループを解いたら、そのパスの時点として続ける。パスもなくなったら、フレームの最後の内容にする (画面は最終出力と同じなので、そのまま)
    if (exists) return shown.group ? { ...shown, group: '' } : null;
    return shown.resource === '$backbuffer' ? null : { resource: shown.resource, after: '', group: '' };
  }
  const targets = groupTargets(graph, membersOf(graph, shown.group));
  if (targets.length === 0) return null;
  const t = targets.find((x) => x.resource === shown.resource) ?? targets[0];
  const after = t.after ?? '';
  return t.resource === shown.resource && after === shown.after ? null : { resource: t.resource, after, group: shown.group };
}

export function resultLabel(s: { resource: string; after?: string; group?: string }): string {
  const name = s.resource === '$backbuffer' ? tr('screen') : s.resource;
  return s.after ? tr('resultAt', name, s.group || s.after) : name;
}
