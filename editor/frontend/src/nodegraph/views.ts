// ============================================================
//  ノードエディター: 流れの先頭の View (2026-12-27)
//
//  色や深度の流れは、最初に書くパスから始まる。その前に、描く先のテクスチャの View を必ず出す。
//  基本はテクスチャごとに 1 つ。editor.views に書いた組 (テクスチャの名前のリスト) だけ、1 つのノードにまとめる。
//  ノードはグラフから作り、保存するのは組と、動かしたときの位置だけ
//    ノードの id は view:<テクスチャ> (まとめたものは先頭のテクスチャ)。先頭のパスが変わっても位置は残る
//    線の id は v:<先頭のパス>:<出力の番号>。線は切れない (外すのは右クリックのメニュー)。
//    別のパスの受け取る〇へつなぐと、そのパスが先頭になる (flow.ts の connectHead)
//  View は勝手に動かさない (2026-12-29): どのパスのものかを editor.viewAt = { テクスチャ: [パス] } に持つ。
//    線をつないだり切ったりして別のパスが先頭になっても、そのパスには付かない。元の View は、未接続のまま残る。
//    付くのは、新しく作ったノードや〇と、自分で付けたときだけ。記録のないテクスチャ (前の版のグラフ) は、今の先頭に付いている
// ============================================================
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { canPassThrough, flowHeads, openTarget, type FlowHead, type TypeOf } from './flow';
import { savedPositions, sizeText, withPositions, type ModelEdge, type ModelNode, type XY } from './model';
import { tr } from '../i18n';

