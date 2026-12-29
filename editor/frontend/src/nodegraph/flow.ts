// ============================================================
//  ノードエディター: パスからパスへの流れ (通り抜ける〇、2026-12-23)
//
//  グラフの JSON では、パスは同じ名前のリソースを順に使い、だれの結果を受け取るかはパスの並びで決まる。
//  ノードの画面では、それを「〇から〇への線」で表す:
//    out:<番号>   出力 (書いた結果)
//    thru:<番号>  色 / 深度の出力の左の〇 (前の結果を受け取って重ねる。未接続なら消してから描く)
//    in:<番号>    入力。深度を調べるだけ (DSVRead) のものは、右の hold:<番号> から次へ渡せる
//
//    deriveFlow()  並び → 線 (links: 受け取る〇 → 渡す〇)
//    realize()     線 → 並びとリソース。通り抜けてつながる出力は、同じ 1 つのリソースに書く。
//                  読むパスは、次に書くパスより前に並べる。今の並びで足りていれば変えない
//    connectFlow() / cutFlow() / setDepthMode()  線の編集
//  保存する形は変わらない (エンジンは並びとリソースだけを見る)。
// ============================================================
import type { JsonObject, JsonValue } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';

export type FlowResult = { graph: JsonObject; label: string } | { error: string };

// 〇の名前: "out:1:GBuffer" (パスの名前は最後。: を含んでもよい)
export type PortKey = string;
export const portKey = (side: 'in' | 'out', index: number, pass: string): PortKey => `${side}:${index}:${pass}`;
export function parsePort(key: PortKey): { side: 'in' | 'out'; index: number; pass: string } {
  const m = /^(in|out):(\d+):([\s\S]*)$/.exec(key)!;
  return { side: m[1] as 'in' | 'out', index: Number(m[2]), pass: m[3] };
}

export interface Flow {
  links: Map<PortKey, PortKey>; // 受け取る〇 (入力 / 出力の左) → 渡す〇 (出力 / 深度を調べる入力)
  last: Map<string, PortKey>; // リソースに最後に書く〇
}

const nameOf = (p: JsonObject) => String(p.name ?? '');
const resOf = (r: JsonObject) => String(r.res ?? '');
const imported = (res: string) => res.startsWith('$');
const isTarget = (as: string) => as.startsWith('RTV') || as === 'DSV';
// 前の結果を受け取れる出力
export const canPassThrough = (as: string) => isTarget(as) || as === 'UAV';
const isDepth = (as: string) => as === 'DSV' || as === 'DSVRead';
const keeps = (r: JsonObject) => r.load === undefined || r.load === 'load' || r.load === 'auto';
// 同じ所 (mip / 配列) に重なるか
const overlaps = (a: JsonObject, b: JsonObject) =>
  (['mip', 'slice'] as const).every((k) => a[k] === undefined || b[k] === undefined || JSON.stringify(a[k]) === JSON.stringify(b[k]));

export function deriveFlow(graph: JsonObject): Flow {
  const links = new Map<PortKey, PortKey>();
  const last = new Map<string, PortKey>();
  const holders = new Map<string, { key: PortKey; ref: JsonObject }[]>();
  const holder = (r: JsonObject) => (holders.get(resOf(r)) ?? []).filter((h) => overlaps(h.ref, r)).pop()?.key;
  for (const p of passesOf(graph)) {
    const name = nameOf(p);
    const next: { key: PortKey; ref: JsonObject }[] = [];
    asArray(p.inputs).map(asObject).forEach((r, i) => {
      const from = resOf(r) ? holder(r) : undefined;
      if (!from) return;
      const key = portKey('in', i, name);
      links.set(key, from);
      if (r.as === 'DSVRead') next.push({ key, ref: r });
    });
    asArray(p.outputs).map(asObject).forEach((r, i) => {
      if (!resOf(r)) return;
      const key = portKey('out', i, name);
      const from = canPassThrough(String(r.as ?? '')) && keeps(r) ? holder(r) : undefined;
      if (from) links.set(key, from);
      next.push({ key, ref: r });
      last.set(resOf(r), key);
    });
    for (const h of next) holders.set(resOf(h.ref), [...(holders.get(resOf(h.ref)) ?? []), h]);
  }
  return { links, last };
}

