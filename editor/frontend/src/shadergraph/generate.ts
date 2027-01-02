// ============================================================
//  シェーダーのノードから、ピクセルシェーダーの HLSL を作る (ノード → HLSL の一方通行)
//
//  1 行目の印 `// [shader-graph] <ノードのファイル> hash=<本体のハッシュ>` で、ノードから作ったものだと見分ける。
//  ハッシュが本体と合わなければ、あとから手で書き換えられている (上書きする前に確かめる)。
// ============================================================
import type { FuncSign, ShaderContext, OutPin } from './nodes';
import { calledFuncs, type FuncMap } from './functions';
import { tr } from '../i18n';
import { evaluate, inputPins, isClip, LIGHT_KINDS, titleOf } from './nodes';
import { IN, OUT, type ShaderGraph } from './graph';
import { convert } from './types';

export interface NodeInfo {
  outs: OutPin[];
  error?: string;
  used: boolean; // 出力までつながっている
}
export interface Generated {
  text: string;
  info: Record<string, NodeInfo>;
  inTypes: Record<string, string>; // "<ノード>.<〇>" → つないだ値の型
  lostOutputs: string[]; // 宣言がなくなったのに、線の残っている出力
}

const MARK = /^\/\/ \[shader-graph\] (\S+) hash=([0-9a-f]+)\r?\n/;
export function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; ++i) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}
export const isGenerated = (text: string) => MARK.test(text);
export function isEdited(text: string): boolean {
  const m = MARK.exec(text);
  return !!m && hashOf(text.slice(m[0].length).replace(/\r\n/g, '\n')) !== m[2];
}
// 手書きに切り替える: 印と、書き換えないように書いた行を取る
export const toHandwritten = (text: string) => text.replace(MARK, '').replace(/^\/\/ ノードから自動で作った[^\n]*\n/, '');

export const graphPathFor = (shader: string) => shader.replace(/(\.ps)?\.hlsl$/i, '') + '.graph.json';
const fileOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

// ---- 光のノード: 生成した lights.hlsli の cbuffer Lights (外で Light の〇につないだライト) を読む ----
const LIGHTS = /(^|\/)generated\/lights\.hlsli$/;
export const usesLights = (text: string) => /^#include "[^"]*generated\/lights\.hlsli"/m.test(text);

