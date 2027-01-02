// ============================================================
//  新しく作るシェーダーのノードの、最初の形。宣言にあるもので、すぐ見える絵になるように組む
//    メッシュ   色 = 基本色 × テクスチャ × 物体の色 (照らすのは、出力が 1 つのときだけ)、法線、ライトのマスク
//               トゥーンなら、最初の平行光源の当たり方を Toon ノードで 2 段に分けて掛ける
//    全画面     最初の色のテクスチャをそのまま出す
// ============================================================
import { addNode, connect, OUT, patchNode, type PinRef, type ShaderGraph, type ShaderNode } from './graph';
import type { ShaderContext } from './nodes';
import { baseOf, dimOf } from './types';
import { tr } from '../i18n';

export function initialGraph(head: Pick<ShaderGraph, 'shader' | 'io' | 'vs' | 'mesh' | 'entry' | 'includes'>, c: ShaderContext, toon = false): ShaderGraph {
  let g: ShaderGraph = { version: 1, ...head, nodes: [{ id: OUT, kind: 'out', x: 1120, y: 120 }], links: [] };
  const add = (x: number, y: number, node: Omit<ShaderNode, 'id' | 'x' | 'y'>) => {
    const r = addNode(g, { ...node, x, y });
    g = r.graph;
    return r.id;
  };
  const link = (from: PinRef, to: PinRef) => (g = connect(g, from, to));
  const outputs = c.decls.outputs;
  const has = (name: string) => c.decls.vars.some((v) => v.name === name);
  const picture = c.decls.textures.find((t) => baseOf(t.type) === 'float' && dimOf(t.type) >= 3);

  if (!c.mesh) {
    if (picture && outputs[0]) link([add(840, 120, { kind: 'texture', name: picture.name }), 'rgba'], [OUT, outputs[0].name]);
    else if (outputs[0]) link([add(840, 120, { kind: 'color', values: { v: [0.16, 0.17, 0.19, 1] } }), 'rgba'], [OUT, outputs[0].name]);
    return g;
  }

  const normal = c.varyings.find((v) => v.type === 'float3' && /normal/i.test(v.name + v.semantic));
  const taken = new Set<string>();
  const pick = (test: (name: string, type: string) => boolean) => {
    const o = outputs.find((x) => !taken.has(x.name) && test(x.name, x.type));
    if (o) taken.add(o.name);
    return o?.name;
  };
  const mask = has('gLightMask') ? pick((n, t) => baseOf(t) === 'uint' && /mask/i.test(n)) : undefined;
  const normalOut = normal ? pick((n) => /normal/i.test(n)) : undefined;
  const color = pick((n, t) => baseOf(t) === 'float' && /color|albedo|diffuse/i.test(n)) ?? pick((_, t) => baseOf(t) === 'float');

  let left = 670;
  if (color) {
    const factors: PinRef[] = [];
    const row = () => factors.length * 125;
    if (picture && c.varyings.some((v) => v.type === 'float2')) factors.push([add(0, row(), { kind: 'texture', name: picture.name }), 'rgb']);
    if (has('baseColor')) factors.push([add(0, row(), { kind: 'var', name: 'baseColor' }), 'rgb']);
    if (has('gColor')) factors.push([add(0, row(), { kind: 'var', name: 'gColor' }), 'rgb']);
    if (factors.length === 0) factors.push([add(0, 0, { kind: 'color', values: { v: [0.8, 0.8, 0.8, 1] } }), 'rgb']);
    let at = factors[0];
    factors.slice(1).forEach((f, i) => {
      const m = add(230 + i * 220, 50 + i * 60, { kind: 'mul' });
      link(at, [m, 'a']);
      link(f, [m, 'b']);
      at = [m, 'v'];
    });
    const sun = c.lights?.find((l) => l.id === 'directional');
    const gives = (name: string) => !!sun?.params.some((p) => p.name === name);
    if (toon && (outputs.length !== 1 || !normal || !sun)) throw new Error(tr('toonNotPossible'));
    if (outputs.length === 1 && normal && (sun || has('gLightDir'))) {
      // 面の向きと、光へ向かう向き (ライトの direction は光の進む向きなので、逆にする) の内積
      const light = sun ? add(0, 440, { kind: 'light', name: sun.id }) : add(0, 440, { kind: 'var', name: 'gLightDir' });
      const flip = add(230, 470, { kind: 'negate' });
      link([light, sun ? 'direction' : 'rgb'], [flip, 'x']);
      const d = add(450, 390, { kind: 'dot' });
      link([add(230, 380, { kind: 'varying', name: normal.name }), 'v'], [d, 'a']);
      link([flip, 'v'], [d, 'b']);
      let shade: PinRef;
      if (toon) {
        const t = add(670, 260, { kind: 'func', name: 'Toon' });
        link([d, 'v'], [t, 'x']);
        shade = [t, 'v'];
      } else {
        const s = add(670, 390, { kind: 'saturate' });
        link([d, 'v'], [s, 'x']);
        let bright: PinRef = [s, 'v'];
        for (const [i, name] of ['color', 'intensity'].filter(gives).entries()) {
          const m = add(890 + i * 220, 390 + i * 60, { kind: 'mul' });
          link(bright, [m, 'a']);
          link([light, `params.${name}`], [m, 'b']);
          bright = [m, 'v'];
        }
        const l = add(1330, 260, { kind: 'lerp', values: { a: [0.25], b: [1] } });
        link(bright, [l, 't']);
        shade = [l, 'v'];
      }
      const right = toon ? 900 : 1550;
      g = patchNode(g, OUT, { x: right + 220 });
      const m = add(right, 120, { kind: 'mul' });
      link(at, [m, 'a']);
      link(shade, [m, 'b']);
      at = [m, 'v'];
    }
    // ほかの出力もあるとき (G-Buffer) のアルファは、色ではなく別の値 (金属度など) に使う。0 にしておく
    if (outputs.length > 1) {
      left = factors.length * 220;
      g = patchNode(g, OUT, { x: left + 450 });
      const s = add(left, 0, { kind: 'split' });
      const m = add(left + 220, 0, { kind: 'combine', type: 'float4', values: { w: [0] } });
      link(at, [s, 'x']);
      for (const k of ['x', 'y', 'z']) link([s, k], [m, k]);
      at = [m, 'v'];
    }
    link(at, [OUT, color]);
  }
  if (normalOut && normal) {
    const h = add(left + 220, 190, { kind: 'half' });
    link([add(left, 190, { kind: 'varying', name: normal.name }), 'v'], [h, 'x']);
    link([h, 'v'], [OUT, normalOut]);
  }
  if (mask) {
    const s = add(left + 220, 290, { kind: 'split' });
    link([add(left, 290, { kind: 'var', name: 'gLightMask' }), 'rgba'], [s, 'x']);
    link([s, 'x'], [OUT, mask]);
  }
  return g;
}
