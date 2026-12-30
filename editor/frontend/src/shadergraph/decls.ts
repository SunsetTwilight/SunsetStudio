// ============================================================
//  シェーダーのノードが使える入力と出力を、HLSL の宣言から読む
//
//    parseDecls    入出力の宣言ファイル (.io.hlsli) と共通の #include から、テクスチャ / サンプラー / 定数の変数 / 出力 (SV_Target)
//    parseVaryings 頂点シェーダーの戻り値の構造体 (ピクセルシェーダーの入力になる)
//    addTimeDecl   cbuffer Frame に時間 (gTime) の宣言を足す
//  GPU は使わない。#if は見ない (書いてあるものをすべて読む)。
// ============================================================
export interface ValueDecl {
  name: string;
  type: string; // "float3" / "uint" …
}
export interface VarDecl extends ValueDecl {
  cbuffer: string;
}
export interface Varying extends ValueDecl {
  semantic: string;
  modifier: string; // "nointerpolation" など (なければ空)
}
export interface ShaderDecls {
  textures: ValueDecl[]; // type は 1 画素の型
  samplers: string[]; // 比較用 (SamplerComparisonState) は入れない
  vars: VarDecl[];
  matrices: string[];
  cbuffers: { name: string; reg: number }[]; // register(b<番号>) を書いてあるもの
  outStruct: string; // 出力の構造体の名前 (なければ空)
  outputs: ValueDecl[];
}

export const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');

export const includesOf = (text: string): string[] => [...stripComments(text).matchAll(/^\s*#\s*include\s*["<]([^">]+)[">]/gm)].map((m) => m[1]);

const VALUE = /^(float|half|int|uint)([1-4]?)$/;
const normal = (t: string) => t.replace(/^half/, 'float').replace(/1$/, '');

export const parseCbuffers = (text: string) => [...stripComments(text).matchAll(/\bcbuffer\s+(\w+)\s*:\s*register\s*\(\s*b(\d+)\s*\)/g)].map((m) => ({ name: m[1], reg: Number(m[2]) }));

export function parseDecls(text: string): ShaderDecls {
  const s = stripComments(text);
  const out: ShaderDecls = { textures: [], samplers: [], vars: [], matrices: [], cbuffers: [], outStruct: '', outputs: [] };
  for (const m of s.matchAll(/\bTexture2D\s*(?:<\s*(\w+)\s*>)?\s+(\w+)\s*(?::[^;]*)?;/g)) {
    const type = normal(m[1] ?? 'float4');
    if (VALUE.test(type)) out.textures.push({ name: m[2], type });
  }
  for (const m of s.matchAll(/\bSamplerState\s+(\w+)\s*(?::[^;]*)?;/g)) out.samplers.push(m[1]);
  out.cbuffers = parseCbuffers(s);
  for (const cb of s.matchAll(/\bcbuffer\s+(\w+)[^{]*\{([^}]*)\}/g))
    // Lights (generated/lights.hlsli) は配列をたどって使うもので、変数だけでは役に立たない
    if (cb[1] !== 'Lights') for (const m of cb[2].matchAll(/(?:^|;)\s*(?:row_major\s+|column_major\s+)?(\w+)\s+(\w+)\s*(\[[^\]]*\])?\s*(?::[^;]*)?(?=;)/g)) {
      if (m[3]) continue;
      const type = normal(m[1]);
      if (VALUE.test(type)) out.vars.push({ cbuffer: cb[1], name: m[2], type });
      else if (/^(float|half)[1-4]x[1-4]$/.test(m[1])) out.matrices.push(m[2]);
    }
  for (const st of s.matchAll(/\bstruct\s+(\w+)\s*\{([^}]*)\}/g)) {
    const members = [...st[2].matchAll(/(\w+)\s+(\w+)\s*:\s*SV_Target(\d*)\s*;/gi)];
    if (members.length === 0) continue;
    out.outStruct = st[1];
    out.outputs = members.map((m) => ({ name: m[2], type: normal(m[1]) }));
  }
  return out;
}

export function parseVaryings(text: string, entry = 'main'): Varying[] {
  const s = stripComments(text);
  const fn = new RegExp(`\\b(\\w+)\\s+${entry}\\s*\\(`).exec(s);
  const st = fn && new RegExp(`\\bstruct\\s+${fn[1]}\\s*\\{([^}]*)\\}`).exec(s);
  if (!st) return [{ modifier: '', type: 'float4', name: 'pos', semantic: 'SV_Position' }];
  return [...st[1].matchAll(/((?:\b(?:nointerpolation|noperspective|centroid|linear|sample)\s+)*)(\w+)\s+(\w+)\s*:\s*(\w+)\s*;/g)].map((m) => ({
    modifier: m[1].trim(),
    type: normal(m[2]),
    name: m[3],
    semantic: m[4],
  }));
}

// エディターが渡すフレームの定数は、gViewportSize の次が gTime (render/ViewportRenderer.cpp)。並びが違えば null
export function addTimeDecl(text: string): string | null {
  const m = /(cbuffer\s+Frame\b[^{]*\{[^}]*\bgViewportSize\s*;[^\r\n}]*)(\r?\n)(\s*\})/.exec(text);
  if (!m) return null;
  const at = m.index + m[1].length;
  return `${text.slice(0, at)}${m[2]}\tfloat4   gTime;          // x: 起動してからの秒数${text.slice(at)}`;
}
