// ============================================================
//  流れの先頭の View のテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { asObject } from '../state/graph';
import { connectFlow, connectHead, cutFlow, deriveFlow, type FlowResult } from './flow';
import { groupView } from './groups';
import { buildModel, removeNodes, renameResource, savedPositions, withPositions } from './model';
import { addViews, bareHeads, keepViews, moveViews, pinFreeViews, removeViews, cuttable, joinViews, orderViews, readViewSets, splitViews, viewPositions, withViews } from './views';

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
  it('最初に書くパスの前にだけ、テクスチャごとに出す', () => {
    const { m, list } = views(base);
    expect(list).toEqual([['view:albedo', 'A.albedo'], ['view:depth', 'A.depth'], ['view:$backbuffer', 'Out.c']]);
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
    expect(views(r.graph).list.slice(0, 2)).toEqual([['view:albedo', 'C.albedo'], ['view:depth', 'C.depth']]); // 深度の順も合わせる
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
      expect(views(r.graph).list).toEqual([...names, 'depth'].map((n) => [`view:${n}`, `${target}.${n}`]));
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

  it('まとめる、分ける、名前を変える', () => {
    const pick = (g: JsonObject, ...ids: string[]) => views(g).m.nodes.filter((n) => ids.includes(n.id));
    const j = joinViews(withPositions(base, { 'view:depth': [5, 6], 'pass:A': [0, 0] }), pick(base, 'view:albedo', 'view:depth'));
    expect(readViewSets(j)).toEqual([['albedo', 'depth']]);
    expect(views(j).list).toEqual([['view:albedo', 'A.albedo', 'A.depth'], ['view:$backbuffer', 'Out.c']]);
    expect(savedPositions(j)).toEqual({ 'view:albedo': [5, 6], 'pass:A': [0, 0] });
    expect(views(j).m.edges.filter((e) => e.source === 'view:albedo').map((e) => e.sourceHandle)).toEqual(['out:0', 'out:1']);
    const n = renameResource(j, 'albedo', 'color');
    if (typeof n === 'string') throw new Error(n);
    expect(views(n).list[0]).toEqual(['view:color', 'A.albedo', 'A.depth']);
    expect(savedPositions(n)['view:color']).toEqual([5, 6]);
    const all = joinViews(j, pick(j, 'view:albedo', 'view:$backbuffer'));
    expect(views(all).list).toEqual([['view:albedo', 'A.albedo', 'A.depth', 'Out.c']]);
    const s = splitViews(j, pick(j, 'view:albedo'));
    expect(asObject(s.editor).views).toBeUndefined();
    expect(views(s).list.length).toBe(3);
    expect(savedPositions(s)).toEqual({ 'view:albedo': [5, 6], 'view:depth': [169, 6], 'pass:A': [0, 0] });
  });

  it('先頭のパスが変わっても、まとめたまま', () => {
    const j = joinViews(base, views(base).m.nodes.filter((n) => ['view:albedo', 'view:depth'].includes(n.id)));
    const r = connectHead(j, 'A', 0, 'C', 'thru:0');
    if ('error' in r) throw new Error(r.error);
    expect(views(r.graph).list[0]).toEqual(['view:albedo', 'C.albedo', 'C.depth']);
  });

  it('位置を決めていなければ、つながる先の上に置く', () => {
    const nodes = [{ id: 'view:a', width: 260, height: 80 }, { id: 'pass:A', width: 300, height: 100 }, { id: 'pass:Z', width: 300, height: 100 }];
    const edges = [{ source: 'view:a', target: 'pass:A' }];
    expect(viewPositions(nodes, edges, {}, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [20, -160] });
    expect(viewPositions(nodes, edges, {}, { 'pass:A': [0, 0], 'pass:Z': [0, -200] })).toEqual({ 'view:a': [20, -320] });
    const two = [{ id: 'view:a', width: 150, height: 60 }, { id: 'view:b', width: 150, height: 60 }, { id: 'pass:A', width: 300, height: 100 }];
    const lines = [...edges, { source: 'view:b', target: 'pass:A' }];
    expect(viewPositions(two, lines, {}, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [-7, -140], 'view:b': [157, -140] });
    expect(viewPositions(two, lines, { 'view:a': [900, 0] }, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [900, 0], 'view:b': [157, -140] });
    expect(viewPositions(nodes, edges, { 'view:a': [5, 6] }, { 'pass:A': [0, 0] })).toEqual({ 'view:a': [5, 6] });
  });

  it('自動配置では、上から〇の順に並べる', () => {
    const nodes = ['view:a', 'view:b', 'pass:A'].map((id) => ({ id, height: 60 }));
    const edges = [{ source: 'view:a', target: 'pass:A' }, { source: 'view:b', target: 'pass:A' }];
    expect(orderViews(nodes, edges, { 'view:a': [0, 100], 'view:b': [0, 10], 'pass:A': [300, 50] })).toEqual({ 'view:a': [0, 10], 'view:b': [0, 100], 'pass:A': [300, 50] });
  });
});

