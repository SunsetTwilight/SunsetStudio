// ============================================================
//  ノードエディターのパネル (M4): ビューポートのレンダーグラフを、ノードと線で編集する
//
//    表示   パス (入力 / 出力、パイプライン、実行順、GPU 時間、実行しない理由、診断) とリソース (フォーマット、大きさ)。
//           線はパスからパスへの流れ (flow.ts)。橙 = 色 / 深度を受け取って重ねる、灰 = シェーダーで読む。ラベルはリソースの名前で、
//           線を押すとリソースがインスペクターに出る。リソースのノードは、画像、まだ書かれていないもの、画面 ($backbuffer) だけ
//    編集   ドラッグで移動 (位置はグラフの editor に保存)、ハンドルどうしをつなぐ (入力 / 出力を加える・差し替える)、
//           Delete で選んだノードか線を消す、Alt + ドラッグ / 線の右クリック / 入力の〇から引き抜く、で線を切る (cut.ts)、右クリックでパス / リソースを加える、クリックでインスペクターに表示
//    結果   ノードを右クリック → そのノードの結果 (リソースならそれ自身、パスなら出力 / 入力のテクスチャ) だけを
//           ビューポートに表示する (リソースビューアー)、タブに表示する、または別ウィンドウに表示する (preview.open)
//    シェーダー パスを右クリック → パイプラインを開く、VS / PS / CS を開く (Monaco のタブ)、
//           新しいシェーダーを作る (パイプラインを複製し、新しいシェーダーに差し替えて、パスにつなぐ)
//    グループ いくつかのノードを 1 つに畳む (groups.ts)。ダブルクリックで中に入る。グループの〇は realEnd で本当の〇に戻してからつなぐ
//    メッシュ シーンの物体を 1 つずつノードにして、描くパスへ線を出す (meshes.ts)。線をつなぐ / 消す / つなぎ替えると
//           物体の描画レイヤーが変わる。何もない所で離すと、新しい描画ノードを作ってつなぐ。ヘッダーの「メッシュ」で隠せる
//    定数   cbuffer とサンプラーの〇。名札を押してつなぐ相手を選ぶ。自作の定数とサンプラーはノードから線でつなぐ (sources.ts)
//    ＋     入出力の宣言ファイル (.io.hlsli) に宣言を書き足して、〇を足す (AddPortDialog.tsx)
//    選択   Shift + ドラッグで範囲、Ctrl + クリックで足す
//    コピー Ctrl+C / Ctrl+V / Ctrl+D と右クリックのメニュー (copy.ts)
//    操作   自動配置 (dagre)、全体を表示
//  編集はすべてグラフ全体の JSON を graph.set で送る (コンパイルできなければエラーで前のまま、元に戻す / やり直すが効く)。
// ============================================================
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useReactFlow,
  useStoreApi,
  type Connection,
  type FinalConnectionState,
  type Edge,
  type IsValidConnection,
  type Node,
  type NodeChange,
  type EdgeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { isConnected } from '../bridge/client';