// ---- 線をたどる ----
type Links = Map<PortKey, PortKey>;
const isOut = (key: PortKey) => key.startsWith('out:');
// 渡す〇の中身を書いた出力 (深度を調べるだけの入力は、受け取ったものをそのまま渡す)
function writerOf(links: Links, key: PortKey | undefined): PortKey | undefined {
  let k = key;
  for (let i = 0; k && !isOut(k) && i < 1000; ++i) k = links.get(k);
  return k;
}
function rootOf(links: Links, key: PortKey): PortKey {
  let k = key;
  for (let i = 0; i < 1000; ++i) {
    const w = writerOf(links, links.get(k));
    if (!w) break;
    k = w;
  }
  return k;
}
// key の結果に、次に重ねて書く出力
const nextWriter = (links: Links, key: PortKey) => [...links].find(([to, from]) => isOut(to) && writerOf(links, from) === key)?.[0];
function tailOf(links: Links, key: PortKey): PortKey {
  let k = key;
  for (let i = 0; i < 1000; ++i) {
    const n = nextWriter(links, k);
    if (!n) break;
    k = n;
  }
  return k;
}

function refAt(graph: JsonObject, key: PortKey): JsonObject | undefined {
  const { side, index, pass } = parsePort(key);
  const p = passesOf(graph).find((x) => nameOf(x) === pass);
  const v = asArray(p?.[side === 'in' ? 'inputs' : 'outputs'])[index];
  return v === undefined ? undefined : asObject(v);
}
const allPorts = (graph: JsonObject, side: 'in' | 'out') =>
  passesOf(graph).flatMap((p) => asArray(p[side === 'in' ? 'inputs' : 'outputs']).map((_, i) => portKey(side, i, nameOf(p))));

export function freshName(base: string, taken: (name: string) => boolean): string {
  if (!taken(base)) return base;
  for (let i = 2; ; ++i) if (!taken(`${base}${i}`)) return `${base}${i}`;
}

const NEW = '\0new'; // names の値: 相手がいなくても、新しいリソースを作る