describe('View は勝手に動かない', () => {
  const ok = (r: FlowResult) => {
    if ('error' in r) throw new Error(r.error);
    return r.graph;
  };
  const list = (g: JsonObject) => withViews(buildModel(g), g).nodes.flatMap((n) => (n.data.kind === 'view' ? n.data.rows.map((r) => `${r.res}:${r.free ? '-' : r.pass}`) : []));
  const lineIds = (g: JsonObject) => withViews(buildModel(g), g).edges.filter((e) => e.id.startsWith('v:')).map((e) => e.id);
  const fresh: JsonObject = { name: 'N', type: 'Raster', content: { drawList: { layer: 'N' } }, outputs: [{ name: 'albedo', as: 'RTV0', load: 'auto' }] };

  it('線を切って先頭になったノードには付かず、元のノードに残る', () => {
    const g = keepViews(base, cutFlow(base, ['t:B:0', 't:B:1']));
    expect(list(g)).toEqual(['albedo:A', 'depth:A', '$backbuffer:Out']);
    expect(bareHeads(g, 'B').map((b) => b.name)).toEqual(['albedo', 'depth']);
    // 続きの結果が、これまでどおり画面まで届く
    expect(deriveFlow(g).links.get('in:0:Out')).toBe('out:0:C');
    // つなぎ直すと元どおり
    const back = keepViews(g, ok(connectFlow(keepViews(g, ok(connectFlow(g, 'A', 'out:0', 'B', 'thru:0'))), 'A', 'out:1', 'B', 'thru:1')));
    expect(list(back)).toEqual(['albedo:A', 'depth:A', '$backbuffer:Out']);
    expect(Object.keys(back.resources as JsonObject)).toEqual(['albedo', 'depth']);
  });

  it('画面に直接描く流れを切っても、View は手前のノードに残る', () => {
    const s: JsonObject = { resources: {}, passes: ['A', 'B'].map((name) => ({ name, type: 'Raster', outputs: [out('$backbuffer', 'RTV0', 'color')] })) };
    const g = keepViews(s, cutFlow(s, ['t:B:0']));
    expect(list(g)).toEqual(['color:A']);
    expect(asObject((g.passes as JsonObject[])[1].outputs as never)).toEqual({});
    expect(bareHeads(g, 'B')).toEqual([{ index: 0, name: 'color' }]);
    expect(list(keepViews(g, ok(connectFlow(g, 'A', 'out:0', 'B', 'thru:0'))))).toEqual(['$backbuffer:A']);
  });

  it('前にノードをつないでも移らず、未接続で残る。つなげば付く', () => {
    const g0 = keepViews(base, { ...base, passes: [fresh, ...(base.passes as JsonObject[])] });
    const g = keepViews(g0, ok(connectFlow(g0, 'N', 'out:0', 'A', 'thru:0')));
    expect(list(g)).toEqual(['albedo:-', 'depth:A', '$backbuffer:Out']);
    expect(lineIds(g)).toEqual(['v:A:1', 'v:Out:0']);
    expect(savedPositions(pinFreeViews(g, { 'view:albedo': [7, 8], 'view:depth': [1, 2] }))).toEqual({ 'view:albedo': [7, 8] });
    expect(list(keepViews(g, addViews(g, 'N', [0])))).toEqual(['albedo:N', 'depth:A', '$backbuffer:Out']);
    // 線を切ると、元のノードに戻る
    expect(list(keepViews(g, { ...g, passes: (g.passes as JsonObject[]).filter((p) => p.name !== 'N') }))[0]).toBe('albedo:A');
  });

  it('先頭のノードを消しても、次のノードには移らない', () => {
    expect(list(keepViews(base, removeNodes(base, ['pass:A'])))).toEqual(['albedo:-', 'depth:-', '$backbuffer:Out']);
  });

  it('自分で View の線を引いたときは移る', () => {
    const r = moveViews(base, ok(connectHead(base, 'A', 0, 'C', 'thru:0')), 'C');
    expect(list(keepViews(base, r))).toEqual(['albedo:C', 'depth:C', '$backbuffer:Out']);
  });

  it('新しいノードと新しい〇には付く。つないだだけの〇には付かない', () => {
    const made = keepViews(base, { ...base, resources: { ...(base.resources as JsonObject), x: tex('R8_Unorm') }, passes: [...(base.passes as JsonObject[]), { ...fresh, outputs: [out('x', 'RTV0', 'x')] }] });
    expect(list(made)).toContain('x:N');
    const passes = (base.passes as JsonObject[]).map((p) => (p.name === 'C' ? { ...p, outputs: [...(p.outputs as JsonObject[]), out('x', 'RTV1', 'x')] } : p));
    expect(list(keepViews(base, { ...base, resources: { ...(base.resources as JsonObject), x: tex('R8_Unorm') }, passes }))).toContain('x:C');
    const g0 = keepViews(base, { ...base, passes: [...(base.passes as JsonObject[]), fresh] });
    const g = keepViews(g0, { ...g0, resources: { ...(base.resources as JsonObject), x: tex('R8_Unorm') }, passes: (g0.passes as JsonObject[]).map((p) => (p.name === 'N' ? { ...p, outputs: [out('x', 'RTV0', 'albedo')] } : p)) });
    expect(list(g)).not.toContain('x:N');
  });

  it('名前を変えても付いたまま。外す、付ける', () => {
    const g = keepViews(base, base);
    const renamed = keepViews(g, { ...g, passes: (g.passes as JsonObject[]).map((p) => (p.name === 'A' ? { ...p, name: 'Z' } : p)) });
    expect(list(renamed)).toEqual(['albedo:Z', 'depth:Z', '$backbuffer:Out']);
    const res = renameResource(g, 'albedo', 'color');
    if (typeof res === 'string') throw new Error(res);
    expect(list(keepViews(g, res))).toEqual(['color:A', 'depth:A', '$backbuffer:Out']);
    const off = keepViews(g, removeViews(g, withViews(buildModel(g), g).nodes.filter((n) => n.id === 'view:depth')));
    expect(list(off)).toEqual(['albedo:A', '$backbuffer:Out']);
    expect(list(keepViews(off, { ...off, note: 1 }))).toEqual(['albedo:A', '$backbuffer:Out']);
    expect(list(addViews(off, 'A', [1], undefined, [3, 4]))).toEqual(['albedo:A', 'depth:A', '$backbuffer:Out']);
    // まだ何にもつながっていない〇には、テクスチャを作って付ける
    const n = keepViews(g, { ...g, passes: [...(g.passes as JsonObject[]), fresh] });
    expect(list(addViews(n, 'N', [0]))).toContain('albedo2:N');
  });
});
