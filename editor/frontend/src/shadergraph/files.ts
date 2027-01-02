// ============================================================
//  シェーダーのノードのファイルと、宣言の読み込み
//
//    <名前>.graph.json  ノードの並びと線。これが元
//    <名前>.io.hlsli    入出力の宣言 (外のノードの〇と同じもの)
//    <名前>.ps.hlsl     ノードから作る HLSL
//
//    loadContext        宣言と、頂点シェーダーが渡す値を読む
//    createNodeShader   今のシェーダーの宣言を引き継いで、ノードで作るシェーダーを新しく作る (元のファイルは変えない)
//    loadFuncs          登録した関数 (shaders/functions/) を読む
//    rebuildUsers       登録した関数を直したとき、それを使うほかのシェーダーを作り直す
//    enableLights       ライトを使っていないシェーダーで、ライトを読めるようにする (外でライトをつないだとき)
//    openShaderNodes    シェーダーのタブから、ノードの画面を開く
// ============================================================
import { call } from '../bridge/client';
import { dirtyFiles, fileName } from '../state/assets';
import { addTimeDecl, includesOf, parseCbuffers, parseDecls, parseVaryings, stripComments } from './decls';
import { generate, graphPathFor, isEdited, isGenerated, lightsInclude, toHandwritten, usesLights } from './generate';
import { loadPortTypes, syncPorts } from '../state/portTypes';
import { BUILTIN, calledFuncs, FUNC_DIR, funcPath, parseFunc, repairPins, validFuncName, type FuncMap } from './functions';
import { addNode, graphText, parseGraph, type ShaderGraph } from './graph';
import { initialGraph } from './initial';
import { LIGHT_KINDS, type LightKind, type ShaderContext } from './nodes';
import { plain, tr } from '../i18n';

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

// ライトの種類と、cbuffer Lights に入る値 (generated/lights.hlsli の LightParams_<種類>)
async function lightKinds(): Promise<LightKind[]> {
  const { types } = await call('light.types');
  return types.filter((t) => !t.error).map((t) => ({ id: t.id, label: plain(t.label), params: t.params.map((p) => ({ name: p.name, type: p.type === 'color' ? 'float3' : p.type })) }));
}

export interface LoadedContext {
  context: ShaderContext;
  frameFile: string; // cbuffer Frame を書いてあるファイル (なければ空)
  badFuncs: string[]; // 読めなかった関数のファイル
}
// 登録した関数。名前はファイルの名前に合わせる。最初から入っている関数は、同じ名前のファイルがあればそちらを使う
async function loadFuncs(): Promise<{ funcs: FuncMap; bad: string[] }> {
  const funcs: FuncMap = { ...BUILTIN };
  const bad: string[] = [];
  const { files } = await call('asset.list', { dir: '', extensions: ['.func.json'] });
  await Promise.all(
    files.filter((f) => f.startsWith(`${FUNC_DIR}/`)).map(async (f) => {
      const name = fileName(f).replace(/\.func\.json$/i, '');
      try {
        if (!validFuncName(name) || f !== funcPath(name)) throw new Error(f);
        funcs[name] = { ...parseFunc(await readText(f)), name };
      } catch {
        bad.push(f);
      }
    }),
  );
  return { funcs: Object.fromEntries(Object.entries(funcs).sort(([a], [b]) => a.localeCompare(b))), bad };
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
  const { funcs, bad } = await loadFuncs();
  return {
    badFuncs: bad.sort(),
    context: { funcs, decls, varyings: parseVaryings(join(vs)), mesh, lights: await lightKinds() },
    frameFile: list.find((x) => /\bcbuffer\s+Frame\b/.test(stripComments(x.text)))?.path ?? '',
  };
}

// 時間の宣言を足す。書いたファイルを返す
export async function addTime(frameFile: string): Promise<string> {
  const next = frameFile ? addTimeDecl(await readText(frameFile)) : null;
  if (!next) throw new Error(tr('cannotAddTime'));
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
  toon?: boolean; // 最初の形をトゥーンにする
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
    mesh: o.mesh,
    entry: usage?.entry || 'main',
    includes: includesOf(await readText(shader)).filter((i) => i !== fileName(io)),
  };
  const empty: ShaderGraph = { version: 1, ...head, nodes: [], links: [] };
  const { context } = await loadContext(empty, o.mesh);
  if (!context.decls.outStruct) throw new Error(tr('noOutputStruct', io));
  const g = initialGraph(head, context, o.toon);
  const { text } = generate(g, context);
  const r = await compileText(g, text, usage?.profile || undefined);
  if (!r.ok) throw new Error(tr('nodeHlslCompileFailed', r.messages));
  await writeText(graphPathFor(shader), graphText(g), true);
  await writeText(shader, text);
  if (usesLights(text)) await syncPorts(); // ライトの定数をパイプラインとパスにつなぐ
  return shader;
}

