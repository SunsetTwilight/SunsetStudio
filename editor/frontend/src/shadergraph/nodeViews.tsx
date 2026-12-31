// ============================================================
//  シェーダーのノードの見た目
// ============================================================
import { createContext, useContext } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { NumberBox } from '../inspector/GraphEditors';
import { fromHex, toHex } from '../state/scene';
import type { ShaderNode } from './graph';
import { isLightNode, type Group, type InPin, type OutPin } from './nodes';
import { dimOf, VALUE_TYPES } from './types';
import { useTr } from '../i18n';

export interface ShaderNodeData extends Record<string, unknown> {
  node: ShaderNode;
  title: string;
  group: Group;
  ins: (InPin & { linked: boolean; type?: string; lost?: boolean })[];
  outs: OutPin[];
  linkedOuts: string[];
  samplers: string[];
  lights: string[]; // ライトの種類
  error?: string;
  used: boolean;
}
export interface ShaderActions {
  value: (id: string, pin: string, value: number[]) => void;
  patch: (id: string, patch: Partial<ShaderNode>) => void;
  addOutput: () => void;
}
export const ShaderActionsContext = createContext<ShaderActions>({ value: () => {}, patch: () => {}, addOutput: () => {} });

// 〇の色は、値の大きさで分ける
const pinClass = (type: string | undefined) => `rf-handle sg-pin sg-d${type ? dimOf(type) : 0}`;
const TYPES: Record<string, string[]> = { number: VALUE_TYPES.slice(0, 4), combine: ['float2', 'float3', 'float4'], convert: VALUE_TYPES };

export function ShaderNodeView({ id, data, selected }: NodeProps & { data: ShaderNodeData }) {
  const tr = useTr();
  const act = useContext(ShaderActionsContext);
  const { node, ins, outs } = data;
  const cls = ['rf-node', 'sg-node', `sg-${data.group}`, isLightNode(node) ? 'sg-light' : '', selected ? 'selected' : '', data.used ? '' : 'sg-unused', data.error ? 'has-warning' : ''].filter(Boolean).join(' ');
  const rows = Math.max(ins.length, outs.length);
  const values = node.values?.v ?? (node.kind === 'color' ? [1, 1, 1, 1] : [0]);
  const setAt = (i: number, v: number, n: number) => act.value(id, 'v', Array.from({ length: n }, (_, k) => (k === i ? v : (values[k] ?? 0))));
  return (
    <div className={cls} title={data.error ?? (data.used ? undefined : tr('notConnectedToOutput'))}>
      <div className="rf-head">
        <span className="rf-name">{data.title}</span>
        {data.error && <span className="rf-undrawn">⚠</span>}
      </div>
      {TYPES[node.kind] && (
        <div className="sg-setting nodrag">
          <select value={node.type} onChange={(e) => act.patch(id, { type: e.target.value })}>
            {TYPES[node.kind].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </div>
      )}
      {node.kind === 'number' && (
        <div className="sg-setting nodrag">
          {Array.from({ length: dimOf(node.type ?? 'float') }, (_, i) => (
            <NumberBox key={i} value={values[i] ?? 0} step={0.1} onCommit={(v) => setAt(i, v, dimOf(node.type ?? 'float'))} />
          ))}
        </div>
      )}
      {node.kind === 'color' && (
        <div className="sg-setting nodrag">
          <input type="color" value={toHex(values)} onChange={(e) => act.value(id, 'v', fromHex(e.target.value, values[3] ?? 1))} />
          <span className="muted">a</span>
          <NumberBox value={values[3] ?? 1} min={0} step={0.1} onCommit={(v) => setAt(3, v, 4)} />
        </div>
      )}
      {node.kind === 'light' && (
        <div className="sg-setting sg-light nodrag" title={tr('lightNodeTitle')}>
          <select value={node.name} onChange={(e) => act.patch(id, { name: e.target.value })}>
            {[...new Set([node.name ?? '', ...data.lights])].map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
          <NumberBox value={node.values?.index?.[0] ?? 1} min={1} step={1} onCommit={(v) => act.value(id, 'index', [Math.max(1, Math.round(v))])} />
        </div>
      )}
      {node.kind === 'lighting' && !ins.some((p) => p.id === 'roughness') && (
        <div className="sg-setting nodrag" title={tr('roughnessTitle')}>
          <span className="muted">Roughness</span>
          <NumberBox value={node.values?.roughness?.[0] ?? 0.5} min={0} step={0.1} onCommit={(v) => act.value(id, 'roughness', [v])} />
        </div>
      )}
      {node.kind === 'texture' && data.samplers.length > 1 && (
        <div className="sg-setting nodrag">
          <select title={tr('portSampler')} value={node.sampler ?? data.samplers[0]} onChange={(e) => act.patch(id, { sampler: e.target.value })}>
            {data.samplers.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </div>
      )}
      <div className="rf-rows">
        {Array.from({ length: rows }, (_, i) => {
          const a = ins[i];
          const b = outs[i];
          return (
            <div key={i} className="rf-row">
              <span className="rf-in">
                {a && (
                  <>
                    <Handle type="target" position={Position.Left} id={a.id} className={pinClass(a.type)} title={a.type} />
                    <span className={a.linked ? 'rf-ref' : 'rf-ref unconnected'}>{a.label}</span>
                    {a.lost && <span className="rf-undrawn" title={tr('notInDeclarations')}>⚠</span>}
                    {!a.linked && a.def !== undefined && (
                      <span className="sg-inline nodrag">
                        <NumberBox value={node.values?.[a.id]?.[0] ?? a.def} step={0.1} onCommit={(v) => act.value(id, a.id, [v])} />
                      </span>
                    )}
                    {data.group === 'out' && a.type && <span className="rf-type">{a.type}</span>}
                  </>
                )}
              </span>
              {b && (
                <span className="rf-out">
                  {i === 0 && <span className="rf-type">{b.type}</span>}
                  <span className={data.linkedOuts.includes(b.id) ? 'rf-ref' : 'rf-ref unconnected'}>{b.label}</span>
                  <Handle type="source" position={Position.Right} id={b.id} className={pinClass(b.type)} title={b.type} />
                </span>
              )}
            </div>
          );
        })}
        {data.group === 'out' && (
          <div className="rf-row rf-new">
            <span className="rf-in">
              <button className="rf-add nodrag" onClick={act.addOutput} title={tr('addOutputDeclTitle')}>{tr('addOutputPlus')}</button>
            </span>
          </div>
        )}
      </div>
      {data.error && <div className="sg-error">{data.error}</div>}
    </div>
  );
}
