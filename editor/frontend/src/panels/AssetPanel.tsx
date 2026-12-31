// ============================================================
//  ファイルを編集するタブ (M4): シェーダー (.hlsl) とパイプラインの JSON を Monaco で編集する
//
//    Ctrl+S / 「保存してコンパイル」  asset.write で保存する。描画スレッドのホットリロードが反映する
//                                      (コンパイルに失敗したら、前のシェーダーのまま描く)。
//                                      シェーダーは保存した内容を shader.compile で確かめ、エラーの行に印を付ける
//    「コンパイルだけ」                保存せずに、今の内容でコンパイルして確かめる
//    「VS Code で開く」「既定のアプリ」 外部のエディターで開く。外で保存した変更は、ここにも読み直す
//  タブの id は "asset:<アセットのパス>"。保存していない変更があると、タイトルに ● を付ける。
// ============================================================
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import { call, isConnected, on } from '../bridge/client';
import type { ShaderCompileResult, ShaderUsage } from '../bridge/protocol';
import { CodeEditor, type CodeEditorApi, type EditorMarker } from '../editor/CodeEditor';
import { parseShaderMessages, sameShaderFile, type ShaderDiagnostic } from '../editor/hlsl';
import { languageOf } from '../editor/monaco';
import { dirtyFiles, fileName, loadPipelineShaders, type Stage } from '../state/assets';
import { loadPortTypes, syncPorts } from '../state/portTypes';
import { IoPane } from './IoPane';
import { openPipelineTab } from '../state/dock';
import { errorText } from '../state/graph';
import { studioStore, useStudio } from '../state/store';
import { isGenerated } from '../shadergraph/generate';
import { openShaderNodes, switchToHandwritten } from '../shadergraph/files';
import { useTr } from '../i18n';

export interface AssetParams {
  path: string;
}

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

