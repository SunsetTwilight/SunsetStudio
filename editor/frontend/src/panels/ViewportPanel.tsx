// ============================================================
//  ビューポートのパネル
//
//  この要素の矩形に、C++ がエンジンの子ウィンドウ (ネイティブ) を重ねる。
//  矩形はパネルの移動 / 分割 / ウィンドウのリサイズで変わるので、requestAnimationFrame ごとに
//  getBoundingClientRect を調べ、変わったときだけ viewport.setRect を送る。
//
//  子ウィンドウは Web の UI より手前に出るので、ビューポートの上に UI を重ねられない。
//  パネルをドラッグしているあいだ (ドロップ先の表示がビューポートに重なる) は隠す。
//  メニューやダイアログ (data-viewport-hole の要素) が重なる部分は、子ウィンドウを切り抜いてもらう (holes)。
//  ビューポートを別ウィンドウにしているあいだ (viewport.float) は、C++ は矩形を覚えるだけで、ここには案内を出す。
// ============================================================
import { useEffect, useRef } from 'react';
import { call, isConnected } from '../bridge/client';
import type { GizmoState, ViewportRect } from '../bridge/protocol';
import { studioStore, useStudio } from '../state/store';
import { useTr } from '../i18n';

function sameRect(a: ViewportRect | null, b: ViewportRect): boolean {
  return (
    !!a &&
    a.visible === b.visible &&
    a.dpr === b.dpr &&
    Math.abs(a.x - b.x) < 0.25 &&
    Math.abs(a.y - b.y) < 0.25 &&
    Math.abs(a.width - b.width) < 0.25 &&
    Math.abs(a.height - b.height) < 0.25 &&
    JSON.stringify(a.holes ?? []) === JSON.stringify(b.holes ?? [])
  );
}

const MODES = [
  { mode: 'move', label: 'gizmoMove', key: 'W' },
  { mode: 'rotate', label: 'gizmoRotate', key: 'E' },
  { mode: 'scale', label: 'gizmoScale', key: 'R' },
] as const;

// ギズモの種類と軸。ビューポートの左上を切り抜いて出す (data-viewport-hole)
function GizmoBar() {
  const tr = useTr();
  const { mode, space } = useStudio((s) => s.gizmo);
  const set = (p: Partial<GizmoState>) => void call('gizmo.set', p).catch(() => {});
  return (
    <div className="gizmo-bar" data-viewport-hole>
      {MODES.map((m) => (
        <button key={m.mode} className={mode === m.mode ? 'active' : ''} title={tr('gizmoTitle', tr(m.label), m.key)} onClick={() => set({ mode: m.mode })}>
          {tr(m.label)}
        </button>
      ))}
      <button
        disabled={mode === 'scale'}
        title={mode === 'scale' ? tr('gizmoScaleAxis') : tr('gizmoAxisToggle')}
        onClick={() => set({ space: space === 'world' ? 'local' : 'world' })}
      >
        {mode === 'scale' || space === 'local' ? tr('gizmoObjectAxis') : tr('gizmoWorldAxis')}
      </button>
    </div>
  );
}

export function ViewportPanel() {
  const tr = useTr();
  const ref = useRef<HTMLDivElement>(null);
  const engine = useStudio((s) => s.engine);
  const floating = useStudio((s) => s.viewportFloating);

  useEffect(() => {
    if (!isConnected()) return;
    let last: ViewportRect | null = null;
    let dragging = false;
    let raf = 0;

    const send = (rect: ViewportRect) => {
      if (sameRect(last, rect)) return;
      last = rect;
      call('viewport.setRect', rect).catch((e) => console.error('[viewport] setRect', e));
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      // ビューポートに重なるメニューなどの矩形 (重なる部分だけ)
      const holes: NonNullable<ViewportRect['holes']> = [];
      document.querySelectorAll('[data-viewport-hole]').forEach((h) => {
        const b = h.getBoundingClientRect();
        const x1 = Math.max(b.left, r.left), y1 = Math.max(b.top, r.top);
        const x2 = Math.min(b.right, r.right), y2 = Math.min(b.bottom, r.bottom);
        if (x2 > x1 && y2 > y1) holes.push({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
      });
      send({
        holes,
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        dpr: window.devicePixelRatio || 1,
        visible: !dragging && r.width > 0 && r.height > 0 && el.isConnected && document.visibilityState === 'visible',
      });
    };
    raf = requestAnimationFrame(tick);

    // dockview のパネルのドラッグ (HTML のドラッグ & ドロップ) のあいだは隠す
    const onDragStart = () => (dragging = true);
    const onDragEnd = () => (dragging = false);
    document.addEventListener('dragstart', onDragStart, true);
    document.addEventListener('dragend', onDragEnd, true);
    document.addEventListener('drop', onDragEnd, true);

    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('dragstart', onDragStart, true);
      document.removeEventListener('dragend', onDragEnd, true);
      document.removeEventListener('drop', onDragEnd, true);
      call('viewport.setRect', { x: 0, y: 0, width: 0, height: 0, dpr: 1, visible: false }).catch(() => {});
    };
  }, [floating]); // 別ウィンドウから戻ったら、矩形を送り直す

  return (
    <div className="viewport" data-viewport ref={ref}>
      {isConnected() && !floating && <GizmoBar />}
      <div className="placeholder">
        {floating ? (
          <div className="viewport-floating">
            {tr('viewportFloatingNote')}
            <button
              onClick={() =>
                void call('viewport.float', { floating: false })
                  .then((r) => studioStore.setViewportFloating(r.floating))
                  .catch(() => {})
              }
            >
              {tr('viewportBringBack')}
            </button>
          </div>
        ) : !isConnected()
          ? tr('viewportOnlyInEditor')
          : engine?.status === 'failed'
            ? tr('engineInitFailedReason', engine.error ?? '')
            : tr('viewportPreparing')}
      </div>
    </div>
  );
}
