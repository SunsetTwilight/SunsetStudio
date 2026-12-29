// ============================================================
//  ノードエディターのグループ: いくつかのノードを 1 つのノードに畳み、中に入って見る (2026-12-23)
//
//    保存    グラフの editor.groups = { "<名前>": ["pass:肌", "const:Tint", …] }。まとめるのは見た目だけで、描く処理は変わらない。
//            ノードは 1 つのグループにだけ入る。グループの中にグループは作れない
//    外から  group:<名前> のノード 1 つ。左右に、中でつながっていない〇と、外とつながっている〇を出す
//    中から  中のノードと、入口 / 出口 (gate:in / gate:out) を出す。出入り口はいつも両方出し、外とつながる相手と、
//            まだつながっていない中の〇 (open。点線で結ぶだけで、つながりではない) を並べる
//    メッシュ  中にはメッシュのノードを出さず、入口の〇から入る。〇はいくつでも作れる (meshPorts.ts)
//  グループと出入り口の〇の名前は "<本当のノード>|<本当の〇>"。線をつなぐときは realEnd で本当の〇に戻すので、
//  つなぐ / 切る処理はグループを知らなくてよい (線の id もそのまま)
// ============================================================
import type { JsonObject } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { isSelectableLayer } from '../state/layers';
import { LIGHT_HANDLE } from './lights';
import { MESH_HANDLE } from './meshes';
import { NEW_PORT, newPortId, portEdgeId, portNode, readMeshPorts, withMeshPorts, type MeshPort, type MeshPorts } from './meshPorts';
import { plainHandle } from './vertical';
import { savedPositions, withPositions, type ModelEdge, type ModelNode, type XY } from './model';

export type Groups = Record<string, string[]>;
export type PortKind = 'read' | 'write' | 'mesh' | 'light' | 'const' | 'sampler' | 'state';
export interface GroupPort {
  handle: string; // "<本当のノード>|<本当の〇>"
  label: string; // 〇の名前
  owner: string; // 〇を持つノードの名前
  kind: PortKind;
  open?: boolean; // 中から見た出入り口で、外とまだつながっていない〇
  count?: number; // 入口のメッシュの〇: 入ってくるメッシュの数
  add?: boolean; // 入口の「＋ メッシュ」
}
export interface GroupNodeData extends Record<string, unknown> {
  kind: 'group';
  name: string;
  members: string[];
  inputs: GroupPort[];
  outputs: GroupPort[];
}
export interface GateNodeData extends Record<string, unknown> {
  kind: 'gate';
  side: 'in' | 'out';
  ports: GroupPort[];
}
export interface GroupViewNode {
  id: string;
  data: ModelNode['data'] | GroupNodeData | GateNodeData;
  width: number;
  height: number;
}
interface EdgeEnds {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  port?: string; // 通る入口の〇
  items?: unknown[]; // 1 本にまとめたメッシュの線
}

export const GROUP_WIDTH = 260;
export const GATE_WIDTH = 170;
export const groupId = (name: string) => `group:${encodeURIComponent(name)}`; // id に引用符を残さない (meshes.ts の束と同じ)
export const gateId = (side: 'in' | 'out', name: string) => `gate:${side}:${encodeURIComponent(name)}`;
export const isGateId = (id: string) => id.startsWith('gate:');
export function parseGroupId(id: string): string | null {
  return id.startsWith('group:') && !id.includes('|') ? decodeURIComponent(id.slice(6)) : null;
}
const canGroup = (id: string) => /^(pass|const|samp|depth|blend):/.test(id) || (id.startsWith('res:') && !id.startsWith('res:$'));
const nameOf = (id: string) => (id.startsWith('mesh:') || id.startsWith('bundle:') ? 'Mesh' : id.startsWith('view:') ? 'View' : id.startsWith('light:') ? 'Light' : id.replace(/^\w+:/, ''));

