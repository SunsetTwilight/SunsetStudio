// ============================================================
//  シェーダーのノードの種類。〇の型は、つないだ相手から決まる
//
//    入力      頂点からの値、位置、視線、時間、定数の変数、テクスチャ、数値、色
//    光        外のノードエディターで Light の〇につないだライト (Lighting = 全部の合計、Main Light = 最初の平行光源)
//    計算      四則、内積、混ぜる、範囲を切る …
//    組み換え  成分に分ける、まとめる、型の変換
//  1 つのノードは、HLSL の変数 1 つになる (generate.ts)。
//  ノードと〇の名前は英語。日本語は一覧の説明 (hint) に書き、日本語でも探せるようにする。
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
  pins: [pin('x', 'In', def)],
  expr: ([x]) => (typeof f === 'string' ? `${f}(${x})` : f(x)),
});

export const OPS: Record<string, Op> = {
  add: { label: 'Add', hint: '足す: A + B', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} + ${b}` },
  sub: { label: 'Subtract', hint: '引く: A - B', group: 'calc', pins: AB(0, 0), expr: ([a, b]) => `${a} - ${b}` },
  mul: { label: 'Multiply', hint: '掛ける: A × B', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} * ${b}` },
  div: { label: 'Divide', hint: '割る: A ÷ B', group: 'calc', pins: AB(1, 1), expr: ([a, b]) => `${a} / ${b}` },
  lerp: { label: 'Lerp', hint: '混ぜる: T が 0 なら A、1 なら B', group: 'calc', pins: [...AB(0, 1), pin('t', 'T', 0.5)], expr: ([a, b, t]) => `lerp(${a}, ${b}, ${t})` },
  saturate: one('Saturate', '0〜1 に切る', 'saturate'),
  smoothstep: {
    label: 'Smoothstep',
    hint: 'なめらかに切る: Min で 0、Max で 1',
    group: 'calc',
    pins: [pin('lo', 'Min', 0), pin('hi', 'Max', 1), pin('x', 'In', 0.5)],
    expr: ([lo, hi, x]) => `smoothstep(${lo}, ${hi}, ${x})`,
  },
  step: { label: 'Step', hint: '2 つに切る: In が Edge 以上なら 1、ほかは 0', group: 'calc', pins: [pin('edge', 'Edge', 0.5), pin('x', 'In', 0)], expr: ([e, x]) => `step(${e}, ${x})` },
  dot: { label: 'Dot Product', hint: '内積', group: 'calc', pins: AB(0, 0), result: 1, expr: ([a, b]) => `dot(${a}, ${b})` },
  cross: { label: 'Cross Product', hint: '外積', group: 'calc', pins: AB(0, 0), fixed: 3, expr: ([a, b]) => `cross(${a}, ${b})` },
  normalize: one('Normalize', '正規化: 長さを 1 にする', 'normalize', 1),
  length: { ...one('Length', '長さ', 'length'), result: 1 },
  reflect: { label: 'Reflect', hint: '反射: 向き I を、法線 N の面で反射する', group: 'calc', pins: [pin('i', 'I', 0), pin('n', 'N', 0)], fixed: 3, expr: ([i, n]) => `reflect(${i}, ${n})` },
  pow: { label: 'Power', hint: '累乗: Base の Exp 乗 (0 より小さい値は 0 にする)', group: 'calc', pins: [pin('a', 'Base', 1), pin('b', 'Exp', 2)], expr: ([a, b]) => `pow(max(${a}, 0), ${b})` },
  min: { label: 'Min', hint: '小さいほう', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `min(${a}, ${b})` },
  max: { label: 'Max', hint: '大きいほう', group: 'calc', pins: AB(0, 1), expr: ([a, b]) => `max(${a}, ${b})` },
  negate: one('Negate', '符号を反転: -In', (x) => `-${x}`),
  oneMinus: one('One Minus', '1 から引く: 1 - In', (x) => `1 - ${x}`),
  half: one('Pack 0-1', '-1〜1 を 0〜1 に: In × 0.5 + 0.5 (法線をテクスチャに書くとき)', (x) => `${x} * 0.5 + 0.5`),
  unhalf: one('Unpack -1-1', '0〜1 を -1〜1 に: In × 2 - 1', (x) => `${x} * 2 - 1`),
  abs: one('Absolute', '絶対値', 'abs'),
  frac: one('Fraction', '小数部', 'frac'),
  sqrt: one('Square Root', '平方根 (0 より小さい値は 0 にする)', (x) => `sqrt(max(${x}, 0))`),
  sin: one('Sine', 'sin: ラジアン', 'sin'),
  cos: one('Cosine', 'cos: ラジアン', 'cos'),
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
// 一覧に出す日本語の説明 (日本語でも探せるように)
const JA: Record<string, string> = { Normal: '法線', Tangent: '接線', 'Vertex Color': '頂点の色', 'Screen Position': '画面の位置 (ピクセル)', 'Object Color': '物体の色', 'Light Direction': 'ライトの向き (光が進む向き)', 'Camera Position': 'カメラの位置', 'Viewport Size': '画面の大きさ' };
const withJa = (label: string, hint: string) => (JA[label] ? `${JA[label]}: ${hint}` : hint);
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

