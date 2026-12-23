import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { blendModeOf, withBlendMode, type BlendMode } from './blend';

const desc: JsonObject = {
  blendState: { independentBlendEnable: false, renderTarget: [{ blendEnable: false, srcBlend: 'One', destBlend: 'Zero', renderTargetWriteMask: ['All'] }, { blendEnable: false }] },
  depthStencilState: { depthEnable: true, depthWriteMask: 'All' },
};

describe('重ね方 (ブレンド)', () => {
  it('選んだ形になり、読み直すと同じ形に見える。ほかの設定は残す', () => {
    expect(blendModeOf(desc)).toBe('replace');
    for (const mode of ['alpha', 'add', 'multiply', 'replace'] as BlendMode[]) {
      const next = withBlendMode(desc, mode, false);
      expect(blendModeOf(next)).toBe(mode);
      const rt = (next.blendState as JsonObject).renderTarget as JsonObject[];
      expect(rt).toHaveLength(2);
      expect(rt[0].renderTargetWriteMask).toEqual(['All']);
      expect(next.depthStencilState).toBeUndefined();
    }
  });
  it('メッシュを描くパスは、上書き以外なら深度を書かない', () => {
    expect(withBlendMode(desc, 'alpha', true).depthStencilState).toEqual({ depthWriteMask: 'Zero' });
    expect(withBlendMode(desc, 'replace', true).depthStencilState).toEqual({ depthWriteMask: 'All' });
    expect(withBlendMode({ ...desc, depthStencilState: { depthEnable: false } }, 'alpha', true).depthStencilState).toBeUndefined();
  });
  it('知らない組み合わせはカスタム', () => {
    expect(blendModeOf({ blendState: { renderTarget: [{ blendEnable: true, srcBlend: 'Zero' }] } })).toBe('custom');
    expect(blendModeOf({ blendState: { independentBlendEnable: true, renderTarget: [] } })).toBe('custom');
  });
});
