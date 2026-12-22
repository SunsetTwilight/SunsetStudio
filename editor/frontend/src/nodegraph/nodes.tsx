// ============================================================
//  ノードエディターのノード (React Flow のカスタムノード)
//
//    PassNode      パス。左に入力 (in:<番号>)、右に出力 (out:<番号>)、最後の行に新しい入力 / 出力 (+)。
//                  行には定義名を出す (未接続は薄く。つないだリソースは線とツールチップで分かる)。
//                  入力 / 出力はシェーダーの宣言で決まり、線を消しても〇は残る。シェーダーにないものは ⚠
//    ResourceNode  リソース。左 (in) に書くパス、右 (out) から読むパス
//    MeshNode      シーンのメッシュ。右 (out、スロットごとに slot:<名前>) から、描くパスの「メッシュ」の〇へつながる
//  実行の情報 (GPU 時間、実行しない理由、コンパイルの診断) は data の runtime に入れて渡す。
// ============================================================
import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { PortTypeInfo } from '../bridge/protocol';
import { shortFormat, shortType } from '../state/portTypes';
import { isSelectableLayer } from '../state/layers';
import { MESH_HANDLE, type MeshNodeData } from './meshes';
import type { PassNodeData, RefInfo, ResourceNodeData } from './model';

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
  if (!t || (!t.type && !t.format && !t.missing)) return null;
  const text = [shortType(t.type), shortFormat(t.format)].filter(Boolean).join('·');
  const warn = t.missing ?? t.mismatch;
  const title = [t.type ? `型 ${t.type}` : '', t.format ? `フォーマット ${t.format}` : '', t.missing ?? '', t.mismatch ?? ''].filter(Boolean).join('\n');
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
  const link = r.res ? (output ? `→ ${r.res}` : `← ${r.res}`) : output ? '未接続 (パス専用のテクスチャに書く)' : '未接続 (0 を読む)';
  return [r.name, link, r.as, r.bind ? `bind ${r.bind}` : '', r.load ? `load ${r.load}` : ''].filter(Boolean).join(' · ');
}
function refClass(r: RefInfo) {
  return r.res ? 'rf-ref' : 'rf-ref unconnected';
}

function diagTitle(rt: NodeRuntime) {
  return [...rt.errors.map((e) => `エラー: ${e}`), ...rt.warnings.map((w) => `警告: ${w}`)].join('\n');
}

export function PassNode({ data, selected }: NodeProps & { data: PassFlowData }) {
  const rt = data.runtime;
  const rows = Math.max(data.inputs.length, data.outputs.length);
  const cls = ['rf-node', 'rf-pass', selected ? 'selected' : '', rt.skipped ? 'skipped' : '', rt.errors.length ? 'has-error' : rt.warnings.length ? 'has-warning' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} title={diagTitle(rt) || undefined}>
      <div className="rf-head">
        <span className={`rf-badge type-${data.type}`}>{TYPE_BADGE[data.type] ?? data.type}</span>
        <span className="rf-name">{data.name}</span>
        {rt.order !== undefined && <span className="rf-order">#{rt.order}</span>}
        <span className="rf-ms">{rt.skipped ? '' : rt.gpuMs !== undefined ? `${rt.gpuMs.toFixed(3)} ms` : ''}</span>
      </div>
      <div className="rf-sub">
        {rt.skipped ? rt.skipped : data.pipeline ? baseName(data.pipeline) : data.type === 'Copy' ? 'コピー' : '(パイプラインなし)'}
        {!rt.skipped && rt.shader && <span className="rf-shader"> · {rt.shader}</span>}
        {rt.shaderErrors && rt.shaderErrors.length > 0 && (
          <span className="rf-shader-error" title={`コンパイルできないシェーダー (描画は前のまま): ${rt.shaderErrors.join(', ')}`}>
            エラー {rt.shaderErrors.length}
          </span>
        )}
      </div>
      <div className="rf-rows">
        {data.layer && (
          <div className="rf-row rf-mesh-row">
            {isSelectableLayer(data.layer) ? (
              <span className="rf-in" title={`このパスで描くメッシュ (描画レイヤー ${data.layer})。メッシュのノードの右からここへつなぐ`}>
                <Handle type="target" position={Position.Left} id={MESH_HANDLE} className="rf-handle mesh" />
                メッシュ
                <span className="rf-as">{rt.meshes ?? ''}</span>
              </span>
            ) : (
              <span className="rf-in" title={data.layer === 'Shadow' ? '影を落とす物体を描く (物体のインスペクターの「影を落とす」で決まる)' : 'エディターのグリッドを描く'}>
                {data.layer === 'Shadow' ? '影を落とすメッシュ' : 'グリッド'}
                {data.layer === 'Shadow' && <span className="rf-as">{rt.meshes ?? ''}</span>}
              </span>
            )}
          </div>
        )}
        {Array.from({ length: rows }, (_, i) => {
          const input = data.inputs[i];
          const output = data.outputs[i];
          return (
            <div key={i} className="rf-row">
              <span className="rf-in" title={input ? refTitle(input, false) : undefined}>
                {input && (
                  <>
                    <Handle type="target" position={Position.Left} id={`in:${i}`} className="rf-handle read" />
                    <span className={refClass(input)}>{input.name || input.res || `in${i}`}</span>
                    <TypeTag t={rt.types?.inputs[i]} />
                    <span className="rf-as">{refLabel(input)}</span>
                  </>
                )}
              </span>
              <span className="rf-out" title={output ? refTitle(output, true) : undefined}>
                {output && (
                  <>
                    <span className="rf-as">{refLabel(output)}</span>
                    <TypeTag t={rt.types?.outputs[i]} />
                    <span className={refClass(output)}>{output.name || output.res || `out${i}`}</span>
                    <Handle type="source" position={Position.Right} id={`out:${i}`} className="rf-handle write" />
                  </>
                )}
              </span>
            </div>
          );
        })}
        <div className="rf-row rf-new">
          <span className="rf-in" title="リソースの右 (読む) からここへつなぐと、入力を加える">
            <Handle type="target" position={Position.Left} id="in:new" className="rf-handle new" />+ 入力
          </span>
          <span className="rf-out" title="ここからリソースの左 (書く) へつなぐと、出力を加える。何もない所で離すと、そこに新しいテクスチャを作って出力にする">
            出力 +
            <Handle type="source" position={Position.Right} id="out:new" className="rf-handle new" />
          </span>
        </div>
      </div>
    </div>
  );
}

