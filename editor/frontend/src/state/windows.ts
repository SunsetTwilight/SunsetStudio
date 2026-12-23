// ============================================================
//  別ウィンドウ (dockview の popout) に出したパネルでも、キーとマウスの通知を受ける
//
//  popout のパネルは同じ JavaScript で動くが、イベントはそのパネルのある窓に届く。window.addEventListener だけだと、
//  別ウィンドウでは Ctrl+Z や範囲選択などが効かない。listenAll は、今ある窓とあとから開く窓のすべてに付ける。
// ============================================================
type Handler = { type: string; fn: (e: Event) => void; capture: boolean };

const popouts = new Set<Window>();
const handlers = new Set<Handler>();

// 開いた窓を加える (state/dock.ts が window.open のあとで呼ぶ)。読み込みが終わってから付ける
export function trackPopout(w: Window) {
  w.addEventListener('load', () => {
    if (popouts.has(w)) return;
    popouts.add(w);
    for (const h of handlers) w.addEventListener(h.type, h.fn, h.capture);
    w.addEventListener('pagehide', () => popouts.delete(w));
  });
}

export function listenAll<K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void, capture = false): () => void {
  const h: Handler = { type, fn: fn as (e: Event) => void, capture };
  handlers.add(h);
  for (const w of [window, ...popouts]) w.addEventListener(type, h.fn, capture);
  return () => {
    handlers.delete(h);
    for (const w of [window, ...popouts]) w.removeEventListener(type, h.fn, capture);
  };
}

// 要素のある窓
export function windowOf(node: EventTarget | null | undefined): Window {
  return (node as globalThis.Node | null)?.ownerDocument?.defaultView ?? window;
}
