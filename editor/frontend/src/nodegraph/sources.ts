// ============================================================
//  ノードエディター: 定数とサンプラーのノード (2026-12-23)
//
//    const:<名前>  自作の定数。値は editor.constants.<名前>.values に変数名で持つ (つないだ cbuffer の変数に入る)
//    samp:<名前>   サンプラー。editor.samplers.<名前> = { filter, address }
//    src:<source>  エディターが渡す定数 (frame / lights / object)。ふだんは〇の名札だけで、「定数の線」を押すとノードと線で出す
//  つながり
//    定数       パスの constants[番号].source ("const:<名前>"。未接続は "zero" = すべて 0)
//    サンプラー editor.samplerLinks.<パス>.<s0>。C++ (GraphPrepare.cpp の applySettingNodes) がパイプラインの静的サンプラーに反映する
// ============================================================
import type { JsonObject, JsonValue, NodeResourceVar } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { linkState, moveStateLinks, removeStateNode, savedStateNodes, stateKindOf, type StateNodeData } from './states';

export interface ConstNodeData extends Record<string, unknown> {
  kind: 'const';
  name: string;
  values: JsonObject;
  vars: NodeResourceVar[];
}
export interface SamplerNodeData extends Record<string, unknown> {
  kind: 'sampler';
  name: string;
  filter: string;
  address: string;
}
export interface BuiltinNodeData extends Record<string, unknown> {
  kind: 'builtin';
  name: string;
  label: string;
}
export type SourceNodeData = ConstNodeData | SamplerNodeData | BuiltinNodeData | StateNodeData;

export const constId = (name: string) => `const:${name}`;
export const samplerId = (name: string) => `samp:${name}`;
export const builtinId = (source: string) => `src:${source}`;

export function parseSourceId(id: string): { kind: 'const' | 'sampler' | 'builtin' | 'depth' | 'blend'; name: string } | null {
  if (id.startsWith('const:')) return { kind: 'const', name: id.slice(6) };
  if (id.startsWith('samp:')) return { kind: 'sampler', name: id.slice(5) };
  if (id.startsWith('depth:')) return { kind: 'depth', name: id.slice(6) };
  if (id.startsWith('blend:')) return { kind: 'blend', name: id.slice(6) };
  if (id.startsWith('src:')) return { kind: 'builtin', name: id.slice(4) };
  return null;
}

const LABEL: Record<string, string> = { frame: 'frame', lights: 'lights', object: 'object', zero: '未接続' };
export const SOURCE_HELP: Record<string, string> = { frame: 'カメラ、画面の大きさ', lights: 'シーンのライト', object: '物体の行列と色 (描画ごと)', zero: 'すべて 0' };
export function sourceLabel(source: string): string {
  const custom = /^const:(.*?)(@b\d+)?$/.exec(source);
  return custom ? custom[1] : (LABEL[source] ?? source);
}

export const FILTERS: [string, string][] = [
  ['MinMagMipLinear', 'Linear'],
  ['MinMagMipPoint', 'Point'],
  ['Anisotropic', 'Anisotropic'],
];
export const ADDRESSES = ['Wrap', 'Clamp', 'Mirror', 'Border'];

const editorOf = (g: JsonObject) => asObject(g.editor);
const withEditor = (g: JsonObject, key: string, value: JsonObject): JsonObject => ({ ...g, editor: { ...editorOf(g), [key]: value } });

export function constNodeNames(g: JsonObject): string[] {
  return Object.keys(asObject(editorOf(g).constants));
}
export function samplerNodeNames(g: JsonObject): string[] {
  return Object.keys(asObject(editorOf(g).samplers));
}
export function linkedSampler(g: JsonObject, pass: string, register: string): string {
  const name = String(asObject(asObject(editorOf(g).samplerLinks)[pass])[register] ?? '');
  return asObject(editorOf(g).samplers)[name] ? name : '';
}

export function savedNodes(g: JsonObject, vars: Record<string, NodeResourceVar[]>): { id: string; data: SourceNodeData; width: number; height: number }[] {
  const consts = asObject(editorOf(g).constants);
  const samplers = asObject(editorOf(g).samplers);
  return [
    ...Object.keys(consts).map((name) => ({
      id: constId(name),
      data: { kind: 'const' as const, name, values: asObject(asObject(consts[name]).values), vars: vars[name] ?? [] },
      width: 230,
      height: 34 + 40 * Math.max(1, (vars[name] ?? []).length),
    })),
    ...Object.keys(samplers).map((name) => {
      const s = asObject(samplers[name]);
      return {
        id: samplerId(name),
        data: { kind: 'sampler' as const, name, filter: String(s.filter ?? 'MinMagMipLinear'), address: String(s.address ?? 'Wrap') },
        width: 200,
        height: 60,
      };
    }),
    ...savedStateNodes(g),
  ];
}

function unique(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  for (let i = 2; ; ++i) if (!taken.includes(`${base}${i}`)) return `${base}${i}`;
}
const place = (g: JsonObject, id: string, at: [number, number]) => withEditor(g, 'nodes', { ...asObject(editorOf(g).nodes), [id]: at.map(Math.round) });

