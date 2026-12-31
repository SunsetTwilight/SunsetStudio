// ============================================================
//  ノードエディターのモデル: グラフの JSON ⇔ ノードと線、編集の関数
//
//  ノード
//    pass:<名前>  パス。左に入力 (in:<番号>、新しい入力は in:new)、右に出力 (out:<番号>、out:new)
//    res:<名前>   リソース。左 (in) に書くパス、右 (out) から読むパスがつながる。$ で始まるものはインポート
//    mesh:<id>    シーンのメッシュ (meshes.ts。グラフには位置だけを持つ)
//  線
//    r:<パス>:<番号>  パスの入力が受け取る線 (前に書いたパスの出力か、画像などのリソースのノードから)
//    t:<パス>:<番号>  色 / 深度の出力の左の〇 (thru:<番号>) が受け取る線 (前の結果に重ねる。flow.ts)
//    w:<パス>:<番号>  最後に書くパスの出力 → $ のリソース (画面)
//  パスが書くリソースはノードに出さず、線の上に名前を出す (線を選ぶとインスペクターに出る)
//  ノードの位置はグラフの JSON の editor.nodes に { "pass:GBuffer": [x, y] } の形で持つ (エンジンは保つだけ)。
//  入力 / 出力は定義名 (name) を持ち、リソース (res) は省略できる (未接続)。未接続の入力 (SRV / UAV) は 0 を読み、
//  未接続の出力はエンジンがパス専用のテクスチャ "<パス>.<定義名>" を作って書く。
//  入力 / 出力 (〇) はシェーダーで決まる (エディターの graph.set / graph.syncPorts がシェーダーの宣言から足す)。
//  線やリソースを消しても〇は残し、未接続にする (Copy のコピー元 / 先など未接続にできないものは、エンジンがそのパスを飛ばす)
//
//  編集の関数はすべて、グラフの JSON を受け取って新しい JSON を返す (元は変えない)。
//  送るのは state/graph.ts の applyGraph (graph.set) なので、元に戻す / やり直すもそのまま効く。
// ============================================================
import dagre from '@dagrejs/dagre';
import type { JsonObject, JsonValue, NodeResourceVar, PortTypes } from '../bridge/protocol';
import { dropImages, imageOf, isWritten, renameImage, type ResourceImage } from './images';
import { builtinId, constId, linkedSampler, removeSources, samplerId, savedNodes, sourceLabel, type SourceNodeData } from './sources';
import { moveStateLinks, stateId, stateKindOf, stateRows, type StateRow } from './states';
import { asArray, asObject, passesOf } from '../state/graph';
import { renameMember } from './groups';
import type { LightNodeData, LightUse } from './lights';
import { renameViewRes, type ViewNodeData } from './views';
import { canPassThrough, connectFlow, connectToResource, cutFlow, deriveFlow, dropUnused, parsePort, portKey, type TypeOf } from './flow';
import { msg, tr } from '../i18n';

export type XY = [number, number];

export interface RefInfo {
  index: number;
  name: string; // 定義名 (空ならエディターが既定の名前を入れる前)
  res: string; // 空 = 未接続
  as: string;
  load?: string;
  bind?: string; // "p1:o2"
  through?: boolean; // 左の〇で前の結果を受け取れる出力
  used?: boolean; // 結果をだれかが受け取っている (出力)
}

export interface PassNodeData extends Record<string, unknown> {
  kind: 'pass';
  name: string;
  type: string;
  pipeline: string;
  enabled: boolean;
  layer?: string; // メッシュを描くパス (drawList) の描画レイヤー
  inputs: RefInfo[];
  outputs: RefInfo[];
  constants: ConstRow[];
  samplers: SamplerRow[];
  states: StateRow[]; // 深度の設定と重ね方
  light?: LightUse; // Light の〇 (lights.ts の withLights が入れる)
  lights?: number; // 照らすライトの数
}

// 定数 (cbuffer) の〇。source はつないだ相手 (frame / lights / object / const:<名前> / zero = 未接続)
export interface ConstRow {
  index: number;
  name: string;
  source: string;
  missing?: string;
}
// サンプラーの〇。link はサンプラーのノードの名前 (空 = 未接続)
export interface SamplerRow {
  register: string;
  name: string;
  link: string;
  text: string;
}

export interface ResourceNodeData extends Record<string, unknown> {
  kind: 'resource';
  name: string;
  imported: boolean;
  format: string;
  size: string;
  resKind: string;
  image?: ResourceImage; // 指定した画像
  canPick: boolean; // ノードの上で画像を選べる (画像か、どのパスも書いていないテクスチャ)
}

export const PASS_WIDTH = 300;
export const RES_WIDTH = 190;
export const ROW_HEIGHT = 22;

