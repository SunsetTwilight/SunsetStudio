// ============================================================
//  ノードエディター: Alt + ドラッグでなぞった線を見つける (2026-12-23)
// ============================================================
export interface Point {
  x: number;
  y: number;
}

function side(a: Point, b: Point, p: Point): number {
  return Math.sign((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
}
export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
}
export function polylinesCross(p: Point[], q: Point[]): boolean {
  for (let i = 1; i < p.length; ++i) for (let j = 1; j < q.length; ++j) if (segmentsCross(p[i - 1], p[i], q[j - 1], q[j])) return true;
  return false;
}

// 画面に出ている線のうち、stroke (画面の座標) と交わるものの ID
export function edgesCrossing(root: HTMLElement, stroke: Point[]): string[] {
  const out: string[] = [];
  for (const g of root.querySelectorAll<SVGGElement>('.react-flow__edge:not(.open)')) {
    const path = g.querySelector<SVGPathElement>('path.react-flow__edge-path');
    const m = path?.getScreenCTM();
    if (!path || !m || !g.dataset.id) continue;
    const length = path.getTotalLength();
    const steps = Math.min(64, Math.max(8, Math.ceil((length * m.a) / 12)));
    const line = Array.from({ length: steps + 1 }, (_, i) => {
      const p = path.getPointAtLength((length * i) / steps);
      return { x: p.x * m.a + p.y * m.c + m.e, y: p.x * m.b + p.y * m.d + m.f };
    });
    if (polylinesCross(stroke, line)) out.push(g.dataset.id);
  }
  return out;
}
