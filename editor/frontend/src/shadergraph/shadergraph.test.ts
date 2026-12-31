import { describe, expect, it } from 'vitest';
import { addTimeDecl, includesOf, parseDecls, parseVaryings } from './decls';
import { generate, graphPathFor, isEdited, isGenerated, toHandwritten, usesLights } from './generate';
import { addNode, canConnect, connect, copyNodes, linkId, OUT, parseGraph, pasteNodes, removeItems, setValue, type ShaderGraph, type ShaderNode } from './graph';
import { initialGraph } from './initial';
import { inputPins, menuItems, OPS, type ShaderContext } from './nodes';
import { convert } from './types';

const FRAME = `cbuffer Object : register(b0) // 物体
{
	float4x4 gWorld;
	float4   gColor;   // 色; {}
	uint4    gLightMask;
};
cbuffer Frame : register(b1)
{
	float4x4 gViewProj;
	float4x4 gInvViewProj;
	float4   gCameraPos;
	float4   gLightDir;
	float4   gViewportSize;
};
`;
const IO = `${FRAME}
cbuffer Params : register(b2) { float4 baseColor; float alphaCutoff; float4 list[4]; };
Texture2D baseColorMap : register(t0);
Texture2D<uint> ids : register(t1);
TextureCube sky : register(t2);
SamplerState gSampler : register(s0);
SamplerComparisonState cmp : register(s1);
struct PSOut { float4 color : SV_Target0; };
`;
const VS = `struct VSIn { float3 pos : POSITION; };
struct VSOut { float4 pos : SV_Position; float3 normal : NORMAL; nointerpolation float2 uv : TEXCOORD0; };
VSOut main(VSIn v) { VSOut o; return o; }`;
const mesh: ShaderContext = { decls: parseDecls(IO), varyings: parseVaryings(VS), mesh: true, lights: [{ id: 'directional', label: '平行光源', params: [{ name: 'color', type: 'float3' }, { name: 'intensity', type: 'float' }] }, { id: 'point', label: 'ポイント', params: [{ name: 'range', type: 'float' }] }] };
const head = { shader: 'shaders/a.ps.hlsl', io: 'shaders/a.io.hlsli', vs: 'shaders/a.vs.hlsl', entry: 'main', includes: ['common.hlsli'] };
const empty = (): ShaderGraph => ({ version: 1, ...head, nodes: [{ id: OUT, kind: 'out', x: 0, y: 0 }], links: [] });
const build = (list: Omit<ShaderNode, 'id' | 'x' | 'y'>[]) => list.reduce((g, n) => addNode(g, { ...n, x: 0, y: 0 }).graph, empty());
const lineOf = (text: string, id: string) => text.split('\n').find((l) => l.includes(` ${id} = `))?.trim().replace(/ {3}\/\/.*$/, '');

describe('宣言を読む', () => {
  it('テクスチャ、サンプラー、定数、出力', () => {
    const d = mesh.decls;
    expect(d.textures).toEqual([{ name: 'baseColorMap', type: 'float4' }, { name: 'ids', type: 'uint' }]);
    expect(d.samplers).toEqual(['gSampler']);
    expect(d.vars.map((v) => `${v.cbuffer}.${v.name}:${v.type}`)).toEqual(['Object.gColor:float4', 'Object.gLightMask:uint4', 'Frame.gCameraPos:float4', 'Frame.gLightDir:float4', 'Frame.gViewportSize:float4', 'Params.baseColor:float4', 'Params.alphaCutoff:float']);
    expect(d.matrices).toEqual(['gWorld', 'gViewProj', 'gInvViewProj']);
    expect([d.outStruct, d.outputs]).toEqual(['PSOut', [{ name: 'color', type: 'float4' }]]);
  });
  it('頂点からの値と #include', () => {
    expect(mesh.varyings.map((v) => `${v.modifier}|${v.type} ${v.name}:${v.semantic}`)).toEqual(['|float4 pos:SV_Position', '|float3 normal:NORMAL', 'nointerpolation|float2 uv:TEXCOORD0']);
    expect(includesOf('#include "a.hlsli"\n// #include "b.hlsli"\n')).toEqual(['a.hlsli']);
  });
  it('時間の宣言を足す。CRLF のままにし、並びが違えば足さない', () => {
    expect(parseDecls(addTimeDecl(FRAME)!).vars.at(-1)?.name).toBe('gTime');
    expect(addTimeDecl(FRAME.replace(/\n/g, '\r\n'))).not.toMatch(/[^\r]\n/);
    expect(addTimeDecl(addTimeDecl(FRAME)!)).toBeNull();
    expect(addTimeDecl('cbuffer Frame { float4 a; };')).toBeNull();
  });
});

