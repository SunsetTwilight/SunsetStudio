// ============================================================
//  シーンのパネル (M5-2): ビューポートのシーンの物体を木で並べる
//
//    一覧   親子の木 (▸ で畳む)、目のボタンで表示 / 非表示、クリックで選ぶ (インスペクターで配置を編集。
//           ビューポートには辺の印)。ビューポートをクリックしても選べる
//    操作   ＋立方体 / ＋ライト (選んでいる物と同じ親に加える。ライトは M5-5)、複製、削除 (Delete キーでも)、保存 (● は保存していない変更)
//  編集はシーン全体の JSON を scene.set で送る (元に戻す / やり直すが効く)。保存は scene.save。
// ============================================================
import { useEffect, useState } from 'react';
import { call, isConnected } from '../bridge/client';
import { errorText } from '../state/graph';
import { assetName, assetOfModel } from '../state/library';
import { lightParam, loadLightTypes, newLight } from '../state/light';
import { lightTypeLabel } from '../inspector/LightEditor';
import type { LightTypeInfo, SceneObjectJson } from '../bridge/protocol';
import { addObject, applyScene, duplicateObject, loadScene, newObject, removeObject, sceneTree, toHex, updateObject } from '../state/scene';
import { studioStore, useStudio } from '../state/store';
import { listenAll } from '../state/windows';
import { msg, plain, useTr } from '../i18n';

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