export function passNodeHeight(d: { inputs: unknown[]; outputs: unknown[]; layer?: string; constants?: unknown[]; samplers?: unknown[]; states?: unknown[] }) {
  return 52 + ROW_HEIGHT * (d.inputs.length + d.outputs.length + (d.constants?.length ?? 0) + (d.samplers?.length ?? 0) + (d.states?.length ?? 0) + (d.layer ? 2 : 1));
}
export const RES_HEIGHT = 58;
export const PICK_HEIGHT = 28; // 画像を選ぶ行
export const THUMB_HEIGHT = 70;

export const passId = (name: string) => `pass:${name}`;
export const resId = (name: string) => `res:${name}`;

export function parseNodeId(id: string): { kind: 'pass' | 'resource'; name: string } | null {
  if (id.startsWith('pass:')) return { kind: 'pass', name: id.slice(5) };
  if (id.startsWith('res:')) return { kind: 'resource', name: id.slice(4) };
  return null;
}

function bindText(v: JsonValue | undefined): string | undefined {
  const b = asObject(v);
  if (b.param === undefined) return undefined;
  return `p${String(b.param)}:${String(b.offset ?? 0)}`;
}

function refsOf(pass: JsonObject, key: 'inputs' | 'outputs'): RefInfo[] {
  return asArray(pass[key]).map((v, index) => {
    const r = asObject(v);
    return {
      index,
      name: String(r.name ?? ''),
      res: String(r.res ?? ''),
      as: String(r.as ?? ''),
      load: r.load === undefined ? undefined : String(r.load),
      bind: bindText(r.bind),
    };
  });
}

export function sizeText(r: JsonObject): string {
  const s = asObject(r.size);
  if (s.relative !== undefined) return `×${String(s.relative)}`;
  if (s.width !== undefined) return `${String(s.width)}×${String(s.height)}`;
  if (r.bytes !== undefined) return `${String(r.bytes)} B`;
  return '';
}

// 定義名を書けない / 未接続にできない使い方 (未接続にできるのは、入力の SRV / UAV と、出力の RTV / UAV / DSV)
export function canDisconnect(as: string, output: boolean): boolean {
  return output ? as.startsWith('RTV') || as === 'UAV' || as === 'DSV' : as === 'SRV' || as === 'UAV';
}

// 未接続の出力の書き先 (エンジンの Compiler の generatePortResources と同じ決まり)。接続していれば null
export function generatedTexture(passName: string, ref: JsonObject, index: number): { resource: string; format: string } | null {
  if (typeof ref.res === 'string' && ref.res !== '') return null;
  const as = String(ref.as ?? '');
  if (!canDisconnect(as, true)) return null;
  const name = typeof ref.name === 'string' && ref.name ? ref.name : `out${index}`;
  const format = typeof ref.format === 'string' && ref.format ? ref.format : as === 'DSV' ? 'D32_Float' : 'R16G16B16A16_Float';
  return { resource: `${passName}.${name}`, format };
}

// ---- ノードの結果を表示する (右クリックのメニュー) ----
export interface PreviewTarget {
  resource: string;
  format: string;
  role: 'resource' | 'output' | 'input';
  after?: string; // このパスのあとの時点の内容 (あとのパスが同じテクスチャに重ねて描くため)
  group?: string; // グループの結果として表示する
}

// ノードの結果として表示できるテクスチャ。リソースならそれ自身、パスなら出力 (書いたもの) と入力。
// 出力は、そのパスを描いた時点の内容 (画面へ直接描くパスも表示できる)。ほかのインポート ($...) とバッファは表示できないので除く
export function previewTargets(graph: JsonObject, nodeId: string): PreviewTarget[] {
  const n = parseNodeId(nodeId);
  if (!n) return [];
  const resources = asObject(graph.resources);
  const textureOf = (name: string): string | null => {
    if (name.startsWith('$')) return null;
    const r = asObject(resources[name]);
    if (resources[name] === undefined || String(r.kind ?? 'texture') !== 'texture') return null;
    return String(r.format ?? '');
  };
  if (n.kind === 'resource') {
    const f = textureOf(n.name);
    return f === null ? [] : [{ resource: n.name, format: f, role: 'resource' }];
  }
  const pass = passesOf(graph).find((p) => String(p.name ?? '') === n.name);
  if (!pass) return [];
  const out: PreviewTarget[] = [];
  const seen = new Set<string>();
  // 未接続の出力: エンジンが作るパス専用のテクスチャ
  for (const r of refsOf(pass, 'outputs')) {
    const g = generatedTexture(n.name, asObject(asArray(pass.outputs)[r.index]), r.index);
    if (g) {
      seen.add(g.resource);
      out.push({ resource: g.resource, format: g.format, role: 'output' }); // そのパスしか書かないので、時点は要らない
    }
  }
  for (const [key, role] of [['outputs', 'output'], ['inputs', 'input']] as const)
    for (const r of refsOf(pass, key)) {
      const f = role === 'output' && r.res === '$backbuffer' ? 'B8G8R8A8_Unorm' : textureOf(r.res);
      if (f === null || seen.has(r.res)) continue;
      seen.add(r.res);
      out.push({ resource: r.res, format: f, role, ...(role === 'output' ? { after: n.name } : {}) });
    }
  return out;
}

