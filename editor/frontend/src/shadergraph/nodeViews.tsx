// ============================================================
//  シェーダーのノードの見た目
// ============================================================
import { createContext, useContext, useEffect, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { NumberBox } from '../inspector/GraphEditors';
import { fromHex, toHex } from '../state/scene';
import type { FuncInput, FuncOutput } from './functions';
import { IN, type ShaderNode } from './graph';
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
  pins?: (FuncInput | FuncOutput)[]; // 関数の入口 / 出口の〇 (名前や型を変えられる)
  local?: boolean; // シェーダーの中だけの関数
  error?: string;
  used: boolean;
}
export interface ShaderActions {
  value: (id: string, pin: string, value: number[]) => void;
  patch: (id: string, patch: Partial<ShaderNode>) => void;
  addOutput: () => void;
  pin: (side: 'in' | 'out', id: string, patch: Partial<FuncInput> | null) => void; // 関数の〇を変える (null = 消す)
  addPin: (side: 'in' | 'out') => void;
  enter: (name: string) => void;
}
export const NEW_PIN = '+'; // ここにつなぐと、関数の〇が増える
export const ShaderActionsContext = createContext<ShaderActions>({ value: () => {}, patch: () => {}, addOutput: () => {}, pin: () => {}, addPin: () => {}, enter: () => {} });

function NameBox({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => (text.trim() && text !== value ? onCommit(text.trim()) : setText(value));
  return <input className="sg-name" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && commit()} />;
}

// 関数の入口と出口: 〇の名前、型、つながないときの値を変え、足し、消す
function FuncPins({ side, data }: { side: 'in' | 'out'; data: ShaderNodeData }) {
  const tr = useTr();
  const act = useContext(ShaderActionsContext);
  const handle = (id: string, type: string | undefined) => <Handle type={side === 'in' ? 'source' : 'target'} position={side === 'in' ? Position.Right : Position.Left} id={id} className={pinClass(type)} title={type} />;
  return (
    <div className="rf-rows">
      {data.pins!.map((p) => (
        <div key={p.id} className="rf-row sg-func-pin">
          {side === 'out' && handle(p.id, data.ins.find((i) => i.id === p.id)?.type)}
          <span className="nodrag">
            <button className="rf-add" onClick={() => act.pin(side, p.id, null)} title={tr('removePinTitle')}>×</button>
            <NameBox value={p.label} onCommit={(label) => act.pin(side, p.id, { label })} />
            {side === 'in' && (
              <>
                <select value={(p as FuncInput).type} onChange={(e) => act.pin(side, p.id, { type: e.target.value })}>
                  {VALUE_TYPES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
                <span className="sg-inline" title={tr('pinDefaultTitle')}>
                  <NumberBox value={(p as FuncInput).def?.[0] ?? 0} step={0.1} onCommit={(v) => act.pin(side, p.id, { def: [v] })} />
                </span>
              </>
            )}
          </span>
          {side === 'in' && handle(p.id, (p as FuncInput).type)}
        </div>
      ))}
      <div className="rf-row rf-new sg-func-pin">
        {side === 'out' && handle(NEW_PIN, undefined)}
        <span>
          <button className="rf-add nodrag" onClick={() => act.addPin(side)} title={tr('addPinTitle')}>{tr(side === 'in' ? 'addFuncInput' : 'addFuncOutput')}</button>
        </span>
        {side === 'in' && handle(NEW_PIN, undefined)}
      </div>
    </div>
  );
}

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
        {node.kind === 'func' && <button className="rf-add nodrag sg-open" onClick={() => act.enter(node.name ?? '')} title={tr(data.local ? 'openLocalFuncTitle' : 'openFuncTitle')}>{data.local ? 'ƒ' : 'ƒ★'}</button>}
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
      {data.pins && <FuncPins side={id === IN ? 'in' : 'out'} data={data} />}
      {!data.pins && <div className="rf-rows">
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
      </div>}
      {data.error && <div className="sg-error">{data.error}</div>}
    </div>
  );
}
