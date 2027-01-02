import { useEffect, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useStoreApi } from '@xyflow/react';
import { listenAll } from '../state/windows';

// Shift + 何もない所からドラッグ = 範囲で選ぶ。Shift / Ctrl + ノードか線をクリック = 選択に足す (選んであれば外す)。
// React Flow はキーを押した通知 (keydown) で見分けるが、フォーカスがほかの所 (ビューポートなど) にあるときや、日本語入力が
// オンのとき (key が Process になる) は分からず、画面の移動になっていた。マウスを押したときの Shift / Ctrl で決める
export function useLasso(wrapper: RefObject<HTMLElement | null>): boolean {
  const [lasso, setLasso] = useState(false);
  const flowStore = useStoreApi();
  useEffect(() => {
    let pressed: { x: number; y: number } | null = null; // 選んであるノードを Shift / Ctrl と一緒に押した所
    const down = (e: PointerEvent) => {
      pressed = null;
      if (!(e.target as Element | null)?.closest?.('.node-editor-canvas') || !wrapper.current?.contains(e.target as globalThis.Node)) return;
      const target = e.target as Element;
      const add = (e.shiftKey || e.ctrlKey) && !e.altKey && e.button === 0;
      // 範囲で選んだあとは、選択の枠がノードを覆っている。枠を消して、下にあるノードを足すか外す
      const under = add && target.closest('.react-flow__nodesselection') ? target.ownerDocument.elementsFromPoint(e.clientX, e.clientY).map((x) => x.closest<HTMLElement>('.react-flow__node')).find((x) => x) : undefined;
      const item = under ?? target.closest('.react-flow__node, .react-flow__edge');
      flowStore.setState({ multiSelectionActive: e.ctrlKey || (add && !!item) });
      // React Flow が同じイベントを受け取る前に、範囲選択に切り替えておく
      flushSync(() => setLasso(e.shiftKey && add && !item));
      const { nodeLookup, addSelectedNodes, unselectNodesAndEdges } = flowStore.getState();
      const held = !under && add && item?.classList.contains('react-flow__node') ? nodeLookup.get(item.getAttribute('data-id') ?? '') : undefined;
      if (held?.selected) pressed = { x: e.clientX, y: e.clientY };
      const node = under && nodeLookup.get(under.dataset.id ?? '');
      if (!node) return;
      e.stopPropagation();
      if (node.selected) unselectNodesAndEdges({ nodes: [node], edges: [] });
      else addSelectedNodes([node.id]);
      flowStore.setState({ nodesSelectionActive: false });
    };
    // 外すのはクリックだけ。ドラッグなら、外さずにまとめて動かす (React Flow は、動かし始めたときにも外す)
    const move = (e: PointerEvent) => {
      if (!pressed || Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) <= 1) return;
      pressed = null;
      flowStore.setState({ multiSelectionActive: false });
    };
    const up = () => setTimeout(() => setLasso(false)); // 続く click で選択が消えないように、あとで戻す
    const stops = [listenAll('pointerdown', down, true), listenAll('pointermove', move, true), listenAll('pointerup', up, true), listenAll('pointercancel', up, true)];
    return () => stops.forEach((stop) => stop());
  }, [flowStore, wrapper]);
  return lasso;
}
