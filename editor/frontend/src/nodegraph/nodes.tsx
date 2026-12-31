// ============================================================
//  ノードエディターのノード (React Flow のカスタムノード)
//
//    PassNode      パス。左に入力 (in:<番号>)、右に出力 (out:<番号>)、最後の行に新しい入力 / 出力 (+)。
//                  色と深度の出力は左にも〇 (thru:<番号>) があり、前のノードの結果を受け取って重ねる (flow.ts)。
//                  深度を比べるだけの入力 (DSVRead) は、右の〇 (hold:<番号>) からそのまま次へ渡す
//                  行には定義名を出す (未接続は薄く。つないだリソースは線とツールチップで分かる)。
//                  入力 / 出力はシェーダーの宣言で決まり、線を消しても〇は残る。シェーダーにないものは ⚠
//    ResourceNode  リソース。左 (in) に書くパス、右 (out) から読むパス
//    GroupNode     いくつかのノードを畳んだもの (groups.ts)。GateNode はグループの中から見た、外とつながる出入り口
//    BundleNode    同じノードで描くメッシュの束。開くと一覧が出て、行の〇 (obj:<id>) から 1 つずつ (選んだ行はまとめて) つなげる
//    MeshNode      シーンのメッシュ。右 (out、スロットごとに slot:<名前>) から、描くパスの「Mesh」の〇へつながる
//  実行の情報 (GPU 時間、実行しない理由、コンパイルの診断) は data の runtime に入れて渡す。
// ============================================================
import { createContext, memo, useContext, useEffect, useState } from 'react';
import { Handle, Position, type NodeProps, useUpdateNodeInternals } from '@xyflow/react';
import type { PortTypeInfo } from '../bridge/protocol';
import { shortFormat, shortType } from '../state/portTypes';
import { isSelectableLayer } from '../state/layers';
import { MESH_HANDLE, type BundleNodeData, type MeshNodeData } from './meshes';
import { PASS_WIDTH, RES_WIDTH } from './model';
import type { ConstRow, PassNodeData, RefInfo, ResourceNodeData, SamplerRow } from './model';
import { ADDRESSES, FILTERS, SOURCE_HELP, sourceLabel, type BuiltinNodeData, type ConstNodeData, type SamplerNodeData } from './sources';
import { ImageSelect, Thumbnail } from './ImageField';
import type { ResourceImage } from './images';
import { labelWidth, verticalHandle, type VerticalPorts } from './vertical';
import { GATE_WIDTH, GROUP_WIDTH, type GateNodeData, type GroupNodeData, type GroupPort } from './groups';
import { LIGHT_HANDLE, type LightNodeData } from './lights';
import { parsePortNode } from './meshPorts';
import { VIEW_WIDTH, VIEWS_WIDTH, type ViewNodeData, type ViewRow } from './views';
import { BLEND_ALPHA_FACTORS, BLEND_FACTORS, BLEND_OPS, blendNodeMode, DEPTH_FUNCS, type StateKind, type StateNodeData, type StateRow } from './states';
import { BLEND_LABEL, blendValues, type BlendMode } from '../state/blend';
import { VarField } from '../inspector/NodeResourceEditor';
import type { JsonObject, JsonValue } from '../bridge/protocol';
import { msg, tr, useTr } from '../i18n';

// ノードの中の操作 (パネルが中身を入れる)
export const nodeActions = {
  pick: (_e: React.MouseEvent, _pass: string, _row: { constant: ConstRow } | { sampler: SamplerRow } | { state: StateRow }) => {},
  add: (_pass: string, _side: 'input' | 'output') => {},
  depthMode: (_pass: string, _mode: 'read' | 'write') => {},
  selectResource: (_resource: string) => {},
  toggleBundle: (_id: string) => {},
  addMeshPort: () => {},
  meshPortMenu: (_e: React.MouseEvent, _port: string) => {},
  renameMeshPort: (_e: React.MouseEvent, _port: string) => {},
  pickMember: (_e: React.MouseEvent, _bundle: string, _object: string, _shown: string[]) => {},
  memberMenu: (_e: React.MouseEvent, _bundle: string, _object: string) => {},
  setConst: (_node: string, _variable: string, _value: JsonValue, _label: string) => {},
  setImage: (_resource: string, _image: ResourceImage | null, _label: string) => {},
  setState: (_kind: StateKind, _node: string, _patch: JsonObject, _label: string) => {},
  setSampler: (_node: string, _patch: { filter?: string; address?: string }) => {},
};

export interface NodeRuntime {
  gpuMs?: number;
  skipped?: string; // 実行しない理由 (表示用の文)
  order?: number; // 実行順 (1 から)
  errors: string[];
  warnings: string[];
  shader?: string; // パイプラインの PS (Compute なら CS) のファイル名
  shaderErrors?: string[]; // コンパイルに失敗しているシェーダー
  meshes?: number; // 描くメッシュの数 (メッシュを描くパス)
  types?: { inputs: PortTypeInfo[]; outputs: PortTypeInfo[] }; // 入力 / 出力の型とフォーマット (パス)
}

// 行に出す型 (シェーダーの型 · フォーマット)。型が合わなければ ⚠
function TypeTag({ t }: { t?: PortTypeInfo }) {
  const tr = useTr();
  if (!t || (!t.type && !t.format && !t.missing)) return null;
  const text = [shortType(t.type), shortFormat(t.format)].filter(Boolean).join('·');
  const warn = t.missing ?? t.mismatch;
  const title = [t.type ? tr('typeTitle', t.type) : '', t.format ? tr('formatTitle', t.format) : '', t.missing ?? '', t.mismatch ?? ''].filter(Boolean).join('\n');
  return (
    <span className={`rf-type${warn ? ' mismatch' : ''}`} title={title}>
      {warn ? '⚠' : ''}
      {text}
    </span>
  );
}

