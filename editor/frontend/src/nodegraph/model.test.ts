// ============================================================
//  ノードエディターのモデルのテスト (Vitest。npm run test)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import {
  addDrawPass,
  addInput,
  addInputPort,
  addOutput,
  addOutputPort,
  addPass,
  addResource,
  autoLayout,
  buildModel,
  connect,
  placeNode,
  drawNodeNames,
  drawNodeTarget,
  previewTargets,
  removeEdges,
  removeNodes,
  renamePass,
  renamePort,
  renameResource,
  savedPositions,
  withPositions,
} from './model';

// テンプレート (editor/templates/deferred/graphs/viewport.json) と同じ形
const graph: JsonObject = {
  version: 1,
  resources: {
    gbAlbedo: { format: 'R8G8B8A8_Unorm', size: { relative: 1 } },
    gbNormal: { format: 'R16G16B16A16_Float', size: { relative: 1 } },
    depth: { format: 'D32_Float', size: { relative: 1 }, clear: { depth: 1 } },
    sceneColor: { format: 'R16G16B16A16_Float', size: { relative: 1 } },
  },
  passes: [
    {
      name: 'GBuffer', type: 'Raster', pipeline: 'pipelines/gbuffer.json',
      outputs: [{ res: 'gbAlbedo', as: 'RTV0', load: 'clear' }, { res: 'gbNormal', as: 'RTV1', load: 'clear' }, { res: 'depth', as: 'DSV', load: 'clear' }],
    },
    {
      name: 'Lighting', type: 'Raster', pipeline: 'pipelines/lighting.json',
      inputs: [{ res: 'gbAlbedo', as: 'SRV', bind: { param: 1 } }, { res: 'gbNormal', as: 'SRV', bind: { param: 1, offset: 1 } }, { res: 'depth', as: 'SRV', bind: { param: 1, offset: 2 } }],
      outputs: [{ res: 'sceneColor', as: 'RTV0', load: 'dontCare' }],
    },
    {
      name: 'Composite', type: 'Raster', pipeline: 'pipelines/composite.json', after: ['Lighting'],
      inputs: [{ res: 'sceneColor', as: 'SRV', bind: { param: 1 } }],
      outputs: [{ res: '$backbuffer', as: 'RTV0', load: 'dontCare' }],
    },
  ],
};

const pass = (g: JsonObject, name: string) => passesOf(g).find((p) => p.name === name)!;
const refs = (g: JsonObject, name: string, key: 'inputs' | 'outputs') => asArray(pass(g, name)[key]).map(asObject);

describe('buildModel', () => {
  it('パスとリソース (インポートを含む) をノードに、読み書きを線にする', () => {
    const m = buildModel(graph);
    const ids = m.nodes.map((n) => n.id).sort();
    expect(ids).toEqual(['pass:Composite', 'pass:GBuffer', 'pass:Lighting', 'res:$backbuffer', 'res:depth', 'res:gbAlbedo', 'res:gbNormal', 'res:sceneColor'].sort());
    expect(m.edges).toHaveLength(3 + 3 + 1 + 1 + 1);
    const w = m.edges.find((e) => e.id === 'w:GBuffer:2')!;
    expect(w).toMatchObject({ source: 'pass:GBuffer', sourceHandle: 'out:2', target: 'res:depth', targetHandle: 'in', label: 'DSV', write: true });
    const r = m.edges.find((e) => e.id === 'r:Lighting:1')!;
    expect(r).toMatchObject({ source: 'res:gbNormal', sourceHandle: 'out', target: 'pass:Lighting', targetHandle: 'in:1', label: 'SRV' });
    const lighting = m.nodes.find((n) => n.id === 'pass:Lighting')!.data;
    expect(lighting.kind === 'pass' && lighting.inputs[1].bind).toBe('p1:1');
  });

  it('自動配置は書く → 読むの順に左から右へ並べる', () => {
    const p = autoLayout(buildModel(graph));
    expect(p['pass:GBuffer'][0]).toBeLessThan(p['res:gbAlbedo'][0]);
    expect(p['res:gbAlbedo'][0]).toBeLessThan(p['pass:Lighting'][0]);
    expect(p['pass:Lighting'][0]).toBeLessThan(p['pass:Composite'][0]);
    // 位置のあるノードは保つ
    const kept = autoLayout(buildModel(graph), { 'pass:GBuffer': [999, 999] }, true);
    expect(kept['pass:GBuffer']).toEqual([999, 999]);
  });

  it('位置は editor.nodes に保存して読める', () => {
    const g = withPositions(graph, { 'pass:GBuffer': [10.4, 20.6] });
    expect(savedPositions(g)).toEqual({ 'pass:GBuffer': [10, 21] });
    expect(g.resources).toBe(graph.resources);   // 位置以外は変えない
  });
});

