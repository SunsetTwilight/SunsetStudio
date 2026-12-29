// ============================================================
//  シェーダーのノードの種類。〇の型は、つないだ相手から決まる
//
//    入力      頂点からの値、位置、視線、時間、定数の変数、テクスチャ、数値、色
//    計算      四則、内積、混ぜる、範囲を切る …
//    組み換え  成分に分ける、まとめる、型の変換
//  1 つのノードは、HLSL の変数 1 つになる (generate.ts)。
// ============================================================
import type { ShaderDecls, Varying } from './decls';
import type { ShaderNode } from './graph';
import { baseOf, convert, dimOf, floatN, literalOf, withDim } from './types';

export interface ShaderContext {
  decls: ShaderDecls;
  varyings: Varying[];
  mesh: boolean; // メッシュを描くノード (false = 全画面)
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
  outs: OutPin[];
  error?: string;
}
export type InputOf = (pin: string) => { expr: string; type: string } | null; // つないでいなければ null

type Op = {
  label: string;
  group: 'calc';
  hint?: string;
  pins: InPin[];
  // 大きさは、つないだものの小さいほう (スカラーは数えない)。fixed なら決まった大きさ
  fixed?: number;
  scalar?: string[]; // いつもスカラーで受ける〇
  result?: 1; // 結果がスカラー
  expr: (a: string[]) => string;
};
const pin = (id: string, label: string, def?: number): InPin => ({ id, label, def });
const AB = (a: number, b: number) => [pin('a', 'A', a), pin('b', 'B', b)];
const one = (label: string, hint: string, f: string | ((x: string) => string), def = 0): Op => ({
  label,
  hint,
  group: 'calc',
  pins: [pin('x', '値', def)],
  expr: ([x]) => (typeof f === 'string' ? `${f}(${x})` : f(x)),
});

export const OPS: Record<string, Op> = {
  add: { label: '足す', hint: 'A + B', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} + ${b}` },
  sub: { label: '引く', hint: 'A - B', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} - ${b}` },
  mul: { label: '掛ける', hint: 'A × B', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} * ${b}` },
  div: { label: '割る', hint: 'A ÷ B', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} / ${b}` },
  lerp: { label: '混ぜる', hint: 'lerp: T が 0 なら A、1 なら B', group: 'calc', pins: [...AB(0, 1), pin('t', 'T', 0.5)], expr: ([a, b, t]) => `lerp(${a}, ${b}, ${t})` },
  saturate: one('0〜1 に切る', 'saturate', 'saturate'),
  smoothstep: {
    label: 'なめらかに切る',
    hint: 'smoothstep: 下限で 0、上限で 1',
    group: 'calc',
    pins: [pin('lo', '下限', 0), pin('hi', '上限', 1), pin('x', '値', 0.5)],
    expr: ([lo, hi, x]) => `smoothstep(${lo}, ${hi}, ${x})`,
  },
  step: { label: '2 つに切る', hint: 'step: 値が境目以上なら 1、ほかは 0', group: 'calc', pins: [pin('edge', '境目', 0.5), pin('x', '値', 0)], expr: ([e, x]) => `step(${e}, ${x})` },
  dot: { label: '内積', hint: 'dot', group: 'calc', pins: AB(0, 0), result: 1, expr: ([a, b]) => `dot(${a}, ${b})` },
  cross: { label: '外積', hint: 'cross', group: 'calc', pins: AB(0, 0), fixed: 3, expr: ([a, b]) => `cross(${a}, ${b})` },
  normalize: one('正規化', 'normalize: 長さを 1 にする', 'normalize', 1),
  length: { ...one('長さ', 'length', 'length'), result: 1 },
  reflect: { label: '反射', hint: 'reflect: 向き I を、法線 N の面で反射する', group: 'calc', pins: [pin('i', 'I', 0), pin('n', 'N', 0)], fixed: 3, expr: ([i, n]) => `reflect(${i}, ${n})` },
  pow: { label: '累乗', hint: 'pow: 値の B 乗 (0 より小さい値は 0 にする)', group: 'calc', pins: [pin('a', '値', 1), pin('b', 'B', 2)], expr: ([a, b]) => `pow(max(${a}, 0), ${b})` },
  min: { label: '小さいほう', hint: 'min', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `min(${a}, ${b})` },
  max: { label: '大きいほう', hint: 'max', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `max(${a}, ${b})` },
  negate: one('符号を反転', '-値', (x) => `-${x}`),
  oneMinus: one('1 から引く', '1 - 値', (x) => `1 - ${x}`),
  half: one('-1〜1 を 0〜1 に', '値 × 0.5 + 0.5 (法線をテクスチャに書くとき)', (x) => `${x} * 0.5 + 0.5`),
  unhalf: one('0〜1 を -1〜1 に', '値 × 2 - 1', (x) => `${x} * 2 - 1`),
  abs: one('絶対値', 'abs', 'abs'),
  frac: one('小数部', 'frac', 'frac'),
  sqrt: one('平方根', 'sqrt (0 より小さい値は 0 にする)', (x) => `sqrt(max(${x}, 0))`),
  sin: one('sin', 'ラジアン', 'sin'),
  cos: one('cos', 'ラジアン', 'cos'),
};

