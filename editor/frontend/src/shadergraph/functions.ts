// ============================================================
//  シェーダーのノードの関数 (いくつかの処理をまとめたもの)
//
//    ShaderFunc   入力と出力を持つノードの集まり。中の入口 (id = "in") と出口 (id = "out") から、外とやりとりする
//    置き場所     graph.funcs = そのシェーダーの中だけ。shaders/functions/<名前>.func.json = 登録したもの (どのシェーダーからも呼べる)。
//                 同じ名前なら、シェーダーの中だけのものが先。BUILTIN は最初から入っているもの (直すとプロジェクトにファイルができる)
//    呼ぶ側       kind = "func"、name = 関数の名前。HLSL でも関数にする (generate.ts)
//  どの操作も新しいグラフを返す (元は変えない)。
// ============================================================
import { addNode, connect, IN, OUT, type PinRef, type ShaderGraph, type ShaderLink, type ShaderNode } from './graph';
import { dimOf, VALUE_TYPES } from './types';
import { tr } from '../i18n';

export interface FuncInput {
  id: string;
  label: string;
  type: string;
  def?: number[]; // つないでいないときの値 (1 つなら、すべての成分に入れる)
}
export interface FuncOutput {
  id: string;
  label: string;
}
export interface ShaderFunc {
  version: 1;
  name: string;
  note?: string;
  inputs: FuncInput[];
  outputs: FuncOutput[];
  nodes: ShaderNode[];
  links: ShaderLink[];
}
export type FuncMap = Record<string, ShaderFunc>;

export const FUNC_DIR = 'shaders/functions';
export const funcPath = (name: string) => `${FUNC_DIR}/${name}.func.json`;
export const funcText = (f: ShaderFunc) => JSON.stringify(f, null, 1) + '\n';
export const validFuncName = (name: string) => /^[A-Za-z][A-Za-z0-9_]*$/.test(name);

export function parseFunc(text: string): ShaderFunc {
  const f = JSON.parse(text) as ShaderFunc;
  const pins = (list: unknown) => Array.isArray(list) && list.every((p: FuncInput) => /^\w+$/.test(p?.id ?? ''));
  if (f?.version !== 1 || !validFuncName(f.name ?? '') || !pins(f.inputs) || !pins(f.outputs) || !Array.isArray(f.nodes) || !Array.isArray(f.links) || f.inputs.some((i) => !VALUE_TYPES.includes(i.type))) throw new Error(tr('functionInvalid'));
  const has = (id: string) => f.nodes.some((n) => n.id === id);
  return { ...splitPins(f).func, nodes: [...f.nodes, ...(has(IN) ? [] : [{ id: IN, kind: 'in', x: -300, y: 0 }]), ...(has(OUT) ? [] : [{ id: OUT, kind: 'out', x: 600, y: 0 }])] };
}

// 2027-01-02 の版は、3 つ目からの〇にも 2 つ目と同じ id を付けていた。別々の id に分ける
function splitIds<T extends { id: string }>(list: T[]): { list: T[]; ids: Map<string, string[]> } {
  const ids = new Map<string, string[]>();
  const out: T[] = [];
  for (const p of list) {
    const id = ids.has(p.id) ? freePin([...list, ...out]) : p.id;
    ids.set(p.id, [...(ids.get(p.id) ?? []), id]);
    out.push({ ...p, id });
  }
  return { list: out, ids };
}
// 同じ id だった〇の線を分ける。線は〇と同じ順に作っていたので、数が合えば順に割り当てる。合わなければ、どれの線か分からないので最初の〇に残す
function splitLinks(links: ShaderLink[], end: 'from' | 'to', node: string, ids: Map<string, string[]>): ShaderLink[] {
  const count = new Map<string, number>();
  const key = (l: ShaderLink) => (l[end][0] === node && (ids.get(l[end][1])?.length ?? 0) > 1 ? l[end][1] : null);
  return links.map((l) => {
    const old = key(l);
    if (old === null) return l;
    const to = ids.get(old)!;
    const i = count.get(old) ?? 0;
    count.set(old, i + 1);
    return links.filter((x) => key(x) === old).length === to.length ? { ...l, [end]: [node, to[i]] } : l;
  });
}
function splitPins(f: ShaderFunc) {
  const a = splitIds(f.inputs);
  const b = splitIds(f.outputs);
  const links = splitLinks(splitLinks(f.links, 'from', IN, a.ids), 'to', OUT, b.ids);
  return { func: { ...f, inputs: a.list, outputs: b.list, links }, ins: a.ids, outs: b.ids };
}
// シェーダーの中だけの関数と、それを呼ぶノードの線を直す
export function repairPins(g: ShaderGraph): ShaderGraph {
  const broken = Object.values(g.funcs ?? {}).filter((f) => [f.inputs, f.outputs].some((l) => new Set(l.map((p) => p.id)).size < l.length));
  if (broken.length === 0) return g;
  const fixed = new Map(broken.map((f) => [f.name, splitPins(f)]));
  const calls = <B extends { nodes: ShaderNode[]; links: ShaderLink[] }>(b: B): B => {
    let links = b.links;
    for (const n of b.nodes) {
      const s = n.kind === 'func' ? fixed.get(n.name ?? '') : undefined;
      if (s) links = splitLinks(splitLinks(links, 'to', n.id, s.ins), 'from', n.id, s.outs);
    }
    return { ...b, links };
  };
  return { ...calls(g), funcs: Object.fromEntries(Object.entries(g.funcs!).map(([k, f]) => [k, calls(fixed.get(k)?.func ?? f)])) };
}