describe('connect', () => {
  it('リソース → パスで入力を加える (bind は一番多い param の次の offset)', () => {
    const r = connect(graph, 'res:sceneColor', 'out', 'pass:Lighting', 'in:new');
    if ('error' in r) throw new Error(r.error);
    const inputs = refs(r.graph, 'Lighting', 'inputs');
    expect(inputs).toHaveLength(4);
    expect(inputs[3]).toEqual({ res: 'sceneColor', as: 'SRV', bind: { param: 1, offset: 3 } });
    expect(refs(graph, 'Lighting', 'inputs')).toHaveLength(3);   // 元は変えない
  });

  it('既存の入力のハンドルにつなぐとリソースを差し替える', () => {
    const r = connect(graph, 'res:sceneColor', 'out', 'pass:Lighting', 'in:0');
    if ('error' in r) throw new Error(r.error);
    expect(refs(r.graph, 'Lighting', 'inputs')[0]).toMatchObject({ res: 'sceneColor', as: 'SRV', bind: { param: 1 } });
  });

  it('パス → リソースで出力を加える (深度は DSV、色は空いている RTV)', () => {
    const added = addResource(graph, 'texture', [0, 0]);
    const r = connect(added.graph, 'pass:Lighting', 'out:new', `res:${added.name}`, 'in');
    if ('error' in r) throw new Error(r.error);
    expect(refs(r.graph, 'Lighting', 'outputs')[1]).toEqual({ res: added.name, as: 'RTV1', load: 'clear' });

    const noDepth = removeNodes(addResource(graph, 'texture', [0, 0]).graph, []);
    const gb = asObject(passesOf(noDepth).find((p) => p.name === 'GBuffer'));
    gb.outputs = asArray(gb.outputs).slice(0, 2);
    const d = connect(noDepth, 'pass:GBuffer', 'out:new', 'res:depth', 'in');
    if ('error' in d) throw new Error(d.error);
    expect(refs(d.graph, 'GBuffer', 'outputs')[2]).toEqual({ res: 'depth', as: 'DSV', load: 'clear' });
  });

  it('パスどうし、リソースどうしはつなげない', () => {
    expect('error' in connect(graph, 'pass:GBuffer', 'out:new', 'pass:Lighting', 'in:new')).toBe(true);
    expect('error' in connect(graph, 'res:depth', 'out', 'res:gbAlbedo', 'in')).toBe(true);
  });
});