export function ScenePanel() {
  const tr = useTr();
  const info = useStudio((s) => s.scene);
  const library = useStudio((s) => s.library);
  const lightTypes = useStudio((s) => s.lightTypes);
  useEffect(() => {
    if (isConnected() && lightTypes.length === 0) void loadLightTypes();
  }, [lightTypes.length]);
  const lightColor = (o: SceneObjectJson) => lightParam(o, lightTypes.find((t) => t.id === o.light?.type), 'color');
  const modelLabel = (model: string) => {
    const a = assetOfModel(library, model);
    return a ? assetName(a.path) : model.startsWith('asset:') ? tr('missingModel') : model.replace(/^builtin:/, '');
  };
  const selection = useStudio((s) => s.selection);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const selectedId = selection?.kind === 'object' ? selection.id : '';

  useEffect(() => {
    if (isConnected() && !info) void loadScene();
  }, [info]);

  const apply = async (label: string, next: Parameters<typeof applyScene>[0]) => {
    const err = await applyScene(next, label);
    setStatus(err ? { kind: 'error', text: err } : { kind: 'ok', text: label });
    return !err;
  };

  // ビューポートのクリックなどで選んだ行を、一覧の見える位置に出す (畳んだ親の中なら開く)
  useEffect(() => {
    if (!selectedId || !info) return;
    const ancestors = new Set<string>();
    let cur = info.scene.objects.find((o) => o.id === selectedId)?.parent ?? null;
    while (cur && !ancestors.has(cur)) {
      ancestors.add(cur);
      cur = info.scene.objects.find((o) => o.id === cur)?.parent ?? null;
    }
    if ([...ancestors].some((a) => collapsed.has(a))) setCollapsed(new Set([...collapsed].filter((c) => !ancestors.has(c))));
    requestAnimationFrame(() => document.querySelector('.scene-row.selected')?.scrollIntoView({ block: 'nearest' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Delete キーで選んでいる物を消す (文字の入力欄では効かせない)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' || !selectedId || !info) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (!t?.closest('.scene-panel')) return;
      e.preventDefault();
      void remove();
    };
    return listenAll('keydown', onKey);
  });

  if (!isConnected()) return <div className="panel"><div className="placeholder">{tr('onlyInEditor')}</div></div>;
  if (!info) return <div className="panel"><div className="placeholder">{tr('sceneLoading')}</div></div>;
  const scene = info.scene;
  const rows = sceneTree(scene, collapsed);
  const selected = scene.objects.find((o) => o.id === selectedId);

  const addLight = async (t: LightTypeInfo) => {
    const l = newLight(scene, t, selected ? selected.parent : null);
    if (await apply(msg('addName', l.name), addObject(scene, l))) studioStore.select({ kind: 'object', id: l.id });
  };
  const add = async () => {
    const obj = newObject(scene);
    if (selected) obj.parent = selected.parent;
    if (await apply(msg('addName', obj.id), addObject(scene, obj))) studioStore.select({ kind: 'object', id: obj.id });
  };
  const duplicate = async () => {
    if (!selected) return;
    const r = duplicateObject(scene, selected.id);
    if (r && (await apply(msg('duplicateName', selected.name), r.scene))) studioStore.select({ kind: 'object', id: r.id });
  };
  async function remove() {
    if (!selected) return;
    if (await apply(msg('deleteName', selected.name), removeObject(scene, selected.id))) studioStore.select(null);
  }
  const save = async () => {
    try {
      await call('scene.save');
      const cur = studioStore.get().scene;
      if (cur) studioStore.setScene({ ...cur, dirty: false });
      setStatus({ kind: 'ok', text: tr('savedTo', info.file) });
    } catch (e) {
      setStatus({ kind: 'error', text: errorText(e) });
    }
  };

  return (
    <div className="panel scene-panel" tabIndex={-1}>
      <header className="panel-header">
        <span className="panel-title" title={info.file}>
          {info.file}
          {info.dirty ? ' ●' : ''}
        </span>
        <span className="muted">{scene.objects.length}{tr('itemCountSuffix')}</span>
        <span className="spacer" />
        <button onClick={() => void add()} title={tr('addCubeTitle')}>{tr('addCube')}</button>
        <select
          className="scene-add-light"
          value=""
          title={tr('addLightTitle')}
          onFocus={() => void loadLightTypes()}
          onChange={(e) => {
            const t = lightTypes.find((x) => x.id === e.target.value);
            if (t) void addLight(t);
          }}
        >
          <option value="">{tr('addLight')}</option>
          {lightTypes.map((t) => (
            <option key={t.id} value={t.id} disabled={!!t.error}>
              {t.label}
            </option>
          ))}
        </select>
        <button onClick={() => void duplicate()} disabled={!selected} title={tr('duplicateTitle')}>{tr('duplicate')}</button>
        <button onClick={() => void remove()} disabled={!selected} title={tr('deleteTitle')}>{tr('delete')}</button>
        <button onClick={() => void save()} title={tr('writeSceneFile')}>{tr('save')}</button>
      </header>
      {info.error && <div className="inspector-status error">{info.error}</div>}
      {status.text && <div className={`inspector-status ${status.kind}`}>{plain(status.text)}</div>}
      <div className="scene-body">
        {rows.map(({ obj, depth, hasChildren }) => (
          <div
            key={obj.id}
            className={`scene-row${obj.id === selectedId ? ' selected' : ''}${obj.visible ? '' : ' hidden-object'}`}
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={() => studioStore.select({ kind: 'object', id: obj.id })}
          >
            <button
              className="scene-fold"
              disabled={!hasChildren}
              onClick={(e) => {
                e.stopPropagation();
                const next = new Set(collapsed);
                if (next.has(obj.id)) next.delete(obj.id);
                else next.add(obj.id);
                setCollapsed(next);
              }}
            >
              {hasChildren ? (collapsed.has(obj.id) ? '▸' : '▾') : ''}
            </button>
            <span
              className={`scene-swatch${obj.light ? ' light' : ''}`}
              style={{ background: toHex(obj.light ? lightColor(obj) : obj.color) }}
            />
            <span className="scene-name">{obj.name || obj.id}</span>
            <span className="scene-model muted">{obj.light ? tr('lightColon', lightTypeLabel(lightTypes, obj.light.type)) : modelLabel(obj.model)}</span>
            <button
              className="scene-eye"
              title={obj.visible ? tr('visibleTitle') : tr('hiddenTitle')}
              onClick={(e) => {
                e.stopPropagation();
                void apply(msg('setVisible', obj.name, obj.visible ? msg('hide') : msg('show')), updateObject(scene, obj.id, { visible: !obj.visible }));
              }}
            >
              {obj.visible ? '◉' : '○'}
            </button>
          </div>
        ))}
        {rows.length === 0 && <div className="placeholder">{tr('noObjects')}</div>}
      </div>
    </div>
  );
}
