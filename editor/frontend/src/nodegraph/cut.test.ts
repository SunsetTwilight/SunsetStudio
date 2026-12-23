import { describe, expect, it } from 'vitest';
import { polylinesCross, segmentsCross } from './cut';

const p = (x: number, y: number) => ({ x, y });

describe('線を切る', () => {
  it('交わる線だけを見つける', () => {
    expect(segmentsCross(p(0, 0), p(10, 10), p(0, 10), p(10, 0))).toBe(true);
    expect(segmentsCross(p(0, 0), p(10, 0), p(0, 5), p(10, 5))).toBe(false);
    expect(segmentsCross(p(0, 0), p(4, 4), p(0, 10), p(10, 0))).toBe(false); // 手前で止まる
  });
  it('曲がった線どうしでも、どこか 1 か所で交われば見つける', () => {
    expect(polylinesCross([p(0, 0), p(5, 0), p(5, 10)], [p(0, 5), p(3, 5), p(10, 6)])).toBe(true);
    expect(polylinesCross([p(0, 0), p(5, 0), p(5, 4)], [p(0, 5), p(3, 5), p(10, 6)])).toBe(false);
    expect(polylinesCross([p(5, 5)], [p(0, 5), p(10, 5)])).toBe(false); // 動かしていない
  });
});
