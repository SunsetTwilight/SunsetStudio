// ============================================================
//  ノードエディターのメッシュのテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { newObject } from '../state/scene';
import { buildMeshes, connectMesh, disconnectMeshes, meshPositions } from './meshes';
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
