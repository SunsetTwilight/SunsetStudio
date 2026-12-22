// ============================================================
//  ノードエディターのメッシュ: シーンの物体 1 つを 1 つのノードにし、描くノード (drawList のパス) へ線を出す
//
//    ノード  mesh:<物体の id>。右の〇 (out) は物体の描画レイヤー。スロットが 2 つ以上あれば、行ごとに slot:<名前> の〇
//    線      メッシュ → パスの「メッシュ」の〇 (mesh)。物体の layers / slotLayers から作る (別のデータは持たない)。
//            線をつなぐと描画レイヤーをそれに替え (元の線は外れる)、消すと外す。2 つ以上で描くには右クリックのメニューで足す
//    位置    ほかのノードと同じ、グラフの editor.nodes。なければグラフの左に格子で並べる
//  ライトは出さない。Shadow (影を落とすかで決まる) と Grid には線を出さない。
// ============================================================
import type { SceneJson, SceneObjectJson } from '../bridge/protocol';
import { DEFAULT_DRAW_LAYER, isSelectableLayer, objectDrawLayers, slotDrawLayers, withObjectLayers, withSlotLayers } from '../state/layers';
import type { ModelNode, PassNodeData, XY } from './model';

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
}
export interface MeshModel {
  nodes: MeshModelNode[];
  edges: MeshEdge[];
  counts: Record<string, number>; // パスの名前 → 描くメッシュの数 (Shadow は影を落とすもの)
}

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

// メッシュの位置: 保存した位置があればそれ。ないものは、グラフ (graphPositions) の左に、上から下へ並べて右の列から埋める。
// 保存した位置のメッシュがあれば、その下に並べる (重ならないように)
export function meshPositions(nodes: MeshModelNode[], saved: Record<string, XY>, graphPositions: Record<string, XY>): Record<string, XY> {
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

// メッシュの〇から、描画レイヤー layer のパスへつなぐ。今の線は外す (add なら残して足す)
export function connectMesh(scene: SceneJson, objectId: string, handle: string, layer: string, known: string[], add = false): MeshEditResult {
  const obj = scene.objects.find((o) => o.id === objectId);
  if (!obj) return { error: `物体 ${objectId} がありません` };
  if (!isSelectableLayer(layer)) return { error: layer === 'Shadow' ? '影は、物体のインスペクターの「影を落とす」で決まります' : `${layer} にはつなげません` };
  const slot = slotOfHandle(obj, allSlots(obj, known), handle);
  const layers = layersAt(obj, slot);
  // スロットの〇は、物体と同じレイヤーでも上書きがなければつなげる (そのスロットだけの指定になる)
  if (layers.includes(layer) && (add || layers.length === 1) && (slot === null || obj.slotLayers?.[slot])) return { error: `${obj.name} はすでに ${layer} につながっています` };
  const next = !add ? [layer] : layers.includes(layer) ? layers : [...layers, layer];
  return { scene: setLayers(scene, obj, slot, next), label: `${obj.name}${slot ? ` (${slot})` : ''} を ${layer} で描く` };
}

// 線を消す: その描画レイヤーを外す
export function disconnectMeshes(scene: SceneJson, edges: MeshEdge[], knownOf: (o: SceneObjectJson) => string[]): SceneJson {
  let next = scene;
  for (const e of edges) {
    const obj = next.objects.find((o) => o.id === e.objectId);
    if (!obj) continue;
    const slot = slotOfHandle(obj, allSlots(obj, knownOf(obj)), e.sourceHandle);
    next = setLayers(next, obj, slot, layersAt(obj, slot).filter((l) => l !== e.layer));
  }
  return next;
}
