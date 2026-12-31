// ============================================================
//  ライブラリのパネル (M5-3): プロジェクトの assets/ のモデルとテクスチャ (SunsetAsset)
//
//    取り込む…     ファイルを選んで assets/ にコピーする (モデルは assets/<名前>/ に、参照しているテクスチャも一緒に)
//    外部を参照…   コピーせず、外部のファイルを参照する .meta だけを assets/ に作る
//    更新          assets/ を走査し直し、元のファイルが変わったモデルを読み直す
//    シーンに置く  モデルを物体としてシーンに加える (選んでいる物と同じ親に。底を地面に合わせる)
//    取り込み直す  キャッシュ (Cache/assets) を消して取り込み直す
//  行を選ぶと、下にモデルの情報 (ノード、メッシュ、三角形、スロット …) を出す (モデルはそのときに読む)。
// ============================================================
import { useEffect, useState } from 'react';
import { call, isConnected } from '../bridge/client';
import type { LibraryAsset } from '../bridge/protocol';
import { errorText } from '../state/graph';
import { assetKindLabel, ensureModel, loadLibrary, modelObject } from '../state/library';
import { addObject, applyScene, loadScene } from '../state/scene';
import { studioStore, useStudio } from '../state/store';
import { msg, plain, useTr } from '../i18n';

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