// cbuffer Lights の番号。ふつうは b2。前からの描画ノードのように、ほかの cbuffer が使っていれば空いた番号
function lightsRegister(c: Pick<ShaderContext, 'decls'>): number {
  const taken = new Set(c.decls.cbuffers.filter((b) => b.name !== 'Lights').map((b) => b.reg));
  let reg = 2;
  while (taken.has(reg)) ++reg;
  return reg;
}
// シェーダーがライトを読むための行 (up: shaders/ までの道)
export function lightsInclude(c: Pick<ShaderContext, 'decls'>, shader: string): string[] {
  const reg = lightsRegister(c);
  const up = '../'.repeat(Math.max(0, shader.split('/').length - 2));
  return [...(reg !== 2 ? [`#define LIGHTS_REGISTER b${reg}   // b2 は、ほかの cbuffer が使っている`] : []), `#include "${up}generated/lights.hlsli"`];
}
// Light ノード: gLights から、その種類の n 番目 (0 から) を取り出す。値は変えない。なければすべて 0
function lightReaders(c: ShaderContext, lines: string[]): string[] {
  const out: string[] = [];
  if (lines.some((l) => l.includes('(NodeLightBase)0'))) out.push('struct NodeLightBase { float3 position; float3 direction; };', '');
  for (const k of c.lights ?? []) {
    const id = k.id;
    if (!lines.some((l) => l.includes(` nodeLight_${id}(`))) continue;
    const ones = k.params.filter((p) => p.name === 'color' || p.name === 'intensity');
    out.push(
      `// cbuffer Lights に入っている値 (${id})`,
      `struct NodeLight_${id} { float3 position; float3 direction; LightParams_${id} params; };`,
      `NodeLight_${id} nodeLight_${id}(uint n, uint mask)`,
      '{',
      `\tNodeLight_${id} r = (NodeLight_${id})0;`,
      '\tfor (uint k = 0; k < gLightCount.x; ++k)',
      '\t{',
      `\t\tif (gLights[k].info.x != LIGHT_TYPE_${id})`,
      '\t\t\tcontinue;',
      '\t\tif (gLights[k].info.y != 0xFFFFFFFFu && (gLights[k].info.y & mask) == 0)',
      '\t\t\tcontinue;   // ライトリンク: この物体は照らさない',
      '\t\tif (n-- > 0)',
      '\t\t\tcontinue;',
      '\t\tr.position  = gLights[k].position.xyz;',
      '\t\tr.direction = gLights[k].direction.xyz;',
      `\t\tr.params    = unpackLight_${id}(gLights[k]);`,
      '\t\treturn r;',
      '\t}',
      // シーンにライトがまだなければ、仮の向きから照らす (手書きの描画ノードと同じ)
      ...(id === 'directional' && c.decls.vars.some((v) => v.name === 'gLightDir')
        ? ['\tif (gLightCount.y == 0 && n == 0)', '\t{', '\t\tr.direction = gLightDir.xyz;', ...ones.map((p) => `\t\tr.params.${p.name} = 1;`), '\t}']
        : []),
      '\treturn r;',
      '}',
      '',
    );
  }
  return out;
}
// 前の形のノード (Lighting、Main Light) の計算
function lightFunctions(c: ShaderContext): string[] {
  const has = (name: string) => c.decls.vars.some((v) => v.name === name);
  const skip = ['\t\tif (gLights[k].info.y != 0xFFFFFFFFu && (gLights[k].info.y & mask) == 0)', '\t\t\tcontinue;   // ライトリンク: この物体は照らさない'];
  // シーンにライトがまだなければ、仮の向きから照らす (手書きの描画ノードと同じ)
  const none = has('gLightDir');
  return [
    '// つないだライト全部の明るさの合計 (拡散と、正規化したブリン・フォンの鏡面)',
    'struct NodeLighting { float3 diffuse; float3 specular; float brightness; };',
    'NodeLighting nodeLighting(float3 position, float3 normal, float roughness, uint mask)',
    '{',
    '\tNodeLighting r = (NodeLighting)0;',
    '\tLightSurface s;',
    '\ts.position = position;',
    '\ts.normal   = normalize(normal);',
    `\ts.view     = ${has('gCameraPos') ? 'normalize(gCameraPos.xyz - position)' : 's.normal'};`,
    '\tconst float a = max(roughness, 0.04) * max(roughness, 0.04);',
    '\tconst float shininess = clamp(2.0 / max(a * a, 1e-4) - 2.0, 1.0, 2048.0);',
    '\tfor (uint k = 0; k < gLightCount.x; ++k)',
    '\t{',
    ...skip,
    '\t\tconst LightSample ls = evaluateLight(gLights[k], s);',
    '\t\tconst float3 e = ls.radiance * saturate(dot(s.normal, ls.direction));',
    '\t\tr.diffuse  += e;',
    '\t\tr.specular += e * (shininess + 8) / 25.1327 * pow(saturate(dot(s.normal, normalize(ls.direction + s.view))), shininess);',
    '\t}',
    ...(none ? ['\tif (gLightCount.y == 0)', '\t\tr.diffuse = saturate(dot(s.normal, -gLightDir.xyz));'] : []),
    '\tr.brightness = max(r.diffuse.r, max(r.diffuse.g, r.diffuse.b));',
    '\treturn r;',
    '}',
    '',
    '// 最初の平行光源。direction は面から光への向き、color は色 × 強さ。つないでいなければ color は 0',
    'struct NodeMainLight { float3 direction; float3 color; };',
    'NodeMainLight nodeMainLight(uint mask)',
    '{',
    '\tNodeMainLight r;',
    '\tr.direction = float3(0, 1, 0);',
    '\tr.color     = 0;',
    '#ifdef LIGHT_TYPE_directional',
    '\tfor (uint k = 0; k < gLightCount.x; ++k)',
    '\t{',
    '\t\tif (gLights[k].info.x != LIGHT_TYPE_directional)',
    '\t\t\tcontinue;',
    ...skip,
    '\t\tconst LightSample ls = evaluateLight(gLights[k], (LightSurface)0);',
    '\t\tr.direction = ls.direction;',
    '\t\tr.color     = ls.radiance;',
    '\t\treturn r;',
    '\t}',
    '#endif',
    ...(none ? ['\tif (gLightCount.y == 0)', '\t{', '\t\tr.direction = -gLightDir.xyz;', '\t\tr.color     = 1;', '\t}'] : []),
    '\treturn r;',
    '}',
    '',
  ];
}

