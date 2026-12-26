// ============================================================
//  ノードエディター: 流れの先頭の View (2026-12-27)
//
//  色や深度の流れは、最初に書くパスから始まる。その前に、描く先のテクスチャを並べた View のノードを必ず出す。
//  グラフから作るだけで、保存するのは位置だけ (id は先頭のテクスチャの名前なので、先頭のパスが変わっても位置は残る)。
//    線の id は v:<先頭のパス>:<出力の番号>。必ずどれかのパスへつながるので、切れない。
//    別のパスの受け取る〇へつなぐと、そのパスが先頭になる (flow.ts の connectHead)
// ============================================================
import type { JsonObject } from '../bridge/protocol';
import { asObject } from '../state/graph';
import { deriveFlow, portKey } from './flow';
import { sizeText, type ModelEdge, type ModelNode, type XY } from './model';

export interface ViewRow {
  pass: string; // 最初に書くパスと、出力の番号
  index: number;
  name: string;
  res: string;
  format: string;
  size: string;
}
export interface ViewNodeData extends Record<string, unknown> {
  kind: 'view';
  rows: ViewRow[]; // 右の〇は out:<行の番号>
}

export const VIEW_WIDTH = 260;
export const isViewId = (id: string) => id.startsWith('view:');
const isViewEdge = (id: string) => id.startsWith('v:');
export const cuttable = (ids: string[]) => ids.filter((id) => !isViewEdge(id));

// モデルに、流れの先頭ごとの View と線を足す
export function withViews(model: { nodes: ModelNode[]; edges: ModelEdge[] }, graph: JsonObject): { nodes: ModelNode[]; edges: ModelEdge[] } {
  const links = deriveFlow(graph).links;
  const resources = asObject(graph.resources);
  const nodes: ModelNode[] = [];
  const edges: ModelEdge[] = [];
  const taken = new Set<string>();
  for (const n of model.nodes) {
    const d = n.data;
    if (d.kind !== 'pass') continue;
    const rows = d.outputs
      .filter((r) => r.through && r.res && !links.has(portKey('out', r.index, d.name)))
      .map((r): ViewRow => {
        const desc = asObject(resources[r.res]);
        return { pass: d.name, index: r.index, name: r.name || r.res, res: r.res, format: r.res === '$backbuffer' ? '画面' : String(desc.format ?? ''), size: sizeText(desc) };
      });
    if (rows.length === 0) continue;
    const first = `view:${rows[0].res}`;
    const id = taken.has(first) ? `${first}@${d.name}` : first;
    taken.add(id);
    nodes.push({ id, data: { kind: 'view', rows }, width: VIEW_WIDTH, height: 40 + rows.length * 22 });
    rows.forEach((r, i) => edges.push({ id: `v:${d.name}:${r.index}`, source: id, sourceHandle: `out:${i}`, target: n.id, targetHandle: `thru:${r.index}`, label: '', write: true, res: r.res }));
  }
  return { nodes: [...model.nodes, ...nodes], edges: [...model.edges, ...edges] };
}

// 位置を決めていない View は、つながる先のすぐ上に置く (ほかのノードがあれば、その上まで上げる)
export function viewPositions(nodes: { id: string; width: number; height: number }[], edges: { source: string; target: string }[], saved: Record<string, XY>, at: Record<string, XY>): Record<string, XY> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: Record<string, XY> = {};
  const placed = nodes.filter((n) => !isViewId(n.id) && at[n.id]).map((n) => ({ p: at[n.id], w: n.width, h: n.height }));
  for (const n of nodes) {
    if (!isViewId(n.id)) continue;
    const target = byId.get(edges.find((e) => e.source === n.id)?.target ?? '');
    const to = target && at[target.id];
    let p: XY = saved[n.id] ?? (to ? [to[0] + (target.width - n.width) / 2, to[1] - n.height - 80] : [0, 0]);
    for (let i = 0; !saved[n.id] && i < 100; ++i) {
      const hit = placed.find((x) => x.p[0] < p[0] + n.width && p[0] < x.p[0] + x.w && x.p[1] < p[1] + n.height + 30 && p[1] < x.p[1] + x.h + 30);
      if (!hit) break;
      p = [p[0], hit.p[1] - n.height - 40];
    }
    out[n.id] = p;
    placed.push({ p, w: n.width, h: n.height });
  }
  return out;
}
