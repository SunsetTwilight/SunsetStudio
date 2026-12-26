// ============================================================
//  ノードの上下の〇 (2026-12-27)
//
//    色と深度の流れとリソースの〇は、左右のほかに、上 (受け取る) と下 (渡す) にも同じものを出す。id は左右の〇に ~v を付けたもの。
//    どちらから引いてもつながりは同じで、保存もしない。つなぐ処理に渡す前に plainHandle で左右の〇の名前に戻す (groups.ts の realEnd)
//    線がどちらを通るかは、ノードの並びで決める (verticalEdges): 渡す側のすぐ下に受け取る側があれば上下、ほかは左右
// ============================================================
export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Line {
  id: string;
  source: string;
  target: string;
  kind?: string;
}

const SUFFIX = '~v';
export const verticalHandle = (handle: string) => handle + SUFFIX;
export const plainHandle = (handle: string) => (handle.endsWith(SUFFIX) ? handle.slice(0, -SUFFIX.length) : handle);

const GAP = 4; // これより下に離れていれば「下にある」
const OVERLAP = 0.35; // 横に重なる割合 (狭い方の幅に対して)

function isBelow(s: Box, t: Box): boolean {
  const overlap = Math.min(s.x + s.w, t.x + t.w) - Math.max(s.x, t.x);
  return t.y >= s.y + s.h + GAP && overlap >= OVERLAP * Math.min(s.w, t.w);
}

// 上下の〇を通す線の id。間にほかのノードがあれば、線がその下に隠れるので左右を通す
export function verticalEdges(edges: Line[], boxes: Box[]): string[] {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const pairs = new Map<string, boolean>();
  const check = (source: string, target: string) => {
    const [s, t] = [byId.get(source), byId.get(target)];
    if (!s || !t || !isBelow(s, t)) return false;
    const [a, b] = [s.x + s.w / 2, t.x + t.w / 2];
    const [left, right] = [Math.min(a, b), Math.max(a, b)];
    return !boxes.some((o) => o !== s && o !== t && o.x < right && o.x + o.w > left && o.y + o.h > s.y + s.h && o.y < t.y);
  };
  return edges
    .filter((e) => !e.kind)
    .filter((e) => {
      const key = `${e.source}\n${e.target}`;
      if (!pairs.has(key)) pairs.set(key, check(e.source, e.target));
      return pairs.get(key);
    })
    .map((e) => e.id);
}
