// ============================================================
//  ノードエディターのメッシュ: シーンの物体 1 つを 1 つのノードにし、描くノード (drawList のパス) へ線を出す
//
//    ノード  mesh:<物体の id>。右の〇 (out) は物体の描画レイヤー。スロットが 2 つ以上あれば、行ごとに slot:<名前> の〇
//    線      メッシュ → パスの「メッシュ」の〇 (mesh)。物体の layers / slotLayers から作る (別のデータは持たない)。
//            線をつなぐと描画レイヤーをそれに替え (元の線は外れる)、消すと外す。2 つ以上で描くには右クリックのメニューで足す
//    束      同じノードで描くメッシュが BUNDLE_MIN 個以上あれば、1 つの束 bundle:<描画レイヤーの並び> にまとめる (bundleMeshes)。
//            どこにも描かれないものも 1 つの束になる。スロットごとに指定を分けた物体は、〇が別々なのでまとめない
//    位置    ほかのノードと同じ、グラフの editor.nodes。なければグラフの左に格子で並べる
//  ライトは出さない。Shadow (影を落とすかで決まる) と Grid には線を出さない。
// ============================================================
import type { SceneJson, SceneObjectJson } from '../bridge/protocol';
import { DEFAULT_DRAW_LAYER, isSelectableLayer, objectDrawLayers, slotDrawLayers, withObjectLayers, withSlotLayers } from '../state/layers';
import { hintKey, portHint, withPortHint } from './meshPorts';
import type { ModelNode, PassNodeData, XY } from './model';
import { msg, tr } from '../i18n';

export interface MeshSlot {
  name: string;
  override: boolean; // 物体と別の描画レイヤーを指定している
}
export interface MeshNodeData extends Record<string, unknown> {
  kind: 'mesh';
  id: string; // 物体の id
  name: string;
  slots: MeshSlot[]; // 行に出すスロット (1 つだけなら空)
  hidden: boolean; // 表示していない (親も含む)
  undrawn: boolean; // どの有効なパスにも描かれないスロットがある (ビューポートではピンク)
}
export interface MeshModelNode {
  id: string;
  data: MeshNodeData;
  width: number;
  height: number;
}
export interface MeshEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  objectId: string;
  layer: string;
  idle: boolean; // 今は描かない線 (パスが無効、またはすべてのスロットが別の指定)
  port?: string; // 通る、グループの入口の〇 (meshPorts.ts)
}
export interface MeshModel {
  nodes: MeshModelNode[];
  edges: MeshEdge[];
  counts: Record<string, number>; // パスの名前 → 描くメッシュの数 (Shadow は影を落とすもの)
}

// 描いたときの線。束なら、中のメッシュの線をまとめたもの (items)
export interface MeshViewEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  layer: string;
  idle: boolean;
  port?: string;
  items: MeshEdge[];
}
export interface BundleMember {
  id: string; // 物体の id
  name: string;
  hidden: boolean;
}
export interface BundleNodeData extends Record<string, unknown> {
  kind: 'bundle';
  title: string; // 描くノードの名前。なければ「未接続」
  members: BundleMember[];
  undrawn: boolean;
}
export interface BundleModelNode {
  id: string;
  data: BundleNodeData;
  width: number;
  height: number;
}
export interface MeshView {
  nodes: (MeshModelNode | BundleModelNode)[];
  edges: MeshViewEdge[];
  bundleOf: Map<string, string>; // 物体の id → 入っている束のノードの id
}

export const BUNDLE_MIN = 6; // これより少なければ 1 つずつ出す
const BUNDLE_HEIGHT = 54;
// 開いた束の高さ (見積もり)。下に並べるメッシュが一覧に隠れないようにする
export const openBundleHeight = (members: number) => BUNDLE_HEIGHT + (members > 10 ? 28 : 0) + Math.min(members * 22, 242);
export const isBundleId = (id: string) => id.startsWith('bundle:');
export const isMeshSource = (id: string) => id.startsWith('mesh:') || isBundleId(id);

export const MESH_HANDLE = 'mesh'; // パスの側の〇
export const MESH_WIDTH = 170;
const HEAD_HEIGHT = 30;
const SLOT_HEIGHT = 22;
const GRID_ROWS = 12;

