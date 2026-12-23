import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { copyNodes, nextName, pasteNodes } from './copy';
import { savedPositions } from './model';

const graph: JsonObject = {
  resources: { a: { format: 'R8G8B8A8_Unorm' }, b: { format: 'R8G8B8A8_Unorm' }, pic: { kind: 'imported' }, depth: { format: 'D32_Float' } },
  passes: [
    { name: 'First', type: 'Raster', outputs: [{ res: 'a', as: 'RTV0', load: 'clear' }] },
    { name: 'Blur', type: 'Raster', after: ['First'], constants: [{ source: 'const:K@b2' }, { source: 'frame' }], inputs: [{ res: 'a', as: 'SRV' }, { res: 'pic', as: 'SRV' }], outputs: [{ name: 'o', res: 'b', as: 'RTV0', load: 'clear' }] },
    { name: 'Draw', type: 'Raster', inputs: [{ res: 'depth', as: 'DSVRead' }], outputs: [{ res: 'b', as: 'RTV0', load: 'load' }], content: { drawList: { layer: 'Draw' } } },
    { name: 'Shadow', type: 'Raster', outputs: [{ res: 'depth', as: 'DSV', load: 'clear' }], content: { drawList: { layer: 'Shadow' } } },
    { name: 'Last', type: 'Raster', inputs: [{ res: 'b', as: 'SRV' }], outputs: [{ res: '$backbuffer', as: 'RTV0' }] },
  ],
  editor: {
    nodes: { 'pass:Blur': [100, 50], 'res:b': [400, 60] },
    constants: { K: { values: { x: 3 } } },
    samplers: { s: { filter: 'MinMagMipPoint' } },
    samplerLinks: { Blur: { s0: 's' } },
    images: { pic: { asset: 'id', srgb: true } },
  },
};
const run = (ids: string[], at: [number, number] | { offset: number } = { offset: 40 }, into = graph) => pasteNodes(into, copyNodes(graph, ids, {})!, at);
const pass = (g: JsonObject, name: string) => (g.passes as JsonObject[]).find((p) => p.name === name)!;
const names = (g: JsonObject) => (g.passes as JsonObject[]).map((p) => p.name);

describe('ノードのコピーと貼り付け', () => {
  it('名前は番号を進める', () => {
    expect(nextName('Blur', new Set(['Blur']))).toBe('Blur2');
    expect(nextName('Blur2', new Set(['Blur', 'Blur2', 'Blur3']))).toBe('Blur4');
    expect(nextName('Blur', new Set())).toBe('Blur');
  });
  it('パスだけなら、入力は同じ相手、出力は未接続で、元のすぐ後ろに入る', () => {
    const r = run(['pass:Blur']);
    expect(names(r.graph)).toEqual(['First', 'Blur', 'Blur2', 'Draw', 'Shadow', 'Last']);
    const p = pass(r.graph, 'Blur2');
    expect(p.inputs).toEqual([{ res: 'a', as: 'SRV' }, { res: 'pic', as: 'SRV' }]);
    expect(p.outputs).toEqual([{ name: 'o', as: 'RTV0', load: 'clear' }]);
    expect(p.constants).toEqual([{ source: 'const:K@b2' }, { source: 'frame' }]);
    expect((r.graph.editor as JsonObject).samplerLinks).toEqual({ Blur: { s0: 's' }, Blur2: { s0: 's' } });
    expect(savedPositions(r.graph)['pass:Blur2']).toEqual([140, 90]);
    expect(pass(r.graph, 'Blur')).toEqual(pass(graph, 'Blur')); // 元は変わらない
  });
  it('一緒にコピーしたものどうしでつながり、指定した所に置く', () => {
    const r = run(['pass:Blur', 'res:b', 'const:K', 'samp:s'], [1000, 2000]);
    const p = pass(r.graph, 'Blur2');
    expect((p.outputs as JsonObject[])[0].res).toBe('b2');
    expect((p.constants as JsonObject[])[0].source).toBe('const:K2@b2');
    const e = r.graph.editor as JsonObject;
    expect((e.samplerLinks as JsonObject).Blur2).toEqual({ s0: 's2' });
    expect((e.constants as JsonObject).K2).toEqual({ values: { x: 3 } });
    expect(new Set(r.ids)).toEqual(new Set(['pass:Blur2', 'res:b2', 'const:K2', 'samp:s2']));
  });
  it('誰も書かないコピーは読まず、画像のコピーは読む', () => {
    const r = run(['pass:Blur', 'res:a', 'res:pic']);
    expect((pass(r.graph, 'Blur2').inputs as JsonObject[]).map((i) => i.res)).toEqual(['a', 'pic2']);
    expect(((r.graph.editor as JsonObject).images as JsonObject).pic2).toEqual({ asset: 'id', srgb: true });
  });
  it('auto の出力は、重ねる相手がいるときだけ同じ相手につながる', () => {
    const auto = { ...graph, passes: (graph.passes as JsonObject[]).map((x) => ({ ...x, outputs: ((x.outputs ?? []) as JsonObject[]).map((o) => ({ ...o, load: 'auto' })) })) };
    const paste = (n: string, to: string) => (pass(pasteNodes(auto, copyNodes(auto, [`pass:${n}`], {})!, { offset: 0 }).graph, to).outputs as JsonObject[])[0];
    expect(paste('Blur', 'Blur2').res).toBeUndefined(); // 最初に書くパス: 元の結果を隠さない
    expect(paste('Draw', 'Draw2')).toEqual({ res: 'b', as: 'RTV0', load: 'auto' });
  });
  it('描画ノードは同じ相手に重ねて描き、レイヤーは自分の名前になる', () => {
    const p = pass(run(['pass:Draw']).graph, 'Draw2');
    expect((p.outputs as JsonObject[])[0]).toEqual({ res: 'b', as: 'RTV0', load: 'load' });
    expect(p.content).toEqual({ drawList: { layer: 'Draw2' } });
    // load は既定値なので、グラフの JSON では省かれる
    const omitted = { ...graph, passes: (graph.passes as JsonObject[]).map((x) => (x.name === 'Draw' ? { ...x, outputs: [{ res: 'b', as: 'RTV0' }] } : x)) };
    expect((pass(pasteNodes(omitted, copyNodes(omitted, ['pass:Draw'], {})!, { offset: 0 }).graph, 'Draw2').outputs as JsonObject[])[0].res).toBe('b');
    expect(pass(run(['pass:Shadow']).graph, 'Shadow2').content).toEqual({ drawList: { layer: 'Shadow' } });
    // 描く相手も一緒なら、下地がないのでクリアから始める
    expect((pass(run(['pass:Draw', 'res:b']).graph, 'Draw2').outputs as JsonObject[])[0]).toEqual({ res: 'b2', as: 'RTV0', load: 'clear' });
  });
  it('元を消したあとでも、残っている相手にだけつなぐ', () => {
    const into: JsonObject = { resources: { b: {} }, passes: [{ name: 'Last', type: 'Raster' }], editor: {} };
    const p = pass(run(['pass:Blur'], { offset: 0 }, into).graph, 'Blur');
    expect(p.inputs).toEqual([{ as: 'SRV' }, { as: 'SRV' }]);
    expect(p.after).toEqual([]);
    expect((p.constants as JsonObject[])[0].source).toBe('zero');
  });
  it('メッシュと $ のリソースはコピーしない', () => expect(copyNodes(graph, ['mesh:x', 'res:$backbuffer', 'src:frame'], {})).toBeNull());
});