export type Group = 'input' | 'calc' | 'shape' | 'out';
export interface MenuItem {
  group: Group;
  section: string;
  label: string;
  hint?: string;
  node: Omit<ShaderNode, 'id' | 'x' | 'y'>;
}

const VARYING_LABEL: [RegExp, string][] = [
  [/^(uv|texcoord)\d*$/i, 'UV'],
  [/normal/i, '法線'],
  [/world.*pos|pos.*w(orld)?$/i, '位置 (ワールド)'],
  [/tangent/i, '接線'],
  [/^colou?r/i, '頂点の色'],
];
export function varyingLabel(v: Varying): string {
  if (/^SV_Position$/i.test(v.semantic)) return '画面の位置 (ピクセル)';
  return VARYING_LABEL.find(([re]) => re.test(v.name))?.[1] ?? v.name;
}
const VAR_LABEL: Record<string, string> = { gColor: '物体の色', gLightDir: 'ライトの向き (光が進む向き)', gCameraPos: 'カメラの位置', gViewportSize: '画面の大きさ' };
export const varLabel = (name: string) => VAR_LABEL[name] ?? name;

const isNormal = (v: Varying) => v.type === 'float3' && /normal/i.test(v.name + v.semantic);
const uvOf = (c: ShaderContext) => c.varyings.find((v) => v.type === 'float2' && /^uv\d*$/i.test(v.name)) ?? c.varyings.find((v) => v.type === 'float2' && /^TEXCOORD/i.test(v.semantic));
const svPos = (c: ShaderContext) => c.varyings.find((v) => /^SV_Position$/i.test(v.semantic));
const worldVarying = (c: ShaderContext) => c.varyings.find((v) => v.type === 'float3' && /world.*pos|pos.*w(orld)?$/i.test(v.name));
const hasVar = (c: ShaderContext, name: string) => c.decls.vars.some((v) => v.name === name);

// ワールドの位置: 頂点から渡されていればそれ、なければ画面の位置と深度から戻す
function worldPos(c: ShaderContext): string | null {
  const w = worldVarying(c);
  if (w) return `i.${w.name}`;
  const p = svPos(c);
  return c.mesh && p && c.decls.matrices.includes('gInvViewProj') && hasVar(c, 'gViewportSize') ? `worldPosition(i.${p.name})` : null;
}

// 「＋ ノード」の一覧
export function menuItems(c: ShaderContext): MenuItem[] {
  const out: MenuItem[] = [];
  const input = (section: string, label: string, node: MenuItem['node'], hint?: string) => out.push({ group: 'input', section, label, hint, node });
  for (const v of c.varyings) if (v !== svPos(c) && v !== worldVarying(c)) input('頂点から', varyingLabel(v), { kind: 'varying', name: v.name }, v.type);
  if (worldPos(c)) input('頂点から', '位置 (ワールド)', { kind: 'worldPos' }, 'float3');
  if (worldPos(c) && hasVar(c, 'gCameraPos')) input('頂点から', '視線', { kind: 'view' }, '面からカメラへの向き (float3)');
  const p = svPos(c);
  if (p) input('頂点から', varyingLabel(p), { kind: 'varying', name: p.name }, p.type);
  for (const t of c.decls.textures) input('テクスチャ', t.name, { kind: 'texture', name: t.name }, t.type);
  input('値', '数値', { kind: 'number', type: 'float' });
  input('値', '色', { kind: 'color', values: { v: [1, 1, 1, 1] } });
  input('値', '時間', { kind: 'time' }, '起動してからの秒数');
  for (const v of c.decls.vars) if (v.name !== 'gTime') input('定数', varLabel(v.name), { kind: 'var', name: v.name }, `${v.cbuffer}.${v.name} (${v.type})`);
  for (const [kind, op] of Object.entries(OPS)) out.push({ group: 'calc', section: '計算', label: op.label, hint: op.hint, node: { kind } });
  out.push({ group: 'shape', section: '組み換え', label: '成分に分ける', hint: 'x / y / z / w (r / g / b / a)', node: { kind: 'split' } });
  out.push({ group: 'shape', section: '組み換え', label: 'まとめる', hint: '成分を 1 つの値にする', node: { kind: 'combine', type: 'float4', values: { w: [1] } } });
  out.push({ group: 'shape', section: '組み換え', label: '型の変換', hint: 'float / float3 / uint など', node: { kind: 'convert', type: 'float3' } });
  return out;
}