// ---- 読み書き ----
function exists(g: JsonObject): (id: string) => boolean {
  const editor = asObject(g.editor);
  const passes = new Set(passesOf(g).map((p) => `pass:${String(p.name)}`));
  const has = (o: JsonObject, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  return (id) =>
    passes.has(id) ||
    (id.startsWith('res:') && has(asObject(g.resources), id.slice(4))) ||
    (id.startsWith('const:') && has(asObject(editor.constants), id.slice(6))) ||
    (id.startsWith('samp:') && has(asObject(editor.samplers), id.slice(5))) ||
    (id.startsWith('depth:') && has(asObject(editor.depths), id.slice(6))) ||
    (id.startsWith('blend:') && has(asObject(editor.blends), id.slice(6)));
}

// 今あるノードだけを残し、空のグループと二重の所属を除く
export function readGroups(g: JsonObject): Groups {
  const ok = exists(g);
  const seen = new Set<string>();
  const out: Groups = {};
  for (const [name, v] of Object.entries(asObject(asObject(g.editor).groups))) {
    const members = asArray(v).map(String).filter((id) => canGroup(id) && ok(id) && !seen.has(id) && seen.add(id));
    if (members.length > 0) out[name] = members;
  }
  return out;
}

export function withGroups(g: JsonObject, groups: Groups): JsonObject {
  const { groups: _old, ...editor } = asObject(g.editor);
  void _old;
  const kept = Object.fromEntries(Object.entries(groups).filter(([, m]) => m.length > 0));
  const next = { ...g, editor: Object.keys(kept).length > 0 ? { ...editor, groups: kept } : editor };
  return editor.meshPorts ? withMeshPorts(next, readMeshPorts(next, kept)) : next;
}

// グループの中だけの位置 (メッシュと出入り口) も含めて、なくなったグループのものを消す
export function pruneGroups(g: JsonObject): JsonObject {
  if (!asObject(g.editor).groups) return g;
  const groups = readGroups(g);
  const ids = new Set(Object.keys(groups).flatMap((n) => [groupId(n), gateId('in', n), gateId('out', n)]));
  const saved = savedPositions(g);
  const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => !/^(group|gate):/.test(id) || ids.has(id.split('|')[0])));
  const next = withGroups(g, groups);
  return Object.keys(kept).length < Object.keys(saved).length ? withPositions(next, kept) : next;
}

// 選んだノードのうち、削除できるもの。グループは中のノード全部。メッシュ (シーンの物体)、画面、エンジンの定数、入口と出口は消せない
export function deletable(g: JsonObject, ids: string[]): string[] {
  const groups = readGroups(g);
  return [...new Set(ids.flatMap((id) => groups[parseGroupId(id) ?? ''] ?? [id]))].filter((id) => canGroup(id) && !id.startsWith('res:$'));
}

export function uniqueGroupName(groups: Groups, base = 'Group'): string {
  if (!groups[base]) return base;
  for (let i = 2; ; ++i) if (!groups[`${base}${i}`]) return `${base}${i}`;
}

// 選んだノードをまとめる。グループを選んでいれば、最初のグループに加える (ほかのグループは中身を移してなくなる)
export function groupNodes(g: JsonObject, ids: string[]): { graph: JsonObject; name: string; count: number } | { error: string } {
  const groups = readGroups(g);
  const picked = ids.map(parseGroupId).filter((n): n is string => n !== null && !!groups[n]);
  const owned = new Set(Object.values(groups).flat());
  const nodes = ids.filter((id) => canGroup(id) && !owned.has(id));
  if (nodes.length + picked.length === 0) return { error: 'まとめられるのは、パス、リソース、自作の定数、サンプラー、深度の設定、重ね方です' };
  if (nodes.length + picked.length < 2) return { error: '2 つ以上のノードを選んでください (Shift + ドラッグで囲む、Ctrl + クリックで足す)' };
  const name = picked[0] ?? uniqueGroupName(groups);
  const members = [...picked.flatMap((n) => groups[n]), ...nodes];
  const next: Groups = { ...groups };
  for (const n of picked.slice(1)) delete next[n];
  const ports = readMeshPorts(g, groups);
  if (picked.length > 1) g = withMeshPorts(g, { ...ports, [name]: picked.flatMap((n) => ports[n] ?? []) });
  next[name] = members;
  const saved = savedPositions(g);
  const at = members.map((id) => saved[id]).filter(Boolean);
  const positions = picked.length > 0 || at.length === 0 ? saved : { ...saved, [groupId(name)]: [Math.min(...at.map((p) => p[0])), Math.min(...at.map((p) => p[1]))] as XY };
  return { graph: pruneGroups(withGroups(withPositions(g, positions), next)), name, count: members.length };
}

