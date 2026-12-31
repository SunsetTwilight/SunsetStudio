// ============================================================
//  ノードエディター: 深度の設定と重ね方 (ブレンド) のノード (2026-12-27)
//
//    depth:<名前>  深度の設定。editor.depths.<名前> = { depthFunc, depthWriteMask }
//    blend:<名前>  重ね方。editor.blends.<名前> = { blendEnable, srcBlend, … } (custom: true = 係数を直接選ぶ)
//  つながり
//    editor.stateLinks.<パス> = { depth: 名前, blend: 名前, blend<n>: 名前 (SV_Target<n> だけ変える) }
//    C++ (services/StateNodes) がパイプラインに反映する。つないだことがない〇は、パイプラインに書いてあるまま
// ============================================================
import type { JsonObject, PassPorts } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { BLEND_LABEL, blendModeOfTarget } from '../state/blend';
import { tr, type MsgId } from '../i18n';

export type StateKind = 'depth' | 'blend';
export interface StateNodeData extends Record<string, unknown> {
  kind: 'state';
  state: StateKind;
  name: string;
  values: JsonObject;
}
// パスの〇。port は depth / blend / blend<n>
export interface StateRow {
  port: string;
  name: string;
  link: string; // ノードの名前 (空 = パイプラインの設定のまま)
  text: string; // パイプラインの今の設定
  missing?: string;
}

export const DEPTH_FUNCS: [string, MsgId][] = [
  ['Less', 'depthLess'],
  ['LessEqual', 'depthLessEqual'],
  ['Equal', 'depthEqual'],
  ['Greater', 'depthGreater'],
  ['GreaterEqual', 'depthGreaterEqual'],
  ['NotEqual', 'depthNotEqual'],
  ['Always', 'depthAlways'],
  ['Never', 'depthNever'],
];
export const BLEND_FACTORS = ['Zero', 'One', 'SrcColor', 'InvSrcColor', 'SrcAlpha', 'InvSrcAlpha', 'DestAlpha', 'InvDestAlpha', 'DestColor', 'InvDestColor', 'SrcAlphaSat'];
export const BLEND_ALPHA_FACTORS = ['Zero', 'One', 'SrcAlpha', 'InvSrcAlpha', 'DestAlpha', 'InvDestAlpha'];
export const BLEND_OPS = ['Add', 'Subtract', 'RevSubtract', 'Min', 'Max'];

const NODES: Record<StateKind, string> = { depth: 'depths', blend: 'blends' };
const FIELDS: Record<StateKind, string[]> = {
  depth: ['depthFunc', 'depthWriteMask'],
  blend: ['blendEnable', 'srcBlend', 'destBlend', 'blendOp', 'srcBlendAlpha', 'destBlendAlpha', 'blendOpAlpha'],
};
export const stateKindOf = (port: string): StateKind => (port.startsWith('blend') ? 'blend' : 'depth');
export const stateId = (kind: StateKind, name: string) => `${kind}:${name}`;

const editorOf = (g: JsonObject) => asObject(g.editor);
export const stateNodes = (g: JsonObject, kind: StateKind): JsonObject => asObject(editorOf(g)[NODES[kind]]);
const withEditor = (g: JsonObject, key: string, value: JsonObject): JsonObject => ({ ...g, editor: { ...editorOf(g), [key]: value } });
const linksOf = (g: JsonObject, pass: string) => asObject(asObject(editorOf(g).stateLinks)[pass]);

export function linkedState(g: JsonObject, pass: string, port: string): string {
  const name = String(linksOf(g, pass)[port] ?? '');
  return Object.prototype.hasOwnProperty.call(stateNodes(g, stateKindOf(port)), name) ? name : '';
}

export function savedStateNodes(g: JsonObject): { id: string; data: StateNodeData; width: number; height: number }[] {
  return (['depth', 'blend'] as const).flatMap((state) =>
    Object.entries(stateNodes(g, state)).map(([name, v]) => ({
      id: stateId(state, name),
      data: { kind: 'state' as const, state, name, values: asObject(v) },
      width: 230,
      height: state === 'blend' && blendNodeMode(asObject(v)) === 'custom' ? 112 : 60,
    })),
  );
}
export const blendNodeMode = (values: JsonObject) => (values.custom === true ? 'custom' : blendModeOfTarget(values));