import type { GraphInfo, JsonObject, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { setViewer, showInViewer, openPreview, defaultsFor } from '../panels/ViewerPanel';
import { saveAll } from '../state/commands';
import { openAssetTab, openPipelineTab, openPreviewTab, showPanel } from '../state/dock';
import { call } from '../bridge/client';
import { dirtyFiles, fileName, loadPipelineShaders, shaderErrorsOf, withShaderFile, type Stage } from '../state/assets';
import { NewShaderDialog } from '../panels/NewShaderDialog';
import { applyGraph, applyInputGraph, errorText } from '../state/graph';
import { loadPortTypes, syncPorts } from '../state/portTypes';
import { graphDrawLayers } from '../state/layers';
import { objectSlots } from '../state/library';
import { applyScene } from '../state/scene';
import { studioStore, useStudio } from '../state/store';
import { listenAll, windowOf } from '../state/windows';
import { ShaderGraphView } from '../shadergraph/ShaderGraphView';
import { NodeShaderDialog } from '../shadergraph/NodeShaderDialog';
import { createNodeShader, enableLights, readText, setShaderOpener } from '../shadergraph/files';
import { isGenerated } from '../shadergraph/generate';
import { FloatingMenu } from './FloatingMenu';
import { useLasso } from './lasso';
import { MESH_HANDLE, buildMeshes, bundleMeshes, connectMeshes, disconnectMeshes, isBundleId, isMeshSource, meshPositions, meshSource, openBundleHeight, parseMeshId, type MeshEdge } from './meshes';
import {
  addDrawPass,
  addOutput,
  addPass,
  addResource,
  autoLayout,
  buildModel,
  connect,
  drawNodeNames,
  parseNodeId,
  placeNode,
  previewTargets,
  removeEdges,
  removeNodes,
  savedPositions,
  withPositions,
  ROW_HEIGHT,
  type PassKind,
  type PreviewTarget,
  type XY,
} from './model';
import { copyNodes, pasteNodes, type NodeClip } from './copy';
import { addViews, bareHeads, cuttable, isViewId, joinViews, keepViews, moveViews, orderViews, pinFreeViews, removeViews, splitViews, viewPositions, withViews } from './views';
import { pairKey, verticalEdges, verticalHandle, verticalPorts } from './vertical';
import { NEW_PORT, assignPorts, linkPort, newPortId, parsePortEdge, parsePortNode, readMeshPorts, uniquePortName, unlinkPort, withMeshPorts, type MeshPort } from './meshPorts';
import { addToGroup, deletable, groupId, groupNodes, groupPositions, groupView, isGateId, parseGroupId, pruneGroups, readGroups, realEnd, renameGroup, takeOut, ungroup, type Groups } from './groups';
import { edgesCrossing, type Point } from './cut';
import { connectHead, connectNewInput, parsePort, setDepthMode, type TypeOf } from './flow';
import { nodeActions, nodeTypes, VerticalContext, type NodeRuntime } from './nodes';
import { AddPortDialog, addPort, type AddPortRequest } from './AddPortDialog';
import {
  addConstNode,
  addSamplerNode,
  connectSource,
  constNodeNames,
  linkConstant,
  linkSampler,
  parseSourceId,
  acceptsSource,
  samplerNodeNames,
  setConstValue,
  setSampler,
  sourceLabel,
} from './sources';
import type { ConstRow, SamplerRow } from './model';
import { groupTargets, resultLabel } from './results';
import { addStateNode, initialState, linkState, setState, stateKindOf, stateNodes, type StateKind, type StateRow } from './states';
import { isWritten, setResourceImage } from './images';
import { loadLightTypes, newLight } from '../state/light';
import { LIGHT_HANDLE, LIGHT_WIDTH, isDirectional, addLight, adoptLightPasses, connectFirstLight, connectLight, disconnectLights, lightId, lightPositions, lightsOf, parseLightEdge, parseLightId, withLights, type LightLink, type LightUse } from './lights';
import { msg, plain, tr, type MsgId, useTr } from '../i18n';

const SKIP_LABEL: Record<string, MsgId> = { disabled: 'disabled', condition: 'skipCondition', culled: 'skipUnreachable', unconnected: 'skipUnconnected' };

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

export function NodeEditorPanel() {
  const tr = useTr();
  if (!isConnected()) return <div className="panel"><div className="placeholder">{tr('onlyInEditor')}</div></div>;
  return (
    <ReactFlowProvider>
      <NodeEditor />
    </ReactFlowProvider>
  );
}

// ノードを選ぶ (インスペクターに出す)
function selectNode(nodeId: string) {
  const mesh = parseMeshId(nodeId) ?? parseLightId(nodeId);
  const n = parseNodeId(nodeId);
  if (mesh !== null) studioStore.select({ kind: 'object', id: mesh });
  else if (n) studioStore.select({ kind: n.kind, name: n.name });
}

// コピーしたノード (パネルを閉じても残す。別のプロジェクトにはシェーダーがないので貼り付けない)
let clipboard: { clip: NodeClip; project: string } | null = null;

// グループの〇につないだ線を、本当のノードと〇に戻す
function realLink<T extends { source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }>(c: T): Connection {
  const s = realEnd(c.source, c.sourceHandle ?? '');
  const t = realEnd(c.target, c.targetHandle ?? '');
  return { source: s.node, sourceHandle: s.handle, target: t.node, targetHandle: t.handle };
}
const nodeName = (id: string) => parseGroupId(id) ?? id.replace(/^\w+:/, '');

const SHOW_SOURCES_KEY = 'studio.nodeEditor.showSources';
const SHOW_MESHES_KEY = 'studio.nodeEditor.showMeshes';
const SHOW_LIGHTS_KEY = 'studio.nodeEditor.showLights';

// グラフの情報から、ノードごとの実行の情報を作る
function runtimeOf(graph: GraphInfo, gpu: Map<string, number>): Map<string, NodeRuntime> {
  const out = new Map<string, NodeRuntime>();
  const get = (id: string) => {
    let r = out.get(id);
    if (!r) out.set(id, (r = { errors: [], warnings: [] }));
    return r;
  };
  graph.order.forEach((name, i) => {
    const r = get(`pass:${name.replace(/\[\d+\]$/, '')}`);
    if (r.order === undefined) r.order = i + 1;
    r.gpuMs = gpu.get(name.replace(/\[\d+\]$/, ''));
  });
  for (const s of graph.skipped) get(`pass:${s.name}`).skipped = SKIP_LABEL[s.reason] ? tr(SKIP_LABEL[s.reason]) : s.reason;
  for (const r of graph.resources) if (!r.used && !r.name.startsWith('$')) get(`res:${r.name}`).skipped = tr('unusedPort');
  for (const d of graph.diagnostics) {
    const m = /^passes\[([^\]\[]+)/.exec(d.path) ?? null;
    const rm = /^resources\.([^.]+)/.exec(d.path);
    const id = m ? `pass:${m[1]}` : rm ? `res:${rm[1]}` : null;
    if (!id) continue;
    (d.level === 'error' ? get(id).errors : get(id).warnings).push(`${d.path}: ${d.text}`);
  }
  return out;
}

function NodeEditor() {
  const tr = useTr();
  const graph = useStudio((s) => s.graph);
  const stats = useStudio((s) => s.stats);
  const selection = useStudio((s) => s.selection);
  const flow = useReactFlow();
  const [nodes, setNodes] = useState<Node[]>([]);
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const [menu, setMenu] = useState<{ x: number; y: number; at: XY } | null>(null);
  // ノードの右クリックのメニュー (screen は別ウィンドウを出す場所)
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; nodeId: string; handle?: string; screen: { x: number; y: number } } | null>(null);
  const viewer = useStudio((s) => s.viewer);
  const graphUnsaved = useStudio((s) => !!s.unsaved && (s.unsaved.graph || s.unsaved.pipelines.length > 0));
  const pipelineShaders = useStudio((s) => s.pipelineShaders);
  const shaderErrors = useStudio((s) => s.shaderErrors);
  const portTypes = useStudio((s) => s.portTypes);
  const [newShader, setNewShader] = useState<{ pass: string; pipeline: string; stage: Stage } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const [edgeMenu, setEdgeMenu] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const pastedIds = useRef<Set<string> | null>(null); // 貼り付けて、まだ画面に出ていないノード
  const lasso = useLasso(wrapper);
  const flowStore = useStoreApi();
  const [knife, setKnife] = useState<Point[] | null>(null); // Alt + ドラッグでなぞっている線 (画面の座標)
  const [portRequest, setPortRequest] = useState<(Omit<AddPortRequest, 'name'> & { name?: string }) | null>(null);
  const [sourceMenu, setSourceMenu] = useState<{ x: number; y: number; pass: string; constant?: ConstRow; sampler?: SamplerRow; state?: StateRow } | null>(null);
  const [localSel, setLocalSel] = useState(''); // 定数 / サンプラーのノードの選択 (インスペクターには出さない)
  const [showSources, setShowSources] = useState(() => localStorage.getItem(SHOW_SOURCES_KEY) === '1');
  const scene = useStudio((s) => s.scene?.scene ?? null);
  const library = useStudio((s) => s.library);
  const [showMeshes, setShowMeshes] = useState(() => localStorage.getItem(SHOW_MESHES_KEY) !== '0');
  const [showLights, setShowLights0] = useState(() => localStorage.getItem(SHOW_LIGHTS_KEY) !== '0');
  const setShowLights = (on: boolean) => {
    localStorage.setItem(SHOW_LIGHTS_KEY, on ? '1' : '0');
    setShowLights0(on);
  };
  const [lightMenu, setLightMenu] = useState<{ x: number; y: number; at: XY; pass: string } | null>(null); // パスの Light の〇から足す種類を選ぶ
  const lightTypes = useStudio((s) => s.lightTypes);
  useEffect(() => {
    if (isConnected() && lightTypes.length === 0) void loadLightTypes();
  }, [lightTypes.length]);
  // ライトを使うパス
  const lightUses = useMemo(() => Object.fromEntries(Object.entries(portTypes?.passes ?? {}).flatMap(([name, p]) => (p.light ? [[name, p.light]] : []))) as Record<string, LightUse>, [portTypes]);
  const fitted = useRef(0); // 全体を表示したか (1 = グラフ、2 = メッシュも)
  const placed = useRef<Record<string, XY>>({}); // ノードに最後に反映した、グラフの位置

  const gpu = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of stats?.passes ?? []) {
      const base = t.name.replace(/\[\d+\]$/, '');
      m.set(base, (m.get(base) ?? 0) + t.gpuMs);
    }
    return m;
  }, [stats]);

  const model = useMemo(() => (graph ? withViews(buildModel(graph.graph, portTypes, showSources), graph.graph) : null), [graph, portTypes, showSources, tr]);
  const slotsOf = useCallback((o: SceneObjectJson) => objectSlots(o, library), [library]);
  const groups = useMemo<Groups>(() => (graph ? readGroups(graph.graph) : {}), [graph]);
  // グループの入口の、メッシュの〇
  const meshPorts = useMemo(() => (graph ? readMeshPorts(graph.graph, groups) : {}), [graph, groups]);
  const portOf = useCallback((id: string): MeshPort | undefined => Object.values(meshPorts).flat().find((p) => p.id === id), [meshPorts]);
  const meshes = useMemo(() => {
    if (!scene || !model) return null;
    const m = buildMeshes(scene, model.nodes, slotsOf);
    return { ...m, edges: assignPorts(m.edges, meshPorts, scene) };
  }, [scene, model, slotsOf, meshPorts]);
  // 同じノードで描くメッシュは束ねて出す
  const meshView = useMemo(() => (meshes ? bundleMeshes(meshes, undefined, (id) => portOf(id)?.name ?? id) : null), [meshes, portOf]);
  const [openBundles, setOpenBundles] = useState<ReadonlySet<string>>(new Set());
  const [picks, setPicks] = useState<ReadonlySet<string>>(new Set()); // 束の一覧で選んだメッシュ
  const objectId = selection?.kind === 'object' ? selection.id : '';
  // 選択がほかへ移ったら、一覧の複数選択もやめる
  const picked: ReadonlySet<string> = useMemo(() => (objectId ? (picks.has(objectId) ? picks : new Set([objectId])) : new Set()), [picks, objectId]);
  const meshNodes = useMemo(
    () =>
      (meshView?.nodes ?? []).map((n) => {
        const d = n.data;
        return d.kind === 'bundle' ? { ...n, height: openBundles.has(n.id) ? openBundleHeight(d.members.length) : n.height, data: { ...d, open: openBundles.has(n.id), picked: d.members.filter((m) => picked.has(m.id)).map((m) => m.id) } } : n;
      }),
    [meshView, openBundles, picked],
  );
  // グループ: 全体では畳んだノード、中に入ったら (inside) 中のノードだけを出す
  const [insideName, setInside] = useState('');
  const inside = groups[insideName] ? insideName : ''; // 元に戻すなどでなくなったら、全体に戻る
  const view = useMemo(() => (model ? groupView(withLights(model, scene, lightUses, lightTypes, showLights), meshView?.edges ?? [], groups, inside, meshPorts) : null), [model, scene, lightUses, lightTypes, showLights, meshView, groups, inside, meshPorts]);
  const shownMeshes = useMemo(() => (showMeshes ? meshNodes.filter((n) => view?.showMesh(n.id)) : []), [showMeshes, meshNodes, view]);
  // メッシュの位置は、グループの中では別に持つ (全体の画面とは置き場所が違うため)
  const posKey = (id: string) => (inside && isMeshSource(id) ? `${groupId(inside)}|${id}` : id);
  const positions = useMemo(() => {
    if (!graph || !model || !view) return {};
    const saved = savedPositions(graph.graph);
    const plain = { nodes: model.nodes.filter((n) => !isViewId(n.id)), edges: model.edges.filter((e) => !isViewId(e.source)) };
    const missing = plain.nodes.some((n) => !saved[n.id]);
    const own = missing ? autoLayout(plain, saved, true) : Object.fromEntries(plain.nodes.map((n) => [n.id, saved[n.id]]));
    const at = groupPositions(view.nodes.filter((n) => !isViewId(n.id) && parseLightId(n.id) === null), own, saved, new Map(model.nodes.map((n) => [n.id, n])));
    Object.assign(at, viewPositions(view.nodes, view.edges, saved, at));
    const meshSaved: Record<string, XY> = {};
    for (const n of shownMeshes) if (saved[posKey(n.id)]) meshSaved[n.id] = saved[posKey(n.id)];
    const all = { ...own, ...at, ...meshPositions(shownMeshes, meshSaved, at) };
    return { ...all, ...lightPositions(view.nodes.map((n) => n.id).filter((id) => parseLightId(id) !== null), saved, { ...at, ...meshPositions(shownMeshes, meshSaved, at) }) };
  }, [graph, model, view, shownMeshes]);

  // グラフや実行の情報が変わったらノードを作り直す。GPU 時間などで何度も作り直すので、位置はグラフの位置が変わった
  // ノードだけ動かす (そうしないと、ドラッグ中や保存を待つあいだに元の位置へ戻る。placeNode)
  useEffect(() => {
    if (!graph || !model || !view) return;
    const rt = runtimeOf(graph, gpu);
    // パイプラインのシェーダー (PS / CS) とコンパイルのエラー
    for (const n of model.nodes) {
      if (n.data.kind !== 'pass' || !n.data.pipeline) continue;
      const s = pipelineShaders[n.data.pipeline];
      if (!s) continue;
      let r = rt.get(n.id);
      if (!r) rt.set(n.id, (r = { errors: [], warnings: [] }));
      const main = s.ps ?? s.cs;
      if (main) r.shader = fileName(main);
      r.shaderErrors = shaderErrorsOf(n.data.pipeline, pipelineShaders, shaderErrors).map(fileName);
    }
    // 入力 / 出力の型とフォーマット
    for (const n of model.nodes) {
      if (n.data.kind !== 'pass') continue;
      const t = portTypes?.passes[n.data.name];
      if (!t) continue;
      let r = rt.get(n.id);
      if (!r) rt.set(n.id, (r = { errors: [], warnings: [] }));
      r.types = t;
    }
    // ノードに出さないリソースの診断は、書いているパスに出す
    for (const [id, r] of [...rt]) {
      if (!id.startsWith('res:') || r.errors.length + r.warnings.length === 0 || model.nodes.some((n) => n.id === id)) continue;
      const writer = model.nodes.find((n) => n.data.kind === 'pass' && n.data.outputs.some((o) => o.res === id.slice(4)));
      if (!writer) continue;
      const w = rt.get(writer.id) ?? { errors: [], warnings: [] };
      w.errors.push(...r.errors);
      w.warnings.push(...r.warnings);
      rt.set(writer.id, w);
    }
    // 描くメッシュの数
    for (const [name, count] of Object.entries(meshes?.counts ?? {})) {
      let r = rt.get(`pass:${name}`);
      if (!r) rt.set(`pass:${name}`, (r = { errors: [], warnings: [] }));
      r.meshes = count;
    }
    // グループは、中のノードをまとめた情報を出す
    const groupData = new Map<string, { runtime: NodeRuntime; steps: string; holds: boolean }>();
    const holding = selection?.kind === 'pass' ? `pass:${selection.name}` : selection?.kind === 'resource' ? `res:${selection.name}` : '';
    for (const n of view.nodes) {
      if (n.data.kind !== 'group') continue;
      const own = n.data.members.map((id) => rt.get(id)).filter((r): r is NodeRuntime => !!r);
      const sum = (f: (r: NodeRuntime) => number | undefined) => own.reduce<number | undefined>((a, r) => (f(r) === undefined ? a : (a ?? 0) + f(r)!), undefined);
      const steps = own.flatMap((r) => (r.order === undefined ? [] : [r.order]));
      groupData.set(n.id, {
        runtime: { gpuMs: sum((r) => r.gpuMs), meshes: sum((r) => r.meshes), errors: own.flatMap((r) => r.errors), warnings: own.flatMap((r) => r.warnings), shaderErrors: [...new Set(own.flatMap((r) => r.shaderErrors ?? []))] },
        steps: steps.length === 0 ? '' : steps.length === 1 ? `#${steps[0]}` : `#${Math.min(...steps)}–${Math.max(...steps)}`,
        holds: n.data.members.includes(holding),
      });
    }
    const selectedId = selection?.kind === 'object' ? (view.nodes.some((n) => n.id === lightId(selection.id)) ? lightId(selection.id) : `mesh:${selection.id}`) : selection?.kind === 'pass' ? `pass:${selection.name}` : selection?.kind === 'resource' ? `res:${selection.name}` : localSel;
    // 作り直しても、React Flow が測った大きさ (measured) を引き継ぐ。引き継がないと、大きさが変わらないノードは
    // 測り直されず、「大きさの分からないノード」として隠れたままになる (ノードを足すと全部が消えて見えた)。
    // 測る前のノード (新しく足したもの) は、見積もった高さで表示する
    const last = placed.current;
    placed.current = positions;
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]));
      // 貼り付けた直後は、貼り付けたノードを選ぶ
      const pasted = pastedIds.current;
      const pasting = !!pasted && view.nodes.some((n) => pasted.has(n.id));
      if (pasting) pastedIds.current = null;
      const multi = prev.filter((n) => n.selected).length > 1; // 複数選択はエディターの選択 (1 つ) では表せないので、そのまま保つ
      return [...view.nodes, ...shownMeshes].map((n) => ({
        id: n.id,
        type: n.data.kind === 'group' ? 'nodeGroup' : n.data.kind,
        position: placeNode(old.get(n.id), last[n.id], positions[n.id]),
        dragging: old.get(n.id)?.dragging,
        data: n.data.kind === 'mesh' || n.data.kind === 'bundle' || n.data.kind === 'light' || n.data.kind === 'gate' ? n.data : n.data.kind === 'group' ? { ...n.data, ...groupData.get(n.id)! } : { ...n.data, runtime: rt.get(n.id) ?? { errors: [], warnings: [] } },
        selected: pasting ? pasted.has(n.id) : multi ? !!old.get(n.id)?.selected : n.id === selectedId,
        ...(n.data.kind === 'bundle' && n.data.open ? { zIndex: 5 } : {}), // 開いた一覧は、下のノードに重ねて出す
        // パス、グループ、出入り口は、〇の名前に合わせて広がるので、中身の幅に合わせる
        ...(['pass', 'group', 'gate', 'view'].includes(n.data.kind) ? { initialWidth: n.width } : { width: n.width }),
        initialHeight: n.height,
        ...(old.get(n.id)?.measured ? { measured: old.get(n.id)!.measured } : {}),
      }));
    });
  }, [graph, model, view, meshes, shownMeshes, positions, gpu, selection, localSel, pipelineShaders, shaderErrors, portTypes]);

  useEffect(() => {
    // シーンはグラフのあとに届くことがあるので、メッシュが出たときにもう一度合わせる
    const level = nodes.some((n) => n.type === 'mesh' || n.type === 'bundle') ? 2 : nodes.length > 0 ? 1 : 0;
    if (fitted.current < level) {
      fitted.current = level;
      requestAnimationFrame(() => flow.fitView({ padding: 0.15 }));
    }
  }, [nodes, flow]);

  const meshEdges: Edge[] = useMemo(() => {
    const isActive = (e: { source: string }) => (objectId ? e.source === `mesh:${objectId}` : isBundleId(e.source) && e.source === localSel);
    return (showMeshes && view ? view.meshEdges : []).map((e) => ({
      id: e.id,
      source: e.source,
      sourceHandle: e.sourceHandle,
      target: e.target,
      targetHandle: view!.meshHandle(e),
      className: ['rf-edge mesh', e.idle ? 'idle' : '', e.items.length > 1 ? 'bundle' : '', isActive(e) ? 'active' : ''].filter(Boolean).join(' '),
      // 〇には多くの線が集まるので、選んだメッシュの線だけをつなぎ替えられるようにする (別の線をつかまないように)
      reconnectable: isActive(e) ? ('target' as const) : false,
      zIndex: isActive(e) ? 1 : 0,
    }));
  }, [view, showMeshes, objectId, localSel]);
  const selectedRes = selection?.kind === 'resource' ? selection.name : '';
  // ノードが縦に並んでいる所の線は、上下の〇を通す。ドラッグ中も追うので、変わったときだけ線を作り直す
  // まだ測っていないノードは数えない (仮の高さで決めると、そのまま向きが残る)
  const verticalPairs = useRef<ReadonlySet<string>>(new Set());
  const verticalKey = useMemo(() => {
    if (!view) return '';
    const base = new Map(view.nodes.map((n) => [n.id, n.width]));
    const boxes = nodes.flatMap((n) => (n.measured?.width && n.measured.height ? [{ id: n.id, x: n.position.x, y: n.position.y, w: base.get(n.id) ?? n.measured.width, h: n.measured.height }] : []));
    const ids = new Set(verticalEdges(view.edges, boxes, verticalPairs.current));
    verticalPairs.current = new Set(view.edges.filter((e) => ids.has(e.id)).map(pairKey));
    return [...ids].join('\n');
  }, [view, nodes]);
  const verticalSides = useMemo(() => verticalPorts(view?.edges ?? [], new Set(verticalKey.split('\n'))), [view, verticalKey]);
  const graphEdges: Edge[] = useMemo(() => {
    const vertical = new Set(verticalKey.split('\n'));
    return (view?.edges ?? []).map((e) => ({
        id: e.id,
        source: e.source,
        sourceHandle: vertical.has(e.id) ? verticalHandle(e.sourceHandle) : e.sourceHandle,
        target: e.target,
        targetHandle: vertical.has(e.id) ? verticalHandle(e.targetHandle) : e.targetHandle,
        label: e.label,
        className: e.kind ? `rf-edge ${e.kind}${e.idle ? ' idle' : ''}${objectId && e.source === lightId(objectId) ? ' active' : ''}` : `rf-edge ${e.write ? 'write' : 'read'}${e.res && e.res === selectedRes ? ' flow-active' : ''}${vertical.has(e.id) ? ' vertical' : ''}`,
        data: { res: e.res },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 3,
        // 入力の〇には線が 1 本だけなので、そこから線の端をつまめる (何もない所で離すと切れる)
        reconnectable: e.id.startsWith('w:') || e.kind === 'open' || e.kind === 'mesh' || (e.kind === 'light' && parseLightEdge(e.id)?.light !== objectId) ? false : ('target' as const),
        ...(e.kind === 'open' ? { selectable: false, deletable: false, focusable: false } : {}),
      }));
  }, [view, selectedRes, verticalKey, objectId]);
  // 選んだ線は、作り直しても選んだまま (Delete で消せるように) にする
  const [selectedEdges, setSelectedEdges] = useState<Set<string>>(new Set());
  const edges = useMemo(() => [...meshEdges, ...graphEdges].map((e) => (selectedEdges.has(e.id) ? { ...e, selected: true } : e)), [meshEdges, graphEdges, selectedEdges]);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    const picks = changes.filter((c) => c.type === 'select');
    if (picks.length === 0) return;
    setSelectedEdges((prev) => {
      const next = new Set(prev);
      for (const c of picks) c.selected ? next.add(c.id) : next.delete(c.id);
      return next;
    });
  }, []);

  // 新しく作るテクスチャのフォーマットを決めるための、出力のシェーダーの型
  const insideRef = useRef('');
  insideRef.current = inside;
  const typeOf: TypeOf = useCallback((key) => {
    const p = parsePort(key);
    return p.side === 'out' ? portTypes?.passes[p.pass]?.outputs[p.index]?.type : undefined;
  }, [portTypes]);

  const positionsRef = useRef<Record<string, XY>>({});
  positionsRef.current = positions;
  const apply = useCallback(async (next0: JsonObject, label: string) => {
    setStatus({ kind: 'busy', text: `${label}…` });
    // グループの中で足したノードは、そのグループに入れる (入れないと、足したのに見えない)
    const cur = studioStore.get().graph?.graph;
    let next = next0;
    if (insideRef.current && cur) {
      const before = new Set(buildModel(cur).nodes.map((n) => n.id));
      next = addToGroup(next0, insideRef.current, buildModel(next0).nodes.map((n) => n.id).filter((id) => !before.has(id)));
    }
    if (cur) next = pinFreeViews(keepViews(cur, next), positionsRef.current);
    const err = await applyGraph(pruneGroups(next), label);
    setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: label });
    return !err;
  }, []);

  // シーン (メッシュの線 = 描画レイヤー) の編集を送る
  const editScene = useCallback(async (next: SceneJson, label: string) => {
    const err = await applyScene(next, label);
    setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: label });
    return !err;
  }, []);
  // メッシュの〇から描画レイヤー layer のパスへつなぐ (元の線は外れる)。
  // change: 'add' = 元の線を残して足す、線 = その線だけを付け替える。port = グループの入口の〇を通す (layer は〇の先のすべて)
  const linkMesh = useCallback(
    (from: { ids: string[]; handle: string }, layer: string | string[], change?: 'add' | MeshEdge[], port?: MeshPort) => {
      const cur = studioStore.get().scene?.scene; // 描画ノードを作ったあとにも呼ぶので、今のシーンを読む
      if (!cur) return;
      if (port && port.to.length === 0) return setStatus({ kind: 'error', text: tr('portNotConnectedYet', port.name, port.name) });
      const base = change && change !== 'add' ? disconnectMeshes(cur, change, slotsOf) : cur;
      const r = connectMeshes(base, from.ids, from.handle, layer, slotsOf, !!change, port);
      if ('error' in r) return setStatus({ kind: 'error', text: r.error });
      void editScene(r.scene, r.label);
    },
    [slotsOf, editScene, tr],
  );
  const layerOfPass = useCallback(
    (nodeId: string) => {
      const d = model?.nodes.find((n) => n.id === nodeId)?.data;
      return d?.kind === 'pass' ? (d.layer ?? '') : '';
    },
    [model],
  );
  // メッシュを、描画ノードか、グループの入口の〇へつなぐ
  const linkMeshTo = useCallback(
    (from: { ids: string[]; handle: string }, node: string, change?: MeshEdge[]) => {
      const id = parsePortNode(node);
      if (id === null) return linkMesh(from, layerOfPass(node), change);
      const port = portOf(id);
      if (port) linkMesh(from, port.to.map(layerOfPass), change, port);
    },
    [linkMesh, layerOfPass, portOf],
  );
  // グループの中: 入口のメッシュの〇から、描画ノードへつなぐ。〇に入っているメッシュは、つないだ先でも描く
  const linkInside = async (from: string, pass: string) => {
    if (!graph || !inside) return;
    const r = linkPort(meshPorts[inside] ?? [], from, pass);
    if ('error' in r) return setStatus({ kind: 'error', text: r.error });
    const id = parsePortNode(from);
    const own = from === NEW_PORT ? [] : (meshes?.edges ?? []).filter((e) => (id !== null ? e.port === id : !e.port && e.target === from));
    const name = r.ports.length > (meshPorts[inside]?.length ?? 0) ? r.ports[r.ports.length - 1].name : (r.ports.find((p) => p.id === id)?.name ?? tr('mesh'));
    if (!(await apply(withMeshPorts(graph.graph, { ...meshPorts, [inside]: r.ports }), msg('entryLinkLabel', name, pass.slice(5))))) return;
    let cur = studioStore.get().scene?.scene;
    if (!cur || own.length === 0) return;
    const layer = layerOfPass(pass);
    let changed = false;
    for (const handle of new Set(own.map((e) => e.sourceHandle))) {
      const c = connectMeshes(cur, [...new Set(own.filter((e) => e.sourceHandle === handle).map((e) => e.objectId))], handle, layer, slotsOf, true);
      if ('error' in c) continue;
      cur = c.scene;
      changed = true;
    }
    if (changed) await editScene(cur, msg('entryDrawAlsoLabel', name, pass.slice(5)));
  };
  const setPorts = (list: MeshPort[], label: string) => graph && void apply(withMeshPorts(graph.graph, { ...meshPorts, [inside]: list }), label);

  // ---- ライト ----
  const editLights = (fn: (s: SceneJson) => { scene: SceneJson; label: string } | { error: string }) => {
    const cur = studioStore.get().scene?.scene;
    if (!cur) return;
    const r = fn(cur);
    if ('error' in r) return setStatus({ kind: 'error', text: r.error });
    void editScene(r.scene, r.label);
  };
  const linkLight = (source: string, target: string, cut: LightLink[] = []) => {
    const link = { light: parseLightId(source) ?? '', pass: target.slice(5) };
    const use = lightUses[link.pass];
    const cur = studioStore.get().scene?.scene;
    const obj = cur?.objects.find((o) => o.id === link.light);
    // ライトを読んでいないシェーダー (向きだけなら、平行光源のほか) は、読めるようにしてからつなぐ
    if (cur && obj && (!use || (use === 'direction' && !isDirectional(obj, lightTypes)))) {
      const info = shaderInfoRef.current(link.pass);
      if (!info) return setStatus({ kind: 'error', text: tr('noPixelShader', link.pass) });
      const keep = use ? lightsOf(cur, link.pass, use, lightTypes).map((o) => o.id) : [];
      setStatus({ kind: 'busy', text: tr('enablingLights', link.pass) });
      void enableLights(info.ps, info.vs, info.mesh, link.pass, obj.light?.type ?? 'directional')
        .then(async (text) => {
          const now = studioStore.get().scene?.scene ?? cur;
          const r = connectFirstLight(disconnectLights(now, cut, lightUses, lightTypes), link, keep);
          if ('error' in r) return setStatus({ kind: 'error', text: r.error });
          if (await editScene(r.scene, r.label)) setStatus({ kind: 'ok', text }); // 中でどう使うかの案内を残す
        })
        .catch((e) => setStatus({ kind: 'error', text: errorText(e) }));
      return;
    }
    editLights((s) => {
      return connectLight(disconnectLights(s, cut, lightUses, lightTypes), link, lightUses[link.pass], lightTypes);
    });
  };
  const shaderInfoRef = useRef<(name: string) => { ps: string; vs: string; mesh: boolean } | null>(() => null);
  const linkLightRef = useRef(linkLight);
  linkLightRef.current = linkLight;
  // 足したパスのライト (複製なら元と同じ、新しければすべて)。変わらなければ何もしない
  const adoptPasses = async (added: { from?: string; to: string }[]) => {
    const cur = studioStore.get().scene?.scene;
    const next = cur && adoptLightPasses(cur, added);
    if (next && next !== cur) await editScene(next, msg('lightLinksLabel', added.map((a) => a.to).join(', ')));
  };
  const doAddLight = async (typeId: string, at: XY, pass?: string) => {
    setMenu(null);
    setLightMenu(null);
    const cur = studioStore.get().scene?.scene;
    const type = lightTypes.find((t) => t.id === typeId);
    if (!cur || !type || !graph) return;
    const light = newLight(cur, type);
    const r = addLight(cur, light, pass, lightUses, lightTypes);
    if ('error' in r) return setStatus({ kind: 'error', text: r.error });
    // グループの中では、ライトは入口に出るので、置いた位置は覚えない
    if (!inside) {
      const g = withShownPositions(graph.graph);
      if (!(await apply(withPositions(g, { ...savedPositions(g), [lightId(light.id)]: at }), msg('positionOf', light.name)))) return;
    }
    if (!(await editScene(r.scene, r.label))) return;
    setShowLights(true);
    setLocalSel('');
    studioStore.select({ kind: 'object', id: light.id });
  };

  // 線の端をドラッグして、別の〇へつなぎ替える
  const onConnectRef = useRef<(c: Connection, moved?: JsonObject) => void>(() => {});
  const onReconnect = useCallback(
    (old0: Edge, c0: Connection) => {
      const [old, c] = [{ ...old0, ...realLink(old0) }, realLink(c0)];
      const light = parseLightEdge(old.id);
      if (light) {
        if (c.target !== old.target) linkLightRef.current(old.source, c.target, [light]);
        return;
      }
      const e = view?.meshEdges.find((x) => x.id === old.id);
      if (e) {
        if (c.target !== old.target) linkMeshTo({ ids: [...new Set(e.items.map((x) => x.objectId))], handle: e.sourceHandle }, c.target, e.items);
        return;
      }
      if (!graph || (c.target === old.target && c.targetHandle === old.targetHandle)) return;
      if (isViewId(c.source)) return onConnectRef.current(c);
      const rest = removeEdges(graph.graph, [old.id], typeOf);
      if (c.targetHandle === 'in:new') return onConnectRef.current(c, rest); // 元の線を外したグラフに、〇を足してつなぐ (足せなければ元のまま)
      const r = connectSource(rest, c.source, c.target, c.targetHandle ?? '') ?? connect(rest, c.source, c.sourceHandle ?? '', c.target, c.targetHandle ?? '', typeOf);
      if ('error' in r) return setStatus({ kind: 'error', text: r.error });
      void apply(r.graph, msg('relinkLabel', r.label));
    },
    [graph, apply, view, linkMeshTo, typeOf],
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => setNodes((ns) => applyNodeChanges(changes, ns)), []);

  const pickNode = (id: string) => {
    const local = !!parseSourceId(id) || isBundleId(id) || isGateId(id) || isViewId(id) || parseGroupId(id) !== null;
    if (local) studioStore.select(null);
    setLocalSel(local ? id : '');
    selectNode(id);
  };
  // 〇を足す。確かめることがなければすぐ足し、シェーダーを分ける / ほかのノードにも増えるときはダイアログを出す
  const requestPort = (req: AddPortRequest) => {
    const ports = portTypes?.passes[req.pass];
    if (!ports?.io || ports.shared.length > 0) return setPortRequest(req);
    setStatus({ kind: 'busy', text: tr('addingPort', req.pass, req.name) });
    void addPort(req, ports).then((err) => setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: tr('portAddedTo', req.pass, req.name) }));
  };
  // パスの左に、定数 / サンプラーのノードを足したグラフ
  const withSourceNode = (g: JsonObject, kind: 'constant' | 'sampler', pass: string, base: string, at?: XY) => {
    const n = nodes.find((x) => x.id === `pass:${pass}`);
    const p: XY = at ?? [(n?.position.x ?? 0) - 260, (n?.position.y ?? 0) + (n?.measured?.height ?? 160) - 30];
    const shown = withShownPositions(g);
    const r = kind === 'constant' ? addConstNode(shown, p, base) : addSamplerNode(shown, p, base);
    return { graph: r.graph, link: kind === 'constant' ? `const:${r.name}` : r.name };
  };
  // 深度の設定 / 重ね方のノードを、パスの今の設定で作ってつなぐ
  const withStateNode = (g: JsonObject, pass: string, port: string, at?: XY) => {
    const n = nodes.find((x) => x.id === `pass:${pass}`);
    const p: XY = at ?? [(n?.position.x ?? 0) - 290, (n?.position.y ?? 0) + (n?.measured?.height ?? 160) - 30];
    const r = addStateNode(withShownPositions(g), stateKindOf(port), p, initialState(port, portTypes?.passes[pass]?.state));
    return linkState(r.graph, pass, port, r.name);
  };
  useEffect(() => {
    if (!graph) return;
    nodeActions.add = (pass, side) => {
      const p = model?.nodes.find((n) => n.id === `pass:${pass}`)?.data;
      if (p?.kind === 'pass' && p.type === 'Copy') return setStatus({ kind: 'error', text: tr('copyPassNote') });
      setPortRequest({ pass, kind: side });
    };
    nodeActions.pick = (e, pass, row) => {
      e.stopPropagation();
      const rect = canvasRect();
      setMenu(null);
      setNodeMenu(null);
      setSourceMenu({ x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0), pass, ...row });
    };
    nodeActions.depthMode = (pass, mode) => {
      const r = setDepthMode(graph.graph, pass, mode);
      if ('error' in r) setStatus({ kind: 'error', text: r.error });
      else void apply(r.graph, r.label);
    };
    nodeActions.selectResource = (name) => {
      setLocalSel('');
      studioStore.select({ kind: 'resource', name });
    };
    nodeActions.toggleBundle = (id) =>
      setOpenBundles((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    // 一覧の行を選ぶ。Ctrl = 足す / 外す、Shift = 今の選択からそこまで
    nodeActions.pickMember = (e, _bundle, object, shown) => {
      e.stopPropagation();
      setNodeMenu(null);
      setMenu(null);
      const own = new Set([...picked].filter((x) => shown.includes(x)));
      let current = object;
      if (e.ctrlKey) {
        if (own.delete(object)) current = [...own].pop() ?? '';
        else own.add(object);
      } else if (e.shiftKey && shown.includes(objectId)) {
        const [a, b] = [shown.indexOf(objectId), shown.indexOf(object)].sort((x, y) => x - y);
        for (const x of shown.slice(a, b + 1)) own.add(x);
        current = objectId;
      } else {
        own.clear();
        own.add(object);
      }
      setPicks(own);
      setLocalSel('');
      studioStore.select(current ? { kind: 'object', id: current } : null);
    };
    nodeActions.memberMenu = (e, bundle, object) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = canvasRect();
      setMenu(null);
      if (!picked.has(object)) {
        setPicks(new Set([object]));
        setLocalSel('');
        studioStore.select({ kind: 'object', id: object });
      }
      setNodeMenu({ x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0), nodeId: bundle, handle: `obj:${object}`, screen: { x: e.screenX, y: e.screenY } });
    };
    nodeActions.setConst = (node, variable, value, label) => void apply(setConstValue(graph.graph, node, variable, value), `${node}.${variable}: ${label}`);
    nodeActions.setImage = (resource, image, label) => void apply(setResourceImage(graph.graph, resource, image), msg('imageOf', resource, label));
    nodeActions.setState = (kind, node, patch, label) => void apply(setState(graph.graph, kind, node, patch), `${node}: ${label}`);
    nodeActions.setSampler = (node, patch) => void apply(setSampler(graph.graph, node, patch), `${node}: ${Object.values(patch).join(' ')}`);
  });

  // 選んでいないノードを動かし始めたら、そのノードを選ぶ (クリックと同じ)
  const onNodeDragStart = useCallback((_: unknown, node: Node, dragged: Node[]) => {
    if (dragged.length <= 1) pickNode(node.id);
  }, []);

  // 離したら位置を保存する。保存できなければグラフの位置へ戻す
  const onNodeDragStop = useCallback(
    (_: unknown, __: Node, dragged: Node[]) => {
      if (!graph) return;
      const next = { ...savedPositions(graph.graph) };
      // View は、自分で動かすまでは位置を保存しない (先頭のノードについて動く)
      const follows = (id: string) => isViewId(id) && !next[id] && !dragged.some((n) => n.id === id);
      for (const [id, p] of Object.entries(positions)) if (!follows(id)) next[posKey(id)] = p;
      for (const n of [...nodes, ...dragged]) if (!follows(n.id)) next[posKey(n.id)] = [n.position.x, n.position.y];
      // 消した物体と、なくなった束の位置は残さない (束に入ったメッシュの位置は、出たときのために残す)
      if (!inside) for (const id of Object.keys(next)) if (isViewId(id) && !nodes.some((n) => n.id === id)) delete next[id]; // なくなった View
      if (showLights && !inside) for (const id of Object.keys(next)) if (parseLightId(id) !== null && !nodes.some((n) => n.id === id)) delete next[id]; // 消したライト
      if (showMeshes && meshes)
        for (const id of Object.keys(next)) if (isBundleId(id) ? !meshView?.nodes.some((n) => n.id === id) : parseMeshId(id) !== null && !meshes.nodes.some((n) => n.id === id)) delete next[id];
      void apply(withPositions(graph.graph, next), dragged.length > 1 ? msg('moveNodes', dragged.length) : msg('moveNode', nodeName(dragged[0]?.id ?? ''))).then((ok) => {
        if (!ok) setNodes((ns) => ns.map((n) => (positions[n.id] && !n.dragging ? { ...n, position: { x: positions[n.id][0], y: positions[n.id][1] } } : n)));
      });
    },
    [graph, nodes, positions, apply, meshes, meshView, showMeshes, showLights, inside],
  );

  const isValidConnection: IsValidConnection = useCallback((c0) => {
    const c = realLink(c0);
    const src = parseSourceId(c.source);
    const handle = c.targetHandle ?? '';
    if (src) return c.target.startsWith('pass:') && ((handle === 'in:new' && src.kind !== 'depth' && src.kind !== 'blend') || acceptsSource(src.kind, handle));
    if (/^(samp|const|state):/.test(handle)) return false;
    if (parseLightId(c.source) !== null || handle === LIGHT_HANDLE) return parseLightId(c.source) !== null && (handle === LIGHT_HANDLE || handle === 'in:new') && c.target.startsWith('pass:');
    // メッシュは「メッシュ」の〇へ。グループの中では、入口の〇 (port:<id> / pass:<名前> の mesh) から
    if (isMeshSource(c.source) || c.targetHandle === MESH_HANDLE || c.sourceHandle === MESH_HANDLE)
      return c.targetHandle === MESH_HANDLE && (isMeshSource(c.source) || (c.sourceHandle === MESH_HANDLE && isGateId(c0.source) && c.target.startsWith('pass:') && c.source !== c.target));
    if (isViewId(c.source)) return c.target.startsWith('pass:') && handle.startsWith('thru:'); // 描く先なので、描くパスの受け取る〇だけ
    const s = parseNodeId(c.source);
    const t = parseNodeId(c.target);
    if (!s || !t || c.source === c.target) return false;
    if (s.kind === 'pass' && t.kind === 'pass') return /^(out|hold):\d/.test(c.sourceHandle ?? '') && /^(in|thru):/.test(handle);
    return s.kind !== t.kind && !handle.startsWith('thru:');
  }, []);

  const cutEdgesRef = useRef<(ids: string[]) => void>(() => {});
  const linkInsideRef = useRef(linkInside);
  linkInsideRef.current = linkInside;
  const reconnecting = useRef(false); // 線のつなぎ替え中 (何もない所で離しても、描画ノードを作らない)
  // 「出力 +」を何もない所で離したら、そこに新しいテクスチャを作って出力にする
  const onConnectEnd = useCallback(
    (e: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (!graph || state.isValid || !state.fromNode || reconnecting.current) return;
      const { node: fromId, handle: fromHandle } = realEnd(state.fromNode.id, state.fromHandle?.id ?? 'out');
      const point = 'changedTouches' in e ? e.changedTouches[0] : e;
      // ライトの線は、パスのノードの上ならどこで離してもつながる (Light の〇がまだないノードもあるため)
      if (parseLightId(fromId) !== null) {
        const over = wrapper.current?.ownerDocument.elementFromPoint(point.clientX, point.clientY)?.closest<HTMLElement>('.react-flow__node')?.dataset.id;
        if (over?.startsWith('pass:')) linkLightRef.current(fromId, over);
        return;
      }
      if (state.toNode) return;
      const p = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY });
      // メッシュの線を何もない所で離したら、そこに描画ノードを作ってつなぐ
      if (isMeshSource(fromId)) {
        if (!meshView) return;
        const from = meshSource(meshView, fromId, fromHandle, picked);
        void doAddDrawNode([p.x, p.y - 20]).then((layer) => layer && linkMesh(from, layer));
        return;
      }
      const n = parseNodeId(fromId);
      // Light の〇から線を引いて離したら、そのパスだけを照らすライトを足す (種類を選ぶ)
      if (fromHandle === LIGHT_HANDLE && n?.kind === 'pass') {
        const rect = canvasRect();
        const next = { x: point.clientX - (rect?.left ?? 0), y: point.clientY - (rect?.top ?? 0), at: [p.x - LIGHT_WIDTH, p.y - 15] as XY, pass: n.name };
        setTimeout(() => setLightMenu(next)); // 離した直後の click がメニューを閉じるので、そのあとに開く
        return;
      }
      // グループの中で、描画ノードの「Mesh」の〇から引き抜いたら、入口からの線を切る (1 本のとき)
      if (fromHandle === MESH_HANDLE && n?.kind === 'pass') {
        const a = state.from ? flow.flowToScreenPosition(state.from) : null;
        const own = isGateId(state.fromNode.id) ? [] : (view?.edges ?? []).filter((x) => x.kind === 'mesh' && x.target === fromId);
        if (a && own.length === 1 && Math.hypot(point.clientX - a.x, point.clientY - a.y) > 15) cutEdgesRef.current([own[0].id]);
        return;
      }
      // 受け取る〇を真ん中からつまんで、何もない所で離したら、その線を切る (押しただけでは切らない)
      const taken = /^(in|thru):(\d+)$/.exec(fromHandle);
      if (n?.kind === 'pass' && taken) {
        const own = `${taken[1] === 'in' ? 'r' : 't'}:${n.name}:${taken[2]}`;
        const id = model?.edges.some((x) => x.id === own) ? own : `v:${n.name}:${taken[2]}`;
        // View のない先頭の〇なら、そこに View を作ってつなぐ
        if (taken[1] === 'thru' && !model?.edges.some((x) => x.id === id) && bareHeads(graph.graph, n.name, Number(taken[2])).length > 0)
          return void apply(addViews(graph.graph, n.name, [Number(taken[2])], typeOf, [p.x - 75, p.y - 60]), msg('addViewTo', n.name));
        const a = state.from ? flow.flowToScreenPosition(state.from) : null;
        if (a && Math.hypot(point.clientX - a.x, point.clientY - a.y) > 15 && model?.edges.some((x) => x.id === id)) cutEdgesRef.current([id]);
        return;
      }
      if (n?.kind === 'pass' && fromHandle.startsWith('state:'))
        return void apply(withStateNode(graph.graph, n.name, fromHandle.slice(6), [p.x - 230, p.y - 15]), msg('makeStateNodeFor', n.name, stateKindOf(fromHandle.slice(6)) === 'depth' ? 'Depth State' : 'Blend State'));
      // 定数 / サンプラーの〇を何もない所で離したら、そこにノードを作ってつなぐ
      const from = /^(const|samp):(.+)$/.exec(fromHandle);
      if (n?.kind === 'pass' && from) {
        const isConst = from[1] === 'const';
        const row = portTypes?.passes[n.name];
        const base = (isConst ? row?.constants.find((c) => c.index === Number(from[2]))?.name : row?.samplers.find((s) => s.register === from[2])?.name) ?? (isConst ? 'consts' : 'sampler');
        const made = withSourceNode(graph.graph, isConst ? 'constant' : 'sampler', n.name, base, [p.x - 200, p.y - 15]);
        void apply(isConst ? linkConstant(made.graph, n.name, Number(from[2]), made.link) : linkSampler(made.graph, n.name, from[2], made.link), msg('makeNodeAndConnect', base));
        return;
      }
      if (n?.kind !== 'pass' || fromHandle !== 'out:new') return;
      const pd = model?.nodes.find((x) => x.id === `pass:${n.name}`)?.data;
      if (pd?.kind === 'pass' && pd.type !== 'Copy') {
        const made = addResource(withShownPositions(graph.graph), 'texture', [p.x, p.y - 20]);
        requestPort({ pass: n.name, kind: 'output', name: made.name, link: made.name, graph: made.graph });
        return;
      }
      const r = addOutput(withShownPositions(graph.graph), n.name, [p.x, p.y - 20]);
      if ('error' in r) return setStatus({ kind: 'error', text: r.error });
      void apply(r.graph, r.label).then((ok) => ok && studioStore.select({ kind: 'resource', name: r.resource }));
    },
    [graph, model, portTypes, apply, flow, nodes, linkMesh, meshView, picked, view, typeOf],
  );

  // moved: 線のつなぎ替えのとき、元の線を外したグラフ
  const onConnect = useCallback(
    (c0: Connection, moved?: JsonObject) => {
      if (!graph) return;
      const base = moved ?? graph.graph;
      const c = realLink(c0);
      if (parseLightId(c.source) !== null) return linkLightRef.current(c.source, c.target);
      if (isMeshSource(c.source)) return meshView ? linkMeshTo(meshSource(meshView, c.source, c.sourceHandle ?? 'out', picked), c.target) : undefined;
      if (c.sourceHandle === MESH_HANDLE) return void linkInsideRef.current(c.source, c.target);
      if (isViewId(c.source)) {
        const d = model?.nodes.find((n) => n.id === c.source)?.data;
        const row = d?.kind === 'view' ? d.rows[Number((c.sourceHandle ?? '').slice(4))] : undefined;
        if (!row || d?.kind !== 'view') return;
        const to = c.target.slice(5);
        // 未接続の View を、そのテクスチャに描き始めているノードへつなぐ (同じノードの分は、まとめてつなぐ)
        if (row.free && row.pass === to && c.targetHandle === `thru:${row.index}`)
          return void apply(addViews(graph.graph, to, d.rows.filter((x) => x.free && x.pass === to).map((x) => x.index)), msg('connectViewLabel', to));
        const r = connectHead(graph.graph, row.pass, row.index, to, c.targetHandle ?? '', typeOf);
        if ('error' in r) return setStatus({ kind: 'error', text: r.error });
        return void apply(moveViews(graph.graph, r.graph, to), msg('changeFirstLabel', r.label));
      }
      const toNew = c.targetHandle === 'in:new';
      const src = parseSourceId(c.source);
      if (src && toNew) {
        const link = src.kind === 'const' ? `const:${src.name}` : src.name;
        return requestPort({ pass: c.target.slice(5), kind: src.kind === 'sampler' ? 'sampler' : 'constant', name: src.kind === 'builtin' ? `${src.name}Constants` : src.name, link, graph: moved });
      }
      if (src) {
        const linked = connectSource(base, c.source, c.target, c.targetHandle ?? '');
        if (linked) void apply(linked.graph, linked.label);
        return;
      }
      const [sp, tp] = [parseNodeId(c.source), parseNodeId(c.target)];
      if (toNew && sp?.kind === 'pass' && tp?.kind === 'pass') {
        const d = model?.nodes.find((n) => n.id === c.target)?.data;
        const copy = d?.kind === 'pass' && d.type === 'Copy';
        const r = connectNewInput(base, sp.name, c.sourceHandle ?? '', tp.name, typeOf, copy ? 'CopySrc' : undefined);
        if ('error' in r) return setStatus({ kind: 'error', text: r.error });
        if (copy) return void apply(r.graph, msg('connectLabel', r.label));
        return requestPort({ pass: tp.name, kind: 'input', name: r.res, link: r.res, graph: r.graph });
      }
      const from = model?.nodes.find((n) => n.id === c.source)?.data;
      if (from?.kind === 'resource' && from.resKind === 'texture' && !isWritten(base, from.name))
        return setStatus({ kind: 'error', text: tr('textureStillEmpty', from.name, from.name) });
      // 「＋」につないだら、シェーダーに宣言を書き足して〇を作る (Copy のパスと、深度に書く出力は宣言がいらない)
      const passName = parseNodeId(toNew ? c.target : c.source);
      const resName = parseNodeId(toNew ? c.source : c.target);
      const pd = passName?.kind === 'pass' ? model?.nodes.find((n) => n.id === `pass:${passName.name}`)?.data : undefined;
      if (passName && resName && pd?.kind === 'pass' && pd.type !== 'Copy' && (toNew || c.sourceHandle === 'out:new')) {
        const res = model?.nodes.find((n) => n.id === `res:${resName.name}`)?.data;
        const depth = res?.kind === 'resource' && res.format.startsWith('D');
        if (toNew || !depth) return requestPort({ pass: passName.name, kind: toNew ? 'input' : 'output', name: resName.name.replace(/^\$/, ''), link: resName.name, graph: moved });
      }
      const r = connect(base, c.source, c.sourceHandle ?? '', c.target, c.targetHandle ?? '', typeOf);
      if ('error' in r) return setStatus({ kind: 'error', text: r.error });
      const label = msg('connectLabel', r.label);
      // 新しい入力 (「+ 入力」へつないだ) は、パイプラインのテーブルが足りなければ広げてから送る
      const t = parseNodeId(c.target);
      if (t?.kind === 'pass' && c.targetHandle === 'in:new') {
        setStatus({ kind: 'busy', text: `${label}…` });
        void applyInputGraph(r.graph, t.name, label).then((err) => setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: label }));
        return;
      }
      void apply(r.graph, label);
    },
    [graph, model, portTypes, nodes, apply, linkMeshTo, typeOf, meshView, picked, tr],
  );

  onConnectRef.current = onConnect;

  // Delete / Backspace: 選んだノードを消す (deleteNodes)。ここへ来るのは、消せるノードを選んでいないとき。
  // 線を切る。メッシュや画面のノードを選んでいれば、そのノードにつながる線を切る
  const onBeforeDelete = useCallback(async ({ edges: de }: { nodes: Node[]; edges: Edge[] }) => ({ nodes: [], edges: de }), []);
  const cutEdges = useCallback(
    (list0: string[]) => {
      const lights = list0.map(parseLightEdge).filter((x) => x !== null);
      const list = cuttable(list0).filter((id) => parseLightEdge(id) === null);
      if (list0.length > 0 && list.length + lights.length === 0) return setStatus({ kind: 'error', text: tr('viewLineNote') });
      if (!graph || list.length + lights.length === 0) return;
      const ids = new Set(list);
      const lines = (view?.meshEdges ?? []).filter((e) => ids.has(e.id));
      // グループの中の、入口の〇からの線: 〇のつながりを外し、入っているメッシュもそのノードでは描かない
      const inner = list.map(parsePortEdge).filter((x) => x !== null);
      const mesh = [...lines.flatMap((e) => e.items), ...(meshes?.edges ?? []).filter((e) => inner.some((x) => (e.port ?? '') === x.port && e.target === x.pass))];
      const made = inner.filter((x) => x.port);
      const own = ids.size - lines.length - inner.length + made.length;
      void (async () => {
        const next = made.reduce((p, x) => Object.fromEntries(Object.entries(p).map(([n, l]) => [n, unlinkPort(l, x.port, x.pass)])), meshPorts);
        const cut = removeEdges(graph.graph, [...ids], typeOf);
        if (own > 0 && !(await apply(made.length > 0 ? withMeshPorts(cut, next) : cut, msg('cutLines', own)))) return;
        const cur = studioStore.get().scene?.scene;
        if (cur && mesh.length + lights.length > 0)
          await editScene(disconnectLights(disconnectMeshes(cur, mesh, slotsOf), lights, lightUses, lightTypes), [mesh.length ? msg('cutMeshLines', mesh.length) : '', lights.length ? msg('cutLightLines', lights.length) : ''].filter(Boolean).join(', '));
      })();
    },
    [graph, apply, view, meshes, meshPorts, editScene, slotsOf, typeOf, lightUses, lightTypes, tr],
  );
  cutEdgesRef.current = cutEdges;
  const onDelete = useCallback(({ edges: de }: { nodes: Node[]; edges: Edge[] }) => cutEdges(de.map((e) => e.id)), [cutEdges]);
  // 線の端を何もない所で離したら切る (押しただけでは切らない)
  const reconnectFrom = useRef<Point>({ x: 0, y: 0 });
  const onReconnectEnd = useCallback(
    (e: MouseEvent | TouchEvent, edge: Edge, _type: unknown, state: FinalConnectionState) => {
      reconnecting.current = false;
      const p = 'changedTouches' in e ? e.changedTouches[0] : e;
      const moved = Math.hypot(p.clientX - reconnectFrom.current.x, p.clientY - reconnectFrom.current.y);
      if (!state.isValid && !state.toNode && moved > 15) cutEdges([edge.id]);
    },
    [cutEdges],
  );
  // Alt + ドラッグ: なぞった線をまとめて切る。React Flow のドラッグより先に受け取る
  const startKnife = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.altKey || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const root = e.currentTarget;
    const win = windowOf(root); // 別ウィンドウに出していれば、その窓
    const stroke: Point[] = [{ x: e.clientX, y: e.clientY }];
    setKnife([...stroke]);
    const move = (ev: PointerEvent) => {
      const last = stroke[stroke.length - 1];
      if (Math.hypot(ev.clientX - last.x, ev.clientY - last.y) < 4) return;
      stroke.push({ x: ev.clientX, y: ev.clientY });
      setKnife([...stroke]);
    };
    const finish = (ev: Event) => {
      win.removeEventListener('pointermove', move, true);
      win.removeEventListener('pointerup', finish, true);
      win.removeEventListener('pointercancel', finish, true);
      win.removeEventListener('keydown', cancel, true);
      setKnife(null);
      if (ev.type !== 'pointerup') return;
      const ids = edgesCrossing(root, stroke);
      if (ids.length > 0) cutEdges(ids);
      else if (stroke.length > 1) setStatus({ kind: 'ok', text: tr('noLinesToCut') });
    };
    const cancel = (ev: KeyboardEvent) => ev.key === 'Escape' && finish(ev);
    win.addEventListener('pointermove', move, true);
    win.addEventListener('pointerup', finish, true);
    win.addEventListener('pointercancel', finish, true);
    win.addEventListener('keydown', cancel, true);
  };
  const onEdgeContextMenu = (e: React.MouseEvent, edge: Edge) => {
    e.preventDefault();
    const rect = canvasRect();
    setMenu(null);
    setNodeMenu(null);
    setSourceMenu(null);
    // 選んだ線の上なら、選んだ線をまとめて切る
    const ids = selectedEdges.has(edge.id) ? edges.filter((x) => selectedEdges.has(x.id)).map((x) => x.id) : [edge.id];
    setEdgeMenu({ x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0), ids });
  };
  // ノードを消す (グループは中のノードごと、View は表示だけ)。消せるものがなければ false
  const deleteNodes = (ids: string[]): boolean => {
    if (!graph) return false;
    const list = deletable(graph.graph, ids);
    const views = viewNodes(ids);
    const count = list.length + views.length;
    if (count === 0) return false;
    const name = ids.length === 1 ? (parseGroupId(ids[0]) ?? ids[0].replace(/^\w+:/, '')) : tr('nodeCount', count);
    const rest = views.length > 0 ? removeViews(graph.graph, views) : graph.graph;
    void apply(list.length > 0 ? removeNodes(rest, list) : rest, list.length > 0 ? msg('deleteColon', name) : msg('removeViews', views.length));
    clearSelection();
    return true;
  };

  const onNodeClick = useCallback((_: unknown, node: Node) => pickNode(node.id), []);

  // ---- グループ ----
  const home = useRef<{ x: number; y: number; zoom: number } | null>(null); // 中に入る前の画面の位置
  const [naming, setNaming] = useState<{ x: number; y: number; name: string; port?: string } | null>(null);
  const [portMenu, setPortMenu] = useState<{ x: number; y: number; port: string } | null>(null);
  const clearSelection = () => {
    setSelectedEdges(new Set());
    setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
    setLocalSel('');
    studioStore.select(null);
  };
  const enter = (name: string) => {
    if (!inside) home.current = flow.getViewport();
    clearSelection();
    setInside(name);
  };
  const leave = () => {
    clearSelection();
    setInside('');
  };
  // 中に入ったら全体を表示し、出たら元の位置に戻す
  const lastInside = useRef('');
  useEffect(() => {
    if (lastInside.current === inside) return;
    lastInside.current = inside;
    const back = home.current;
    const id = setTimeout(() => (inside || !back ? void flow.fitView({ padding: 0.15 }) : void flow.setViewport(back)), 60);
    return () => clearTimeout(id);
  }, [inside, flow]);
  const viewNodes = (ids: string[]) => (model?.nodes ?? []).filter((n) => isViewId(n.id) && ids.includes(n.id));
  const doJoinViews = (ids: string[]) => {
    const list = viewNodes(ids);
    if (!graph || list.length < 2) return;
    void apply(joinViews(graph.graph, list), msg('mergeViews', list.length));
    clearSelection();
  };
  const doSplitViews = (ids: string[]) => {
    if (!graph) return;
    const list = viewNodes(ids).filter((n) => n.data.kind === 'view' && n.data.rows.length > 1);
    if (list.length === 0) return;
    void apply(splitViews(graph.graph, list), msg('splitViews'));
    clearSelection();
  };
  const doGroup = (ids: string[]) => {
    if (!graph) return;
    if (ids.length > 1 && ids.every(isViewId)) return doJoinViews(ids);
    if (inside) return setStatus({ kind: 'error', text: tr('noNestedGroups') });
    const r = groupNodes(withShownPositions(graph.graph), ids);
    if ('error' in r) return setStatus({ kind: 'error', text: r.error });
    const made = !groups[r.name];
    void apply(r.graph, msg('groupInto', r.name, r.count)).then((ok) => {
      if (!ok) return;
      clearSelection();
      setLocalSel(groupId(r.name));
      if (made) requestAnimationFrame(() => openNaming(r.name));
    });
  };
  const doUngroup = (names: string[]) => {
    if (!graph || names.length === 0) return;
    void apply(names.reduce(ungroup, withShownPositions(graph.graph)), msg('ungroupLabel', names.join(', ')));
    setLocalSel('');
  };
  const openNaming = (name: string) => {
    const root = canvasRect();
    const el = wrapper.current?.querySelector(`.react-flow__node[data-id="${groupId(name)}"]`)?.getBoundingClientRect();
    setNaming({ x: (el?.left ?? root?.left ?? 0) - (root?.left ?? 0), y: (el?.top ?? root?.top ?? 0) - (root?.top ?? 0) + (el ? 24 : 40), name });
  };
  // 入口のメッシュの〇: 足す、名前を変える、消す
  const at = (e: React.MouseEvent) => {
    const root = canvasRect();
    return { x: e.clientX - (root?.left ?? 0), y: e.clientY - (root?.top ?? 0) };
  };
  nodeActions.addMeshPort = () => {
    const list = meshPorts[inside] ?? [];
    const name = uniquePortName(list);
    setPorts([...list, { id: newPortId(), name, to: [] }], msg('addEntryPort', name));
  };
  nodeActions.renameMeshPort = (e, id) => {
    setPortMenu(null);
    setNaming({ ...at(e), name: portOf(id)?.name ?? '', port: id });
  };
  nodeActions.meshPortMenu = (e, id) => {
    setNodeMenu(null);
    setPortMenu({ ...at(e), port: id });
  };
  const doRenamePort = (id: string, to: string) => {
    setNaming(null);
    const list = meshPorts[inside] ?? [];
    const name = to.trim();
    const from = portOf(id)?.name ?? '';
    if (name === from) return;
    if (!name) return setStatus({ kind: 'error', text: tr('nameEmpty') });
    if (list.some((p) => p.name === name)) return setStatus({ kind: 'error', text: tr('entryPortExists', name) });
    setPorts(list.map((p) => (p.id === id ? { ...p, name } : p)), msg('entryPortRename', from, name));
  };
  const doRename = (from: string, to: string) => {
    setNaming(null);
    if (!graph || to.trim() === from) return;
    const r = renameGroup(graph.graph, from, to);
    if (typeof r === 'string') return setStatus({ kind: 'error', text: r });
    void apply(r, msg('groupRename', from, to.trim()));
    if (inside === from) {
      insideRef.current = to.trim();
      lastInside.current = to.trim(); // 名前が変わるだけなので、画面は動かさない
      setInside(to.trim());
    } else setLocalSel(groupId(to.trim()));
  };

  const relayout = useCallback(() => {
    if (!graph || !model || !view) return;
    // 見えているノードだけを並べ直す。グループの中 (外) の位置と、メッシュ以外の位置は保つ
    const kept = Object.fromEntries(Object.entries(savedPositions(graph.graph)).filter(([id]) => (inside ? !id.startsWith(`${groupId(inside)}|`) : !isMeshSource(id))));
    const own = Object.fromEntries(model.nodes.flatMap((n) => (positions[n.id] ? [[n.id, positions[n.id]]] : [])));
    void apply(withPositions(graph.graph, { ...own, ...kept, ...orderViews(view.nodes, view.edges, autoLayout(view)) }), msg('autoLayout')).then(() => requestAnimationFrame(() => flow.fitView({ padding: 0.15 })));
  }, [graph, model, view, positions, inside, apply, flow]);

  // メニューの位置の基準 (メニューはキャンバスの中に置く)
  const canvasRect = () => (wrapper.current?.querySelector('.node-editor-canvas') ?? wrapper.current)?.getBoundingClientRect();

  // ---- 追加 (右クリックのメニュー、ヘッダーのボタン) ----
  const onPaneContextMenu = useCallback(
    (e: MouseEvent | React.MouseEvent) => {
      e.preventDefault();
      const rect = canvasRect();
      const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      setMenu({ x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0), at: [p.x, p.y] });
    },
    [flow],
  );

  // ---- ノードの結果を表示する (右クリックのメニュー) ----
  const onNodeContextMenu = useCallback((e: React.MouseEvent, node: Node) => {
    e.preventDefault();
    const rect = canvasRect();
    setMenu(null);
    setNodeMenu({ x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0), nodeId: node.id, screen: { x: e.screenX, y: e.screenY } });
    pickNode(node.id);
  }, []);

  const showInViewport = (t: PreviewTarget) => {
    setNodeMenu(null);
    showInViewer(t.resource, t.format, t.after, t.group);
    if (!studioStore.get().viewportFloating) showPanel('viewport');
    setStatus({ kind: 'ok', text: tr('shownInViewport', resultLabel(t)) });
  };
  const showInWindow = (t: PreviewTarget, at: { x: number; y: number }) => {
    setNodeMenu(null);
    void openPreview(t.resource, t.format, at, { ...defaultsFor(t.resource, t.format), after: t.after ?? '', group: t.group ?? '' }).then((err) =>
      setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: tr('shownInWindow', resultLabel(t)) }),
    );
  };
  const showInTab = (t: PreviewTarget) => {
    setNodeMenu(null);
    openPreviewTab(t.resource, t.format, t.after, t.group);
    setStatus({ kind: 'ok', text: tr('shownInTab', resultLabel(t)) });
  };
  // 新しいシェーダーを作ってパスにつなぐ: パイプラインを複製し、ステージを新しいシェーダーに差し替えて、パスのパイプラインにする
  const connectNewShader = async (pass: string, pipeline: string, stage: Stage, shaderPath: string, open = true) => {
    if (!graph) return;
    const base = shaderPath.slice(shaderPath.lastIndexOf('/') + 1).replace(/\.(vs|ps|cs)\.hlsl$/i, '').replace(/\.hlsl$/i, '');
    const newPipeline = `pipelines/${base}.json`;
    const src = (await call('asset.read', { path: pipeline })).text;
    await call('asset.write', { path: newPipeline, text: withShaderFile(src, stage, shaderPath), create: true });
    const next = JSON.parse(JSON.stringify(graph.graph)) as JsonObject;
    for (const p of (next.passes as JsonObject[]) ?? []) if (p.name === pass) p.pipeline = newPipeline;
    if (!(await apply(next, msg('newShaderLabel', pass, fileName(shaderPath))))) throw new Error(tr('replacePipelineFailed'));
    await loadPipelineShaders([...new Set([...graph.pipelines, newPipeline])]);
    if (open) openAssetTab(shaderPath);
  };

  // ---- シェーダーの中 (shadergraph/) ----
  const [shaderPass, setShaderPass] = useState(''); // 中を開いているパス
  const [nodeShader, setNodeShader] = useState(''); // ノードで作るかを聞いているパス
  const shaderInfo = (name: string) => {
    const p = ((graph?.graph.passes ?? []) as JsonObject[]).find((x) => x.name === name);
    const files = p?.pipeline ? pipelineShaders[String(p.pipeline)] : undefined;
    return p && files?.ps ? { pipeline: String(p.pipeline), ps: files.ps, vs: files.vs ?? '', mesh: !!(p.content as JsonObject | undefined)?.drawList } : null;
  };
  shaderInfoRef.current = shaderInfo;
  const openShader = async (name: string) => {
    setNodeMenu(null);
    const info = shaderInfo(name);
    if (!info) return setStatus({ kind: 'error', text: tr('noPixelShader', name) });
    try {
      if (isGenerated(await readText(info.ps))) setShaderPass(name);
      else setNodeShader(name);
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };
  const openShaderRef = useRef(openShader);
  openShaderRef.current = openShader;
  useEffect(() => {
    setShaderOpener((name) => {
      showPanel('nodes');
      void openShaderRef.current(name);
    });
    return () => setShaderOpener(null);
  }, []);
  const shaderOf = shaderPass ? shaderInfo(shaderPass) : null;
  useEffect(() => {
    if (shaderPass && !shaderOf) setShaderPass(''); // 元に戻すなどで、パスやシェーダーがなくなった
  }, [shaderPass, shaderOf]);

  const ROLE_LABEL: Record<PreviewTarget['role'], string> = { resource: '', output: tr('output'), input: tr('input') };
  // 結果を表示するメニューの行 (パス、リソース、グループで同じ)
  const resultRows = (targets: PreviewTarget[], screen: { x: number; y: number }) =>
    targets.map((t) => (
      <div key={t.resource} className="rf-menu-row">
        <span className="rf-menu-label" title={t.after ? tr('snapshotTitle', t.format, t.after) : t.format}>
          {ROLE_LABEL[t.role] && <span className="rf-menu-role">{ROLE_LABEL[t.role]}</span>}
          {t.resource === '$backbuffer' ? tr('screen') : t.resource}
        </span>
        <button onClick={() => showInViewport(t)} title={tr('showInViewportTitle')}>
          {tr('panelViewport')}
        </button>
        <button onClick={() => showInTab(t)} title={tr('showInTabTitle')}>
          {tr('tab')}
        </button>
        <button onClick={() => showInWindow(t, screen)} title={tr('showInWindowTitle')}>
          {tr('separateWindow')}
        </button>
      </div>
    ));

  // 今表示しているノードの位置をグラフの editor.nodes に入れる。ノードを足す前に使う
  // (位置を保存していないグラフに 1 つだけ位置を足すと、ほかのノードが自動配置で並び直して動いてしまう)
  const withShownPositions = (g: JsonObject): JsonObject => {
    const shown: Record<string, XY> = {};
    for (const [id, p] of Object.entries(positions)) if (!isViewId(id)) shown[posKey(id)] = p; // 畳んで見えていないノードも
    for (const n of nodes) if (!isViewId(n.id)) shown[posKey(n.id)] = [n.position.x, n.position.y];
    return withPositions(g, { ...shown, ...savedPositions(g) });
  };

  const centerOfView = (): XY => {
    const rect = canvasRect();
    const p = flow.screenToFlowPosition({ x: (rect?.left ?? 0) + (rect?.width ?? 400) / 2, y: (rect?.top ?? 0) + (rect?.height ?? 300) / 2 });
    // すでにノードがある所なら、下の空いている所まで下げる (続けて足したときに、前のノードを隠さない)
    const at: XY = [p.x - 100, p.y - 40];
    const size = { w: 300, h: 170 };
    // シェーダーを読み終わるまでは定数やライトの行がまだ出ていないので、その分を見込む
    const pending = (n: Node) => n.id.startsWith('pass:') && !portTypes?.passes[n.id.slice(5)];
    const heightOf = (n: Node) => Math.max(n.measured?.height ?? 100, model?.nodes.find((x) => x.id === n.id)?.height ?? 0) + (pending(n) ? ROW_HEIGHT * 7 : 0);
    for (let i = 0; i < 100; ++i) {
      const hit = nodes.find((n) => {
        const w = n.measured?.width ?? 200;
        const h = heightOf(n);
        return n.position.x < at[0] + size.w && at[0] < n.position.x + w && n.position.y < at[1] + size.h && at[1] < n.position.y + h;
      });
      if (!hit) break;
      at[1] = hit.position.y + heightOf(hit) + 40;
    }
    return at;
  };

  const doAddPass = (kind: PassKind, at: XY) => {
    setMenu(null);
    if (!graph) return;
    const pipeline = graph.pipelines.find((p) => (kind === 'Compute' ? /compute|cs/i.test(p) : !/compute|cs/i.test(p))) ?? graph.pipelines[0] ?? '';
    const r = addPass(withShownPositions(graph.graph), kind, pipeline, at);
    void apply(r.graph, msg('addPassLabel', r.name)).then((ok) => ok && (void adoptPasses([{ to: r.name }]), studioStore.select({ kind: 'pass', name: r.name })));
  };
  // 描画ノード: 既定の VS / PS / パイプラインをテンプレートから作り、メッシュを描くパス (layer = ノードの名前) を加える
  // 作ったら描画レイヤーの名前を返す
  const doAddDrawNode = async (at: XY): Promise<string | null> => {
    setMenu(null);
    if (!graph) return null;
    try {
      const files = (await call('asset.list', { dir: '', extensions: ['.hlsl', '.json'] })).files;
      const n = drawNodeNames(graph.graph, files);
      setStatus({ kind: 'busy', text: tr('creatingDrawNode', n.name) });
      await call('asset.create', { template: 'shader.draw.vs', path: n.vs });
      await call('asset.create', { template: 'shader.draw.ps', path: n.ps });
      await call('asset.create', { template: 'pipeline.draw', path: n.pipeline, shader: n.ps, vs: n.vs });
      if (!(await apply(addDrawPass(withShownPositions(graph.graph), n.name, n.pipeline, at), msg('addDrawNodeLabel', n.name)))) return null;
      await adoptPasses([{ to: n.name }]);
      studioStore.select({ kind: 'pass', name: n.name });
      void loadPipelineShaders([...graph.pipelines, n.pipeline]);
      setStatus({
        kind: 'ok',
        text:
          tr('drawNodeAdded', n.name, n.vs, n.ps, n.pipeline),
      });
      return n.name;
    } catch (e) {
      setStatus({ kind: 'error', text: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
  const doAddSource = (kind: 'constant' | 'sampler', at: XY) => {
    setMenu(null);
    if (!graph) return;
    const r = withSourceNode(graph.graph, kind, '', kind === 'constant' ? 'consts' : 'sampler', at);
    void apply(r.graph, msg('addSourceNode', kind === 'constant' ? msg('constants') : msg('portSampler')));
  };
  const doAddState = (kind: StateKind, at: XY) => {
    setMenu(null);
    if (graph) void apply(addStateNode(withShownPositions(graph.graph), kind, at).graph, msg('addNodeOf', kind === 'depth' ? 'Depth State' : 'Blend State'));
  };
  const splitIo = (pass: string) => {
    setNodeMenu(null);
    const ports = portTypes?.passes[pass];
    const open = [ports?.io, ports?.shader].find((f) => !!f && dirtyFiles.has(f));
    if (open) return setStatus({ kind: 'error', text: tr('saveFirst', fileName(open)) });
    call('pass.splitIo', { pass })
      .then((r) => {
        setStatus({ kind: 'ok', text: r.changed ? tr('ioSplitDone', r.io) : tr('nothingToSplit') });
        void syncPorts().then(loadPortTypes);
      })
      .catch((e) => setStatus({ kind: 'error', text: errorText(e) }));
  };
  const doAddResource = (kind: 'texture' | 'buffer', at: XY) => {
    setMenu(null);
    if (!graph) return;
    const r = addResource(withShownPositions(graph.graph), kind, at);
    void apply(r.graph, msg('addResourceLabel', r.name)).then((ok) => ok && studioStore.select({ kind: 'resource', name: r.name }));
  };

  // ---- コピー / 貼り付け / 複製 ----
  const projectFile = () => studioStore.get().project?.file ?? '';
  // メニューを開いたノード。複数選んだ中の 1 つなら、選んだノードすべて
  const copyTargets = (nodeId?: string): string[] => {
    const picked = nodes.filter((n) => n.selected).map((n) => n.id);
    return nodeId && !picked.includes(nodeId) ? [nodeId] : picked;
  };
  const makeClip = (ids: string[]): NodeClip | null => {
    if (!graph || ids.length === 0) return null;
    const clip = copyNodes(graph.graph, ids, { ...positions, ...Object.fromEntries(nodes.map((n) => [n.id, [n.position.x, n.position.y] as XY])) });
    if (!clip) setStatus({ kind: 'error', text: tr('copyableKinds') });
    return clip;
  };
  const doCopy = (ids: string[]) => {
    const clip = makeClip(ids);
    if (!clip) return;
    clipboard = { clip, project: projectFile() };
    setStatus({ kind: 'ok', text: tr('nodesCopied', clip.count) });
  };
  const insertClip = async (clip: NodeClip, at: XY | { offset: number }, verb: string) => {
    if (!graph) return;
    const r = pasteNodes(withShownPositions(graph.graph), clip, at, !inside);
    pastedIds.current = new Set(r.ids);
    if (!(await apply(r.graph, `${verb}: ${r.label}`))) {
      pastedIds.current = null;
      return;
    }
    await adoptPasses(r.passes);
    setSelectedEdges(new Set()); // 元の線を選んだままにしない (続けて Delete を押したときに消えるため)
    if (r.ids.length === 1) pickNode(r.ids[0]);
    else {
      setLocalSel('');
      studioStore.select(null);
    }
  };
  const pasteCount = useRef({ key: '', n: 0 });
  const doPaste = (at: XY) => {
    if (!clipboard) return setStatus({ kind: 'error', text: tr('nothingCopied') });
    if (clipboard.project !== projectFile()) return setStatus({ kind: 'error', text: tr('copiedElsewhere') });
    // 同じ所に続けて貼り付けたら、重ならないようにずらす
    const key = at.map(Math.round).join();
    pasteCount.current = { key, n: pasteCount.current.key === key ? pasteCount.current.n + 1 : 0 };
    const d = pasteCount.current.n * 40;
    void insertClip(clipboard.clip, [at[0] + d, at[1] + d], msg('paste'));
  };
  const doDuplicate = (ids: string[]) => {
    const clip = makeClip(ids);
    if (clip) void insertClip(clip, { offset: 40 }, msg('duplicate'));
  };
  // キーは、最後に押した所がこのパネルのときだけ受ける。貼り付ける場所はマウスの位置
  const pointer = useRef<Point | null>(null);
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (shaderPass) return; // シェーダーの中の画面が受ける
    if (e.altKey || e.metaKey) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest?.('input:not([type=checkbox]), textarea, select, .monaco-editor, [contenteditable=true]')) return;
    if (e.ctrlKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      if (e.repeat) return;
      const ids = nodes.filter((n) => n.selected).map((n) => n.id);
      if (!e.shiftKey) return doGroup(ids);
      doSplitViews(ids);
      return doUngroup(ids.map(parseGroupId).filter((n): n is string => n !== null));
    }
    if (e.shiftKey) return;
    if (!e.ctrlKey) {
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.repeat) return;
      e.preventDefault();
      // 束の一覧で選んだメッシュは、そのメッシュの線だけを切る (束のほかのメッシュはそのまま)
      const inBundle = [...picked].filter((x) => meshView?.bundleOf.has(x));
      const cur = studioStore.get().scene?.scene;
      if (showMeshes && inBundle.length > 0 && cur && !flow.getNodes().some((n) => n.selected) && !flow.getEdges().some((x) => x.selected)) {
        const lines = (meshes?.edges ?? []).filter((x) => inBundle.includes(x.objectId));
        if (lines.length > 0) void editScene(disconnectMeshes(cur, lines, slotsOf), msg('cutMeshLines', lines.length));
        return;
      }
      if (deleteNodes(flow.getNodes().filter((n) => n.selected).map((n) => n.id))) return void flowStore.setState({ nodesSelectionActive: false });
      void flow.deleteElements({ nodes: flow.getNodes().filter((n) => n.selected), edges: flow.getEdges().filter((x) => x.selected) });
      flowStore.setState({ nodesSelectionActive: false });
      return;
    }
    const key = e.key.toLowerCase();
    if (key !== 'c' && key !== 'v' && key !== 'd') return;
    if (key === 'c' && windowOf(t).getSelection()?.toString()) return; // 文字を選んでいれば、そのコピーを優先する
    e.preventDefault();
    if (e.repeat) return;
    if (key === 'c') doCopy(copyTargets());
    else if (key === 'd') doDuplicate(copyTargets());
    else {
      const p = pointer.current && flow.screenToFlowPosition(pointer.current);
      doPaste(p ? [p.x, p.y] : centerOfView());
    }
  };
  useEffect(() => {
    let active = false;
    const down = (e: PointerEvent) => (active = !!wrapper.current?.contains(e.target as globalThis.Node));
    const onKey = (e: KeyboardEvent) => {
      if (active) keys.current(e);
    };
    const stops = [listenAll('pointerdown', down, true), listenAll('keydown', onKey)];
    return () => stops.forEach((stop) => stop());
  }, []);

  if (!graph) return <div className="panel"><div className="placeholder">{tr('waitingForGraph')}</div></div>;

  const shaderGroup = Object.entries(groups).find(([, list]) => list.includes(`pass:${shaderPass}`))?.[0] ?? '';
  return (
    <>
    {shaderOf && (
      <ReactFlowProvider key={`${shaderPass}|${shaderOf.ps}`}>
        <ShaderGraphView
          pass={shaderPass}
          group={shaderGroup}
          shader={shaderOf.ps}
          vs={shaderOf.vs}
          mesh={shaderOf.mesh}
          ports={portTypes?.passes[shaderPass]}
          withNode={(kind, name) => withSourceNode(graph.graph, kind, shaderPass, name)}
          onLeave={(toRoot, message) => {
            setShaderPass('');
            if (toRoot && inside) leave();
            if (message) setStatus({ kind: 'ok', text: message });
          }}
        />
      </ReactFlowProvider>
    )}
    <div
      className="panel node-editor"
      style={shaderOf ? { display: 'none' } : undefined}
      ref={wrapper}
      onClick={() => {
        if (menu) setMenu(null);
        if (nodeMenu) setNodeMenu(null);
        if (sourceMenu) setSourceMenu(null);
        if (lightMenu) setLightMenu(null);
        if (edgeMenu) setEdgeMenu(null);
        if (naming) setNaming(null);
        if (portMenu) setPortMenu(null);
      }}
    >
      <header className="panel-header">
        <span className="panel-title">{tr('panelNodes')}</span>
        {/* 出たり消えたりでヘッダーが折り返すとキャンバスがずれるので、場所は常に取る */}
        <span
          className="unsaved-mark"
          style={graphUnsaved ? undefined : { visibility: 'hidden' }}
          title={tr('unsavedGraphTitle')}
        >
          {tr('unsavedDot')}
        </span>
        <span className="spacer" />
        <button
          className={showMeshes ? 'active' : ''}
          aria-pressed={showMeshes}
          onClick={() => {
            localStorage.setItem(SHOW_MESHES_KEY, showMeshes ? '0' : '1');
            setShowMeshes(!showMeshes);
          }}
          title={tr('showMeshesTitle')}
        >
          {tr('mesh')}
        </button>
        <button
          className={showLights ? 'active' : ''}
          aria-pressed={showLights}
          onClick={() => setShowLights(!showLights)}
          title={tr('showLightsTitle')}
        >
          {tr('light')}
        </button>
        <button
          className={showSources ? 'active' : ''}
          aria-pressed={showSources}
          onClick={() => {
            localStorage.setItem(SHOW_SOURCES_KEY, showSources ? '0' : '1');
            setShowSources(!showSources);
          }}
          title={tr('showConstantsTitle')}
        >
          {tr('constantLines')}
        </button>
        <button onClick={() => void doAddDrawNode(centerOfView())} title={tr('addDrawNodeTitle')}>
          {tr('addDrawNode')}
        </button>
        <button onClick={() => doAddPass('Raster', centerOfView())} title={tr('addPassTitle')}>{tr('addPass')}</button>
        <button onClick={() => doAddResource('texture', centerOfView())} title={tr('addTextureTitle')}>{tr('addResource')}</button>
        <button onClick={() => void saveAll()} title={tr('saveGraphTitle')}>{tr('save')}</button>
        <button onClick={relayout} title={tr('autoLayoutTitle')}>{tr('autoLayout')}</button>
        <button onClick={() => flow.fitView({ padding: 0.15 })}>{tr('fitView')}</button>
      </header>
      <div
        className={`node-editor-canvas${knife ? ' cutting' : ''}`}
        onPointerDownCapture={startKnife}
        onPointerMove={(e) => (pointer.current = { x: e.clientX, y: e.clientY })}
        onPointerLeave={() => (pointer.current = null)}
        // React Flow は mousedown でドラッグを始めるので、切るときは渡さない
        onMouseDownCapture={(e) => {
          if (edgeMenu && !(e.target as HTMLElement).closest('.rf-menu')) setEdgeMenu(null);
          if (e.altKey && e.button === 0) e.stopPropagation();
        }}
      >
        {knife && (
          <svg className="rf-knife">
            <polyline points={knife.map((p) => `${p.x - (canvasRect()?.left ?? 0)},${p.y - (canvasRect()?.top ?? 0)}`).join(' ')} />
          </svg>
        )}
        {edgeMenu && (
          <FloatingMenu className="rf-menu" x={edgeMenu.x} y={edgeMenu.y}>
            <button
              onClick={() => {
                setEdgeMenu(null);
                cutEdges(edgeMenu.ids);
              }}
            >
              {tr('cutLineMenu')}{edgeMenu.ids.length > 1 ? tr('lineCount', edgeMenu.ids.length) : ''}
            </button>
            <div className="rf-menu-title">{tr('altDragHint')}</div>
          </FloatingMenu>
        )}
        {inside && (
          <div className="rf-crumbs">
            <button onClick={leave} title={tr('leaveGroupTitle')}>{tr('wholeGraph')}</button>
            <span>›</span>
            <button onClick={() => openNaming(inside)} title={tr('renameGroupTitle')}>{inside}</button>
          </div>
        )}
        {naming && (
          <FloatingMenu className="rf-menu" x={naming.x} y={naming.y}>
            <form
              className="rf-group-name"
              onSubmit={(e) => {
                e.preventDefault();
                const to = String(new FormData(e.currentTarget).get('name') ?? '');
                if (naming.port) doRenamePort(naming.port, to);
                else doRename(naming.name, to);
              }}
            >
              <input name="name" defaultValue={naming.name} autoFocus autoComplete="off" onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} aria-label={naming.port ? tr('entryPortName') : tr('groupName')} />
              <button type="submit">{tr('ok')}</button>
            </form>
          </FloatingMenu>
        )}
        {portMenu && (
          <FloatingMenu className="rf-menu" x={portMenu.x} y={portMenu.y}>
            <div className="rf-menu-title">{tr('entryPortSpace')}{portOf(portMenu.port)?.name}</div>
            <button onClick={(e) => nodeActions.renameMeshPort(e, portMenu.port)}>{tr('renameEllipsis')}</button>
            <button
              title={tr('entryPortDeleteTitle')}
              onClick={() => {
                setPortMenu(null);
                setPorts((meshPorts[inside] ?? []).filter((p) => p.id !== portMenu.port), msg('deleteEntryPort', portOf(portMenu.port)?.name));
              }}
            >
              {tr('deletePort')}
            </button>
          </FloatingMenu>
        )}
        {status.text && <div className={`inspector-status node-editor-status ${status.kind}`} title={tr('clickToClose', status.text)} onClick={() => setStatus({ kind: 'idle', text: '' })}>{plain(status.text).split('\n').slice(0, 3).join(' / ')}</div>}
        <VerticalContext.Provider value={verticalSides}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onReconnectStart={(e) => {
            reconnecting.current = true;
            reconnectFrom.current = { x: e.clientX, y: e.clientY };
          }}
          onReconnect={onReconnect}
          onReconnectEnd={onReconnectEnd}
          onEdgeContextMenu={onEdgeContextMenu}
          onEdgeClick={(_, edge) => {
            const res = edge.data?.res;
            if (typeof res === 'string' && res && !res.startsWith('$')) nodeActions.selectResource(res);
          }}
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          onConnect={onConnect}
          onConnectEnd={onConnectEnd}
          isValidConnection={isValidConnection}
          onBeforeDelete={onBeforeDelete}
          onDelete={onDelete}
          onNodeClick={onNodeClick}
          onNodeDoubleClick={(e, node) => {
            const name = parseGroupId(node.id);
            if (name !== null) enter(name);
            else if (node.id.startsWith('pass:') && !(e.target as HTMLElement).closest('button, select, input, .react-flow__handle')) void openShader(node.id.slice(5));
            else if (isGateId(node.id)) leave();
          }}
          zoomOnDoubleClick={false}
          onPaneClick={() => {
            setPortMenu(null);
            setMenu(null);
            setNodeMenu(null);
            setSourceMenu(null);
            setLocalSel('');
          }}
          onPaneContextMenu={(e) => {
            setNodeMenu(null);
            onPaneContextMenu(e);
          }}
          onNodeContextMenu={onNodeContextMenu}
          // 範囲で選んだあとは、選択の枠がノードを覆う。下にあるノードのメニューを出す (なければ何もない所と同じ)
          onSelectionContextMenu={(e) => {
            const el = windowOf(e.currentTarget).document.elementsFromPoint(e.clientX, e.clientY).find((x) => x.classList.contains('react-flow__node')) as HTMLElement | undefined;
            const node = nodes.find((n) => n.id === el?.dataset.id);
            if (node) return onNodeContextMenu(e, node);
            setNodeMenu(null);
            onPaneContextMenu(e);
          }}
          deleteKeyCode={null} // 別ウィンドウでは届かないので、自分で受ける (keys)
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          selectionOnDrag={lasso}
          panOnDrag={!lasso}
          autoPanOnSelection={false}
          colorMode="dark"
          minZoom={0.08}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} size={1} />
          <Controls showInteractive={false} />
        </ReactFlow>
        </VerticalContext.Provider>
        {nodeShader && shaderInfo(nodeShader) && (
          <NodeShaderDialog
            pass={nodeShader}
            shader={shaderInfo(nodeShader)!.ps}
            toon={
              shaderInfo(nodeShader)!.mesh &&
              ((((graph?.graph.passes ?? []) as JsonObject[]).find((p) => p.name === nodeShader)?.outputs ?? []) as JsonObject[]).filter((o) => String(o.as).startsWith('RTV')).length === 1
            }
            onCreate={async (name, toon) => {
              const info = shaderInfo(nodeShader)!;
              const io = portTypes?.passes[nodeShader]?.io ?? '';
              const open = [info.ps, io].find((f) => f && dirtyFiles.has(f));
              if (open) throw new Error(tr('saveFirst', fileName(open)));
              await createNodeShader({ pass: nodeShader, shader: info.ps, io, vs: info.vs, name, mesh: info.mesh, toon, connect: (path) => connectNewShader(nodeShader, info.pipeline, 'ps', path, false) });
              void syncPorts().then(loadPortTypes);
              setShaderPass(nodeShader);
            }}
            onOpenHlsl={() => {
              setNodeShader('');
              openAssetTab(shaderInfo(nodeShader)!.ps);
            }}
            onClose={() => setNodeShader('')}
          />
        )}
        {newShader && (
          <NewShaderDialog
            stage={newShader.stage}
            defaultName={`${newShader.pass.toLowerCase()}_custom`}
            title={tr('newShaderFor', newShader.pass)}
            note={tr('newShaderNote', fileName(newShader.pipeline), newShader.pass)}
            onCreated={(path) => connectNewShader(newShader.pass, newShader.pipeline, newShader.stage, path)}
            onClose={() => setNewShader(null)}
          />
        )}
        {menu && (
          <FloatingMenu className="rf-menu" x={menu.x} y={menu.y}>
            {clipboard && (
              <button
                onClick={() => {
                  setMenu(null);
                  doPaste(menu.at);
                }}
              >
                {tr('pasteOpen')}{clipboard.clip.count}{tr('pasteCount')}
              </button>
            )}
            <div className="rf-menu-title">{tr('addPassMenu')}</div>
            <button onClick={() => void doAddDrawNode(menu.at)} title={tr('drawNodeDefaultsTitle')}>{tr('drawNodeMesh')}</button>
            <button onClick={() => doAddPass('Raster', menu.at)}>{tr('rasterFullscreen')}</button>
            <button onClick={() => doAddPass('Compute', menu.at)}>Compute</button>
            <button onClick={() => doAddPass('Copy', menu.at)}>Copy</button>
            {lightTypes.length > 0 && <div className="rf-menu-title">{tr('addLightMenu')}</div>}
            {lightTypes.map((t) => (
              <button key={t.id} onClick={() => void doAddLight(t.id, menu.at)} title={tr('addLightToSceneTitle')}>{t.label}</button>
            ))}
            <div className="rf-menu-title">{tr('addResourceMenu')}</div>
            <button onClick={() => doAddResource('texture', menu.at)}>{tr('texture')}</button>
            <button onClick={() => doAddResource('buffer', menu.at)}>{tr('buffer')}</button>
            <div className="rf-menu-title">{tr('addConstantMenu')}</div>
            <button onClick={() => doAddSource('constant', menu.at)}>{tr('customConstant')}</button>
            <button onClick={() => doAddSource('sampler', menu.at)}>{tr('portSampler')}</button>
            <div className="rf-menu-title">{tr('addStateMenu')}</div>
            <button onClick={() => doAddState('depth', menu.at)} title={tr('depthStateTitle')}>Depth State</button>
            <button onClick={() => doAddState('blend', menu.at)} title={tr('blendStateTitle')}>Blend State</button>
          </FloatingMenu>
        )}
        {lightMenu && (
          <FloatingMenu className="rf-menu" x={lightMenu.x} y={lightMenu.y}>
            <div className="rf-menu-title">{lightMenu.pass}{tr('addLightForPass')}</div>
            {lightTypes.filter((t) => lightUses[lightMenu.pass] !== 'direction' || t.shape === 'directional').map((t) => (
              <button key={t.id} onClick={() => void doAddLight(t.id, lightMenu.at, lightMenu.pass)}>{t.label}</button>
            ))}
          </FloatingMenu>
        )}
        {nodeMenu && parseLightId(nodeMenu.nodeId) !== null && (
          <FloatingMenu className="rf-menu rf-node-menu" x={nodeMenu.x} y={nodeMenu.y}>
            <div className="rf-menu-title">{scene?.objects.find((o) => lightId(o.id) === nodeMenu.nodeId)?.name}{tr('passesLitBy')}</div>
            {(graph.graph.passes as JsonObject[] | undefined)?.map((p) => String(p.name)).filter((name) => lightUses[name]).map((name) => {
              const link = { light: parseLightId(nodeMenu.nodeId)!, pass: name };
              const on = !!scene && lightsOf(scene, name, lightUses[name], lightTypes).some((o) => o.id === link.light);
              return (
                <button
                  key={name}
                  onClick={() => {
                    setNodeMenu(null);
                    if (on) editLights((s) => ({ scene: disconnectLights(s, [link], lightUses, lightTypes), label: msg('cutLightLine', name) }));
                    else linkLight(nodeMenu.nodeId, `pass:${name}`);
                  }}
                >
                  {on ? '✓ ' : '　 '}{name}
                </button>
              );
            })}
          </FloatingMenu>
        )}
        {portRequest && (
          <AddPortDialog
            key={`${portRequest.pass}.${portRequest.kind}.${portRequest.link ?? ''}`}
            request={portRequest}
            ports={portTypes?.passes[portRequest.pass]}
            withNode={(kind, name) => withSourceNode(graph.graph, kind, portRequest.pass, name)}
            onDone={(text) => setStatus({ kind: 'ok', text })}
            onClose={() => setPortRequest(null)}
          />
        )}
        {sourceMenu && (
          <FloatingMenu className="rf-menu" x={sourceMenu.x} y={sourceMenu.y}>
            {(() => {
              const { pass, constant, sampler, state } = sourceMenu;
              const pick = (next: JsonObject, label: string) => {
                setSourceMenu(null);
                void apply(next, label);
              };
              const layer = layerOfPass(`pass:${pass}`);
              if (constant) {
                const set = (source: string) => pick(linkConstant(graph.graph, pass, constant.index, source), `${pass}.${constant.name} ← ${sourceLabel(source)}`);
                const now = constant.source.replace(/@b\d+$/, '');
                const list = ['frame', 'lights', ...(layer ? ['object'] : []), ...constNodeNames(graph.graph).map((n) => `const:${n}`), 'zero'];
                return (
                  <>
                    <div className="rf-menu-title">{constant.name}{tr('constantsFor')}</div>
                    {list.map((s) => (
                      <button key={s} onClick={() => set(s)}>{now === s ? '✓ ' : '　 '}{s === 'zero' ? tr('unconnectedAllZero') : sourceLabel(s)}</button>
                    ))}
                    <button
                      onClick={() => {
                        const r = withSourceNode(graph.graph, 'constant', pass, constant.name);
                        pick(linkConstant(r.graph, pass, constant.index, r.link), msg('makeConstantNode', constant.name));
                      }}
                    >
                      {tr('newConstantNode')}
                    </button>
                  </>
                );
              }
              if (state) {
                const kind = stateKindOf(state.port);
                const own = model?.nodes.find((n) => n.id === `pass:${pass}`)?.data;
                const outs = own?.kind === 'pass' ? own.outputs.filter((o) => o.as.startsWith('RTV')) : [];
                return (
                  <>
                    <div className="rf-menu-title">{state.name}</div>
                    {Object.keys(stateNodes(graph.graph, kind)).map((n) => (
                      <button key={n} onClick={() => pick(linkState(graph.graph, pass, state.port, n), msg('stateLinkLabel', pass, state.name, n))}>{state.link === n ? '✓ ' : '　 '}{n}</button>
                    ))}
                    {state.link && (
                      <button onClick={() => pick(linkState(graph.graph, pass, state.port, ''), msg('unlinkOf', pass, state.name))}>{tr('unconnectedOpen')}{kind === 'depth' ? tr('lessWrite') : tr('blendOpaque')})</button>
                    )}
                    <button onClick={() => pick(withStateNode(graph.graph, pass, state.port), msg('makeStateNodeOf', pass, state.name))}>{tr('newNodeFromCurrent')}</button>
                    {state.port === 'blend' && outs.length > 1 && (
                      <>
                        <div className="rf-menu-title">{tr('changeOneOutput')}</div>
                        {outs.map((o) => {
                          const port = `blend${Number(o.as.slice(3) || 0)}`;
                          return <button key={port} onClick={() => pick(withStateNode(graph.graph, pass, port), msg('makeBlendNodeFor', pass, o.name || o.res))}>{o.name || o.res || port}</button>;
                        })}
                      </>
                    )}
                  </>
                );
              }
              if (!sampler) return null;
              return (
                <>
                  <div className="rf-menu-title">{sampler.name}{tr('samplersFor')}</div>
                  {samplerNodeNames(graph.graph).map((n) => (
                    <button key={n} onClick={() => pick(linkSampler(graph.graph, pass, sampler.register, n), `${pass}.${sampler.name} ← ${n}`)}>{sampler.link === n ? '✓ ' : '　 '}{n}</button>
                  ))}
                  {sampler.link && <button onClick={() => pick(linkSampler(graph.graph, pass, sampler.register, ''), msg('unlinkDot', pass, sampler.name))}>{tr('unconnectedLinearWrap')}</button>}
                  <button
                    onClick={() => {
                      const r = withSourceNode(graph.graph, 'sampler', pass, sampler.name);
                      pick(linkSampler(r.graph, pass, sampler.register, r.link), msg('makeSamplerNode', sampler.name));
                    }}
                  >
                    {tr('newSamplerNode')}
                  </button>
                </>
              );
            })()}
          </FloatingMenu>
        )}
        {nodeMenu && isMeshSource(nodeMenu.nodeId) && (
          <FloatingMenu className="rf-menu rf-node-menu" x={nodeMenu.x} y={nodeMenu.y}>
            {(() => {
              if (!meshView) return null;
              const from = { ...meshSource(meshView, nodeMenu.nodeId, nodeMenu.handle ?? 'out', picked), handle: 'out' };
              const objs = (scene?.objects ?? []).filter((o) => from.ids.includes(o.id));
              if (objs.length === 0) return null;
              const who = objs.length > 1 ? tr('meshesCount', objs.length) : objs[0].name;
              const own = (meshes?.edges ?? []).filter((e) => from.ids.includes(e.objectId) && e.sourceHandle === 'out');
              return (
                <>
                  <div className="rf-menu-title">{who}{tr('nodesDrawing')}</div>
                  {graphDrawLayers(graph.graph).map((l) => {
                    const linked = own.filter((e) => e.layer === l.layer);
                    const all = objs.every((o) => linked.some((e) => e.objectId === o.id));
                    return (
                      <button
                        key={l.layer}
                        onClick={() => {
                          setNodeMenu(null);
                          if (!all) linkMesh(from, l.layer, 'add');
                          else if (scene) void editScene(disconnectMeshes(scene, linked, slotsOf), msg('unlinkFrom', who, l.layer));
                        }}
                      >
                        {all ? '✓ ' : linked.length > 0 ? '– ' : '　 '}
                        {l.passes.join(', ')}
                      </button>
                    );
                  })}
                </>
              );
            })()}
          </FloatingMenu>
        )}
        {nodeMenu && parseGroupId(nodeMenu.nodeId) !== null && (
          <FloatingMenu className="rf-menu rf-node-menu" x={nodeMenu.x} y={nodeMenu.y}>
            {(() => {
              const name = parseGroupId(nodeMenu.nodeId)!;
              const run = (f: () => void) => () => {
                setNodeMenu(null);
                f();
              };
              const targets = copyTargets(nodeMenu.nodeId);
              const results = groupTargets(graph.graph, groups[name] ?? []).map((t) => ({ ...t, group: name }));
              const picked = targets.map(parseGroupId).filter((n): n is string => n !== null);
              return (
                <>
                  <div className="rf-menu-title">{name}{tr('showResultAt')}</div>
                  {results.length > 0 ? resultRows(results, nodeMenu.screen) : <div className="rf-menu-note">{tr('groupDrewNothing')}</div>}
                  {viewer?.enabled && <button className="rf-menu-reset" onClick={run(() => void setViewer({ enabled: false }))}>{tr('viewportToFinalTitle')}</button>}
                  <div className="rf-menu-title">{tr('groupSpace')}{name}{tr('nodesParen')}{groups[name]?.length ?? 0})</div>
                  <button onClick={run(() => enter(name))}>{tr('enterGroup')}</button>
                  <button onClick={run(() => openNaming(name))}>{tr('renameEllipsis')}</button>
                  {targets.length > 1 && <button onClick={run(() => doGroup(targets))}>{tr('addSelectedPre')}{picked[0]}{tr('addSelectedPost')}</button>}
                  <button onClick={run(() => doCopy(targets))}>{tr('copyMenu')}</button>
                  <button onClick={run(() => doDuplicate(targets))}>{tr('duplicateMenu')}</button>
                  <button onClick={run(() => doUngroup(picked))} title={tr('ungroupTitle')}>{tr('ungroupMenu')}</button>
                  <button className="rf-menu-delete" onClick={run(() => deleteNodes(targets))} title={tr('deleteGroupTitle')}>{tr('deleteGroupMenu')}</button>
                </>
              );
            })()}
          </FloatingMenu>
        )}
        {nodeMenu && isViewId(nodeMenu.nodeId) && (
          <FloatingMenu className="rf-menu rf-node-menu" x={nodeMenu.x} y={nodeMenu.y}>
            {(() => {
              const self = viewNodes([nodeMenu.nodeId])[0];
              if (self?.data.kind !== 'view') return null;
              const run = (f: () => void) => () => {
                setNodeMenu(null);
                f();
              };
              const many = self.data.rows.length > 1;
              const chosen = nodes.filter((n) => n.selected && isViewId(n.id)).map((n) => n.id);
              const target = view?.edges.find((e) => e.source === self.id)?.target;
              const beside = [...new Set((view?.edges ?? []).filter((e) => isViewId(e.source) && e.target === target).map((e) => e.source))];
              return (
                <>
                  <div className="rf-menu-title">View: {self.data.rows.map((r) => r.name).join(', ')}</div>
                  {chosen.length > 1 && chosen.includes(self.id) && <button onClick={run(() => doJoinViews(chosen))}>{tr('mergeSelectedViews')}</button>}
                  {beside.length > 1 && <button onClick={run(() => doJoinViews(beside))}>{tr('mergeSameNodeViews')}{beside.length})</button>}
                  {many && <button onClick={run(() => doSplitViews([self.id]))}>{tr('splitMenu')}</button>}
                  <button onClick={run(() => { const l = viewNodes(chosen.includes(self.id) ? chosen : [self.id]); void apply(removeViews(graph.graph, l), msg('removeViews', l.length)); })} title={tr('removeViewTitle')}>{tr('removeView')}</button>
                  {!many && beside.length < 2 && chosen.length < 2 && <div className="rf-menu-note">{tr('noViewToMerge')}</div>}
                </>
              );
            })()}
          </FloatingMenu>
        )}
        {nodeMenu && !isMeshSource(nodeMenu.nodeId) && parseLightId(nodeMenu.nodeId) === null && !isGateId(nodeMenu.nodeId) && !isViewId(nodeMenu.nodeId) && parseGroupId(nodeMenu.nodeId) === null && (
          <FloatingMenu className="rf-menu rf-node-menu" x={nodeMenu.x} y={nodeMenu.y}>
            <div className="rf-menu-title">{nodeMenu.nodeId.replace(/^\w+:/, '')}{parseSourceId(nodeMenu.nodeId) ? '' : tr('showResultOf')}</div>
            {(() => {
              if (parseSourceId(nodeMenu.nodeId)) return null;
              const targets = previewTargets(graph.graph, nodeMenu.nodeId);
              if (targets.length === 0) return <div className="rf-menu-note">{tr('nothingToShow')}</div>;
              return resultRows(targets, nodeMenu.screen);
            })()}
            {(() => {
              const n = parseNodeId(nodeMenu.nodeId);
              const pass = n?.kind === 'pass' ? ((graph.graph.passes as JsonObject[]) ?? []).find((p) => p.name === n.name) : undefined;
              if (!pass) return null;
              const pipeline = String(pass.pipeline ?? '');
              const s = pipeline ? pipelineShaders[pipeline] : undefined;
              const stage: Stage = pass.type === 'Compute' ? 'cs' : 'ps';
              return (
                <>
                  <div className="rf-menu-title">{tr('pipelineShader')}</div>
                  {!pipeline && <div className="rf-menu-note">{tr('passHasNoPipelineNote')}</div>}
                  {s?.ps && (
                    <button onClick={() => void openShader(String(pass.name))} title={tr('dblClickAlsoOpens')}>
                      {tr('editShaderInNodes')}
                    </button>
                  )}
                  {pipeline && (
                    <button onClick={() => { setNodeMenu(null); openPipelineTab(pipeline); }}>
                      {tr('openPipelineOpen')}{fileName(pipeline)})
                    </button>
                  )}
                  {s &&
                    (['vs', 'ps', 'cs'] as const)
                      .filter((st) => s[st])
                      .map((st) => (
                        <button key={st} onClick={() => { setNodeMenu(null); openAssetTab(s[st]!); }}>
                          {st.toUpperCase()}{tr('openStageOpen')}{fileName(s[st]!)}){shaderErrors[s[st]!] ? tr('errorDot') : ''}
                        </button>
                      ))}
                  {portTypes?.passes[String(pass.name)]?.io && (
                    <button onClick={() => { setNodeMenu(null); openAssetTab(portTypes.passes[String(pass.name)].io); }}>
                      {tr('openIoOpen')}{fileName(portTypes.passes[String(pass.name)].io)})
                    </button>
                  )}
                  {pipeline && (
                    <button onClick={() => splitIo(String(pass.name))} title={tr('splitIoTitle')}>
                      {portTypes?.passes[String(pass.name)]?.io ? tr('splitIoMenu') : tr('splitIoSeparate')}
                    </button>
                  )}
                  {pipeline && (
                    <button
                      onClick={() => {
                        setNodeMenu(null);
                        setNewShader({ pass: String(pass.name), pipeline, stage });
                      }}
                      title={tr('createShaderTitle')}
                    >
                      {tr('createShaderMenu')}
                    </button>
                  )}
                </>
              );
            })()}
            {viewer?.enabled && (
              <button
                className="rf-menu-reset"
                onClick={() => {
                  setNodeMenu(null);
                  void setViewer({ enabled: false });
                }}
              >
                {tr('viewportToFinalTitle')}
              </button>
            )}
            {!nodeMenu.nodeId.startsWith('src:') && !nodeMenu.nodeId.startsWith('res:$') && (
              <>
                <div className="rf-menu-title">{tr('menuEdit')}</div>
                {(() => {
                  const p = parseNodeId(nodeMenu.nodeId);
                  const bare = p?.kind === 'pass' ? bareHeads(graph.graph, p.name) : [];
                  if (!p || bare.length === 0) return null;
                  return (
                    <button onClick={() => { setNodeMenu(null); void apply(addViews(graph.graph, p.name, bare.map((b) => b.index), typeOf), msg('addViewTo', p.name)); }} title={tr('addViewTitle')}>
                      {tr('addViewOpen')}{bare.map((b) => b.name).join(', ')})
                    </button>
                  );
                })()}
                <button
                  onClick={() => {
                    setNodeMenu(null);
                    doCopy(copyTargets(nodeMenu.nodeId));
                  }}
                >
                  {tr('copyMenu')}
                </button>
                <button
                  title={tr('duplicateNodesTitle')}
                  onClick={() => {
                    setNodeMenu(null);
                    doDuplicate(copyTargets(nodeMenu.nodeId));
                  }}
                >
                  {tr('duplicateMenu')}
                </button>
                {inside ? (
                  <button
                    onClick={() => {
                      setNodeMenu(null);
                      const ids = copyTargets(nodeMenu.nodeId);
                      void apply(takeOut(withShownPositions(graph.graph), ids), msg('takeOutLabel', inside, ids.length));
                    }}
                  >
                    {tr('takeOut')}
                  </button>
                ) : (
                  copyTargets(nodeMenu.nodeId).length > 1 && (
                    <button
                      title={tr('makeGroupTitle')}
                      onClick={() => {
                        setNodeMenu(null);
                        doGroup(copyTargets(nodeMenu.nodeId));
                      }}
                    >
                      {tr('makeGroup')}
                    </button>
                  )
                )}
              </>
            )}
            {edges.some((e) => e.source === nodeMenu.nodeId || e.target === nodeMenu.nodeId) && (
              <button
                title={tr('cutAllTitle')}
                onClick={() => {
                  setNodeMenu(null);
                  cutEdges(edges.filter((e) => e.source === nodeMenu.nodeId || e.target === nodeMenu.nodeId).map((e) => e.id));
                }}
              >
                {tr('cutAll')}
              </button>
            )}
            {deletable(graph.graph, [nodeMenu.nodeId]).length > 0 && <button
              className="rf-menu-delete"
              title={tr('deleteNodeTitle')}
              onClick={() => {
                setNodeMenu(null);
                deleteNodes(copyTargets(nodeMenu.nodeId));
              }}
            >
              {copyTargets(nodeMenu.nodeId).length > 1 ? tr('deleteSelectedNodes') : tr('deleteNode')} (Delete)
            </button>}
          </FloatingMenu>
        )}
      </div>
    </div>
    </>
  );
}
