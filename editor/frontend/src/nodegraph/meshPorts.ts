// ============================================================
//  グループの入口の、メッシュの〇 (2026-12-24)
//
//    グループの中ではメッシュのノードを出さず、入口の〇から受け取る。〇はいくつでも作れて、1 つの〇から中の描画ノードへ何本でもつなげる
//    保存    グラフの editor.meshPorts = { "<グループ>": [{ id, name, to: ["pass:Draw", …] }] }
//            どのメッシュを描くかは、これまでどおりシーンの描画レイヤーで決まる。〇につなぐ = to のパスのレイヤーにする
//    既定    どの〇からもつながっていない描画ノードには、そのノードだけの〇 (pass:<名前>|mesh) を出す
//    割り当て メッシュを描くパスが to をすべて含む〇に入れる (assignPorts)。同じ相手の〇が 2 つ以上あるときの区別は、
//            シーンの editor.meshPorts = { "<物体>|<メッシュの〇>": ["<〇の id>"] } に書く
// ============================================================
import type { JsonObject, SceneJson } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { isSelectableLayer } from '../state/layers';
import type { MeshEdge } from './meshes';
import { tr } from '../i18n';

export interface MeshPort {
  id: string;
  name: string;
  to: string[]; // 中の描画ノード (pass:<名前>)
}
export type MeshPorts = Record<string, MeshPort[]>; // グループの名前 → 〇
export const NEW_PORT = 'port:new';
export const portNode = (id: string) => `port:${id}`;
export const parsePortNode = (node: string): string | null => (node.startsWith('port:') && node !== NEW_PORT ? node.slice(5) : null);
export const newPortId = () => `mp${Math.random().toString(36).slice(2, 8)}`;

// 入口の〇から中の描画ノードへの線。port が空なら、そのノードだけの既定の〇
export const portEdgeId = (port: string, pass: string) => `pm:${JSON.stringify([port, pass])}`;
export function parsePortEdge(id: string): { port: string; pass: string } | null {
  if (!id.startsWith('pm:')) return null;
  const [port, pass] = JSON.parse(id.slice(3)) as [string, string];
  return { port, pass };
}

// 今あるグループと、その中の描画ノードだけを残す
export function readMeshPorts(g: JsonObject, groups: Record<string, string[]>): MeshPorts {
  const drawn = new Set(passesOf(g).filter((p) => isSelectableLayer(String(asObject(asObject(p.content).drawList).layer ?? ''))).map((p) => `pass:${String(p.name)}`));
  const out: MeshPorts = {};
  for (const [name, list] of Object.entries(asObject(asObject(g.editor).meshPorts))) {
    if (!groups[name]) continue;
    const inside = new Set(groups[name]);
    const ports = asArray(list)
      .map(asObject)
      .filter((p) => typeof p.id === 'string' && p.id)
      .map((p) => ({ id: String(p.id), name: String(p.name ?? ''), to: [...new Set(asArray(p.to).map(String))].filter((t) => inside.has(t) && drawn.has(t)) }));
    if (ports.length > 0) out[name] = ports;
  }
  return out;
}

export function withMeshPorts(g: JsonObject, ports: MeshPorts): JsonObject {
  const { meshPorts: _old, ...editor } = asObject(g.editor);
  void _old;
  const kept = Object.fromEntries(Object.entries(ports).filter(([, l]) => l.length > 0));
  return { ...g, editor: Object.keys(kept).length > 0 ? { ...editor, meshPorts: kept as unknown as JsonObject } : editor };
}

export function uniquePortName(list: MeshPort[], base = 'Mesh'): string {
  if (!list.some((p) => p.name === base)) return base;
  for (let i = 2; ; ++i) if (!list.some((p) => p.name === `${base}${i}`)) return `${base}${i}`;
}

// 入口の〇 from (port:<id> / pass:<名前> = 既定の〇 / port:new = 新しい〇) から、描画ノード pass へつなぐ
export function linkPort(ports: MeshPort[], from: string, pass: string, makeId = newPortId): { ports: MeshPort[] } | { error: string } {
  const add = (list: MeshPort[], to: string[]): MeshPort[] => [...list, { id: makeId(), name: uniquePortName(list), to }];
  if (from === NEW_PORT) {
    // 既定の〇は、ほかの〇がつながると出なくなる。2 つ目として足したように見えるよう、既定の〇も残す
    const list = ports.some((p) => p.to.includes(pass)) ? ports : add(ports, [pass]);
    return { ports: add(list, [pass]) };
  }
  const id = parsePortNode(from);
  if (id === null) return from === pass ? { error: tr('alreadyConnected') } : { ports: add(ports, [from, pass]) };
  const port = ports.find((p) => p.id === id);
  if (!port) return { error: tr('noEntryPort') };
  if (port.to.includes(pass)) return { error: tr('alreadyConnectedTo', port.name, pass.slice(5)) };
  return { ports: ports.map((p) => (p === port ? { ...p, to: [...p.to, pass] } : p)) };
}

export const unlinkPort = (ports: MeshPort[], id: string, pass: string): MeshPort[] => ports.map((p) => (p.id === id ? { ...p, to: p.to.filter((t) => t !== pass) } : p));

// ---- シーン: どの〇から入ったか ----
export const hintKey = (objectId: string, handle: string) => `${objectId}|${handle}`;
export function portHint(scene: SceneJson, key: string): string[] {
  return asArray(asObject(asObject(scene.editor as JsonObject | undefined).meshPorts)[key]).map(String);
}
export function withPortHint(scene: SceneJson, key: string, ids: string[]): SceneJson {
  const editor = asObject(scene.editor as JsonObject | undefined);
  const old = asObject(editor.meshPorts);
  if (ids.length === 0 && old[key] === undefined) return scene;
  const objects = new Set(scene.objects.map((o) => o.id));
  const kept = Object.fromEntries(Object.entries(old).filter(([k]) => k !== key && objects.has(k.slice(0, k.lastIndexOf('|')))));
  const next = ids.length > 0 ? { ...kept, [key]: ids } : kept;
  const { meshPorts: _old, ...rest } = editor;
  void _old;
  return { ...scene, editor: Object.keys(next).length > 0 ? { ...rest, meshPorts: next } : rest };
}

// メッシュの線ごとに、通る〇を決める。メッシュを描くパスが to をすべて含む〇だけが候補。書いてある〇が先、次に to の多いもの
export function assignPorts(edges: MeshEdge[], ports: MeshPorts, scene: SceneJson): MeshEdge[] {
  if (Object.keys(ports).length === 0) return edges;
  const all = Object.values(ports).flat().filter((p) => p.to.length > 0);
  const sources = new Map<string, MeshEdge[]>();
  for (const e of edges) {
    const key = hintKey(e.objectId, e.sourceHandle);
    sources.set(key, [...(sources.get(key) ?? []), e]);
  }
  const taken = new Map<string, string>(); // 線の id → 〇
  for (const [key, own] of sources) {
    const targets = new Set(own.map((e) => e.target));
    const hint = portHint(scene, key);
    const free = new Set(targets);
    const take = (p: MeshPort) => {
      for (const e of own) if (p.to.includes(e.target) && free.delete(e.target)) taken.set(e.id, p.id);
    };
    all.filter((p) => hint.includes(p.id) && p.to.every((t) => targets.has(t))).forEach(take);
    for (const p of [...all].sort((a, b) => b.to.length - a.to.length)) if (p.to.every((t) => free.has(t))) take(p);
  }
  return edges.map((e) => (taken.has(e.id) ? { ...e, port: taken.get(e.id) } : e));
}
