import { useEffect, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useStoreApi } from '@xyflow/react';
import { listenAll } from '../state/windows';

// Shift + ドラッグ = 範囲で選ぶ、Ctrl + クリック = 選択に足す。
// React Flow はキーを押した通知 (keydown) で見分けるが、フォーカスがほかの所 (ビューポートなど) にあるときや、日本語入力が
// オンのとき (key が Process になる) は分からず、画面の移動になっていた。マウスを押したときの Shift / Ctrl で決める
export function useLasso(wrapper: RefObject<HTMLElement | null>): boolean {
  const [lasso, setLasso] = useState(false);
  const flowStore = useStoreApi();
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.node-editor-canvas') || !wrapper.current?.contains(e.target as globalThis.Node)) return;
      flowStore.setState({ multiSelectionActive: e.ctrlKey });
      // React Flow が同じイベントを受け取る前に、範囲選択に切り替えておく
      flushSync(() => setLasso(e.shiftKey && !e.altKey && e.button === 0));
    };
    const up = () => setTimeout(() => setLasso(false)); // 続く click で選択が消えないように、あとで戻す
    const stops = [listenAll('pointerdown', down, true), listenAll('pointerup', up, true), listenAll('pointercancel', up, true)];
    return () => stops.forEach((stop) => stop());
  }, [flowStore, wrapper]);
  return lasso;
}