describe('削除と追加', () => {
  it('線を消すと未接続にする (定義名と使い方、ノードの〇は残す)。Copy のコピー元 / 先も残す', () => {
    const g = removeEdges(graph, ['r:Lighting:1', 'w:GBuffer:0']);
    expect(refs(g, 'Lighting', 'inputs').map((r) => r.res ?? '')).toEqual(['gbAlbedo', '', 'depth']);
    expect(refs(g, 'Lighting', 'inputs')[1]).toMatchObject({ as: 'SRV', bind: { param: 1, offset: 1 } });
    expect(refs(g, 'GBuffer', 'outputs').map((r) => r.res ?? '')).toEqual(['', 'gbNormal', 'depth']);
    // 線がなくなる (未接続)
    expect(buildModel(g).edges.some((e) => e.id === 'r:Lighting:1' || e.id === 'w:GBuffer:0')).toBe(false);
    const copy: JsonObject = {
      ...graph,
      passes: [{ name: 'C', type: 'Copy', inputs: [{ res: 'gbAlbedo', as: 'CopySrc' }], outputs: [{ res: 'sceneColor', as: 'CopyDst' }] }],
    };
    const c = removeEdges(copy, ['r:C:0']);
    expect(refs(c, 'C', 'inputs')).toEqual([{ as: 'CopySrc' }]);
    // つなぎ直すと、未接続のときのフォーマットは外す
    const f = connect({ ...graph, passes: [{ name: 'P', type: 'Raster', outputs: [{ name: 'o', as: 'RTV0', format: 'R32_Uint' }] }] }, 'pass:P', 'out:0', 'res:gbAlbedo', 'in');
    if ('error' in f) throw new Error(f.error);
    expect(refs(f.graph, 'P', 'outputs')[0]).toEqual({ name: 'o', as: 'RTV0', res: 'gbAlbedo' });
  });

  it('未接続の入力 / 出力を加え、定義名を変える', () => {
    const i = addInputPort(graph, 'Lighting');
    if ('error' in i) throw new Error(i.error);
    expect(refs(i.graph, 'Lighting', 'inputs')[3]).toEqual({ as: 'SRV', bind: { param: 1, offset: 3 } });
    const o = addOutputPort(graph, 'GBuffer');
    if ('error' in o) throw new Error(o.error);
    expect(refs(o.graph, 'GBuffer', 'outputs')[3]).toEqual({ as: 'RTV2', load: 'clear' });
    expect('error' in addOutputPort({ ...graph, passes: [{ name: 'C', type: 'Copy' }] }, 'C')).toBe(true);

    const n = renamePort(o.graph, 'GBuffer', 'outputs', 3, 'mask');
    if (typeof n === 'string') throw new Error(n);
    expect(refs(n, 'GBuffer', 'outputs')[3].name).toBe('mask');
    expect(renamePort(n, 'GBuffer', 'outputs', 0, 'mask')).toMatch(/すでに/);
    expect(renamePort(n, 'GBuffer', 'outputs', 0, '1x')).toMatch(/英数字/);
    // 未接続の出力の結果は、パス専用のテクスチャで表示できる
    expect(previewTargets(n, 'pass:GBuffer')[0]).toEqual({ resource: 'GBuffer.mask', format: 'R16G16B16A16_Float', role: 'output' });
  });

  it('パスを消すと after と位置からも消す、リソースを消すと参照していた〇は未接続で残す', () => {
    const withPos = withPositions(graph, { 'pass:Lighting': [1, 2], 'res:depth': [3, 4] });
    const g = removeNodes(withPos, ['pass:Lighting', 'res:depth']);
    expect(passesOf(g).map((p) => p.name)).toEqual(['GBuffer', 'Composite']);
    expect(pass(g, 'Composite').after).toEqual([]);
    expect(asObject(g.resources).depth).toBeUndefined();
    expect(refs(g, 'GBuffer', 'outputs').map((r) => r.res)).toEqual(['gbAlbedo', 'gbNormal', undefined]);
    expect(refs(g, 'GBuffer', 'outputs')[2]).toMatchObject({ as: 'DSV' });
    expect(savedPositions(g)).toEqual({});
  });

  it('作り直しても、画面のノードの位置はグラフの位置が変わったときだけ動かす', () => {
    const shown = { position: { x: 50, y: 60 } };
    expect(placeNode(shown, [1, 2], [1, 2])).toEqual({ x: 50, y: 60 }); // GPU 時間の更新など
    expect(placeNode(shown, [1, 2], [3, 4])).toEqual({ x: 3, y: 4 }); // 元に戻す、自動配置、保存した位置
    expect(placeNode({ ...shown, dragging: true }, [1, 2], [3, 4])).toEqual({ x: 50, y: 60 });
    expect(placeNode(undefined, undefined, [3, 4])).toEqual({ x: 3, y: 4 });
  });

  it('パスとリソースを、重ならない名前で加える', () => {
    const a = addPass(graph, 'Raster', 'pipelines/composite.json', [5, 6]);
    const b = addPass(a.graph, 'Raster', 'pipelines/composite.json', [7, 8]);
    expect([a.name, b.name]).toEqual(['Pass', 'Pass2']);
    expect(pass(b.graph, 'Pass')).toMatchObject({ type: 'Raster', pipeline: 'pipelines/composite.json', content: { fullscreen: true } });
    expect(savedPositions(b.graph)['pass:Pass2']).toEqual([7, 8]);
    // Raster のパスは出力がないとコンパイルできないので、新しいテクスチャを RTV0 で書く
    expect(refs(b.graph, 'Pass2', 'outputs')).toEqual([{ res: 'Pass2Out', as: 'RTV0', load: 'clear' }]);
    expect(asObject(b.graph.resources).Pass2Out).toEqual({ format: 'R8G8B8A8_Unorm', size: { relative: 1 } });
    expect(savedPositions(b.graph)['res:Pass2Out'][1]).toBe(8);
    const c = addPass(graph, 'Copy', 'x', [0, 0]);
    expect(pass(c.graph, 'Copy').pipeline).toBeUndefined();
    const t = addResource(graph, 'buffer', [0, 0]);
    expect(asObject(t.graph.resources)[t.name]).toEqual({ kind: 'buffer', bytes: 256 });
  });
});

