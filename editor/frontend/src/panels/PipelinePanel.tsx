// ============================================================
//  パイプラインのタブ (M4): パイプラインのアセットと、シェーダーとのつながり
//
//    シェーダー     ステージ (VS / PS / CS) ごとのファイル。開く (シェーダーのタブ)、差し替える、新しく作って差し替える
//    リフレクション シェーダーが使うリソース (t0 gAlbedo …)、定数バッファ、入力 / 出力のセマンティクス
//    ステート       ブレンド / ラスタライザー / 深度などは、インスペクターのフォームで編集する (「ステートを編集」)
//  差し替えはパイプラインの JSON を書き換えて保存する。描画スレッドのホットリロードが反映する。
//  タブの id は "pipeline:<アセットのパス>"。
// ============================================================
import { useCallback, useEffect, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import { call, isConnected } from '../bridge/client';
import type { JsonObject, ShaderCompileResult } from '../bridge/protocol';
import { parseShaderMessages } from '../editor/hlsl';
import { fileName, loadPipelineShaders, pipelineShaderFiles, STAGES, withShaderFile, type Stage } from '../state/assets';
import { openAssetTab, showPanel } from '../state/dock';
import { errorText } from '../state/graph';
import { studioStore, useStudio, type PipelineShaders } from '../state/store';
import { NewShaderDialog } from './NewShaderDialog';
import { type MsgId, useTr } from '../i18n';

export interface PipelineParams {
  id: string;
}

const STAGE_LABEL: Record<Stage, MsgId> = { vs: 'stageVs', ps: 'stagePs', cs: 'stageCs' };
const REGISTER: Record<string, string> = {
  CBuffer: 'b', TBuffer: 't', Texture: 't', Sampler: 's', Structured: 't', ByteAddress: 't', RTAccelerationStructure: 't',
};
function registerOf(b: JsonObject): string {
  const type = String(b.type ?? '');
  const letter = REGISTER[type] ?? (type.startsWith('UAV') ? 'u' : '?');
  const space = Number(b.space ?? 0);
  return `${letter}${String(b.bindPoint ?? 0)}${space ? `, space${space}` : ''}`;
}

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

export function PipelinePanel(props: IDockviewPanelProps<PipelineParams>) {
  const tr = useTr();
  const { id } = props.params;
  const graph = useStudio((s) => s.graph);
  const errors = useStudio((s) => s.shaderErrors);
  const [text, setText] = useState<string | null>(null);
  const [shaders, setShaders] = useState<PipelineShaders>({});
  const [files, setFiles] = useState<string[]>([]);
  const [compiled, setCompiled] = useState<Partial<Record<Stage, ShaderCompileResult>>>({});
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const [creating, setCreating] = useState<Stage | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await call('asset.read', { path: id });
      setText(r.text);
      const s = pipelineShaderFiles(r.text);
      setShaders(s);
      setFiles((await call('asset.list', { dir: 'shaders', extensions: ['.hlsl'] })).files);
      // 各ステージをコンパイルだけして、リフレクションとエラーを出す
      const out: Partial<Record<Stage, ShaderCompileResult>> = {};
      for (const st of STAGES) {
        const f = s[st];
        if (!f) continue;
        try {
          out[st] = await call('shader.compile', { path: f, stage: st });
        } catch (e) {
          out[st] = { path: f, stage: st, ok: false, messages: errorText(e) };
        }
      }
      setCompiled(out);
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  }, [id]);

  useEffect(() => {
    if (isConnected()) void load();
  }, [load]);

  // ファイルを保存したあと (シェーダーのエラーの状態が変わった) に読み直す
  useEffect(() => {
    if (text !== null) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [errors]);

  const replace = useCallback(
    async (stage: Stage, file: string) => {
      if (!text || !file) return;
      try {
        setStatus({ kind: 'busy', text: tr('replacing') });
        await call('asset.write', { path: id, text: withShaderFile(text, stage, file) });
        setStatus({ kind: 'ok', text: tr('stageReplaced', tr(STAGE_LABEL[stage]), fileName(file)) });
        await load();
        void loadPipelineShaders(studioStore.get().graph?.pipelines ?? []);
      } catch (e) {
        setStatus({ kind: 'error', text: errorText(e) });
      }
    },
    [id, text, load, tr],
  );

  if (!isConnected()) return <div className="panel"><div className="placeholder">{tr('onlyInEditor')}</div></div>;
  if (text === null) return <div className="panel">{status.text ? <div className="inspector-status error">{status.text}</div> : <div className="placeholder">{tr('loading')}</div>}</div>;

  const passes = (graph?.graph.passes as JsonObject[] | undefined)?.filter((p) => p.pipeline === id).map((p) => String(p.name)) ?? [];
  const used = STAGES.filter((st) => shaders[st]);

  return (
    <div className="panel pipeline-panel">
      <header className="panel-header">
        <span className="panel-title" title={id}>{fileName(id)}</span>
        <span className="muted">{passes.length ? tr('passesColon', passes.join(', ')) : tr('noPassUses')}</span>
        <span className="spacer" />
        <button
          onClick={() => {
            studioStore.select({ kind: 'pipeline', id });
            showPanel('inspector');
          }}
          title={tr('editStateTitle')}
        >
          {tr('editState')}
        </button>
        <button onClick={() => openAssetTab(id)} title={tr('openJsonTitle')}>{tr('openJson')}</button>
        <button onClick={() => void load()}>{tr('reload')}</button>
      </header>
      {status.text && <div className={`inspector-status ${status.kind}`}>{status.text}</div>}
      <div className="pipeline-body">
        {used.map((st) => {
          const f = shaders[st]!;
          const c = compiled[st];
          const diags = c ? parseShaderMessages(c.messages) : [];
          const refl = c?.reflection;
          return (
            <section key={st} className="pipeline-stage">
              <div className="pipeline-stage-head">
                <span className="stage-label">{tr(STAGE_LABEL[st])}</span>
                <button className="link" onClick={() => openAssetTab(f)} title={tr('openShaderTabTitle')}>{f}</button>
                {(errors[f] || (c && !c.ok)) && <span className="badge error">{tr('errorsSpace')}{Math.max(1, diags.filter((d) => d.severity === 'error').length)}</span>}
                <span className="spacer" />
                <select
                  value=""
                  title={tr('replaceShaderTitle')}
                  onChange={(e) => e.target.value && void replace(st, e.target.value)}
                >
                  <option value="">{tr('replaceEllipsis')}</option>
                  {files
                    .filter((x) => x !== f && (!/\.(vs|ps|cs)\./i.test(x) || new RegExp(`\\.${st}\\.`, 'i').test(x)))
                    .map((x) => (
                      <option key={x} value={x}>{x}</option>
                    ))}
                </select>
                <button onClick={() => setCreating(st)} title={tr('createForStageTitle')}>{tr('createNewShader')}</button>
              </div>
              {refl && (
                <div className="pipeline-reflection">
                  <div>
                    <span className="muted">{tr('resource')}</span>
                    {refl.bindings.length === 0 ? tr('noneSpace') : refl.bindings.map((b) => (
                      <span key={`${String(b.name)}${registerOf(b)}`} className="refl-item" title={`${String(b.type)} ${String(b.dimension)}`}>
                        {registerOf(b)} <b>{String(b.name)}</b>
                      </span>
                    ))}
                  </div>
                  {refl.cbuffers.length > 0 && (
                    <div>
                      <span className="muted">{tr('constantBuffers')}</span>
                      {refl.cbuffers.map((cb) => (
                        <span key={String(cb.name)} className="refl-item">
                          <b>{String(cb.name)}</b> {String(cb.size)} B
                        </span>
                      ))}
                    </div>
                  )}
                  {st !== 'cs' && (
                    <div>
                      <span className="muted">{st === 'ps' ? tr('output') : tr('input')}</span>
                      {(st === 'ps' ? refl.outputs : refl.inputs).map((s, i) => (
                        <span key={i} className="refl-item">
                          {String(s.semanticName)}{Number(s.semanticIndex) || ''}
                        </span>
                      ))}
                    </div>
                  )}
                  {st === 'cs' && <div><span className="muted">numthreads</span> <span className="refl-item">{refl.threadGroupSize.join(', ')}</span></div>}
                </div>
              )}
              {c && !c.ok && <pre className="pipeline-errors">{c.messages || tr('cannotCompile')}</pre>}
            </section>
          );
        })}
        {used.length === 0 && <div className="placeholder">{tr('noShader')}</div>}
      </div>
      {creating && (
        <NewShaderDialog
          stage={creating}
          defaultName={`${fileName(id).replace(/\.json$/, '')}_custom`}
          title={tr('createStageShader', tr(STAGE_LABEL[creating]))}
          note={tr('createStageShaderNote', fileName(id), tr(STAGE_LABEL[creating]))}
          onCreated={async (path) => {
            await replace(creating, path);
            openAssetTab(path);
          }}
          onClose={() => setCreating(null)}
        />
      )}
    </div>
  );
}
