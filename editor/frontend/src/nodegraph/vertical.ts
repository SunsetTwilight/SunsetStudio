// ============================================================
//  ノードの上下の〇 (2026-12-27)
//
//    色と深度の流れとリソースの〇は、左右のほかに、上 (受け取る) と下 (渡す) にも同じものを出す。id は左右の〇に ~v を付けたもの。
//    どちらから引いてもつながりは同じで、保存もしない。つなぐ処理に渡す前に plainHandle で左右の〇の名前に戻す (groups.ts の realEnd)
//    縦の線がある側では、上下の〇に名前を出し、左右の〇は横の線があるものだけを残す (verticalPorts)
//    線がどちらを通るかは、ノードの並びで決める (verticalEdges): 渡す側のすぐ下に受け取る側があれば上下、ほかは左右
// ============================================================
// w は名前で広がる前の幅 (広がった幅で決めると、向きが行き来しうる)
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

// 〇の名前の幅の見積もり (11px の文字)。長すぎる名前は途中で切る
export const labelWidth = (label: string) => Math.min(150, [...label].reduce((w, c) => w + (c.charCodeAt(0) > 0xff ? 11.5 : /[mwMW@%]/.test(c) ? 10 : /[A-Z0-9_]/.test(c) ? 7.5 : 6.3), 0));

const GAP = 4; // これより下に離れていれば「下にある」
const isView = (id: string) => id.startsWith('view:');
const VIEW_REACH = 3; // 流れの先頭の View は横に並べて置くので、真上からずれていても、縦の間のこの倍までは上下でつなぐ
const VIEW_GAP = 60; // そのときに要る縦の間
const OVERLAP = 0.35; // 横に重なる割合 (狭い方の幅に対して)

export const pairKey = (e: { source: string; target: string }) => `${e.source}\n${e.target}`;

// held: もう上下でつながっている。名前を中に出すとノードの高さが変わるので、渡す側の半分の高さに入るまでは上下のままにする
//       (そうしないと、伸びる → 重なる → 左右に戻る → 縮む、をくり返す)
function isBelow(s: Box, t: Box, held: boolean): boolean {
  const overlap = Math.min(s.x + s.w, t.x + t.w) - Math.max(s.x, t.x);
  const drop = t.y - (s.y + (held ? s.h / 2 : s.h));
  if (drop >= (held ? 0 : GAP) && overlap >= OVERLAP * Math.min(s.w, t.w)) return true;
  return isView(s.id) && drop >= VIEW_GAP && overlap >= -VIEW_REACH * drop;
}

// 上下の〇を通す線の id。間にほかのノードがあれば、線がその下に隠れるので左右を通す
export function verticalEdges(edges: Line[], boxes: Box[], held: ReadonlySet<string> = new Set()): string[] {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const pairs = new Map<string, boolean>();
  const check = ({ source, target }: Line) => {
    const on = held.has(pairKey({ source, target }));
    const [s, t] = [byId.get(source), byId.get(target)];
    if (!s || !t || !isBelow(s, t, on)) return false;
    const [a, b] = [s.x + s.w / 2, t.x + t.w / 2];
    const [left, right] = [Math.min(a, b), Math.max(a, b)];
    return !boxes.some((o) => o !== s && o !== t && !(isView(s.id) && isView(o.id)) && o.x < right && o.x + o.w > left && (on ? o.y > s.y + s.h / 2 : o.y + o.h > s.y + s.h) && o.y < t.y);
  };
  return edges
    .filter((e) => !e.kind)
    .filter((e) => {
      const key = pairKey(e);
      if (!pairs.has(key)) pairs.set(key, check(e));
      return pairs.get(key);
    })
    .map((e) => e.id);
}

// ノードごとの、縦の線がある側 (in = 上で受け取る、out = 下で渡す) と、横の線があるので左右に残す〇
export interface VerticalPorts {
  in: boolean;
  out: boolean;
  beside: Set<string>; // "in|<〇>" / "out|<〇>"
}
export function verticalPorts(edges: (Line & { sourceHandle: string; targetHandle: string })[], vertical: ReadonlySet<string>): Map<string, VerticalPorts> {
  const out = new Map<string, VerticalPorts>();
  const at = (id: string) => {
    let v = out.get(id);
    if (!v) out.set(id, (v = { in: false, out: false, beside: new Set() }));
    return v;
  };
  for (const e of edges) {
    if (vertical.has(e.id)) {
      at(e.source).out = true;
      at(e.target).in = true;
    } else {
      at(e.source).beside.add(`out|${e.sourceHandle}`);
      at(e.target).beside.add(`in|${e.targetHandle}`);
    }
  }
  return out;
}