// 登録した関数 names を使うシェーダーを、except のほかは全部作り直す。手で書き換えたものと、コンパイルできないものは変えずに failed に入れる
export async function rebuildUsers(names: Set<string>, except: string): Promise<{ done: number; failed: string[] }> {
  const { files } = await call('asset.list', { dir: '', extensions: ['.graph.json'] });
  let done = 0;
  const failed: string[] = [];
  let lib: FuncMap | null = null;
  for (const file of files) {
    let g: ShaderGraph;
    try {
      g = repairPins(parseGraph(await readText(file)));
    } catch {
      continue; // シェーダーのノードではない
    }
    if (g.shader === except || graphPathFor(g.shader) !== file) continue;
    lib ??= (await loadFuncs()).funcs;
    // シェーダーの中だけの同じ名前の関数があれば、そちらを使っている
    if (![...calledFuncs(g.nodes, { ...lib, ...g.funcs })].some((n) => names.has(n) && !g.funcs?.[n])) continue;
    try {
      const old = await readText(g.shader);
      if (!isGenerated(old)) continue; // 手書きに切り替えてある
      if (isEdited(old)) throw new Error(g.shader);
      const { text } = generate(g, (await loadContext(g, g.mesh ?? !/fullscreen/i.test(g.vs))).context);
      if (text === old.replace(/\r\n/g, '\n')) continue;
      if (!(await compileText(g, text)).ok) throw new Error(g.shader);
      await writeText(g.shader, text);
      if (usesLights(text) !== usesLights(old)) await syncPorts().then(loadPortTypes);
      ++done;
    } catch {
      failed.push(fileName(g.shader));
    }
  }
  return { done, failed };
}

// ノードで作ったシェーダーには、つないだライト (種類 type) の Light ノードを足し、手書きなら #include を足す。どちらも、中で使うまで絵は変わらない。
// 返すのは、このあとにすることの説明
export async function enableLights(shader: string, vs: string, mesh: boolean, pass: string, type: string): Promise<string> {
  if (dirtyFiles.has(shader)) throw new Error(tr('saveFirst', fileName(shader)));
  const text = await readText(shader);
  const usage = (await call('shader.usages', { path: shader })).usages.find((u) => u.stage === 'ps');
  const write = async (g: ShaderGraph, next: string) => {
    const r = await compileText(g, next, usage?.profile || undefined);
    if (!r.ok) throw new Error(tr('compileFailedReason', r.messages));
    await writeText(shader, next);
    await syncPorts();
    await loadPortTypes();
  };
  if (isGenerated(text)) {
    if (isEdited(text)) throw new Error(tr('lightsHandEdited', fileName(shader)));
    let g = await loadGraphOf(shader);
    if (!g.nodes.some((n) => LIGHT_KINDS.includes(n.kind)))
      g = addNode(g, { kind: 'light', name: type, x: Math.min(...g.nodes.map((n) => n.x)), y: Math.max(...g.nodes.map((n) => n.y)) + 180 }).graph;
    const { context } = await loadContext(g, mesh);
    await write(g, generate(g, context).text);
    await writeText(graphPathFor(shader), graphText(g));
    return tr('lightsNodeAdded', pass);
  }
  const g: ShaderGraph = { version: 1, shader, io: '', vs, entry: usage?.entry || 'main', includes: includesOf(text), nodes: [], links: [] };
  const { context } = await loadContext(g, mesh);
  context.decls.cbuffers.push(...parseCbuffers(text));
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const last = lines.reduce((at, l, i) => (/^\s*#\s*include\b/.test(l) ? i : at), -1);
  lines.splice(last + 1, 0, ...(usesLights(text) ? [] : lightsInclude(context, shader)));
  await write(g, lines.join(nl));
  return tr('lightsIncludeAdded', fileName(shader));
}

export const loadGraphOf = async (shader: string) => repairPins(parseGraph(await readText(graphPathFor(shader))));

export async function switchToHandwritten(shader: string): Promise<void> {
  await writeText(shader, toHandwritten(await readText(shader)));
}

// ほかのパネルから、パスのシェーダーのノードを開く (ノードエディターが受け取る)
let opener: ((pass: string) => void) | null = null;
export const setShaderOpener = (fn: typeof opener) => void (opener = fn);
export const openShaderNodes = (pass: string) => opener?.(pass);
