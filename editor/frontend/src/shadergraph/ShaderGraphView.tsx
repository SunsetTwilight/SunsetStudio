// ============================================================
//  シェーダーの中のノードの画面 (ノードエディターでパスをダブルクリックして入る)
//
//  変えると、少し待ってからファイルに書く。ノード (.graph.json) はいつも書き、HLSL はコンパイルできたときだけ書く
//  (できない間は、前のシェーダーのまま描く)。元に戻す (Ctrl+Z) は、この画面だけの履歴。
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
import { addTime, compileText, loadContext, loadGraphOf, readText, switchToHandwritten, writeText, type LoadedContext } from './files';
import { generate, graphPathFor, isEdited, isGenerated, usesLights } from './generate';
import { addNode, canConnect, connect, copyNodes, graphText, linkId, linkTo, OUT, pasteNodes, patchNode, removeItems, setValue, type PinRef, type ShaderClip, type ShaderGraph } from './graph';
import { evaluate, groupOf, inputPins, menuItems, oldPins, titleOf, type MenuItem } from './nodes';
import { ShaderActionsContext, ShaderNodeView, type ShaderActions, type ShaderNodeData } from './nodeViews';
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
let clipboard: ShaderClip | null = null;

export function ShaderGraphView({ pass, group, shader, vs, mesh, ports, withNode, onLeave }: Props) {
  const tr = useTr();
  const flow = useReactFlow();
  const flowStore = useStoreApi();
  const wrapper = useRef<HTMLDivElement>(null);
  const lasso = useLasso(wrapper);
  const [graph, setGraph] = useState<ShaderGraph | null>(null);
  const [loaded, setLoaded] = useState<LoadedContext | null>(null);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [selectedEdges, setSelectedEdges] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<AddMenu | null>(null);
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState<{ kind: 'idle' | 'busy' | 'ok' | 'error'; text: string }>({ kind: 'idle', text: '' });
  const [conflict, setConflict] = useState(false); // HLSL が手で書き換えられている
  const [leaving, setLeaving] = useState(false); // 手書きに切り替えるかの確認
  const [port, setPort] = useState<{ kind: PortKind; at: XY } | null>(null);

  // ---- 読み込みと保存 ----
  const now = useRef({ graph: null as ShaderGraph | null, loaded: null as LoadedContext | null, conflict: false });
  now.current = { graph, loaded, conflict };
  const disk = useRef({ graph: '', hlsl: '' });
  const saving = useRef({ timer: 0, busy: false, again: false });
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;

  const flush = useCallback(async (): Promise<void> => {
    const s = saving.current;
    clearTimeout(s.timer);
    if (s.busy) return void (s.again = true);
    const { graph: g, loaded: l, conflict: stop } = now.current;
    if (!g || !l || stop) return;
    s.busy = true;
    try {
      const json = graphText(g);
      if (json !== disk.current.graph) {
        await writeText(graphPathFor(g.shader), json);
        disk.current.graph = json;
      }
      const { text } = generate(g, l.context);
      if (text === disk.current.hlsl) return setStatus((v) => (v.kind === 'error' ? { kind: 'idle', text: '' } : v));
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
      setStatus({ kind: 'ok', text: tr('savedAndApplied') });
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
        const g = { ...(await loadGraphOf(shader)), shader, vs };
        const l = await loadContext(g, mesh);
        if (!alive) return;
        disk.current = { graph: graphText(g), hlsl: text };
        setConflict(isEdited(text));
        setLoaded(l);
        setGraph(g);
      } catch (e) {
        if (alive) leaveRef.current(false, tr('shaderNodesOpenFailed', errorText(e)));
      }
    })();
    return () => void (alive = false);
  }, [shader, vs, mesh]);

  const reload = useCallback(async () => {
    const g = now.current.graph;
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

  const made = useMemo(() => (graph && loaded ? generate(graph, loaded.context) : null), [graph, loaded, tr]);
  useEffect(() => {
    if (made && !conflict) schedule();
  }, [made, conflict, schedule]);

  // ---- 編集と履歴 ----
  const past = useRef<{ graph: ShaderGraph; label: string; time: number }[]>([]);
  const future = useRef<ShaderGraph[]>([]);
  const edit = useCallback((next: ShaderGraph, label: string, merge = false) => {
    const g = now.current.graph;
    if (!g || next === g) return;
    // 色のドラッグのように続けて変えるものは、1 回の操作にまとめる
    const last = past.current.at(-1);
    const time = Date.now();
    if (last && last.label === label && merge && time - last.time < 700) last.time = time;
    else past.current.push({ graph: g, label, time });
    if (past.current.length > 200) past.current.shift();
    future.current = [];
    now.current.graph = next;
    setGraph(next);
  }, [tr]);
  const undoRedo = (undo: boolean) => {
    const g = now.current.graph;
    const next = undo ? past.current.pop()?.graph : future.current.pop();
    if (!g || !next) return setStatus({ kind: 'ok', text: undo ? tr('undoLimit') : tr('nothingToRedo') });
    if (undo) future.current.push(g);
    else past.current.push({ graph: g, label: '', time: 0 });
    now.current.graph = next;
    setGraph(next);
  };

  const [toSelect, setToSelect] = useState<string[] | null>(null); // 足したノードを選ぶ
  const insert = useCallback(
    (item: MenuItem['node'], m: Pick<AddMenu, 'at' | 'from'>) => {
      const g = now.current.graph;
      const c = now.current.loaded?.context;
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
  const context = loaded?.context;
  useEffect(() => {
    if (!graph || !context || !made) return;
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]));
      return graph.nodes.map((n) => {
        const pins: ShaderNodeData['ins'] = [...inputPins(n, context), ...oldPins(n).filter((p) => linkTo(graph, n.id, p.id))].map((p) => ({ ...p, linked: !!linkTo(graph, n.id, p.id), type: made.inTypes[`${n.id}.${p.id}`] }));
        if (n.id === OUT) {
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
    const g = now.current.graph;
    if (!g) return;
    if (!canConnect(g, c.source, c.target)) return setStatus({ kind: 'error', text: tr('connectionCycle') });
    edit(connect(replaced ? removeItems(g, [], [replaced.id]) : g, [c.source, c.sourceHandle ?? ''], [c.target, c.targetHandle ?? '']), tr('connect'));
  };
  const cut = (ids: string[], label = tr('cutLineMenu')) => {
    const g = now.current.graph;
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
    const old = s.fromHandle.type === 'target' && now.current.graph && linkTo(now.current.graph, ...ref);
    if (old) return cut([linkId(old)]);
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
    const g = now.current.graph;
    const key = e.key.toLowerCase();
    const take = () => {
      e.preventDefault();
      e.stopPropagation(); // 外のノードエディターと、全体の元に戻すへは渡さない
      return !e.repeat;
    };
    const picked = nodes.filter((n) => n.selected).map((n) => n.id);
    if (!g) return;
    if (!e.ctrlKey) {
      if (key === 'escape') return setMenu(null);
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
    if (e.shiftKey || (key !== 'c' && key !== 'v' && key !== 'd')) return;
    if (key === 'c' && windowOf(t).getSelection()?.toString()) return;
    if (!take()) return;
    if (key === 'v') {
      if (!clipboard) return;
      const p = pointer.current && flow.screenToFlowPosition(pointer.current);
      const r = pasteNodes(g, clipboard, p ? [Math.round(p.x), Math.round(p.y)] : undefined);
      edit(r.graph, tr('paste'));
      return setToSelect(r.ids);
    }
    const clip = copyNodes(g, picked);
    if (!clip) return setStatus({ kind: 'error', text: tr('chooseNodesToCopy') });
    if (key === 'c') {
      clipboard = clip;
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
      value: (id, pin, value) => now.current.graph && edit(setValue(now.current.graph, id, pin, value), msg('valuePin', id, pin), true),
      patch: (id, patch) => now.current.graph && edit(patchNode(now.current.graph, id, patch), tr('changeSetting')),
      addOutput: () => setPort({ kind: 'output', at: [0, 0] }),
    }),
    [edit, tr],
  );

  const items = useMemo(() => (context ? menuItems(context) : []), [context, tr]);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const side = menu?.from?.side;
    return items.filter((m) => {
      // 出力の〇から引いたときは、入力の〇があるものだけ
      if (side === 'source' && m.group === 'input' && m.node.kind !== 'texture') return false;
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
    <div className="panel node-editor shader-graph" ref={wrapper} onClick={() => menu && setMenu(null)}>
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
                const g = now.current.graph;
                const l = now.current.loaded;
                if (!g || !l) return;
                const { text } = generate(g, l.context);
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
          <span>{tr('shader')}</span>
        </div>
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
              const g = now.current.graph;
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
            onPaneClick={() => setMenu(null)}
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
              {!menu.from && !filter && (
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
