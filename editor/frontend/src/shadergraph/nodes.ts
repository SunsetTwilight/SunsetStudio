// ============================================================
//  シェーダーのノードの種類。〇の型は、つないだ相手から決まる
//
//    入力      頂点からの値、位置、視線、時間、定数の変数、テクスチャ、数値、色
//    光        外のノードエディターで Light の〇につないだライト。〇は cbuffer Lights の gLights に入っている値そのもの (種類と、その何番目か)
//              Lighting (全部の合計) と Main Light (最初の平行光源) は前の形。一覧には出さないが、使っているグラフのために残す
//    計算      四則、内積、混ぜる、範囲を切る …
//    関数      いくつかの処理をまとめたもの (functions.ts)
//    組み換え  成分に分ける、まとめる、型の変換
//    描かない  Alpha Clip。出力の〇がなく、置くだけで効く (isClip)
//  1 つのノードは、HLSL の変数 1 つになる (generate.ts)。
//  ノードと〇の名前は英語。日本語は一覧の説明 (hint) に書き、日本語でも探せるようにする。
// ============================================================
import type { ShaderDecls, Varying } from './decls';
import type { ShaderNode } from './graph';
import { BUILTIN, calledFuncs, spread, wouldRecurse, type FuncMap, type ShaderFunc } from './functions';
import { baseOf, convert, dimOf, floatN, literalOf, withDim } from './types';
import { tr, type MsgId } from '../i18n';

export interface LightKind {
  id: string;
  label: string;
  params: { name: string; type: string }[]; // type は HLSL の型
}
export interface FuncSign {
  outs: string[]; // 出力の型
  error?: string;
}
export interface ShaderContext {
  decls: ShaderDecls;
  varyings: Varying[];
  mesh: boolean; // メッシュを描くノード (false = 全画面)
  funcs?: FuncMap; // 呼べる関数
  within?: ShaderFunc; // 中を開いている関数 (なければシェーダー)
  sign?: (name: string) => FuncSign; // 関数の出力の型 (generate.ts が入れる)
  lights?: LightKind[]; // ライトの種類と、cbuffer Lights に入る値
}
export interface InPin {
  id: string;
  label: string;
  def?: number; // つないでいないときの値 (なければ書き換えられない)
}
export interface OutPin {
  id: string;
  label: string;
  type: string;
  suffix: string; // 変数のあとに付ける成分
}
export interface Evaluated {
  type: string; // 変数の型
  expr: string;
  before?: string[]; // 変数の前に書く行
  statement?: string; // 変数にしない、そのまま書く行 (値を出さないノード)
  outs: OutPin[];
  error?: string;
}
export type InputOf = (pin: string) => { expr: string; type: string } | null; // つないでいなければ null

type Op = {
  label: string;
  group: 'calc';
  hint: MsgId;
  pins: InPin[];
  // 大きさは、つないだものの小さいほう (スカラーは数えない)。fixed なら決まった大きさ
  fixed?: number;
  scalar?: string[]; // いつもスカラーで受ける〇
  result?: 1; // 結果がスカラー
  expr: (a: string[]) => string;
};
const pin = (id: string, label: string, def?: number): InPin => ({ id, label, def });
const AB = (a: number, b: number) => [pin('a', 'A', a), pin('b', 'B', b)];
const one = (label: string, hint: MsgId, f: string | ((x: string) => string), def = 0): Op => ({
  label,
  hint,
  group: 'calc',
  pins: [pin('x', 'In', def)],
  expr: ([x]) => (typeof f === 'string' ? `${f}(${x})` : f(x)),
});

