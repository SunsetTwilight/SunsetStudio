import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { connectFlow, connectNewInput, connectToResource, cutFlow, deriveFlow, setDepthMode, type FlowResult } from './flow';
import { buildModel } from './model';

const tex = (format: string) => ({ format, size: { relative: 1 } });
const draw = (name: string, color: string | null, depth: string | null): JsonObject => ({
  name, type: 'Raster', content: { drawList: { layer: name } },
  outputs: [{ name: 'color', as: 'RTV0', load: 'auto', ...(color ? { res: color } : {}) }, { name: 'depth', as: 'DSV', load: 'auto', ...(depth ? { res: depth } : {}) }],
});
// 背景 → A → B → 画面
const screen: JsonObject = {
  resources: { depth: tex('D32_Float') },
  passes: [{ name: 'Bg', type: 'Raster', outputs: [{ name: 'o', res: '$backbuffer', as: 'RTV0', load: 'dontCare' }] }, draw('A', '$backbuffer', 'depth'), draw('B', '$backbuffer', 'depth')],
};
// GBuffer → Lighting → Grid (深度は比べるだけ) → Composite → 画面
const deferred: JsonObject = {
  resources: { albedo: tex('R8G8B8A8_Unorm'), depth: tex('D32_Float'), scene: tex('R16G16B16A16_Float') },
  passes: [
    { name: 'GBuffer', type: 'Raster', outputs: [{ res: 'albedo', as: 'RTV0', load: 'clear' }, { res: 'depth', as: 'DSV', load: 'clear' }] },
    { name: 'Lighting', type: 'Raster', inputs: [{ res: 'albedo', as: 'SRV' }, { res: 'depth', as: 'SRV' }], outputs: [{ res: 'scene', as: 'RTV0', load: 'dontCare' }] },
    { name: 'Grid', type: 'Raster', inputs: [{ res: 'depth', as: 'DSVRead' }], outputs: [{ res: 'scene', as: 'RTV0' }] },
    { name: 'Composite', type: 'Raster', inputs: [{ res: 'scene', as: 'SRV' }], outputs: [{ res: '$backbuffer', as: 'RTV0', load: 'dontCare' }] },
  ],
};
const ok = (r: FlowResult) => {
  if ('error' in r) throw new Error(r.error);
  return r.graph;
};
const names = (g: JsonObject) => passesOf(g).map((p) => p.name);
const res = (g: JsonObject, pass: string, key: 'inputs' | 'outputs') => asArray(passesOf(g).find((p) => p.name === pass)![key]).map((r) => asObject(r).res ?? '');
const lines = (g: JsonObject) => buildModel(g).edges.map((e) => `${e.source.replace(/^\w+:/, '')}.${e.sourceHandle}>${e.target.replace(/^\w+:/, '')}.${e.targetHandle}`).sort();

describe('流れを線にする', () => {
  it('同じ相手に書くパスは、ノードからノードへつながる', () => {
    expect(lines(screen)).toEqual(['A.out:0>B.thru:0', 'A.out:1>B.thru:1', 'B.out:0>$backbuffer.in', 'Bg.out:0>A.thru:0'].sort());
    expect(buildModel(screen).nodes.some((n) => n.id === 'res:depth')).toBe(false);
  });
  it('深度を比べるだけのノードも通り抜ける。読む線は最後に渡したノードから出る', () => {
    expect(lines(deferred)).toEqual(
      ['GBuffer.out:0>Lighting.in:0', 'GBuffer.out:1>Lighting.in:1', 'GBuffer.out:1>Grid.in:0', 'Lighting.out:0>Grid.thru:0', 'Grid.out:0>Composite.in:0', 'Composite.out:0>$backbuffer.in'].sort(),
    );
    const g = { ...deferred, passes: [...passesOf(deferred).slice(0, 3), draw('D', 'scene', 'depth'), passesOf(deferred)[3]] };
    expect(lines(g)).toContain('Grid.hold:0>D.thru:1');
  });
  it('clear で始まる出力は受け取らない。mip が違えばつながらない', () => {
    const g: JsonObject = { resources: { a: tex('x') }, passes: [{ name: 'P', outputs: [{ res: 'a', as: 'RTV0', mip: 0 }] }, { name: 'Q', outputs: [{ res: 'a', as: 'RTV0', mip: 1 }] }, { name: 'R', outputs: [{ res: 'a', as: 'RTV0', load: 'clear' }] }] };
    expect(deriveFlow(g).links.size).toBe(0);
  });
});

