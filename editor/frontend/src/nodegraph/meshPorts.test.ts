// ============================================================
//  グループの入口の、メッシュの〇のテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import type { JsonObject, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { copyNodes, pasteNodes } from './copy';
import { groupId, groupNodes, groupView, readGroups, renameGroup, takeOut, ungroup } from './groups';
import { NEW_PORT, assignPorts, linkPort, parsePortEdge, portHint, readMeshPorts, unlinkPort, withMeshPorts, type MeshPort } from './meshPorts';
import { buildMeshes, bundleMeshes, connectMeshes, disconnectMeshes } from './meshes';
import { buildModel, renamePass } from './model';

const draw = (name: string): JsonObject => ({ name, type: 'Raster', content: { drawList: { layer: name } }, outputs: [{ name: 'color', res: '$backbuffer', as: 'RTV0', load: 'auto' }] });
const made = groupNodes({ version: 1, resources: {}, passes: [draw('Skin'), draw('Line'), draw('Out')] }, ['pass:Skin', 'pass:Line']);
if ('error' in made) throw new Error(made.error);
const base = made.graph;
const G = made.name;
const obj = (id: string, layers: string[]): SceneObjectJson => ({ id, name: id, model: 'builtin:cube', parent: null, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true, color: [1, 1, 1, 1], layers });
const scene: SceneJson = { version: 1, objects: [obj('body', ['Skin']), obj('hair', ['Skin']), obj('rock', ['Out'])] };
const slotsOf = () => ['Default'];
let n = 0;
const link = (ports: MeshPort[], from: string, pass: string) => {
  const r = linkPort(ports, from, pass, () => `p${++n}`);
  if ('error' in r) throw new Error(r.error);
  return r.ports;
};
const look = (g: JsonObject, s: SceneJson, inside = '') => {
  const groups = readGroups(g);
  const ports = readMeshPorts(g, groups);
  const model = buildModel(g);
  const m = buildMeshes(s, model.nodes, slotsOf);
  const edges = assignPorts(m.edges, ports, s);
  const v = groupView(model, bundleMeshes({ ...m, edges }).edges, groups, inside, ports);
  const node = v.nodes.find((x) => (inside ? x.data.kind === 'gate' && x.data.side === 'in' : x.data.kind === 'group'))!.data;
  const rows = node.kind === 'gate' ? node.ports : node.kind === 'group' ? node.inputs : [];
  return { edges, v, rows: rows.filter((p) => p.kind === 'mesh' && !p.add).map((p) => `${p.label}>${p.owner}:${p.count}`), lines: v.meshEdges.map((e) => `${e.source}>${v.meshHandle(e)}`) };
};
const put = (s: SceneJson, id: string, p: MeshPort, add = false): SceneJson => {
  const r = connectMeshes(s, [id], 'out', p.to.map((t) => t.slice(5)), slotsOf, add, p);
  if ('error' in r) throw new Error(r.error);
  return r.scene;
};