// ---- 線 → 並びとリソース ----
// names: つながりの最初の出力 → 使うリソース。null = 今のリソースは使わない (相手がいれば新しく作り、いなければ未接続)
// typeOf: 出力のシェーダーの型 (新しく作るテクスチャのフォーマットに使う)
function realize(graph: JsonObject, links: Links, names: Map<PortKey, string | null>, typeOf: (key: PortKey) => string | undefined): JsonObject | string {
  const passes = passesOf(graph);
  const resources = { ...asObject(graph.resources) };
  const outs = allPorts(graph, 'out');
  const chains = new Map<PortKey, PortKey[]>(); // 最初の出力 → 続けて書く出力
  for (const k of outs) chains.set(rootOf(links, k), [...(chains.get(rootOf(links, k)) ?? []), k]);
  const readersOf = (chain: PortKey[]) => [...links].filter(([to, from]) => !isOut(to) && chain.includes(writerOf(links, from) ?? '')).map(([to]) => to);

  const create = (root: PortKey): string => {
    const ref = refAt(graph, root)!;
    const { pass } = parsePort(root);
    const depth = ref.as === 'DSV';
    const old = asObject(resources[resOf(ref)]);
    // 大きさは、同じパスのほかの出力に合わせる
    const beside = asArray(passes.find((p) => nameOf(p) === pass)?.outputs).map((r) => asObject(resources[resOf(asObject(r))])).find((r) => r.size !== undefined);
    const type = typeOf(root) ?? '';
    const format = ref.format ?? (depth ? 'D32_Float' : /^uint4/.test(type) ? 'R32G32B32A32_Uint' : /^uint2/.test(type) ? 'R32G32_Uint' : /^uint/.test(type) ? 'R32_Uint' : 'R16G16B16A16_Float');
    const desc = old.format !== undefined ? old : { format, size: beside?.size ?? { relative: 1 }, ...(depth ? { clear: { depth: 1 } } : {}) };
    const base = String(ref.name ?? '') || (depth ? 'depth' : 'color');
    const name = freshName(resOf(ref) && !imported(resOf(ref)) ? resOf(ref) : base, (n) => resources[n] !== undefined);
    resources[name] = desc as JsonValue;
    return name;
  };
  const resource = new Map<PortKey, string>(); // 最初の出力 → リソース
  for (const [root, chain] of chains) {
    const readers = readersOf(chain);
    let res = names.has(root) ? names.get(root)! : resOf(refAt(graph, root)!) || null;
    if (res && imported(res) && readers.some((r) => resOf(refAt(graph, r)!) !== res))
      return `画面へ直接つながる結果は、${[...new Set(readers.map((r) => parsePort(r).pass))].join('、')} からは読めません。画面への線を切ってからつないでください`;
    if (res === NEW || (res === null && (chain.length > 1 || readers.length > 0))) res = create(root);
    resource.set(root, res ?? '');
  }

  // 並び: 渡すパス → 受け取るパス、読むパス → 次に書くパス、同じリソースを使う別のつながりは元の順
  const order = (): string[] | null => {
    const index = new Map(passes.map((p, i) => [nameOf(p), i]));
    const after = new Map<string, Set<string>>(passes.map((p) => [nameOf(p), new Set<string>()]));
    let self = false;
    const add = (first: string, second: string, strict = false) => {
      if (first === second) self ||= strict;
      else if (index.has(first)) after.get(second)?.add(first);
    };
    for (const [to, from] of links) {
      const t = parsePort(to).pass;
      add(parsePort(from).pass, t, true);
      const w = writerOf(links, from);
      if (!w) continue;
      add(parsePort(w).pass, t, true);
      const n = nextWriter(links, w);
      if (n && n !== to) add(t, parsePort(n).pass);
    }
    const byRes = new Map<string, PortKey[]>();
    for (const [root, res] of resource) if (res) byRes.set(res, [...(byRes.get(res) ?? []), root]);
    for (const roots of byRes.values())
      for (let i = 1; i < roots.length; ++i) {
        const chain = chains.get(roots[i - 1])!;
        for (const k of [...chain, ...readersOf(chain)]) add(parsePort(k).pass, parsePort(roots[i]).pass);
      }
    for (const p of passes) for (const a of asArray(p.after)) add(String(a), nameOf(p));
    if (self) return null;
    const out: string[] = [];
    const rest = passes.map(nameOf);
    while (rest.length > 0) {
      const i = rest.findIndex((n) => [...after.get(n)!].every((a) => out.includes(a)));
      if (i < 0) return null;
      out.push(...rest.splice(i, 1));
    }
    return out;
  };
  let sorted = order();
  if (!sorted) {
    // 1 つのリソースを 2 つのつながりで使い回していると、並べられないことがある。先のほうを別のリソースにする
    const seen = new Set<string>();
    for (const root of [...resource.keys()].reverse()) {
      const res = resource.get(root)!;
      if (!res || imported(res)) continue;
      if (seen.has(res)) resource.set(root, create(root));
      seen.add(res);
    }
    sorted = order();
  }
  if (!sorted) return 'この線をつなぐと、処理の順番が輪になります (あとのノードの結果を、前のノードが受け取ることになる)';

  const setRes = (r: JsonObject, res: string): JsonObject => {
    if (resOf(r) === res) return r;
    const { res: _old, format, ...rest } = r;
    return res ? { ...rest, res } : { ...rest, ...(format !== undefined ? { format } : {}) };
  };
  const next = passes.map((p): JsonObject => {
    const name = nameOf(p);
    const inputs = asArray(p.inputs).map((v, i): JsonValue => {
      const w = writerOf(links, links.get(portKey('in', i, name)));
      return w ? setRes(asObject(v), resource.get(rootOf(links, w))!) : v;
    });
    const outputs = asArray(p.outputs).map((v, i): JsonValue => {
      const key = portKey('out', i, name);
      const ref = asObject(v);
      const as = String(ref.as ?? '');
      let r = setRes(ref, resource.get(rootOf(links, key))!);
      if (links.has(key) ? !keeps(r) : isTarget(as) && (r.load === undefined || r.load === 'load') && names.has(key)) {
        const { load: _load, ...rest } = r;
        r = isTarget(as) ? { ...rest, load: 'auto' } : rest;
      }
      return r;
    });
    return { ...p, ...(p.inputs ? { inputs } : {}), ...(p.outputs ? { outputs } : {}) };
  });
  const at = new Map(sorted.map((n, i) => [n, i]));
  next.sort((a, b) => at.get(nameOf(a))! - at.get(nameOf(b))!);
  return dropUnused(graph, { ...graph, resources, passes: next });
}