export const meshId = (objectId: string) => `mesh:${objectId}`;
export function parseMeshId(id: string): string | null {
  return id.startsWith('mesh:') ? id.slice(5) : null;
}

function allSlots(obj: SceneObjectJson, known: string[]): string[] {
  return [...new Set([...known, ...Object.keys(obj.slotLayers ?? {})])];
}

// 〇が表すスロット (null = 物体全体)。スロットが 1 つだけで上書きがあれば、物体の〇はそのスロットを表す
function slotOfHandle(obj: SceneObjectJson, slots: string[], handle: string): string | null {
  if (handle.startsWith('slot:')) return handle.slice(5);
  return slots.length === 1 && obj.slotLayers?.[slots[0]] ? slots[0] : null;
}

function layersAt(obj: SceneObjectJson, slot: string | null): string[] {
  return slot === null ? objectDrawLayers(obj) : slotDrawLayers(obj, slot);
}

function setLayers(scene: SceneJson, obj: SceneObjectJson, slot: string | null, layers: string[]): SceneJson {
  if (slot !== null) return withSlotLayers(scene, obj.id, slot, layers);
  return withObjectLayers(scene, obj.id, layers.length === 1 && layers[0] === DEFAULT_DRAW_LAYER ? undefined : layers);
}

export function buildMeshes(scene: SceneJson, graphNodes: ModelNode[], slotsOf: (o: SceneObjectJson) => string[]): MeshModel {
  const passes = graphNodes.map((n) => n.data).filter((d): d is PassNodeData => d.kind === 'pass' && !!d.layer);
  const byId = new Map(scene.objects.map((o) => [o.id, o]));
  const visible = (o: SceneObjectJson) => {
    const seen = new Set<string>();
    for (let p: SceneObjectJson | undefined = o; p && !seen.has(p.id); p = p.parent ? byId.get(p.parent) : undefined) {
      if (!p.visible) return false;
      seen.add(p.id);
    }
    return true;
  };
  const out: MeshModel = { nodes: [], edges: [], counts: Object.fromEntries(passes.map((p) => [p.name, 0])) };
  for (const obj of scene.objects) {
    if (obj.light) continue;
    const slots = allSlots(obj, slotsOf(obj));
    const rows: MeshSlot[] = slots.length > 1 ? slots.map((name) => ({ name, override: !!obj.slotLayers?.[name] })) : [];
    const effective = slots.length ? slots.map((s) => slotDrawLayers(obj, s)) : [objectDrawLayers(obj)];
    const drawn = (layers: string[]) => passes.some((p) => p.enabled && isSelectableLayer(p.layer!) && layers.includes(p.layer!));
    for (const p of passes) {
      const hit = p.layer === 'Shadow' ? obj.castShadow !== false : isSelectableLayer(p.layer!) && effective.some((l) => l.includes(p.layer!));
      if (hit) ++out.counts[p.name];
    }
    const link = (handle: string, idle: boolean) => {
      const layers = layersAt(obj, slotOfHandle(obj, slots, handle));
      for (const p of passes)
        if (isSelectableLayer(p.layer!) && layers.includes(p.layer!))
          out.edges.push({
            id: `m:${JSON.stringify([obj.id, handle, p.name])}`,
            source: meshId(obj.id),
            sourceHandle: handle,
            target: `pass:${p.name}`,
            objectId: obj.id,
            layer: p.layer!,
            idle: idle || !p.enabled,
          });
    };
    link('out', rows.length > 0 && rows.every((r) => r.override));
    for (const r of rows) if (r.override) link(`slot:${r.name}`, false);
    out.nodes.push({
      id: meshId(obj.id),
      data: { kind: 'mesh', id: obj.id, name: obj.name, slots: rows, hidden: !visible(obj), undrawn: !effective.every(drawn) },
      width: MESH_WIDTH,
      height: HEAD_HEIGHT + rows.length * SLOT_HEIGHT,
    });
  }
  return out;
}

