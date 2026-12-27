// ============================================================
//  ノードエディター: 流れの先頭の View (2026-12-27)
//
//  色や深度の流れは、最初に書くパスから始まる。その前に、描く先のテクスチャの View を必ず出す。
//  基本はテクスチャごとに 1 つ。editor.views に書いた組 (テクスチャの名前のリスト) だけ、1 つのノードにまとめる。
//  ノードはグラフから作り、保存するのは組と、動かしたときの位置だけ
//    ノードの id は view:<テクスチャ> (まとめたものは先頭のテクスチャ)。先頭のパスが変わっても位置は残る
//    線の id は v:<先頭のパス>:<出力の番号>。必ずどれかのパスへつながるので、切れない。
//    別のパスの受け取る〇へつなぐと、そのパスが先頭になる (flow.ts の connectHead)
// ============================================================
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject } from '../state/graph';
import { deriveFlow, portKey } from './flow';
import { savedPositions, sizeText, withPositions, type ModelEdge, type ModelNode, type XY } from './model';

export interface ViewRow {
  pass: string; // 最初に書くパスと、出力の番号
  index: number;
  name: string;
  res: string;
  format: string;
  size: string;
}
export interface ViewNodeData extends Record<string, unknown> {
  kind: 'view';
  rows: ViewRow[]; // 右の〇は out:<行の番号>
}

export const VIEW_WIDTH = 150; // 1 つだけのとき
export const VIEWS_WIDTH = 260; // まとめたとき
const SPACE = 14; // 並べるときの間
export const isViewId = (id: string) => id.startsWith('view:');
const isViewEdge = (id: string) => id.startsWith('v:');
export const cuttable = (ids: string[]) => ids.filter((id) => !isViewEdge(id));

// まとめる組。1 つのテクスチャは 1 つの組にだけ入る
export function readViewSets(g: JsonObject): string[][] {
  const taken = new Set<string>();
  return asArray(asObject(g.editor).views)
    .map((s) => asArray(s).filter((r): r is string => typeof r === 'string' && !taken.has(r) && !!taken.add(r)))
    .filter((s) => s.length > 1);
}
function withViewSets(g: JsonObject, sets: string[][]): JsonObject {
  const { views: _old, ...editor } = asObject(g.editor);
  void _old;
  const kept = sets.filter((s) => s.length > 1);
  return { ...g, editor: kept.length > 0 ? { ...editor, views: kept } : editor };
}

// モデルに、流れの先頭ごとの View と線を足す
export function withViews(model: { nodes: ModelNode[]; edges: ModelEdge[] }, graph: JsonObject): { nodes: ModelNode[]; edges: ModelEdge[] } {
  const links = deriveFlow(graph).links;
  const resources = asObject(graph.resources);
  const setOf = new Map(readViewSets(graph).flatMap((s, i) => s.map((r) => [r, i] as const)));
  const views = new Map<string, ViewRow[]>(); // ノードの id → 行
  const idOfSet = new Map<number, string>();
  for (const n of model.nodes) {
    const d = n.data;
    if (d.kind !== 'pass') continue;
    for (const r of d.outputs) {
      if (!r.through || !r.res || links.has(portKey('out', r.index, d.name))) continue;
      const desc = asObject(resources[r.res]);
      const row: ViewRow = { pass: d.name, index: r.index, name: r.name || r.res, res: r.res, format: r.res === '$backbuffer' ? '画面' : String(desc.format ?? ''), size: sizeText(desc) };
      const set = setOf.get(r.res);
      const joined = set === undefined ? undefined : idOfSet.get(set);
      if (joined) {
        views.get(joined)!.push(row);
        continue;
      }
      const id = views.has(`view:${r.res}`) ? `view:${r.res}@${d.name}` : `view:${r.res}`;
      views.set(id, [row]);
      if (set !== undefined) idOfSet.set(set, id);
    }
  }
  const nodes = [...views].map(([id, rows]): ModelNode => ({ id, data: { kind: 'view', rows }, width: rows.length > 1 ? VIEWS_WIDTH : VIEW_WIDTH, height: 40 + rows.length * 22 }));
  const edges = [...views].flatMap(([id, rows]) => rows.map((r, i): ModelEdge => ({ id: `v:${r.pass}:${r.index}`, source: id, sourceHandle: `out:${i}`, target: `pass:${r.pass}`, targetHandle: `thru:${r.index}`, label: '', write: true, res: r.res })));
  return { nodes: [...model.nodes, ...nodes], edges: [...model.edges, ...edges] };
}