describe('つなぐ', () => {
  it('順番を入れ替えると、深度を通る順も合わせる', () => {
    const g = ok(connectFlow(screen, 'Bg', 'out:0', 'B', 'thru:0'));
    expect(names(g)).toEqual(['Bg', 'B', 'A']);
    expect(lines(g)).toEqual(['B.out:0>A.thru:0', 'B.out:1>A.thru:1', 'A.out:0>$backbuffer.in', 'Bg.out:0>B.thru:0'].sort());
  });
  it('重ねているノードがあれば、そのあいだに入る', () => {
    const g0: JsonObject = { ...screen, passes: [...passesOf(screen), draw('C', null, null)] };
    const g = ok(connectFlow(g0, 'A', 'out:0', 'C', 'thru:0'));
    expect(names(g)).toEqual(['Bg', 'A', 'C', 'B']);
    expect(res(g, 'C', 'outputs')).toEqual(['$backbuffer', '']);
    expect(lines(g)).toContain('A.out:0>C.thru:0');
    expect(lines(g)).toContain('C.out:0>B.thru:0');
  });
  it('未接続の出力を読むと、テクスチャを作る。フォーマットはシェーダーの型から', () => {
    const g0: JsonObject = { resources: {}, passes: [{ name: 'Q', inputs: [{ as: 'SRV' }] }, { name: 'P', outputs: [{ name: 'mask', as: 'RTV0', load: 'auto' }] }] };
    const g = ok(connectFlow(g0, 'P', 'out:0', 'Q', 'in:0', () => 'uint'));
    expect(names(g)).toEqual(['P', 'Q']); // 書くパスが先
    expect(g.resources).toEqual({ mask: { format: 'R32_Uint', size: { relative: 1 } } });
    expect(res(g, 'Q', 'inputs')).toEqual(['mask']);
  });
  it('続きのノードも、受け取った側のリソースに移る。使わなくなったリソースは消す', () => {
    const g0: JsonObject = { resources: { a: tex('x'), b: tex('x') }, passes: [draw('A', 'a', null), draw('B', 'b', null), { name: 'Read', inputs: [{ res: 'b', as: 'SRV' }], outputs: [{ res: '$backbuffer', as: 'RTV0' }] }] };
    const g = ok(connectFlow(g0, 'A', 'out:0', 'B', 'thru:0'));
    expect(res(g, 'B', 'outputs')[0]).toBe('a');
    expect(res(g, 'Read', 'inputs')).toEqual(['a']);
    expect(Object.keys(g.resources as JsonObject)).toEqual(['a']);
  });
  it('重ねる前の結果を読むパスは、次に書くパスより前に並ぶ', () => {
    const g = ok(connectFlow({ ...screen, resources: { ...(screen.resources as JsonObject) }, passes: [draw('A', 'c', 'depth'), draw('B', 'c', 'depth'), { name: 'Fog', inputs: [{ as: 'SRV' }], outputs: [{ as: 'RTV0' }] }] }, 'A', 'out:1', 'Fog', 'in:0'));
    expect(names(g)).toEqual(['A', 'Fog', 'B']);
    expect(lines(g)).toContain('A.out:1>Fog.in:0');
  });
  it('輪、色と深度、自分どうし、読みながら書くのは断る', () => {
    expect(connectFlow(deferred, 'Composite', 'out:0', 'GBuffer', 'thru:0')).toHaveProperty('error');
    expect(connectFlow(screen, 'A', 'out:0', 'B', 'thru:1')).toMatchObject({ error: expect.stringMatching(/色の〇と深度/) });
    expect(connectFlow(screen, 'A', 'out:0', 'A', 'thru:0')).toHaveProperty('error');
    const g: JsonObject = { ...deferred, passes: passesOf(deferred).filter((p) => p.name !== 'Grid').map((p) => (p.name === 'Lighting' ? { ...p, outputs: [...asArray(p.outputs), { as: 'DSV', load: 'auto' }] } : p)) };
    expect(connectFlow(g, 'GBuffer', 'out:1', 'Lighting', 'thru:1')).toMatchObject({ error: expect.stringMatching(/読みながら/) });
  });
  it('画面につなぐと、もう描いているノードに重ねる。つながりの途中にいれば抜ける', () => {
    const g0: JsonObject = { ...deferred, passes: [...passesOf(deferred).slice(0, 3), draw('D', 'scene', 'depth'), passesOf(deferred)[3]] };
    const g = ok(connectToResource(g0, 'D', 'out:0', '$backbuffer'));
    expect(names(g)).toEqual(['GBuffer', 'Lighting', 'Grid', 'Composite', 'D']);
    expect(lines(g)).toEqual(expect.arrayContaining(['Grid.out:0>Composite.in:0', 'Composite.out:0>D.thru:0', 'D.out:0>$backbuffer.in']));
    expect(connectToResource(g, 'D', 'out:0', '$backbuffer')).toHaveProperty('error');
  });
  it('もう書き足された途中の結果は読めない。つなぐ相手を知らせる', () => {
    const g: JsonObject = { ...deferred, passes: [...passesOf(deferred).slice(0, 3), draw('D', 'scene', 'depth'), passesOf(deferred)[3]] };
    expect(connectNewInput(g, 'GBuffer', 'out:1', 'Composite')).toMatchObject({ error: expect.stringMatching(/D の右の〇から/) });
    expect(connectNewInput(g, 'D', 'out:1', 'Composite')).toMatchObject({ res: 'depth' });
  });
  it('「＋ 入力」: リソースと並びだけを先に決める', () => {
    const r = connectNewInput(screen, 'A', 'out:1', 'Bg');
    expect(r).toHaveProperty('error'); // 背景は A より前
    const n = connectNewInput(deferred, 'GBuffer', 'out:1', 'Composite');
    if ('error' in n) throw new Error(n.error);
    expect(n.res).toBe('depth');
    expect(res(n.graph, 'Composite', 'inputs')).toEqual(['scene']);
  });
});