export const OPS: Record<string, Op> = {
  add: { label: 'Add', hint: 'opAdd', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} + ${b}` },
  sub: { label: 'Subtract', hint: 'opSubtract', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} - ${b}` },
  mul: { label: 'Multiply', hint: 'opMultiply', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} * ${b}` },
  div: { label: 'Divide', hint: 'opDivide', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} / ${b}` },
  lerp: { label: 'Lerp', hint: 'opLerp', group: 'calc', pins: [...AB(0, 1), pin('t', 'T', 0.5)], expr: ([a, b, t]) => `lerp(${a}, ${b}, ${t})` },
  saturate: one('Saturate', 'opSaturate', 'saturate'),
  smoothstep: {
    label: 'Smoothstep',
    hint: 'opSmoothstep',
    group: 'calc',
    pins: [pin('lo', 'Min', 0), pin('hi', 'Max', 1), pin('x', 'In', 0.5)],
    expr: ([lo, hi, x]) => `smoothstep(${lo}, ${hi}, ${x})`,
  },
  step: { label: 'Step', hint: 'opStep', group: 'calc', pins: [pin('edge', 'Edge', 0.5), pin('x', 'In', 0)], expr: ([e, x]) => `step(${e}, ${x})` },
  dot: { label: 'Dot Product', hint: 'opDot', group: 'calc', pins: AB(0, 0), result: 1, expr: ([a, b]) => `dot(${a}, ${b})` },
  cross: { label: 'Cross Product', hint: 'opCross', group: 'calc', pins: AB(0, 0), fixed: 3, expr: ([a, b]) => `cross(${a}, ${b})` },
  normalize: one('Normalize', 'opNormalize', 'normalize', 1),
  length: { ...one('Length', 'opLength', 'length'), result: 1 },
  reflect: { label: 'Reflect', hint: 'opReflect', group: 'calc', pins: [pin('i', 'I', 0), pin('n', 'N', 0)], fixed: 3, expr: ([i, n]) => `reflect(${i}, ${n})` },
  pow: { label: 'Power', hint: 'opPower', group: 'calc', pins: [pin('a', 'Base', 1), pin('b', 'Exp', 2)], expr: ([a, b]) => `pow(max(${a}, 0), ${b})` },
  min: { label: 'Min', hint: 'opMin', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `min(${a}, ${b})` },
  max: { label: 'Max', hint: 'opMax', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `max(${a}, ${b})` },
  negate: one('Negate', 'opNegate', (x) => `-${x}`),
  oneMinus: one('One Minus', 'opOneMinus', (x) => `1 - ${x}`),
  half: one('Pack 0-1', 'opRemapTo01', (x) => `${x} * 0.5 + 0.5`),
  unhalf: one('Unpack -1-1', 'opRemapFrom01', (x) => `${x} * 2 - 1`),
  abs: one('Absolute', 'opAbs', 'abs'),
  frac: one('Fraction', 'opFrac', 'frac'),
  sqrt: one('Square Root', 'opSqrt', (x) => `sqrt(max(${x}, 0))`),
  sin: one('Sine', 'opSin', 'sin'),
  cos: one('Cosine', 'opCos', 'cos'),
  clip: { label: 'Alpha Clip', hint: 'opAlphaClip', group: 'calc', pins: [pin('a', 'Alpha', 1), pin('t', 'Threshold', 0.5)], expr: ([a, t]) => `clip(${a} - ${t})` },
};

// 値を出さずに働くノード。出力につながっていなくても HLSL に書く。これを含む関数の呼び出しも同じ
export const isClip = (n: Pick<ShaderNode, 'kind' | 'name'>, funcs: FuncMap = {}): boolean =>
  n.kind === 'clip' || (n.kind === 'func' && [n.name ?? '', ...calledFuncs(funcs[n.name ?? '']?.nodes ?? [], funcs)].some((f) => !!funcs[f]?.nodes.some((x) => x.kind === 'clip')));

export type Group = 'func' | 'input' | 'calc' | 'shape' | 'out';
export interface MenuItem {
  group: Group;
  section: string;
  label: string;
  hint?: string;
  node: Omit<ShaderNode, 'id' | 'x' | 'y'>;
}

