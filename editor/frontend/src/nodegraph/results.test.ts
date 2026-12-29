import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { followGroup, groupTargets, resultLabel } from './results';

const pass = (name: string, outputs: JsonObject[]): JsonObject => ({ name, type: 'Raster', pipeline: 'p.json', outputs });
const color = { res: 'color', as: 'RTV0' };
const depth = { res: 'depth', as: 'DSV' };
const graph: JsonObject = {
  resources: { color: { format: 'R16G16B16A16_Float' }, depth: { format: 'D32_Float' } },
  passes: [pass('A', [depth, color]), pass('B', [color, depth]), pass('C', [color, { res: '$backbuffer', as: 'RTV1' }])],
  editor: { groups: { Face: ['pass:A', 'pass:B', 'res:x'], Rest: ['pass:C'] } },
};

describe('途中の時点の結果', () => {
  it('グループは、中のパスが最後に書いた時点を、画面、色、深度の順に出す', () => {
    expect(groupTargets(graph, ['pass:A', 'pass:B']).map((t) => [t.resource, t.after])).toEqual([['color', 'B'], ['depth', 'B']]);
    expect(groupTargets(graph, ['pass:C']).map((t) => t.resource)).toEqual(['$backbuffer', 'color']);
    expect(groupTargets(graph, ['res:color'])).toEqual([]);
    const off = { ...graph, passes: (graph.passes as JsonObject[]).map((p) => (p.name === 'B' ? { ...p, enabled: false } : p)) };
    expect(groupTargets(off, ['pass:A', 'pass:B'])[0].after).toBe('A');
  });

  it('グループの中身が変わったら時点を合わせる', () => {
    expect(followGroup(graph, { resource: 'color', after: 'B', group: 'Face' })).toBeNull();
    expect(followGroup(graph, { resource: 'color', after: 'A', group: 'Face' })).toEqual({ resource: 'color', after: 'B', group: 'Face' });
    expect(followGroup(graph, { resource: 'color', after: 'B', group: 'None' })).toEqual({ resource: 'color', after: 'B', group: '' });
    expect(followGroup(graph, { resource: 'color', after: 'X', group: '' })).toEqual({ resource: 'color', after: '', group: '' });
    expect(followGroup(graph, { resource: 'color', after: '', group: '' })).toBeNull();
  });

  it('表示の名前', () => {
    expect(resultLabel({ resource: 'color' })).toBe('color');
    expect(resultLabel({ resource: '$backbuffer', after: 'C', group: 'Rest' })).toBe('画面 (Rest の時点)');
  });
});
