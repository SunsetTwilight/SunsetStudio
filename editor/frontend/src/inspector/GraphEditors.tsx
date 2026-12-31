// ============================================================
//  インスペクター: レンダーグラフのパスとリソースの編集
//
//    PassEditor     有効 / 無効、パイプライン、順序、入力と出力 (定義名、使い方、load、bind)。
//                   どのリソースとつなぐかはノードエディターで決める (ここは表示だけ。未接続も可)
//                   入力 / 出力ごとに、届く先のシェーダーの変数 (→ t0 gAlbedo / → SV_Target1) とずれの警告 (pass.linkage)。
//                   宣言がなければ「宣言を作る」(pass.declare)、どの入力もつないでいない変数は「入力を作る」で未接続の入力を足す
//    ResourceEditor フォーマット、大きさ、mip、サンプル数
//  変えるたびにグラフ全体を graph.set で送り、エディターがコンパイルし直す (ビューポートにすぐ反映される)。
//  コンパイルできない変更はエラー (理由とパス付き) になり、ビューポートは前のグラフのまま。
// ============================================================
import { useEffect, useState } from 'react';
import { call, on } from '../bridge/client';
import type { GraphInfo, JsonObject, JsonValue, PassLinkage, PassLinkRef } from '../bridge/protocol';
import {
  applyGraph,
  asArray,
  asObject,
  findPass,
  withPass,
  withResource,
  applyInputGraph,
  connectShaderVar,
  errorText,
} from '../state/graph';
import { BLEND_LABEL, blendModeOf, withBlendMode, type BlendMode } from '../state/blend';
import { studioStore } from '../state/store';
import { ImageSelect, Thumbnail } from '../nodegraph/ImageField';
import { imageOf, isWritten, setResourceImage } from '../nodegraph/images';
import { showInViewer } from '../panels/ViewerPanel';
import { renameLightPass } from '../nodegraph/lights';
import { applyScene } from '../state/scene';
import { renamePass, renameResource, addInputPort, addOutputPort, renamePort, generatedTexture } from '../nodegraph/model';
import { linkedState } from '../nodegraph/states';
import { openPreviewTab } from '../state/dock';
import { msg, plain, tr, useTr } from '../i18n';

// 名前の欄 (Enter かフォーカスを外したときに確定する)
export function NameBox({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    const v = text.trim();
    if (v && v !== value) onCommit(v);
    else setText(value);
  };
  return <input value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />;
}

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

const INPUT_AS = ['SRV', 'UAV', 'DSVRead', 'CopySrc', 'IndirectArgs', 'ResolveSrc'];
const OUTPUT_AS = ['RTV0', 'RTV1', 'RTV2', 'RTV3', 'RTV4', 'RTV5', 'RTV6', 'RTV7', 'DSV', 'UAV', 'CopyDst', 'ResolveDst'];
const LOADS = ['auto', 'load', 'clear', 'dontCare']; // auto: 最初に書くパスなら消し、あとのパスなら重ねる
const NEEDS_BIND = new Set(['SRV', 'UAV']);

// GfxFormat の名前 (スキーマから 1 回だけ取る)
let formatNames: string[] | null = null;
async function loadFormats(): Promise<string[]> {
  if (formatNames) return formatNames;
  const d = await call('schema.describe', { type: 'GfxGraphicsPipelineDesc' });
  formatNames = (d.enums.GfxFormat?.values ?? []).map((v) => v.name);
  return formatNames;
}

function useApply(subject: string) {
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const apply = async (next: JsonObject, what: string) => {
    setStatus({ kind: 'busy', text: `${what}…` });
    const err = await applyGraph(next, `${subject}: ${what}`);
    setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: tr('whatApplied', what) });
  };
  return { status, apply };
}

function StatusLine({ status }: { status: Status }) {
  return status.text ? <div className={`inspector-status ${status.kind}`}>{plain(status.text)}</div> : null;
}

