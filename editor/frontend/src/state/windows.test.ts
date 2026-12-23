import { describe, expect, it, vi } from 'vitest';

// Node で動かすので、窓の代わりに EventTarget を使う
const main = new EventTarget();
vi.stubGlobal('window', main);
const { listenAll, trackPopout } = await import('./windows');

describe('すべての窓で通知を受ける', () => {
  it('あとから開いた窓でも受け、閉じるか外したら受けない', () => {
    const fn = vi.fn();
    const stop = listenAll('keydown', fn);
    const pop = new EventTarget();
    trackPopout(pop as unknown as Window);
    pop.dispatchEvent(new Event('keydown'));
    expect(fn).toHaveBeenCalledTimes(0); // 読み込みの前
    pop.dispatchEvent(new Event('load'));
    pop.dispatchEvent(new Event('load')); // 2 回来ても 1 回だけ付ける
    pop.dispatchEvent(new Event('keydown'));
    main.dispatchEvent(new Event('keydown'));
    expect(fn).toHaveBeenCalledTimes(2);
    const late = vi.fn();
    const stopLate = listenAll('keydown', late); // 窓を開いたあとに付けたもの
    pop.dispatchEvent(new Event('keydown'));
    expect(late).toHaveBeenCalledTimes(1);
    stop();
    stopLate();
    pop.dispatchEvent(new Event('keydown'));
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
