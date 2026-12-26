// ============================================================
//  流れの先頭の View のテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { connectHead, deriveFlow } from './flow';
import { groupView } from './groups';
import { buildModel } from './model';
import { cuttable, viewPositions, withViews } from './views';

const out = (res: string, as: string, name: string) => ({ name, res, as, load: 'auto' });
const draw = (name: string) => ({ name, type: 'Raster', content: { drawList: { layer: name } }, outputs: [out('albedo', 'RTV0', 'albedo'), out('depth', 'DSV', 'depth')] });
const tex = (format: string) => ({ format, size: { relative: 1 } });
const base: JsonObject = {
  resources: { albedo: tex('R8G8B8A8_Unorm'), depth: tex('D32_Float') },
  passes: [draw('A'), draw('B'), draw('C'), { name: 'Out', type: 'Raster', inputs: [{ name: 'g', res: 'albedo', as: 'SRV' }], outputs: [{ name: 'c', res: '$backbuffer', as: 'RTV0', load: 'dontCare' }] }],
};
const views = (g: JsonObject) => {
  const m = withViews(buildModel(g), g);
  return { m, list: m.nodes.flatMap((n) => (n.data.kind === 'view' ? [[n.id, ...n.data.rows.map((r) => `${r.pass}.${r.name}`)]] : [])) };
};
const order = (g: JsonObject) => (g.passes as JsonObject[]).map((p) => p.name);

describe('流れの先頭の View', () => {
  it('最初に書くパスの前にだけ出し、書くテクスチャを並べる', () => {
    const { m, list } = views(base);
    expect(list).toEqual([['view:albedo', 'A.albedo', 'A.depth'], ['view:$backbuffer', 'Out.c']]);
    expect(m.edges.filter((e) => e.id.startsWith('v:')).map((e) => [e.id, e.target, e.targetHandle])).toEqual([['v:A:0', 'pass:A', 'thru:0'], ['v:A:1', 'pass:A', 'thru:1'], ['v:Out:0', 'pass:Out', 'thru:0']]);
    expect(cuttable(['v:A:0', 't:B:0'])).toEqual(['t:B:0']);
  });

  it('グループの外に出て、グループの〇へつながる', () => {
    const v = groupView(views(base).m, [], { G: ['pass:A', 'pass:B'] }, '');
    expect(v.edges.find((e) => e.id === 'v:A:0')).toMatchObject({ source: 'view:albedo', target: 'group:G', targetHandle: 'pass:A|thru:0' });
    const inner = groupView(views(base).m, [], { G: ['pass:A', 'pass:B'] }, 'G');
    const gate = inner.nodes[0].data;
    expect(gate.kind === 'gate' && gate.ports.filter((p) => p.owner === 'View').map((p) => p.label)).toEqual(['albedo', 'depth']);
  });

  it('別のパスへつなぐと、そのパスが先頭になる', () => {
    const r = connectHead(base, 'A', 0, 'C', 'thru:0');
    if ('error' in r) throw new Error(r.error);
    expect(order(r.graph)).toEqual(['C', 'A', 'B', 'Out']);
    expect(views(r.graph).list[0]).toEqual(['view:albedo', 'C.albedo', 'C.depth']); // 深度の順も合わせる
    expect(deriveFlow(r.graph).links.get('in:0:Out')).toBe('out:0:B');
    expect(connectHead(base, 'A', 0, 'A', 'thru:0')).toHaveProperty('error');
    expect(connectHead(base, 'A', 0, 'B', 'thru:1')).toHaveProperty('error');
  });

  it('何本も並んで通る流れは、そろえて移す', () => {
    const names = ['albedo', 'normal', 'mask'];
    const pass = (name: string) => ({ name, type: 'Raster', outputs: [...names.map((n, i) => out(n, `RTV${i}`, n)), out('depth', 'DSV', 'depth')] });
    const g: JsonObject = { resources: { ...Object.fromEntries(names.map((n) => [n, tex('R8G8B8A8_Unorm')])), depth: tex('D32_Float') }, passes: [pass('A'), pass('B'), pass('C')] };
    for (const [target, want] of [['C', ['C', 'A', 'B']], ['B', ['B', 'A', 'C']]] as const) {
      const r = connectHead(g, 'A', 1, target, 'thru:1');
      if ('error' in r) throw new Error(r.error);
      expect(order(r.graph)).toEqual(want);
      expect(views(r.graph).list[0]).toEqual(['view:albedo', ...[...names, 'depth'].map((n) => `${target}.${n}`)]);
      expect(r.graph.resources).toEqual(g.resources);
    }
  });

  it('別の流れのパスへつなぐと、そこから後ろを連れてくる', () => {
    const g: JsonObject = { ...base, resources: { ...(base.resources as JsonObject), other: tex('R8G8B8A8_Unorm') }, passes: [{ name: 'X', type: 'Raster', outputs: [out('other', 'RTV0', 'c')] }, ...(base.passes as JsonObject[])] };
    const r = connectHead(g, 'A', 0, 'X', 'thru:0');
    if ('error' in r) throw new Error(r.error);
    expect(deriveFlow(r.graph).links.get('out:0:A')).toBe('out:0:X');
    expect(Object.keys(r.graph.resources as JsonObject)).toEqual(['albedo', 'depth']);
  });

  it('位置を決めていなければ、つながる先の上に置く', () => {
    const nodes = [{ id: 'view:a', width: 260, height: 80 }, { id: 'pass:A', width: 300, height: 100 }, { id: 'pass:Z', width: 300, height: 100 }];
    const edges = [{ source: 'view:a', target: 'pass:A' }];
    expect(viewPositions(nodes, edges, {}, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [20, -160] });
    expect(viewPositions(nodes, edges, {}, { 'pass:A': [0, 0], 'pass:Z': [0, -200] })).toEqual({ 'view:a': [20, -320] });
    expect(viewPositions(nodes, edges, { 'view:a': [5, 6] }, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [5, 6] });
  });
});
