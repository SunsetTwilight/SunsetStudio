// ============================================================
//  シェーダーの中のノードの画面 (ノードエディターでパスをダブルクリックして入る)
//
//  変えると、少し待ってからファイルに書く。ノード (.graph.json) はいつも書き、HLSL はコンパイルできたときだけ書く
//  (できない間は、前のシェーダーのまま描く)。元に戻す (Ctrl+Z) は、この画面だけの履歴。
//  関数 (functions.ts) のノードは、ダブルクリックで中に入って同じように編集する。登録した関数を変えると、ほかのシェーダーも作り直す。
//  入出力の宣言 (.io.hlsli) と頂点シェーダーが変わったら読み直す。
// ============================================================
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, ReactFlow, applyNodeChanges, useReactFlow, useStoreApi, type Connection, type Edge, type FinalConnectionState, type Node, type NodeChange } from '@xyflow/react';
import { on } from '../bridge/client';
import type { JsonObject, PassPorts, PortKind } from '../bridge/protocol';
import { parseShaderMessages } from '../editor/hlsl';
import { AddPortDialog } from '../nodegraph/AddPortDialog';
import { FloatingMenu } from '../nodegraph/FloatingMenu';
import { useLasso } from '../nodegraph/lasso';
import { openAssetTab } from '../state/dock';
import { fileName } from '../state/assets';
import { errorText } from '../state/graph';
import { loadPortTypes, syncPorts } from '../state/portTypes';
import { listenAll, windowOf } from '../state/windows';
import { addTime, compileText, loadContext, loadGraphOf, readText, rebuildUsers, switchToHandwritten, writeText, type LoadedContext } from './files';
import { addPin, bodyOf, bringFuncs, expandFunction, freeName, funcPath, funcsOf, funcText, inShared, isLocal, makeFunction, meaningOf, newFunc, patchPin, prune, putFunc, registerFunc, removePin, renameFunc, sameName, withBody, wouldRecurse, type Doc, type FuncMap } from './functions';
import { FuncNameDialog, type FuncNameRequest } from './FuncNameDialog';
import { generate, graphPathFor, isEdited, isGenerated, usesLights, withFuncs } from './generate';
import { addNode, canConnect, connect, copyNodes, graphText, IN, linkId, linkTo, OUT, pasteNodes, patchNode, removeItems, setValue, type PinRef, type ShaderClip, type ShaderGraph } from './graph';
import { evaluate, groupOf, inputPins, menuItems, oldPins, titleOf, type MenuItem } from './nodes';
import { NEW_PIN, ShaderActionsContext, ShaderNodeView, type ShaderActions, type ShaderNodeData } from './nodeViews';
import { msg, useTr } from '../i18n';

type XY = [number, number];
type FlowNode = Node<ShaderNodeData>;
interface AddMenu {
  x: number;
  y: number;
  at: XY;
  from?: { ref: PinRef; side: 'source' | 'target' }; // 線を何もない所で離した
}
interface Props {
  pass: string;
  group: string; // パスの入っているグループ (なければ空)
  shader: string;
  vs: string;
  mesh: boolean;
  ports: PassPorts | undefined;
  withNode: (kind: 'constant' | 'sampler', name: string) => { graph: JsonObject; link: string };
  onLeave: (toRoot?: boolean, message?: string) => void;
}

const nodeTypes = { shader: ShaderNodeView };
const FIT = { padding: { top: '56px', right: '48px', bottom: '48px', left: '56px' } } as const; // 右上の階層と、左下のボタンに隠れないように
let clipboard: (ShaderClip & { funcs: FuncMap }) | null = null;