// ---- グラフ → ノードと線 (位置はまだ付けない) ----
export interface ModelNode {
  id: string;
  data: PassNodeData | ResourceNodeData | SourceNodeData | ViewNodeData | LightNodeData;
  width: number;
  height: number;
}
export interface ModelEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
  label: string;
  write: boolean;
  kind?: 'const' | 'sampler' | 'state' | 'mesh' | 'light' | 'open'; // open = グループの出入り口と未接続の〇を結ぶ点線 (つながりではない。groups.ts)
  res?: string; // 線を流れるリソース
  idle?: boolean; // 今は効かない線 (非表示のライトなど)
}

// ports: シェーダーから読んだ定数とサンプラーの〇 (graph.portTypes)。builtins: frame / lights / object もノードと線で出す
export function buildModel(graph: JsonObject, ports: PortTypes | null = null, builtins = false): { nodes: ModelNode[]; edges: ModelEdge[] } {
  const nodes: ModelNode[] = [];
  const edges: ModelEdge[] = [];
  const resources = asObject(graph.resources);
  const resourceNames = new Set(Object.keys(resources));

  // インポート ($...) は参照から集める
  for (const p of passesOf(graph))
    for (const key of ['inputs', 'outputs'] as const)
      for (const r of refsOf(p, key)) if (r.res.startsWith('$')) resourceNames.add(r.res);
  resourceNames.add('$backbuffer'); // 画面。線をすべて切っても残す

  // パスが書くリソースは線で表す。書く前に読んでいるものがあれば、つながりが分かるようにノードも出す
  const flow = deriveFlow(graph);
  const shown = new Set([...resourceNames].filter((n) => n.startsWith('$') || !flow.last.has(n)));
  for (const p of passesOf(graph))
    for (const r of refsOf(p, 'inputs')) if (resourceNames.has(r.res) && !flow.links.has(portKey('in', r.index, String(p.name ?? '')))) shown.add(r.res);
  const used = new Set([...flow.links.values(), ...[...flow.last].filter(([res]) => res.startsWith('$')).map(([, key]) => key)]);

  for (const name of shown) {
    const r = asObject(resources[name]);
    const imported = name.startsWith('$');
    const image = imageOf(graph, name);
    const canPick = !!image || (!imported && String(r.kind ?? 'texture') === 'texture' && !isWritten(graph, name));
    nodes.push({
      id: resId(name),
      data: {
        kind: 'resource',
        name,
        imported,
        format: image ? (image.srgb ? tr('imageSrgb') : tr('imageLinear')) : imported ? (name === '$backbuffer' ? tr('screen') : tr('imported2')) : String(r.format ?? ''),
        size: imported || image ? '' : sizeText(r),
        resKind: image ? 'image' : imported ? 'imported' : String(r.kind ?? 'texture'),
        image,
        canPick,
      },
      width: RES_WIDTH,
      height: RES_HEIGHT + (canPick ? PICK_HEIGHT : 0) + (image ? THUMB_HEIGHT : 0),
    });
  }

  for (const p of passesOf(graph)) {
    const name = String(p.name ?? '');
    const data: PassNodeData = {
      kind: 'pass',
      name,
      type: String(p.type ?? 'Raster'),
      pipeline: String(p.pipeline ?? ''),
      enabled: p.enabled !== false,
      layer: String(asObject(asObject(p.content).drawList).layer ?? '') || undefined,
      inputs: refsOf(p, 'inputs'),
      outputs: refsOf(p, 'outputs').map((r) => ({ ...r, through: canPassThrough(r.as), used: used.has(portKey('out', r.index, name)) })),
      constants: asArray(p.constants).map((v, index) => {
        const port = ports?.passes[name]?.constants.find((c) => c.index === index);
        const source = String(asObject(v).source ?? '');
        return { index, name: port?.name ?? source, source, missing: port?.missing };
      }),
      samplers: (ports?.passes[name]?.samplers ?? []).map((s) => ({
        register: s.register,
        name: s.name,
        link: linkedSampler(graph, name, s.register),
        text: [(s.filter ?? '').replace(/^Comparison/, '').replace('MinMagMip', ''), s.address ?? ''].filter(Boolean).join(' / '),
      })),
      states: stateRows(graph, p, ports?.passes[name]?.state),
    };
    for (const c of data.constants) {
      const custom = /^const:(.*?)(@b\d+)?$/.exec(c.source)?.[1];
      if (custom === undefined && (!builtins || c.source === 'zero' || c.source === 'inline')) continue;
      const source = custom !== undefined ? constId(custom) : builtinId(c.source);
      if (custom === undefined && !nodes.some((n) => n.id === source))
        nodes.push({ id: source, data: { kind: 'builtin', name: c.source, label: sourceLabel(c.source) }, width: 130, height: 34 });
      edges.push({ id: `c:${name}:${c.index}`, source, sourceHandle: 'out', target: passId(name), targetHandle: `const:${c.index}`, label: '', write: false, kind: 'const' });
    }
    for (const s of data.samplers)
      if (s.link) edges.push({ id: `s:${name}:${s.register}`, source: samplerId(s.link), sourceHandle: 'out', target: passId(name), targetHandle: `samp:${s.register}`, label: '', write: false, kind: 'sampler' });
    for (const s of data.states)
      if (s.link) edges.push({ id: `d:${name}:${s.port}`, source: stateId(stateKindOf(s.port), s.link), sourceHandle: 'out', target: passId(name), targetHandle: `state:${s.port}`, label: '', write: false, kind: 'state' });
    nodes.push({ id: passId(name), data, width: PASS_WIDTH, height: passNodeHeight(data) });
    // 受け取る線: 渡すパスの〇から。だれも書いていないリソース (画像など) はそのノードから
    const receive = (id: string, r: RefInfo, side: 'in' | 'out', targetHandle: string) => {
      const from = flow.links.get(portKey(side, r.index, name));
      const src = from ? parsePort(from) : null;
      if (!src && (side === 'out' || !shown.has(r.res))) return;
      edges.push({
        id,
        source: src ? passId(src.pass) : resId(r.res),
        sourceHandle: src ? `${src.side === 'out' ? 'out' : 'hold'}:${src.index}` : 'out',
        target: passId(name),
        targetHandle,
        label: r.res,
        write: side === 'out' || r.as === 'DSVRead',
        res: r.res,
      });
    };
    for (const r of data.inputs) receive(`r:${name}:${r.index}`, r, 'in', `in:${r.index}`);
    for (const r of data.outputs) {
      receive(`t:${name}:${r.index}`, r, 'out', `thru:${r.index}`);
      if (r.res.startsWith('$') && flow.last.get(r.res) === portKey('out', r.index, name))
        edges.push({ id: `w:${name}:${r.index}`, source: passId(name), sourceHandle: `out:${r.index}`, target: resId(r.res), targetHandle: 'in', label: '', write: true, res: r.res });
    }
  }
  for (const n of savedNodes(graph, (ports?.constants ?? {}) as Record<string, NodeResourceVar[]>)) nodes.push(n);
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
}