export interface ViewRow {
  pass: string; // 最初に書くパスと、出力の番号
  index: number;
  name: string;
  res: string;
  format: string;
  size: string;
  free?: boolean; // どのノードにもつながっていない (pass は、今そのテクスチャに描き始めるパス)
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

// ---- View がどのパスのものか ----
type ViewAt = Record<string, string[]>;
function readViewAt(g: JsonObject): ViewAt {
  return Object.fromEntries(Object.entries(asObject(asObject(g.editor).viewAt)).map(([res, v]) => [res, asArray(v).map(String)]));
}
const withViewAt = (g: JsonObject, at: ViewAt): JsonObject => ({ ...g, editor: { ...asObject(g.editor), viewAt: at } });
const byRes = (g: JsonObject) => {
  const out = new Map<string, FlowHead[]>();
  for (const h of flowHeads(g)) out.set(h.res, [...(out.get(h.res) ?? []), h]);
  return out;
};
const shownAt = (at: ViewAt, h: FlowHead) => !at[h.res] || at[h.res].includes(h.pass);
// 未接続のまま残っている View か
const isFree = (at: ViewAt, heads: FlowHead[]) => (at[heads[0].res]?.length ?? 0) > 0 && !heads.some((h) => shownAt(at, h));

// 編集 before → after のあとも、View を元のパスに残す。自分で付け替えたもの (viewAt を変えたもの) はそのまま使う
export function keepViews(before: JsonObject, after: JsonObject): JsonObject {
  const [was, now] = [readViewAt(before), readViewAt(after)];
  const [oldHeads, heads] = [byRes(before), byRes(after)];
  const [oldPasses, passes] = [passesOf(before), passesOf(after)];
  const [oldNames, names] = [oldPasses, passes].map((l) => l.map((p) => String(p.name)));
  // 名前を変えたパス
  const renamed = (p: string) => {
    const i = oldNames.indexOf(p);
    return i >= 0 && !names.includes(p) && names.length === oldNames.length && !oldNames.includes(names[i]) ? names[i] : p;
  };
  const back = new Map(oldNames.map((p) => [renamed(p), p]));
  const shown = [...oldHeads.values()].flat().filter((h) => shownAt(was, h)).map((h) => ({ ...h, pass: renamed(h.pass) }));
  const at: ViewAt = {};
  for (const [res, list] of heads) {
    if (now[res] && JSON.stringify(now[res]) !== JSON.stringify(was[res])) {
      at[res] = now[res];
      continue;
    }
    // 同じ〇が、別のテクスチャに描き始めるようになった: View も一緒に替わる
    const same = (h: FlowHead) => shown.some((o) => o.pass === h.pass && o.index === h.index && (o.res === res || !heads.get(o.res)?.some((x) => x.pass === h.pass)));
    const fresh = (h: FlowHead) => {
      const old = back.get(h.pass);
      const p = old === undefined ? undefined : oldPasses[oldNames.indexOf(old)];
      return !p || h.index >= asArray(p.outputs).length;
    };
    const own = list.filter((h) => same(h) || (!oldHeads.has(res) && fresh(h))).map((h) => h.pass);
    const prior = oldHeads.has(res) ? (was[res]?.map(renamed) ?? shown.filter((o) => o.res === res).map((o) => o.pass)) : [];
    const left = prior.filter((p) => !shown.some((o) => o.pass === p && o.res === res && [...heads.values()].flat().some((h) => h.pass === p && h.index === o.index && h.res !== res)));
    at[res] = [...new Set([...own, ...left])];
  }
  return Object.keys(at).length > 0 || Object.keys(now).length > 0 ? withViewAt(after, at) : after;
}

// before で View が出ていたテクスチャのうち、after で pass が先頭のものを pass に付ける (View の線を引いたとき)
export function moveViews(before: JsonObject, after: JsonObject, pass: string): JsonObject {
  const was = readViewAt(before);
  const old = byRes(before);
  const next = { ...readViewAt(after) };
  for (const h of flowHeads(after)) {
    const o = old.get(h.res);
    if (h.pass === pass && o && (o.some((x) => shownAt(was, x)) || isFree(was, o))) next[h.res] = [pass];
  }
  return withViewAt(after, next);
}

// View のない先頭の〇。index を省くと、そのパスの全部
export function bareHeads(g: JsonObject, pass: string, index?: number): { index: number; name: string }[] {
  const at = readViewAt(g);
  const linked = new Set(flowHeads(g).filter((h) => h.pass === pass).filter((h) => shownAt(at, h)).map((h) => h.index));
  const heads = new Map(flowHeads(g).filter((h) => h.pass === pass).map((h) => [h.index, h]));
  return asArray(passesOf(g).find((p) => p.name === pass)?.outputs)
    .map(asObject)
    .flatMap((r, i) => ((index === undefined || i === index) && !linked.has(i) && (heads.has(i) || (!r.res && canPassThrough(String(r.as ?? '')))) ? [{ index: i, name: String(r.name ?? '') || String(r.res ?? r.as ?? '') }] : []));
}

// 先頭の〇に View を付ける。テクスチャがまだなければ作る。未接続の View が残っていれば、それがつながる
export function addViews(g0: JsonObject, pass: string, indices: number[], typeOf?: TypeOf, pos?: XY): JsonObject {
  const g = indices.reduce((x, i) => openTarget(x, pass, i, typeOf), g0);
  const at = { ...readViewAt(g) };
  const saved = { ...savedPositions(g) };
  for (const h of flowHeads(g)) {
    if (h.pass !== pass || !indices.includes(h.index)) continue;
    at[h.res] = [pass];
    if (pos) saved[`view:${h.res}`] = pos;
  }
  return withViewAt(pos ? withPositions(g, saved) : g, at);
}

// View を外す。描き方は変わらない (そのノードが消してから描き始めるのは同じ)
export function removeViews(g: JsonObject, views: ViewNodeLike[]): JsonObject {
  const at = { ...readViewAt(g) };
  for (const h of flowHeads(g)) at[h.res] ??= [h.pass];
  for (const r of views.flatMap(rowsOf)) at[r.res] = r.free ? [] : at[r.res].filter((p) => p !== r.pass);
  return withViewAt(g, at);
}

// 新しく未接続になった View を、今見えている所に留める
export function pinFreeViews(g: JsonObject, shown: Record<string, XY>): JsonObject {
  const saved = savedPositions(g);
  const add: Record<string, XY> = {};
  for (const n of withViews({ nodes: [], edges: [] }, g).nodes) if (rowsOf(n).some((r) => r.free) && !saved[n.id] && shown[n.id]) add[n.id] = shown[n.id];
  return Object.keys(add).length > 0 ? withPositions(g, { ...saved, ...add }) : g;
}

// モデルに、流れの先頭の View と線を足す
export function withViews(model: { nodes: ModelNode[]; edges: ModelEdge[] }, graph: JsonObject): { nodes: ModelNode[]; edges: ModelEdge[] } {
  const resources = asObject(graph.resources);
  const at = readViewAt(graph);
  const setOf = new Map(readViewSets(graph).flatMap((s, i) => s.map((r) => [r, i] as const)));
  const views = new Map<string, ViewRow[]>(); // ノードの id → 行
  const idOfSet = new Map<number, string>();
  const heads = byRes(graph);
  for (const h of flowHeads(graph)) {
    const list = heads.get(h.res)!;
    const free = list[0].pass === h.pass && list[0].index === h.index && isFree(at, list);
    if (!free && !shownAt(at, h)) continue;
    const desc = asObject(resources[h.res]);
    const row: ViewRow = { ...h, format: h.res === '$backbuffer' ? tr('screen') : String(desc.format ?? ''), size: sizeText(desc), ...(free ? { free } : {}) };
    const set = setOf.get(h.res);
    const joined = set === undefined ? undefined : idOfSet.get(set);
    if (joined) {
      views.get(joined)!.push(row);
      continue;
    }
    const id = views.has(`view:${h.res}`) ? `view:${h.res}@${h.pass}` : `view:${h.res}`;
    views.set(id, [row]);
    if (set !== undefined) idOfSet.set(set, id);
  }
  const nodes = [...views].map(([id, rows]): ModelNode => ({ id, data: { kind: 'view', rows }, width: rows.length > 1 ? VIEWS_WIDTH : VIEW_WIDTH, height: 40 + rows.length * 22 }));
  const edges = [...views].flatMap(([id, rows]) => rows.flatMap((r, i): ModelEdge[] => (r.free ? [] : [{ id: `v:${r.pass}:${r.index}`, source: id, sourceHandle: `out:${i}`, target: `pass:${r.pass}`, targetHandle: `thru:${r.index}`, label: '', write: true, res: r.res }])));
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
  let moved = saved[key] ? withPositions(g, Object.fromEntries(Object.entries(saved).map(([id, p]) => [id === key ? `view:${to}` : id, p]))) : g;
  const { [from]: owner, ...rest } = readViewAt(g);
  const sets = readViewSets(g);
  if (owner) moved = withViewAt(moved, { ...rest, [to]: owner });
  return sets.some((s) => s.includes(from)) ? withViewSets(moved, sets.map((s) => s.map((r) => (r === from ? to : r)))) : moved;
}
