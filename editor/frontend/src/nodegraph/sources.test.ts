import { describe, expect, it } from 'vitest';
import type { JsonObject, PortTypes } from '../bridge/protocol';
import { buildModel, removeEdges, removeNodes, renamePass } from './model';
import { addConstNode, addSamplerNode, connectSource, linkedSampler, setConstValue } from './sources';

const graph: JsonObject = {
  resources: {},
  passes: [{ name: 'Tone', type: 'Raster', constants: [{ source: 'frame', bind: { param: 0 } }, { source: 'zero', bind: { param: 1 } }] }],
};
const ports: PortTypes = {
  revision: 1,
  constants: { Params: [{ name: 'exposure', type: 'float', rows: 1, columns: 1, elements: 0 }] },
  passes: {
    Tone: {
      inputs: [], outputs: [], io: '', shared: [],
      constants: [{ index: 0, name: 'Frame', register: 'b1' }, { index: 1, name: 'Params', register: 'b2' }],
      samplers: [{ register: 's0', name: 'gSampler', comparison: false, filter: 'MinMagMipLinear', address: 'Wrap' }],
    },
  },
};
const sources = (g: JsonObject) => (g.passes as JsonObject[])[0].constants as JsonObject[];

function linked() {
  const c = addConstNode(graph, [0, 0], 'Params');
  const s = addSamplerNode(c.graph, [0, 0]);
  const a = connectSource(s.graph, 'const:Params', 'pass:Tone', 'const:1')!;
  return connectSource(a.graph, 'samp:sampler', 'pass:Tone', 'samp:s0')!.graph;
}

describe('定数とサンプラーのノード', () => {
  it('〇とノードと線を作る。frame は名札だけで、出すときだけノードになる', () => {
    const g = linked();
    const m = buildModel(g, ports);
    expect(m.edges.map((e) => e.id)).toEqual(['c:Tone:1', 's:Tone:s0']);
    expect(m.nodes.map((n) => n.id).sort()).toEqual(['const:Params', 'pass:Tone', 'res:$backbuffer', 'samp:sampler']);
    expect(buildModel(g, ports, true).edges.map((e) => e.source)).toContain('src:frame');
    const pass = m.nodes.find((n) => n.id === 'pass:Tone')!.data;
    expect(pass.kind === 'pass' && pass.constants.map((c) => c.name)).toEqual(['Frame', 'Params']);
  });
  it('種類の違う〇にはつながない', () => {
    const g = linked();
    expect(connectSource(g, 'const:Params', 'pass:Tone', 'samp:s0')).toBeNull();
    expect(connectSource(g, 'samp:sampler', 'pass:Tone', 'const:1')).toBeNull();
  });
  it('線を消すと未接続になる (〇は残る)', () => {
    const g = removeEdges(linked(), ['c:Tone:1', 's:Tone:s0']);
    expect(sources(g)[1]).toEqual({ source: 'zero', bind: { param: 1 } });
    expect(linkedSampler(g, 'Tone', 's0')).toBe('');
    expect(buildModel(g, ports).nodes).toHaveLength(4);
  });
  it('ノードを消すと、つないでいた〇は未接続になる', () => {
    const g = linked();
    sources(g)[1].source = 'const:Params@b2'; // エディターが番号を付ける
    const r = removeNodes(g, ['const:Params', 'samp:sampler']);
    expect(sources(r)[1].source).toBe('zero');
    expect(buildModel(r, ports).nodes.map((n) => n.id)).toEqual(['res:$backbuffer', 'pass:Tone']);
  });
  it('パスの名前を変えても、サンプラーのつながりは残る', () => {
    const g = renamePass(linked(), 'Tone', 'Grade') as JsonObject;
    expect(linkedSampler(g, 'Grade', 's0')).toBe('sampler');
  });
  it('値を変えても、ほかの値は残る', () => {
    const g = setConstValue(setConstValue(linked(), 'Params', 'a', 1), 'Params', 'b', [1, 2]);
    const node = buildModel(g, ports).nodes.find((n) => n.id === 'const:Params')!.data;
    expect(node.kind === 'const' && node.values).toEqual({ a: 1, b: [1, 2] });
  });
});