// ノードを、出口からさかのぼって順番に書く。シェーダーの本体にも、関数の中身にも使う
interface Walked {
  lines: string[];
  tail: { id: string; expr: string; type: string }[]; // 出口の〇に入る値
  info: Record<string, NodeInfo>;
  inTypes: Record<string, string>;
  calls: string[]; // 使っている関数
}
function walk(g: Pick<ShaderGraph, 'nodes' | 'links'>, c: ShaderContext): Walked {
  const info: Record<string, NodeInfo> = {};
  const inTypes: Record<string, string> = {};
  const lines: string[] = [];
  const calls: string[] = [];
  const nodeOf = new Map(g.nodes.map((n) => [n.id, n]));

  // 使われているノード (出力と、描かない所を決めるノードからさかのぼる)
  const used = new Set<string>();
  const mark = (id: string) => {
    if (used.has(id)) return;
    used.add(id);
    for (const l of g.links) if (l.to[0] === id) mark(l.from[0]);
  };
  const clips = g.nodes.filter((n) => isClip(n, c.funcs)).map((n) => n.id);
  [OUT, ...clips].forEach(mark);

  const visiting = new Set<string>();
  const linked = (id: string, pin: string) => g.links.find((l) => l.to[0] === id && l.to[1] === pin);
  const inputOf = (id: string) => (pin: string) => {
    const l = linked(id, pin);
    if (!l || visiting.has(l.from[0])) return null;
    const from = visit(l.from[0]);
    const out = from?.outs.find((o) => o.id === l.from[1]);
    if (!out) return null;
    inTypes[`${id}.${pin}`] = out.type;
    return { expr: l.from[0] === IN ? `a_${out.id}` : `${l.from[0]}${out.suffix}`, type: out.type };
  };
  function visit(id: string): NodeInfo | null {
    if (info[id]) return info[id];
    const n = nodeOf.get(id);
    if (!n || n.kind === 'out') return null;
    visiting.add(id);
    const e = evaluate(n, c, inputOf(id));
    visiting.delete(id);
    info[id] = { outs: e.outs, error: e.error, used: used.has(id) };
    if (used.has(id) && id !== IN) {
      for (const b of e.before ?? []) lines.push(b);
      lines.push(`${e.statement ?? `const ${e.type} ${id} = ${e.expr}`};   // ${titleOf(n, c)}`);
      if (n.kind === 'func' && c.funcs?.[n.name ?? '']) calls.push(n.name!);
    }
    return info[id];
  }

  // 描かない所を先に決めてから、出力 (たどって、使うものを順番に書く)
  clips.forEach(visit);
  const tail: Walked['tail'] = [];
  for (const p of inputPins(nodeOf.get(OUT)!, c)) {
    const v = inputOf(OUT)(p.id);
    if (v) tail.push({ id: p.id, ...v });
  }
  for (const n of g.nodes) visit(n.id); // 使っていないノードも、型は出す
  info[OUT] = { outs: [], used: true };
  return { lines, tail, info, inTypes, calls };
}

// 関数を呼べるようにする (出力の型は中身から決まるので、先に中をたどる)
export function withFuncs(c: ShaderContext, funcs: FuncMap = c.funcs ?? {}): ShaderContext & { body: (name: string) => Walked } {
  const done = new Map<string, Walked>();
  const open = new Set<string>();
  const body = (name: string): Walked => {
    const old = done.get(name);
    if (old) return old;
    open.add(name);
    const w = walk(funcs[name], { ...next, within: funcs[name] });
    open.delete(name);
    done.set(name, w);
    return w;
  };
  const sign = (name: string): FuncSign => {
    const f = funcs[name];
    if (!f || open.has(name)) return { outs: [], error: tr('functionRecursive', name) };
    const w = body(name);
    const bad = Object.entries(w.info).find(([, i]) => i.used && i.error);
    return { outs: f.outputs.map((o) => w.tail.find((t) => t.id === o.id)?.type ?? 'float'), error: bad && tr('functionInnerError', bad[1].error) };
  };
  const next = { ...c, funcs, sign, body };
  return next;
}

