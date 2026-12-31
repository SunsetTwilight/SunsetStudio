// ============================================================
//  ノードの「＋」: 入力 / 出力 / 定数 / サンプラーを足す
//
//  入出力の宣言ファイル (.io.hlsli) に宣言を書き足し、〇を足す (pass.addPort)。まだ分けていないシェーダーは、
//  先に宣言を分ける (pass.splitIo)。同じシェーダーを使うほかのノードにも〇が増えるので、その名前を出す。
// ============================================================
import { useState } from 'react';
import { call } from '../bridge/client';
import type { JsonObject, PassPorts, PortKind } from '../bridge/protocol';
import { dirtyFiles, fileName } from '../state/assets';
import { errorText } from '../state/graph';
import { tr, type MsgId, useTr } from '../i18n';

export interface AddPortRequest {
  pass: string;
  kind: PortKind;
  name: string;
  link?: string;
  graph?: JsonObject; // つなぐ相手のノードを足したグラフ
}
export const KIND_LABEL: Record<PortKind, MsgId> = { input: 'portInput', output: 'output', constant: 'portConstant', sampler: 'portSampler' };
const DEFAULT_NAME: Record<PortKind, string> = { input: 'gTexture', output: 'extra', constant: 'Params', sampler: 'gSampler' };

// 失敗したらエラーの文
export async function addPort(req: AddPortRequest, ports: PassPorts | undefined): Promise<string | null> {
  const open = [ports?.io, ports?.shader].filter((f): f is string => !!f && dirtyFiles.has(f));
  if (open.length > 0) return tr('saveFirst', open.map(fileName).join(', '));
  try {
    if (!ports?.io) await call('pass.splitIo', { pass: req.pass });
    await call('pass.addPort', { ...req });
    return null;
  } catch (e) {
    return errorText(e);
  }
}

interface Props {
  request: Omit<AddPortRequest, 'name'> & { name?: string };
  ports: PassPorts | undefined;
  withNode: (kind: 'constant' | 'sampler', name: string) => { graph: JsonObject; link: string }; // つなぐノードも作る
  onDone: (text: string) => void;
  onClose: () => void;
}

export function AddPortDialog({ request, ports, withNode, onDone, onClose }: Props) {
  const tr = useTr();
  const [kind, setKind] = useState<PortKind>(request.kind);
  const [name, setName] = useState(request.name ?? DEFAULT_NAME[request.kind]);
  const [node, setNode] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const canNode = !request.link && (kind === 'constant' || kind === 'sampler');
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim());

  const add = async () => {
    if (!valid) return setError(tr('identRule'));
    setBusy(true);
    const extra = canNode && node ? withNode(kind as 'constant' | 'sampler', name.trim()) : {};
    const err = await addPort({ ...request, kind, name: name.trim(), ...extra }, ports);
    setBusy(false);
    if (err) return setError(err);
    onDone(tr('portAddedTo', request.pass, name.trim()));
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal add-port" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{request.pass}{tr('addToSuffix')}</div>
        <label className="modal-row">
          {tr('kind')}
          <select
            value={kind}
            disabled={!!request.link}
            onChange={(e) => {
              const k = e.target.value as PortKind;
              if (name === DEFAULT_NAME[kind]) setName(DEFAULT_NAME[k]);
              setKind(k);
            }}
          >
            {(Object.keys(KIND_LABEL) as PortKind[]).map((k) => (
              <option key={k} value={k}>
                {tr(KIND_LABEL[k])}
              </option>
            ))}
          </select>
        </label>
        <label className="modal-row">
          {tr('name')}
          <input value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} />
        </label>
        {canNode && (
          <label className="modal-row">
            <span>{kind === 'constant' ? tr('alsoMakeValueNode') : tr('alsoMakeStateNode')}</span>
            <input type="checkbox" checked={node} onChange={(e) => setNode(e.target.checked)} />
          </label>
        )}
        <div className="muted modal-note">
          {ports?.io
            ? tr('writesDeclaration', ports.io)
            : tr('splitsDeclaration', ports?.shader ? fileName(ports.shader) : tr('shader'))}
        </div>
        {!!ports?.shared.length && <div className="inspector-status busy">{tr('shaderSharedPre')}{ports.shared.join(', ')}{tr('shaderSharedPost')}</div>}
        {error && <div className="inspector-status error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onClose}>{tr('dontDo')}</button>
          <button onClick={() => void add()} disabled={busy}>
            {tr('addVerb')}
          </button>
        </div>
      </div>
    </div>
  );
}