export function ungroup(g: JsonObject, name: string): JsonObject {
  const { [name]: _gone, ...rest } = readGroups(g);
  void _gone;
  const saved = savedPositions(g);
  const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => ![groupId(name), gateId('in', name), gateId('out', name)].includes(id.split('|')[0])));
  return withGroups(withPositions(g, kept), rest);
}

export function addToGroup(g: JsonObject, name: string, ids: string[]): JsonObject {
  const groups = readGroups(g);
  if (!groups[name]) return g;
  const owned = new Set(Object.values(groups).flat());
  return withGroups(g, { ...groups, [name]: [...groups[name], ...ids.filter((id) => canGroup(id) && !owned.has(id))] });
}

export function takeOut(g: JsonObject, ids: string[]): JsonObject {
  const gone = new Set(ids);
  return pruneGroups(withGroups(g, Object.fromEntries(Object.entries(readGroups(g)).map(([n, m]) => [n, m.filter((id) => !gone.has(id))]))));
}

export function renameGroup(g: JsonObject, from: string, to0: string): JsonObject | string {
  const to = to0.trim();
  const groups = readGroups(g);
  if (!to) return '名前が空です';
  if (to === from) return g;
  if (groups[to]) return `グループ '${to}' はすでにあります`;
  const ids: [string, string][] = [[groupId(from), groupId(to)], [gateId('in', from), gateId('in', to)], [gateId('out', from), gateId('out', to)]];
  const move = (id: string) => {
    const [head, ...rest] = id.split('|');
    return [ids.find(([a]) => a === head)?.[1] ?? head, ...rest].join('|');
  };
  const positions = Object.fromEntries(Object.entries(savedPositions(g)).map(([id, p]) => [move(id), p]));
  const swap = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([n, v]) => [n === from ? to : n, v]));
  return withGroups(withMeshPorts(withPositions(g, positions), swap(readMeshPorts(g, groups))), swap(groups));
}

// ノードの名前が変わったとき (インスペクターの名前の変更)
export function renameMember(g: JsonObject, from: string, to: string): JsonObject {
  const groups = asObject(asObject(g.editor).groups);
  if (!Object.values(groups).some((m) => asArray(m).includes(from))) return g;
  const swap = (m: JsonObject[string]) => asArray(m).map((id) => (id === from ? to : String(id)));
  const editor = asObject(g.editor);
  const ports = Object.fromEntries(Object.entries(asObject(editor.meshPorts)).map(([n, l]) => [n, asArray(l).map(asObject).map((p) => ({ ...p, to: swap(p.to) }))]));
  return withGroups(editor.meshPorts ? { ...g, editor: { ...editor, meshPorts: ports } } : g, Object.fromEntries(Object.entries(groups).map(([n, m]) => [n, swap(m)])));
}

// グループを複製したとき: 〇も新しい id で複製する (from のグループの〇を、toId で読み替えて to のグループへ)
export function clonePorts(list: MeshPort[], toId: (id: string) => string): MeshPort[] {
  return list.map((p) => ({ id: newPortId(), name: p.name, to: p.to.map(toId) }));
}

// ---- 見え方 ----
// グループ / 出入り口の〇 → 本当のノードと〇 (上下の〇は、同じ意味の左右の〇に戻す)
export function realEnd(node: string, shown: string): { node: string; handle: string } {
  const handle = plainHandle(shown);
  if (!node.startsWith('group:') && !isGateId(node)) return { node, handle };
  const i = handle.lastIndexOf('|');
  return i < 0 ? { node, handle } : { node: handle.slice(0, i), handle: handle.slice(i + 1) };
}