// ---- 位置 ----
export function savedPositions(graph: JsonObject): Record<string, XY> {
  const nodes = asObject(asObject(graph.editor).nodes);
  const out: Record<string, XY> = {};
  for (const [id, v] of Object.entries(nodes)) {
    const a = asArray(v);
    if (a.length === 2 && typeof a[0] === 'number' && typeof a[1] === 'number') out[id] = [a[0], a[1]];
  }
  return out;
}

// 作り直すノードの位置。グラフの位置 (saved) が前に反映したもの (last) から変わったときだけ動かし、それ以外は画面の位置を保つ。
// ドラッグ中のノードは動かさない
export function placeNode(shown: { position: { x: number; y: number }; dragging?: boolean } | undefined, last: XY | undefined, saved: XY | undefined): { x: number; y: number } {
  const same = !!last && !!saved && last[0] === saved[0] && last[1] === saved[1];
  if (shown && (shown.dragging || same)) return shown.position;
  return { x: saved?.[0] ?? 0, y: saved?.[1] ?? 0 };
}

export function withPositions(graph: JsonObject, positions: Record<string, XY>): JsonObject {
  const editor = asObject(graph.editor);
  const nodes: JsonObject = {};
  for (const [id, [x, y]] of Object.entries(positions)) nodes[id] = [Math.round(x), Math.round(y)];
  return { ...graph, editor: { ...editor, nodes } };
}

// dagre で左 → 右に並べる。keep にある位置は保つ (only = 位置のないノードだけを並べる)
export function autoLayout(model: { nodes: { id: string; width: number; height: number }[]; edges: { source: string; target: string }[] }, keep: Record<string, XY> = {}, onlyMissing = false): Record<string, XY> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 28, ranksep: 110, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of model.nodes) g.setNode(n.id, { width: n.width, height: n.height });
  for (const e of model.edges) g.setEdge(e.source, e.target);
  dagre.layout(g);
  const out: Record<string, XY> = {};
  for (const n of model.nodes) {
    if (onlyMissing && keep[n.id]) {
      out[n.id] = keep[n.id];
      continue;
    }
    const p = g.node(n.id);
    out[n.id] = [p.x - n.width / 2, p.y - n.height / 2];
  }
  return out;
}

// ---- 編集 ----
function setPasses(graph: JsonObject, passes: JsonObject[]): JsonObject {
  return { ...graph, passes };
}

function isDepthFormat(f: string) {
  return f.startsWith('D');
}

function formatOf(graph: JsonObject, res: string): string {
  return String(asObject(asObject(graph.resources)[res]).format ?? '');
}

