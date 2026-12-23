// ============================================================
//  ノードエディターのメッシュのテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { newObject } from '../state/scene';
import { buildMeshes, bundleMeshes, connectMesh, connectMeshes, disconnectMeshes, meshPositions, meshSource } from './meshes';
import { buildModel } from './model';

const pass = (name: string, layer: string, enabled = true): JsonObject => ({ name, type: 'Raster', enabled, content: { drawList: { layer } } });
const nodes = buildModel({ version: 1, passes: [pass('Shadow', 'Shadow'), pass('GBuffer', 'Opaque'), pass('Draw', 'Draw'), pass('Off', 'Off', false), pass('Grid', 'Grid')] }).nodes;
const o = (id: string, extra: Partial<SceneObjectJson> = {}): SceneObjectJson => ({ ...newObject({ version: 1, objects: [] }), id, name: id, ...extra });
const slotsOf = (x: SceneObjectJson) => (x.id === 'hero' ? ['Body', 'Hair'] : ['Default']);
const scene: SceneJson = {
  version: 1,
  objects: [o('a'), o('hero', { slotLayers: { Hair: ['Draw'] } }), o('off', { layers: ['Off'], castShadow: false }), o('sun', { light: { type: 'directional', params: {} } })],
};
const lines = (s: SceneJson) => buildMeshes(s, nodes, slotsOf).edges.map((e) => `${e.source}/${e.sourceHandle}>${e.target}${e.idle ? ' idle' : ''}`);
const ok = (r: ReturnType<typeof connectMesh>) => {
  if ('error' in r) throw new Error(r.error);
  return r.scene;
};