export type PassFlowData = PassNodeData & { runtime: NodeRuntime };
export type ResourceFlowData = ResourceNodeData & { runtime: NodeRuntime };

const TYPE_BADGE: Record<string, string> = { Raster: 'R', Compute: 'C', Copy: 'Cp' };

function baseName(path: string) {
  const i = path.lastIndexOf('/');
  return (i >= 0 ? path.slice(i + 1) : path).replace(/\.json$/, '');
}

// 行に出す使い方 (bind があれば bind も。load は tooltip に出す)
function refLabel(r: RefInfo) {
  return r.bind ? `${r.as} ${r.bind}` : r.as;
}
function refTitle(r: RefInfo, output: boolean) {
  const link = r.res ? (output ? tr('resourceName', r.res) : `← ${r.res}`) : output ? tr('unconnectedOwnTexture') : tr('unconnectedZero');
  return [r.name, link, r.as, r.bind ? `bind ${r.bind}` : '', r.load ? `load ${r.load}` : ''].filter(Boolean).join(' · ');
}
function refClass(r: RefInfo) {
  return r.res ? 'rf-ref' : 'rf-ref unconnected';
}

function diagTitle(rt: NodeRuntime) {
  return [...rt.errors.map((e) => tr('errorColon', e)), ...rt.warnings.map((w) => tr('warningColon', w))].join('\n');
}

// 上 (受け取る) と下 (渡す) の〇。左右の〇と同じもので、ノードを縦に並べたときの線はこちらを通る
interface EdgeDot {
  handle: string;
  kind: string;
  label: string; // 縦の線があるときに出す名前
  title: string;
}
export const VerticalContext = createContext<Map<string, VerticalPorts>>(new Map());
// 縦の線がある側 (in = 上、out = 下) と、左右の〇を隠すか。向きが変わると〇の位置も変わるので、測り直してもらう
function useVertical(id: string, labels = '') {
  const v = useContext(VerticalContext).get(id);
  const measure = useUpdateNodeInternals();
  const key = v && (v.in || v.out) ? `${v.in}${v.out}${[...v.beside].join(' ')}|${labels}` : '';
  useEffect(() => measure(id), [measure, id, key]);
  return { in: !!v?.in, out: !!v?.out, off: (dir: 'in' | 'out', handle: string) => !!v?.[dir] && !v.beside.has(`${dir}|${handle}`) };
}
// 〇ごとの幅。名前を出すときは名前に合わせ、出さないときは詰めて並べる
function dotWidths(dots: EdgeDot[], width: number, on: boolean): number[] {
  if (on) return dots.map((d) => Math.max(26, labelWidth(d.label) + 14));
  return dots.map(() => Math.min(26, (width - 24) / dots.length));
}
const labelsOf = (...sides: EdgeDot[][]) => sides.flat().map((d) => d.label).join('|');
const sum = (v: number[]) => v.reduce((x, y) => x + y, 0);
// 名前が入る幅。足りなければノードを横に広げる
const nodeWidth = (base: number, ...sides: [on: boolean, dots: EdgeDot[]][]) => Math.max(base, ...sides.map(([on, dots]) => (on ? Math.ceil(sum(dotWidths(dots, base, true))) + 16 : 0)));
// 縦の線がある側の〇の名前。ノードの中に、〇に合わせて並べる
function EdgeNames({ side, dots, width, on }: { side: 'top' | 'bottom'; dots: EdgeDot[]; width: number; on: boolean }) {
  if (!on || !dots.some((d) => d.label)) return null;
  const widths = dotWidths(dots, width, on);
  return (
    <div className={`rf-v-names ${side}`}>
      {dots.map((d, i) => (
        <span key={d.handle} className="rf-v-name" style={{ width: widths[i] }} title={d.title}>{d.label}</span>
      ))}
    </div>
  );
}
function EdgeDots({ side, dots, width, on }: { side: 'top' | 'bottom'; dots: EdgeDot[]; width: number; on: boolean }) {
  const widths = dotWidths(dots, width, on);
  const center = (i: number) => sum(widths.slice(0, i)) + widths[i] / 2 - sum(widths) / 2;
  return (
    <>
      {dots.map((d, i) => (
        <Handle
          key={d.handle}
          type={side === 'top' ? 'target' : 'source'}
          position={side === 'top' ? Position.Top : Position.Bottom}
          id={verticalHandle(d.handle)}
          className={`rf-handle rf-v ${d.kind}${on ? ' on' : ''}`}
          style={{ left: `calc(50% + ${center(i)}px)` }}
          title={d.title}
        />
      ))}
    </>
  );
}
// 左右の〇。隠しても、線が横に戻ったときのために場所は残す
const sideDot = (off: boolean, kind: string) => ({ isConnectable: !off, className: `rf-handle ${kind}${off ? ' off' : ''}` });
// 受け取る〇と渡す〇を同じ順に並べて、縦に並べたノードの線が交差しないようにする (書く流れが先、読むだけの入力はあと)
function passDots(d: PassNodeData): { top: EdgeDot[]; bottom: EdgeDot[] } {
  const name = (r: RefInfo) => r.name || r.res;
  const hold = d.inputs.flatMap((r, i) => (r.as === 'DSVRead' ? [{ r, i }] : []));
  return {
    top: [
      ...d.outputs.flatMap((r, i) => (r.through ? [{ handle: `thru:${i}`, kind: 'write', label: name(r), title: tr('receives', name(r)) }] : [])),
      ...hold.map(({ r, i }) => ({ handle: `in:${i}`, kind: 'write', label: name(r), title: tr('receivesReadOnly', name(r)) })),
      ...d.inputs.flatMap((r, i) => (r.as === 'DSVRead' ? [] : [{ handle: `in:${i}`, kind: 'read', label: name(r), title: tr('reads', name(r)) }])),
    ],
    bottom: [
      ...d.outputs.map((r, i) => ({ handle: `out:${i}`, kind: 'write', label: name(r), title: tr('passesOn', name(r)) })),
      ...hold.map(({ r, i }) => ({ handle: `hold:${i}`, kind: 'write', label: name(r), title: tr('passesOn', name(r)) })),
    ],
  };
}
// グループと出入り口: 流れの〇だけ (メッシュ、定数、サンプラーと、点線の〇は左右だけ)
const isFlow = (p: GroupPort) => (p.kind === 'write' || p.kind === 'read') && !p.open;
const flowDots = (ports: GroupPort[]): EdgeDot[] =>
  (['write', 'read'] as const).flatMap((kind) => ports.filter((p) => p.kind === kind && !p.open).map((p) => ({ handle: p.handle, kind, label: p.label || p.owner, title: portTitle(p) })));

