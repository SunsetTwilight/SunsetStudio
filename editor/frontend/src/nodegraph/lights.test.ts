import { describe, expect, it } from 'vitest';
import type { JsonObject, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { groupId, groupView, readGroups, gateId } from './groups';
import { addLight, adoptLightPasses, connectFirstLight, connectLight, disconnectLights, lightPositions, lightsOf, parseLightEdge, renameLightPass, withLights, type LightUse } from './lights';
import { buildModel } from './model';

const obj = (id: string, type?: string, more: Partial<SceneObjectJson> = {}): SceneObjectJson => ({
  id, name: id.toUpperCase(), model: '', parent: null, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true, color: [1, 1, 1, 1],
  ...(type ? { light: { type, params: {} } } : {}), ...more,
});
const scene: SceneJson = { version: 1, objects: [obj('cube'), obj('sun', 'directional'), obj('sun2', 'directional'), obj('rim', 'point')] };
const uses: Record<string, LightUse> = { Lighting: 'all', Draw: 'direction' };
const ids = (s: SceneJson, pass: string) => lightsOf(s, pass, uses[pass], []).map((o) => o.id);
const ok = (r: ReturnType<typeof connectLight>) => {
  if ('error' in r) throw new Error(r.error);
  return r.scene;
};
const graph: JsonObject = {
  resources: {},
  passes: [{ name: 'Lighting', type: 'Raster' }, { name: 'Draw', type: 'Raster' }, { name: 'Grid', type: 'Raster' }],
};

describe('ライトのノード', () => {
  it('既定ではすべてのパスを照らす。向きだけのパスは最初の平行光源だけ。ライトを使わないパスに〇は出さない', () => {
    expect(ids(scene, 'Lighting')).toEqual(['sun', 'sun2', 'rim']);
    expect(ids(scene, 'Draw')).toEqual(['sun']);
    const m = withLights(buildModel(graph), scene, uses, [], true);
    expect(m.nodes.filter((n) => n.data.kind === 'light').map((n) => n.id)).toEqual(['light:sun', 'light:sun2', 'light:rim']);
    expect(m.edges.map((e) => parseLightEdge(e.id))).toEqual([
      { light: 'sun', pass: 'Lighting' }, { light: 'sun2', pass: 'Lighting' }, { light: 'rim', pass: 'Lighting' }, { light: 'sun', pass: 'Draw' },
    ]);
    const light = (name: string) => m.nodes.map((n) => n.data).find((d) => d.kind === 'pass' && d.name === name)?.light;
    expect([light('Lighting'), light('Draw'), light('Grid')]).toEqual(['all', 'direction', undefined]);
    expect(withLights(buildModel(graph), scene, uses, [], false).edges).toHaveLength(0);
  });
  it('切るとそのパスだけ照らさない。つなぐと戻る', () => {
    const cut = disconnectLights(scene, [{ light: 'rim', pass: 'Lighting' }], uses, []);
    expect(cut.objects[3].light?.excludePasses).toEqual(['Lighting']);
    expect(ids(cut, 'Lighting')).toEqual(['sun', 'sun2']);
    expect(ok(connectLight(cut, { light: 'rim', pass: 'Lighting' }, 'all', []))).toEqual(scene);
  });
  it('向きだけのパスは、つなぐと付け替え、切ると光がなくなる', () => {
    const b = ok(connectLight(scene, { light: 'sun2', pass: 'Draw' }, 'direction', []));
    expect(ids(b, 'Draw')).toEqual(['sun2']);
    expect(ids(b, 'Lighting')).toEqual(['sun', 'sun2', 'rim']);
    expect(ids(disconnectLights(b, [{ light: 'sun2', pass: 'Draw' }], uses, []), 'Draw')).toEqual([]);
    expect(connectLight(scene, { light: 'rim', pass: 'Draw' }, 'direction', [])).toHaveProperty('error');
    expect(connectLight(scene, { light: 'rim', pass: 'Grid' }, undefined, [])).toHaveProperty('error');
  });
  it('非表示の平行光源は飛ばす', () => {
    const s = { ...scene, objects: scene.objects.map((o) => (o.id === 'sun' ? { ...o, visible: false } : o)) };
    expect(ids(s, 'Draw')).toEqual(['sun2']);
  });
  it('〇から足したライトは、そのパスだけを照らす', () => {
    const s = ok(addLight(scene, obj('key', 'directional'), 'Draw', uses, []));
    expect(ids(s, 'Draw')).toEqual(['key']);
    expect(ids(s, 'Lighting')).not.toContain('key');
    expect(ids(ok(addLight(scene, obj('p', 'point'), undefined, uses, [])), 'Lighting')).toContain('p');
    expect(addLight(scene, obj('p', 'point'), 'Draw', uses, [])).toHaveProperty('error');
  });
  it('パスの名前の変更と複製についていき、同じ名前の新しいパスには残さない', () => {
    const cut = disconnectLights(scene, [{ light: 'rim', pass: 'Lighting' }], uses, []);
    expect(renameLightPass(cut, 'Lighting', 'Shade').objects[3].light?.excludePasses).toEqual(['Shade']);
    expect(renameLightPass(cut, 'Other', 'X')).toBe(cut);
    expect(adoptLightPasses(cut, [{ from: 'Lighting', to: 'Lighting2' }]).objects[3].light?.excludePasses).toEqual(['Lighting', 'Lighting2']);
    expect(adoptLightPasses(cut, [{ to: 'Lighting' }])).toEqual(scene);
  });
  it('グループの中では入口から入り、畳むとグループの〇につながる', () => {
    const g = { ...graph, editor: { groups: { G: ['pass:Draw', 'pass:Grid'] } } } as JsonObject;
    const m = withLights(buildModel(g), scene, uses, [], true);
    const out = groupView(m, [], readGroups(g), '');
    expect(out.edges.find((e) => e.target === groupId('G'))?.targetHandle).toBe('pass:Draw|light');
    const group = out.nodes.map((n) => n.data).find((d) => d.kind === 'group');
    expect(group?.kind === 'group' && group.inputs.find((p) => p.kind === 'light')?.label).toBe('Light');
    const inner = groupView(m, [], readGroups(g), 'G');
    expect(inner.nodes.some((n) => n.data.kind === 'light')).toBe(false);
    const e = inner.edges.find((x) => x.target === 'pass:Draw' && x.targetHandle === 'light');
    expect([e?.source, e?.sourceHandle]).toEqual([gateId('in', 'G'), 'light:sun|out']);
    const gate = inner.nodes.map((n) => n.data).find((d) => d.kind === 'gate' && d.side === 'in');
    expect(gate?.kind === 'gate' && gate.ports.find((p) => p.kind === 'light')?.label).toBe('SUN');
  });
  it('はじめてつないだライトと、今までのライトだけで照らす', () => {
    const ids = scene.objects.filter((o) => o.light).map((o) => o.id);
    const r = connectFirstLight(scene, { light: ids[1], pass: 'New' }, []);
    if ('error' in r) throw new Error(r.error);
    expect(lightsOf(r.scene, 'New', 'all', []).map((o) => o.id)).toEqual([ids[1]]);
    const k = connectFirstLight(scene, { light: ids[1], pass: 'New' }, [ids[0]]);
    expect('error' in k ? [] : lightsOf(k.scene, 'New', 'all', []).map((o) => o.id)).toEqual([ids[0], ids[1]]);
  });
  it('位置のないライトは左上に積む', () => {
    const p = lightPositions(['light:a', 'light:b'], { 'light:a': [5, 5] }, { 'pass:X': [100, 0] });
    expect(p['light:a']).toEqual([5, 5]);
    expect(p['light:b'][0]).toBe(5);
    expect(p['light:b'][1]).toBeLessThan(0);
  });
});
