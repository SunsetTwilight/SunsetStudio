// ============================================================
//  ノードエディター: ノードのコピーと貼り付け (2026-12-23)
//
//    copyNodes()   パス / リソース / 自作の定数 / サンプラー / 深度の設定 / 重ね方を、グラフから抜き出す (メッシュと $ のリソースは対象外)
//    pasteNodes()  重ならない名前を付けて加える。つながりは次のとおり
//      コピーした中どうし  コピー先どうしでつなぐ
//      外からの入力        元と同じ相手につなぐ (貼り付け先になければ未接続)
//      外への出力          未接続にする (元のパスの結果を消さないように)。重ねて描く出力 (load) は同じ相手に残す
//      描画ノード          レイヤーをコピー先の名前にする (メッシュが 2 重に描かれないように。メッシュは線でつなぐ)
//      グループ            中のノードをすべてコピーし、貼り付けた先でも新しいグループにする
//    パイプラインとシェーダーのファイルは、元のパスと同じものを使う
// ============================================================
import type { JsonObject, JsonValue } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';
import { connected, disconnected, parseNodeId, passId, resId, savedPositions, withPositions, type XY } from './model';
import { constId, parseSourceId, samplerId } from './sources';
import { stateId, stateKindOf } from './states';
import { deriveFlow, parsePort } from './flow';
import { clonePorts, groupId, parseGroupId, readGroups, uniqueGroupName, withGroups, type Groups } from './groups';
import { readMeshPorts, withMeshPorts, type MeshPorts } from './meshPorts';
import { msg } from '../i18n';

export interface NodeClip {
  passes: JsonObject[]; // グラフの順
  resources: JsonObject;
  images: JsonObject;
  constants: JsonObject;
  samplers: JsonObject;
  samplerLinks: JsonObject;
  depths: JsonObject;
  blends: JsonObject;
  stateLinks: JsonObject;
  positions: Record<string, XY>;
  groups: Groups;
  meshPorts: MeshPorts;
  count: number; // 見えているノードの数 (グループは 1 つと数える)
}

// エンジン側で意味の決まっているレイヤー (影とグリッド)。名前を変えると描かれなくなる
const FIXED_LAYERS = new Set(['Shadow', 'Grid']);

// 前の内容に重ねて描く出力か。load の既定は load で、グラフの JSON では省かれる
const loads = (ref: JsonObject) => /^(RTV|DSV)/.test(String(ref.as ?? '')) && (ref.load === undefined || ref.load === 'load');
// auto は、メッシュを描くパスか、前のパスが同じ相手に書いているとき
const drawsOver = (g: JsonObject, pass: JsonObject, ref: JsonObject) => {
  if (loads(ref)) return true;
  if (ref.load !== 'auto') return false;
  if (asObject(pass.content).drawList) return true;
  const list = passesOf(g);
  return list.slice(0, list.findIndex((p) => p.name === pass.name)).some((p) => asArray(p.outputs).some((o) => asObject(o).res === ref.res));
};

const own = (o: JsonObject, key: string) => Object.prototype.hasOwnProperty.call(o, key);
const pick = (o: JsonObject, names: string[]): JsonObject => Object.fromEntries(names.filter((n) => own(o, n)).map((n) => [n, o[n]]));

