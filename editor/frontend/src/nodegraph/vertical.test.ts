// ============================================================
//  ノードの上下の〇のテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import { realEnd } from './groups';
import { plainHandle, verticalEdges, verticalHandle, type Box } from './vertical';

const box = (id: string, x: number, y: number, w = 200, h = 100): Box => ({ id, x, y, w, h });
const line = (source: string, target: string, kind?: string) => ({ id: `${source}>${target}`, source, target, kind });

describe('ノードの上下の〇', () => {
  it('つなぐときは、左右の〇と同じ名前に戻る', () => {
    expect(plainHandle(verticalHandle('thru:0'))).toBe('thru:0');
    expect(realEnd('pass:A', verticalHandle('out:1'))).toEqual({ node: 'pass:A', handle: 'out:1' });
    expect(realEnd('group:x', verticalHandle('pass:A|out:1'))).toEqual({ node: 'pass:A', handle: 'out:1' });
    expect(realEnd('mesh:a', 'slot:髪')).toEqual({ node: 'mesh:a', handle: 'slot:髪' });
  });

  it('すぐ下にあれば上下、横や上なら左右', () => {
    const at = (b: Box) => verticalEdges([line('A', 'B')], [box('A', 0, 0), b]).length;
    expect(at(box('B', 20, 130))).toBe(1);
    expect(at(box('B', 300, 130))).toBe(0); // 横に重ならない
    expect(at(box('B', 150, 130))).toBe(0); // 少ししか重ならない
    expect(at(box('B', 20, 60))).toBe(0); // 縦に重なっている
    expect(at(box('B', 20, -130))).toBe(0); // 上にある
  });

  it('間にノードがあれば左右を通す。定数やメッシュの線は対象外', () => {
    const boxes = [box('A', 0, 0), box('B', 0, 130), box('C', 0, 260)];
    expect(verticalEdges([line('A', 'B'), line('B', 'C'), line('A', 'C'), line('A', 'B', 'const')].map((e, i) => ({ ...e, id: String(i) })), boxes)).toEqual(['0', '1']);
  });
});