export function PassNode({ id, data, selected }: NodeProps & { data: PassFlowData }) {
  const tr = useTr();
  const rt = data.runtime;
  // 〇が増減したら測り直してもらう (ノードの大きさが変わらないと React Flow は測り直さず、新しい〇の線が描かれない)
  const measure = useUpdateNodeInternals();
  const ports = [data.layer, data.inputs.map((r) => r.as === 'DSVRead'), data.outputs.map((r) => !!r.through), data.constants.map((c) => c.index), data.samplers.map((x) => x.register), data.states.map((x) => x.port)].join('|');
  useEffect(() => measure(id), [measure, id, ports]);
  const cls = ['rf-node', 'rf-pass', selected ? 'selected' : '', rt.skipped ? 'skipped' : '', rt.errors.length ? 'has-error' : rt.warnings.length ? 'has-warning' : '']
    .filter(Boolean)
    .join(' ');
  const dots = passDots(data);
  const v = useVertical(id, labelsOf(dots.top, dots.bottom));
  // 入力の行。深度を比べるだけの入力 (hold) は、R/W に切り替えても行が動かないように、出力のあとに出す
  const inputRow = (input: RefInfo, i: number) => {
          const hold = input.as === 'DSVRead'; // 深度を比べるだけ: 書かずに次へ渡す
          return (
            <div key={`i${i}`} className="rf-row">
              <span className="rf-in wide" title={hold ? tr('depthPassThrough', refTitle(input, false)) : refTitle(input, false)}>
                <Handle type="target" position={Position.Left} id={`in:${i}`} {...sideDot(v.off('in', `in:${i}`), hold ? 'write' : 'read')} />
                <span className={refClass(input)}>{input.name || input.res || `in${i}`}</span>
                <TypeTag t={rt.types?.inputs[i]} />
                <span className="rf-as">{hold ? '' : refLabel(input)}</span>
              </span>
              {hold && (
                <span className="rf-out narrow">
                  <button className="rf-chip nodrag" title={tr('depthToReadWrite')} onClick={() => nodeActions.depthMode(data.name, 'write')}>R</button>
                  <Handle type="source" position={Position.Right} id={`hold:${i}`} {...sideDot(v.off('out', `hold:${i}`), 'write')} />
                </span>
              )}
            </div>
          );
  };
  return (
    <div className={cls} style={{ width: nodeWidth(PASS_WIDTH, [v.in, dots.top], [v.out, dots.bottom]) }} title={diagTitle(rt) || undefined}>
      <EdgeDots side="top" dots={dots.top} width={PASS_WIDTH} on={v.in} />
      <EdgeDots side="bottom" dots={dots.bottom} width={PASS_WIDTH} on={v.out} />
      <EdgeNames side="top" dots={dots.top} width={PASS_WIDTH} on={v.in} />
      <div className="rf-head">
        <span className={`rf-badge type-${data.type}`}>{TYPE_BADGE[data.type] ?? data.type}</span>
        <span className="rf-name">{data.name}</span>
        {rt.order !== undefined && <span className="rf-order">#{rt.order}</span>}
        <span className="rf-ms">{rt.skipped ? '' : rt.gpuMs !== undefined ? `${rt.gpuMs.toFixed(3)} ms` : ''}</span>
      </div>
      <div className="rf-sub">
        {rt.skipped ? rt.skipped : data.pipeline ? baseName(data.pipeline) : data.type === 'Copy' ? tr('copy') : tr('noPipeline')}
        {!rt.skipped && rt.shader && <span className="rf-shader"> · {rt.shader}</span>}
        {rt.shaderErrors && rt.shaderErrors.length > 0 && (
          <span className="rf-shader-error" title={tr('shaderErrorTitle', rt.shaderErrors.join(', '))}>
            {tr('errorsSpace')}{rt.shaderErrors.length}
          </span>
        )}
      </div>
      <div className="rf-rows">
        {data.layer && (
          <div className="rf-row rf-mesh-row">
            {isSelectableLayer(data.layer) ? (
              <span className="rf-in" title={tr('passMeshTitle', data.layer)}>
                <Handle type="target" position={Position.Left} id={MESH_HANDLE} className="rf-handle mesh" />
                Mesh
                <span className="rf-as">{rt.meshes ?? ''}</span>
              </span>
            ) : (
              <span className="rf-in" title={data.layer === 'Shadow' ? tr('drawsShadowCasters') : tr('drawsGrid')}>
                {data.layer === 'Shadow' ? tr('shadowCasters') : tr('grid')}
                {data.layer === 'Shadow' && <span className="rf-as">{rt.meshes ?? ''}</span>}
              </span>
            )}
          </div>
        )}
        {data.light && (
          <div className="rf-row rf-mesh-row">
            <span className="rf-in" title={data.light === 'all' ? tr('passLightTitle') : tr('lightDirectionOnlyTitle')}>
              <Handle type="target" position={Position.Left} id={LIGHT_HANDLE} className="rf-handle light" />
              Light
              <span className="rf-as">{data.light === 'direction' ? tr('directionOnly') : (data.lights ?? 0)}</span>
            </span>
          </div>
        )}
        {data.inputs.map((input, i) => input.as !== 'DSVRead' && inputRow(input, i))}
        {data.outputs.map((output, i) => (
          <div key={`o${i}`} className="rf-row rf-through-row" title={refTitle(output, true)}>
            <span className="rf-in narrow" title={output.through ? tr('receivePrevTitle') : undefined}>
              {output.through && <Handle type="target" position={Position.Left} id={`thru:${i}`} {...sideDot(v.off('in', `thru:${i}`), 'write')} />}
            </span>
            <span className="rf-out wide">
              {output.res && !output.used && (
                <button className="rf-chip open nodrag" title={tr('unreceivedTitle')} onClick={(e) => { e.stopPropagation(); nodeActions.selectResource(output.res); }}>
                  {output.res}
                </button>
              )}
              {output.as === 'DSV' ? (
                <button className="rf-chip nodrag" title={tr('depthToRead')} onClick={() => nodeActions.depthMode(data.name, 'read')}>R/W</button>
              ) : (
                <span className="rf-as">{refLabel(output)}</span>
              )}
              <TypeTag t={rt.types?.outputs[i]} />
              <span className={refClass(output)}>{output.name || output.res || `out${i}`}</span>
              <Handle type="source" position={Position.Right} id={`out:${i}`} {...sideDot(v.off('out', `out:${i}`), 'write')} />
            </span>
          </div>
        ))}
        {data.inputs.map((input, i) => input.as === 'DSVRead' && inputRow(input, i))}
        {data.constants.map((c) => {
          const open = c.source === 'zero';
          return (
            <div key={`c${c.index}`} className="rf-row rf-source-row">
              <span className="rf-in" title={[`cbuffer ${c.name}`, c.missing ?? ''].filter(Boolean).join('\n')}>
                <Handle type="target" position={Position.Left} id={`const:${c.index}`} className="rf-handle const" />
                <span className={open ? 'rf-ref unconnected' : 'rf-ref'}>{c.missing ? '⚠ ' : ''}{c.name}</span>
              </span>
              <button className={`rf-chip nodrag${open ? ' open' : ''}`} title={tr('chooseSourceTitle', sourceLabel(c.source), SOURCE_HELP[c.source] ? ` = ${tr(SOURCE_HELP[c.source])}` : '')} onClick={(e) => nodeActions.pick(e, data.name, { constant: c })}>
                {open ? '⚠ ' : ''}{sourceLabel(c.source)}
              </button>
            </div>
          );
        })}
        {data.samplers.map((s) => (
          <div key={s.register} className="rf-row rf-source-row">
            <span className="rf-in" title={tr('samplerTitle', s.name, s.register)}>
              <Handle type="target" position={Position.Left} id={`samp:${s.register}`} className="rf-handle sampler" />
              <span className={s.link ? 'rf-ref' : 'rf-ref unconnected'}>{s.name}</span>
            </span>
            <button className="rf-chip nodrag" title={tr('chooseSource')} onClick={(e) => nodeActions.pick(e, data.name, { sampler: s })}>
              {s.link || s.text}
            </button>
          </div>
        ))}
        {data.states.map((s) => (
          <div key={s.port} className="rf-row rf-source-row">
            <span className="rf-in" title={[s.name, s.missing ?? ''].filter(Boolean).join('\n')}>
              <Handle type="target" position={Position.Left} id={`state:${s.port}`} className="rf-handle state" />
              <span className={s.link ? 'rf-ref' : 'rf-ref unconnected'}>{s.missing ? '⚠ ' : ''}{s.name}</span>
            </span>
            <button className="rf-chip nodrag" title={tr('chooseStateTitle', s.text)} onClick={(e) => nodeActions.pick(e, data.name, { state: s })}>
              {s.link || s.text}
            </button>
          </div>
        ))}
        <div className="rf-row rf-new">
          <span className="rf-in" title={tr('addInputTitle')}>
            <Handle type="target" position={Position.Left} id="in:new" className="rf-handle new" />
            <button className="rf-add nodrag" onClick={() => nodeActions.add(data.name, 'input')}>{tr('addInput')}</button>
          </span>
          <span className="rf-out" title={tr('addOutputTitle')}>
            <button className="rf-add nodrag" onClick={() => nodeActions.add(data.name, 'output')}>{tr('addOutput')}</button>
            <Handle type="source" position={Position.Right} id="out:new" className="rf-handle new" />
          </span>
        </div>
      </div>
      <EdgeNames side="bottom" dots={dots.bottom} width={PASS_WIDTH} on={v.out} />
    </div>
  );
}

export function ResourceNode({ id, data, selected }: NodeProps & { data: ResourceFlowData }) {
  const tr = useTr();
  const v = useVertical(id);
  const rt = data.runtime;
  const cls = ['rf-node', 'rf-res', `kind-${data.resKind}`, selected ? 'selected' : '', rt.skipped ? 'skipped' : '', rt.errors.length ? 'has-error' : rt.warnings.length ? 'has-warning' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} title={diagTitle(rt) || undefined}>
      {!data.image && <Handle type="target" position={Position.Left} id="in" {...sideDot(v.off('in', 'in'), 'write')} />}
      {!data.image && <EdgeDots side="top" dots={[{ handle: 'in', kind: 'write', label: '', title: tr('writesTo', data.name) }]} width={RES_WIDTH} on={v.in} />}
      <EdgeDots side="bottom" dots={[{ handle: 'out', kind: 'read', label: '', title: tr('passesOn', data.name) }]} width={RES_WIDTH} on={v.out} />
      <div className="rf-head">
        <span className="rf-name">{data.name}</span>
      </div>
      <div className="rf-sub">
        {data.format} {data.size}
        {rt.skipped ? ` · ${rt.skipped}` : ''}
      </div>
      {data.image && <Thumbnail id={data.image.asset} />}
      {data.canPick && (
        <div className="rf-pick nodrag">
          <ImageSelect image={data.image} onSet={(image, label) => nodeActions.setImage(data.name, image, label)} />
        </div>
      )}
      <Handle type="source" position={Position.Right} id="out" {...sideDot(v.off('out', 'out'), 'read')} />
    </div>
  );
}

