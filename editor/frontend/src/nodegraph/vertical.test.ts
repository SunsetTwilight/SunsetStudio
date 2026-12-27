// ============================================================
//  ノードの上下の〇のテスト (Vitest)
// ============================================================
import { describe, expect, it } from 'vitest';
import { realEnd } from './groups';
import { plainHandle, verticalEdges, verticalHandle, verticalPorts, type Box } from './vertical';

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

  it('名前が入って高さが変わっても、向きが行き来しない', () => {
    const held = new Set(['A\nB']);
    const at = (y: number, h: number, on: boolean) => verticalEdges([line('A', 'B')], [box('A', 0, 0, 200, h), box('B', 0, y)], on ? held : undefined).length;
    expect(at(110, 100, false)).toBe(1);
    expect(at(110, 200, true)).toBe(1); // 伸びて重なっても上下のまま
    expect(at(110, 200, false)).toBe(0);
    expect(at(90, 200, true)).toBe(0); // 半分より上に入ったら左右
    expect(verticalEdges([line('A', 'B')], [box('A', 0, 0), box('B', 300, 130)], held)).toEqual([]);
  });

  it('縦の線がある側だけ左右の〇を隠し、横の線がある〇は残す', () => {
    const e = (id: string, source: string, sourceHandle: string, target: string, targetHandle: string) => ({ id, source, sourceHandle, target, targetHandle });
    const v = verticalPorts([e('1', 'A', 'out:0', 'B', 'thru:0'), e('2', 'A', 'out:0', 'C', 'in:0'), e('3', 'A', 'out:1', 'B', 'thru:1')], new Set(['1', '3']));
    expect(v.get('A')).toEqual({ in: false, out: true, beside: new Set(['out|out:0']) });
    expect(v.get('B')).toEqual({ in: true, out: false, beside: new Set() });
    expect(v.get('C')).toEqual({ in: false, out: false, beside: new Set(['in|in:0']) });
  });

  it('間にノードがあれば左右を通す。定数やメッシュの線は対象外', () => {
    const boxes = [box('A', 0, 0), box('B', 0, 130), box('C', 0, 260)];
    expect(verticalEdges([line('A', 'B'), line('B', 'C'), line('A', 'C'), line('A', 'B', 'const')].map((e, i) => ({ ...e, id: String(i) })), boxes)).toEqual(['0', '1']);
  });

  it('横に並べた View は、真上からずれていても上下でつなぐ', () => {
    const box = (id: string, x: number, y: number, w: number) => ({ id, x, y, w, h: 60 });
    const boxes = [box('view:a', -200, 0, 150), box('view:b', -36, 0, 150), box('pass:A', 0, 140, 260), box('pass:Q', -200, 140, 150)];
    const line = (id: string, source: string) => ({ id, source, target: 'pass:A' });
    expect(verticalEdges([line('1', 'view:a'), line('2', 'view:b')], boxes)).toEqual(['1', '2']);
    expect(verticalEdges([line('4', 'view:a')], [box('view:a', -260, 50, 150), boxes[2]])).toEqual([]); // 左上に少しだけ高いものは横から
    expect(verticalEdges([line('3', 'pass:Q')], [{ ...boxes[3], y: 0 }, boxes[2]])).toEqual([]);
  });
});