export function groupOf(kind: string): Group {
  if (kind === 'out') return 'out';
  if (OPS[kind]) return 'calc';
  return kind === 'split' || kind === 'combine' || kind === 'convert' ? 'shape' : 'input';
}
export function titleOf(n: ShaderNode, c: ShaderContext): string {
  switch (n.kind) {
    case 'out': return '出力';
    case 'varying': return varyingLabel(c.varyings.find((v) => v.name === n.name) ?? { name: n.name ?? '', type: '', semantic: '', modifier: '' });
    case 'worldPos': return '位置 (ワールド)';
    case 'view': return '視線';
    case 'time': return '時間';
    case 'var': return varLabel(n.name ?? '');
    case 'texture': return n.name ?? 'テクスチャ';
    case 'number': return '数値';
    case 'color': return '色';
    case 'split': return '成分に分ける';
    case 'combine': return 'まとめる';
    case 'convert': return '型の変換';
    default: return OPS[n.kind]?.label ?? n.kind;
  }
}

export function inputPins(n: ShaderNode, c: ShaderContext): InPin[] {
  switch (n.kind) {
    case 'out': return c.decls.outputs.map((o) => pin(o.name, o.name));
    case 'texture': return [pin('uv', 'UV')];
    case 'split':
    case 'convert': return [pin('x', '値')];
    case 'combine': return ['x', 'y', 'z', 'w'].slice(0, dimOf(n.type ?? 'float4')).map((k) => pin(k, k, 0));
    default: return OPS[n.kind]?.pins ?? [];
  }
}

const whole = (type: string, id = 'v', label = '値'): OutPin => ({ id, label, type, suffix: '' });
const parts = (type: string, letters: string): OutPin[] => [...letters.slice(0, dimOf(type))].map((l) => ({ id: l, label: l, type: baseOf(type), suffix: dimOf(type) === 1 ? '' : `.${l}` }));
// 色: まとめて、アルファなし、アルファだけ (ほかの成分は「成分に分ける」で取る)
const colorPins = (type: string): OutPin[] => {
  const all = whole(type, 'rgba', 'rgba'.slice(0, dimOf(type)));
  if (dimOf(type) !== 4 || baseOf(type) !== 'float') return [all];
  return [all, { id: 'rgb', label: 'rgb', type: withDim(baseOf(type), 3), suffix: '.rgb' }, { id: 'a', label: 'a', type: baseOf(type), suffix: '.a' }];
};

export function evaluate(n: ShaderNode, c: ShaderContext, input: InputOf): Evaluated {
  const lost = (type: string, outs: OutPin[], error: string): Evaluated => ({ type, expr: `(${type})0`, outs, error });
  const val = (type: string, expr: string): Evaluated => ({ type, expr, outs: [whole(type)] });
  switch (n.kind) {
    case 'varying': {
      const v = c.varyings.find((x) => x.name === n.name);
      if (!v) return lost('float3', [whole('float3')], `頂点シェーダーが ${n.name} を渡していません`);
      return val(v.type, isNormal(v) ? `normalize(i.${v.name})` : `i.${v.name}`);
    }
    case 'worldPos': {
      const w = worldPos(c);
      return w ? val('float3', w) : lost('float3', [whole('float3')], '位置を求める値 (worldPos か gInvViewProj) がありません');
    }
    case 'view': {
      const w = worldPos(c);
      return w && hasVar(c, 'gCameraPos') ? val('float3', `normalize(gCameraPos.xyz - ${w})`) : lost('float3', [whole('float3')], '視線を求める値 (gCameraPos と位置) がありません');
    }
    case 'time':
      return hasVar(c, 'gTime') ? val('float', 'gTime.x') : lost('float', [whole('float')], 'cbuffer Frame に gTime がありません');
    case 'var': {
      const v = c.decls.vars.find((x) => x.name === n.name);
      if (!v) return lost('float4', colorPins('float4'), `${n.name} の宣言がありません`);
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
      if (!t) return lost('float4', colorPins('float4'), `テクスチャ ${n.name} の宣言がありません`);
      const outs = colorPins(t.type);
      const uv = input('uv');
      const from = uvOf(c);
      const p = svPos(c);
      // 全画面のパスは、つないでいなければ同じ画素を読む
      if (!uv && (!c.mesh || !from)) {
        const expr = p ? `${t.name}.Load(int3(i.${p.name}.xy, 0))` : `${t.name}.Load(int3(0, 0, 0))`;
        return { type: t.type, expr, outs, error: c.mesh ? '頂点シェーダーが UV を渡していないので、画面の同じ位置の画素を読みます' : undefined };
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
  if (!op) return lost('float', [whole('float')], `知らない種類のノードです: ${n.kind}`);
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
