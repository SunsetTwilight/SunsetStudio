import { describe, expect, it } from 'vitest';
import type { JsonObject, PortTypes } from '../bridge/protocol';
import { blendValues } from '../state/blend';
import { buildModel, removeEdges, removeNodes, renamePass } from './model';
import { copyNodes, pasteNodes } from './copy';
import { groupNodes, groupView, readGroups } from './groups';
import { connectSource } from './sources';
import { addStateNode, blendNodeMode, initialState, linkedState, linkState, setState, stateRows } from './states';

const alpha = { target: 0, ...blendValues('alpha') };
const state = { depth: { depthEnable: true, depthFunc: 'LessEqual', depthWriteMask: 'Zero' }, blend: [alpha, { target: 1, blendEnable: false }] } as unknown as NonNullable<PortTypes['passes'][string]['state']>;
const graph: JsonObject = {
  resources: { a: { format: 'R8G8B8A8_Unorm' }, n: { format: 'R8G8B8A8_Unorm' }, d: { format: 'D32_Float' } },
  passes: [
    { name: 'Draw', type: 'Raster', pipeline: 'p.json', outputs: [{ name: 'albedo', res: 'a', as: 'RTV0' }, { name: 'normal', res: 'n', as: 'RTV1' }, { res: 'd', as: 'DSV' }], content: { drawList: { layer: 'Draw' } } },
    { name: 'Tone', type: 'Raster', pipeline: 't.json', outputs: [{ res: '$backbuffer', as: 'RTV0' }] },
    { name: 'Sim', type: 'Compute', pipeline: 'c.json' },
  ],
};
const passOf = (g: JsonObject, name: string) => (g.passes as JsonObject[]).find((p) => p.name === name)!;
const ports = (g: JsonObject, name = 'Draw') => stateRows(g, passOf(g, name), state).map((r) => [r.port, r.link, r.text]);
function linked() {
  const d = addStateNode(graph, 'depth', [0, 0]);
  const b = addStateNode(d.graph, 'blend', [0, 0], initialState('blend', state));
  return connectSource(connectSource(b.graph, 'depth:depth', 'pass:Draw', 'state:depth')!.graph, 'blend:blend', 'pass:Draw', 'state:blend')!.graph;
}

describe('深度の設定と重ね方のノード', () => {
  it('〇は使っているものだけ。つないでいなければ、パイプラインの今の設定を出す', () => {
    expect(ports(graph)).toEqual([['depth', '', 'LessEqual / 書かない'], ['blend', '', '出力ごと']]);
    expect(ports(graph, 'Tone').map((r) => r[0])).toEqual(['blend']);
    expect(ports(graph, 'Sim')).toEqual([]);
  });
  it('パスから作るノードは、パイプラインの今の設定にする', () => {
    expect(initialState('depth', state)).toEqual({ depthFunc: 'LessEqual', depthWriteMask: 'Zero' });
    expect(blendNodeMode(initialState('blend', state))).toBe('alpha');
    expect(blendNodeMode(initialState('blend1', state))).toBe('replace');
  });
  it('種類の合う〇にだけつながり、線になる', () => {
    const g = linked();
    expect(connectSource(g, 'depth:depth', 'pass:Draw', 'state:blend')).toBeNull();
    expect(connectSource(g, 'blend:blend', 'pass:Draw', 'state:depth')).toBeNull();
    expect(connectSource(g, 'depth:depth', 'pass:Draw', 'samp:s0')).toBeNull();
    expect(buildModel(g).edges.filter((e) => e.kind === 'state').map((e) => [e.id, e.source, e.targetHandle])).toEqual([
      ['d:Draw:depth', 'depth:depth', 'state:depth'],
      ['d:Draw:blend', 'blend:blend', 'state:blend'],
    ]);
  });
  it('1 つの出力だけの重ね方は、つないだときだけ〇が出る', () => {
    const b = addStateNode(linked(), 'blend', [0, 0]);
    const g = linkState(b.graph, 'Draw', 'blend1', b.name);
    expect(ports(g).map((r) => r.slice(0, 2))).toEqual([['depth', 'depth'], ['blend', 'blend'], ['blend1', 'blend2']]);
    expect(ports(removeEdges(g, ['d:Draw:blend1'])).map((r) => r[0])).toEqual(['depth', 'blend']);
  });
  it('線を切る、ノードを消す、パスを消す、名前を変える', () => {
    const g = linked();
    expect(linkedState(removeEdges(g, ['d:Draw:depth']), 'Draw', 'depth')).toBe('');
    expect(linkedState(removeEdges(g, ['d:Draw:depth']), 'Draw', 'blend')).toBe('blend');
    const r = removeNodes(g, ['blend:blend']);
    expect((r.editor as JsonObject).stateLinks).toEqual({ Draw: { depth: 'depth' } });
    expect((removeNodes(g, ['pass:Draw']).editor as JsonObject).stateLinks).toEqual({});
    expect(linkedState(renamePass(g, 'Draw', 'Hair') as JsonObject, 'Hair', 'blend')).toBe('blend');
  });
  it('コピー: 一緒にコピーしたノードはコピー先どうし、パスだけなら元のノードにつながる', () => {
    const g = linked();
    const only = pasteNodes(g, copyNodes(g, ['pass:Draw'], {})!, { offset: 40 }).graph;
    expect(linkedState(only, 'Draw2', 'blend')).toBe('blend');
    const both = pasteNodes(g, copyNodes(g, ['pass:Draw', 'blend:blend'], {})!, { offset: 40 }).graph;
    expect([linkedState(both, 'Draw2', 'blend'), linkedState(both, 'Draw2', 'depth'), linkedState(both, 'Draw', 'blend')]).toEqual(['blend2', 'depth', 'blend']);
  });
  it('グループ: 外のノードは入口の〇から、中に入れたノードは一緒に畳まれる', () => {
    const g = linked();
    const r = groupNodes(g, ['pass:Draw', 'pass:Tone', 'depth:depth']);
    if ('error' in r) throw new Error(r.error);
    const top = groupView(buildModel(r.graph), [], readGroups(r.graph), '');
    const box = top.nodes.find((n) => n.data.kind === 'group')!.data;
    expect(box.kind === 'group' && box.inputs.filter((p) => p.kind === 'state').map((p) => p.label)).toEqual(['Blend State']);
    expect(top.nodes.some((n) => n.id === 'depth:depth')).toBe(false);
    const inside = groupView(buildModel(r.graph), [], readGroups(r.graph), r.name);
    expect(inside.edges.filter((e) => e.kind === 'state')).toHaveLength(2);
  });
  it('カスタムは、よく使う形と同じ係数でもカスタムのまま', () => {
    const g = setState(linked(), 'blend', 'blend', { custom: true });
    expect(blendNodeMode(((g.editor as JsonObject).blends as JsonObject).blend as JsonObject)).toBe('custom');
  });
});
