// ============================================================
//  シェーダーのタブの上に出す、入出力の宣言ファイル (.io.hlsli) の小さなエディター
//  Ctrl+S / 「保存」で書く (使っているシェーダーはホットリロードで反映し、〇も増える)。外の変更は読み直す。
// ============================================================
import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from '../bridge/client';
import { CodeEditor, type CodeEditorApi } from '../editor/CodeEditor';
import { dirtyFiles, fileName } from '../state/assets';
import { errorText } from '../state/graph';
import { useTr } from '../i18n';

const OPEN_KEY = 'studio.asset.ioPane';

export function IoPane({ path }: { path: string }) {
  const tr = useTr();
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) !== '0');
  const [initial, setInitial] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const saved = useRef('');
  const current = useRef('');
  const editor = useRef<CodeEditorApi | null>(null);

  useEffect(() => {
    const read = () =>
      call('asset.read', { path })
        .then((r) => {
          if (r.text === saved.current && initial !== null) return;
          if (current.current !== saved.current) return setError(tr('externalOverwriteNote'));
          saved.current = current.current = r.text;
          setInitial((v) => v ?? r.text);
          editor.current?.setValue(r.text);
          setDirty(false);
        })
        .catch((e) => setError(errorText(e)));
    if (initial === null) void read();
    const t = window.setInterval(() => void read(), 2000);
    return () => window.clearInterval(t);
  }, [path, initial]);

  useEffect(() => {
    if (dirty) dirtyFiles.add(path);
    else dirtyFiles.delete(path);
    return () => void dirtyFiles.delete(path);
  }, [dirty, path]);

  const save = useCallback(async () => {
    const text = current.current;
    try {
      await call('asset.write', { path, text });
      saved.current = text;
      setDirty(current.current !== text);
      setError('');
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);

  return (
    <div className="io-pane">
      <div className="io-pane-bar">
        <button
          className="link"
          aria-expanded={open}
          onClick={() => {
            localStorage.setItem(OPEN_KEY, open ? '0' : '1');
            setOpen(!open);
          }}
        >
          {open ? '▾' : '▸'}{tr('ioDeclarationsOpen')}{fileName(path)}){dirty ? ' ●' : ''}
        </button>
        <span className="spacer" />
        {error && <span className="io-pane-error">{error}</span>}
        {dirty && <button onClick={() => void save()}>{tr('save')}</button>}
      </div>
      {initial !== null && (
        <div className="io-pane-editor" style={open ? undefined : { display: 'none' }}>
          <CodeEditor
            value={initial}
            language="hlsl"
            markers={[]}
            api={(a) => (editor.current = a)}
            onChange={(t) => {
              current.current = t;
              setDirty(t !== saved.current);
            }}
            onSave={() => void save()}
          />
        </div>
      )}
    </div>
  );
}