function Select({ value, options, onChange }: { value: string; options: string[]; onChange: (v: string) => void }) {
  const all = options.includes(value) || value === '' ? options : [value, ...options];
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {all.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
}

export function NumberBox({ value, min, step, onCommit }: { value: number; min?: number; step?: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const v = Number(text);
    if (Number.isFinite(v) && v !== value) onCommit(v);
    else setText(String(value));
  };
  return (
    <input
      className="number"
      type="number"
      value={text}
      min={min}
      step={step ?? 1}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  );
}

// パスの入力 / 出力とシェーダーの宣言のつながり。グラフが変わったとき、シェーダーをコンパイルし直したとき、
// パイプラインが変わったときに読み直す
function usePassLinkage(pass: string, revision: number) {
  const [link, setLink] = useState<PassLinkage | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    const offs = [on('shader.status', bump), on('shader.reloaded', bump), on('pipeline.changed', bump)];
    return () => offs.forEach((off) => off());
  }, []);
  useEffect(() => {
    let alive = true;
    call('pass.linkage', { pass })
      .then((l) => alive && setLink(l))
      .catch(() => alive && setLink(null));
    return () => {
      alive = false;
    };
  }, [pass, revision, tick]);
  return { link, refresh: () => setTick((t) => t + 1) };
}

// 入力 / 出力の行の下の 1 行: 届く先の変数か、ずれの警告
function LinkLine({ link, output, onDeclare }: { link?: PassLinkRef; output: boolean; onDeclare: () => void }) {
  const tr = useTr();
  if (!link || link.status === 'none') return null;
  const where = link.target !== undefined ? `SV_Target${link.target}` : (link.register ?? '');
  const file = link.var?.file ? `${link.var.file}:${link.var.line}` : '';
  if (link.status === 'ok')
    return (
      <div className="link-line ok" title={file}>
        → {where} {link.var?.name !== where ? link.var?.name : ''}
      </div>
    );
  if (link.status === 'unused')
    return (
      <div className="link-line warn" title={file}>
        ⚠ {where} {link.var?.name}{tr('declaredUnused')}
      </div>
    );
  if (link.status === 'noSlot')
    return <div className="link-line warn">{tr('bindOutside')}</div>;
  return (
    <div className="link-line warn">
      ⚠ {where}{tr('notDeclaredInShader')}
      <button onClick={onDeclare} title={output && link.target !== undefined ? tr('declareOutputTitle') : tr('declareVarTitle')}>
        {tr('makeDeclaration')}
      </button>
    </div>
  );
}

// 重ね方: 同じ相手に書く前のパスの結果に、このパスの結果をどう重ねるか (パイプラインのブレンド)
function BlendRow({ pipeline, drawsMeshes, shared, nodes }: { pipeline: string; drawsMeshes: boolean; shared: string[]; nodes: string[] }) {
  const tr = useTr();
  const [desc, setDesc] = useState<JsonObject | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => on('pipeline.changed', (e) => e.id === pipeline && setTick((t) => t + 1)), [pipeline]);
  useEffect(() => {
    let alive = true;
    call('pipeline.get', { id: pipeline })
      .then((r) => alive && setDesc(r.desc))
      .catch(() => alive && setDesc(null));
    return () => {
      alive = false;
    };
  }, [pipeline, tick]);
  if (nodes.length > 0)
    return (
      <div className="form-row" title={tr('blendNodeTitle')}>
        <span className="form-label">{tr('blendMode')}</span>
        <span className="form-control muted">{tr('nodesSpace')}{nodes.join(', ')}{tr('decidedByNodes')}</span>
      </div>
    );
  if (!desc) return null;
  const mode = blendModeOf(desc);
  const set = (m: BlendMode) => {
    setError('');
    call('pipeline.update', { id: pipeline, desc: withBlendMode(desc, m, drawsMeshes), label: msg('pipelineBlendLabel', pipeline, msg(BLEND_LABEL[m])) })
      .then(() => setTick((t) => t + 1))
      .catch((e) => setError(errorText(e)));
  };
  return (
    <>
      <div className="form-row" title={tr('blendModeTitle')}>
        <span className="form-label">{tr('blendMode')}</span>
        <span className="form-control">
          <select value={mode} onChange={(e) => set(e.target.value as BlendMode)}>
            {mode === 'custom' && <option value="custom">{tr('custom')}</option>}
            {(Object.keys(BLEND_LABEL) as BlendMode[]).map((m) => (
              <option key={m} value={m}>
                {tr(BLEND_LABEL[m])}
              </option>
            ))}
          </select>
        </span>
      </div>
      {shared.length > 0 && <div className="muted form-empty">{tr('blendSharedPre')}{shared.join(', ')}{tr('blendSharedPost')}</div>}
      {error && <div className="inspector-status error">{error}</div>}
    </>
  );
}