// 光のノードに渡す法線と位置。つないでいなければ、頂点からの値を使う
function surfaceOf(c: ShaderContext, input: InputOf): { normal: string; position: string; error?: string } {
  const n = input('normal');
  const own = c.varyings.find(isNormal);
  const p = input('position');
  const at = p ? convert(p.expr, p.type, 'float3') : worldPos(c);
  return {
    normal: n ? convert(n.expr, n.type, 'float3') : own ? `i.${own.name}` : 'float3(0, 1, 0)',
    position: at ?? '(float3)0',
    error: !n && !own ? 'Normal に、ワールドの法線をつないでください' : !at ? 'Position に、ワールドの位置をつないでください (全画面のパスは、深度のテクスチャを名前に depth を入れて足すと、自動で求めます)' : undefined,
  };
}

// 「＋ ノード」の一覧
export function menuItems(c: ShaderContext): MenuItem[] {
  const out: MenuItem[] = [];
  const input = (section: string, label: string, node: MenuItem['node'], hint?: string) => out.push({ group: 'input', section, label, hint, node });
  for (const v of c.varyings) if (v !== svPos(c) && v !== worldVarying(c)) input('頂点から', varyingLabel(v), { kind: 'varying', name: v.name }, withJa(varyingLabel(v), v.type));
  if (worldPos(c)) input('頂点から', 'World Position', { kind: 'worldPos' }, '位置 (ワールド): float3');
  if (worldPos(c) && hasVar(c, 'gCameraPos')) input('頂点から', 'View Direction', { kind: 'view' }, '視線: 面からカメラへの向き (float3)');
  const p = svPos(c);
  if (p) input('頂点から', varyingLabel(p), { kind: 'varying', name: p.name }, withJa(varyingLabel(p), p.type));
  for (const t of c.decls.textures) input('テクスチャ', t.name, { kind: 'texture', name: t.name }, t.type);
  input('値', 'Number', { kind: 'number', type: 'float' }, '数値');
  input('値', 'Color', { kind: 'color', values: { v: [1, 1, 1, 1] } }, '色');
  input('値', 'Time', { kind: 'time' }, '時間: 起動してからの秒数');
  input('光', 'Lighting', { kind: 'lighting' }, 'ライティング: Light の〇につないだライト全部の明るさの合計 (点光源とスポットも)');
  input('光', 'Main Light', { kind: 'mainLight' }, '主なライト: 最初の平行光源の、面から光への向きと色 (トゥーンなど)');
  for (const v of c.decls.vars) if (v.name !== 'gTime') input('定数', varLabel(v.name), { kind: 'var', name: v.name }, withJa(varLabel(v.name), `${v.cbuffer}.${v.name} (${v.type})`));
  for (const [kind, op] of Object.entries(OPS)) out.push({ group: 'calc', section: '計算', label: op.label, hint: op.hint, node: { kind } });
  out.push({ group: 'shape', section: '組み換え', label: 'Split', hint: '成分に分ける: x / y / z / w (r / g / b / a)', node: { kind: 'split' } });
  out.push({ group: 'shape', section: '組み換え', label: 'Combine', hint: 'まとめる: 成分を 1 つの値にする', node: { kind: 'combine', type: 'float4', values: { w: [1] } } });
  out.push({ group: 'shape', section: '組み換え', label: 'Convert', hint: '型の変換: float / float3 / uint など', node: { kind: 'convert', type: 'float3' } });
  return out;
}

export function groupOf(kind: string): Group {
  if (kind === 'out') return 'out';
  if (OPS[kind]) return 'calc';
  return kind === 'split' || kind === 'combine' || kind === 'convert' ? 'shape' : 'input';
}
// ライト関係のノード (黄色で出す)
export const isLightNode = (n: Pick<ShaderNode, 'kind' | 'name'>) => n.kind === 'lighting' || n.kind === 'mainLight' || (n.kind === 'var' && n.name === 'gLightDir');

export function titleOf(n: ShaderNode, c: ShaderContext): string {
  switch (n.kind) {
    case 'out': return 'Output';
    case 'varying': return varyingLabel(c.varyings.find((v) => v.name === n.name) ?? { name: n.name ?? '', type: '', semantic: '', modifier: '' });
    case 'worldPos': return 'World Position';
    case 'view': return 'View Direction';
    case 'time': return 'Time';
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
    case 'out': return c.decls.outputs.map((o) => pin(o.name, o.name));
    case 'texture': return [pin('uv', 'UV')];
    case 'lighting': return [pin('normal', 'Normal'), pin('position', 'Position'), pin('roughness', 'Roughness', 0.5)];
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
    case 'lighting': {
      const s = surfaceOf(c, input);
      const r = input('roughness');
      const rough = r ? convert(r.expr, r.type, 'float') : literalOf(n.values?.roughness ?? [0.5], 'float');
      return { type: 'NodeLighting', expr: `nodeLighting(${s.position}, ${s.normal}, ${rough}, ${lightMask(c)})`, outs: [{ id: 'diffuse', label: 'Diffuse', type: 'float3', suffix: '.diffuse' }, { id: 'specular', label: 'Specular', type: 'float3', suffix: '.specular' }], error: s.error };
    }
    case 'mainLight':
      return { type: 'NodeMainLight', expr: `nodeMainLight(${lightMask(c)})`, outs: [{ id: 'direction', label: 'Direction', type: 'float3', suffix: '.direction' }, { id: 'color', label: 'Color', type: 'float3', suffix: '.color' }] };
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