// 同じノードで描くメッシュを束ねる
export function bundleMeshes(m: MeshModel, min = BUNDLE_MIN, portName: (id: string) => string = (id) => id): MeshView {
  const edgesOf = new Map<string, MeshEdge[]>();
  for (const e of m.edges) edgesOf.set(e.objectId, [...(edgesOf.get(e.objectId) ?? []), e]);
  const groups = new Map<string, MeshModelNode[]>();
  for (const n of m.nodes) {
    if (n.data.slots.some((s) => s.override)) continue;
    // React Flow は id をセレクターの引用符の中に入れるので、引用符が残らない形にする
    const key = [...new Set((edgesOf.get(n.data.id) ?? []).map((e) => encodeURIComponent(e.layer) + (e.port ? `@${e.port}` : '')))].sort().join('+');
    const g = groups.get(key);
    if (g) g.push(n);
    else groups.set(key, [n]);
  }
  const out: MeshView = { nodes: [], edges: [], bundleOf: new Map() };
  for (const [key, members] of groups) {
    if (members.length < min) continue;
    const id = `bundle:${key}`;
    const lines = new Map<string, MeshViewEdge>();
    for (const n of members) {
      out.bundleOf.set(n.data.id, id);
      for (const e of edgesOf.get(n.data.id) ?? []) {
        const line = lines.get(e.target);
        if (line) line.items.push(e);
        else lines.set(e.target, { id: `mb:${JSON.stringify([key, e.target])}`, source: id, sourceHandle: 'out', target: e.target, layer: e.layer, idle: e.idle, port: e.port, items: [e] });
      }
    }
    out.edges.push(...lines.values());
    out.nodes.push({
      id,
      data: {
        kind: 'bundle',
        title: [...new Set([...lines.values()].map((e) => (e.port ? portName(e.port) : e.target.slice(5))))].join(' + ') || tr('unconnected'),
        members: members.map((n) => ({ id: n.data.id, name: n.data.name, hidden: n.data.hidden })),
        undrawn: members.some((n) => n.data.undrawn),
      },
      width: MESH_WIDTH,
      height: BUNDLE_HEIGHT,
    });
  }
  out.nodes.push(...m.nodes.filter((n) => !out.bundleOf.has(n.data.id)));
  for (const e of m.edges)
    if (!out.bundleOf.has(e.objectId)) out.edges.push({ id: e.id, source: e.source, sourceHandle: e.sourceHandle, target: e.target, layer: e.layer, idle: e.idle, port: e.port, items: [e] });
  return out;
}

// 線を引き出した〇が表す物体と、その物体の〇。束の全体 (out) か、一覧の 1 行 (obj:<id>。選んだ行の 1 つなら選んだものすべて)
export function meshSource(view: MeshView, nodeId: string, handle: string, picked: ReadonlySet<string>): { ids: string[]; handle: string } {
  const single = parseMeshId(nodeId);
  if (single !== null) return { ids: [single], handle };
  const node = view.nodes.find((n) => n.id === nodeId);
  const members = node?.data.kind === 'bundle' ? node.data.members.map((x) => x.id) : [];
  if (!handle.startsWith('obj:')) return { ids: members, handle: 'out' };
  const id = handle.slice(4);
  return { ids: picked.has(id) ? members.filter((x) => picked.has(x)) : [id], handle: 'out' };
}

// メッシュの位置: 保存した位置があればそれ。ないものは、グラフ (graphPositions) の左に、上から下へ並べて右の列から埋める。
// 保存した位置のメッシュがあれば、その下に並べる (重ならないように)
export function meshPositions(nodes: { id: string; height: number }[], saved: Record<string, XY>, graphPositions: Record<string, XY>): Record<string, XY> {
  const out: Record<string, XY> = {};
  const missing = nodes.filter((n) => !saved[n.id]);
  const placed = nodes.filter((n) => saved[n.id]);
  for (const n of placed) out[n.id] = saved[n.id];
  if (missing.length === 0) return out;
  const graph = Object.values(graphPositions);
  let x = placed.length ? Math.min(...placed.map((n) => saved[n.id][0])) : (graph.length ? Math.min(...graph.map((p) => p[0])) : 0) - 90 - MESH_WIDTH;
  const top = placed.length ? Math.max(...placed.map((n) => saved[n.id][1] + n.height)) + 14 : graph.length ? Math.min(...graph.map((p) => p[1])) : 0;
  let y = top;
  missing.forEach((n, i) => {
    if (i > 0 && i % GRID_ROWS === 0) {
      x -= MESH_WIDTH + 30;
      y = top;
    }
    out[n.id] = [x, y];
    y += n.height + 14;
  });
  return out;
}