// 描画するパスの、深度と重ね方の〇
export function stateRows(g: JsonObject, pass: JsonObject, state: PassPorts['state']): StateRow[] {
  if ((pass.type ?? 'Raster') !== 'Raster' || !pass.pipeline) return [];
  const name = String(pass.name ?? '');
  const row = (port: string, label: string, text: string, missing?: string): StateRow => ({ port, name: label, link: linkedState(g, name, port), text, missing });
  const refs = [...asArray(pass.inputs), ...asArray(pass.outputs)].map(asObject);
  const rows: StateRow[] = [];
  const d = state?.depth;
  const hasDepth = refs.some((r) => /^DSV/.test(String(r.as ?? '')));
  if (hasDepth || linkedState(g, name, 'depth'))
    rows.push(row('depth', 'Depth State', d ? (d.depthEnable === false ? tr('off') : `${String(d.depthFunc ?? 'Less')} / ${d.depthWriteMask === 'Zero' ? tr('dontWrite') : tr('write')}`) : '', hasDepth ? undefined : tr('depthUnusedWarning')));
  const targets = asArray(pass.outputs).map(asObject).flatMap((o) => {
    const m = /^RTV(\d*)$/.exec(String(o.as ?? ''));
    return m ? [{ index: Number(m[1] || 0), name: String(o.name ?? '') || String(o.res ?? '') }] : [];
  });
  if (targets.length === 0) return rows;
  const mode = (index: number) => {
    const b = state?.blend.find((x) => x.target === index);
    const m = b ? blendModeOfTarget(b) : null;
    return m === null ? '' : m === 'custom' ? tr('custom') : tr(BLEND_LABEL[m]);
  };
  const own = targets.filter((t) => linkedState(g, name, `blend${t.index}`));
  const rest = [...new Set(targets.filter((t) => !own.includes(t)).map((t) => mode(t.index)))];
  rows.push(row('blend', 'Blend State', rest.length > 1 ? tr('perOutput') : (rest[0] ?? '')));
  for (const t of own) rows.push(row(`blend${t.index}`, `Blend: ${t.name || tr('outputIndex', t.index)}`, mode(t.index)));
  return rows;
}

// 新しいノードの値。パスの〇から作るときは、パイプラインの今の設定にする (見た目が変わらないように)
export function initialState(port: string, state?: PassPorts['state']): JsonObject {
  const kind = stateKindOf(port);
  const now = kind === 'depth' ? state?.depth : (state?.blend.find((b) => port === `blend${b.target}`) ?? state?.blend[0]);
  const base: JsonObject =
    kind === 'depth'
      ? { depthFunc: 'Less', depthWriteMask: 'All' }
      : { blendEnable: false, srcBlend: 'One', destBlend: 'Zero', blendOp: 'Add', srcBlendAlpha: 'One', destBlendAlpha: 'Zero', blendOpAlpha: 'Add' };
  for (const f of FIELDS[kind]) if (now?.[f] !== undefined) base[f] = now[f];
  return base;
}

export function addStateNode(g: JsonObject, kind: StateKind, at: [number, number], values: JsonObject = initialState(kind)): { graph: JsonObject; name: string } {
  const all = stateNodes(g, kind);
  let name: string = kind;
  for (let i = 2; all[name]; ++i) name = `${kind}${i}`;
  const next = withEditor(g, NODES[kind], { ...all, [name]: values });
  return { graph: withEditor(next, 'nodes', { ...asObject(editorOf(g).nodes), [stateId(kind, name)]: at.map(Math.round) }), name };
}
export function setState(g: JsonObject, kind: StateKind, name: string, patch: JsonObject): JsonObject {
  const all = stateNodes(g, kind);
  return withEditor(g, NODES[kind], { ...all, [name]: { ...asObject(all[name]), ...patch } });
}
export function removeStateNode(g: JsonObject, kind: StateKind, name: string): JsonObject {
  const all = { ...stateNodes(g, kind) };
  delete all[name];
  let next = withEditor(g, NODES[kind], all);
  for (const p of passesOf(g).map((x) => String(x.name)))
    for (const [port, n] of Object.entries(linksOf(g, p))) if (n === name && stateKindOf(port) === kind) next = linkState(next, p, port, '');
  return next;
}

// パスの〇をノードにつなぐ。空で未接続 (C++ が既定の設定に戻す)
export function linkState(g: JsonObject, pass: string, port: string, name: string): JsonObject {
  const own = { ...linksOf(g, pass) };
  if (name) own[port] = name;
  else delete own[port];
  return moveStateLinks(g, pass, null, own);
}
// パスのつながりを消す (to = null) か、別の名前に移す
export function moveStateLinks(g: JsonObject, from: string, to: string | null, own: JsonObject = to === null ? {} : linksOf(g, from)): JsonObject {
  if (!editorOf(g).stateLinks && Object.keys(own).length === 0) return g;
  const links = { ...asObject(editorOf(g).stateLinks) };
  delete links[from];
  if (Object.keys(own).length > 0) links[to ?? from] = own;
  return withEditor(g, 'stateLinks', links);
}