// パスが書いていたテクスチャで、編集のあとだれも使わなくなったものを消す (線の途中のリソースはノードに出ないため)
export function dropUnused(before: JsonObject, after: JsonObject): JsonObject {
  const used = (g: JsonObject, keys: string[]) =>
    new Set(passesOf(g).flatMap((p) => keys.flatMap((k) => asArray(p[k]).map((r) => resOf(asObject(r)).split('@')[0]))));
  const written = used(before, ['outputs']);
  const now = used(after, ['inputs', 'outputs']);
  const indirect = JSON.stringify(passesOf(after).map((p) => p.content ?? null));
  const resources = { ...asObject(after.resources) };
  let changed = false;
  for (const n of Object.keys(resources))
    if (written.has(n) && !now.has(n) && !indirect.includes(JSON.stringify(n))) {
      delete resources[n];
      changed = true;
    }
  return changed ? { ...after, resources } : after;
}

// ---- 編集 ----
export type TypeOf = (key: PortKey) => string | undefined;
const noType: TypeOf = () => undefined;

function sourcePort(graph: JsonObject, links: Links, pass: string, handle: string): PortKey | { error: string } {
  const m = /^(out|hold):(\d+)$/.exec(handle);
  if (!m) return { error: '先にノードの「出力 ＋」で〇を足してください' };
  const key = portKey(m[1] === 'out' ? 'out' : 'in', Number(m[2]), pass);
  if (!refAt(graph, key)) return { error: `${pass} にその〇はありません` };
  if (m[1] === 'hold' && !links.has(key)) return { error: `${pass} はまだ深度を受け取っていません。先に左の〇へつないでください` };
  return key;
}

// t をつながりから抜き、前後をつなぐ
function detach(links: Links, t: PortKey) {
  const prev = links.get(t);
  if (!prev) return;
  for (const [to, from] of [...links]) if (from === t) links.set(to, prev);
  links.delete(t);
}