const kindOf = (node: string, handle: string, write: boolean): PortKind =>
  handle === MESH_HANDLE || /^(mesh|bundle):/.test(node)
    ? 'mesh'
    : handle === LIGHT_HANDLE || node.startsWith('light:')
    ? 'light'
    : handle.startsWith('const:') || /^(const|src):/.test(node)
      ? 'const'
      : handle.startsWith('samp:') || node.startsWith('samp:')
        ? 'sampler'
        : handle.startsWith('state:') || /^(depth|blend):/.test(node)
          ? 'state'
        : write
          ? 'write'
          : 'read';

function portLabel(n: ModelNode | undefined, handle: string): string {
  if (handle === MESH_HANDLE) return 'Mesh';
  if (handle === LIGHT_HANDLE) return 'Light';
  if (n?.data.kind === 'light') return n.data.name;
  const m = /^(in|hold|out|thru|const|samp|state):(.+)$/.exec(handle);
  if (m && n?.data.kind === 'view') return n.data.rows[Number(m[2])]?.name ?? '';
  if (!m || n?.data.kind !== 'pass') return '';
  const d = n.data;
  if (m[1] === 'const') return d.constants.find((c) => String(c.index) === m[2])?.name ?? '';
  if (m[1] === 'state') return d.states.find((s) => s.port === m[2])?.name ?? '';
  if (m[1] === 'samp') return d.samplers.find((s) => s.register === m[2])?.name ?? '';
  const ref = (m[1] === 'in' || m[1] === 'hold' ? d.inputs : d.outputs)[Number(m[2])];
  return ref?.name || ref?.res || handle;
}

export interface GroupView<M extends EdgeEnds> {
  nodes: GroupViewNode[];
  edges: ModelEdge[];
  meshEdges: M[];
  meshHandle: (e: M) => string; // メッシュの線の先の〇
  showMesh: (id: string) => boolean; // このメッシュ / 束のノードを出すか
}