const VARYING_LABEL: [RegExp, string][] = [
  [/^(uv|texcoord)\d*$/i, 'UV'],
  [/normal/i, 'Normal'],
  [/world.*pos|pos.*w(orld)?$/i, 'World Position'],
  [/tangent/i, 'Tangent'],
  [/^colou?r/i, 'Vertex Color'],
];
export function varyingLabel(v: Varying): string {
  if (/^SV_Position$/i.test(v.semantic)) return 'Screen Position';
  return VARYING_LABEL.find(([re]) => re.test(v.name))?.[1] ?? v.name;
}
const VAR_LABEL: Record<string, string> = { gColor: 'Object Color', gLightDir: 'Light Direction', gCameraPos: 'Camera Position', gViewportSize: 'Viewport Size' };
// 一覧に出す説明 (説明の言葉でも探せるように)
const VALUE_HINT: Record<string, MsgId> = { Normal: 'valNormal', Tangent: 'valTangent', 'Vertex Color': 'valVertexColor', 'Screen Position': 'valScreenPos', 'Object Color': 'valObjectColor', 'Light Direction': 'valLightDir', 'Camera Position': 'valCameraPos', 'Viewport Size': 'valScreenSize' };
const withHint = (label: string, hint: string) => (VALUE_HINT[label] ? `${tr(VALUE_HINT[label])}: ${hint}` : hint);
export const varLabel = (name: string) => VAR_LABEL[name] ?? name;

const isNormal = (v: Varying) => v.type === 'float3' && /normal/i.test(v.name + v.semantic);
const uvOf = (c: ShaderContext) => c.varyings.find((v) => v.type === 'float2' && /^uv\d*$/i.test(v.name)) ?? c.varyings.find((v) => v.type === 'float2' && /^TEXCOORD/i.test(v.semantic));
const svPos = (c: ShaderContext) => c.varyings.find((v) => /^SV_Position$/i.test(v.semantic));
const worldVarying = (c: ShaderContext) => c.varyings.find((v) => v.type === 'float3' && /world.*pos|pos.*w(orld)?$/i.test(v.name));
const hasVar = (c: ShaderContext, name: string) => c.decls.vars.some((v) => v.name === name);

// ワールドの位置: 頂点から渡されていればそれ、なければ画面の位置と深度から戻す。全画面のパスの深度は、名前に depth を含むテクスチャから読む
function worldPos(c: ShaderContext): string | null {
  const w = worldVarying(c);
  if (w) return `i.${w.name}`;
  const p = svPos(c);
  if (!p || !c.decls.matrices.includes('gInvViewProj') || !hasVar(c, 'gViewportSize')) return null;
  if (c.mesh) return `worldPosition(i.${p.name})`;
  const d = c.decls.textures.find((t) => /depth/i.test(t.name) && /^float/.test(t.type));
  if (!d) return null;
  const z = `${d.name}.Load(int3(i.${p.name}.xy, 0))${d.type === 'float' ? '' : '.x'}`;
  return `worldPosition(float4(i.${p.name}.xy, ${z}, 1))`;
}

// ライトリンクのマスク。描画ノードは物体の gLightMask、全画面のパスは G-Buffer に書いたテクスチャ (名前に lightMask を含む uint) から読む
function lightMask(c: ShaderContext): string {
  if (c.mesh) return hasVar(c, 'gLightMask') ? 'gLightMask.x' : '0xFFFFFFFFu';
  const p = svPos(c);
  const t = c.decls.textures.find((x) => /lightmask/i.test(x.name) && /^uint/.test(x.type));
  return p && t ? `${t.name}.Load(int3(i.${p.name}.xy, 0))${t.type === 'uint' ? '' : '.x'}` : '0xFFFFFFFFu';
}