export const LightNode = memo(function LightNode({ data, selected }: NodeProps & { data: LightNodeData }) {
  const tr = useTr();
  const css = `rgb(${data.color.slice(0, 3).map((c) => Math.round(255 * Math.pow(Math.min(Math.max(c, 0), 1), 1 / 2.2))).join(',')})`;
  return (
    <div className={['rf-node', 'rf-mesh', 'rf-light', selected ? 'selected' : '', data.hidden ? 'skipped' : ''].filter(Boolean).join(' ')} title={`${data.name} (${data.type})${data.hidden ? tr('hiddenLine') : ''}`}>
      <div className="rf-head">
        <span className="rf-badge type-light">L</span>
        <span className="rf-swatch" style={{ background: css }} />
        <span className="rf-name">{data.name}</span>
        <Handle type="source" position={Position.Right} id="out" className="rf-handle light" />
      </div>
    </div>
  );
});

// data は変わらなければ同じものを渡すので、GPU 時間の更新では描き直さない (メッシュは数が多い)
export const MeshNode = memo(function MeshNode({ data, selected }: NodeProps & { data: MeshNodeData }) {
  const tr = useTr();
  const cls = ['rf-node', 'rf-mesh', selected ? 'selected' : '', data.hidden ? 'skipped' : '', data.undrawn ? 'undrawn' : ''].filter(Boolean).join(' ');
  const title = [data.name, data.hidden ? tr('hidden') : '', data.undrawn ? tr('undrawnMeshesTitle') : ''].filter(Boolean).join('\n');
  return (
    <div className={cls} title={title}>
      <div className="rf-head">
        <span className="rf-badge type-mesh">M</span>
        <span className="rf-name">{data.name}</span>
        {data.undrawn && <span className="rf-undrawn">⚠</span>}
        <Handle type="source" position={Position.Right} id="out" className="rf-handle mesh" />
      </div>
      {data.slots.map((s) => (
        <div key={s.name} className="rf-row rf-slot" title={s.override ? tr('slotOverride', s.name) : tr('slotSame', s.name)}>
          <span className={s.override ? 'rf-ref' : 'rf-ref unconnected'}>{s.name}</span>
          <Handle type="source" position={Position.Right} id={`slot:${s.name}`} className={`rf-handle ${s.override ? 'mesh' : 'new'}`} />
        </div>
      ))}
    </div>
  );
});