// 入力の bind の既定: 今ある SRV / UAV の bind のうち一番多い param の、次の offset
function nextBind(pass: JsonObject): JsonObject {
  const counts = new Map<number, number>();
  const maxOffset = new Map<number, number>();
  for (const key of ['inputs', 'outputs'])
    for (const v of asArray(pass[key])) {
      const b = asObject(asObject(v).bind);
      if (typeof b.param !== 'number') continue;
      counts.set(b.param, (counts.get(b.param) ?? 0) + 1);
      maxOffset.set(b.param, Math.max(maxOffset.get(b.param) ?? -1, Number(b.offset ?? 0)));
    }
  let param = 0;
  let best = -1;
  for (const [p, c] of counts) if (c > best) [param, best] = [p, c];
  return { param, offset: (maxOffset.get(param) ?? -1) + 1 };
}

// 出力の使い方の既定: 深度なら DSV (まだなければ)、それ以外は空いている RTV
function nextOutputAs(pass: JsonObject, format: string): string {
  const used = new Set(asArray(pass.outputs).map((v) => String(asObject(v).as ?? '')));
  if (pass.type === 'Compute') return 'UAV';
  if (pass.type === 'Copy') return 'CopyDst';
  if (isDepthFormat(format) && !used.has('DSV')) return 'DSV';
  for (let i = 0; i < 8; ++i) if (!used.has(`RTV${i}`)) return `RTV${i}`;
  return 'RTV0';
}

// 入力 / 出力にリソースをつなぐ。format (未接続のときに作るテクスチャのフォーマット) は外し、リソースのフォーマットにする
export function connected(ref: JsonObject, res: string): JsonObject {
  const { format: _format, ...rest } = ref;
  void _format;
  return { ...rest, res };
}

export function disconnected(ref: JsonValue): JsonObject {
  const { res: _res, ...rest } = asObject(ref);
  void _res;
  return rest;
}

export type ConnectResult = { graph: JsonObject; label: string } | { error: string };

// source (ノードとハンドル) → target をつなぐ。パスの〇 → パスの〇 / 画面、リソース → パスの入力
export function connect(graph: JsonObject, source: string, sourceHandle: string, target: string, targetHandle: string, typeOf?: TypeOf): ConnectResult {
  const s = parseNodeId(source);
  const t = parseNodeId(target);
  if (!s || !t || (s.kind === 'resource' && t.kind === 'resource')) return { error: tr('resourceToResource') };
  if (s.kind === 'pass' && t.kind === 'pass') return connectFlow(graph, s.name, sourceHandle, t.name, targetHandle, typeOf);
  if (s.kind === 'resource' && targetHandle.startsWith('thru:')) return { error: tr('cannotDrawOnImage') };

  if (s.kind === 'resource' && t.kind === 'pass') {
    // 読む: リソース → パスの入力
    const res = s.name;
    const next = passesOf(graph).map((p) => {
      if (p.name !== t.name) return p;
      const inputs = asArray(p.inputs).map(asObject);
      if (targetHandle.startsWith('in:') && targetHandle !== 'in:new') {
        const i = Number(targetHandle.slice(3));
        return { ...p, inputs: inputs.map((r, k) => (k === i ? connected(r, res) : r)) };
      }
      const as = p.type === 'Copy' ? 'CopySrc' : 'SRV';
      const ref: JsonObject = { res, as };
      if (as === 'SRV') ref.bind = nextBind(p);
      return { ...p, inputs: [...inputs, ref] };
    });
    return { graph: setPasses(graph, next), label: msg('inputLabel', res, t.name) };
  }

  // 書く: パスの出力 → リソース
  const res = t.name;
  const pass = s.name;
  if (sourceHandle !== 'out:new') return connectToResource(graph, pass, sourceHandle, res, typeOf);
  const next = passesOf(graph).map((p) => {
    if (p.name !== pass) return p;
    const outputs = asArray(p.outputs).map(asObject);
    const as = nextOutputAs(p, formatOf(graph, res));
    const ref: JsonObject = { res, as };
    if (as.startsWith('RTV') || as === 'DSV') ref.load = 'auto'; // 最初に書くパスなら消し、あとのパスなら重ねる
    if (as === 'UAV') ref.bind = nextBind(p);
    return { ...p, outputs: [...outputs, ref] };
  });
  return { graph: setPasses(graph, next), label: msg('outputLabel', pass, res) };
}

// 線を消す。入力 / 出力 (ノードの〇) は残して未接続にする
export function removeEdges(graph: JsonObject, edgeIds: string[], typeOf?: TypeOf): JsonObject {
  return cutFlow(removeSources(graph, edgeIds, []), edgeIds, typeOf);
}

