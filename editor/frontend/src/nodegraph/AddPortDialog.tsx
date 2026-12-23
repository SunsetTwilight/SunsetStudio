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

export interface AddPortRequest {
  pass: string;
  kind: PortKind;
  name: string;
  link?: string;
  graph?: JsonObject; // つなぐ相手のノードを足したグラフ
}
export const KIND_LABEL: Record<PortKind, string> = { input: '入力 (テクスチャ)', output: '出力', constant: '定数 (cbuffer)', sampler: 'サンプラー' };
const DEFAULT_NAME: Record<PortKind, string> = { input: 'gTexture', output: 'extra', constant: 'Params', sampler: 'gSampler' };

// 失敗したらエラーの文
export async function addPort(req: AddPortRequest, ports: PassPorts | undefined): Promise<string | null> {
  const open = [ports?.io, ports?.shader].filter((f): f is string => !!f && dirtyFiles.has(f));
  if (open.length > 0) return `${open.map(fileName).join('、')} に保存していない変更があります。先に保存してください`;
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
  const [kind, setKind] = useState<PortKind>(request.kind);
  const [name, setName] = useState(request.name ?? DEFAULT_NAME[request.kind]);
  const [node, setNode] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const canNode = !request.link && (kind === 'constant' || kind === 'sampler');
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim());

  const add = async () => {
    if (!valid) return setError('名前は英数字と _ (先頭は英字か _) にしてください');
    setBusy(true);
    const extra = canNode && node ? withNode(kind as 'constant' | 'sampler', name.trim()) : {};
    const err = await addPort({ ...request, kind, name: name.trim(), ...extra }, ports);
    setBusy(false);
    if (err) return setError(err);
    onDone(`${request.pass} に ${name.trim()} を足しました`);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal add-port" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{request.pass} に足す</div>
        <label className="modal-row">
          種類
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
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="modal-row">
          名前
          <input value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} />
        </label>
        {canNode && (
          <label className="modal-row">
            <span>{kind === 'constant' ? '値を入れるノードも作ってつなぐ' : '設定のノードも作ってつなぐ'}</span>
            <input type="checkbox" checked={node} onChange={(e) => setNode(e.target.checked)} />
          </label>
        )}
        <div className="muted modal-note">
          {ports?.io
            ? `${ports.io} に宣言を書き足します`
            : `${ports?.shader ? fileName(ports.shader) : 'シェーダー'} の入出力の宣言を、別のファイル (.io.hlsli) に分けてから書き足します。コンパイルできなければ元に戻します`}
        </div>
        {!!ports?.shared.length && <div className="inspector-status busy">同じシェーダーを使う {ports.shared.join('、')} にも〇が増えます</div>}
        {error && <div className="inspector-status error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onClose}>やめる</button>
          <button onClick={() => void add()} disabled={busy}>
            足す
          </button>
        </div>
      </div>
    </div>
  );
}