export function copyNodes(g: JsonObject, picked: string[], shown: Record<string, XY>): NodeClip | null {
  const all = readGroups(g);
  const groups: Groups = Object.fromEntries(picked.map(parseGroupId).filter((n): n is string => n !== null && !!all[n]).map((n) => [n, all[n]]));
  const ids = [...new Set([...picked, ...Object.values(groups).flat()])];
  const editor = asObject(g.editor);
  const names = (kind: 'pass' | 'resource') => ids.map(parseNodeId).filter((n) => n?.kind === kind).map((n) => n!.name);
  const sources = (kind: 'const' | 'sampler' | 'depth' | 'blend') => ids.map(parseSourceId).filter((n) => n?.kind === kind).map((n) => n!.name);
  const passNames = new Set(names('pass'));
  // パスが書くリソースはノードに出ない。最初に書くパスと、それを受け取るパスを一緒にコピーしたら、間のリソースもコピーする
  const flow = deriveFlow(g);
  const between = new Set<string>();
  for (const [to, from] of flow.links) {
    const [t, f] = [parsePort(to), parsePort(from)];
    if (!passNames.has(t.pass) || !passNames.has(f.pass)) continue;
    const p = passesOf(g).find((x) => x.name === f.pass);
    const res = String(asObject(asArray(p?.[f.side === 'out' ? 'outputs' : 'inputs'])[f.index]).res ?? '');
    const first = passesOf(g).find((x) => asArray(x.outputs).some((o) => asObject(o).res === res));
    if (passNames.has(String(first?.name))) between.add(res);
  }
  const resources = pick(asObject(g.resources), [...new Set([...names('resource'), ...between])].filter((n) => !n.startsWith('$')));
  const clip = {
    passes: passesOf(g).filter((p) => passNames.has(String(p.name))),
    resources,
    images: pick(asObject(editor.images), Object.keys(resources)),
    constants: pick(asObject(editor.constants), sources('const')),
    samplers: pick(asObject(editor.samplers), sources('sampler')),
    samplerLinks: pick(asObject(editor.samplerLinks), [...passNames]),
    depths: pick(asObject(editor.depths), sources('depth')),
    blends: pick(asObject(editor.blends), sources('blend')),
    stateLinks: pick(asObject(editor.stateLinks), [...passNames]),
  };
  const copied = [
    ...clip.passes.map((p) => passId(String(p.name))),
    ...Object.keys(resources).filter((n) => !between.has(n)).map(resId),
    ...Object.keys(clip.constants).map(constId),
    ...Object.keys(clip.samplers).map(samplerId),
    ...Object.keys(clip.depths).map((n) => stateId('depth', n)),
    ...Object.keys(clip.blends).map((n) => stateId('blend', n)),
  ];
  if (copied.length === 0) return null;
  const saved = savedPositions(g);
  const positions = Object.fromEntries([...copied, ...Object.keys(groups).map(groupId)].map((id) => [id, shown[id] ?? saved[id] ?? [0, 0]] as [string, XY]));
  const kept = Object.fromEntries(Object.entries(groups).map(([n, m]) => [n, m.filter((id) => copied.includes(id))]));
  const hidden = new Set(Object.values(kept).flat());
  return { ...clip, positions, groups: kept, meshPorts: readMeshPorts(g, kept), count: copied.filter((id) => !hidden.has(id)).length + Object.keys(kept).length };
}

// Blur → Blur2、Blur2 → Blur3
export function nextName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const m = /^(.*?)(\d*)$/.exec(name)!;
  const base = m[1] || `${name}_`;
  for (let i = m[1] && m[2] ? Number(m[2]) + 1 : 2; ; ++i) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

function renames(names: string[], existing: Iterable<string>): Map<string, string> {
  const taken = new Set(existing);
  const out = new Map<string, string>();
  for (const n of names) {
    const to = nextName(n, taken);
    taken.add(to);
    out.set(n, to);
  }
  return out;
}
const renamed = (o: JsonObject, map: Map<string, string>): JsonObject => Object.fromEntries(Object.entries(o).map(([k, v]) => [map.get(k) ?? k, v]));

