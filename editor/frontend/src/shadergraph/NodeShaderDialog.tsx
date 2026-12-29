// ============================================================
//  手書きのシェーダーのノードをダブルクリックしたとき: ノードで作るシェーダーを新しく作るか、HLSL を開くか
// ============================================================
import { useEffect, useState } from 'react';
import { fileName } from '../state/assets';
import { errorText } from '../state/graph';
import { freeShaderName } from './files';

interface Props {
  pass: string;
  shader: string;
  onCreate: (name: string) => Promise<void>;
  onOpenHlsl: () => void;
  onClose: () => void;
}

export function NodeShaderDialog({ pass, shader, onCreate, onOpenHlsl, onClose }: Props) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const base = pass.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'shader';
    void freeShaderName(`${base}_nodes`).then((n) => setName((v) => v || n));
  }, [pass]);

  const create = async () => {
    if (!/^[A-Za-z0-9_-]+$/.test(name.trim())) return setError('名前は英数字、_、- で入力してください');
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
        <div className="modal-title">{pass} のシェーダーをノードで作る</div>
        <div className="muted modal-note">
          今の {fileName(shader)} は手書きの HLSL です。ノードには変えられないので、入出力の宣言だけを引き継いだ新しいシェーダーを、簡単な形から始めます。{fileName(shader)} は変わらず残ります
        </div>
        <label className="modal-row">
          名前
          <input value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !busy && void create()} />
        </label>
        <div className="muted modal-note">
          作るファイル: {name}.graph.json (ノード)、{name}.ps.hlsl、{name}.io.hlsli、パイプライン {name}.json
        </div>
        {error && <div className="inspector-status error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onOpenHlsl}>HLSL を開く</button>
          <button onClick={onClose}>やめる</button>
          <button onClick={() => void create()} disabled={busy || !name.trim()}>
            {busy ? '作っています…' : 'ノードで作る'}
          </button>
        </div>
      </div>
    </div>
  );
}