// current = 中に入っているグループ (空なら全体)
export function groupView<M extends EdgeEnds>(model: { nodes: ModelNode[]; edges: ModelEdge[] }, meshEdges: M[], groups: Groups, current: string, meshPorts: MeshPorts = {}): GroupView<M> {
  const byId = new Map(model.nodes.map((n) => [n.id, n]));
  const port = (node: string, handle: string, write: boolean): GroupPort => ({
    handle: `${node}|${handle}`,
    label: portLabel(byId.get(node), handle),
    owner: nameOf(node),
    kind: kindOf(node, handle, write),
  });
  const add = (list: GroupPort[], p: GroupPort) => {
    if (!list.some((x) => x.handle === p.handle)) list.push(p);
  };
  // ふだんから外に出す〇 (定数とサンプラーは、つながっているときだけ出す)
  const portsOf = (n: ModelNode): { inputs: GroupPort[]; outputs: GroupPort[] } => {
    const d = n.data;
    if (d.kind !== 'pass') return { inputs: [], outputs: [] };
    return {
      inputs: [
        ...(d.light ? [port(n.id, LIGHT_HANDLE, false)] : []),
        ...d.inputs.map((r, i) => port(n.id, `in:${i}`, r.as === 'DSVRead')),
        ...d.outputs.flatMap((r, i) => (r.through ? [port(n.id, `thru:${i}`, true)] : [])),
      ],
      outputs: [...d.outputs.map((_, i) => port(n.id, `out:${i}`, true)), ...d.inputs.flatMap((r, i) => (r.as === 'DSVRead' ? [port(n.id, `hold:${i}`, true)] : []))],
    };
  };

  // グループに入るメッシュの〇: 作った〇と、どの〇からもつながっていない (か、別にメッシュがつながっている) 描画ノードの既定の〇
  const drawNodes = (name: string) => model.nodes.filter((n) => groups[name].includes(n.id) && n.data.kind === 'pass' && !!n.data.layer && isSelectableLayer(n.data.layer));
  const meshRows = (name: string): { row: GroupPort; id: string; to: string[] }[] => {
    const made = meshPorts[name] ?? [];
    const count = (own: M[]) => own.reduce((a, e) => a + (e.items?.length ?? 1), 0);
    const rows = made.map((p) => {
      const own = meshEdges.filter((e) => e.port === p.id);
      return { row: { handle: `${portNode(p.id)}|${MESH_HANDLE}`, label: p.name, owner: p.to.map(nameOf).join(', ') || '未接続', kind: 'mesh' as const, count: count(own.filter((e) => e.target === p.to[0])) }, id: p.id, to: p.to };
    });
    for (const n of drawNodes(name)) {
      const own = meshEdges.filter((e) => !e.port && e.target === n.id);
      if (own.length === 0 && made.some((p) => p.to.includes(n.id))) continue;
      rows.push({ row: { ...port(n.id, MESH_HANDLE, false), kind: 'mesh', count: count(own) }, id: '', to: [n.id] });
    }
    return rows;
  };

  if (current && groups[current]) {
    const inside = new Set(groups[current]);
    const [gin, gout] = [gateId('in', current), gateId('out', current)];
    const ports: Record<'in' | 'out', GroupPort[]> = { in: [], out: [] };
    const edges: ModelEdge[] = [];
    // メッシュは入口の〇から入る。既定の〇は、メッシュが来るまでは点線
    for (const { row, id, to } of meshRows(current)) {
      const idle = !row.count;
      ports.in.push(idle ? { ...row, open: true } : row);
      for (const t of to) edges.push({ id: idle && !id ? `open:in:${row.handle}` : portEdgeId(id, t), source: gin, sourceHandle: row.handle, target: t, targetHandle: MESH_HANDLE, label: '', write: false, kind: idle && !id ? 'open' : 'mesh' });
    }
    if (drawNodes(current).length > 0) ports.in.push({ handle: `${NEW_PORT}|${MESH_HANDLE}`, label: '＋ Mesh', owner: '', kind: 'mesh', add: true });
    for (const e of model.edges) {
      const [s, t] = [inside.has(e.source), inside.has(e.target)];
      if (s && t) edges.push(e);
      else if (t) {
        const p = port(e.source, e.sourceHandle, e.write);
        add(ports.in, p);
        edges.push({ ...e, source: gin, sourceHandle: p.handle });
      } else if (s) {
        const p = port(e.target, e.targetHandle, e.write);
        add(ports.out, p);
        edges.push({ ...e, target: gout, targetHandle: p.handle });
      }
    }
    // まだつながっていない〇も出入り口に並べ、点線で結ぶ
    const used = new Set(model.edges.flatMap((e) => [`${e.source}|${e.sourceHandle}`, `${e.target}|${e.targetHandle}`]));
    const hint = (side: 'in' | 'out', node: string, p: GroupPort) => {
      if (used.has(p.handle)) return;
      add(ports[side], { ...p, open: true });
      const inner = p.handle.slice(node.length + 1);
      const ends = side === 'in' ? { source: gin, sourceHandle: p.handle, target: node, targetHandle: inner } : { source: node, sourceHandle: inner, target: gout, targetHandle: p.handle };
      edges.push({ id: `open:${side}:${p.handle}`, ...ends, label: '', write: false, kind: 'open' });
    };
    for (const n of model.nodes) {
      if (!inside.has(n.id)) continue;
      const p = portsOf(n);
      p.inputs.forEach((x) => hint('in', n.id, x));
      p.outputs.forEach((x) => hint('out', n.id, x));
    }
    const gate = (side: 'in' | 'out'): GroupViewNode => ({ id: gateId(side, current), data: { kind: 'gate', side, ports: ports[side] }, width: GATE_WIDTH, height: 34 + Math.max(1, ports[side].length) * 22 });
    return {
      nodes: [gate('in'), ...model.nodes.filter((n) => inside.has(n.id)), gate('out')],
      edges,
      meshEdges: [],
      meshHandle: () => MESH_HANDLE,
      showMesh: () => false, // 入口の〇で表す
    };
  }

  const owner = new Map<string, string>();
  for (const [name, members] of Object.entries(groups)) for (const id of members) owner.set(id, name);
  const nodes: GroupViewNode[] = model.nodes.filter((n) => !owner.has(n.id));
  for (const [name, members] of Object.entries(groups)) {
    const own = model.nodes.filter((n) => owner.get(n.id) === name);
    if (own.length === 0) continue;
    const inputs: GroupPort[] = meshRows(name).map((r) => r.row);
    const outputs: GroupPort[] = [];
    const into = model.edges.filter((e) => owner.get(e.target) === name);
    const from = model.edges.filter((e) => owner.get(e.source) === name);
    for (const n of own) {
      const fed = (h: string) => into.some((e) => e.target === n.id && `${n.id}|${e.targetHandle}` === h && owner.get(e.source) === name);
      const taken = (h: string) => {
        const users = from.filter((e) => e.source === n.id && `${n.id}|${e.sourceHandle}` === h);
        return users.length > 0 && users.every((e) => owner.get(e.target) === name);
      };
      const own = portsOf(n);
      own.inputs.forEach((p) => !fed(p.handle) && add(inputs, p));
      own.outputs.forEach((p) => !taken(p.handle) && add(outputs, p));
      // ふだんは出さない〇 (定数やリソース) も、外とつながっていれば出す
      for (const e of into) if (e.target === n.id && owner.get(e.source) !== name) add(inputs, port(n.id, e.targetHandle, e.write));
      for (const e of from) if (e.source === n.id && owner.get(e.target) !== name) add(outputs, port(n.id, e.sourceHandle, e.write));
    }
    nodes.push({ id: groupId(name), data: { kind: 'group', name, members, inputs, outputs }, width: GROUP_WIDTH, height: 56 + 22 * Math.max(inputs.length, outputs.length) });
  }
  const edges: ModelEdge[] = [];
  for (const e of model.edges) {
    const [s, t] = [owner.get(e.source), owner.get(e.target)];
    if (s !== undefined && s === t) continue;
    edges.push({
      ...e,
      ...(s !== undefined ? { source: groupId(s), sourceHandle: `${e.source}|${e.sourceHandle}` } : {}),
      ...(t !== undefined ? { target: groupId(t), targetHandle: `${e.target}|${e.targetHandle}` } : {}),
    });
  }
  // 同じ〇を通る線は、中でつながるノードの数によらず 1 本にまとめる
  const lines = new Map<string, { edge: M; handle: string }>();
  for (const e of meshEdges) {
    const name = owner.get(e.target);
    if (name === undefined) lines.set(e.id, { edge: e, handle: MESH_HANDLE });
    else if (!e.port) lines.set(e.id, { edge: { ...e, target: groupId(name) }, handle: `${e.target}|${MESH_HANDLE}` });
    else {
      const id = `mp:${JSON.stringify([e.source, e.sourceHandle, e.port])}`;
      const same = lines.get(id);
      if (same) same.edge = { ...same.edge, items: [...(same.edge.items ?? []), ...(e.items ?? [])] };
      else lines.set(id, { edge: { ...e, id, target: groupId(name) }, handle: `${portNode(e.port)}|${MESH_HANDLE}` });
    }
  }
  return {
    nodes,
    edges,
    meshEdges: [...lines.values()].map((l) => l.edge),
    meshHandle: (e) => lines.get(e.id)?.handle ?? MESH_HANDLE,
    showMesh: () => true,
  };
}

// 見えているノードの位置。own = すべてのノードの位置。グループは中の左上、出入り口は中のノードの左右
export function groupPositions(nodes: GroupViewNode[], own: Record<string, XY>, saved: Record<string, XY>, sizes: Map<string, { width: number; height: number }>): Record<string, XY> {
  const out: Record<string, XY> = {};
  const plain = nodes.filter((n) => own[n.id]);
  for (const n of plain) out[n.id] = own[n.id];
  const bounds = (ids: string[]) => {
    const at = ids.filter((id) => own[id]).map((id) => ({ p: own[id], w: sizes.get(id)?.width ?? 0 }));
    return at.length === 0 ? null : { x: Math.min(...at.map((a) => a.p[0])), y: Math.min(...at.map((a) => a.p[1])), r: Math.max(...at.map((a) => a.p[0] + a.w)) };
  };
  for (const n of nodes) {
    if (out[n.id]) continue;
    const b = bounds(n.data.kind === 'group' ? n.data.members : plain.map((x) => x.id));
    out[n.id] = saved[n.id] ?? (!b ? [0, 0] : n.data.kind === 'gate' ? [n.data.side === 'in' ? b.x - n.width - 110 : b.r + 110, b.y] : [b.x, b.y]);
  }
  return out;
}