describe('グループの入口のメッシュの〇', () => {
  it('作らなければ、描画ノードごとの既定の〇', () => {
    expect(look(base, scene).rows).toEqual(['メッシュ>Skin:2', 'メッシュ>Line:0']);
    expect(look(base, scene, G).v.edges.filter((e) => e.kind === 'mesh').map((e) => parsePortEdge(e.id))).toEqual([{ port: '', pass: 'pass:Skin' }]);
  });

  it('同じ描画ノードに 2 つの〇を作れて、メッシュは別々の〇に入る', () => {
    const ports = link([], NEW_PORT, 'pass:Skin');
    expect(ports.map((p) => p.name)).toEqual(['メッシュ', 'メッシュ2']); // 既定の〇も残る
    const g = withMeshPorts(base, { [G]: ports });
    expect(look(g, scene).rows).toEqual(['メッシュ>Skin:2', 'メッシュ2>Skin:0', 'メッシュ>Line:0']);
    const s = put(scene, 'hair', ports[1]);
    expect(s.objects[1].layers).toEqual(['Skin']); // 描くノードは変わらない
    expect(look(g, s).rows).toEqual(['メッシュ>Skin:1', 'メッシュ2>Skin:1', 'メッシュ>Line:0']);
    expect(look(g, s).lines).toEqual([`mesh:body>port:${ports[0].id}|mesh`, `mesh:hair>port:${ports[1].id}|mesh`, 'mesh:rock>mesh']);
    expect(connectMeshes(s, ['hair'], 'out', ['Skin'], slotsOf, false, ports[1])).toHaveProperty('error');
    // つなぎ替え: 元の線を外してから足す
    const line = look(g, s).edges.filter((e) => e.objectId === 'hair');
    const back = put(disconnectMeshes(s, line, slotsOf), 'hair', ports[0], true);
    expect([back.objects[1].layers, portHint(back, 'hair|out')]).toEqual([['Skin'], [ports[0].id]]);
  });

  it('1 つの〇から 2 つの描画ノードへ。外からの線は 1 本のまま', () => {
    const ports = link([], 'pass:Skin', 'pass:Line');
    expect(ports).toMatchObject([{ name: 'メッシュ', to: ['pass:Skin', 'pass:Line'] }]);
    const g = withMeshPorts(base, { [G]: ports });
    const s = put(scene, 'rock', ports[0]);
    expect(s.objects[2].layers).toEqual(['Skin', 'Line']);
    expect(look(g, s).rows).toEqual(['メッシュ>Skin, Line:1', 'メッシュ>Skin:2']); // Skin だけで描くものは既定の〇に残る
    expect(look(g, s).lines.filter((l) => l.startsWith('mesh:rock'))).toHaveLength(1);
    expect(disconnectMeshes(s, look(g, s).v.meshEdges.find((e) => e.source === 'mesh:rock')!.items, slotsOf).objects[2].layers).toEqual([]);
    expect(unlinkPort(ports, ports[0].id, 'pass:Line')[0].to).toEqual(['pass:Skin']);
    expect(linkPort(ports, `port:${ports[0].id}`, 'pass:Line')).toHaveProperty('error');
  });

  it('名前の変更、外に出す、解く、複製についていく', () => {
    const ports = link([], 'pass:Skin', 'pass:Line');
    const g = withMeshPorts(base, { [G]: ports });
    const to = (x: JsonObject, name = G) => readMeshPorts(x, readGroups(x))[name]?.map((p) => p.to);
    expect(to(renamePass(g, 'Line', 'Edge') as JsonObject)).toEqual([['pass:Skin', 'pass:Edge']]);
    expect(to(renameGroup(g, G, 'キャラ') as JsonObject, 'キャラ')).toEqual([['pass:Skin', 'pass:Line']]);
    expect(to(takeOut(g, ['pass:Line']))).toEqual([['pass:Skin']]);
    expect(ungroup(g, G).editor).not.toHaveProperty('meshPorts');
    const p = pasteNodes(g, copyNodes(g, [groupId(G)], {})!, [0, 0]).graph;
    expect(to(p, `${G}2`)).toEqual([['pass:Skin2', 'pass:Line2']]);
    expect(readMeshPorts(p, readGroups(p))[`${G}2`][0].id).not.toBe(ports[0].id);
    expect(to(p)).toEqual([['pass:Skin', 'pass:Line']]);
  });

  it('束は、入る〇ごとに分かれる', () => {
    const ports = link([], NEW_PORT, 'pass:Skin');
    const g = withMeshPorts(base, { [G]: ports });
    let s: SceneJson = { version: 1, objects: Array.from({ length: 12 }, (_, i) => obj(`c${i}`, ['Skin'])) };
    for (let i = 0; i < 6; ++i) s = put(s, `c${i}`, ports[1]);
    expect(look(g, s).lines).toEqual([`bundle:Skin@${ports[1].id}>port:${ports[1].id}|mesh`, `bundle:Skin@${ports[0].id}>port:${ports[0].id}|mesh`]);
    expect(look(g, s).rows.slice(0, 2)).toEqual(['メッシュ>Skin:6', 'メッシュ2>Skin:6']);
  });
});
