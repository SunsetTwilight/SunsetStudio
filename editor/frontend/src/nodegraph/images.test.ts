import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../bridge/protocol';
import { imageOf, setResourceImage } from './images';
import { buildModel, removeNodes, renameResource } from './model';

const graph: JsonObject = {
  resources: { tex: { format: 'R16G16B16A16_Float', size: { relative: 0.5 } } },
  passes: [
    { name: 'A', type: 'Raster', outputs: [{ name: 'color', res: 'tex', as: 'RTV0' }] },
    { name: 'B', type: 'Raster', inputs: [{ name: 'gTex', res: 'tex', as: 'SRV', mip: 0, bind: { param: 0 } }] },
  ],
};
const node = (g: JsonObject, id: string) => buildModel(g).nodes.find((n) => n.id === id)!.data;

describe('リソースに画像を指定する', () => {
  const g = setResourceImage(graph, 'tex', { asset: 'abc', srgb: true });
  it('読む線は残り、書く線は外れる', () => {
    expect(asRes(g)).toEqual({ kind: 'imported' });
    expect((g.passes as JsonObject[])[0].outputs).toEqual([{ name: 'color', as: 'RTV0' }]);
    expect((g.passes as JsonObject[])[1].inputs).toEqual([{ name: 'gTex', res: 'tex', as: 'SRV', bind: { param: 0 } }]);
    expect(node(g, 'res:tex')).toMatchObject({ resKind: 'image', canPick: true, image: { asset: 'abc', srgb: true } });
  });
  it('別の画像に変えてから外しても、最初のフォーマットと大きさに戻る', () => {
    const other = setResourceImage(g, 'tex', { asset: 'def', srgb: false });
    expect(imageOf(other, 'tex')).toEqual({ asset: 'def', srgb: false });
    const back = setResourceImage(other, 'tex', null);
    expect(asRes(back)).toEqual({ format: 'R16G16B16A16_Float', size: { relative: 0.5 } });
    expect((back.passes as JsonObject[])[1].inputs).toEqual([{ name: 'gTex', as: 'SRV', bind: { param: 0 } }]); // 読む線も外れる
    expect(imageOf(back, 'tex')).toBeUndefined();
  });
  it('名前を変えても、ノードを消しても、画像の情報がついてくる', () => {
    const r = renameResource(g, 'tex', 'noise') as JsonObject;
    expect(imageOf(r, 'noise')?.asset).toBe('abc');
    expect(imageOf(r, 'tex')).toBeUndefined();
    expect(imageOf(removeNodes(g, ['res:tex']), 'tex')).toBeUndefined();
  });
  it('パスが書いているテクスチャは線で表し、ノードに出さない', () => {
    expect(buildModel(graph).nodes.map((n) => n.id)).not.toContain('res:tex');
  });
});
function asRes(g: JsonObject) {
  return (g.resources as JsonObject).tex;
}