// ノードを消す。パスは after の参照も消す。リソースを読み書きしていた入力 / 出力は、〇を残して未接続にする
export function removeNodes(graph0: JsonObject, nodeIds: string[]): JsonObject {
  const graph = removeSources(graph0, [], nodeIds);
  const passes = new Set<string>();
  const resources = new Set<string>();
  for (const id of nodeIds) {
    const n = parseNodeId(id);
    if (n?.kind === 'pass') passes.add(n.name);
    if (n?.kind === 'resource') resources.add(n.name);
  }
  const cutRef = (v: JsonValue) => (resources.has(String(asObject(v).res ?? '')) ? disconnected(v) : v);
  const nextPasses = passesOf(graph)
    .filter((p) => !passes.has(String(p.name)))
    .map((p) => ({
      ...p,
      inputs: asArray(p.inputs).map(cutRef),
      outputs: asArray(p.outputs).map(cutRef),
      ...(p.after ? { after: asArray(p.after).filter((a) => !passes.has(String(a))) } : {}),
    }));
  const res = { ...asObject(graph.resources) };
  for (const r of resources) delete res[r];
  const positions = savedPositions(graph);
  for (const id of nodeIds) delete positions[id];
  return withPositions(dropUnused(graph, dropImages({ ...graph, resources: res, passes: nextPasses }, resources)), positions);
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; ++i) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

export type PassKind = 'Raster' | 'Compute' | 'Copy';

// Raster のパスは、出力がないとコンパイルできないので、新しいテクスチャ (<名前>Out) を RTV0 で書く出力も作る (右に置く)
export function addPass(graph: JsonObject, kind: PassKind, pipeline: string, at: XY): { graph: JsonObject; name: string } {
  const name = uniqueName(kind === 'Raster' ? 'Pass' : kind, new Set(passesOf(graph).map((p) => String(p.name))));
  const pass: JsonObject = { name, type: kind };
  if (kind !== 'Copy') pass.pipeline = pipeline;
  if (kind === 'Raster') pass.content = { fullscreen: true };
  if (kind === 'Compute') pass.content = { dispatch: [1, 1, 1] };
  const positions = { ...savedPositions(graph), [passId(name)]: at };
  let g = withPositions(setPasses(graph, [...passesOf(graph), pass]), positions);
  if (kind === 'Raster') {
    const r = addOutput(g, name, [at[0] + PASS_WIDTH + 60, at[1]]);
    if (!('error' in r)) g = r.graph;
  }
  return { graph: g, name };
}

// ---- 描画ノード (メッシュを描く drawList のパス) ----
// 名前 (= レイヤー名) と、作るシェーダー / パイプラインのファイル。パスの名前とファイルが重ならないものを選ぶ
export interface DrawNodeNames {
  name: string;
  vs: string;
  ps: string;
  pipeline: string;
}
export function drawNodeNames(graph: JsonObject, files: string[]): DrawNodeNames {
  const passes = new Set(passesOf(graph).map((p) => String(p.name)));
  const taken = new Set(files.map((f) => f.toLowerCase()));
  for (let i = 1; ; ++i) {
    const name = i === 1 ? 'Draw' : `Draw${i}`;
    const base = name.toLowerCase();
    const n = { name, vs: `shaders/${base}.vs.hlsl`, ps: `shaders/${base}.ps.hlsl`, pipeline: `pipelines/${base}.json` };
    if (!passes.has(name) && ![n.vs, n.ps, n.pipeline].some((f) => taken.has(f))) return n;
  }
}

// 描画ノードが描く色: sceneColor があればそれ、なければ $backbuffer。
export function drawNodeTarget(graph: JsonObject): string {
  return asObject(graph.resources).sceneColor ? 'sceneColor' : '$backbuffer';
}

// 描画ノードを加える。layer はノードの名前と同じ (インスペクターの描画レイヤーで選べる)。
//   色: drawNodeTarget。sceneColor ならディファードのライティングのあと、読むパスの前に入れる。$backbuffer なら最後に
//   深度: 同じ色に描くほかの描画ノードと共通のもの。エディターの graph.set がつなぐ (services/TargetSharing)
export function addDrawPass(graph: JsonObject, name: string, pipeline: string, at: XY): JsonObject {
  const color = drawNodeTarget(graph);
  const pass: JsonObject = {
    name,
    type: 'Raster',
    pipeline,
    constants: [
      { source: 'object', bind: { param: 0 } },
      { source: 'frame', bind: { param: 1 } },
      { source: 'lights', bind: { param: 2 } },
    ],
    outputs: [{ res: color, as: 'RTV0', load: 'auto' }],
    content: { drawList: { layer: name } },
  };
  const passes = passesOf(graph);
  // 色を読むパス (Composite など) の前。色を書くパス (Lighting) より後ろにする
  const lastWriter = passes.reduce((acc, p, i) => (asArray(p.outputs).some((r) => asObject(r).res === color) ? i : acc), -1);
  const reader = passes.findIndex((p, i) => i > lastWriter && asArray(p.inputs).some((r) => asObject(r).res === color));
  const index = color === '$backbuffer' || reader < 0 ? passes.length : reader;
  const next = [...passes.slice(0, index), pass, ...passes.slice(index)];
  const positions = { ...savedPositions(graph), [passId(name)]: at };
  return withPositions(setPasses(graph, next), positions);
}