describe('切る', () => {
  it('受け取る線を切ると、手前はそのままで、続きの側が新しいテクスチャに描き始める (画面へは続きの側が出す)', () => {
    const g = cutFlow(screen, ['t:B:0']);
expect([res(g, 'Bg', 'outputs'), res(g, 'A', 'outputs'), res(g, 'B', 'outputs')]).toEqual([['o'], ['o', 'depth'], ['$backbuffer', 'depth']]);
    expect(lines(g)).toEqual(['A.out:1>B.thru:1', 'B.out:0>$backbuffer.in', 'Bg.out:0>A.thru:0'].sort());
    // 深度だけ: どちらも深度を持つ
    const d = cutFlow(screen, ['t:B:1']);
    expect([res(d, 'A', 'outputs'), res(d, 'B', 'outputs')]).toEqual([['$backbuffer', 'depth'], ['$backbuffer', 'depth2']]);
    // つなぎ直すと元の線に戻る
    expect(lines(ok(connectFlow(g, 'A', 'out:0', 'B', 'thru:0')))).toEqual(lines(screen));
    expect(lines(ok(connectFlow(d, 'A', 'out:1', 'B', 'thru:1')))).toEqual(lines(screen));
  });
  it('画面への線を切っても流れは残り、つなぎ直せる', () => {
    const g = cutFlow(screen, ['w:B:0']);
    expect(lines(g)).toEqual(['A.out:0>B.thru:0', 'A.out:1>B.thru:1', 'Bg.out:0>A.thru:0'].sort());
    expect(lines(ok(connectToResource(g, 'B', 'out:0', '$backbuffer')))).toEqual(lines(screen));
  });
  it('読む線は、その入力だけを外す', () => {
    const g = cutFlow(deferred, ['r:Lighting:1']);
    expect(res(g, 'Lighting', 'inputs')).toEqual(['albedo', '']);
    expect(lines(g)).toHaveLength(lines(deferred).length - 1);
    expect(names(g)).toEqual(names(deferred));
  });
});

describe('深度の使い方', () => {
  it('比べるだけにすると入力になり、戻せる。受け取っていなければ断る', () => {
    const r = ok(setDepthMode(screen, 'B', 'read'));
    expect(asArray(passesOf(r)[2].inputs)).toEqual([{ name: 'depth', res: 'depth', as: 'DSVRead' }]);
    expect(lines(r)).toContain('A.out:1>B.in:0');
    expect(lines(ok(setDepthMode(r, 'B', 'write')))).toEqual(lines(screen));
    expect(setDepthMode(screen, 'A', 'read')).toHaveProperty('error');
  });
});