// 面の法線: 頂点からの値。全画面のパスは G-Buffer (名前に normal を含むテクスチャ。[0, 1] で入っている) から読む
function worldNormal(c: ShaderContext): string | null {
  const own = c.varyings.find(isNormal);
  if (own) return `i.${own.name}`;
  const p = svPos(c);
  const t = c.mesh ? undefined : c.decls.textures.find((x) => /normal/i.test(x.name) && /^float[34]$/.test(x.type));
  return p && t ? `(${t.name}.Load(int3(i.${p.name}.xy, 0)).xyz * 2 - 1)` : null;
}

// 光のノードが照らす面。自動で取る (入力の〇は出さない)。前に Normal などへつないだ線が残っていれば、それを使う
function surfaceOf(c: ShaderContext, input: InputOf): { normal: string; position: string; error?: string } {
  const n = input('normal');
  const own = worldNormal(c);
  const p = input('position');
  const at = p ? convert(p.expr, p.type, 'float3') : worldPos(c);
  return {
    normal: n ? convert(n.expr, n.type, 'float3') : (own ?? 'float3(0, 1, 0)'),
    position: at ?? '(float3)0',
    error: !n && !own ? tr('needNormal') : !at ? tr('needPosition') : undefined,
  };
}

// Lighting に前からつないである線の〇。線を切ると消える
export const oldPins = (n: ShaderNode): InPin[] => (n.kind === 'lighting' ? [pin('normal', 'Normal'), pin('position', 'Position'), pin('roughness', 'Roughness')] : []);

// 「＋ ノード」の一覧
export function menuItems(c: ShaderContext): MenuItem[] {
  const out: MenuItem[] = [];
  const input = (section: string, label: string, node: MenuItem['node'], hint?: string) => out.push({ group: 'input', section, label, hint, node });
  for (const v of c.varyings) if (v !== svPos(c) && v !== worldVarying(c)) input(tr('catVertex'), varyingLabel(v), { kind: 'varying', name: v.name }, withHint(varyingLabel(v), v.type));
  if (worldPos(c)) input(tr('catVertex'), 'World Position', { kind: 'worldPos' }, tr('valWorldPos'));
  if (worldPos(c) && hasVar(c, 'gCameraPos')) input(tr('catVertex'), 'View Direction', { kind: 'view' }, tr('valView'));
  const p = svPos(c);
  if (p) input(tr('catVertex'), varyingLabel(p), { kind: 'varying', name: p.name }, withHint(varyingLabel(p), p.type));
  for (const t of c.decls.textures) input(tr('texture'), t.name, { kind: 'texture', name: t.name }, t.type);
  input(tr('catValue'), 'Number', { kind: 'number', type: 'float' }, tr('valNumber'));
  input(tr('catValue'), 'Color', { kind: 'color', values: { v: [1, 1, 1, 1] } }, tr('color'));
  input(tr('catValue'), 'Time', { kind: 'time' }, tr('valTime'));
  for (const l of c.lights ?? []) input(tr('catLight'), `Light (${l.id})`, { kind: 'light', name: l.id }, tr('nodeLight', l.label));
  for (const v of c.decls.vars) if (v.name !== 'gTime') input(tr('constants'), varLabel(v.name), { kind: 'var', name: v.name }, withHint(varLabel(v.name), `${v.cbuffer}.${v.name} (${v.type})`));
  const inside = c.within ? [c.within.name] : [];
  for (const f of Object.values(c.funcs ?? {}))
    if (!wouldRecurse(inside, f.name, c.funcs!)) out.push({ group: 'func', section: tr('catFunctions'), label: f.name, hint: f.note || (f === BUILTIN[f.name] ? tr('toonNote') : tr('functionHint', f.inputs.map((p) => p.label).join(', '))), node: { kind: 'func', name: f.name } });
  for (const [kind, op] of Object.entries(OPS)) out.push({ group: 'calc', section: tr('catMath'), label: op.label, hint: tr(op.hint), node: { kind } });
  out.push({ group: 'shape', section: tr('catShape'), label: 'Split', hint: tr('opSplit'), node: { kind: 'split' } });
  out.push({ group: 'shape', section: tr('catShape'), label: 'Combine', hint: tr('opCombine'), node: { kind: 'combine', type: 'float4', values: { w: [1] } } });
  out.push({ group: 'shape', section: tr('catShape'), label: 'Convert', hint: tr('opConvert'), node: { kind: 'convert', type: 'float3' } });
  return out;
}

