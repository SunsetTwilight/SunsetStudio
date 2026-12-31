// ============================================================
//  手書きのシェーダーのノードをダブルクリックしたとき: ノードで作るシェーダーを新しく作るか、HLSL を開くか
// ============================================================
import { useEffect, useState } from 'react';
import { fileName } from '../state/assets';
import { errorText } from '../state/graph';
import { freeShaderName } from './files';
import { useTr } from '../i18n';

interface Props {
  pass: string;
  shader: string;
  onCreate: (name: string) => Promise<void>;
  onOpenHlsl: () => void;
  onClose: () => void;
}

export function NodeShaderDialog({ pass, shader, onCreate, onOpenHlsl, onClose }: Props) {
  const tr = useTr();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const base = pass.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'shader';
    void freeShaderName(`${base}_nodes`).then((n) => setName((v) => v || n));
  }, [pass]);

  const create = async () => {
    if (!/^[A-Za-z0-9_-]+$/.test(name.trim())) return setError(tr('nameCharsRule'));
    setBusy(true);
    try {
      setError('');
      await onCreate(name.trim());
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal node-shader-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{pass}{tr('makeShaderWithNodes')}</div>
        <div className="muted modal-note">
          {tr('currentPre')}{fileName(shader)}{tr('handWrittenNote')}{fileName(shader)}{tr('staysAsIs')}
        </div>
        <label className="modal-row">
          {tr('name')}
          <input value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !busy && void create()} />
        </label>
        <div className="muted modal-note">
          {tr('fileToCreate')}{name}{tr('graphJsonPart')}{name}.ps.hlsl, {name}{tr('ioHlsliPart')}{name}.json
        </div>
        {error && <div className="inspector-status error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onOpenHlsl}>{tr('openHlsl')}</button>
          <button onClick={onClose}>{tr('dontDo')}</button>
          <button onClick={() => void create()} disabled={busy || !name.trim()}>
            {busy ? tr('creating') : tr('makeWithNodes')}
          </button>
        </div>
      </div>
    </div>
  );
}