// 2 段に分ける: lerp(Shade, 1, smoothstep(Threshold - Softness, Threshold + Softness, Light))
const TOON: ShaderFunc = {
  version: 1,
  name: 'Toon',
  inputs: [
    { id: 'x', label: 'Light', type: 'float', def: [1] },
    { id: 'edge', label: 'Threshold', type: 'float', def: [0.4] },
    { id: 'soft', label: 'Softness', type: 'float', def: [0.02] },
    { id: 'shade', label: 'Shade', type: 'float', def: [0.5] },
  ],
  outputs: [{ id: 'v', label: 'Out' }],
  nodes: [
    { id: IN, kind: 'in', x: -90, y: 60 },
    { id: 'n1', kind: 'max', x: 240, y: 160, values: { b: [0.001] } },
    { id: 'n2', kind: 'sub', x: 460, y: 40 },
    { id: 'n3', kind: 'add', x: 460, y: 170 },
    { id: 'n4', kind: 'smoothstep', x: 690, y: 60 },
    { id: 'n5', kind: 'lerp', x: 920, y: 100, values: { b: [1] } },
    { id: OUT, kind: 'out', x: 1150, y: 100 },
  ],
  links: (
    [
      [[IN, 'soft'], ['n1', 'a']],
      [[IN, 'edge'], ['n2', 'a']],
      [['n1', 'v'], ['n2', 'b']],
      [[IN, 'edge'], ['n3', 'a']],
      [['n1', 'v'], ['n3', 'b']],
      [['n2', 'v'], ['n4', 'lo']],
      [['n3', 'v'], ['n4', 'hi']],
      [[IN, 'x'], ['n4', 'x']],
      [[IN, 'shade'], ['n5', 'a']],
      [['n4', 'v'], ['n5', 't']],
      [['n5', 'v'], [OUT, 'v']],
    ] as [PinRef, PinRef][]
  ).map(([from, to]) => ({ from, to })),
};
export const BUILTIN: FuncMap = { Toon: TOON };

// ---- 中身 ----
// 関数の中で (たどって) 呼んでいる関数の名前
export function calledFuncs(nodes: ShaderNode[], funcs: FuncMap, seen = new Set<string>()): Set<string> {
  for (const n of nodes)
    if (n.kind === 'func' && n.name && !seen.has(n.name)) {
      seen.add(n.name);
      if (funcs[n.name]) calledFuncs(funcs[n.name].nodes, funcs, seen);
    }
  return seen;
}
// 自分を呼ぶことになる関数は置けない (HLSL は再帰できない)
export const wouldRecurse = (inside: string[], name: string, funcs: FuncMap) => inside.some((p) => p === name || calledFuncs(funcs[name]?.nodes ?? [], funcs).has(p));

export function freeName(base: string, taken: (name: string) => boolean): string {
  let name = base;
  for (let i = 2; taken(name); ++i) name = `${base}${i}`;
  return name;
}
const freePin = (list: { id: string }[]) => `p${Math.max(0, ...list.map((p) => Number(/^p(\d+)$/.exec(p.id)?.[1] ?? 0))) + 1}`;
const freeLabel = (list: { label: string }[], base: string) => freeName(base, (n) => list.some((p) => p.label === n));