describe('メッシュのノード', () => {
  it('物体ごとにノード、描画レイヤーごとに線を作る (ライトは出さない)', () => {
    const m = buildMeshes(scene, nodes, slotsOf);
    expect(m.nodes.map((n) => n.id)).toEqual(['mesh:a', 'mesh:hero', 'mesh:off']);
    expect(lines(scene)).toEqual(['mesh:a/out>pass:GBuffer', 'mesh:hero/out>pass:GBuffer', 'mesh:hero/slot:Hair>pass:Draw', 'mesh:off/out>pass:Off idle']);
    expect(m.counts).toEqual({ Shadow: 2, GBuffer: 2, Draw: 1, Off: 1, Grid: 0 });
    expect(m.nodes.map((n) => n.data.undrawn)).toEqual([false, false, true]);
  });

  it('つなぐと元の線は外れる。足した線を消すと、その描画レイヤーを外す', () => {
    expect(lines(ok(connectMesh(scene, 'a', 'out', 'Draw', ['Default'])))[0]).toBe('mesh:a/out>pass:Draw');
    const added = ok(connectMesh(scene, 'a', 'out', 'Draw', ['Default'], true));
    expect('layers' in ok(connectMesh(added, 'a', 'out', 'Opaque', ['Default'])).objects[0]).toBe(false); // 2 本から 1 本に絞る
    expect(added.objects[0].layers).toEqual(['Opaque', 'Draw']);
    const m = buildMeshes(added, nodes, slotsOf);
    const back = disconnectMeshes(added, m.edges.filter((e) => e.objectId === 'a' && e.layer === 'Draw'), slotsOf);
    expect('layers' in back.objects[0]).toBe(false); // 既定だけなら書かない
    const none = disconnectMeshes(scene, buildMeshes(scene, nodes, slotsOf).edges.filter((e) => e.objectId === 'a'), slotsOf);
    expect(none.objects[0].layers).toEqual([]);
    expect(buildMeshes(none, nodes, slotsOf).nodes[0].data.undrawn).toBe(true);
  });

  it('スロットの〇はそのスロットだけを変える。二重と Shadow は断る', () => {
    const s = ok(connectMesh(scene, 'hero', 'slot:Body', 'Draw', ['Body', 'Hair']));
    expect(s.objects[1].slotLayers).toEqual({ Hair: ['Draw'], Body: ['Draw'] });
    expect(lines(s)).toContain('mesh:hero/out>pass:GBuffer idle'); // すべてのスロットが別の指定
    expect(connectMesh(scene, 'a', 'out', 'Opaque', ['Default'])).toHaveProperty('error');
    expect(connectMesh(scene, 'a', 'out', 'Shadow', ['Default'])).toHaveProperty('error');
  });

  it('スロットが 1 つだけなら、物体の〇がスロットの上書きを表す', () => {
    const s: SceneJson = { version: 1, objects: [o('a', { slotLayers: { Default: ['Draw'] } })] };
    expect(lines(s)).toEqual(['mesh:a/out>pass:Draw']);
    expect(ok(connectMesh(s, 'a', 'out', 'Opaque', ['Default'])).objects[0].slotLayers).toEqual({ Default: ['Opaque'] });
  });

  it('同じノードで描くメッシュが 6 個以上なら束ねる。束の線は中のメッシュの線をまとめたもの', () => {
    const many = (n: number, layers?: string[]) => Array.from({ length: n }, (_, i) => o(`${layers?.join('') ?? 'c'}${i}`, layers ? { layers } : {}));
    const view = (s: SceneJson) => bundleMeshes(buildMeshes(s, nodes, slotsOf));
    expect(view({ version: 1, objects: many(5) }).nodes.map((n) => n.id)).toHaveLength(5);
    const s: SceneJson = { version: 1, objects: [...many(8), ...many(6, []), ...many(2, ['Draw']), ...many(6, ['Opaque', 'Draw']), o('hero', { slotLayers: { Hair: ['Draw'] } })] };
    const v = view(s);
    const bundles = v.nodes.flatMap((n) => (n.data.kind === 'bundle' ? [[n.id, n.data.title, n.data.members.length, n.data.undrawn]] : []));
    expect(bundles).toEqual([
      ['bundle:Opaque', 'GBuffer', 8, false],
      ['bundle:', '未接続', 6, true],
      ['bundle:Draw+Opaque', 'GBuffer + Draw', 6, false],
    ]);
    expect(v.nodes.slice(3).map((n) => n.id)).toEqual(['mesh:Draw0', 'mesh:Draw1', 'mesh:hero']);
    const line = v.edges.find((e) => e.source === 'bundle:Opaque')!;
    expect([line.target, line.items.length]).toEqual(['pass:GBuffer', 8]);
    // 切ると、中のメッシュがすべて未接続の束へ移る
    const cut = view(disconnectMeshes(s, line.items, slotsOf));
    expect(cut.nodes.find((n) => n.id === 'bundle:')?.data).toMatchObject({ members: { length: 14 } });
  });

  it('束の〇は全部、一覧の行はその 1 つ (選んだ行なら選んだものすべて) をつなぐ', () => {
    const s: SceneJson = { version: 1, objects: Array.from({ length: 7 }, (_, i) => o(`c${i}`)) };
    const v = bundleMeshes(buildMeshes(s, nodes, slotsOf));
    const id = 'bundle:Opaque';
    expect(meshSource(v, id, 'out', new Set(['c1'])).ids).toHaveLength(7);
    expect(meshSource(v, id, 'obj:c2', new Set(['c1', 'c3'])).ids).toEqual(['c2']);
    expect(meshSource(v, id, 'obj:c3', new Set(['c1', 'c3'])).ids).toEqual(['c1', 'c3']);
    const r = ok(connectMeshes(s, ['c1', 'c3'], 'out', 'Draw', slotsOf));
    expect(r.objects.filter((x) => x.layers).map((x) => x.id)).toEqual(['c1', 'c3']);
    expect(connectMeshes(s, ['c1', 'c3'], 'out', 'Opaque', slotsOf)).toHaveProperty('error');
    expect(connectMeshes(s, ['c1', 'c3'], 'out', 'Shadow', slotsOf)).toMatchObject({ error: expect.stringMatching(/影/) });
  });

  it('位置: 保存したものは保ち、ないものはグラフの左に重ならないように並べる', () => {
    const m = buildMeshes({ version: 1, objects: Array.from({ length: 30 }, (_, i) => o(`c${i}`)) }, nodes, slotsOf);
    const p = meshPositions(m.nodes, {}, { 'pass:GBuffer': [100, 50] });
    expect(new Set(Object.values(p).map(String)).size).toBe(30);
    expect(Math.max(...Object.values(p).map((v) => v[0])) + 170).toBeLessThan(100);
    const q = meshPositions(m.nodes, { 'mesh:c0': [5, 6] }, {});
    expect(q['mesh:c0']).toEqual([5, 6]);
    expect(q['mesh:c1'][1]).toBeGreaterThan(6);
  });
});
