// ============================================================
//  シェーダーのノードから、ピクセルシェーダーの HLSL を作る (ノード → HLSL の一方通行)
//
//  1 行目の印 `// [shader-graph] <ノードのファイル> hash=<本体のハッシュ>` で、ノードから作ったものだと見分ける。
//  ハッシュが本体と合わなければ、あとから手で書き換えられている (上書きする前に確かめる)。
// ============================================================
import type { ShaderContext, OutPin } from './nodes';
import { evaluate, inputPins, LIGHT_KINDS, titleOf } from './nodes';
import { linkTo, OUT, type ShaderGraph } from './graph';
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

export function generate(g: ShaderGraph, c: ShaderContext): Generated {
  const info: Record<string, NodeInfo> = {};
  const inTypes: Record<string, string> = {};
  const lines: string[] = [];
  const nodeOf = new Map(g.nodes.map((n) => [n.id, n]));

  // 使われているノード (出力からさかのぼる)
  const used = new Set<string>();
  const mark = (id: string) => {
    if (used.has(id)) return;
    used.add(id);
    for (const l of g.links) if (l.to[0] === id) mark(l.from[0]);
  };
  mark(OUT);

  const visiting = new Set<string>();
  const inputOf = (id: string) => (pin: string) => {
    const l = linkTo(g, id, pin);
    if (!l || visiting.has(l.from[0])) return null;
    const from = visit(l.from[0]);
    const out = from?.outs.find((o) => o.id === l.from[1]);
    if (!out) return null;
    inTypes[`${id}.${pin}`] = out.type;
    return { expr: `${l.from[0]}${out.suffix}`, type: out.type };
  };
  function visit(id: string): NodeInfo | null {
    if (info[id]) return info[id];
    const n = nodeOf.get(id);
    if (!n || n.kind === 'out') return null;
    visiting.add(id);
    const e = evaluate(n, c, inputOf(id));
    visiting.delete(id);
    info[id] = { outs: e.outs, error: e.error, used: used.has(id) };
    if (used.has(id)) {
      for (const b of e.before ?? []) lines.push(b);
      lines.push(`const ${e.type} ${id} = ${e.expr};   // ${titleOf(n, c)}`);
    }
    return info[id];
  }

  // 出力 (先にたどって、使うものを順番に書く)
  const out = nodeOf.get(OUT)!;
  const tail: string[] = [];
  for (const p of inputPins(out, c)) {
    const v = inputOf(OUT)(p.id);
    const type = c.decls.outputs.find((o) => o.name === p.id)!.type;
    if (v) tail.push(`o.${p.id} = ${convert(v.expr, v.type, type, true)};`);
  }
  for (const n of g.nodes) visit(n.id); // 使っていないノードも、型は出す
  info[OUT] = { outs: [], used: true };
  const lostOutputs = g.links.filter((l) => l.to[0] === OUT && !c.decls.outputs.some((o) => o.name === l.to[1])).map((l) => l.to[1]);

  const st = c.decls.outStruct;
  const lit = lines.some((l) => /\bnode(Lighting|MainLight)\(/.test(l));
  // ノードがあれば、まだどこにもつないでいなくても読む (外のノードに Light の〇を出し、先にライトをつなげるように)
  const reads = lit || g.nodes.some((n) => LIGHT_KINDS.includes(n.kind));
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
    ...(lines.some((l) => l.includes('worldPosition('))
      ? ['// 画面の位置と深度から、ワールドの位置を戻す', 'float3 worldPosition(float4 pos)', '{', '\tconst float2 ndc = pos.xy * gViewportSize.zw * float2(2, -2) + float2(-1, 1);', '\tconst float4 w = mul(gInvViewProj, float4(ndc, pos.z, 1));', '\treturn w.xyz / w.w;', '}', '']
      : []),
    ...lightReaders(c, lines),
    ...(lit ? lightFunctions(c) : []),
    `${st} ${g.entry}(PSIn i)`,
    '{',
    `\t${st} o = (${st})0;`,
    ...lines.map((l) => `\t${l}`),
    ...tail.map((l) => `\t${l}`),
    '\treturn o;',
    '}',
    '',
  ].join('\n');
  return { text: `// [shader-graph] ${fileOf(graphPathFor(g.shader))} hash=${hashOf(body)}\n${body}`, info, inTypes, lostOutputs };
}