// 入口、出口の〇
export function addPin(f: ShaderFunc, side: 'in' | 'out'): ShaderFunc {
  if (side === 'in') return { ...f, inputs: [...f.inputs, { id: freePin(f.inputs), label: freeLabel(f.inputs, 'In'), type: 'float', def: [0] }] };
  return { ...f, outputs: [...f.outputs, { id: freePin(f.outputs), label: freeLabel(f.outputs, 'Out') }] };
}
export function patchPin(f: ShaderFunc, side: 'in' | 'out', id: string, patch: Partial<FuncInput>): ShaderFunc {
  const on = <T extends { id: string }>(list: T[]) => list.map((p) => (p.id === id ? { ...p, ...patch } : p));
  return side === 'in' ? { ...f, inputs: on(f.inputs) } : { ...f, outputs: on(f.outputs) };
}
export function removePin(f: ShaderFunc, side: 'in' | 'out', id: string): ShaderFunc {
  if (side === 'in') return { ...f, inputs: f.inputs.filter((p) => p.id !== id), links: f.links.filter((l) => l.from[0] !== IN || l.from[1] !== id) };
  return { ...f, outputs: f.outputs.filter((p) => p.id !== id), links: f.links.filter((l) => l.to[0] !== OUT || l.to[1] !== id) };
}

// ---- まとめる / 解く ----
type Body = Pick<ShaderGraph, 'nodes' | 'links'>;
export interface PinNames {
  typeOf: (from: PinRef) => string; // 出力の〇の型
  inLabel: (to: PinRef) => string;
  outLabel: (from: PinRef) => string;
  firstOut: (id: string) => string | undefined; // ノードの最初の出力の〇
}
const key = (p: PinRef) => p.join('.');

// 選んだノードを関数にし、そこに呼び出すノードを置く
export function makeFunction<G extends Body>(g: G, ids: string[], name: string, names: PinNames): { graph: G; func: ShaderFunc; id: string } {
  const picked = g.nodes.filter((n) => ids.includes(n.id) && n.id !== IN && n.id !== OUT);
  if (picked.length === 0) throw new Error(tr('chooseNodesToGroup'));
  const has = new Set(picked.map((n) => n.id));
  // 外へ出て、また戻る線があると、まとめたあとで輪になる
  const seen = new Set<string>();
  const stack = g.links.filter((l) => has.has(l.from[0]) && !has.has(l.to[0])).map((l) => l.to[0]);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (has.has(id)) throw new Error(tr('functionWouldLoop'));
    if (seen.has(id)) continue;
    seen.add(id);
    for (const l of g.links) if (l.from[0] === id) stack.push(l.to[0]);
  }

  const left = Math.min(...picked.map((n) => n.x));
  const right = Math.max(...picked.map((n) => n.x));
  const top = Math.min(...picked.map((n) => n.y));
  const inputs: FuncInput[] = [];
  const outputs: FuncOutput[] = [];
  const inOf = new Map<string, string>(); // 外の出力の〇 → 入口の〇
  const outOf = new Map<string, string>();
  const inner: ShaderLink[] = [];
  const outer: ShaderLink[] = [];
  const feed: [PinRef, string][] = [];
  for (const l of g.links) {
    const a = has.has(l.from[0]);
    const b = has.has(l.to[0]);
    if (a && b) inner.push(l);
    else if (!a && !b) outer.push(l);
    else if (b) {
      let id = inOf.get(key(l.from));
      if (!id) {
        id = freePin(inputs);
        inputs.push({ id, label: freeLabel(inputs, names.inLabel(l.to)), type: names.typeOf(l.from), def: [0] });
        inOf.set(key(l.from), id);
        feed.push([l.from, id]);
      }
      inner.push({ from: [IN, id], to: l.to });
    } else {
      let id = outOf.get(key(l.from));
      if (!id) {
        id = freePin(outputs);
        outputs.push({ id, label: freeLabel(outputs, names.outLabel(l.from)) });
        outOf.set(key(l.from), id);
        inner.push({ from: l.from, to: [OUT, id] });
      }
      outer.push({ from: ['', id], to: l.to });
    }
  }
  // どこにもつないでいなければ、行き止まりのノードの結果を出す
  if (outputs.length === 0)
    for (const n of picked) {
      const pin = names.firstOut(n.id);
      if (!pin || inner.some((l) => l.from[0] === n.id)) continue;
      const id = freePin(outputs);
      outputs.push({ id, label: freeLabel(outputs, names.outLabel([n.id, pin])) });
      inner.push({ from: [n.id, pin], to: [OUT, id] });
    }
  const func: ShaderFunc = {
    version: 1,
    name,
    inputs,
    outputs,
    nodes: [{ id: IN, kind: 'in', x: left - 330, y: top }, ...picked, { id: OUT, kind: 'out', x: right + 260, y: top }],
    links: inner,
  };
  const y = Math.round(picked.reduce((s, n) => s + n.y, 0) / picked.length);
  const r = addNode({ ...g, nodes: g.nodes } as unknown as ShaderGraph, { kind: 'func', name, x: Math.round((left + right) / 2), y });
  const links = [...outer.map((l) => (l.from[0] === '' ? { ...l, from: [r.id, l.from[1]] as PinRef } : l)), ...feed.map(([from, id]) => ({ from, to: [r.id, id] as PinRef }))];
  return { graph: { ...g, nodes: r.graph.nodes.filter((n) => !has.has(n.id)), links }, func, id: r.id };
}