// パス source の〇 → パス target の〇 (in / thru)
export function connectFlow(graph: JsonObject, source: string, sourceHandle: string, target: string, targetHandle: string, typeOf: TypeOf = noType): FlowResult {
  const links = new Map(deriveFlow(graph).links);
  const from = sourcePort(graph, links, source, sourceHandle);
  if (typeof from !== 'string') return from;
  const m = /^(in|thru):(\d+)$/.exec(targetHandle);
  if (!m) return { error: 'つなぐ先の〇がありません' };
  const to = portKey(m[1] === 'in' ? 'in' : 'out', Number(m[2]), target);
  const ref = refAt(graph, to);
  if (!ref) return { error: `${target} にその〇はありません` };
  if (source === target) return { error: '自分の結果を受け取ることはできません' };
  const writer = writerOf(links, from)!;
  const wref = refAt(graph, writer)!;
  const as = String(ref.as ?? '');
  const names = new Map<PortKey, string | null>();
  if ((isOut(to) || as === 'DSVRead') && isDepth(as) !== isDepth(String(wref.as ?? '')))
    return { error: '色の〇と深度の〇はつなげません' };

  if (isOut(to)) {
    const oldRoot = rootOf(links, to);
    const oldRes = resOf(refAt(graph, oldRoot)!);
    const hadPrev = links.has(to);
    const next = nextWriter(links, writer);
    links.set(to, from);
    // 輪: to の結果が from まで流れている
    for (let k: PortKey | undefined = from, i = 0; k; k = links.get(k)) if (k === to || ++i > 1000) return { error: 'この線をつなぐと、処理の順番が輪になります (あとのノードの結果を、前のノードが受け取ることになる)' };
    // 書く線は 1 本だけ。もう重ねているノードがあれば、そのあいだに入る
    if (next && next !== to) {
      links.delete(next);
      links.set(next, tailOf(links, to));
    }
    const root = rootOf(links, to);
    const res = resOf(refAt(graph, root)!);
    if (root !== oldRoot) {
      if (imported(oldRes) || !res) names.set(root, oldRes || null);
      // 画面へ出していたつながりから抜けたら、残りは画面から外れる (画面に出るのは抜けたほう)
      if (hadPrev && imported(oldRes)) names.set(oldRoot, null);
    }
  } else links.set(to, from);

  let g = realize(graph, links, names, typeOf);
  if (typeof g === 'string' && isOut(to) && !isDepth(as)) g = reorderDepth(graph, links, names, typeOf) ?? g;
  if (typeof g === 'string') {
    // 読むノードより前に、ほかのノードがもう書き足している (実体は 1 枚なので、途中の結果は残っていない)
    const tail = parsePort(tailOf(deriveFlow(graph).links, writer)).pass;
    if (!isOut(to) && tail !== parsePort(writer).pass && tail !== target)
      return { error: `${target} が動くときには、${tail} が ${source} の結果に書き足しています。${tail} の右の〇からつないでください` };
    return { error: g };
  }
  const both = readAndWritten(g);
  const bad = both.find((x) => !readAndWritten(graph).includes(x));
  if (bad) return { error: `${bad} は、同じ結果を読みながら重ねて書くことはできません` };
  return { graph: g, label: `${source} → ${target} (${String(ref.name ?? '') || as})` };
}

// 流れの先頭 (root のパスの出力 index) の前に、target の受け取る〇 (thru:<番号>) を入れて、そこから描き始める。
// 同じ流れの中にあれば、そこから抜いて先頭へ移す。別の流れなら、そこから後ろを連れてくる
export function connectHead(graph: JsonObject, rootPass: string, index: number, target: string, targetHandle: string, typeOf: TypeOf = noType): FlowResult {
  const links = new Map(deriveFlow(graph).links);
  const root = portKey('out', index, rootPass);
  const m = /^thru:(\d+)$/.exec(targetHandle);
  const to = m ? portKey('out', Number(m[1]), target) : '';
  const ref = to ? refAt(graph, to) : undefined;
  const head = refAt(graph, root);
  if (!ref || !head) return { error: 'つなぐ先の〇がありません' };
  if (to === root) return { error: `${target} はもう先頭です` };
  const as = String(ref.as ?? '');
  if (isDepth(as) !== isDepth(String(head.as ?? ''))) return { error: '色の〇と深度の〇はつなげません' };
  const names = new Map<PortKey, string | null>();
  const move = (first: PortKey, next: PortKey) => {
    if (rootOf(links, next) === first) {
      detach(links, next);
      links.set(first, next);
    } else {
      links.delete(next);
      links.set(first, tailOf(links, next));
    }
    names.set(next, resOf(refAt(graph, first)!) || null);
  };
  move(root, to);
  let g = realize(graph, links, names, typeOf);
  if (typeof g === 'string' && !isDepth(as)) g = reorderDepth(graph, links, names, typeOf) ?? g;
  if (typeof g === 'string') {
    // albedo と normal のように、同じノードを何本も並んで通る流れは、1 本だけでは順を変えられない。同じ View からの流れをそろえて移す
    for (const key of allPorts(graph, 'out')) {
      const first = rootOf(links, key);
      if (parsePort(key).pass === target && key !== to && first !== key && parsePort(first).pass === rootPass) move(first, key);
    }
    g = realize(graph, links, names, typeOf);
  }
  if (typeof g === 'string') return { error: g };
  const before = readAndWritten(graph);
  const bad = readAndWritten(g).find((x) => !before.includes(x));
  if (bad) return { error: `${bad} は、同じ結果を読みながら重ねて書くことはできません` };
  return { graph: g, label: `View → ${target} (${String(ref.name ?? '') || as})` };
}

