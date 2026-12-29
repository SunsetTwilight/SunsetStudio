// ============================================================
//  シェーダーのノードの値の型 ("float" / "float3" / "uint" …) と、型の変換
// ============================================================
export const VALUE_TYPES = ['float', 'float2', 'float3', 'float4', 'int', 'uint'];

export const baseOf = (t: string) => t.replace(/[1-4]$/, '');
export const dimOf = (t: string) => Number(/[1-4]$/.exec(t)?.[0] ?? 1);
export const withDim = (base: string, n: number) => (n === 1 ? base : `${base}${n}`);
export const floatN = (n: number) => withDim('float', n);

// expr (変数の名前か、成分を付けた変数) を from から to にする。
//  ・多い成分は後ろを捨てる。足りない成分は 0、4 つ目 (アルファ) は 1
//  ・スカラーはすべての成分に入れる。color = true (出力) のときのアルファだけは 1
export function convert(expr: string, from: string, to: string, color = false): string {
  if (from === to) return expr;
  const f = dimOf(from);
  const t = dimOf(to);
  if (f === t) return `${to}(${expr})`;
  if (f === 1) return color && t === 4 ? `${to}(${expr}, ${expr}, ${expr}, 1)` : `(${to})${expr}`;
  if (f > t) {
    const cut = `${expr}.${'xyzw'.slice(0, t)}`;
    return baseOf(from) === baseOf(to) ? cut : `${to}(${cut})`;
  }
  const pad = Array.from({ length: t - f }, (_, i) => (f + i === 3 ? '1' : '0'));
  return `${to}(${[expr, ...pad].join(', ')})`;
}

// 数値を HLSL に書く
export function literal(v: number): string {
  return Number.isFinite(v) ? String(Number(v.toPrecision(7))) : '0';
}
export function literalOf(values: number[], type: string): string {
  const n = dimOf(type);
  const list = Array.from({ length: n }, (_, i) => literal(values[i] ?? 0));
  return n === 1 ? (baseOf(type) === 'float' ? `float(${list[0]})` : `${type}(${list[0]})`) : `${type}(${list.join(', ')})`;
}
