// ============================================================
//  シェーダーのノードのファイルと、宣言の読み込み
//
//    <名前>.graph.json  ノードの並びと線。これが元
//    <名前>.io.hlsli    入出力の宣言 (外のノードの〇と同じもの)
//    <名前>.ps.hlsl     ノードから作る HLSL
//
//    loadContext        宣言と、頂点シェーダーが渡す値を読む
//    createNodeShader   今のシェーダーの宣言を引き継いで、ノードで作るシェーダーを新しく作る (元のファイルは変えない)
//    openShaderNodes    シェーダーのタブから、ノードの画面を開く
// ============================================================
import { call } from '../bridge/client';
import { fileName } from '../state/assets';
import { addTimeDecl, includesOf, parseCbuffers, parseDecls, parseVaryings, stripComments } from './decls';
import { generate, graphPathFor, toHandwritten, usesLights } from './generate';
import { syncPorts } from '../state/portTypes';
import { graphText, parseGraph, type ShaderGraph } from './graph';
import { initialGraph } from './initial';
import type { ShaderContext } from './nodes';

export const readText = async (path: string) => (await call('asset.read', { path })).text;
export const writeText = (path: string, text: string, create = false) => call('asset.write', { path, text, ...(create ? { create } : {}) });

const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

// #include をたどって、読んだファイルを順に返す (あとのものほど外側)
async function readAll(path: string, seen: Set<string>): Promise<{ path: string; text: string }[]> {
  if (seen.has(path)) return [];
  seen.add(path);
  const text = await readText(path);
  const out: { path: string; text: string }[] = [];
  for (const inc of includesOf(text)) out.push(...(await readInclude(dirOf(path), inc, seen)));
  return [...out, { path, text }];
}
async function readInclude(dir: string, name: string, seen: Set<string>) {
  for (const p of new Set([dir + name, `shaders/${name}`]))
    try {
      return await readAll(p, seen);
    } catch {
      /* 次の場所を探す */
    }
  return [];
}

export interface LoadedContext {
  context: ShaderContext;
  frameFile: string; // cbuffer Frame を書いてあるファイル (なければ空)
}
export async function loadContext(g: ShaderGraph, mesh: boolean): Promise<LoadedContext> {
  const seen = new Set<string>();
  const list: { path: string; text: string }[] = [];
  for (const i of g.includes) list.push(...(await readInclude(dirOf(g.shader), i, seen)));
  if (g.io) list.push(...(await readAll(g.io, seen)));
  const vs = g.vs ? await readAll(g.vs, new Set()) : [];
  const join = (l: { text: string }[]) => l.map((x) => x.text).join('\n');
  const decls = parseDecls(join(list));
  // 頂点シェーダーも同じレイアウトを使うので、番号が重ならないように一緒に数える
  decls.cbuffers = [...decls.cbuffers, ...parseCbuffers(join(vs))];
  return {
    context: { decls, varyings: parseVaryings(join(vs)), mesh },
    frameFile: list.find((x) => /\bcbuffer\s+Frame\b/.test(stripComments(x.text)))?.path ?? '',
  };
}

// 時間の宣言を足す。書いたファイルを返す
export async function addTime(frameFile: string): Promise<string> {
  const next = frameFile ? addTimeDecl(await readText(frameFile)) : null;
  if (!next) throw new Error('cbuffer Frame に gTime を足せません (最後の変数が gViewportSize の cbuffer Frame が要ります)');
  await writeText(frameFile, next);
  return frameFile;
}

export async function compileText(g: ShaderGraph, text: string, profile?: string) {
  return call('shader.compile', { path: g.shader, text, stage: 'ps', entry: g.entry, profile });
}

export async function freeShaderName(base: string): Promise<string> {
  const files = new Set((await call('asset.list', { dir: '', extensions: ['.hlsl', '.hlsli', '.json'] })).files.map((f) => f.toLowerCase()));
  const taken = (n: string) => [`shaders/${n}.ps.hlsl`, `shaders/${n}.io.hlsli`, `shaders/${n}.graph.json`, `pipelines/${n}.json`].some((f) => files.has(f.toLowerCase()));
  let name = base;
  for (let i = 2; taken(name); ++i) name = `${base}${i}`;
  return name;
}

export interface NewNodeShader {
  pass: string;
  shader: string; // 今の PS
  io: string; // 今の入出力の宣言ファイル (分けていなければ空)
  vs: string;
  name: string;
  mesh: boolean;
  connect: (path: string) => Promise<void>; // パイプラインを複製して、パスを新しいシェーダーにつなぐ
}
export async function createNodeShader(o: NewNodeShader): Promise<string> {
  const usage = (await call('shader.usages', { path: o.shader })).usages.find((u) => u.stage === 'ps');
  const shader = `shaders/${o.name}.ps.hlsl`;
  const io = `shaders/${o.name}.io.hlsli`;
  // まず今のシェーダーを写してつなぎ、宣言を分ける。そのあとで、中身をノードから作ったものに替える
  let source = await readText(o.shader);
  if (o.io) {
    await writeText(io, await readText(o.io), true);
    source = source.split(`"${fileName(o.io)}"`).join(`"${fileName(io)}"`);
  }
  await writeText(shader, source, true);
  await o.connect(shader);
  if (!o.io) await call('pass.splitIo', { pass: o.pass });

  const head = {
    shader,
    io,
    vs: o.vs,
    entry: usage?.entry || 'main',
    includes: includesOf(await readText(shader)).filter((i) => i !== fileName(io)),
  };
  const empty: ShaderGraph = { version: 1, ...head, nodes: [], links: [] };
  const { context } = await loadContext(empty, o.mesh);
  if (!context.decls.outStruct) throw new Error(`${io} に出力 (SV_Target) の構造体がないので、ノードで作れません`);
  const g = initialGraph(head, context);
  const { text } = generate(g, context);
  const r = await compileText(g, text, usage?.profile || undefined);
  if (!r.ok) throw new Error(`ノードから作った HLSL をコンパイルできません: ${r.messages}`);
  await writeText(graphPathFor(shader), graphText(g), true);
  await writeText(shader, text);
  if (usesLights(text)) await syncPorts(); // ライトの定数をパイプラインとパスにつなぐ
  return shader;
}

export const loadGraphOf = async (shader: string) => parseGraph(await readText(graphPathFor(shader)));

export async function switchToHandwritten(shader: string): Promise<void> {
  await writeText(shader, toHandwritten(await readText(shader)));
}

// ほかのパネルから、パスのシェーダーのノードを開く (ノードエディターが受け取る)
let opener: ((pass: string) => void) | null = null;
export const setShaderOpener = (fn: typeof opener) => void (opener = fn);
export const openShaderNodes = (pass: string) => opener?.(pass);