// パスの〇 → パスの「＋ 入力」。つないだときのリソースと並びを先に決める (〇は、宣言を足したあとに res へつなぐ)。
// keep: シェーダーの宣言がいらないパス (Copy) は、その使い方で入力も足す
export function connectNewInput(graph: JsonObject, source: string, sourceHandle: string, target: string, typeOf: TypeOf = noType, keep?: string): { graph: JsonObject; res: string; label: string } | { error: string } {
  const index = asArray(passesOf(graph).find((p) => nameOf(p) === target)?.inputs).length;
  const setInputs = (g: JsonObject, f: (inputs: JsonValue[]) => JsonValue[]): JsonObject => ({
    ...g,
    passes: passesOf(g).map((p) => (nameOf(p) === target ? { ...p, inputs: f(asArray(p.inputs)) } : p)),
  });
  const r = connectFlow(setInputs(graph, (v) => [...v, { as: keep ?? 'SRV' }]), source, sourceHandle, target, `in:${index}`, typeOf);
  if ('error' in r) return r;
  const res = resOf(refAt(r.graph, portKey('in', index, target))!);
  return { graph: keep ? r.graph : setInputs(r.graph, (v) => v.slice(0, index)), res, label: r.label };
}

// シェーダーで読むテクスチャに、同じパスが書いている
function readAndWritten(graph: JsonObject): string[] {
  return passesOf(graph)
    .filter((p) => {
      const read = new Set(asArray(p.inputs).map(asObject).filter((r) => r.as === 'SRV').map((r) => `${resOf(r)}|${JSON.stringify(r.mip ?? null)}`));
      return asArray(p.outputs).map(asObject).some((r) => resOf(r) && read.has(`${resOf(r)}|${JSON.stringify(r.mip ?? null)}`));
    })
    .map(nameOf);
}

function withRef(graph: JsonObject, key: PortKey, f: (r: JsonObject) => JsonObject): JsonObject {
  const { side, index, pass } = parsePort(key);
  const list = side === 'in' ? 'inputs' : 'outputs';
  return { ...graph, passes: passesOf(graph).map((p) => (nameOf(p) === pass ? { ...p, [list]: asArray(p[list]).map((v, i) => (i === index ? f(asObject(v)) : v)) } : p)) };
}