export function ShaderGraphView({ pass, group, shader, vs, mesh, ports, withNode, onLeave }: Props) {
  const tr = useTr();
  const flow = useReactFlow();
  const flowStore = useStoreApi();
  const wrapper = useRef<HTMLDivElement>(null);
  const lasso = useLasso(wrapper);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [path, setPath] = useState<string[]>([]); // 中を開いている関数 (外側から)
  const graph = useMemo(() => doc && bodyOf(doc, path), [doc, path]); // 今の画面のノードと線
  const [loaded, setLoaded] = useState<LoadedContext | null>(null);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [selectedEdges, setSelectedEdges] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<AddMenu | null>(null);
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState<{ kind: 'idle' | 'busy' | 'ok' | 'error'; text: string }>({ kind: 'idle', text: '' });
  const [conflict, setConflict] = useState(false); // HLSL が手で書き換えられている
  const [leaving, setLeaving] = useState(false); // 手書きに切り替えるかの確認
  const [naming, setNaming] = useState<FuncNameRequest | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [port, setPort] = useState<{ kind: PortKind; at: XY } | null>(null);

  // ---- 読み込みと保存 ----
  const now = useRef({ doc: null as Doc | null, path: [] as string[], loaded: null as LoadedContext | null, conflict: false });
  now.current = { doc, path, loaded, conflict };
  const body = () => now.current.doc && bodyOf(now.current.doc, now.current.path);
  const disk = useRef({ graph: '', hlsl: '', funcs: {} as FuncMap });
  const stale = useRef(new Set<string>()); // 直した登録済みの関数で、ほかのシェーダーをまだ作り直していないもの
  const saving = useRef({ timer: 0, busy: false, again: false });
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;

  const flush = useCallback(async (): Promise<void> => {
    const s = saving.current;
    clearTimeout(s.timer);
    if (s.busy) return void (s.again = true);
    const { doc: d, loaded: l, conflict: stop } = now.current;
    if (!d || !l || stop) return;
    const g = d.root;
    s.busy = true;
    try {
      for (const [name, f] of Object.entries(d.lib)) {
        const old = disk.current.funcs[name];
        if (old === f || (old && funcText(old) === funcText(f))) continue;
        await writeText(funcPath(name), funcText(f));
        disk.current.funcs = { ...disk.current.funcs, [name]: f };
        if (old && meaningOf(old) !== meaningOf(f)) stale.current.add(name);
      }
      const json = graphText(prune(g, d.lib));
      if (json !== disk.current.graph) {
        await writeText(graphPathFor(g.shader), json);
        disk.current.graph = json;
      }
      const others = async () => {
        if (stale.current.size === 0) return false;
        const names = new Set(stale.current);
        stale.current.clear();
        const r = await rebuildUsers(names, g.shader);
        if (r.failed.length > 0) setStatus({ kind: 'error', text: tr('otherShadersFailed', r.failed.join(', ')) });
        else if (r.done > 0) setStatus({ kind: 'ok', text: tr('otherShadersRebuilt', r.done) });
        return r.failed.length + r.done > 0;
      };
      const { text } = generate(g, { ...l.context, funcs: d.lib });
      if (text === disk.current.hlsl) return (await others()) ? undefined : setStatus((v) => (v.kind === 'error' ? { kind: 'idle', text: '' } : v));
      const file = await readText(g.shader);
      if (!isGenerated(file)) return leaveRef.current(false, tr('nowHandWritten', fileName(g.shader)));
      if (isEdited(file)) return setConflict(true);
      const r = await compileText(g, text);
      if (!r.ok) {
        const first = parseShaderMessages(r.messages).find((d) => d.severity === 'error');
        return setStatus({ kind: 'error', text: tr('compileFailedReason', first?.message ?? r.messages) });
      }
      await writeText(g.shader, text);
      const lights = usesLights(text) || usesLights(disk.current.hlsl);
      disk.current.hlsl = text;
      // ライトの定数をパイプラインとパスにつなぎ、外の Light の〇を合わせる
      if (lights) await syncPorts().then(loadPortTypes);
      if (!(await others())) setStatus({ kind: 'ok', text: tr('savedAndApplied') });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    } finally {
      s.busy = false;
      if (s.again) {
        s.again = false;
        void flush();
      }
    }
  }, [tr]);
  const schedule = useCallback(() => {
    clearTimeout(saving.current.timer);
    saving.current.timer = window.setTimeout(() => void flush(), 250);
  }, [flush]);
  useEffect(() => () => void flush(), [flush]); // 閉じるときに、待っている分を書く

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const text = await readText(shader);
        const g = { ...(await loadGraphOf(shader)), shader, vs, mesh };
        const l = await loadContext(g, mesh);
        if (!alive) return;
        disk.current = { graph: graphText(g), hlsl: text.replace(/\r\n/g, '\n'), funcs: l.context.funcs! };
        if (l.badFuncs.length > 0) setStatus({ kind: 'error', text: tr('functionFilesBad', l.badFuncs.join(', ')) });
        setConflict(isEdited(text));
        setLoaded(l);
        setPath([]);
        setDoc({ root: g, lib: l.context.funcs! });
      } catch (e) {
        if (alive) leaveRef.current(false, tr('shaderNodesOpenFailed', errorText(e)));
      }
    })();
    return () => void (alive = false);
  }, [shader, vs, mesh]);

  const reload = useCallback(async () => {
    const g = now.current.doc?.root;
    if (!g) return null;
    const l = await loadContext(g, mesh);
    if (JSON.stringify(l) !== JSON.stringify(now.current.loaded)) setLoaded(l);
    return l;
  }, [mesh]);
  // 通知に入るのはコンパイルしたシェーダーのパスだけ (#include したファイルは入らない) なので、どれかが変わるたびに読み直す
  useEffect(() => {
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void reload().catch(() => {}), 200);
    };
    const stops = [on('shader.reloaded', later), on('shader.status', later)];
    return () => {
      clearTimeout(timer);
      stops.forEach((stop) => stop());
    };
  }, [reload]);
  // 〇の宣言が変わった (外のノードの「＋」など)
  const portKey = JSON.stringify([ports?.inputs.map((x) => x.type), ports?.outputs.map((x) => [x.type, x.missing]), ports?.constants, ports?.samplers.map((x) => x.name)]);
  useEffect(() => void reload().catch(() => {}), [portKey, reload]);

  // 今の画面のノードの型とエラー。関数の中では、その関数だけを見る
  const view = useMemo(() => {
    if (!doc || !loaded || !graph) return null;
    const name = path.at(-1);
    const context = withFuncs(loaded.context, funcsOf(doc));
    if (!name) return { context, ...generate(doc.root, { ...loaded.context, funcs: doc.lib }) };
    return { context: { ...context, within: context.funcs![name] }, lostOutputs: [], ...context.body(name) };
  }, [doc, path, graph, loaded, tr]);
  const made = view;
  useEffect(() => {
    if (doc && loaded && !conflict) schedule();
  }, [doc, loaded, conflict, schedule]);

  // ---- 編集と履歴 ----
  const past = useRef<{ doc: Doc; label: string; time: number }[]>([]);
  const future = useRef<Doc[]>([]);
  const editDoc = useCallback((next: Doc, label: string, merge = false) => {
    const d = now.current.doc;
    if (!d || next === d) return;
    // 色のドラッグのように続けて変えるものは、1 回の操作にまとめる
    const last = past.current.at(-1);
    const time = Date.now();
    if (last && last.label === label && merge && time - last.time < 700) last.time = time;
    else past.current.push({ doc: d, label, time });
    if (past.current.length > 200) past.current.shift();
    future.current = [];
    now.current.doc = next;
    setDoc(next);
  }, [tr]);
  const edit = useCallback((next: ShaderGraph, label: string, merge = false) => {
    const { doc: d, path: p } = now.current;
    if (d && next !== bodyOf(d, p)) editDoc(withBody(d, p, next), label, merge);
  }, [editDoc]);
  const undoRedo = (undo: boolean) => {
    const d = now.current.doc;
    const next = undo ? past.current.pop()?.doc : future.current.pop();
    if (!d || !next) return setStatus({ kind: 'ok', text: undo ? tr('undoLimit') : tr('nothingToRedo') });
    if (undo) future.current.push(d);
    else past.current.push({ doc: d, label: '', time: 0 });
    now.current.doc = next;
    setDoc(next);
    // 開いている関数がなくなったら、その外へ出る
    const gone = path.findIndex((n) => !funcsOf(next)[n]);
    if (gone >= 0) goTo(path.slice(0, gone));
  };

  const [toSelect, setToSelect] = useState<string[] | null>(null); // 足したノードを選ぶ
  const insert = useCallback(
    (item: MenuItem['node'], m: Pick<AddMenu, 'at' | 'from'>) => {
      const g = body();
      const c = viewRef.current?.context;
      if (!g || !c) return;
      const r = addNode(g, { ...item, x: Math.round(m.at[0]), y: Math.round(m.at[1]) });
      const node = r.graph.nodes.at(-1)!;
      let next = r.graph;
      if (m.from?.side === 'source') {
        const first = inputPins(node, c)[0];
        if (first) next = connect(next, m.from.ref, [r.id, first.id]);
      } else if (m.from) {
        const first = evaluate(node, c, () => null).outs[0];
        if (first) next = connect(next, [r.id, first.id], m.from.ref);
      }
      edit(next, tr('addName', titleOf(node, c)));
      setToSelect([r.id]);
    },
    [edit, tr],
  );
  const pick = async (item: MenuItem) => {
    // 入力の〇から引いたときは、作るノードの右端が離した所になるように置く
    const m = { ...menu!, at: freeSpot(menu!.from?.side === 'target' ? [menu!.at[0] - 190, menu!.at[1]] : menu!.at) };
    setMenu(null);
    if (item.node.kind === 'time' && !loaded?.context.decls.vars.some((v) => v.name === 'gTime')) {
      try {
        const file = await addTime(loaded?.frameFile ?? '');
        await reload();
        setStatus({ kind: 'ok', text: tr('timeAdded', file) });
      } catch (e) {
        return setStatus({ kind: 'error', text: errorText(e) });
      }
    }
    insert(item.node, m);
  };
  const viewRef = useRef(view);
  viewRef.current = view;

  // ---- 関数 ----
  const goTo = (next: string[]) => {
    now.current.path = next;
    setPath(next);
    setNodes([]);
    setSelectedEdges(new Set());
    setMenu(null);
    setNodeMenu(null);
    flowStore.setState({ nodesSelectionActive: false });
    fitted.current = false;
  };
  const enter = (name: string) => {
    const d = now.current.doc;
    if (d && funcsOf(d)[name]) goTo([...now.current.path, name]);
  };
  const typeOf = (from: PinRef) => view?.info[from[0]]?.outs.find((o) => o.id === from[1])?.type ?? 'float';
  const groupNodes = (ids: string[]) => {
    const d = now.current.doc;
    const g = body();
    const c = view?.context;
    if (!d || !g || !c) return;
    const picked = ids.filter((id) => id !== IN && id !== OUT);
    if (picked.length === 0) return setStatus({ kind: 'error', text: tr('chooseNodesToGroup') });
    const taken = (n: string) => sameName(Object.keys(funcsOf(d)), n);
    setNaming({
      title: tr('makeFunction'),
      note: tr('makeFunctionNote'),
      name: freeName('Function', taken),
      ok: tr('groupVerb'),
      run: (name) => {
        if (taken(name)) throw new Error(tr('functionExists', name));
        const r = makeFunction(g, picked, name, {
          typeOf,
          inLabel: ([id, pin]) => inputPins(g.nodes.find((n) => n.id === id)!, c).find((p) => p.id === pin)?.label ?? 'In',
          outLabel: ([id, pin]) => view!.info[id]?.outs.find((o) => o.id === pin)?.label ?? 'Out',
          firstOut: (id) => view!.info[id]?.outs[0]?.id,
        });
        const base = withBody(d, now.current.path, r.graph);
        editDoc(newFunc(base, r.func, inShared(d, now.current.path)), tr('makeFunction'));
        setToSelect([r.id]);
      },
    });
  };
  const ungroup = (ids: string[]) => {
    const d = now.current.doc;
    const first = body();
    if (!d || !first) return;
    let g: ShaderGraph = first;
    const calls = g.nodes.filter((n) => ids.includes(n.id) && n.kind === 'func' && funcsOf(d)[n.name ?? '']);
    if (calls.length === 0) return setStatus({ kind: 'error', text: tr('chooseFunction') });
    const made: string[] = [];
    for (const n of calls) {
      const r: { graph: ShaderGraph; ids: string[] } = expandFunction(g, n.id, funcsOf(d)[n.name!], typeOf);
      g = r.graph;
      made.push(...r.ids);
    }
    edit(g, tr('expandFunction'));
    setToSelect(made);
  };
  const renameTo = (name: string) =>
    setNaming({
      title: tr('renameFunction'),
      note: tr('renameFunctionNote'),
      name,
      ok: tr('changeVerb'),
      run: (to) => {
        const d = now.current.doc;
        if (d && to !== name) editDoc(renameFunc(d, name, to), tr('renameFunction'));
      },
    });
  const register = (name: string) =>
    setNaming({
      title: tr('registerFunction'),
      note: tr('registerFunctionNote'),
      name,
      ok: tr('registerVerb'),
      run: (to) => {
        const d = now.current.doc;
        if (!d) return;
        // 読めなかったファイルを上書きしない
        if (loaded?.badFuncs.some((f) => f.toLowerCase() === funcPath(to).toLowerCase())) throw new Error(tr('functionExists', to));
        editDoc(registerFunc(d, name, to), tr('registerFunction'));
        setStatus({ kind: 'ok', text: tr('functionRegistered', to) });
      },
    });
  // 入出力を足したら、そのノードも置く
  const onPortAdded = async (text: string) => {
    const at = port!.at;
    const before = now.current.loaded!.context.decls;
    setStatus({ kind: 'ok', text });
    const l = await reload();
    if (!l) return;
    const tex = l.context.decls.textures.find((t) => !before.textures.some((x) => x.name === t.name));
    const v = l.context.decls.vars.find((t) => !before.vars.some((x) => x.name === t.name));
    if (tex) insert({ kind: 'texture', name: tex.name }, { at });
    else if (v) insert({ kind: 'var', name: v.name }, { at });
  };

  // ---- 表示 ----
  const context = view?.context;
  useEffect(() => {
    if (!graph || !context || !made) return;
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]));
      return graph.nodes.map((n) => {
        const pins: ShaderNodeData['ins'] = [...inputPins(n, context), ...oldPins(n).filter((p) => linkTo(graph, n.id, p.id))].map((p) => ({ ...p, linked: !!linkTo(graph, n.id, p.id), type: made.inTypes[`${n.id}.${p.id}`] }));
        if (n.id === OUT && !context.within) {
          for (const p of pins) p.type = context.decls.outputs.find((o) => o.name === p.id)?.type;
          for (const id of made.lostOutputs) pins.push({ id, label: id, linked: true, lost: true });
        }
        const info = made.info[n.id];
        const o = old.get(n.id);
        return {
          ...(o ?? {}),
          id: n.id,
          type: 'shader',
          position: { x: n.x, y: n.y },
          selected: toSelect ? toSelect.includes(n.id) : (o?.selected ?? false),
          data: {
            node: n,
            title: titleOf(n, context),
            group: groupOf(n.kind),
            ins: pins,
            outs: info?.outs ?? [],
            linkedOuts: graph.links.filter((l) => l.from[0] === n.id).map((l) => l.from[1]),
            samplers: context.decls.samplers,
            pins: !context.within ? undefined : n.id === IN ? context.within.inputs : n.id === OUT ? context.within.outputs : undefined,
            local: n.kind === 'func' && !!doc?.root.funcs?.[n.name ?? ''],
            lights: (context.lights ?? []).map((l) => l.id),
            error: info?.error,
            used: info?.used ?? false,
          },
        };
      });
    });
    if (toSelect) {
      setSelectedEdges(new Set());
      setToSelect(null);
    }
  }, [graph, context, made, toSelect]);
  const edges: Edge[] = useMemo(
    () =>
      (graph?.links ?? []).map((l) => ({
        id: linkId(l),
        source: l.from[0],
        sourceHandle: l.from[1],
        target: l.to[0],
        targetHandle: l.to[1],
        selected: selectedEdges.has(linkId(l)),
        className: `rf-edge sg-edge${made?.info[l.to[0]]?.used ? '' : ' sg-unused'}`,
      })),
    [graph, made, selectedEdges],
  );
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || nodes.length === 0 || !nodes.every((n) => n.measured)) return;
    fitted.current = true;
    void flow.fitView(FIT);
  }, [nodes, flow]);

  // ---- 線 ----
  const reconnecting = useRef(false);
  const doConnect = (c: Connection, replaced?: Edge) => {
    let g = body();
    const d = now.current.doc;
    if (!g || !d) return;
    if (!canConnect(g, c.source, c.target)) return setStatus({ kind: 'error', text: tr('connectionCycle') });
    // 「＋」につないだら、関数の〇を増やしてつなぐ
    const name = now.current.path.at(-1);
    const side = c.sourceHandle === NEW_PIN ? 'in' : c.targetHandle === NEW_PIN ? 'out' : null;
    if (side && name) {
      if (c.sourceHandle === c.targetHandle) return;
      if (replaced) g = removeItems(g, [], [replaced.id]);
      const f = addPin(funcsOf(d)[name], side);
      const id = (side === 'in' ? f.inputs : f.outputs).at(-1)!.id;
      g = connect(g, side === 'in' ? [IN, id] : [c.source, c.sourceHandle ?? ''], side === 'in' ? [c.target, c.targetHandle ?? ''] : [OUT, id]);
      return editDoc(putFunc(d, { ...f, nodes: g.nodes, links: g.links }), tr('connect'));
    }
    edit(connect(replaced ? removeItems(g, [], [replaced.id]) : g, [c.source, c.sourceHandle ?? ''], [c.target, c.targetHandle ?? '']), tr('connect'));
  };
  const cut = (ids: string[], label = tr('cutLineMenu')) => {
    const g = body();
    if (g && ids.length > 0) edit(removeItems(g, [], ids), label);
  };
  const localPoint = (e: MouseEvent | TouchEvent | React.MouseEvent) => {
    const p = 'changedTouches' in e ? e.changedTouches[0] : e;
    const rect = canvasRect();
    const at = flow.screenToFlowPosition({ x: p.clientX, y: p.clientY });
    return { x: p.clientX - (rect?.left ?? 0), y: p.clientY - (rect?.top ?? 0), at: [at.x, at.y] as XY };
  };
  const canvasRect = () => wrapper.current?.querySelector('.node-editor-canvas')?.getBoundingClientRect();
  const openMenu = (m: AddMenu) => {
    setFilter('');
    setMenu(m);
  };
  const onConnectEnd = (e: MouseEvent | TouchEvent, s: FinalConnectionState) => {
    if (reconnecting.current || s.isValid || !s.fromNode || !s.fromHandle?.id) return;
    if (s.toNode) return; // ノードの上 (〇の外) で離した
    const ref: PinRef = [s.fromNode.id, s.fromHandle.id];
    // つないである入力の〇を引き抜いた
    const g = body();
    const old = s.fromHandle.type === 'target' && g && linkTo(g, ...ref);
    if (old) return cut([linkId(old)]);
    if (ref[1] === NEW_PIN) return;
    const m: AddMenu = { ...localPoint(e), from: { ref, side: s.fromHandle.type } };
    setTimeout(() => openMenu(m)); // 続く click で閉じないように、あとで出す
  };
  const centerMenu = (): AddMenu => {
    const rect = canvasRect();
    const p = flow.screenToFlowPosition({ x: (rect?.left ?? 0) + (rect?.width ?? 0) / 2, y: (rect?.top ?? 0) + (rect?.height ?? 0) / 2 });
    return { x: 200, y: 8, at: [p.x - 95, p.y - 40] };
  };
  // すでにノードがある所なら、下の空いている所まで下げる (〇が隠れないように)
  const freeSpot = (p: XY): XY => {
    const at: XY = [...p];
    for (let i = 0; i < 100; ++i) {
      const hit = nodes.find((n) => at[0] < n.position.x + (n.measured?.width ?? 190) && n.position.x < at[0] + 190 && at[1] < n.position.y + (n.measured?.height ?? 100) + 20 && n.position.y < at[1] + 120);
      if (!hit) break;
      at[1] = hit.position.y + (hit.measured?.height ?? 100) + 20;
    }
    return at;
  };

  // ---- キー ----
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const t = e.target as HTMLElement | null;
    if (e.altKey || e.metaKey || t?.closest?.('input:not([type=checkbox]):not([type=color]), textarea, .monaco-editor, [contenteditable=true]')) return;
    const g = body();
    const key = e.key.toLowerCase();
    const take = () => {
      e.preventDefault();
      e.stopPropagation(); // 外のノードエディターと、全体の元に戻すへは渡さない
      return !e.repeat;
    };
    const picked = nodes.filter((n) => n.selected).map((n) => n.id);
    if (!g || naming) return;
    if (!e.ctrlKey) {
      if (key === 'escape') {
        setMenu(null);
        return setNodeMenu(null);
      }
      if ((key !== 'delete' && key !== 'backspace') || !take()) return;
      const next = removeItems(g, picked, [...selectedEdges]);
      if (next.nodes.length === g.nodes.length && next.links.length === g.links.length) return;
      edit(next, tr('delete'));
      setSelectedEdges(new Set());
      flowStore.setState({ nodesSelectionActive: false });
      return;
    }
    if (key === 'z' || key === 'y') {
      take();
      return undoRedo(key === 'z' && !e.shiftKey);
    }
    if (key === 'g') {
      if (!take()) return;
      return e.shiftKey ? ungroup(picked) : groupNodes(picked);
    }
    if (e.shiftKey || (key !== 'c' && key !== 'v' && key !== 'd')) return;
    if (key === 'c' && windowOf(t).getSelection()?.toString()) return;
    if (!take()) return;
    if (key === 'v') {
      if (!clipboard) return;
      const p = pointer.current && flow.screenToFlowPosition(pointer.current);
      const d = now.current.doc!;
      const b = bringFuncs(d, clipboard.nodes, clipboard.funcs, inShared(d, path));
      if (b.nodes.some((n) => n.kind === 'func' && wouldRecurse(path, n.name ?? '', funcsOf(b.doc)))) return setStatus({ kind: 'error', text: tr('functionWouldRecurse') });
      const r = pasteNodes(g, { ...clipboard, nodes: b.nodes }, p ? [Math.round(p.x), Math.round(p.y)] : undefined);
      editDoc(withBody(b.doc, path, r.graph), tr('paste'));
      return setToSelect(r.ids);
    }
    const clip = copyNodes(g, picked);
    if (!clip) return setStatus({ kind: 'error', text: tr('chooseNodesToCopy') });
    if (key === 'c') {
      clipboard = { ...clip, funcs: funcsOf(now.current.doc!) };
      return setStatus({ kind: 'ok', text: tr('nodesCopied', clip.nodes.length) });
    }
    const r = pasteNodes(g, clip);
    edit(r.graph, tr('duplicate'));
    setToSelect(r.ids);
  };
  useEffect(() => {
    let active = true; // 入った直後から効かせる
    const down = (e: PointerEvent) => (active = !!wrapper.current?.contains(e.target as globalThis.Node));
    const stops = [listenAll('pointerdown', down, true), listenAll('keydown', (e) => active && keys.current(e), true)];
    return () => stops.forEach((stop) => stop());
  }, []);

  const actions: ShaderActions = useMemo(
    () => ({
      value: (id, pin, value) => {
        const g = body();
        if (g) edit(setValue(g, id, pin, value), msg('valuePin', id, pin), true);
      },
      patch: (id, patch) => {
        const g = body();
        if (g) edit(patchNode(g, id, patch), tr('changeSetting'));
      },
      addOutput: () => setPort({ kind: 'output', at: [0, 0] }),
      pin: (side, id, patch) => {
        const d = now.current.doc;
        const f = d && funcsOf(d)[now.current.path.at(-1) ?? ''];
        if (f) editDoc(putFunc(d, patch ? patchPin(f, side, id, patch) : removePin(f, side, id)), tr('changeSetting'));
      },
      addPin: (side) => {
        const d = now.current.doc;
        const f = d && funcsOf(d)[now.current.path.at(-1) ?? ''];
        if (f) editDoc(putFunc(d, addPin(f, side)), tr('changeSetting'));
      },
      enter: (name) => enter(name),
    }),
    [edit, editDoc, tr],
  );

  // 登録した関数の中には、登録した関数だけを置ける
  const items = useMemo(() => (context && doc ? menuItems(context).filter((m) => m.node.kind !== 'func' || !inShared(doc, path) || !isLocal(doc, m.node.name!)) : []), [context, doc, path, tr]);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const side = menu?.from?.side;
    return items.filter((m) => {
      // 出力の〇から引いたときは、入力の〇があるものだけ
      if (side === 'source' && m.group === 'input' && m.node.kind !== 'texture') return false;
      if (side === 'target' && m.node.kind === 'clip') return false; // 出力の〇がない
      return !f || `${m.label} ${m.hint ?? ''} ${m.node.kind} ${m.node.name ?? ''}`.toLowerCase().includes(f);
    });
  }, [items, filter, menu]);

  const doHandwritten = async () => {
    setLeaving(false);
    try {
      await flush();
      await switchToHandwritten(shader);
      onLeave(false, tr('switchedToHand', fileName(shader)));
      openAssetTab(shader);
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  return (
    <div className="panel node-editor shader-graph" ref={wrapper} onClick={() => {
        if (menu) setMenu(null);
        if (nodeMenu) setNodeMenu(null);
      }}>
      <header className="panel-header">
        <span className="panel-title">{pass}{tr('shaderOfPass')}</span>
        <span className="muted" title={graphPathFor(shader)}>{fileName(shader)}</span>
        <span className="spacer" />
        <button
          onClick={(e) => {
            e.stopPropagation();
            openMenu(centerMenu());
          }}
          title={tr('addNodeTitle')}
        >
          {tr('addNode')}
        </button>
        <button onClick={() => groupNodes(nodes.filter((n) => n.selected).map((n) => n.id))} disabled={!nodes.some((n) => n.selected && n.id !== IN && n.id !== OUT)} title={tr('makeFunctionTitle')}>{tr('makeFunction')}</button>
        <button onClick={() => openAssetTab(shader)} title={tr('viewHlslTitle')}>{tr('viewHlsl')}</button>
        <button onClick={() => setLeaving(true)} title={tr('takeOverHlslTitle')}>{tr('switchToHandEllipsis')}</button>
        <button onClick={() => void flow.fitView(FIT)}>{tr('fitView')}</button>
      </header>
      {conflict && (
        <div className="inspector-status busy">
          {fileName(shader)}{tr('editedByHand')}
          <button
            onClick={() => {
              void (async () => {
                const { doc: d, loaded: l } = now.current;
                if (!d || !l) return;
                const { text } = generate(d.root, { ...l.context, funcs: d.lib });
                await writeText(shader, text);
                disk.current.hlsl = text;
                setConflict(false);
              })().catch((e) => setStatus({ kind: 'error', text: errorText(e) }));
            }}
          >
            {tr('overwriteWithNodes')}
          </button>
          <button onClick={() => void doHandwritten()}>{tr('useEditedHlsl')}</button>
        </div>
      )}
      <div className="node-editor-canvas" onPointerMove={(e) => (pointer.current = { x: e.clientX, y: e.clientY })} onPointerLeave={() => (pointer.current = null)}>
        <div className="rf-crumbs">
          <button onClick={() => onLeave(true)} title={tr('leaveToOutermost')}>{tr('wholeGraph')}</button>
          <span>›</span>
          {group && (
            <>
              <button onClick={() => onLeave()}>{group}</button>
              <span>›</span>
            </>
          )}
          <button onClick={() => onLeave()} title={tr('leaveShader')}>{pass}</button>
          <span>›</span>
          {path.length === 0 ? <span>{tr('shader')}</span> : <button onClick={() => goTo([])}>{tr('shader')}</button>}
          {path.map((name, i) => (
            <span key={i} className="sg-crumb">
              <span>›</span>
              {i === path.length - 1 ? <span>{name}</span> : <button onClick={() => goTo(path.slice(0, i + 1))}>{name}</button>}
            </span>
          ))}
        </div>
        {path.length > 0 && doc && !isLocal(doc, path.at(-1)!) && <div className="sg-shared">{tr('registeredFunctionNote')}</div>}
        {status.text && (
          <div className={`inspector-status node-editor-status ${status.kind}`} title={tr('clickToClose', status.text)} onClick={() => setStatus({ kind: 'idle', text: '' })}>
            {status.text.split('\n').slice(0, 2).join(' / ')}
          </div>
        )}
        <ShaderActionsContext.Provider value={actions}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={(changes: NodeChange<FlowNode>[]) => setNodes((n) => applyNodeChanges(changes.filter((c) => c.type !== 'remove'), n))}
            onEdgesChange={(changes) => {
              const list = changes.filter((c) => c.type === 'select');
              if (list.length > 0)
                setSelectedEdges((s) => {
                  const next = new Set(s);
                  for (const c of list) if (c.selected) next.add(c.id);
                  else next.delete(c.id);
                  return next;
                });
            }}
            onNodeDragStop={(_, __, moved) => {
              const g = body();
              if (!g) return;
              const to = new Map(moved.map((n) => [n.id, n.position]));
              if (!g.nodes.some((n) => to.has(n.id) && (to.get(n.id)!.x !== n.x || to.get(n.id)!.y !== n.y))) return;
              edit({ ...g, nodes: g.nodes.map((n) => (to.has(n.id) ? { ...n, x: to.get(n.id)!.x, y: to.get(n.id)!.y } : n)) }, tr('moveVerb'));
            }}
            onConnect={(c) => doConnect(c)}
            onConnectEnd={onConnectEnd}
            isValidConnection={(c) => !!graph && c.source !== c.target && canConnect(graph, c.source, c.target)}
            onReconnectStart={() => (reconnecting.current = true)}
            onReconnect={(old, c) => {
              reconnecting.current = false;
              doConnect(c, old);
            }}
            onReconnectEnd={(_, edge) => {
              if (reconnecting.current) cut([edge.id]); // どこにもつながなかった
              reconnecting.current = false;
            }}
            onEdgeClick={(e, edge) => e.altKey && cut([edge.id])}
            onEdgeContextMenu={(e, edge) => {
              e.preventDefault();
              cut([edge.id]);
            }}
            onNodeDoubleClick={(e, n) => {
              if (n.data.node.kind === 'func' && !(e.target as HTMLElement).closest('input, select, button')) enter(n.data.node.name ?? '');
            }}
            onNodeContextMenu={(e, n) => {
              e.preventDefault();
              if (!n.selected) setNodes((list) => list.map((x) => ({ ...x, selected: x.id === n.id })));
              setMenu(null);
              const { x, y } = localPoint(e);
              setNodeMenu({ x, y, id: n.id });
            }}
            onPaneClick={() => {
              setMenu(null);
              setNodeMenu(null);
            }}
            onPaneContextMenu={(e) => {
              e.preventDefault();
              openMenu(localPoint(e as React.MouseEvent));
            }}
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            selectionOnDrag={lasso}
            panOnDrag={!lasso}
            autoPanOnSelection={false}
            zoomOnDoubleClick={false}
            colorMode="dark"
            minZoom={0.1}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={20} size={1} />
            <Controls showInteractive={false} />
          </ReactFlow>
        </ShaderActionsContext.Provider>
        {nodeMenu && doc && (
          <FloatingMenu className="rf-menu" x={nodeMenu.x} y={nodeMenu.y}>
            {(() => {
              const ids = nodes.filter((n) => n.selected || n.id === nodeMenu.id).map((n) => n.id);
              const n = graph?.nodes.find((x) => x.id === nodeMenu.id);
              const name = n?.kind === 'func' && funcsOf(doc)[n.name ?? ''] ? n.name! : '';
              const item = (label: string, run: () => void, title?: string) => (
                <button
                  title={title}
                  onClick={() => {
                    setNodeMenu(null);
                    run();
                  }}
                >
                  {label}
                </button>
              );
              return (
                <>
                  {ids.some((id) => id !== IN && id !== OUT) && item(tr('makeFunctionMenu'), () => groupNodes(ids), tr('makeFunctionTitle'))}
                  {name && item(tr('openFunctionMenu'), () => enter(name))}
                  {name && item(tr('expandFunctionMenu'), () => ungroup([nodeMenu.id]), tr('expandFunctionTitle'))}
                  {name && isLocal(doc, name) && item(tr('renameFunctionMenu'), () => renameTo(name))}
                  {name && isLocal(doc, name) && item(tr('registerFunctionMenu'), () => register(name), tr('registerFunctionNote'))}
                  {ids.some((id) => id !== IN && id !== OUT) && item(tr('delete'), () => graph && edit(removeItems(graph, ids, []), tr('delete')))}
                </>
              );
            })()}
          </FloatingMenu>
        )}
        {menu && (
          <FloatingMenu className="rf-menu sg-menu" x={menu.x} y={menu.y}>
            <input
              value={filter}
              autoFocus
              placeholder={tr('searchByName')}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown[0]) void pick(shown[0]);
                if (e.key === 'Escape') setMenu(null);
              }}
            />
            <div className="sg-menu-list" style={{ maxHeight: Math.max(120, Math.min(360, (canvasRect()?.height ?? 400) - 56)) }}>
              {shown.map((m, i) => (
                <div key={`${m.section}.${m.label}.${m.node.kind}.${m.node.name ?? ''}`}>
                  {m.section !== shown[i - 1]?.section && <div className="rf-menu-title">{m.section}</div>}
                  <button onClick={() => void pick(m)} title={m.hint}>
                    {m.label}
                    {m.hint && <span className="muted">{m.hint}</span>}
                  </button>
                </div>
              ))}
              {shown.length === 0 && <div className="rf-menu-note">{tr('notFoundShort')}</div>}
              {!menu.from && !filter && path.length === 0 && (
                <>
                  <div className="rf-menu-title">{tr('addIoHeading')}</div>
                  {(['input', 'constant', 'sampler', 'output'] as const).map((kind) => (
                    <button
                      key={kind}
                      onClick={() => {
                        setMenu(null);
                        setPort({ kind, at: menu.at });
                      }}
                    >
                      {{ input: tr('textureEllipsis'), constant: tr('constantEllipsis'), sampler: tr('samplerEllipsis'), output: tr('outputEllipsis') }[kind]}
                    </button>
                  ))}
                </>
              )}
            </div>
          </FloatingMenu>
        )}
      </div>
      {naming && <FuncNameDialog request={naming} onClose={() => setNaming(null)} />}
      {port && <AddPortDialog request={{ pass, kind: port.kind }} ports={ports} withNode={withNode} onDone={(text) => void onPortAdded(text)} onClose={() => setPort(null)} />}
      {leaving && (
        <div className="modal-backdrop" onClick={() => setLeaving(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">{tr('switchToHand')}</div>
            <div className="muted modal-note">{tr('switchToHandConfirm')}</div>
            <div className="modal-actions">
              <button onClick={() => setLeaving(false)}>{tr('dontDo')}</button>
              <button onClick={() => void doHandwritten()}>{tr('switchVerb')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