// 呼び出すノードを、関数の中身に置き換える。型の変わる入口には Convert を、つないでいない入口には Number を挟む
export function expandFunction<G extends Body>(g: G, id: string, f: ShaderFunc, typeOf: (from: PinRef) => string): { graph: G; ids: string[] } {
  const call = g.nodes.find((n) => n.id === id)!;
  const inside = f.nodes.filter((n) => n.id !== IN && n.id !== OUT);
  const left = Math.min(0, ...inside.map((n) => n.x));
  const mid = inside.length > 0 ? inside.reduce((s, n) => s + n.x, 0) / inside.length : left;
  const midY = inside.length > 0 ? inside.reduce((s, n) => s + n.y, 0) / inside.length : 0;
  let next = g as unknown as ShaderGraph;
  const map = new Map<string, string>();
  const add = (n: Omit<ShaderNode, 'id'>) => {
    const r = addNode(next, n);
    next = r.graph;
    return r.id;
  };
  for (const { id: old, ...n } of inside) map.set(old, add({ ...n, x: Math.round(call.x + n.x - mid), y: Math.round(call.y + n.y - midY) }));
  const source = new Map<string, PinRef>(); // 入口の〇 → 外から来る値
  f.inputs.forEach((p, i) => {
    if (!f.links.some((l) => l.from[0] === IN && l.from[1] === p.id)) return;
    const at = { x: Math.round(call.x + left - mid - 220), y: Math.round(call.y + i * 110) };
    const from = g.links.find((l) => l.to[0] === id && l.to[1] === p.id)?.from;
    if (from && typeOf(from) === p.type) return void source.set(p.id, from);
    if (from) {
      const c = add({ kind: 'convert', type: p.type, ...at });
      map.set(`convert.${p.id}`, c);
      next = connect(next, from, [c, 'x']);
      return void source.set(p.id, [c, 'v']);
    }
    const v = call.values?.[p.id] ?? p.def ?? [0];
    const n = add({ kind: 'number', type: p.type, values: { v: spread(v, p.type) }, ...at });
    map.set(`number.${p.id}`, n);
    source.set(p.id, [n, 'v']);
  });
  const real = (r: PinRef): PinRef | undefined => (r[0] === IN ? source.get(r[1]) : map.has(r[0]) ? [map.get(r[0])!, r[1]] : undefined);
  const links: ShaderLink[] = [];
  for (const l of f.links) {
    const from = real(l.from);
    if (from && l.to[0] !== OUT && map.has(l.to[0])) links.push({ from, to: [map.get(l.to[0])!, l.to[1]] });
  }
  for (const l of g.links) {
    if (l.from[0] !== id) continue;
    const made = f.links.find((x) => x.to[0] === OUT && x.to[1] === l.from[1]);
    const from = made && real(made.from);
    if (from) links.push({ from, to: l.to });
  }
  return { graph: { ...g, nodes: next.nodes.filter((n) => n.id !== id), links: [...next.links.filter((l) => l.from[0] !== id && l.to[0] !== id), ...links] }, ids: [...map.values()] };
}

// 値が 1 つだけなら、すべての成分に入れる
export const spread = (v: number[], type: string) => (v.length === 1 ? Array.from({ length: dimOf(type) }, () => v[0]) : v);