// ============================================================
//  パス
// ============================================================
export function PassEditor({ graph, name }: { graph: GraphInfo; name: string }) {
  const tr = useTr();
  const { status, apply } = useApply(msg('passName', name));
  const [renameError, setRenameError] = useState('');
  const { link, refresh } = usePassLinkage(name, graph.revision);
  const [linkStatus, setLinkStatus] = useState<Status>({ kind: 'idle', text: '' });
  const g = graph.graph;
  const pass = findPass(g, name);
  if (!pass) return <div className="placeholder">{tr('passQuote')}{name}{tr('quoteMissing')}</div>;

  const executed = graph.order.indexOf(name);
  const skipped = graph.skipped.find((s) => s.name === name);
  const diags = graph.diagnostics.filter((d) => d.path.startsWith(`passes[${name}]`));
  const update = (patch: (p: JsonObject) => JsonObject, what: string) => void apply(withPass(g, name, patch), what);

  const declare = (kind: 'input' | 'output', index: number) => {
    setLinkStatus({ kind: 'idle', text: '' });
    call('pass.declare', { pass: name, kind, index })
      .then((d) => {
        setLinkStatus({ kind: 'ok', text: tr('declarationAdded', d.file, d.line, d.name) });
        refresh();
      })
      .catch((e) => setLinkStatus({ kind: 'error', text: tr('errorColon', errorText(e)) }));
  };

  const refRows = (key: 'inputs' | 'outputs') => {
    const refs = asArray(pass[key]).map(asObject);
    const links = key === 'inputs' ? link?.inputs : link?.outputs;
    const setRef = (i: number, ref: JsonObject, what: string) =>
      update((p) => ({ ...p, [key]: refs.map((r, k) => (k === i ? ref : r)) }), what);
    const removeRef = (i: number) => update((p) => ({ ...p, [key]: refs.filter((_, k) => k !== i) }), msg('removeRef', key, i));
    // 未接続の入力 / 出力を加える (定義名はエディターがシェーダーの変数名から入れる。つなぐのはノードエディター)
    const addRef = () => {
      const r = key === 'inputs' ? addInputPort(g, name) : addOutputPort(g, name);
      if ('error' in r) return void setRenameError(r.error);
      setRenameError('');
      if (key === 'outputs') return void apply(r.graph, r.label);
      // 入力: パイプラインのテーブルが足りなければ広げてから送る (シェーダーで使うには Texture2D の宣言が要る)
      void applyInputGraph(r.graph, name, r.label).then((err) =>
        setRenameError(err ?? ''),
      );
    };
    return (
      <div className="ref-table">
        <div className="ref-head">
          <span>{key === 'inputs' ? tr('input') : tr('output')}</span>
          <span className="spacer" />
          <button onClick={addRef}>{tr('add')}</button>
        </div>
        {refs.length === 0 && <div className="muted form-empty">{tr('none')}</div>}
        {refs.map((r, i) => {
          const as = String(r.as ?? '');
          const bind = asObject(r.bind);
          const path = `${key}[${i}]`;
          const res = typeof r.res === 'string' ? r.res : '';
          const portLink = links?.find((l) => l.index === i);
          const gen = key === 'outputs' ? generatedTexture(name, r, i) : null;
          const resFormat = res ? String(asObject(asObject(g.resources)[res]).format ?? '') : '';
          return (
            <div key={i} className="ref-row linked">
              <div className="ref-fields">
                <span className="ref-name" title={tr('portNameTitle')}>
                  <NameBox
                    value={String(r.name ?? '')}
                    onCommit={(to) => {
                      const next = renamePort(g, name, key, i, to);
                      if (typeof next === 'string') return setRenameError(next);
                      setRenameError('');
                      void apply(next, `${path}.name = ${to}`);
                    }}
                  />
                </span>
                <Select
                  value={as}
                  options={key === 'inputs' ? INPUT_AS : OUTPUT_AS}
                  onChange={(v) => {
                    const next: JsonObject = { ...r, as: v };
                    if (NEEDS_BIND.has(v) && !r.bind) next.bind = { param: 0, offset: 0 };
                    if (!NEEDS_BIND.has(v)) delete next.bind;
                    setRef(i, next, `${path}.as = ${v}`);
                  }}
                />
                {key === 'outputs' && (
                  <Select value={String(r.load ?? 'load')} options={LOADS} onChange={(v) => setRef(i, { ...r, load: v }, `${path}.load = ${v}`)} />
                )}
                {NEEDS_BIND.has(as) && (
                  <span className="ref-bind" title={tr('bindTitle')}>
                    param
                    <NumberBox value={Number(bind.param ?? 0)} min={0} onCommit={(v) => setRef(i, { ...r, bind: { ...bind, param: v } }, `${path}.bind.param = ${v}`)} />
                    offset
                    <NumberBox value={Number(bind.offset ?? 0)} min={0} onCommit={(v) => setRef(i, { ...r, bind: { ...bind, offset: v } }, `${path}.bind.offset = ${v}`)} />
                  </span>
                )}
                <button
                  className="ref-remove"
                  disabled={portLink?.status === 'ok' || portLink?.status === 'unused'}
                  title={
                    portLink?.status === 'ok' || portLink?.status === 'unused'
                      ? tr('cannotRemovePort')
                      : tr('delete')
                  }
                  onClick={() => removeRef(i)}
                >
                  ×
                </button>
              </div>
              <div className={`ref-link ${res ? '' : 'unconnected'}`} title={tr('connectInNodeEditor')}>
                {res
                  ? key === 'inputs'
                    ? `← ${res}`
                    : `→ ${res}`
                  : key === 'inputs'
                    ? tr('unconnectedZero')
                    : gen
                      ? tr('unconnectedOwn', gen.resource)
                      : tr('unconnected')}
                {key === 'outputs' && (gen || (res && !res.startsWith('$') && resFormat)) && (
                  <button
                    title={tr('showOutputTab')}
                    onClick={() => (gen ? openPreviewTab(gen.resource, gen.format) : openPreviewTab(res, resFormat))}
                  >
                    {tr('show')}
                  </button>
                )}
              </div>
              {portLink && (portLink.type || portLink.format) && (
                <div className="ref-type" title={tr('portTypeTitle')}>
                  {tr('noTypeDescription')}<code>{portLink.type ?? '?'}</code>{tr('formatPart')}<code>{portLink.format ?? '?'}</code>
                </div>
              )}
              {portLink?.mismatch && <div className="ref-type mismatch">⚠ {portLink.mismatch}</div>}
              <LinkLine link={portLink} output={key === 'outputs'} onDeclare={() => declare(key === 'inputs' ? 'input' : 'output', i)} />
            </div>
          );
        })}
      </div>
    );
  };

  const pipeline = String(pass.pipeline ?? '');
  const constants = asArray(pass.constants).map(asObject);
  const content = asObject(pass.content);

  return (
    <div className="graph-editor">
      <StatusLine status={status} />
      <div className="form-row">
        <span className="form-label">{tr('name')}</span>
        <span className="form-control">
          <NameBox
            value={name}
            onCommit={(to) => {
              const next = renamePass(g, name, to);
              if (typeof next === 'string') return setRenameError(next);
              setRenameError('');
              void apply(next, msg('renameTo', to)).then(() => {
                studioStore.select({ kind: 'pass', name: to });
                // 照らさないパスの指定 (シーンのライト) も、新しい名前にする
                const cur = studioStore.get().scene?.scene;
                const lit = cur && renameLightPass(cur, name, to);
                if (lit && lit !== cur) void applyScene(lit, msg('lightPortRenameTo', to));
              });
            }}
          />
        </span>
      </div>
      {renameError && <div className="inspector-status error">{renameError}</div>}
      <div className="form-row">
        <span className="form-label">{tr('state')}</span>
        <span className="form-control">
          {skipped ? tr('notExecuted', skipped.reason) : executed >= 0 ? tr('executedAt', executed + 1) : '-'}
        </span>
      </div>
      <div className="form-row">
        <span className="form-label">{tr('enabled')}</span>
        <span className="form-control">
          <input type="checkbox" checked={pass.enabled !== false} onChange={(e) => update((p) => ({ ...p, enabled: e.target.checked }), `enabled = ${e.target.checked}`)} />
        </span>
      </div>
      <div className="form-row">
        <span className="form-label">{tr('kind')}</span>
        <span className="form-control">{String(pass.type ?? 'Raster')}</span>
      </div>
      {pass.type !== 'Copy' && (
        <div className="form-row">
          <span className="form-label">{tr('pipeline')}</span>
          <span className="form-control">
            <Select value={pipeline} options={graph.pipelines} onChange={(v) => update((p) => ({ ...p, pipeline: v }), `pipeline = ${v}`)} />
            <button onClick={() => studioStore.select({ kind: 'pipeline', id: pipeline })} disabled={!pipeline}>
              {tr('menuEdit')}
            </button>
          </span>
        </div>
      )}
      {(pass.type ?? 'Raster') === 'Raster' && pipeline && asArray(pass.outputs).some((r) => String(asObject(r).as ?? '').startsWith('RTV')) && (
        <BlendRow
          pipeline={pipeline}
          drawsMeshes={!!content.drawList}
          nodes={[...new Set(Object.keys(asObject(asObject(asObject(g.editor).stateLinks)[name])).filter((k) => k.startsWith('blend')).map((k) => linkedState(g, name, k)).filter(Boolean))]}
          shared={asArray(g.passes).map(asObject).filter((p) => p.name !== name && p.pipeline === pipeline).map((p) => String(p.name))}
        />
      )}
      <div className="form-row" title={tr('orderTitle')}>
        <span className="form-label">order</span>
        <span className="form-control">
          <NumberBox value={Number(pass.order ?? 0)} onCommit={(v) => update((p) => ({ ...p, order: v }), `order = ${v}`)} />
        </span>
      </div>
      <div className="form-row">
        <span className="form-label">{tr('contents')}</span>
        <span className="form-control muted">{JSON.stringify(content)}</span>
      </div>
      {refRows('inputs')}
      {refRows('outputs')}
      {link?.error && <div className="link-line warn">{link.error}</div>}
      <StatusLine status={linkStatus} />
      {link && ((link.unconnected?.length ?? 0) > 0 || (link.targets ?? []).some((t) => !t.connected)) && (
        <div className="ref-table">
          <div className="ref-head" title={tr('unboundVarsTitle')}>
            <span>{tr('unboundVars')}</span>
          </div>
          {(link.unconnected ?? []).map((d) => {
            const key = `${d.cls}${d.reg}/${d.space}`;
            return (
              <div key={key} className="ref-row">
                <span className="link-var" title={d.file ? `${d.file}:${d.line}` : tr('knownByReflection')}>
                  {d.type} <b>{d.name}</b> : {d.register}
                  {!d.used && <span className="muted">{tr('unusedParen')}</span>}
                </span>
                {d.cls === 't' && d.space === 0 ? (
                  <button
                    title={tr('makeInputTitle')}
                    onClick={() => {
                      setLinkStatus({ kind: 'idle', text: '' });
                      void connectShaderVar(g, name, d.name, d.reg, msg('makeInputLabel', name, d.name, d.register)).then((err) =>
                        setLinkStatus(err ? { kind: 'error', text: tr('errorColon', err) } : { kind: 'ok', text: tr('inputCreated', d.name) }),
                      );
                    }}
                  >
                    {tr('makeInput')}
                  </button>
                ) : (
                  <span className="muted">{tr('uavByHand')}</span>
                )}
              </div>
            );
          })}
          {(link.targets ?? [])
            .filter((t) => !t.connected)
            .map((t) => (
              <div key={`sv${t.index}`} className="ref-row">
                <span className="link-var">
                  SV_Target{t.index} {t.name && <b>{t.name}</b>}
                </span>
                <span className="muted">{tr('rtvUnwrittenPre')}{t.index}{tr('rtvUnwrittenPost')}</span>
              </div>
            ))}
        </div>
      )}
      <div className="ref-table">
        <div className="ref-head">
          <span>{tr('constants')}</span>
        </div>
        {constants.length === 0 && <div className="muted form-empty">{tr('none')}</div>}
        {constants.map((c, i) => (
          <div key={i} className="ref-row muted">
            {String(c.source ?? '')} → param {String(asObject(c.bind).param ?? '-')}
          </div>
        ))}
      </div>
      {diags.map((d, i) => (
        <div key={i} className={`graph-diag level-${d.level}`}>
          {d.path}: {d.text}
        </div>
      ))}
    </div>
  );
}