export type MeshEditResult = { scene: SceneJson; label: string } | { error: string };

// メッシュの〇から、描画レイヤー layer のパスへつなぐ。今の線は外す (add なら残して足す)。
// port = グループの入口の〇を通すとき。〇の先のパスが 2 つ以上なら、layer はそのすべて
export function connectMesh(scene: SceneJson, objectId: string, handle: string, layer: string | string[], known: string[], add = false, port?: { id: string; name: string }): MeshEditResult {
  const want = [...new Set(Array.isArray(layer) ? layer : [layer])];
  const obj = scene.objects.find((o) => o.id === objectId);
  if (!obj) return { error: tr('objectMissing', objectId) };
  const bad = want.find((l) => !isSelectableLayer(l));
  if (bad !== undefined) return { error: bad === 'Shadow' ? tr('shadowBySetting') : tr('cannotConnectTo', bad) };
  const to = port?.name ?? want.join(', ');
  const slot = slotOfHandle(obj, allSlots(obj, known), handle);
  const layers = layersAt(obj, slot);
  // スロットの〇は、物体と同じレイヤーでも上書きがなければつなげる (そのスロットだけの指定になる)
  const key = hintKey(objectId, handle);
  const hint = portHint(scene, key);
  const nextHint = port ? (add ? [...new Set([...hint, port.id])] : [port.id]) : add ? hint : [];
  const samePort = port ? hint.includes(port.id) && nextHint.length === hint.length : true;
  if (want.every((l) => layers.includes(l)) && (add || layers.length === want.length) && (slot === null || obj.slotLayers?.[slot]) && samePort) return { error: tr('alreadyConnectedTo', obj.name, to) };
  const next = !add ? want : [...layers, ...want.filter((l) => !layers.includes(l))];
  return { scene: withPortHint(setLayers(scene, obj, slot, next), key, nextHint), label: msg('meshLinkLabel', obj.name, slot ? ` (${slot})` : '', to, port ? msg('connectVerb') : msg('drawVerb')) };
}

// 複数のメッシュをまとめてつなぐ。すでにつながっているものは飛ばす (1 つも変わらなければエラー)
export function connectMeshes(scene: SceneJson, ids: string[], handle: string, layer: string | string[], knownOf: (o: SceneObjectJson) => string[], add = false, port?: { id: string; name: string }): MeshEditResult {
  const to = port?.name ?? [layer].flat().join(', ');
  let next = scene;
  let last: { label: string } | null = null;
  let error = '';
  let count = 0;
  for (const id of ids) {
    const obj = next.objects.find((o) => o.id === id);
    if (!obj) continue;
    const r = connectMesh(next, id, handle, layer, knownOf(obj), add, port);
    if ('error' in r) {
      error ||= r.error;
      continue;
    }
    next = r.scene;
    last = r;
    ++count;
  }
  if (!last) return { error: ids.length > 1 && [layer].flat().every(isSelectableLayer) ? tr('meshesAlreadyConnected', ids.length, to) : error || tr('noMeshes') };
  return { scene: next, label: count > 1 ? msg('meshesLinkLabel', count, to, port ? msg('connectVerb') : msg('drawVerb')) : last.label };
}

// 線を消す: その描画レイヤーを外す
export function disconnectMeshes(scene: SceneJson, edges: MeshEdge[], knownOf: (o: SceneObjectJson) => string[]): SceneJson {
  let next = scene;
  for (const e of edges) {
    const obj = next.objects.find((o) => o.id === e.objectId);
    if (!obj) continue;
    const slot = slotOfHandle(obj, allSlots(obj, knownOf(obj)), e.sourceHandle);
    next = setLayers(next, obj, slot, layersAt(obj, slot).filter((l) => l !== e.layer));
    const key = hintKey(e.objectId, e.sourceHandle);
    if (e.port) next = withPortHint(next, key, portHint(next, key).filter((p) => p !== e.port));
  }
  return next;
}