export function groupOf(kind: string): Group {
  if (kind === 'out') return 'out';
  if (kind === 'func') return 'func';
  if (OPS[kind]) return 'calc';
  return kind === 'split' || kind === 'combine' || kind === 'convert' ? 'shape' : 'input';
}
// つないだライトを読むノード (前の形も含む)
export const LIGHT_KINDS = ['light', 'lighting', 'mainLight'];
// ライト関係のノード (黄色で出す)
export const isLightNode = (n: Pick<ShaderNode, 'kind' | 'name'>) => LIGHT_KINDS.includes(n.kind) || (n.kind === 'var' && n.name === 'gLightDir');

export function titleOf(n: ShaderNode, c: ShaderContext): string {
  switch (n.kind) {
    case 'in': return 'Input';
    case 'out': return 'Output';
    case 'func': return n.name ?? 'Function';
    case 'varying': return varyingLabel(c.varyings.find((v) => v.name === n.name) ?? { name: n.name ?? '', type: '', semantic: '', modifier: '' });
    case 'worldPos': return 'World Position';
    case 'view': return 'View Direction';
    case 'time': return 'Time';
    case 'light': return 'Light';
    case 'lighting': return 'Lighting';
    case 'mainLight': return 'Main Light';
    case 'var': return varLabel(n.name ?? '');
    case 'texture': return n.name ?? 'Texture';
    case 'number': return 'Number';
    case 'color': return 'Color';
    case 'split': return 'Split';
    case 'combine': return 'Combine';
    case 'convert': return 'Convert';
    default: return OPS[n.kind]?.label ?? n.kind;
  }
}

export function inputPins(n: ShaderNode, c: ShaderContext): InPin[] {
  switch (n.kind) {
    case 'out': return c.within ? c.within.outputs.map((o) => pin(o.id, o.label)) : c.decls.outputs.map((o) => pin(o.name, o.name));
    case 'func': return (c.funcs?.[n.name ?? '']?.inputs ?? []).map((p) => pin(p.id, p.label, p.def?.[0] ?? 0));
    case 'texture': return [pin('uv', 'UV')];
    case 'split':
    case 'convert': return [pin('x', 'In')];
    case 'combine': return ['x', 'y', 'z', 'w'].slice(0, dimOf(n.type ?? 'float4')).map((k) => pin(k, k, 0));
    default: return OPS[n.kind]?.pins ?? [];
  }
}

const whole = (type: string, id = 'v', label = 'Out'): OutPin => ({ id, label, type, suffix: '' });
const parts = (type: string, letters: string): OutPin[] => [...letters.slice(0, dimOf(type))].map((l) => ({ id: l, label: l, type: baseOf(type), suffix: dimOf(type) === 1 ? '' : `.${l}` }));
// 色: まとめて、アルファなし、アルファだけ (ほかの成分は Split で取る)
const colorPins = (type: string): OutPin[] => {
  const all = whole(type, 'rgba', 'rgba'.slice(0, dimOf(type)));
  if (dimOf(type) !== 4 || baseOf(type) !== 'float') return [all];
  return [all, { id: 'rgb', label: 'rgb', type: withDim(baseOf(type), 3), suffix: '.rgb' }, { id: 'a', label: 'a', type: baseOf(type), suffix: '.a' }];
};