// パスに出力を加える。新しいテクスチャを作り、空いている使い方で書く (Raster は空いている RTV、Compute は UAV、Copy は CopyDst)。
// フォーマットは、そのパスがすでに RTV で書いているテクスチャに合わせる (なければ R8G8B8A8_Unorm)。
// at を渡すとノードをそこに置く (ノードエディターで「出力 +」を何もない所で離したとき)
export function addOutput(graph: JsonObject, passName: string, at?: XY): { graph: JsonObject; label: string; resource: string } | { error: string } {
  const pass = passesOf(graph).find((p) => p.name === passName);
  if (!pass) return { error: tr('passMissing', passName) };
  const outputs = asArray(pass.outputs).map(asObject);
  const resources = { ...asObject(graph.resources) };
  let format = 'R8G8B8A8_Unorm';
  for (const r of outputs) {
    const f = formatOf(graph, String(r.res ?? ''));
    if (String(r.as ?? '').startsWith('RTV') && f && !isDepthFormat(f)) {
      format = f;
      break;
    }
  }
  const as = nextOutputAs(pass, format);
  const used = new Set(outputs.map((r) => String(r.as ?? '')));
  if (as.startsWith('RTV') && used.has(as)) return { error: tr('rtvFull', passName) };
  const name = uniqueName(`${passName}Out`, new Set(Object.keys(resources)));
  resources[name] = { format, size: { relative: 1 } };
  const ref: JsonObject = { res: name, as };
  if (as.startsWith('RTV')) ref.load = 'auto';
  if (as === 'UAV') ref.bind = nextBind(pass);
  const next = passesOf(graph).map((p) => (p.name === passName ? { ...p, outputs: [...outputs, ref] } : p));
  let g = setPasses({ ...graph, resources }, next);
  if (at) g = withPositions(g, { ...savedPositions(g), [resId(name)]: at });
  return { graph: g, label: msg('addOutputLabel', passName, name, as), resource: name };
}

// パスに入力を加える。このパスより前のパスが書いたテクスチャ (このパスが書くものは除く) を、まだ読んでいないものから選び、
// SRV で読む (bind は今ある bind の次。パイプラインに空きがなければ applyInputGraph が確保する)。Copy のパスは CopySrc。
// 後のパスが書くテクスチャを選ぶと「書く前に読む」になってコンパイルできないので選ばない
export function addInput(graph: JsonObject, passName: string): { graph: JsonObject; label: string } | { error: string } {
  const passes = passesOf(graph);
  const index = passes.findIndex((p) => p.name === passName);
  const pass = passes[index];
  if (!pass) return { error: tr('passMissing', passName) };
  const written = new Set(asArray(pass.outputs).map((v) => String(asObject(v).res ?? '')));
  const read = new Set(asArray(pass.inputs).map((v) => String(asObject(v).res ?? '')));
  const resources = asObject(graph.resources);
  const isTexture = (n: string) => resources[n] !== undefined && String(asObject(resources[n]).kind ?? 'texture') === 'texture';
  const before: string[] = [];
  for (const p of passes.slice(0, index))
    for (const o of asArray(p.outputs)) {
      const n = String(asObject(o).res ?? '');
      if (isTexture(n) && !written.has(n) && !before.includes(n)) before.push(n);
    }
  const res = before.find((n) => !read.has(n)) ?? before[0];
  if (!res) return { error: tr('noEarlierTexture', passName) };
  const as = pass.type === 'Copy' ? 'CopySrc' : 'SRV';
  const ref: JsonObject = { res, as };
  if (as === 'SRV') ref.bind = nextBind(pass);
  const next = passesOf(graph).map((p) => (p.name === passName ? { ...p, inputs: [...asArray(p.inputs), ref] } : p));
  return { graph: setPasses(graph, next), label: msg('addInputLabel', passName, res, as) };
}

// 未接続の入力 / 出力を加える (インスペクターの「追加」)。定義名はエディター (graph.set) がシェーダーの変数名から入れる。
// 入力は SRV (bind は今ある bind の次。パイプラインに空きがなければ applyInputGraph が確保する)、
// 出力は空いている RTV (Compute は UAV)。Copy のパスはコピー元 / 先が要るので、ノードエディターでつなぐ
export function addInputPort(graph: JsonObject, passName: string): { graph: JsonObject; label: string } | { error: string } {
  const pass = passesOf(graph).find((p) => p.name === passName);
  if (!pass) return { error: tr('passMissing', passName) };
  if (pass.type === 'Copy') return { error: tr('copyInputNote') };
  const ref: JsonObject = { as: 'SRV', bind: nextBind(pass) };
  const next = passesOf(graph).map((p) => (p.name === passName ? { ...p, inputs: [...asArray(p.inputs), ref] } : p));
  return { graph: setPasses(graph, next), label: msg('addEmptyInput', passName) };
}