describe('描画ノード', () => {
  it('名前はパスとファイルに重ならないものを選ぶ', () => {
    expect(drawNodeNames(graph, [])).toEqual({ name: 'Draw', vs: 'shaders/draw.vs.hlsl', ps: 'shaders/draw.ps.hlsl', pipeline: 'pipelines/draw.json' });
    expect(drawNodeNames(graph, ['shaders/draw.ps.hlsl']).name).toBe('Draw2');
    const g = addDrawPass(graph, 'Draw', 'pipelines/draw.json', [0, 0]);
    expect(drawNodeNames(g, []).name).toBe('Draw2');
  });

  it('ディファード: sceneColor と depth に書き、Lighting のあと Composite の前に入る', () => {
    const g = addDrawPass(graph, 'Draw', 'pipelines/draw.json', [3, 4]);
    expect(passesOf(g).map((p) => p.name)).toEqual(['GBuffer', 'Lighting', 'Draw', 'Composite']);
    expect(pass(g, 'Draw')).toMatchObject({ type: 'Raster', pipeline: 'pipelines/draw.json', content: { drawList: { layer: 'Draw' } } });
    expect(refs(g, 'Draw', 'outputs')).toEqual([
      { res: 'sceneColor', as: 'RTV0', load: 'load' },
      { res: 'depth', as: 'DSV', load: 'load' },
    ]);
    expect(savedPositions(g)['pass:Draw']).toEqual([3, 4]);
  });

  it('sceneColor はあるが depth がなければ、depth を作ってクリアする', () => {
    const noDepth: JsonObject = { ...graph, resources: { sceneColor: { format: 'R16G16B16A16_Float', size: { relative: 1 } } } };
    const g = addDrawPass(noDepth, 'Draw', 'pipelines/draw.json', [0, 0]);
    expect(refs(g, 'Draw', 'outputs')[1]).toEqual({ res: 'depth', as: 'DSV', load: 'clear' });
    expect(asObject(g.resources).depth).toMatchObject({ format: 'D32_Float' });
  });

  it('空のグラフ: $backbuffer に深度なしで描く (アプリの出力とグラフの深度は混ぜられない)', () => {
    const empty: JsonObject = {
      version: 1,
      resources: {},
      passes: [{ name: 'Background', type: 'Raster', pipeline: 'pipelines/background.json', outputs: [{ res: '$backbuffer', as: 'RTV0', load: 'dontCare' }] }],
    };
    const g = addDrawPass(empty, 'Draw', 'pipelines/draw.json', [0, 0]);
    expect(passesOf(g).map((p) => p.name)).toEqual(['Background', 'Draw']);
    expect(drawNodeTarget(empty)).toEqual({ color: '$backbuffer', depth: false });
    expect(refs(g, 'Draw', 'outputs')).toEqual([{ res: '$backbuffer', as: 'RTV0', load: 'load' }]);
    expect(asObject(g.resources).depth).toBeUndefined();
  });
});