// 束。閉じていても、選んだメッシュの行だけは出す (そこから引き出せるように)
export interface BundleView extends BundleNodeData {
  open: boolean;
  picked: string[]; // 選んだ行
}
export const BundleNode = memo(function BundleNode({ id, data, selected }: NodeProps & { data: BundleView }) {
  const tr = useTr();
  const [filter, setFilter] = useState('');
  const picked = new Set(data.picked);
  const word = filter.trim().toLowerCase();
  const rows = data.members.filter((m) => (data.open ? !word || m.name.toLowerCase().includes(word) : picked.has(m.id)));
  const shown = rows.map((m) => m.id);
  const measure = useUpdateNodeInternals();
  const key = shown.join('|');
  useEffect(() => measure(id), [measure, id, key]);
  const cls = ['rf-node', 'rf-mesh', 'rf-bundle', selected ? 'selected' : '', data.undrawn ? 'undrawn' : ''].filter(Boolean).join(' ');
  return (
    <div className={cls} title={data.undrawn ? tr('undrawnBundleTitle') : undefined}>
      <div className="rf-head" title={tr('bundlePortTitle')} onDoubleClick={() => nodeActions.toggleBundle(id)}>
        <span className="rf-badge type-mesh">M</span>
        <span className="rf-name">Mesh {data.members.length}</span>
        {data.undrawn && <span className="rf-undrawn">⚠</span>}
        <Handle type="source" position={Position.Right} id="out" className="rf-handle mesh" />
      </div>
      <button
        className="rf-bundle-toggle nodrag"
        aria-expanded={data.open}
        onClick={(e) => {
          e.stopPropagation();
          nodeActions.toggleBundle(id);
        }}
      >
        {data.open ? '▾' : '▸'} {data.title}
      </button>
      {data.open && data.members.length > 10 && (
        <input className="rf-bundle-filter nodrag" type="search" placeholder={tr('filterByName')} value={filter} onChange={(e) => setFilter(e.target.value)} onClick={(e) => e.stopPropagation()} />
      )}
      {rows.length > 0 && (
        // 行が動くと〇の位置も変わるので、スクロールしたら測り直してもらう
        <div className="rf-bundle-list nodrag nowheel" onScroll={() => measure(id)}>
          {rows.map((m) => (
            <div
              key={m.id}
              className={`rf-row rf-member${picked.has(m.id) ? ' picked' : ''}${m.hidden ? ' hidden' : ''}`}
              title={tr('bundleMeshTitle', m.name, m.hidden ? tr('hiddenParen') : '')}
              onClick={(e) => nodeActions.pickMember(e, id, m.id, shown)}
              onContextMenu={(e) => nodeActions.memberMenu(e, id, m.id)}
            >
              <span className="rf-ref">{m.name}</span>
              <Handle type="source" position={Position.Right} id={`obj:${m.id}`} className="rf-handle mesh" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const portTitle = (p: GroupPort) => `${p.owner}${p.label ? tr('ofOwner', p.label) : ''}${p.open ? tr('entryUnconnected') : ''}`;
function PortSide({ p, side }: { p?: GroupPort; side: 'in' | 'out' }) {
  if (!p) return <span className={`rf-${side}`} />;
  const dot = <Handle type={side === 'in' ? 'target' : 'source'} position={side === 'in' ? Position.Left : Position.Right} id={p.handle} isConnectable={!p.open} className={`rf-handle ${p.kind}${p.open ? ' open' : ''}`} />;
  const owner = p.label ? <span className="rf-as rf-owner">{p.owner}</span> : null;
  return (
    <span className={`rf-${side}${p.open ? ' rf-open' : ''}`} title={portTitle(p)}>
      {side === 'in' && dot}
      {side === 'out' && owner}
      <span className="rf-ref">{p.label || p.owner}</span>
      {side === 'in' && owner}
      {side === 'out' && dot}
    </span>
  );
}
// 流れの先頭 (views.ts)。最初に書くテクスチャを並べ、右 (下) の〇から最初のパスへ渡す
export function ViewNode({ id, data, selected }: NodeProps & { data: ViewNodeData }) {
  const tr = useTr();
  // 1 つだけなら、名前は見出しに出すので〇には出さない
  const one = data.rows.length === 1 ? data.rows[0] : undefined;
  const base = one ? VIEW_WIDTH : VIEWS_WIDTH;
  const dots = data.rows.map((r, i): EdgeDot => ({ handle: `out:${i}`, kind: 'write', label: one ? '' : r.name, title: tr('startsDrawing', r.name, r.res) }));
  const v = useVertical(id, labelsOf(dots));
  const measure = useUpdateNodeInternals();
  const ports = data.rows.length;
  useEffect(() => measure(id), [measure, id, ports]);
  const kindText = (r: ViewRow) => [shortFormat(r.format), r.size].filter(Boolean).join(' ');
  return (
    <div className={`rf-node rf-view${selected ? ' selected' : ''}${data.rows.every((r) => r.free) ? ' free' : ''}`} style={{ width: one ? base : nodeWidth(base, [v.out, dots]) }} title={tr('viewTitle', one ? `\n${one.name}: ${one.res} ${kindText(one)}` : '')}>
      <EdgeDots side="bottom" dots={dots} width={base} on={v.out} />
      <div className="rf-head">
        <span className="rf-badge type-view">V</span>
        <span className="rf-name">{one ? one.name : 'View'}</span>
        {one && <span className="rf-as">{kindText(one)}</span>}
      </div>
      <div className="rf-rows">
        {data.rows.map((r, i) => {
          const off = v.off('out', `out:${i}`);
          return (
            <div key={i} className="rf-row">
              <span className="rf-out wide">
                <button className="rf-chip nodrag" disabled={r.res.startsWith('$')} title={tr('viewResourceTitle', r.res)} onClick={(e) => { e.stopPropagation(); nodeActions.selectResource(r.res); }}>{r.res}</button>
                {!one && <span className="rf-as">{kindText(r)}</span>}
                {!one && !off && <span className="rf-ref">{r.name}</span>}
                <Handle type="source" position={Position.Right} id={`out:${i}`} {...sideDot(off, 'write')} />
              </span>
            </div>
          );
        })}
      </div>
      <EdgeNames side="bottom" dots={dots} width={base} on={v.out} />
    </div>
  );
}
export interface GroupView extends GroupNodeData {
  runtime: NodeRuntime;
  steps: string; // 実行順 (#2–5)
  holds: boolean; // 選んでいるノードが中にある
}
export function GroupNode({ id, data, selected }: NodeProps & { data: GroupView }) {
  const tr = useTr();
  const rt = data.runtime;
  const [top, bottom] = [flowDots(data.inputs), flowDots(data.outputs)];
  const v = useVertical(id, labelsOf(top, bottom));
  // 縦につながった〇の名前は上下に出るので、左右の行は出さない
  const inputs = data.inputs.filter((p) => !isFlow(p) || !v.off('in', p.handle));
  const outputs = data.outputs.filter((p) => !isFlow(p) || !v.off('out', p.handle));
  const measure = useUpdateNodeInternals();
  const ports = [...data.inputs, ...data.outputs].map((p) => p.handle).join(' ') + data.inputs.length;
  useEffect(() => measure(id), [measure, id, ports]);
  const cls = ['rf-node', 'rf-group', selected ? 'selected' : '', data.holds ? 'holds' : '', rt.errors.length ? 'has-error' : rt.warnings.length ? 'has-warning' : ''].filter(Boolean).join(' ');
  return (
    <div className={cls} style={{ width: nodeWidth(GROUP_WIDTH, [v.in, top], [v.out, bottom]) }} title={diagTitle(rt) || tr('dblClickEnter')}>
      <EdgeDots side="top" dots={top} width={GROUP_WIDTH} on={v.in} />
      <EdgeDots side="bottom" dots={bottom} width={GROUP_WIDTH} on={v.out} />
      <EdgeNames side="top" dots={top} width={GROUP_WIDTH} on={v.in} />
      <div className="rf-head">
        <span className="rf-badge type-group">G</span>
        <span className="rf-name">{data.name}</span>
        {data.steps && <span className="rf-order">{data.steps}</span>}
        <span className="rf-ms">{rt.gpuMs !== undefined ? `${rt.gpuMs.toFixed(3)} ms` : ''}</span>
      </div>
      <div className="rf-sub">
        {tr('nodesSpace')}{data.members.length}
        {rt.meshes !== undefined ? tr('meshCountPart', rt.meshes) : ''}
        {rt.shaderErrors && rt.shaderErrors.length > 0 && <span className="rf-shader-error" title={rt.shaderErrors.join(', ')}>{tr('errorsSpace')}{rt.shaderErrors.length}</span>}
      </div>
      <div className="rf-rows">
        {Array.from({ length: Math.max(inputs.length, outputs.length) }, (_, i) => (
          <div key={i} className="rf-row">
            <PortSide p={inputs[i]} side="in" />
            <PortSide p={outputs[i]} side="out" />
          </div>
        ))}
      </div>
      <EdgeNames side="bottom" dots={bottom} width={GROUP_WIDTH} on={v.out} />
    </div>
  );
}
// 入口のメッシュの〇。作った〇は、ダブルクリックで名前を変え、右クリックのメニューで消せる
function MeshPortRow({ p }: { p: GroupPort }) {
  const tr = useTr();
  const id = parsePortNode(p.handle.slice(0, p.handle.lastIndexOf('|')));
  const dot = <Handle type="source" position={Position.Right} id={p.handle} className={`rf-handle ${p.add ? 'new' : 'mesh'}${p.open ? ' open' : ''}`} />;
  if (p.add)
    return (
      <span className="rf-out">
        <button className="rf-mesh-add nodrag" onClick={() => nodeActions.addMeshPort()} title={tr('addMeshPortTitle')}>{p.label}</button>
        {dot}
      </span>
    );
  const how = p.count ? tr('meshCount', p.count) : tr('connectMeshOutside');
  return (
    <span
      className={`rf-out${p.open ? ' rf-open' : ''}`}
      title={`${p.label} → ${p.owner}\n${how}${id ? tr('portRenameHint') : ''}`}
      onDoubleClick={id ? (e) => { e.stopPropagation(); nodeActions.renameMeshPort(e, id); } : undefined}
      onContextMenu={id ? (e) => { e.preventDefault(); e.stopPropagation(); nodeActions.meshPortMenu(e, id); } : undefined}
    >
      <span className="rf-as rf-owner">{p.owner}</span>
      <span className="rf-ref">{p.label}</span>
      {!!p.count && <span className="rf-count">{p.count}</span>}
      {dot}
    </span>
  );
}
export function GateNode({ id, data, selected }: NodeProps & { data: GateNodeData }) {
  const tr = useTr();
  const measure = useUpdateNodeInternals();
  const ports = data.ports.map((p) => p.handle).join(' ');
  const dots = flowDots(data.ports);
  const v = useVertical(id, labelsOf(dots));
  const dir = data.side === 'in' ? 'out' : 'in'; // 入口は中へ渡し、出口は中から受け取る
  useEffect(() => measure(id), [measure, id, ports]);
  return (
    <div className={`rf-node rf-gate${selected ? ' selected' : ''}`} style={{ width: nodeWidth(GATE_WIDTH, [v[dir], dots]) }} title={data.side === 'in' ? tr('entryNote') : tr('exitNote')}>
      <EdgeDots side={data.side === 'in' ? 'bottom' : 'top'} dots={dots} width={GATE_WIDTH} on={v[dir]} />
      {dir === 'in' && <EdgeNames side="top" dots={dots} width={GATE_WIDTH} on={v.in} />}
      <div className="rf-head">{data.side === 'in' ? 'Input' : 'Output'}</div>
      {data.ports.length === 0 && <div className="rf-sub">{data.side === 'in' ? tr('nothingReceived') : tr('nothingPassed')}</div>}
      {data.ports.filter((p) => !isFlow(p) || !v.off(dir, p.handle)).map((p) => (
        <div key={p.handle} className="rf-row">
          {/* 入口は右の〇から中へ、出口は左の〇で中から受け取る */}
          {p.kind === 'mesh' && data.side === 'in' ? <MeshPortRow p={p} /> : <PortSide p={p} side={dir} />}
        </div>
      ))}
      {dir === 'out' && <EdgeNames side="bottom" dots={dots} width={GATE_WIDTH} on={v.out} />}
    </div>
  );
}

// 自作の定数: つないだ cbuffer の変数の値を、ノードの上で変える
export function ConstNode({ data, selected }: NodeProps & { data: ConstNodeData }) {
  const tr = useTr();
  return (
    <div className={`rf-node rf-const${selected ? ' selected' : ''}`}>
      <div className="rf-head">
        <span className="rf-badge type-const">Const</span>
        <span className="rf-name">{data.name}</span>
        <Handle type="source" position={Position.Right} id="out" className="rf-handle const" />
      </div>
      {data.vars.length === 0 && <div className="rf-sub" title={tr('unusedVarsHidden')}>{tr('varsAppearHere')}</div>}
      {data.vars.map((v) => (
        <div key={v.name} className="rf-const-row nodrag nowheel" title={`${v.type}${v.columns > 1 ? v.columns : ''} ${v.name}`}>
          <span className="rf-ref">{v.name}</span>
          <VarField v={v} value={data.values[v.name]} source={data.values[v.name] === undefined ? 'default' : 'object'} onSet={(val, label) => nodeActions.setConst(data.name, v.name, val, label)} />
        </div>
      ))}
    </div>
  );
}

export function SamplerNode({ data, selected }: NodeProps & { data: SamplerNodeData }) {
  const tr = useTr();
  return (
    <div className={`rf-node rf-sampler${selected ? ' selected' : ''}`}>
      <div className="rf-head">
        <span className="rf-badge type-sampler">S</span>
        <span className="rf-name">{data.name}</span>
        <Handle type="source" position={Position.Right} id="out" className="rf-handle sampler" />
      </div>
      <div className="rf-sampler-row nodrag">
        <select title={tr('filterModeTitle')} value={data.filter} onChange={(e) => nodeActions.setSampler(data.name, { filter: e.target.value })}>
          {FILTERS.map(([v, label]) => (
            <option key={v} value={v}>{label}</option>
          ))}
        </select>
        <select title={tr('addressTitle')} value={data.address} onChange={(e) => nodeActions.setSampler(data.name, { address: e.target.value })}>
          {ADDRESSES.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </div>
    </div>
  );
}

// 深度の設定 / 重ね方
export function StateNode({ data, selected }: NodeProps & { data: StateNodeData }) {
  const tr = useTr();
  const v = data.values;
  const set = (patch: JsonObject, label: string) => nodeActions.setState(data.state, data.name, patch, label);
  const pick = (field: string, options: string[], title: string) => (
    <select title={title} value={String(v[field] ?? '')} onChange={(e) => set({ [field]: e.target.value }, `${field} = ${e.target.value}`)}>
      {options.map((o) => (
        <option key={o}>{o}</option>
      ))}
    </select>
  );
  const mode = data.state === 'blend' ? blendNodeMode(v) : null;
  return (
    <div className={`rf-node rf-sampler rf-state${selected ? ' selected' : ''}`}>
      <div className="rf-head">
        <span className="rf-badge type-state">{data.state === 'depth' ? 'Depth' : 'Blend'}</span>
        <span className="rf-name">{data.name}</span>
        <Handle type="source" position={Position.Right} id="out" className="rf-handle state" />
      </div>
      {data.state === 'depth' ? (
        <div className="rf-sampler-row nodrag">
          <select title={tr('depthFuncTitle')} value={String(v.depthFunc ?? 'Less')} onChange={(e) => set({ depthFunc: e.target.value }, e.target.value)}>
            {DEPTH_FUNCS.map(([f, label]) => (
              <option key={f} value={f}>{tr(label)}</option>
            ))}
          </select>
          <label title={tr('depthWriteTitle')}>
            <input type="checkbox" checked={v.depthWriteMask !== 'Zero'} onChange={(e) => set({ depthWriteMask: e.target.checked ? 'All' : 'Zero' }, e.target.checked ? msg('write') : msg('dontWrite'))} />
            {tr('write')}
          </label>
        </div>
      ) : (
        <>
          <div className="rf-sampler-row nodrag">
            <select
              title={tr('blendNodeModeTitle')}
              value={mode!}
              onChange={(e) => (e.target.value === 'custom' ? set({ custom: true, blendEnable: true }, msg('custom')) : set({ custom: false, ...blendValues(e.target.value as BlendMode) }, msg(BLEND_LABEL[e.target.value as BlendMode])))}
            >
              {(Object.keys(BLEND_LABEL) as BlendMode[]).map((m) => (
                <option key={m} value={m}>{tr(BLEND_LABEL[m])}</option>
              ))}
              <option value="custom">{tr('custom')}</option>
            </select>
          </div>
          {mode === 'custom' && (
            <>
              <div className="rf-sampler-row nodrag"><span title={tr('color')}>{tr('color')}</span>{pick('srcBlend', BLEND_FACTORS, msg('srcBlendTitle'))}{pick('blendOp', BLEND_OPS, msg('blendOpTitle'))}{pick('destBlend', BLEND_FACTORS, msg('destBlendTitle'))}</div>
              <div className="rf-sampler-row nodrag"><span title={tr('alpha')}>A</span>{pick('srcBlendAlpha', BLEND_ALPHA_FACTORS, msg('srcBlendAlphaTitle'))}{pick('blendOpAlpha', BLEND_OPS, msg('blendOpAlphaTitle'))}{pick('destBlendAlpha', BLEND_ALPHA_FACTORS, msg('destBlendAlphaTitle'))}</div>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function BuiltinNode({ data, selected }: NodeProps & { data: BuiltinNodeData }) {
  const tr = useTr();
  return (
    <div className={`rf-node rf-const rf-builtin${selected ? ' selected' : ''}`} title={SOURCE_HELP[data.name] && tr(SOURCE_HELP[data.name])}>
      <div className="rf-head">
        <span className="rf-name">{data.label}</span>
        <Handle type="source" position={Position.Right} id="out" className="rf-handle const" />
      </div>
    </div>
  );
}

export const nodeTypes = { pass: PassNode, view: ViewNode, resource: ResourceNode, mesh: MeshNode, light: LightNode, bundle: BundleNode, nodeGroup: GroupNode /* group は React Flow の組み込みの種類で、枠が付く */, gate: GateNode, const: ConstNode, sampler: SamplerNode, state: StateNode, builtin: BuiltinNode };