// パスの出力 → リソースのノード ($backbuffer か、まだだれも書いていないテクスチャ)
export function connectToResource(graph: JsonObject, source: string, sourceHandle: string, res: string, typeOf: TypeOf = noType): FlowResult {
  const flow = deriveFlow(graph);
  const links = new Map(flow.links);
  const from = sourcePort(graph, links, source, sourceHandle);
  if (typeof from !== 'string') return from;
  const s = writerOf(links, from)!;
  const ref = refAt(graph, s)!;
  const as = String(ref.as ?? '');
  const root = rootOf(links, s);
  if (resOf(refAt(graph, root)!) === res) return { error: `${source} はもう ${res} につながっています` };
  if (imported(res) && isDepth(as)) return { error: '深度は画面へはつなげません' };
  const names = new Map<PortKey, string | null>();
  const last = flow.last.get(res);
  if (last && canPassThrough(as)) {
    // もう書いているノードがある: その最後に重ねる。ほかのつながりの途中にいれば、そこから抜ける
    detach(links, s);
    links.set(s, last);
  } else {
    // 初めて書く: つながりごと、このリソースに書く。読むパスがある結果を画面へ出すときは、このノードだけを移す
    const readers = [...links].some(([to, f]) => !isOut(to) && rootOf(links, writerOf(links, f)!) === root);
    if (imported(res) && readers && links.has(s)) {
      detach(links, s);
      names.set(s, res);
    } else names.set(root, res);
  }
  const g = realize(graph, links, names, typeOf);
  return typeof g === 'string' ? { error: g } : { graph: g, label: `${source} → ${res}` };
}

// 色の順を入れ替えると、同じノードを元の順で通る深度の線と食い違う。途中の深度を読むノードがないつながりなら、
// 深度を通る順も色に合わせる (比べて書くだけなので、どの順でも最後の深度は同じ)
function reorderDepth(graph: JsonObject, links: Links, names: Map<PortKey, string | null>, typeOf: TypeOf): JsonObject | null {
  const loose = new Map(links);
  const looseNames = new Map(names);
  const chains: { root: PortKey; members: PortKey[]; readers: PortKey[] }[] = [];
  for (const root of allPorts(graph, 'out')) {
    if (refAt(graph, root)!.as !== 'DSV' || links.has(root)) continue;
    const members = [root];
    for (let n = nextWriter(links, root); n && members.length < 1000; n = nextWriter(links, n)) members.push(n);
    const tail = members[members.length - 1];
    const readers = [...links].filter(([to, from]) => !members.includes(to) && members.includes(writerOf(links, from)!));
    if (members.length < 2 || readers.some(([, from]) => from !== tail)) continue;
    if (members.some((k) => links.has(k) && !isOut(links.get(k)!))) continue;
    chains.push({ root, members, readers: readers.map(([to]) => to) });
    for (const k of members) {
      loose.delete(k);
      looseNames.set(k, null);
    }
  }
  if (chains.length === 0) return null;
  const free = realize(graph, loose, looseNames, typeOf);
  if (typeof free === 'string') return null;
  const at = new Map(passesOf(free).map((p, i) => [nameOf(p), i]));
  const next = new Map(links);
  const nextNames = new Map(names);
  for (const c of chains) {
    const sorted = [...c.members].sort((a, b) => at.get(parsePort(a).pass)! - at.get(parsePort(b).pass)!);
    next.delete(sorted[0]);
    for (let i = 1; i < sorted.length; ++i) next.set(sorted[i], sorted[i - 1]);
    for (const r of c.readers) next.set(r, sorted[sorted.length - 1]);
    if (sorted[0] !== c.root) nextNames.set(sorted[0], resOf(refAt(graph, c.root)!) || null);
  }
  const g = realize(graph, next, nextNames, typeOf);
  return typeof g === 'string' ? null : g;
}