describe('名前の変更', () => {
  it('パスの名前を変えると after と位置も直す', () => {
    const g = renamePass(withPositions(graph, { 'pass:Lighting': [1, 2] }), 'Lighting', 'Shade');
    if (typeof g === 'string') throw new Error(g);
    expect(passesOf(g).map((p) => p.name)).toEqual(['GBuffer', 'Shade', 'Composite']);
    expect(pass(g, 'Composite').after).toEqual(['Shade']);
    expect(savedPositions(g)).toEqual({ 'pass:Shade': [1, 2] });
    expect(renamePass(graph, 'Lighting', 'GBuffer')).toMatch(/すでに/);
    expect(renamePass(graph, 'Lighting', 'a[0]')).toMatch(/\[/);
  });

  it('リソースの名前を変えると、宣言の順を保ち、入力と出力の参照も直す', () => {
    const g = renameResource(graph, 'gbNormal', 'normals');
    if (typeof g === 'string') throw new Error(g);
    expect(Object.keys(asObject(g.resources))).toEqual(['gbAlbedo', 'normals', 'depth', 'sceneColor']);
    expect(refs(g, 'GBuffer', 'outputs')[1].res).toBe('normals');
    expect(refs(g, 'Lighting', 'inputs')[1].res).toBe('normals');
    expect(renameResource(graph, 'gbNormal', 'depth')).toMatch(/すでに/);
    expect(renameResource(graph, 'gbNormal', '$x')).toMatch(/\$/);
  });
});

describe('ノードの結果の表示', () => {
  it('リソースはそれ自身、パスは出力 → 入力の順にテクスチャを返し、インポートとバッファは除く', () => {
    expect(previewTargets(graph, 'res:depth')).toEqual([{ resource: 'depth', format: 'D32_Float', role: 'resource' }]);
    expect(previewTargets(graph, 'res:$backbuffer')).toEqual([]);
    expect(previewTargets(graph, 'pass:Lighting').map((t) => `${t.role}:${t.resource}`)).toEqual([
      'output:sceneColor',
      'input:gbAlbedo',
      'input:gbNormal',
      'input:depth',
    ]);
    expect(previewTargets(graph, 'pass:Composite').map((t) => t.resource)).toEqual(['sceneColor']);
    const b = addResource(graph, 'buffer', [0, 0]);
    expect(previewTargets(b.graph, `res:${b.name}`)).toEqual([]);
    expect(previewTargets(graph, 'pass:None')).toEqual([]);
  });
});

describe('出力 / 入力の追加', () => {
  it('出力は新しいテクスチャを空いている RTV で書く (フォーマットは今の RTV に合わせる)', () => {
    const r = addOutput(graph, 'GBuffer', [10, 20]);
    if ('error' in r) throw new Error(r.error);
    expect(r.resource).toBe('GBufferOut');
    expect(asObject(r.graph.resources).GBufferOut).toEqual({ format: 'R8G8B8A8_Unorm', size: { relative: 1 } });
    expect(refs(r.graph, 'GBuffer', 'outputs')[3]).toEqual({ res: 'GBufferOut', as: 'RTV2', load: 'clear' });
    expect(savedPositions(r.graph)['res:GBufferOut']).toEqual([10, 20]);
    // Lighting は RTV0 に R16G16B16A16_Float を書いている
    const l = addOutput(graph, 'Lighting');
    if ('error' in l) throw new Error(l.error);
    expect(asObject(asObject(l.graph.resources).LightingOut).format).toBe('R16G16B16A16_Float');
    expect(refs(l.graph, 'Lighting', 'outputs')[1].as).toBe('RTV1');
    // 2 回目は名前と番号が重ならない
    const l2 = addOutput(l.graph, 'Lighting');
    if ('error' in l2) throw new Error(l2.error);
    expect(refs(l2.graph, 'Lighting', 'outputs')[2]).toMatchObject({ res: 'LightingOut2', as: 'RTV2' });
  });

  it('RTV が 8 つ埋まっていたらエラー、Compute は UAV と bind', () => {
    let g: JsonObject = graph;
    for (let i = 0; i < 7; ++i) {
      const r = addOutput(g, 'Lighting');
      if ('error' in r) throw new Error(r.error);
      g = r.graph;
    }
    expect(addOutput(g, 'Lighting')).toMatchObject({ error: expect.stringMatching(/8 つ/) });
    const c = addPass(graph, 'Compute', 'x', [0, 0]);
    const u = addOutput(c.graph, c.name);
    if ('error' in u) throw new Error(u.error);
    expect(refs(u.graph, c.name, 'outputs').at(-1)).toMatchObject({ as: 'UAV', bind: { param: 0, offset: 0 } });
  });

  it('入力は前のパスが書いたテクスチャを、まだ読んでいないものから選び、次の bind で読む', () => {
    const r = addInput(graph, 'Composite');
    if ('error' in r) throw new Error(r.error);
    expect(refs(r.graph, 'Composite', 'inputs')[1]).toEqual({ res: 'gbAlbedo', as: 'SRV', bind: { param: 1, offset: 1 } });
    // Lighting は gbAlbedo / gbNormal / depth をもう読んでいるので、読んでいないものがなければ最初のもの
    const l = addInput(graph, 'Lighting');
    if ('error' in l) throw new Error(l.error);
    expect(refs(l.graph, 'Lighting', 'inputs')[3].res).toBe('gbAlbedo');
    // GBuffer より前に書くパスはない (後の Lighting が書く sceneColor は選ばない)
    expect(addInput(graph, 'GBuffer')).toMatchObject({ error: expect.stringMatching(/前のパス/) });
  });
});