export function addConstNode(g: JsonObject, at: [number, number], base = 'consts'): { graph: JsonObject; name: string } {
  const name = unique(base, constNodeNames(g));
  return { graph: place(withEditor(g, 'constants', { ...asObject(editorOf(g).constants), [name]: { values: {} } }), constId(name), at), name };
}
export function addSamplerNode(g: JsonObject, at: [number, number], base = 'sampler'): { graph: JsonObject; name: string } {
  const name = unique(base, samplerNodeNames(g));
  return {
    graph: place(withEditor(g, 'samplers', { ...asObject(editorOf(g).samplers), [name]: { filter: 'MinMagMipLinear', address: 'Wrap' } }), samplerId(name), at),
    name,
  };
}

export function setConstValue(g: JsonObject, name: string, variable: string, value: JsonValue): JsonObject {
  const all = asObject(editorOf(g).constants);
  const node = asObject(all[name]);
  return withEditor(g, 'constants', { ...all, [name]: { ...node, values: { ...asObject(node.values), [variable]: value } } });
}
export function setSampler(g: JsonObject, name: string, patch: JsonObject): JsonObject {
  const all = asObject(editorOf(g).samplers);
  return withEditor(g, 'samplers', { ...all, [name]: { ...asObject(all[name]), ...patch } });
}

// パスの定数の〇 (番号) を source につなぐ。"zero" で未接続
export function linkConstant(g: JsonObject, pass: string, index: number, source: string): JsonObject {
  return {
    ...g,
    passes: passesOf(g).map((p) => (p.name === pass ? { ...p, constants: asArray(p.constants).map((c, i) => (i === index ? { ...asObject(c), source } : c)) } : p)),
  };
}
// サンプラーの〇 (s0 など) をノードにつなぐ。空で未接続
export function linkSampler(g: JsonObject, pass: string, register: string, name: string): JsonObject {
  const links = { ...asObject(editorOf(g).samplerLinks) };
  const own = { ...asObject(links[pass]) };
  if (name) own[register] = name;
  else delete own[register];
  if (Object.keys(own).length > 0) links[pass] = own;
  else delete links[pass];
  return withEditor(g, 'samplerLinks', links);
}

// 定数 / サンプラー / 深度の設定 / 重ね方のノードを、その〇につなげるか
export function acceptsSource(kind: NonNullable<ReturnType<typeof parseSourceId>>['kind'], handle: string): boolean {
  if (kind === 'sampler') return handle.startsWith('samp:');
  if (kind === 'depth' || kind === 'blend') return handle.startsWith('state:') && stateKindOf(handle.slice(6)) === kind;
  return handle.startsWith('const:');
}

// 定数 / サンプラー / 深度の設定 / 重ね方のノード → パスの〇。種類が違えば null
export function connectSource(g: JsonObject, source: string, target: string, targetHandle: string): { graph: JsonObject; label: string } | null {
  const s = parseSourceId(source);
  if (!s || !target.startsWith('pass:') || !acceptsSource(s.kind, targetHandle)) return null;
  const pass = target.slice(5);
  if (s.kind === 'depth' || s.kind === 'blend') return { graph: linkState(g, pass, targetHandle.slice(6), s.name), label: `つなぐ: ${s.name} → ${pass}` };
  if (s.kind === 'sampler')
    return { graph: linkSampler(g, pass, targetHandle.slice(5), s.name), label: `つなぐ: ${s.name} → ${pass}` };
  return { graph: linkConstant(g, pass, Number(targetHandle.slice(6)), s.kind === 'const' ? `const:${s.name}` : s.name), label: `つなぐ: ${s.name} → ${pass}` };
}

// 線 (c: / s:) とノード (const: / samp:) を消す。つないでいた〇は未接続にする。パスを消したときは、そのサンプラーのつながりも消す
export function removeSources(g: JsonObject, edgeIds: string[], nodeIds: string[]): JsonObject {
  let next = g;
  for (const id of edgeIds) {
    const c = /^c:(.*):(\d+)$/.exec(id);
    const s = /^s:(.*):(s\d+)$/.exec(id);
    const d = /^d:(.*):(depth|blend\d*)$/.exec(id);
    if (d) next = linkState(next, d[1], d[2], '');
    if (c) next = linkConstant(next, c[1], Number(c[2]), 'zero');
    if (s) next = linkSampler(next, s[1], s[2], '');
  }
  for (const id of nodeIds) {
    if (id.startsWith('pass:') && editorOf(next).samplerLinks) {
      const links = { ...asObject(editorOf(next).samplerLinks) };
      delete links[id.slice(5)];
      next = withEditor(next, 'samplerLinks', links);
    }
    if (id.startsWith('pass:')) next = moveStateLinks(next, id.slice(5), null);
    const n = parseSourceId(id);
    if (!n || n.kind === 'builtin') continue;
    if (n.kind === 'depth' || n.kind === 'blend') {
      next = removeStateNode(next, n.kind, n.name);
      continue;
    }
    const key = n.kind === 'const' ? 'constants' : 'samplers';
    const all = { ...asObject(editorOf(next)[key]) };
    delete all[n.name];
    next = withEditor(next, key, all);
    if (n.kind === 'const')
      next = {
        ...next,
        passes: passesOf(next).map((p) =>
          p.constants ? { ...p, constants: asArray(p.constants).map((c) => (String(asObject(c).source).replace(/@b\d+$/, '') === id ? { ...asObject(c), source: 'zero' } : c)) } : p,
        ),
      };
    else
      for (const [pass, regs] of Object.entries(asObject(editorOf(next).samplerLinks)))
        for (const [reg, name] of Object.entries(asObject(regs))) if (name === n.name) next = linkSampler(next, pass, reg, '');
  }
  return next;
}