// ---- シェーダーと、登録した関数をまとめて持つ (画面の編集と履歴の単位) ----
export interface Doc {
  root: ShaderGraph;
  lib: FuncMap; // 登録した関数 (最初から入っているものも)
}
export const funcsOf = (d: Doc): FuncMap => ({ ...d.lib, ...d.root.funcs });
export const isLocal = (d: Doc, name: string) => !!d.root.funcs?.[name];
export function putFunc(d: Doc, f: ShaderFunc): Doc {
  return isLocal(d, f.name) || !d.lib[f.name] ? { ...d, root: { ...d.root, funcs: { ...d.root.funcs, [f.name]: f } } } : { ...d, lib: { ...d.lib, [f.name]: f } };
}
// 新しい関数を置く。登録した関数の中からは、登録したものしか呼べないので、そこで作ったものは一緒に登録する
export const inShared = (d: Doc, path: string[]) => path.length > 0 && !isLocal(d, path.at(-1)!);
export function newFunc(d: Doc, f: ShaderFunc, shared: boolean): Doc {
  return shared ? { ...d, lib: { ...d.lib, [f.name]: f } } : { ...d, root: { ...d.root, funcs: { ...d.root.funcs, [f.name]: f } } };
}
// 開いている所 (path の最後の関数。空ならシェーダー) のノードと線
export function bodyOf(d: Doc, path: string[]): ShaderGraph | null {
  const name = path.at(-1);
  if (!name) return d.root;
  const f = funcsOf(d)[name];
  return f ? { ...d.root, nodes: f.nodes, links: f.links } : null;
}
export function withBody(d: Doc, path: string[], g: Body): Doc {
  const name = path.at(-1);
  if (!name) return { ...d, root: { ...d.root, nodes: g.nodes, links: g.links } };
  return putFunc(d, { ...funcsOf(d)[name], nodes: g.nodes, links: g.links });
}
// 登録した関数はファイルになるので、大文字と小文字だけの違いも同じ名前とみなす
export const sameName = (names: string[], name: string) => names.some((n) => n.toLowerCase() === name.toLowerCase());
// シェーダーの中だけの関数を登録する
export function registerFunc(d: Doc, name: string, to: string): Doc {
  const f = d.root.funcs?.[name];
  if (!f) return d;
  if (sameName(Object.keys(d.lib), to)) throw new Error(tr('functionExists', to));
  const local = [...calledFuncs(f.nodes, funcsOf(d))].filter((n) => isLocal(d, n));
  if (local.length > 0) throw new Error(tr('registerInnerFirst', local.join(', ')));
  const r = to === name ? d : renameFunc(d, name, to);
  const { [to]: gone, ...funcs } = r.root.funcs!;
  return { root: { ...r.root, funcs }, lib: { ...r.lib, [to]: gone } };
}
// シェーダーの中だけの関数の名前を変える (呼ぶノードも)
export function renameFunc(d: Doc, name: string, to: string): Doc {
  if (sameName(Object.keys(funcsOf(d)).filter((n) => n !== name), to)) throw new Error(tr('functionExists', to));
  const call = (nodes: ShaderNode[]) => nodes.map((n) => (n.kind === 'func' && n.name === name ? { ...n, name: to } : n));
  const funcs = Object.fromEntries(Object.entries(d.root.funcs ?? {}).map(([k, f]) => [k === name ? to : k, { ...f, name: k === name ? to : k, nodes: call(f.nodes) }]));
  return { ...d, root: { ...d.root, nodes: call(d.root.nodes), funcs } };
}
// ほかのシェーダーからコピーしたノードの関数を持ち込む。同じ名前で中身の違う関数があれば、名前を変える
export function bringFuncs(d: Doc, nodes: ShaderNode[], from: FuncMap, shared: boolean): { doc: Doc; nodes: ShaderNode[] } {
  const now = shared ? d.lib : funcsOf(d);
  const to = new Map<string, string>();
  const names = Object.keys(funcsOf(d));
  for (const name of calledFuncs(nodes, from)) {
    if (!from[name]) continue;
    const same = meaningOf(now[name]) === meaningOf(from[name]);
    const as = same ? name : freeName(name, (n) => sameName(names, n));
    to.set(name, as);
    names.push(as);
  }
  const call = (list: ShaderNode[]) => list.map((n) => (n.kind === 'func' && to.has(n.name ?? '') ? { ...n, name: to.get(n.name!)! } : n));
  let doc = d;
  for (const [name, as] of to) if (!now[as]) doc = newFunc(doc, { ...from[name], name: as, nodes: call(from[name].nodes) }, shared);
  return { doc, nodes: call(nodes) };
}
// どこからも呼んでいない、シェーダーの中だけの関数は書かない
export function prune(g: ShaderGraph, lib: FuncMap): ShaderGraph {
  if (!g.funcs) return g;
  const used = calledFuncs(g.nodes, { ...lib, ...g.funcs });
  const { funcs, ...rest } = g;
  const kept = Object.fromEntries(Object.entries(funcs).filter(([k]) => used.has(k)));
  return Object.keys(kept).length > 0 ? { ...rest, funcs: kept } : rest;
}
// 絵に関わる所だけの文字列 (位置を動かしただけなら同じ)
export const meaningOf = (f: ShaderFunc | undefined) => (f ? JSON.stringify([f.inputs, f.outputs, f.nodes.map(({ x: _x, y: _y, ...n }) => n), f.links]) : '');