// 線を切る。ids: r:<パス>:<番号> (入力)、t:<パス>:<番号> (受け取る線)、w:<パス>:<番号> (画面への線)
export function cutFlow(graph: JsonObject, ids: string[], typeOf: TypeOf = noType): JsonObject {
  const links = new Map(deriveFlow(graph).links);
  const names = new Map<PortKey, string | null>();
  const open: PortKey[] = [];
  for (const id of ids) {
    const m = /^([rtw]):([\s\S]*):(\d+)$/.exec(id);
    if (!m) continue;
    const key = portKey(m[1] === 'r' ? 'in' : 'out', Number(m[3]), m[2]);
    if (!refAt(graph, key)) continue;
    if (m[1] === 'r') {
      // 深度を調べるだけのノードを抜くと、次のノードは前の深度を受け取る
      const prev = links.get(key);
      if (prev) for (const [to, from] of [...links]) if (from === key) links.set(to, prev);
      links.delete(key);
      open.push(key);
    } else if (m[1] === 't') {
      const root = rootOf(links, key);
      if (!links.has(key)) continue;
      // 手前の側はそのまま (先頭の View も動かない)。続きの側は、同じ形の新しいテクスチャに描き始める。
      // 画面へ出していたときは、画面に出るのは続きの側なので、手前の側が新しいテクスチャになる
      const res = names.get(root) ?? resOf(refAt(graph, root)!);
      if (imported(res)) {
        names.set(key, res);
        names.set(root, NEW);
      } else names.set(key, NEW);
      links.delete(key);
    } else names.set(rootOf(links, key), null);
  }
  const g = realize(graph, links, names, typeOf);
  if (typeof g === 'string') return graph;
  let out = g;
  for (const key of open)
    out = withRef(out, key, (r) => {
      const { res: _res, ...rest } = r;
      return rest;
    });
  return dropUnused(graph, out);
}

// 未接続の出力 (リソースがない) に、新しいテクスチャを作る
export function openTarget(graph: JsonObject, pass: string, index: number, typeOf: TypeOf = noType): JsonObject {
  const key = portKey('out', index, pass);
  const ref = refAt(graph, key);
  if (!ref || resOf(ref)) return graph;
  const g = realize(graph, new Map(deriveFlow(graph).links), new Map([[key, NEW]]), typeOf);
  return typeof g === 'string' ? graph : g;
}

// 流れの先頭 (前の結果を受け取らずに描き始める出力)
export interface FlowHead {
  pass: string;
  index: number;
  name: string;
  res: string;
}
export function flowHeads(graph: JsonObject): FlowHead[] {
  const { links } = deriveFlow(graph);
  return passesOf(graph).flatMap((p) =>
    asArray(p.outputs).map(asObject).flatMap((r, index) =>
      canPassThrough(String(r.as ?? '')) && resOf(r) && !links.has(portKey('out', index, nameOf(p))) ? [{ pass: nameOf(p), index, name: String(r.name ?? '') || resOf(r), res: resOf(r) }] : [],
    ),
  );
}

// 深度の使い方: 'write' = 比べて書く (DSV の出力)、'read' = 比べるだけ (DSVRead の入力)
export function setDepthMode(graph: JsonObject, pass: string, mode: 'read' | 'write'): FlowResult {
  const p = passesOf(graph).find((x) => nameOf(x) === pass);
  const [from, to] = mode === 'read' ? ['outputs', 'inputs'] : ['inputs', 'outputs'];
  const index = asArray(p?.[from]).findIndex((r) => asObject(r).as === (mode === 'read' ? 'DSV' : 'DSVRead'));
  if (!p || index < 0) return { error: `${pass} に深度の〇がありません` };
  if (mode === 'read' && !deriveFlow(graph).links.has(portKey('out', index, pass)))
    return { error: `${pass} は前の深度を受け取っていないので、比べるだけにはできません。先に左の〇へつないでください` };
  const { load: _load, as: _as, ...rest } = asObject(asArray(p[from])[index]);
  const ref: JsonObject = mode === 'read' ? { ...rest, as: 'DSVRead' } : { ...rest, as: 'DSV', load: 'auto' };
  const passes = passesOf(graph).map((x) => (x === p ? { ...x, [from]: asArray(x[from]).filter((_, i) => i !== index), [to]: [...asArray(x[to]), ref] } : x));
  return { graph: { ...graph, passes }, label: `${pass} の深度: ${mode === 'read' ? '比べるだけ (R)' : '比べて書く (R/W)'}` };
}
