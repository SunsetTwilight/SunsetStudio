import { describe, expect, it } from 'vitest';
import { addPin, bodyOf, bringFuncs, BUILTIN, calledFuncs, expandFunction, funcsOf, funcText, makeFunction, parseFunc, prune, putFunc, registerFunc, removePin, repairPins, renameFunc, withBody, wouldRecurse, type Doc, type ShaderFunc } from './functions';
import { addTimeDecl, includesOf, parseDecls, parseVaryings } from './decls';
import { generate, graphPathFor, isEdited, isGenerated, toHandwritten, usesLights } from './generate';
import { addNode, canConnect, connect, copyNodes, IN, linkId, OUT, parseGraph, pasteNodes, removeItems, setValue, type ShaderGraph, type ShaderNode } from './graph';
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
const mesh: ShaderContext = { decls: parseDecls(IO), varyings: parseVaryings(VS), mesh: true, funcs: BUILTIN, lights: [{ id: 'directional', label: '平行光源', params: [{ name: 'color', type: 'float3' }, { name: 'intensity', type: 'float' }] }, { id: 'point', label: 'ポイント', params: [{ name: 'range', type: 'float' }] }] };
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

describe('関数', () => {
  const names = { typeOf: () => 'float3', inLabel: () => 'In', outLabel: () => 'Out', firstOut: () => 'v' };
  // gColor → sin → cos → color
  const chain = () => connect(connect(connect(build([{ kind: 'var', name: 'gColor' }, { kind: 'sin' }, { kind: 'cos' }]), ['n1', 'rgba'], ['n2', 'x']), ['n2', 'v'], ['n3', 'x']), ['n3', 'v'], [OUT, 'color']);
  const typeIn = (g: ShaderGraph) => (p: [string, string]) => generate(g, mesh).info[p[0]].outs.find((o) => o.id === p[1])!.type;
  const grouped = (): Doc => {
    const g = chain();
    const r = makeFunction(g, ['n2', 'n3'], 'Wave', { ...names, typeOf: typeIn(g) });
    return { root: { ...r.graph, funcs: { Wave: r.func } }, lib: BUILTIN };
  };

  it('まとめると、外の線が入力と出力になり、HLSL の関数になる', () => {
    const d = grouped();
    const f = d.root.funcs!.Wave;
    expect([f.inputs.map((p) => `${p.label}:${p.type}`), f.outputs.map((p) => p.label)]).toEqual([['In:float4'], ['Out']]);
    expect(f.links.map(linkId).sort()).toEqual(['in.p1>n2.x', 'n2.v>n3.x', 'n3.v>out.p1']);
    const { text, info } = generate(d.root, mesh);
    expect(text).toContain('Fn_Wave fn_Wave(PSIn i, float4 a_p1)');
    expect(text).toContain('const float4 n2 = sin(a_p1);');
    expect(text).toMatch(/const Fn_Wave n\d+ = fn_Wave\(i, /);
    expect(text).toMatch(/o\.color = n\d+\.p1;/);
    expect(Object.values(info).every((i) => i.used && !i.error)).toBe(true);
  });
  it('解くと、元のつながりに戻る', () => {
    const d = grouped();
    const call = d.root.nodes.find((n) => n.kind === 'func')!;
    const r = expandFunction(d.root, call.id, d.root.funcs!.Wave, () => 'float4');
    const kinds = new Map(r.graph.nodes.map((n) => [n.id, n.kind]));
    expect(r.graph.links.map((l) => `${kinds.get(l.from[0])}>${kinds.get(l.to[0])}`).sort()).toEqual(['cos>out', 'sin>cos', 'var>sin']);
    // 型が違えば Convert、つないでいなければ Number
    expect(expandFunction(d.root, call.id, d.root.funcs!.Wave, () => 'float').graph.nodes.some((n) => n.kind === 'convert' && n.type === 'float4')).toBe(true);
    const cut = { ...d.root, links: d.root.links.filter((l) => l.to[0] !== call.id) };
    expect(expandFunction(cut, call.id, d.root.funcs!.Wave, () => 'float').graph.nodes.find((n) => n.kind === 'number')?.values?.v).toEqual([0, 0, 0, 0]);
  });
  it('外へ出て戻る線があれば、まとめない', () => {
    expect(() => makeFunction(chain(), ['n1', 'n3'], 'Bad', names)).toThrow();
    expect(() => makeFunction(chain(), [OUT], 'Bad', names)).toThrow();
  });
  it('登録、名前の変更、使っていない関数の片付け', () => {
    const d = grouped();
    expect(() => registerFunc(d, 'Wave', 'toon')).toThrow(); // 大文字と小文字だけの違い
    const r = registerFunc(d, 'Wave', 'Ripple');
    expect([Object.keys(r.lib).sort(), Object.keys(r.root.funcs!)]).toEqual([['Ripple', 'Toon'], []]);
    expect(r.root.nodes.find((n) => n.kind === 'func')?.name).toBe('Ripple');
    expect(generate(r.root, { ...mesh, funcs: r.lib }).text).toContain('fn_Ripple(');
    expect(prune(r.root, r.lib).funcs).toBeUndefined();
    expect(Object.keys(prune(d.root, d.lib).funcs!)).toEqual(['Wave']);
    expect(prune({ ...d.root, nodes: [] }, d.lib).funcs).toBeUndefined();
    expect(() => renameFunc(d, 'Wave', 'Toon')).toThrow();
    // 中で使っている関数が登録されていなければ、登録できない
    const inner = makeFunction(bodyOf(d, [])!, [d.root.nodes.find((n) => n.kind === 'func')!.id], 'Outer', names);
    const nested: Doc = { lib: d.lib, root: { ...inner.graph, funcs: { ...d.root.funcs, Outer: inner.func } } };
    expect([...calledFuncs(nested.root.nodes, funcsOf(nested))]).toEqual(['Outer', 'Wave']);
    expect(() => registerFunc(nested, 'Outer', 'Outer')).toThrow();
    const { text } = generate(nested.root, mesh);
    expect(text.indexOf('struct Fn_Wave')).toBeLessThan(text.indexOf('struct Fn_Outer'));
    expect([wouldRecurse(['Wave'], 'Outer', funcsOf(nested)), wouldRecurse(['Outer'], 'Wave', funcsOf(nested))]).toEqual([true, false]);
  });
  it('〇を足す、消す。中のエラーは、呼ぶ側にも出す', () => {
    let f = addPin(addPin(grouped().root.funcs!.Wave, 'in'), 'out');
    expect([f.inputs.map((p) => p.id), f.outputs.map((p) => p.label)]).toEqual([['p1', 'p2'], ['Out', 'Out2']]);
    f = removePin(f, 'in', 'p1');
    expect(f.links.map(linkId)).not.toContain('in.p1>n2.x');
    const bad = { ...f, nodes: f.nodes.map((n) => (n.id === 'n2' ? { ...n, kind: 'var', name: 'gone' } : n)) };
    const d = putFunc(grouped(), bad);
    const r = generate(d.root, mesh);
    expect(r.info[d.root.nodes.find((n) => n.kind === 'func')!.id].error).toContain('gone');
  });
  it('〇をいくつ足しても、まとめても、id が重ならない', () => {
    let f = grouped().root.funcs!.Wave;
    for (let i = 0; i < 12; ++i) f = addPin(addPin(f, 'in'), 'out');
    f = addPin(removePin(f, 'in', 'p3'), 'in');
    for (const l of [f.inputs, f.outputs]) expect([new Set(l.map((p) => p.id)).size, new Set(l.map((p) => p.label)).size]).toEqual([l.length, l.length]);
    // 5 つの別々の値を受け取る
    let g = build([...Array.from({ length: 5 }, () => ({ kind: 'number', type: 'float' })), { kind: 'smoothstep' }, { kind: 'lerp' }]);
    for (const [a, b] of [[['n1', 'v'], ['n6', 'lo']], [['n2', 'v'], ['n6', 'hi']], [['n3', 'v'], ['n6', 'x']], [['n4', 'v'], ['n7', 'a']], [['n5', 'v'], ['n7', 'b']], [['n6', 'v'], ['n7', 't']], [['n7', 'v'], [OUT, 'color']]] as [[string, string], [string, string]][]) g = connect(g, a, b);
    const r = makeFunction(g, ['n6', 'n7'], 'Five', { ...names, typeOf: () => 'float' });
    expect(r.func.inputs.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(r.graph.links.filter((l) => l.to[0] === r.id).map(linkId).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `n${i}.v>${r.id}.p${i}`));
    expect(generate({ ...r.graph, funcs: { Five: r.func } }, mesh).text).toContain(`fn_Five(i, n1, n2, n3, n4, n5)`);

    // 前の版が作った形 (3 つ目からも p2) を直す
    const old = (id: string) => (/^p[345]$/.test(id) ? 'p2' : id);
    const bad: ShaderGraph = {
      ...r.graph,
      links: r.graph.links.map((l) => (l.to[0] === r.id ? { ...l, to: [r.id, old(l.to[1])] } : l)),
      funcs: { Five: { ...r.func, inputs: r.func.inputs.map((p) => ({ ...p, id: old(p.id) })), links: r.func.links.map((l) => (l.from[0] === IN ? { ...l, from: [IN, old(l.from[1])] } : l)) } },
    };
    const good = { ...r.graph, funcs: { Five: r.func } };
    expect(repairPins(bad)).toEqual(good);
    expect(repairPins(good)).toBe(good);
    // 線を消してあると対応が分からないので、〇だけを分ける
    const cut = repairPins({ ...bad, links: bad.links.filter((l) => l.from[0] !== 'n4') });
    expect(cut.funcs!.Five.inputs.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(cut.links.filter((l) => l.to[0] === r.id).map((l) => l.to[1]).sort()).toEqual(['p1', 'p2', 'p2', 'p2']);
  });
  it('Alpha Clip は、どこにもつながなくても書き、関数にまとめても効く', () => {
    let g = build([{ kind: 'texture', name: 'baseColorMap' }, { kind: 'clip' }]);
    g = connect(connect(g, ['n1', 'rgb'], [OUT, 'color']), ['n1', 'a'], ['n2', 'a']);
    const text = generate(g, mesh).text;
    expect(text).toContain('\tclip(n1.a - float(0.5));');
    expect(text.indexOf('clip(')).toBeLessThan(text.indexOf('o.color'));
    expect(generate(g, mesh).info.n2).toMatchObject({ used: true, outs: [] });
    // 色をそのままつないだら、アルファを使う
    expect(generate(connect(g, ['n1', 'rgba'], ['n2', 'a']), mesh).text).toContain('clip(n1.w - ');
    const r = makeFunction(g, ['n2'], 'Cut', { ...names, typeOf: () => 'float', firstOut: () => undefined });
    const made = generate({ ...r.graph, funcs: { Cut: r.func } }, mesh).text;
    expect(made).toContain('clip(a_p1 - float(0.5));');
    expect(made).toMatch(/fn_Cut\(i, n1\.a\)/);
  });
  it('自分を呼ぶ関数と、ない関数はエラーにして、止まらない', () => {
    const self: ShaderFunc = { ...BUILTIN.Toon, name: 'Self', nodes: [...BUILTIN.Toon.nodes, { id: 'n9', kind: 'func', name: 'Self', x: 0, y: 0 }], links: [{ from: ['n9', 'v'], to: [OUT, 'v'] }] };
    const use = (name: string) => connect(build([{ kind: 'func', name }]), ['n1', 'v'], [OUT, 'color']);
    expect(generate({ ...use('Self'), funcs: { Self: self } }, mesh).info.n1.error).toBeTruthy();
    expect(generate(use('Gone'), mesh).info.n1.error).toContain('Gone');
  });
  it('別のシェーダーへ貼ると、関数も持ち込む。中身が違えば名前を変える', () => {
    const d = grouped();
    const call = d.root.nodes.filter((n) => n.kind === 'func');
    const other: Doc = { root: build([]), lib: BUILTIN };
    const a = bringFuncs(other, call, funcsOf(d), false);
    expect([Object.keys(a.doc.root.funcs!), a.nodes[0].name]).toEqual([['Wave'], 'Wave']);
    const changed = putFunc(a.doc, addPin(a.doc.root.funcs!.Wave, 'in'));
    expect(bringFuncs(changed, call, funcsOf(d), false).nodes[0].name).toBe('Wave2');
    expect(Object.keys(bringFuncs(other, call, funcsOf(d), true).doc.lib).sort()).toEqual(['Toon', 'Wave']);
  });
  it('前の Toon ノードは、関数の Toon になる。直した Toon は登録した側に入る', () => {
    const old = { ...empty(), nodes: [...empty().nodes, { id: 'n1', kind: 'toon', x: 0, y: 0, values: { edge: [0.3] } }], links: [{ from: ['n1', 'v'], to: [OUT, 'color'] }] };
    const g = parseGraph(JSON.stringify(old));
    const r = generate(g, mesh);
    expect(r.text).toContain('fn_Toon(i, float(1), float(0.3), float(0.02), float(0.5))');
    expect(r.info.n1.error).toBeUndefined();
    const d: Doc = { root: g, lib: BUILTIN };
    const next = withBody(d, ['Toon'], setValue(bodyOf(d, ['Toon'])!, 'n1', 'b', [0.1]));
    expect(next.lib.Toon).not.toBe(BUILTIN.Toon);
    expect(next.root.funcs).toBeUndefined();
    expect(parseFunc(funcText(next.lib.Toon))).toEqual(next.lib.Toon);
    expect(() => parseFunc('{"version":1}')).toThrow();
    expect(bodyOf(d, ['Toon'])!.nodes.some((n) => n.id === IN)).toBe(true);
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
      if (m.node.kind !== 'clip') expect(r.info.n1.outs.length, m.label).toBeGreaterThan(0);
      if (m.node.kind !== 'time') expect(r.info.n1.error, m.label).toBeUndefined();
      for (const p of inputPins(g.nodes[1], mesh)) if (OPS[m.node.kind]) expect(p.def, m.label).toBeDefined();
    }
  });
});
