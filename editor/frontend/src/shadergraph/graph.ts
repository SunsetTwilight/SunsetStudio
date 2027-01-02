
import type { ShaderFunc } from './functions';
import { tr } from '../i18n';

// ============================================================
//  シェーダーのノードのデータ (<名前>.graph.json) と、その編集。どれも新しいグラフを返す (元は変えない)
//
//    nodes   id、種類 (nodes.ts)、位置、値 (values: つないでいない〇や、数値 / 色のノードの値)
//    links   出力の〇 → 入力の〇。入力の〇につながる線は 1 本だけ
//    funcs   このシェーダーの中だけの関数
//  出力のノード (id = "out") は必ず 1 つある。
// ============================================================
export interface ShaderNode {
  id: string;
  kind: string;
  x: number;
  y: number;
  name?: string; // テクスチャ / 定数の変数 / 頂点からの値の名前
  type?: string; // 数値の型、変換の型、まとめる型
  sampler?: string;
  values?: Record<string, number[]>;
}
export type PinRef = [string, string]; // ノードの id、〇の id
export interface ShaderLink {
  from: PinRef;
  to: PinRef;
}
export interface ShaderGraph {
  version: 1;
  shader: string;
  io: string;
  vs: string;
  mesh?: boolean; // メッシュを描くシェーダーか (false = 全画面)。登録した関数を直して、開かずに作り直すときに使う
  entry: string;
  includes: string[];
  nodes: ShaderNode[];
  links: ShaderLink[];
  funcs?: Record<string, ShaderFunc>; // このシェーダーの中だけの関数 (functions.ts)
}
export const OUT = 'out';
export const IN = 'in'; // 関数の中だけにある入口

export function parseGraph(text: string): ShaderGraph {
  const g = JSON.parse(text) as ShaderGraph;
  if (g?.version !== 1 || !Array.isArray(g.nodes) || !Array.isArray(g.links)) throw new Error(tr('shaderGraphInvalid'));
  // Toon は前は 1 つの計算だった。〇の名前が同じ関数に置き換える
  g.nodes = g.nodes.map((n) => (n.kind === 'toon' ? { ...n, kind: 'func', name: 'Toon' } : n));
  return g.nodes.some((n) => n.id === OUT) ? g : { ...g, nodes: [...g.nodes, { id: OUT, kind: 'out', x: 600, y: 0 }] };
}
export const graphText = (g: ShaderGraph) => JSON.stringify(g, null, 1) + '\n';

export const linkId = (l: ShaderLink) => `${l.from.join('.')}>${l.to.join('.')}`;
export const linkTo = (g: ShaderGraph, id: string, pin: string) => g.links.find((l) => l.to[0] === id && l.to[1] === pin);

const freeId = (g: ShaderGraph) => `n${Math.max(0, ...g.nodes.map((n) => Number(/^n(\d+)$/.exec(n.id)?.[1] ?? 0))) + 1}`;

export function addNode(g: ShaderGraph, node: Omit<ShaderNode, 'id'>): { graph: ShaderGraph; id: string } {
  const id = freeId(g);
  return { graph: { ...g, nodes: [...g.nodes, { ...node, id }] }, id };
}
export function patchNode(g: ShaderGraph, id: string, patch: Partial<ShaderNode>): ShaderGraph {
  return { ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) };
}
export function setValue(g: ShaderGraph, id: string, pin: string, value: number[]): ShaderGraph {
  return { ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, values: { ...n.values, [pin]: value } } : n)) };
}

// from の先をたどって to に着くか
function reaches(g: ShaderGraph, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const l of g.links) if (l.from[0] === id) stack.push(l.to[0]);
  }
  return false;
}
// つなぐと輪になるなら false (輪になると計算の順番が決まらない)
export const canConnect = (g: ShaderGraph, from: string, to: string) => !reaches(g, to, from);

export function connect(g: ShaderGraph, from: PinRef, to: PinRef): ShaderGraph {
  if (!canConnect(g, from[0], to[0])) return g;
  return { ...g, links: [...g.links.filter((l) => !(l.to[0] === to[0] && l.to[1] === to[1])), { from, to }] };
}
export function removeItems(g: ShaderGraph, nodeIds: string[], linkIds: string[]): ShaderGraph {
  const gone = new Set(nodeIds.filter((id) => id !== OUT && id !== IN));
  const cut = new Set(linkIds);
  return {
    ...g,
    nodes: g.nodes.filter((n) => !gone.has(n.id)),
    links: g.links.filter((l) => !cut.has(linkId(l)) && !gone.has(l.from[0]) && !gone.has(l.to[0])),
  };
}

export interface ShaderClip {
  nodes: ShaderNode[];
  links: ShaderLink[]; // コピーしたノードどうしの線だけ
}
export function copyNodes(g: ShaderGraph, ids: string[]): ShaderClip | null {
  const nodes = g.nodes.filter((n) => ids.includes(n.id) && n.id !== OUT && n.id !== IN);
  const has = (id: string) => nodes.some((n) => n.id === id);
  return nodes.length > 0 ? { nodes, links: g.links.filter((l) => has(l.from[0]) && has(l.to[0])) } : null;
}
// at = 左上の位置 (なければ少しずらす)
export function pasteNodes(g: ShaderGraph, clip: ShaderClip, at?: [number, number]): { graph: ShaderGraph; ids: string[] } {
  const left = Math.min(...clip.nodes.map((n) => n.x));
  const top = Math.min(...clip.nodes.map((n) => n.y));
  const [dx, dy] = at ? [at[0] - left, at[1] - top] : [30, 30];
  const map = new Map<string, string>();
  let next = g;
  for (const n of clip.nodes) {
    const { id, ...rest } = n;
    const r = addNode(next, { ...rest, x: n.x + dx, y: n.y + dy });
    map.set(id, r.id);
    next = r.graph;
  }
  const links = clip.links.map((l): ShaderLink => ({ from: [map.get(l.from[0])!, l.from[1]], to: [map.get(l.to[0])!, l.to[1]] }));
  return { graph: { ...next, links: [...next.links, ...links] }, ids: [...map.values()] };
}