export function evaluate(n: ShaderNode, c: ShaderContext, input: InputOf): Evaluated {
  const lost = (type: string, outs: OutPin[], error: string): Evaluated => ({ type, expr: `(${type})0`, outs, error });
  const val = (type: string, expr: string): Evaluated => ({ type, expr, outs: [whole(type)] });
  switch (n.kind) {
    case 'in':
      return { type: 'float', expr: '', outs: (c.within?.inputs ?? []).map((p) => ({ id: p.id, label: p.label, type: p.type, suffix: p.id })) };
    case 'func': {
      const f = c.funcs?.[n.name ?? ''];
      if (!f) return { type: 'float', expr: 'float(0)', outs: [], error: tr('functionMissing', n.name) };
      const s = c.sign?.(f.name) ?? { outs: [] };
      const args = f.inputs.map((p) => {
        const x = input(p.id);
        return x ? convert(x.expr, x.type, p.type) : literalOf(spread(n.values?.[p.id] ?? p.def ?? [0], p.type), p.type);
      });
      return { type: `Fn_${f.name}`, expr: `fn_${f.name}(${['i', ...args].join(', ')})`, outs: f.outputs.map((o, k) => ({ id: o.id, label: o.label, type: s.outs[k] ?? 'float', suffix: `.${o.id}` })), error: s.error };
    }
    case 'varying': {
      const v = c.varyings.find((x) => x.name === n.name);
      if (!v) return lost('float3', [whole('float3')], tr('vsDoesNotPass', n.name));
      return val(v.type, isNormal(v) ? `normalize(i.${v.name})` : `i.${v.name}`);
    }
    case 'worldPos': {
      const w = worldPos(c);
      return w ? val('float3', w) : lost('float3', [whole('float3')], tr('noPositionSource'));
    }
    case 'view': {
      const w = worldPos(c);
      return w && hasVar(c, 'gCameraPos') ? val('float3', `normalize(gCameraPos.xyz - ${w})`) : lost('float3', [whole('float3')], tr('noViewSource'));
    }
    case 'light': {
      const kind = c.lights?.find((l) => l.id === n.name);
      const base = (['position', 'direction'] as const).map((k): OutPin => ({ id: k, label: k, type: 'float3', suffix: `.${k}` }));
      if (!kind) return { type: 'NodeLightBase', expr: '(NodeLightBase)0', outs: base, error: tr('noLightType', n.name) };
      const params = kind.params.map((p): OutPin => ({ id: `params.${p.name}`, label: p.name, type: p.type, suffix: `.params.${p.name}` }));
      const nth = Math.max(0, Math.round(n.values?.index?.[0] ?? 1) - 1);
      return { type: `NodeLight_${kind.id}`, expr: `nodeLight_${kind.id}(${nth}, ${lightMask(c)})`, outs: [...base, ...params] };
    }
    case 'lighting': {
      const s = surfaceOf(c, input);
      const r = input('roughness');
      const rough = r ? convert(r.expr, r.type, 'float') : literalOf(n.values?.roughness ?? [0.5], 'float');
      return { type: 'NodeLighting', expr: `nodeLighting(${s.position}, ${s.normal}, ${rough}, ${lightMask(c)})`, outs: [{ id: 'diffuse', label: 'Diffuse', type: 'float3', suffix: '.diffuse' }, { id: 'specular', label: 'Specular', type: 'float3', suffix: '.specular' }, { id: 'brightness', label: 'Brightness', type: 'float', suffix: '.brightness' }], error: s.error };
    }
    case 'mainLight':
      return { type: 'NodeMainLight', expr: `nodeMainLight(${lightMask(c)})`, outs: [{ id: 'direction', label: 'Direction', type: 'float3', suffix: '.direction' }, { id: 'color', label: 'Color', type: 'float3', suffix: '.color' }] };
    case 'time':
      return hasVar(c, 'gTime') ? val('float', 'gTime.x') : lost('float', [whole('float')], tr('noTime'));
    case 'var': {
      const v = c.decls.vars.find((x) => x.name === n.name);
      if (!v) return lost('float4', colorPins('float4'), tr('noDeclaration', n.name));
      return { type: v.type, expr: v.name, outs: dimOf(v.type) === 4 ? colorPins(v.type) : [whole(v.type)] };
    }
    case 'number': {
      const type = n.type ?? 'float';
      return val(type, literalOf(n.values?.v ?? [0], type));
    }
    case 'color':
      return { type: 'float4', expr: literalOf(n.values?.v ?? [1, 1, 1, 1], 'float4'), outs: colorPins('float4') };
    case 'texture': {
      const t = c.decls.textures.find((x) => x.name === n.name);
      if (!t) return lost('float4', colorPins('float4'), tr('noTextureDeclaration', n.name));
      const outs = colorPins(t.type);
      const uv = input('uv');
      const from = uvOf(c);
      const p = svPos(c);
      // 全画面のパスは、つないでいなければ同じ画素を読む
      if (!uv && (!c.mesh || !from)) {
        const expr = p ? `${t.name}.Load(int3(i.${p.name}.xy, 0))` : `${t.name}.Load(int3(0, 0, 0))`;
        return { type: t.type, expr, outs, error: c.mesh ? tr('noUvNote') : undefined };
      }
      const at = uv ? convert(uv.expr, uv.type, 'float2') : `i.${from!.name}`;
      const sampler = c.decls.samplers.includes(n.sampler ?? '') ? n.sampler : c.decls.samplers[0];
      if (sampler && baseOf(t.type) === 'float') return { type: t.type, expr: `${t.name}.Sample(${sampler}, ${at})`, outs };
      const size = `${t.name}Size_${n.id}`; // サンプラーがない / 整数のテクスチャは、いちばん近い画素を読む
      return { type: t.type, before: [`uint2 ${size};`, `${t.name}.GetDimensions(${size}.x, ${size}.y);`], expr: `${t.name}.Load(int3(saturate(${at}) * (${size} - 1), 0))`, outs };
    }
    case 'split': {
      const x = input('x');
      const type = x?.type ?? 'float4';
      return { type, expr: x?.expr ?? '(float4)0', outs: parts(type, 'xyzw') };
    }
    case 'combine': {
      const type = n.type ?? 'float4';
      const list = ['x', 'y', 'z', 'w'].slice(0, dimOf(type)).map((k) => {
        const i = input(k);
        return i ? convert(i.expr, i.type, 'float') : literalOf(n.values?.[k] ?? [0], 'float').slice(6, -1);
      });
      return val(type, `${type}(${list.join(', ')})`);
    }
    case 'convert': {
      const type = n.type ?? 'float3';
      const x = input('x');
      return val(type, x ? convert(x.expr, x.type, type) : `(${type})0`);
    }
  }
  const op = OPS[n.kind];
  if (!op) return lost('float', [whole('float')], tr('unknownNodeKind', n.kind));
  if (n.kind === 'clip') {
    // 色をそのままつないだら、アルファを使う
    const of = (p: InPin) => {
      const x = input(p.id);
      return !x ? literalOf(n.values?.[p.id] ?? [p.def ?? 0], 'float') : dimOf(x.type) === 4 ? convert(`${x.expr}.w`, baseOf(x.type), 'float') : convert(x.expr, x.type, 'float');
    };
    return { type: '', expr: '', outs: [], statement: op.expr(op.pins.map(of)) };
  }
  const got = op.pins.map((p) => input(p.id));
  const sizes = got.filter((x) => x !== null).map((x) => dimOf(x.type)).filter((d) => d > 1);
  const size = op.fixed ?? (sizes.length > 0 ? Math.min(...sizes) : 1);
  const type = floatN(size);
  const args = op.pins.map((p, i) => {
    const x = got[i];
    return x ? convert(x.expr, x.type, type) : size === 1 ? literalOf(n.values?.[p.id] ?? [p.def ?? 0], 'float') : `(${type})${literalOf(n.values?.[p.id] ?? [p.def ?? 0], 'float')}`;
  });
  return val(op.result ? 'float' : type, op.expr(args));
}