export function addOutputPort(graph: JsonObject, passName: string): { graph: JsonObject; label: string } | { error: string } {
  const pass = passesOf(graph).find((p) => p.name === passName);
  if (!pass) return { error: tr('passMissing', passName) };
  if (pass.type === 'Copy') return { error: tr('copyOutputNote') };
  const outputs = asArray(pass.outputs).map(asObject);
  const as = nextOutputAs(pass, 'R16G16B16A16_Float');
  if (as.startsWith('RTV') && outputs.some((r) => r.as === as)) return { error: tr('rtvFull', passName) };
  const ref: JsonObject = { as };
  if (as.startsWith('RTV')) ref.load = 'auto';
  if (as === 'UAV') ref.bind = nextBind(pass);
  const next = passesOf(graph).map((p) => (p.name === passName ? { ...p, outputs: [...outputs, ref] } : p));
  return { graph: setPasses(graph, next), label: msg('addEmptyOutput', passName, as) };
}

// 定義名を変える。同じパスの入力 (または出力) の中で重ならないこと
export function renamePort(graph: JsonObject, passName: string, key: 'inputs' | 'outputs', index: number, to: string): JsonObject | string {
  const name = to.trim();
  if (!name) return tr('portNameEmpty');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return tr('portNameRule');
  const pass = passesOf(graph).find((p) => p.name === passName);
  if (!pass) return tr('passMissing', passName);
  const refs = asArray(pass[key]).map(asObject);
  if (refs.some((r, i) => i !== index && r.name === name)) return tr('portNameExists', name, key === 'inputs' ? tr('input') : tr('output'));
  return withPassRefs(graph, passName, key, refs.map((r, i) => (i === index ? { ...r, name } : r)));
}

function withPassRefs(graph: JsonObject, passName: string, key: 'inputs' | 'outputs', refs: JsonObject[]): JsonObject {
  return setPasses(
    graph,
    passesOf(graph).map((p) => (p.name === passName ? { ...p, [key]: refs } : p)),
  );
}

export function addResource(graph: JsonObject, kind: 'texture' | 'buffer', at: XY): { graph: JsonObject; name: string } {
  const resources = { ...asObject(graph.resources) };
  const name = uniqueName(kind === 'texture' ? 'tex' : 'buf', new Set(Object.keys(resources)));
  resources[name] = kind === 'texture' ? { format: 'R8G8B8A8_Unorm', size: { relative: 1 } } : { kind: 'buffer', bytes: 256 };
  const positions = { ...savedPositions(graph), [resId(name)]: at };
  return { graph: withPositions({ ...graph, resources }, positions), name };
}

export function renamePass(graph: JsonObject, from: string, to: string): JsonObject | string {
  if (!to.trim()) return tr('nameEmpty');
  if (to.includes('[') || to.includes('@')) return tr('nameNoBrackets');
  if (passesOf(graph).some((p) => p.name === to)) return tr('passExists', to);
  const passes = passesOf(graph).map((p) => ({
    ...p,
    ...(p.name === from ? { name: to } : {}),
    ...(p.after ? { after: asArray(p.after).map((a) => (a === from ? to : a)) } : {}),
  }));
  const positions = savedPositions(graph);
  if (positions[passId(from)]) {
    positions[passId(to)] = positions[passId(from)];
    delete positions[passId(from)];
  }
  const editor = asObject(graph.editor);
  const links = { ...asObject(editor.samplerLinks) };
  if (links[from]) {
    links[to] = links[from];
    delete links[from];
  }
  const next = editor.samplerLinks ? { ...graph, editor: { ...editor, samplerLinks: links } } : graph;
  return renameMember(withPositions(setPasses(moveStateLinks(next, from, to), passes), positions), passId(from), passId(to));
}

export function renameResource(graph: JsonObject, from: string, to: string): JsonObject | string {
  if (!to.trim()) return tr('nameEmpty');
  if (to.startsWith('$') || to.includes('@')) return tr('resourceNameRule');
  const resources = asObject(graph.resources);
  if (resources[to] !== undefined) return tr('resourceExists', to);
  // 宣言の順を保って名前を変える
  const nextRes: JsonObject = {};
  for (const [k, v] of Object.entries(resources)) nextRes[k === from ? to : k] = v;
  const fix = (v: JsonValue) => {
    const r = asObject(v);
    return r.res === from ? { ...r, res: to } : v;
  };
  const passes = passesOf(graph).map((p) => {
    const content = asObject(p.content);
    const fixIndirect = (key: string) => {
      const ind = asObject(content[key]);
      if (ind.args === from || ind.count === from)
        return { ...content, [key]: { ...ind, ...(ind.args === from ? { args: to } : {}), ...(ind.count === from ? { count: to } : {}) } };
      return null;
    };
    const nextContent = fixIndirect('drawIndirect') ?? fixIndirect('dispatchIndirect');
    return {
      ...p,
      inputs: asArray(p.inputs).map(fix),
      outputs: asArray(p.outputs).map(fix),
      ...(nextContent ? { content: nextContent } : {}),
    };
  });
  const positions = savedPositions(graph);
  if (positions[resId(from)]) {
    positions[resId(to)] = positions[resId(from)];
    delete positions[resId(from)];
  }
  return renameViewRes(renameMember(withPositions(renameImage({ ...graph, resources: nextRes, passes }, from, to), positions), resId(from), resId(to)), from, to);
}
