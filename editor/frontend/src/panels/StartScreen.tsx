// ============================================================
//  起動画面 (M4a): プロジェクトを開いていないときに出す
//
//    最近のプロジェクト  クリックで開く (なくなったものは灰色)
//    新規作成            名前、場所、テンプレートを選んで作り、そのまま開く
//    開く…               OS のダイアログで .sunsetproj を選ぶ
// ============================================================
import { useEffect, useState } from 'react';
import { call, isConnected } from '../bridge/client';
import type { ProjectTemplate, RecentProject } from '../bridge/protocol';
import { errorText } from '../state/graph';
import { studioStore, useStudio } from '../state/store';
import { useTr } from '../i18n';

type Status = { kind: 'idle' | 'busy' | 'error'; text: string };

export function StartScreen() {
  const tr = useTr();
  const engine = useStudio((s) => s.engine);
  const [recent, setRecent] = useState<RecentProject[]>([]);
  const [templates, setTemplates] = useState<ProjectTemplate[]>([]);
  const [name, setName] = useState('MyProject');
  const [location, setLocation] = useState('');
  const [template, setTemplate] = useState('deferred');
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });

  useEffect(() => {
    if (!isConnected()) return;
    call('project.recent')
      .then((r) => {
        setRecent(r.projects);
        setLocation((cur) => cur || r.defaultLocation);
      })
      .catch((e) => setStatus({ kind: 'error', text: errorText(e) }));
  }, []);
  // テンプレートの名前は C++ が今の言語で返すので、言語を変えたら読み直す
  useEffect(() => {
    if (!isConnected()) return;
    call('project.templates')
      .then((t) => {
        setTemplates(t);
        setTemplate((cur) => (t.some((x) => x.id === cur) ? cur : (t[0]?.id ?? '')));
      })
      .catch(() => {});
  }, [tr]);

  const busy = status.kind === 'busy';
  const engineReady = engine?.status === 'ready';

  const run = async (text: string, action: () => Promise<void>) => {
    setStatus({ kind: 'busy', text });
    try {
      await action();
      setStatus({ kind: 'idle', text: '' });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  const open = (file: string) =>
    run(tr('projectOpening'), async () => {
      studioStore.setProject(await call('project.open', { file }));
    });

  const openDialog = async () => {
    const r = await call('dialog.openProject');
    if (r.file) await open(r.file);
  };

  const pickFolder = async () => {
    const r = await call('dialog.pickFolder', { initial: location });
    if (r.folder) setLocation(r.folder);
  };

  const create = () =>
    run(tr('projectCreating'), async () => {
      studioStore.setProject(await call('project.create', { location, name: name.trim(), template }));
    });

  return (
    <div className="start-screen">
      <div className="start-inner">
        <h1 className="start-title">SunsetEditor</h1>
        {!engineReady && (
          <div className={`inspector-status ${engine?.status === 'failed' ? 'error' : 'busy'}`}>
            {engine?.status === 'failed' ? tr('engineInitFailedReason', engine.error ?? '') : tr('engineInitializing')}
          </div>
        )}
        {status.text && <div className={`inspector-status ${status.kind}`}>{status.text}</div>}

        <div className="start-columns">
          <section className="start-section">
            <div className="start-heading">
              {tr('recentProjects')}
              <span className="spacer" />
              <button onClick={() => void openDialog()} disabled={busy || !engineReady}>
                {tr('openEllipsis')}
              </button>
            </div>
            {recent.length === 0 && <div className="muted start-empty">{tr('noRecentProjects')}</div>}
            {recent.map((p) => (
              <button
                key={p.file}
                className={`start-recent${p.exists ? '' : ' missing'}`}
                disabled={busy || !engineReady || !p.exists}
                title={p.exists ? p.file : tr('notFoundPath', p.file)}
                onClick={() => void open(p.file)}
              >
                <span className="start-recent-name">{p.name}</span>
                <span className="start-recent-path">{p.file}</span>
              </button>
            ))}
          </section>

          <section className="start-section">
            <div className="start-heading">{tr('createNew')}</div>
            <div className="form-row">
              <span className="form-label">{tr('name')}</span>
              <span className="form-control">
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </span>
            </div>
            <div className="form-row">
              <span className="form-label">{tr('location')}</span>
              <span className="form-control">
                <input value={location} onChange={(e) => setLocation(e.target.value)} />
                <button onClick={() => void pickFolder()} disabled={busy}>
                  {tr('browse')}
                </button>
              </span>
            </div>
            <div className="form-row">
              <span className="form-label">{tr('template')}</span>
              <span className="form-control">
                <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </span>
            </div>
            <div className="muted start-hint">
              {location && name.trim() ? tr('willCreateProject', location, name.trim(), name.trim()) : ''}
            </div>
            <div className="start-actions">
              <button className="primary" onClick={() => void create()} disabled={busy || !engineReady || !name.trim() || !location || !template}>
                {tr('createAndOpen')}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
