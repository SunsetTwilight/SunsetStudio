// ============================================================
//  ノードのグループのテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { copyNodes, pasteNodes } from './copy';
import { addToGroup, deletable, gateId, groupId, groupNodes, groupPositions, groupView, parseGroupId, readGroups, realEnd, renameGroup, takeOut, ungroup } from './groups';
import { buildModel, connect, removeNodes, renamePass, savedPositions, withPositions } from './model';

const draw = (name: string): JsonObject => ({
  name,
  type: 'Raster',
  content: { drawList: { layer: name } },
  outputs: [{ name: 'color', res: 'scene', as: 'RTV0', load: 'auto' }, { name: 'depth', res: 'depth', as: 'DSV', load: 'auto' }],
});
const base: JsonObject = {
  version: 1,
  resources: { scene: { format: 'R16G16B16A16_Float' }, depth: { format: 'D32_Float' } },
  passes: [
    draw('Back'),
    draw('Skin'),
    draw('Hair'),
    draw('Eye'),
    { name: 'Composite', type: 'Raster', inputs: [{ name: 'gScene', res: 'scene', as: 'SRV' }], outputs: [{ name: 'color', res: '$backbuffer', as: 'RTV0', load: 'auto' }] },
  ],
};
const placed = withPositions(base, { 'pass:Skin': [300, 40], 'pass:Hair': [700, 10], 'pass:Eye': [1100, 90] });
const make = (g = placed, ids = ['pass:Skin', 'pass:Hair', 'pass:Eye']) => {
  const r = groupNodes(g, ids);
  if ('error' in r) throw new Error(r.error);
  return r;
};
const mesh = [{ id: 'm1', source: 'mesh:a', sourceHandle: 'out', target: 'pass:Skin' }, { id: 'm2', source: 'mesh:b', sourceHandle: 'out', target: 'pass:Back' }];