describe('型の変換', () => {
  it('成分を足す、捨てる、広げる', () => {
    expect(convert('a', 'float3', 'float3')).toBe('a');
    expect(convert('a', 'float4', 'float3')).toBe('a.xyz');
    expect(convert('a', 'float3', 'float4')).toBe('float4(a, 1)');
    expect(convert('a', 'float2', 'float4')).toBe('float4(a, 0, 1)');
    expect(convert('a', 'float', 'float3')).toBe('(float3)a');
    expect(convert('a', 'float', 'float4', true)).toBe('float4(a, a, a, 1)');
    expect(convert('a', 'uint4', 'float2')).toBe('float2(a.xy)');
    expect(convert('a', 'float', 'uint')).toBe('uint(a)');
  });
});

describe('HLSL を作る', () => {
  it('大きさは小さいほうに合わせ、スカラーは広げる。使わないノードは書かない', () => {
    let g = build([{ kind: 'var', name: 'gColor' }, { kind: 'varying', name: 'normal' }, { kind: 'mul' }, { kind: 'number', type: 'float', values: { v: [2] } }, { kind: 'add' }, { kind: 'sin' }]);
    g = connect(g, ['n1', 'rgba'], ['n3', 'a']);
    g = connect(g, ['n2', 'v'], ['n3', 'b']);
    g = connect(g, ['n3', 'v'], ['n5', 'a']);
    g = connect(g, ['n4', 'v'], ['n5', 'b']);
    g = connect(g, ['n5', 'v'], [OUT, 'color']);
    const r = generate(g, mesh);
    expect(lineOf(r.text, 'n3')).toBe('const float3 n3 = n1.xyz * n2;');
    expect(lineOf(r.text, 'n5')).toBe('const float3 n5 = n3 + (float3)n4;');
    expect(lineOf(r.text, 'n2')).toBe('const float3 n2 = normalize(i.normal);');
    expect(r.text).toContain('o.color = float4(n5, 1);');
    expect(r.text).not.toContain('n6');
    expect([r.info.n5.used, r.info.n6.used, r.inTypes['n3.a']]).toEqual([true, false, 'float4']);
    // 前の行で宣言したものだけを使う
    expect(r.text.indexOf(' n3 =')).toBeLessThan(r.text.indexOf(' n5 ='));
  });
  it('つないでいない〇は、書いた値を使う', () => {
    let g = connect(build([{ kind: 'var', name: 'gColor' }, { kind: 'pow' }]), ['n1', 'rgb'], ['n2', 'a']);
    g = connect(setValue(g, 'n2', 'b', [3.5]), ['n2', 'v'], [OUT, 'color']);
    expect(lineOf(generate(g, mesh).text, 'n2')).toBe('const float3 n2 = pow(max(n1.rgb, 0), (float3)float(3.5));');
  });
  it('テクスチャ: メッシュは UV、全画面は同じ画素、整数はいちばん近い画素', () => {
    const g = connect(build([{ kind: 'texture', name: 'baseColorMap' }]), ['n1', 'rgba'], [OUT, 'color']);
    expect(lineOf(generate(g, mesh).text, 'n1')).toContain('baseColorMap.Sample(gSampler, i.uv)');
    expect(lineOf(generate(g, { ...mesh, mesh: false }).text, 'n1')).toContain('baseColorMap.Load(int3(i.pos.xy, 0))');
    const u = generate(connect(build([{ kind: 'texture', name: 'ids' }]), ['n1', 'rgba'], [OUT, 'color']), mesh);
    expect(u.text).toContain('ids.GetDimensions(');
    expect(u.text).toContain('o.color = float4(n1, n1, n1, 1);');
  });
  it('分ける / まとめる / 変換', () => {
    let g = build([{ kind: 'var', name: 'gLightMask' }, { kind: 'split' }, { kind: 'combine', type: 'float3', values: { z: [0.5] } }, { kind: 'convert', type: 'float' }]);
    g = connect(g, ['n1', 'rgba'], ['n2', 'x']);
    g = connect(g, ['n2', 'y'], ['n3', 'x']);
    g = connect(g, ['n3', 'v'], ['n4', 'x']);
    g = connect(g, ['n4', 'v'], [OUT, 'color']);
    const r = generate(g, mesh);
    expect(r.info.n2.outs.map((o) => `${o.id}:${o.type}`)).toEqual(['x:uint', 'y:uint', 'z:uint', 'w:uint']);
    expect(lineOf(r.text, 'n3')).toBe('const float3 n3 = float3(float(n2.y), 0, 0.5);');
    expect(lineOf(r.text, 'n4')).toBe('const float n4 = n3.x;');
  });
  it('宣言のないものは 0 にしてエラーを出す。なくなった出力の線は残す', () => {
    let g = connect(build([{ kind: 'var', name: 'gone' }]), ['n1', 'rgba'], [OUT, 'color']);
    g = connect(g, ['n1', 'rgba'], [OUT, 'old']);
    const r = generate(g, mesh);
    expect(r.info.n1.error).toContain('gone');
    expect(lineOf(r.text, 'n1')).toBe('const float4 n1 = (float4)0;');
    expect(r.lostOutputs).toEqual(['old']);
  });
  it('印: 手で書き換えたら分かり、手書きに切り替えると印が消える', () => {
    const { text } = generate(initialGraph(head, mesh), mesh);
    expect([isGenerated(text), isEdited(text), isEdited(text.replace(/\n/g, '\r\n'))]).toEqual([true, false, false]);
    expect(isEdited(text.replace('return o;', 'return o; '))).toBe(true);
    const hand = toHandwritten(text);
    expect(isGenerated(hand)).toBe(false);
    expect(hand.startsWith('#include "common.hlsli"\n#include "a.io.hlsli"')).toBe(true);
    expect(graphPathFor('shaders/a.ps.hlsl')).toBe('shaders/a.graph.json');
  });
});

