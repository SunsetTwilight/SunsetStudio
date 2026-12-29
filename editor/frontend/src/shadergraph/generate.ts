// ============================================================
//  シェーダーのノードから、ピクセルシェーダーの HLSL を作る (ノード → HLSL の一方通行)
//
//  1 行目の印 `// [shader-graph] <ノードのファイル> hash=<本体のハッシュ>` で、ノードから作ったものだと見分ける。
//  ハッシュが本体と合わなければ、あとから手で書き換えられている (上書きする前に確かめる)。
// ============================================================
import type { ShaderContext, OutPin } from './nodes';
import { evaluate, inputPins, titleOf } from './nodes';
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
  const body = [
    `// ノードから自動で作った HLSL。ここを書き換えても、次にノードを変えたときに消える (手で書くなら「手書きに切り替える」)`,
    ...g.includes.map((i) => `#include "${i}"`),
    ...(g.io ? [`#include "${fileOf(g.io)}"`] : []),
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