describe('ノードのグループ', () => {
  it('外から見ると、中でつながっていない〇だけが出る。線の id は変わらない', () => {
    const { graph, name } = make();
    const m = buildModel(graph);
    const v = groupView(m, mesh, readGroups(graph), '');
    const id = groupId(name);
    expect(v.nodes.map((n) => n.id).sort()).toEqual(['pass:Back', 'pass:Composite', 'res:$backbuffer', id].sort());
    const d = v.nodes.find((n) => n.id === id)!.data;
    if (d.kind !== 'group') throw new Error();
    expect(d.inputs.map((p) => p.handle)).toEqual(['pass:Skin|mesh', 'pass:Hair|mesh', 'pass:Eye|mesh', 'pass:Skin|thru:0', 'pass:Skin|thru:1']);
    expect(d.outputs.map((p) => p.handle)).toEqual(['pass:Eye|out:0', 'pass:Eye|out:1']);
    const ends = v.edges.map((e) => `${e.id} ${e.source === id ? 'G' : e.source} ${e.target === id ? 'G' : e.target}`);
    expect(ends).toEqual(['t:Skin:0 pass:Back G', 't:Skin:1 pass:Back G', 'r:Composite:0 G pass:Composite', 'w:Composite:0 pass:Composite res:$backbuffer']);
    expect(v.meshEdges.map((e) => [e.target === id, v.meshHandle(e)])).toEqual([[true, 'pass:Skin|mesh'], [false, 'mesh']]);
  });

  it('中に入ると、中のノードと、外とつながる出入り口だけが出る', () => {
    const { graph, name } = make();
    const v = groupView(buildModel(graph), mesh, readGroups(graph), name);
    expect(v.nodes.map((n) => n.id)).toEqual([gateId('in', name), 'pass:Skin', 'pass:Hair', 'pass:Eye', gateId('out', name)]);
    expect(v.edges.filter((e) => e.kind !== 'open')).toHaveLength(8); // 流れの 7 本と、入口からのメッシュ 1 本
    expect([v.showMesh('mesh:a'), v.showMesh('mesh:unlinked')]).toEqual([false, false]); // メッシュは入口の〇で表す
    const p = groupPositions(v.nodes, savedPositions(graph), savedPositions(graph), new Map([['pass:Eye', { width: 300, height: 0 }]]));
    expect([p[gateId('in', name)][0] < 300, p[gateId('out', name)][0] > 1400]).toEqual([true, true]);
  });

  it('入口と出口はいつも両方出て、つながっていない〇も並ぶ', () => {
    const rows = (g: JsonObject, ids: string[], side: number, lines = mesh) => {
      const { graph, name } = make(g, ids);
      const v = groupView(buildModel(graph), lines, readGroups(graph), name);
      const d = v.nodes[side < 0 ? v.nodes.length - 1 : 0].data;
      if (d.kind !== 'gate') throw new Error();
      return d.ports.map((p) => `${p.open ? '-' : '+'}${p.handle}`);
    };
    const solo: JsonObject = { ...base, passes: [draw('Skin'), draw('Hair')] }; // 外とのつながりがない
    expect(rows(solo, ['pass:Skin', 'pass:Hair'], 0, [])).toEqual(['-pass:Skin|mesh', '-pass:Hair|mesh', '+port:new|mesh', '-pass:Skin|thru:0', '-pass:Skin|thru:1']);
    expect(rows(solo, ['pass:Skin', 'pass:Hair'], -1, [])).toEqual(['-pass:Hair|out:0', '-pass:Hair|out:1']);
    expect(rows(placed, ['pass:Skin', 'pass:Hair', 'pass:Eye'], 0)).toEqual(['+pass:Skin|mesh', '-pass:Hair|mesh', '-pass:Eye|mesh', '+port:new|mesh', '+pass:Back|out:0', '+pass:Back|out:1']);
    const images: JsonObject = { ...base, resources: { a: {}, b: {} }, passes: [] };
    expect([rows(images, ['res:a', 'res:b'], 0), rows(images, ['res:a', 'res:b'], -1)]).toEqual([[], []]);
  });

  it('グループの〇からのつなぎ方は、本当の〇に戻る', () => {
    expect(realEnd(groupId('x'), 'pass:Eye|out:0')).toEqual({ node: 'pass:Eye', handle: 'out:0' });
    expect(realEnd('pass:Eye', 'out:0')).toEqual({ node: 'pass:Eye', handle: 'out:0' });
    const r = realEnd(groupId('x'), 'pass:Eye|out:0');
    const c = connect(make().graph, r.node, r.handle, 'res:$backbuffer', 'in');
    if ('error' in c) throw new Error(c.error);
    expect(Object.values(readGroups(c.graph))).toEqual([['pass:Skin', 'pass:Hair', 'pass:Eye']]); // つないでもグループは残る
  });

  it('まとめる、加える、出す、名前、解く', () => {
    expect(groupNodes(placed, ['pass:Skin'])).toHaveProperty('error');
    expect(groupNodes(placed, ['mesh:a', 'res:$backbuffer'])).toHaveProperty('error');
    const g = make(placed, ['pass:Skin', 'pass:Hair']);
    expect(savedPositions(g.graph)[groupId(g.name)]).toEqual([300, 10]);
    const more = make(g.graph, [groupId(g.name), 'pass:Eye']);
    expect([more.name, readGroups(more.graph)[g.name].length]).toEqual([g.name, 3]);
    const named = renameGroup(more.graph, g.name, 'キャラ "A"') as JsonObject;
    expect(Object.keys(readGroups(named))).toEqual(['キャラ "A"']);
    expect(groupId('キャラ "A"')).not.toMatch(/"/);
    expect(parseGroupId(groupId('キャラ "A"'))).toBe('キャラ "A"');
    expect(savedPositions(named)[groupId('キャラ "A"')]).toEqual([300, 10]);
    expect(readGroups(takeOut(named, ['pass:Eye']))['キャラ "A"']).toEqual(['pass:Skin', 'pass:Hair']);
    expect(readGroups(addToGroup(named, 'キャラ "A"', ['pass:Back', 'pass:Eye']))['キャラ "A"']).toHaveLength(4);
    const flat = ungroup(named, 'キャラ "A"');
    expect(flat).toEqual(placed);
  });

  it('パスの名前を変えるとついていき、消したノードは外れる', () => {
    const { graph, name } = make();
    expect(readGroups(renamePass(graph, 'Hair', 'Hair2') as JsonObject)[name]).toEqual(['pass:Skin', 'pass:Hair2', 'pass:Eye']);
    expect(readGroups(removeNodes(graph, ['pass:Hair']))[name]).toEqual(['pass:Skin', 'pass:Eye']);
  });

  it('グループごとコピーすると、貼り付けた先もグループになる', () => {
    const { graph, name } = make();
    const clip = copyNodes(graph, [groupId(name)], { [groupId(name)]: [300, 10] })!;
    expect(clip.count).toBe(1);
    const r = pasteNodes(graph, clip, [1000, 500]);
    expect(r.ids).toEqual([groupId(`${name}2`)]);
    expect(readGroups(r.graph)[`${name}2`]).toEqual(['pass:Skin2', 'pass:Hair2', 'pass:Eye2']);
    expect(savedPositions(r.graph)[r.ids[0]]).toEqual([1000, 500]);
    // グループの中に貼り付けるときは、ばらして入れる
    const flat = pasteNodes(graph, clip, [0, 0], false);
    expect([Object.keys(readGroups(flat.graph)).length, flat.ids.length]).toEqual([1, 3]);
  });
});

describe('削除できるノード', () => {
  it('グループは中のノード。メッシュ、画面、エンジンの定数は消せない', () => {
    const g: JsonObject = { resources: { t: {} }, passes: [{ name: 'A' }, { name: 'B' }], editor: { groups: { G: ['pass:A', 'res:t'] } } };
    expect(deletable(g, [groupId('G'), 'pass:A', 'pass:B', 'mesh:x', 'bundle:Opaque', 'res:$backbuffer', 'src:builtin:frame', gateId('in', 'G'), 'view:t'])).toEqual(['pass:A', 'res:t', 'pass:B']);
  });
});