// ============================================================
//  リソース
// ============================================================
export function ResourceEditor({ graph, name }: { graph: GraphInfo; name: string }) {
  const tr = useTr();
  const { status, apply } = useApply(msg('resourceName', name));
  const [renameError, setRenameError] = useState('');
  const [formats, setFormats] = useState<string[]>(formatNames ?? []);
  useEffect(() => {
    void loadFormats().then(setFormats).catch(() => setFormats([]));
  }, []);

  const g = graph.graph;
  const res = asObject(asObject(g.resources)[name]);
  if (!asObject(g.resources)[name]) return <div className="placeholder">{tr('resourceQuote')}{name}{tr('quoteMissing')}</div>;
  const info = graph.resources.find((r) => r.name === name);
  const kind = String(res.kind ?? 'texture');
  const image = imageOf(g, name);
  const size = asObject(res.size);
  const relative = size.relative !== undefined;
  const update = (patch: (r: JsonObject) => JsonObject, what: string) => void apply(withResource(g, name, patch), what);
  const setField = (key: string, value: JsonValue, what: string) => update((r) => ({ ...r, [key]: value }), what);
  const users = graph.order.filter((_, i) => info && info.used && i >= info.firstPass && i <= info.lastPass);

  return (
    <div className="graph-editor">
      <StatusLine status={status} />
      <div className="form-row">
        <span className="form-label">{tr('name')}</span>
        <span className="form-control">
          <NameBox
            value={name}
            onCommit={(to) => {
              const next = renameResource(g, name, to);
              if (typeof next === 'string') return setRenameError(next);
              setRenameError('');
              void apply(next, msg('renameTo', to)).then(() => studioStore.select({ kind: 'resource', name: to }));
            }}
          />
        </span>
      </div>
      {renameError && <div className="inspector-status error">{renameError}</div>}
      <div className="form-row">
        <span className="form-label">{tr('kind')}</span>
        <span className="form-control">{image ? tr('imageReadOnly') : kind}</span>
      </div>
      {(image || kind === 'texture') && (
        <div className="form-row">
          <span className="form-label">{tr('image')}</span>
          <span className="form-control">
            <ImageSelect image={image} onSet={(i, label) => void apply(setResourceImage(g, name, i), msg('imageOf', name, label))} />
          </span>
        </div>
      )}
      {!image && kind === 'texture' && isWritten(g, name) && <div className="muted form-empty">{tr('imageOverWritten')}</div>}
      {image && (
        <>
          <div className="form-row">
            <span className="form-label" title={tr('srgbTitle')}>{tr('readAsSrgb')}</span>
            <span className="form-control">
              <input type="checkbox" checked={image.srgb} onChange={(e) => void apply(setResourceImage(g, name, { ...image, srgb: e.target.checked }), msg('imageOf', name, e.target.checked ? 'sRGB' : msg('linear')))} />
            </span>
          </div>
          <div className="form-row">
            <span className="form-label" />
            <span className="form-control">
              <Thumbnail id={image.asset} />
            </span>
          </div>
        </>
      )}
      {kind === 'texture' && (
        <>
          <div className="form-row">
            <span className="form-label">format</span>
            <span className="form-control">
              <Select value={String(res.format ?? '')} options={formats} onChange={(v) => setField('format', v, `format = ${v}`)} />
            </span>
          </div>
          <div className="form-row">
            <span className="form-label">{tr('size')}</span>
            <span className="form-control">
              {relative ? (
                <>
                  {tr('outputTimes')}
                  <NumberBox value={Number(size.relative)} min={0.0625} step={0.25} onCommit={(v) => setField('size', { relative: v }, `size.relative = ${v}`)} />
                </>
              ) : (
                <>
                  <NumberBox value={Number(size.width ?? 1)} min={1} onCommit={(v) => setField('size', { ...size, width: v }, `size.width = ${v}`)} />×
                  <NumberBox value={Number(size.height ?? 1)} min={1} onCommit={(v) => setField('size', { ...size, height: v }, `size.height = ${v}`)} />
                </>
              )}
            </span>
          </div>
          <div className="form-row">
            <span className="form-label">mips</span>
            <span className="form-control">
              <NumberBox value={Number(res.mips ?? 1)} min={1} onCommit={(v) => setField('mips', v, `mips = ${v}`)} />
            </span>
          </div>
          <div className="form-row">
            <span className="form-label">samples</span>
            <span className="form-control">
              <NumberBox value={Number(res.samples ?? 1)} min={1} onCommit={(v) => setField('samples', v, `samples = ${v}`)} />
            </span>
          </div>
        </>
      )}
      {kind === 'buffer' && (
        <div className="form-row">
          <span className="form-label">bytes</span>
          <span className="form-control">
            <NumberBox value={Number(res.bytes ?? 0)} min={1} onCommit={(v) => setField('bytes', v, `bytes = ${v}`)} />
          </span>
        </div>
      )}
      {kind === 'texture' && (
        <div className="form-row">
          <span className="form-label">{tr('show')}</span>
          <span className="form-control">
            <button onClick={() => showInViewer(name, String(res.format ?? ''))} title={tr('showInViewerTitle')}>
              {tr('showInViewer')}
            </button>
          </span>
        </div>
      )}
      <div className="form-row">
        <span className="form-label">{tr('lifetime')}</span>
        <span className="form-control muted">{info?.used ? users.join(' → ') : tr('notUsed')}</span>
      </div>
    </div>
  );
}