// 使っている関数を、呼ばれるものが先になるように HLSL にする
function functionLines(calls: string[], c: ReturnType<typeof withFuncs>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const write = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const f = c.funcs![name];
    const w = c.body(name);
    w.calls.forEach(write);
    const { outs } = c.sign!(name);
    const members = f.outputs.length > 0 ? f.outputs.map((o, k) => `${outs[k]} ${o.id};`) : ['float unused;'];
    out.push(
      `// 関数 ${name}: ${f.inputs.map((p) => p.label).join(', ')} -> ${f.outputs.map((o) => o.label).join(', ')}`.replace(/[\r\n\\]/g, ' '),
      `struct Fn_${name} { ${members.join(' ')} };`,
      `Fn_${name} fn_${name}(${['PSIn i', ...f.inputs.map((p) => `${p.type} a_${p.id}`)].join(', ')})`,
      '{',
      `\tFn_${name} r = (Fn_${name})0;`,
      ...w.lines.map((l) => `\t${l}`),
      ...w.tail.map((t) => `\tr.${t.id} = ${t.expr};`),
      '\treturn r;',
      '}',
      '',
    );
  };
  calls.forEach(write);
  return out;
}

export function generate(g: ShaderGraph, base: ShaderContext): Generated {
  const c = withFuncs({ ...base, within: undefined }, { ...base.funcs, ...g.funcs });
  const { lines, tail, info, inTypes, calls } = walk(g, c);
  const lostOutputs = g.links.filter((l) => l.to[0] === OUT && !c.decls.outputs.some((o) => o.name === l.to[1])).map((l) => l.to[1]);

  const functions = functionLines(calls, c);
  const all = [...functions, ...lines];
  const st = c.decls.outStruct;
  const lit = all.some((l) => /\bnode(Lighting|MainLight)\(/.test(l));
  // ノードがあれば、まだどこにもつないでいなくても読む (外のノードに Light の〇を出し、先にライトをつなげるように)
  const reads = lit || [g.nodes, ...[...calledFuncs(g.nodes, c.funcs!)].map((f) => c.funcs![f]?.nodes ?? [])].some((list) => list.some((n) => LIGHT_KINDS.includes(n.kind)));
  const body = [
    `// ノードから自動で作った HLSL。ここを書き換えても、次にノードを変えたときに消える (手で書くなら「手書きに切り替える」)`,
    ...g.includes.filter((i) => !LIGHTS.test(i)).map((i) => `#include "${i}"`),
    ...(g.io ? [`#include "${fileOf(g.io)}"`] : []),
    ...(reads ? lightsInclude(c, g.shader) : []),
    '',
    '// 頂点シェーダーから受け取る値',
    'struct PSIn',
    '{',
    ...c.varyings.map((v) => `\t${v.modifier ? `${v.modifier} ` : ''}${v.type} ${v.name} : ${v.semantic};`),
    '};',
    '',
    ...(all.some((l) => l.includes('worldPosition('))
      ? ['// 画面の位置と深度から、ワールドの位置を戻す', 'float3 worldPosition(float4 pos)', '{', '\tconst float2 ndc = pos.xy * gViewportSize.zw * float2(2, -2) + float2(-1, 1);', '\tconst float4 w = mul(gInvViewProj, float4(ndc, pos.z, 1));', '\treturn w.xyz / w.w;', '}', '']
      : []),
    ...lightReaders(c, all),
    ...(lit ? lightFunctions(c) : []),
    ...functions,
    `${st} ${g.entry}(PSIn i)`,
    '{',
    `\t${st} o = (${st})0;`,
    ...lines.map((l) => `\t${l}`),
    ...tail.map((t) => `\to.${t.id} = ${convert(t.expr, t.type, c.decls.outputs.find((o) => o.name === t.id)!.type, true)};`),
    '\treturn o;',
    '}',
    '',
  ].join('\n');
  return { text: `// [shader-graph] ${fileOf(graphPathFor(g.shader))} hash=${hashOf(body)}\n${body}`, info, inTypes, lostOutputs };
}