// 位置を決めていない View は、つながる先のすぐ上に、横に並べて置く (ほかのノードがあれば、その上まで上げる)。
// 1 つだけ動かしてもほかがずれないように、動かしたものの場所も空けておく
export function viewPositions(nodes: { id: string; width: number; height: number }[], edges: { source: string; target: string }[], saved: Record<string, XY>, at: Record<string, XY>): Record<string, XY> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: Record<string, XY> = {};
  const placed = nodes.filter((n) => !isViewId(n.id) && at[n.id]).map((n) => ({ p: at[n.id], w: n.width, h: n.height }));
  const rows = new Map<string, typeof nodes>();
  for (const n of nodes) {
    if (!isViewId(n.id)) continue;
    const target = edges.find((e) => e.source === n.id)?.target ?? '';
    rows.set(target, [...(rows.get(target) ?? []), n]);
  }
  for (const [id, row] of rows) {
    const [target, to] = [byId.get(id), at[id] ?? [0, 0]];
    const w = row.reduce((s, n) => s + n.width + SPACE, -SPACE);
    const h = Math.max(...row.map((n) => n.height));
    const x = to[0] + ((target?.width ?? w) - w) / 2;
    let bottom = to[1] - 80;
    for (let i = 0; row.some((n) => !saved[n.id]) && i < 100; ++i) {
      const hit = placed.find((o) => o.p[0] < x + w && x < o.p[0] + o.w && o.p[1] < bottom + 30 && bottom - h < o.p[1] + o.h + 30);
      if (!hit) break;
      bottom = hit.p[1] - 40;
    }
    let left = x;
    for (const n of row) {
      out[n.id] = saved[n.id] ?? [left, bottom - n.height];
      placed.push({ p: out[n.id], w: n.width, h: n.height });
      left += n.width + SPACE;
    }
  }
  return out;
}

// 自動配置のあと、同じノードへつながる View を上から〇の順に並べ直す (線が交差しないように)
export function orderViews(nodes: { id: string; height: number }[], edges: { source: string; target: string }[], at: Record<string, XY>): Record<string, XY> {
  const out = { ...at };
  const rows = new Map<string, typeof nodes>();
  for (const n of nodes) {
    if (!isViewId(n.id) || !at[n.id]) continue;
    const target = edges.find((e) => e.source === n.id)?.target ?? '';
    rows.set(target, [...(rows.get(target) ?? []), n]);
  }
  for (const row of rows.values()) {
    const slots = row.map((n) => at[n.id]).sort((a, b) => a[1] - b[1]);
    let top = -Infinity;
    row.forEach((n, i) => {
      out[n.id] = [slots[i][0], Math.max(slots[i][1], top)];
      top = out[n.id][1] + n.height + SPACE;
    });
  }
  return out;
}

export type ViewNodeLike = { id: string; data: ModelNode['data'] };
const rowsOf = (n: ViewNodeLike) => (n.data.kind === 'view' ? n.data.rows : []);

// 選んだ View を 1 つにまとめる。動かしてあったものがあれば、その左上に置く
export function joinViews(g: JsonObject, views: ViewNodeLike[]): JsonObject {
  const res = [...new Set(views.flatMap(rowsOf).map((r) => r.res))];
  const next = { ...savedPositions(g) };
  const own = views.flatMap((v) => (next[v.id] ? [next[v.id]] : []));
  for (const v of views) delete next[v.id];
  if (own.length > 0) next[`view:${res[0]}`] = [Math.min(...own.map((p) => p[0])), Math.min(...own.map((p) => p[1]))];
  const sets = readViewSets(g).map((s) => s.filter((r) => !res.includes(r)));
  return withViewSets(withPositions(g, next), [...sets, res]);
}

// まとめた View をテクスチャごとに分ける。動かしてあれば、その場所から右へ並べる
export function splitViews(g: JsonObject, views: ViewNodeLike[]): JsonObject {
  const next = { ...savedPositions(g) };
  for (const v of views) {
    const p = next[v.id];
    if (p) rowsOf(v).forEach((r, i) => (next[`view:${r.res}`] = [p[0] + i * (VIEW_WIDTH + SPACE), p[1]]));
  }
  const res = new Set(views.flatMap(rowsOf).map((r) => r.res));
  return withViewSets(withPositions(g, next), readViewSets(g).map((s) => s.filter((r) => !res.has(r))));
}

// テクスチャの名前を変えたとき
export function renameViewRes(g: JsonObject, from: string, to: string): JsonObject {
  const saved = savedPositions(g);
  const key = `view:${from}`;
  const moved = saved[key] ? withPositions(g, Object.fromEntries(Object.entries(saved).map(([id, p]) => [id === key ? `view:${to}` : id, p]))) : g;
  const sets = readViewSets(g);
  return sets.some((s) => s.includes(from)) ? withViewSets(moved, sets.map((s) => s.map((r) => (r === from ? to : r)))) : moved;
}