describe('光', () => {
  const lit = (kind: string, out: string, c: ShaderContext) => generate(connect(build([{ kind }]), ['n1', out], [OUT, 'color']), c);
  const world: ShaderContext = { ...mesh, varyings: [...mesh.varyings, { name: 'worldPos', type: 'float3', semantic: 'TEXCOORD1', modifier: '' }] };
  it('Lighting: ノードがあるときだけ lights.hlsli を読む。b2 が使われていれば空いた番号にする', () => {
    const r = lit('lighting', 'diffuse', world);
    expect(lineOf(r.text, 'n1')).toBe('const NodeLighting n1 = nodeLighting(i.worldPos, i.normal, float(0.5), gLightMask.x);');
    expect(r.text).toContain('o.color = float4(n1.diffuse, 1);');
    expect(r.text).toMatch(/#define LIGHTS_REGISTER b3 .*\n#include "generated\/lights.hlsli"/);
    expect(r.info.n1.error).toBeUndefined();
    expect(usesLights(r.text)).toBe(true);
    const free = { ...world, decls: { ...world.decls, cbuffers: [{ name: 'Frame', reg: 1 }, { name: 'Lights', reg: 2 }] } };
    expect(lit('lighting', 'specular', free).text).not.toContain('LIGHTS_REGISTER');
    // つないでいなくても読む (外でライトをつなげるように)。計算は書かない
    const idle = generate(build([{ kind: 'lighting' }]), world).text;
    expect(usesLights(idle)).toBe(true);
    expect(idle).not.toContain('nodeLighting(');
    expect(usesLights(generate(build([{ kind: 'color' }]), world).text)).toBe(false);
  });
  it('もとのシェーダーの #include は重ねない。フォルダの中なら ../ でたどる', () => {
    const g = connect({ ...build([{ kind: 'mainLight' }]), shader: 'shaders/sub/a.ps.hlsl', includes: ['generated/lights.hlsli'] }, ['n1', 'color'], [OUT, 'color']);
    expect(generate(g, world).text.match(/#include "[^"]*lights.hlsli"/g)).toEqual(['#include "../generated/lights.hlsli"']);
  });
  it('全画面: 法線と位置は G-Buffer から取り、なければ知らせる', () => {
    const c: ShaderContext = { ...mesh, mesh: false, varyings: mesh.varyings.slice(0, 1) };
    expect(lit('lighting', 'diffuse', c).info.n1.error).toContain('法線');
    // 深度のテクスチャがあれば、位置はそこから求める
    const d = { ...c, decls: { ...c.decls, textures: [{ name: 'gDepth', type: 'float' }] } };
    expect(lineOf(lit('lighting', 'diffuse', d).text, 'n1')).toContain('nodeLighting(worldPosition(float4(i.pos.xy, gDepth.Load(int3(i.pos.xy, 0)), 1)), ');
    const gb = { ...d, decls: { ...d.decls, textures: [...d.decls.textures, { name: 'gNormal', type: 'float4' }] } };
    expect(lineOf(lit('lighting', 'diffuse', gb).text, 'n1')).toContain(', (gNormal.Load(int3(i.pos.xy, 0)).xyz * 2 - 1), ');
    expect(lit('lighting', 'diffuse', gb).info.n1.error).toBeUndefined();
    // 全画面のパスには物体がないので、gLightMask (b0) は読まない
    expect(lit('mainLight', 'color', d).text).not.toContain('gLightMask');
    const k = { ...d, decls: { ...d.decls, textures: [...d.decls.textures, { name: 'gLightMaskTex', type: 'uint' }] } };
    expect(lineOf(lit('mainLight', 'color', k).text, 'n1')).toBe('const NodeMainLight n1 = nodeMainLight(gLightMaskTex.Load(int3(i.pos.xy, 0)));');
    expect(menuItems(c).some((m) => m.label === 'World Position')).toBe(false);
    expect(menuItems(d).some((m) => m.label === 'World Position')).toBe(true);
  });
  it('Lighting に入力の〇はない。前からの線は、切るまで使う', () => {
    expect(inputPins({ id: 'n1', kind: 'lighting', x: 0, y: 0 }, world)).toEqual([]);
    let g = connect(build([{ kind: 'lighting' }, { kind: 'color' }]), ['n1', 'diffuse'], [OUT, 'color']);
    g = connect(g, ['n2', 'rgb'], ['n1', 'normal']);
    expect(lineOf(generate(g, world).text, 'n1')).toContain('nodeLighting(i.worldPos, n2.rgb, ');
  });
  it('Light: cbuffer の値をそのまま出す。種類ごとの値と、何番目か', () => {
    let g = connect(build([{ kind: 'light', name: 'point', values: { index: [2] } }]), ['n1', 'params.range'], [OUT, 'color']);
    const r = generate(g, world);
    expect(lineOf(r.text, 'n1')).toBe('const NodeLight_point n1 = nodeLight_point(1, gLightMask.x);');
    expect(r.info.n1.outs.map((o) => o.label)).toEqual(['position', 'direction', 'range']);
    expect(r.text).toContain('n1.params.range');
    expect(r.text).toContain('r.params    = unpackLight_point(gLights[k]);');
    expect(r.text).not.toContain('nodeLight_directional');
    expect(r.text).not.toContain('nodeLighting');
    expect(usesLights(generate(build([{ kind: 'light', name: 'point' }]), world).text)).toBe(true); // つないでいなくても読む
    g = connect(build([{ kind: 'light', name: 'gone' }]), ['n1', 'direction'], [OUT, 'color']);
    expect(generate(g, world).info.n1.error).toContain('gone');
    const labels = menuItems(world).map((m) => m.label);
    expect(labels).toContain('Light (directional)');
    expect(labels.some((l) => l === 'Lighting' || l === 'Main Light')).toBe(false);
  });
  it('最初の形: 平行光源の値から照らす。トゥーンは 2 段に分ける', () => {
    for (const toon of [false, true]) {
      const r = generate(initialGraph(head, world, toon), world);
      expect(r.text).toContain('nodeLight_directional(0, gLightMask.x)');
      expect(r.text.includes('smoothstep(')).toBe(toon);
      expect(/n\d+\.params\.intensity/.test(r.text)).toBe(!toon);
      expect(Object.values(r.info).every((i) => i.used && !i.error)).toBe(true);
    }
    const flat: ShaderContext = { ...world, varyings: world.varyings.filter((v) => v.name !== 'normal') };
    expect(() => initialGraph(head, flat, true)).toThrow();
  });
});

describe('編集', () => {
  it('入力の〇は 1 本だけ。輪は作らない', () => {
    let g = build([{ kind: 'sin' }, { kind: 'cos' }, { kind: 'number' }]);
    g = connect(g, ['n1', 'v'], ['n2', 'x']);
    expect(canConnect(g, 'n2', 'n1')).toBe(false);
    expect(connect(g, ['n2', 'v'], ['n1', 'x'])).toBe(g);
    g = connect(g, ['n3', 'v'], ['n2', 'x']);
    expect(g.links.map(linkId)).toEqual(['n3.v>n2.x']);
  });
  it('削除 (出力は消えない)、コピーと貼り付け、保存', () => {
    let g = build([{ kind: 'sin' }, { kind: 'cos' }]);
    g = connect(connect(g, ['n1', 'v'], ['n2', 'x']), ['n2', 'v'], [OUT, 'color']);
    const p = pasteNodes(g, copyNodes(g, ['n1', 'n2', OUT])!, [100, 50]);
    expect(p.ids).toEqual(['n3', 'n4']);
    expect(p.graph.links.map(linkId)).toContain('n3.v>n4.x');
    expect(p.graph.links).toHaveLength(3);
    const d = removeItems(p.graph, ['n1', OUT], ['n3.v>n4.x']);
    expect([d.nodes.map((n) => n.id), d.links.map(linkId)]).toEqual([[OUT, 'n2', 'n3', 'n4'], ['n2.v>out.color']]);
    expect(parseGraph(JSON.stringify(d))).toEqual(d);
    expect(() => parseGraph('{}')).toThrow();
  });
});

describe('最初の形と一覧', () => {
  it('描画ノード: 色 × 明るさ。すべての〇が使える', () => {
    const r = generate(initialGraph(head, mesh), mesh);
    expect(Object.values(r.info).every((i) => i.used && !i.error)).toBe(true);
    expect(r.text).toContain('gLightDir');
    expect(r.text).toContain('baseColorMap.Sample');
  });
  it('G-Buffer: 色、法線、マスクを別々に出す', () => {
    const c: ShaderContext = { ...mesh, decls: { ...parseDecls(FRAME), outStruct: 'MRT', outputs: [{ name: 'albedo', type: 'float4' }, { name: 'normal', type: 'float4' }, { name: 'mask', type: 'uint' }] } };
    const { text } = generate(initialGraph(head, c), c);
    expect(text).toMatch(/o\.mask = n\d+\.x;/);
    expect(text).toMatch(/o\.normal = float4\(n\d+, 1\);/);
    expect(text).toMatch(/o\.albedo = n\d+;/);
  });
  it('一覧のどのノードも、作って HLSL にできる', () => {
    for (const m of menuItems(mesh)) {
      const g = build([m.node]);
      const r = generate(g, mesh);
      expect(r.info.n1.outs.length, m.label).toBeGreaterThan(0);
      if (m.node.kind !== 'time') expect(r.info.n1.error, m.label).toBeUndefined();
      for (const p of inputPins(g.nodes[1], mesh)) if (OPS[m.node.kind]) expect(p.def, m.label).toBeDefined();
    }
  });
});