export function LibraryPanel() {
  const tr = useTr();
  const library = useStudio((s) => s.library);
  const selection = useStudio((s) => s.selection);
  const [selectedId, setSelectedId] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });

  useEffect(() => {
    if (isConnected() && !library) void loadLibrary();
  }, [library]);

  if (!isConnected()) return <div className="panel"><div className="placeholder">{tr('onlyInEditor')}</div></div>;
  if (!library) return <div className="panel"><div className="placeholder">{tr('libraryLoading')}</div></div>;

  const importFile = async (mode: 'copy' | 'link') => {
    setStatus({ kind: 'busy', text: mode === 'copy' ? tr('importing') : tr('linking') });
    try {
      const r = await call('library.import', { mode });
      if (r.canceled) return setStatus({ kind: 'idle', text: '' });
      await loadLibrary();
      if (r.id) setSelectedId(r.id);
      const extra = r.copied?.length ? tr('alsoCopied', r.copied.length) : '';
      const warn = r.warnings?.length ? tr('warningsInLog', r.warnings.length) : '';
      setStatus({ kind: r.warnings?.length ? 'busy' : 'ok', text: `${mode === 'copy' ? tr('imported') : tr('linked')}: ${r.path}${extra}${warn}` });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  const refresh = async () => {
    try {
      const r = await call('library.refresh');
      await loadLibrary();
      const parts = [r.created ? tr('newFiles', r.created) : '', r.reloaded.length ? tr('reloadedCount', r.reloaded.length) : ''].filter(Boolean);
      setStatus({ kind: 'ok', text: tr('refreshed', parts.length ? ` (${parts.join(', ')})` : '') });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  const place = async (target: LibraryAsset) => {
    // 境界を知るために先に読む (底を地面に合わせる)。読めなくても置く (原点に)
    setStatus({ kind: 'busy', text: tr('loadingName', target.path) });
    const asset = (await ensureModel(target.id).catch(() => undefined)) ?? target;
    if (!studioStore.get().scene) await loadScene();
    const scene = studioStore.get().scene;
    if (!scene) return setStatus({ kind: 'error', text: tr('sceneUnreadable') });
    const selected = selection?.kind === 'object' ? scene.scene.objects.find((o) => o.id === selection.id) : undefined;
    const obj = modelObject(scene.scene, asset, selected?.parent ?? null);
    const err = await applyScene(addObject(scene.scene, obj), msg('placeName', obj.name));
    if (err) return setStatus({ kind: 'error', text: err });
    studioStore.select({ kind: 'object', id: obj.id });
    setStatus({ kind: 'ok', text: tr('placedInScene', obj.name, obj.id) });
  };

  const reimport = async (asset: LibraryAsset) => {
    try {
      await call('library.reimport', { id: asset.id });
      await loadLibrary();
      setStatus({ kind: 'ok', text: tr('reimportingName', asset.path) });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  const selected = library.assets.find((a) => a.id === selectedId);

  return (
    <div className="panel library-panel">
      <header className="panel-header">
        <span className="panel-title">assets/</span>
        <span className="muted">{library.assets.length}{tr('itemCountSuffix')}</span>
        <span className="spacer" />
        <button onClick={() => void importFile('copy')} title={tr('importTitle', library.extensions.join(' '))}>
          {tr('importEllipsis')}
        </button>
        <button onClick={() => void importFile('link')} title={tr('linkTitle')}>
          {tr('linkEllipsis')}
        </button>
        <button onClick={() => void refresh()} title={tr('libraryRefreshTitle')}>
          {tr('refresh')}
        </button>
      </header>
      {status.text && <div className={`inspector-status ${status.kind}`}>{plain(status.text)}</div>}
      <div className="library-body">
        {library.assets.map((a) => (
          <div
            key={a.id}
            className={`library-row${a.id === selectedId ? ' selected' : ''}${a.missing ? ' missing' : ''}`}
            onClick={() => {
              setSelectedId(a.id);
              if (a.importer === 'model' && !a.missing && !a.model) void call('library.load', { id: a.id }).catch(() => {});
            }}
            onDoubleClick={() => a.importer === 'model' && !a.missing && void place(a)}
            title={a.external ? tr('externalColon', a.source) : a.path}
          >
            <span className={`library-kind ${a.importer}`}>{assetKindLabel(a.importer)}</span>
            <span className="library-path">{a.path}</span>
            {a.external && <span className="badge">{tr('external')}</span>}
            {a.missing && <span className="badge error">{tr('notFound')}</span>}
            {a.model?.status === 'loading' && <span className="badge">{tr('loadingShort')}</span>}
            {a.model?.status === 'error' && <span className="badge error" title={a.model.error}>{tr('error')}</span>}
            {a.importer === 'model' && !a.missing && (
              <button
                className="library-place"
                onClick={(e) => {
                  e.stopPropagation();
                  void place(a);
                }}
                title={tr('placeTitle')}
              >
                {tr('place')}
              </button>
            )}
          </div>
        ))}
        {library.assets.length === 0 && <div className="placeholder">{tr('noAssets')}</div>}
      </div>
      {selected && <AssetDetails asset={selected} onReimport={() => void reimport(selected)} />}
    </div>
  );
}

function AssetDetails({ asset, onReimport }: { asset: LibraryAsset; onReimport: () => void }) {
  const tr = useTr();
  const info = asset.model?.info;
  const fmt = (v: number[]) => v.map((x) => Math.round(x * 1000) / 1000).join(', ');
  return (
    <div className="library-details">
      <div className="form-row">
        <span className="form-label">ID</span>
        <span className="form-control muted text-selectable">{asset.id}</span>
      </div>
      {asset.external && (
        <div className="form-row">
          <span className="form-label">{tr('external')}</span>
          <span className="form-control muted text-selectable">{asset.source}</span>
        </div>
      )}
      <div className="form-row">
        <span className="form-label">{tr('cache')}</span>
        <span className="form-control">
          <span className={asset.cached ? '' : 'muted'}>{asset.cached ? tr('cacheFresh') : tr('cacheStale')}</span>
          <button onClick={onReimport} disabled={asset.missing} title={tr('reimportTitle')}>{tr('reimport')}</button>
        </span>
      </div>
      {asset.model?.status === 'error' && <div className="inspector-status error">{asset.model.error}</div>}
      {info && (
        <>
          <div className="form-row">
            <span className="form-label">{tr('shape')}</span>
            <span className="form-control muted">
              {tr('nodesSpace')}{info.nodes}{tr('meshesPart')}{info.meshes}{tr('verticesPart')}{info.vertices.toLocaleString()}{tr('trianglesPart')}{info.triangles.toLocaleString()}
            </span>
          </div>
          <div className="form-row">
            <span className="form-label">{tr('others')}</span>
            <span className="form-control muted">
              {tr('slotsSpace')}{info.slots}{tr('skinsPart')}{info.skins}{tr('morphsPart')}{info.morphs}{tr('loadTimePart')}{info.loadMs} ms)
            </span>
          </div>
          <div className="form-row">
            <span className="form-label">{tr('bounds')}</span>
            <span className="form-control muted">
              [{fmt(info.boundsMin)}] 〜 [{fmt(info.boundsMax)}]
            </span>
          </div>
        </>
      )}
      {asset.importer === 'model' && !info && asset.model?.status !== 'error' && (
        <div className="muted library-hint">{tr('loading')}</div>
      )}
    </div>
  );
}