export function AssetPanel(props: IDockviewPanelProps<AssetParams>) {
  const tr = useTr();
  const { path } = props.params;
  const language = languageOf(path);
  const isShader = language === 'hlsl';
  const [initial, setInitial] = useState<string | null>(null);
  const [error, setError] = useState('');
  const saved = useRef('');
  const current = useRef('');
  const editor = useRef<CodeEditorApi | null>(null);
  const [dirty, setDirty] = useState(false);
  const [external, setExternal] = useState(false); // 保存していない変更があるのに、外で変更された
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const [result, setResult] = useState<ShaderCompileResult | null>(null);
  const [usages, setUsages] = useState<ShaderUsage[]>([]);
  const reloadError = useStudio((s) => s.shaderErrors[path]);
  const graph = useStudio((s) => s.graph);
  const portTypes = useStudio((s) => s.portTypes);
  const isHeader = path.endsWith('.hlsli'); // 単独ではコンパイルしない
  // このシェーダーの入出力の宣言ファイルと、それを使うパス
  const [ioPass, ioFile] = useMemo(() => {
    const e = Object.entries(portTypes?.passes ?? {}).find(([, p]) => p.shader === path);
    return e ? [e[0], e[1].io] : ['', ''];
  }, [portTypes, path]);
  const [stray, setStray] = useState(false); // 本体に書いたままの宣言がある
  const [fromNodes, setFromNodes] = useState(false); // ノードから作った HLSL

  // 読み込み
  useEffect(() => {
    if (!isConnected()) return;
    call('asset.read', { path })
      .then((r) => {
        saved.current = current.current = r.text;
        setFromNodes(isGenerated(r.text));
        setInitial(r.text);
      })
      .catch((e) => setError(errorText(e)));
  }, [path]);

  // 使っているパイプライン (ステージとエントリー)
  useEffect(() => {
    if (!isShader || !isConnected()) return;
    call('shader.usages', { path })
      .then((r) => setUsages(r.usages))
      .catch(() => setUsages([]));
  }, [path, isShader, graph?.revision]);

  // タイトル (保存していない変更は ●)
  useEffect(() => {
    props.api.setTitle(`${fileName(path)}${dirty ? ' ●' : ''}`);
    if (dirty) dirtyFiles.add(path);
    else dirtyFiles.delete(path);
    return () => void dirtyFiles.delete(path);
  }, [dirty, path, props.api]);

  // 外で保存された変更を読み直す (2 秒ごと。保存していない変更があれば知らせるだけ)
  useEffect(() => {
    if (initial === null || !isConnected()) return;
    const t = window.setInterval(() => {
      call('asset.read', { path })
        .then((r) => {
          if (r.text === saved.current) return;
          if (current.current === saved.current) {
            saved.current = current.current = r.text;
            setFromNodes(isGenerated(r.text));
            editor.current?.setValue(r.text);
            setDirty(false);
            setStatus({ kind: 'ok', text: tr('externalReloaded') });
          } else setExternal(true);
        })
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(t);
  }, [initial, path]);

  // 本体に残っている宣言 (register を書いたもの)
  useEffect(() => {
    setStray(initial !== null && !isHeader && /^\s*[^/\n]*:\s*register\s*\(/m.test(saved.current));
  }, [initial, dirty, status, isHeader]);

  const stage: Stage | undefined = usages[0]?.stage;
  const compile = useCallback(
    async (text: string, label: string, saved = false) => {
      if (!isShader) return;
      setStatus({ kind: 'busy', text: `${label}…` });
      try {
        const u = usages[0];
        const r = await call('shader.compile', { path, text, ...(u ? { stage: u.stage, entry: u.entry, profile: u.profile || undefined } : {}) });
        setResult(r);
        const diags = parseShaderMessages(r.messages);
        const errs = diags.filter((d) => d.severity === 'error').length;
        const warns = diags.filter((d) => d.severity === 'warning').length;
        setStatus(
          r.ok
            ? { kind: 'ok', text: tr('compiledOk', label, warns ? tr('warningCount', warns) : '') }
            : { kind: 'error', text: tr('compiledFailed', label, errs || 1, saved ? tr('keepsOldShaderSuffix') : '') },
        );
      } catch (e) {
        setStatus({ kind: 'error', text: errorText(e) });
      }
    },
    [isShader, path, usages, tr],
  );

  const save = useCallback(async () => {
    const text = current.current;
    if (language === 'json') {
      try {
        JSON.parse(text);
      } catch (e) {
        return setStatus({ kind: 'error', text: tr('jsonInvalid', String(e)) });
      }
    }
    try {
      setStatus({ kind: 'busy', text: tr('saving') });
      await call('asset.write', { path, text });
      saved.current = text;
      setDirty(current.current !== saved.current);
      setExternal(false);
      if (isShader && isHeader) setStatus({ kind: 'ok', text: tr('savedShaderNote') });
      else if (isShader) await compile(text, tr('saved'), true);
      else {
        setStatus({ kind: 'ok', text: tr('savedPipelineNote') });
        if (path.startsWith('pipelines/')) void loadPipelineShaders(studioStore.get().graph?.pipelines ?? []);
      }
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  }, [path, language, isShader, isHeader, compile, tr]);

  const reloadFromDisk = useCallback(async () => {
    const r = await call('asset.read', { path });
    saved.current = current.current = r.text;
    setFromNodes(isGenerated(r.text));
    editor.current?.setValue(r.text);
    setDirty(false);
    setExternal(false);
    setStatus({ kind: 'ok', text: tr('reloaded') });
  }, [path, tr]);

  const openExternal = useCallback(
    async (app: 'vscode' | 'default') => {
      try {
        await call('asset.openExternal', { path, app });
        setStatus({ kind: 'ok', text: app === 'vscode' ? tr('openedInVsCode') : tr('openedInDefaultApp') });
      } catch (e) {
        setStatus({ kind: 'error', text: errorText(e) });
      }
    },
    [path, tr],
  );

  // エラー / 警告: コンパイルの結果と、ホットリロードの失敗 (保存したファイル)
  const diagnostics: ShaderDiagnostic[] = useMemo(() => {
    if (result) return parseShaderMessages(result.messages);
    if (reloadError) return parseShaderMessages(reloadError);
    return [];
  }, [result, reloadError]);
  const markers: EditorMarker[] = useMemo(
    () => diagnostics.filter((d) => sameShaderFile(d.file, path)).map((d) => ({ line: d.line, column: d.column, severity: d.severity, message: d.message })),
    [diagnostics, path],
  );

  // ホットリロードの結果が届いたら、表示を合わせる
  useEffect(
    () =>
      on('shader.status', (e) => {
        if (e.path !== path) return;
        setStatus(e.ok ? { kind: 'ok', text: tr('appliedToDrawing') } : { kind: 'error', text: tr('compileFailedKeepsOld') });
        if (e.ok) setResult((r) => (r && !r.ok ? null : r));
      }),
    [path],
  );

  if (!isConnected()) return <div className="panel"><div className="placeholder">{tr('onlyInEditor')}</div></div>;
  if (error) return <div className="panel"><div className="inspector-status error">{error}</div></div>;
  if (initial === null) return <div className="panel"><div className="placeholder">{tr('loading')}</div></div>;

  return (
    <div className="panel asset-panel">
      <header className="panel-header">
        <span className="panel-title" title={path}>{path}</span>
        {isShader && <span className="muted">{stage ? `${stage}${usages[0]?.profile ? ` · ${usages[0].profile}` : ''} · ${usages[0]?.entry ?? 'main'}` : tr('noPipelineUses')}</span>}
        <span className="spacer" />
        <button onClick={() => void save()} title={tr('saveAndApplyTitle')}>
          {isShader ? tr('saveAndCompile') : tr('save')}
        </button>
        {isShader && !isHeader && (
          <button onClick={() => void compile(current.current, tr('compileOnly'))} title={tr('compileOnlyTitle')}>
            {tr('compileOnly')}
          </button>
        )}
        <button onClick={() => void openExternal('vscode')} title={tr('openVsCodeTitle')}>VS Code</button>
        <button onClick={() => void openExternal('default')} title={tr('openDefaultAppTitle')}>{tr('defaultApp')}</button>
      </header>
      {isShader && usages.length > 0 && (
        <div className="asset-usages">
          {tr('usedByPipelines')}
          {usages.map((u) => (
            <button key={u.pipeline + u.stage} className="link" onClick={() => openPipelineTab(u.pipeline)}>
              {fileName(u.pipeline)} ({u.stage})
            </button>
          ))}
        </div>
      )}
      {external && (
        <div className="inspector-status busy">
          {tr('externalChanged')}
          <button onClick={() => void reloadFromDisk()}>{tr('reloadExternal')}</button>
        </div>
      )}
      {status.text && <div className={`inspector-status ${status.kind}`}>{status.text}</div>}
      {fromNodes && (
        <div className="inspector-status busy">
          {tr('generatedHlslNote')}
          {ioPass && <button onClick={() => openShaderNodes(ioPass)}>{tr('openInNodes')}</button>}
          <button onClick={() => void switchToHandwritten(path).then(reloadFromDisk).catch((e) => setStatus({ kind: 'error', text: errorText(e) }))} title={tr('switchToHandTitle')}>
            {tr('switchToHand')}
          </button>
        </div>
      )}
      {ioPass && ioFile && stray && !dirty && (
        <div className="inspector-status busy">
          {tr('ioInBody')}
          <button
            onClick={() =>
              void call('pass.splitIo', { pass: ioPass })
                .then(() => reloadFromDisk())
                .then(() => syncPorts().then(loadPortTypes))
                .catch((e) => setStatus({ kind: 'error', text: errorText(e) }))
            }
          >
            {tr('moveToIoFile')}
          </button>
        </div>
      )}
      {ioFile && <IoPane key={ioFile} path={ioFile} />}
      <div className="asset-editor">
        <CodeEditor
          value={initial}
          language={language}
          markers={markers}
          readOnly={fromNodes}
          api={(a) => (editor.current = a)}
          onChange={(t) => {
            current.current = t;
            setDirty(t !== saved.current);
          }}
          onSave={() => void save()}
        />
      </div>
      {diagnostics.length > 0 && (
        <ul className="asset-diagnostics">
          {diagnostics.map((d, i) => {
            const here = sameShaderFile(d.file, path);
            return (
              <li key={i} className={d.severity}>
                <button className="link" disabled={!here} onClick={() => editor.current?.revealLine(d.line, d.column)} title={d.file}>
                  {here ? '' : `${fileName(d.file)} `}
                  {d.line}:{d.column}
                </button>
                <span className="sev">{d.severity === 'error' ? tr('error') : d.severity === 'warning' ? tr('warning') : tr('note')}</span>
                {d.message}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