// at: 'offset' = 元の位置から少しずらす、座標 = まとまりの左上をそこに置く
export function pasteNodes(g: JsonObject, clip: NodeClip, at: XY | { offset: number }, keepGroups = true): { graph: JsonObject; ids: string[]; label: string; passes: { from: string; to: string }[] } {
  const editor = asObject(g.editor);
  const resNow = asObject(g.resources);
  const passNow = passesOf(g);
  const passMap = renames(clip.passes.map((p) => String(p.name)), passNow.map((p) => String(p.name)));
  const resMap = renames(Object.keys(clip.resources), Object.keys(resNow));
  const constMap = renames(Object.keys(clip.constants), Object.keys(asObject(editor.constants)));
  const samplerMap = renames(Object.keys(clip.samplers), Object.keys(asObject(editor.samplers)));
  const stateMap = { depth: renames(Object.keys(clip.depths), Object.keys(asObject(editor.depths))), blend: renames(Object.keys(clip.blends), Object.keys(asObject(editor.blends))) };

  // コピーしたリソースのうち、貼り付け先で中身があるもの (画像か、一緒にコピーしたパスが書くもの)。
  // ほかは誰も書いていないので読めない。読む側は元のリソースのままにする
  const filled = new Set(Object.keys(clip.resources).filter((r) => clip.images[r] !== undefined || asObject(clip.resources[r]).kind === 'imported'));
  for (const p of clip.passes) for (const o of asArray(p.outputs).map(asObject)) if (resMap.has(String(o.res ?? ''))) filled.add(String(o.res));

  const exists = (name: string) => name.startsWith('$') || own(resNow, name);
  const target = (name: string): string | null => (filled.has(name) ? resMap.get(name)! : exists(name) ? name : null);
  const targetRef = (full: string): string | null => {
    const [base, suffix] = full.split('@'); // name@prev = 前フレームの内容
    const to = target(base);
    return to === null ? null : suffix ? `${to}@${suffix}` : to;
  };
  const written = new Set<string>(); // コピー先のリソースで、ここまでのパスが書いたもの
  const passes = clip.passes.map((p) => {
    const name = passMap.get(String(p.name))!;
    const inputs = asArray(p.inputs).map((v): JsonValue => {
      const ref = asObject(v);
      if (!ref.res) return v;
      const to = targetRef(String(ref.res));
      return to === null ? disconnected(ref) : connected(ref, to);
    });
    const outputs = asArray(p.outputs).map((v): JsonValue => {
      const ref = asObject(v);
      const res = String(ref.res ?? '');
      if (!res) return v;
      if (resMap.has(res)) {
        const first = !written.has(res);
        written.add(res);
        // 先に書くパスをコピーしていなければ、重ねる相手がないのでクリアから始める
        return { ...connected(ref, resMap.get(res)!), ...(first && loads(ref) ? { load: 'clear' } : {}) };
      }
      if (drawsOver(g, p, ref) && exists(res)) return v;
      return { ...disconnected(ref), ...(loads(ref) ? { load: 'clear' } : {}) };
    });
    const constants = asArray(p.constants).map((v): JsonValue => {
      const c = asObject(v);
      const m = /^const:(.*?)(@b\d+)?$/.exec(String(c.source ?? ''));
      if (!m) return v;
      const to = constMap.get(m[1]) ?? (own(asObject(editor.constants), m[1]) ? m[1] : null);
      return { ...c, source: to === null ? 'zero' : `const:${to}${m[2] ?? ''}` };
    });
    const content = { ...asObject(p.content) };
    const draw = asObject(content.drawList);
    if (typeof draw.layer === 'string' && !FIXED_LAYERS.has(draw.layer)) content.drawList = { ...draw, layer: name };
    for (const key of ['drawIndirect', 'dispatchIndirect']) {
      if (!content[key]) continue;
      const ind = { ...asObject(content[key]) };
      for (const k of ['args', 'count']) if (typeof ind[k] === 'string') ind[k] = target(ind[k] as string) ?? ind[k];
      content[key] = ind;
    }
    return {
      ...p,
      name,
      ...(p.inputs ? { inputs } : {}),
      ...(p.outputs ? { outputs } : {}),
      ...(p.constants ? { constants } : {}),
      ...(p.content ? { content } : {}),
      ...(p.after ? { after: asArray(p.after).map((a) => passMap.get(String(a)) ?? a).filter((a) => [...passMap.values()].includes(String(a)) || passNow.some((q) => q.name === a)) } : {}),
    } as JsonObject;
  });

  // 元のパスのうち最後のもののすぐ後ろに入れる (入力が書かれたあとになる)。元がなければ最後に
  const last = passNow.reduce((acc, p, i) => (passMap.has(String(p.name)) ? i : acc), -1);
  const index = last < 0 ? passNow.length : last + 1;

  const links: JsonObject = { ...asObject(editor.samplerLinks) };
  for (const [pass, regs] of Object.entries(clip.samplerLinks)) {
    const next: JsonObject = {};
    for (const [reg, name] of Object.entries(asObject(regs))) {
      const to = samplerMap.get(String(name)) ?? (own(asObject(editor.samplers), String(name)) ? String(name) : null);
      if (to !== null) next[reg] = to;
    }
    if (Object.keys(next).length > 0) links[passMap.get(pass)!] = next;
  }
  const stateLinks: JsonObject = { ...asObject(editor.stateLinks) };
  for (const [pass, ports] of Object.entries(clip.stateLinks)) {
    const next: JsonObject = {};
    for (const [port, name] of Object.entries(asObject(ports))) {
      const kind = stateKindOf(port);
      const to = stateMap[kind].get(String(name)) ?? (own(asObject(editor[`${kind}s`]), String(name)) ? String(name) : null);
      if (to !== null) next[port] = to;
    }
    if (Object.keys(next).length > 0) stateLinks[passMap.get(pass)!] = next;
  }
  const nextEditor: JsonObject = { ...editor };
  const merge = (key: string, add: JsonObject) => {
    if (Object.keys(add).length > 0) nextEditor[key] = { ...asObject(editor[key]), ...add };
  };
  merge('constants', renamed(clip.constants, constMap));
  merge('samplers', renamed(clip.samplers, samplerMap));
  merge('images', renamed(clip.images, resMap));
  merge('samplerLinks', links);
  merge('depths', renamed(clip.depths, stateMap.depth));
  merge('blends', renamed(clip.blends, stateMap.blend));
  merge('stateLinks', stateLinks);

  const groupsNow = readGroups(g);
  const groupMap = new Map<string, string>();
  for (const n of keepGroups ? Object.keys(clip.groups) : []) groupMap.set(n, uniqueGroupName({ ...groupsNow, ...Object.fromEntries([...groupMap.values()].map((x) => [x, []])) }, /^(.*?)\d*$/.exec(n)![1] || n));
  const hidden = new Set(keepGroups ? Object.values(clip.groups).flat() : []);
  const newId = (id: string): string => {
    const group = parseGroupId(id);
    if (group !== null) return groupId(groupMap.get(group)!);
    const n = parseNodeId(id);
    if (n) return n.kind === 'pass' ? passId(passMap.get(n.name)!) : resId(resMap.get(n.name)!);
    const s = parseSourceId(id)!;
    if (s.kind === 'depth' || s.kind === 'blend') return stateId(s.kind, stateMap[s.kind].get(s.name)!);
    return s.kind === 'const' ? constId(constMap.get(s.name)!) : samplerId(samplerMap.get(s.name)!);
  };
  const spots = Object.entries(clip.positions).filter(([id]) => keepGroups || parseGroupId(id) === null);
  const xs = spots.filter(([id]) => !hidden.has(id)).map(([, p]) => p);
  const [dx, dy] = Array.isArray(at) ? [at[0] - Math.min(...xs.map((p) => p[0])), at[1] - Math.min(...xs.map((p) => p[1]))] : [at.offset, at.offset];
  const placed: Record<string, XY> = {};
  for (const [id, p] of spots) placed[newId(id)] = [p[0] + dx, p[1] + dy];

  const pasted = withPositions(
    {
      ...g,
      resources: { ...resNow, ...renamed(clip.resources, resMap) },
      passes: [...passNow.slice(0, index), ...passes, ...passNow.slice(index)],
      editor: nextEditor,
    },
    { ...savedPositions(g), ...placed },
  );
  const ports = Object.fromEntries([...groupMap].map(([from, to]) => [to, clonePorts(clip.meshPorts[from] ?? [], newId)]));
  const graph = groupMap.size > 0 ? withGroups(withMeshPorts(pasted, { ...readMeshPorts(g, groupsNow), ...ports }), { ...groupsNow, ...Object.fromEntries([...groupMap].map(([from, to]) => [to, clip.groups[from].map(newId)])) }) : pasted;
  const ids = spots.filter(([id]) => !hidden.has(id)).map(([id]) => newId(id));
  return { graph, ids, passes: [...passMap].map(([from, to]) => ({ from, to })), label: ids.length === 1 ? (parseGroupId(ids[0]) ?? ids[0].replace(/^\w+:/, '')) : msg('nodeCount', ids.length) };
}