export function ResourceNode({ data, selected }: NodeProps & { data: ResourceFlowData }) {
  const rt = data.runtime;
  const cls = ['rf-node', 'rf-res', `kind-${data.resKind}`, selected ? 'selected' : '', rt.skipped ? 'skipped' : '', rt.errors.length ? 'has-error' : rt.warnings.length ? 'has-warning' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} title={diagTitle(rt) || undefined}>
      <Handle type="target" position={Position.Left} id="in" className="rf-handle write" />
      <div className="rf-head">
        <span className="rf-name">{data.name}</span>
      </div>
      <div className="rf-sub">
        {data.format} {data.size}
        {rt.skipped ? ` · ${rt.skipped}` : ''}
      </div>
      <Handle type="source" position={Position.Right} id="out" className="rf-handle read" />
    </div>
  );
}

// data は変わらなければ同じものを渡すので、GPU 時間の更新では描き直さない (メッシュは数が多い)
export const MeshNode = memo(function MeshNode({ data, selected }: NodeProps & { data: MeshNodeData }) {
  const cls = ['rf-node', 'rf-mesh', selected ? 'selected' : '', data.hidden ? 'skipped' : '', data.undrawn ? 'undrawn' : ''].filter(Boolean).join(' ');
  const title = [data.name, data.hidden ? '非表示' : '', data.undrawn ? 'どの有効なパスにも描かれないメッシュがあります (ビューポートではピンク)' : ''].filter(Boolean).join('\n');
  return (
    <div className={cls} title={title}>
      <div className="rf-head">
        <span className="rf-badge type-mesh">M</span>
        <span className="rf-name">{data.name}</span>
        {data.undrawn && <span className="rf-undrawn">⚠</span>}
        <Handle type="source" position={Position.Right} id="out" className="rf-handle mesh" />
      </div>
      {data.slots.map((s) => (
        <div key={s.name} className="rf-row rf-slot" title={s.override ? `${s.name}: 物体と別の指定` : `${s.name}: 物体と同じ (ここからつなぐと、このスロットだけの指定になる)`}>
          <span className={s.override ? 'rf-ref' : 'rf-ref unconnected'}>{s.name}</span>
          <Handle type="source" position={Position.Right} id={`slot:${s.name}`} className={`rf-handle ${s.override ? 'mesh' : 'new'}`} />
        </div>
      ))}
    </div>
  );
});

export const nodeTypes = { pass: PassNode, resource: ResourceNode, mesh: MeshNode };
