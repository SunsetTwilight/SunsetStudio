// ============================================================
//  ノードエディターのライト: シーンのライト 1 つを 1 つのノードにし、照らすパスへ線を出す
//
//    ノード  light:<物体の id>。右の〇 (out) から、パスの「Light」の〇 (light) へ
//    〇      シェーダーがライトを読むパスにだけ出す (graph.portTypes の light)。〇のないノードにライトをつなぐと、
//            そのシェーダーで読めるようにしてから (shadergraph/files.ts の enableLights) つなぐ。
//              all        すべてのライト (cbuffer Lights)。何本でもつながる
//              direction  平行光源の向き (gLightDir) だけ。つながるのは 1 本 (シーンの順で最初のもの)
//    線      既定ではすべてのライトが、ライトを使うすべてのパスを照らす。線を切ると、シーンのライトの
//            excludePasses (照らさないパスの名前) に入る。つなぐと外れる。C++ (LightSystem) がパスごとに定数を分ける
//    位置    ほかのノードと同じ、グラフの editor.nodes。なければグラフの左上に積む
// ============================================================
import type { LightTypeInfo, SceneJson, SceneObjectJson } from '../bridge/protocol';
import { lightParam } from '../state/light';
import type { ModelEdge, ModelNode, PassNodeData, XY } from './model';
import { msg, tr } from '../i18n';

export type LightUse = 'all' | 'direction';
export interface LightNodeData extends Record<string, unknown> {
  kind: 'light';
  id: string; // 物体の id
  name: string;
  type: string; // 種類の名前
  color: number[];
  hidden: boolean;
}
export interface LightLink {
  light: string; // 物体の id
  pass: string;
}

export const LIGHT_HANDLE = 'light'; // パスの側の〇
export const LIGHT_WIDTH = 170;
const LIGHT_HEIGHT = 30;
const ROW_HEIGHT = 22;

export const lightId = (objectId: string) => `light:${objectId}`;
export const parseLightId = (id: string): string | null => (id.startsWith('light:') ? id.slice(6) : null);
const edgeId = (l: LightLink) => `l:${JSON.stringify([l.light, l.pass])}`;
export function parseLightEdge(id: string): LightLink | null {
  if (!id.startsWith('l:')) return null;
  const [light, pass] = JSON.parse(id.slice(2)) as [string, string];
  return { light, pass };
}

export const isDirectional = (o: SceneObjectJson, types: LightTypeInfo[]) => o.light?.type === 'directional' || types.find((t) => t.id === o.light?.type)?.shape === 'directional';
const excluded = (o: SceneObjectJson, pass: string) => !!o.light?.excludePasses?.includes(pass);
function isVisible(scene: SceneJson, o: SceneObjectJson): boolean {
  const seen = new Set<string>();
  for (let p: SceneObjectJson | undefined = o; p && !seen.has(p.id); p = scene.objects.find((x) => x.id === p?.parent)) {
    if (!p.visible) return false;
    seen.add(p.id);
  }
  return true;
}

// パスを照らすライト
export function lightsOf(scene: SceneJson, pass: string, use: LightUse, types: LightTypeInfo[]): SceneObjectJson[] {
  const lit = scene.objects.filter((o) => o.light && !excluded(o, pass));
  if (use === 'all') return lit;
  const suns = lit.filter((o) => isDirectional(o, types));
  const sun = suns.find((o) => isVisible(scene, o)) ?? suns[0];
  return sun ? [sun] : [];
}

// モデルに、パスの Light の〇と、ライトのノードと線を足す (show = ノードと線も出す)
export function withLights<M extends { nodes: ModelNode[]; edges: ModelEdge[] }>(model: M, scene: SceneJson | null, uses: Record<string, LightUse>, types: LightTypeInfo[], show: boolean): M {
  const edges: ModelEdge[] = [];
  const nodes = model.nodes.map((n): ModelNode => {
    const d = n.data;
    const use = d.kind === 'pass' ? uses[d.name] : undefined;
    if (d.kind !== 'pass' || !use) return n;
    const own = scene ? lightsOf(scene, d.name, use, types) : [];
    if (show)
      for (const o of own)
        edges.push({ id: edgeId({ light: o.id, pass: d.name }), source: lightId(o.id), sourceHandle: 'out', target: n.id, targetHandle: LIGHT_HANDLE, label: '', write: false, kind: 'light', idle: !d.enabled || !isVisible(scene!, o) });
    return { ...n, data: { ...d, light: use, lights: own.length } satisfies PassNodeData, height: n.height + ROW_HEIGHT };
  });
  if (show && scene)
    for (const o of scene.objects)
      if (o.light) {
        const type = types.find((t) => t.id === o.light!.type);
        nodes.push({
          id: lightId(o.id),
          data: { kind: 'light', id: o.id, name: o.name, type: type?.label || o.light.type, color: lightParam(o, type, 'color'), hidden: !isVisible(scene, o) },
          width: LIGHT_WIDTH,
          height: LIGHT_HEIGHT,
        });
      }
  return { ...model, nodes, edges: [...model.edges, ...edges] };
}

// 保存した位置がないライトは、ほかのノードの左上に積む
export function lightPositions(ids: string[], saved: Record<string, XY>, others: Record<string, XY>): Record<string, XY> {
  const out: Record<string, XY> = {};
  for (const id of ids) if (saved[id]) out[id] = saved[id];
  const missing = ids.filter((id) => !saved[id]);
  if (missing.length === 0) return out;
  const placed = Object.values(out);
  const all = [...Object.values(others), ...placed];
  const x = placed.length ? Math.min(...placed.map((p) => p[0])) : (all.length ? Math.min(...all.map((p) => p[0])) : 0) - 90 - LIGHT_WIDTH;
  const top = all.length ? Math.min(...all.map((p) => p[1])) : 0;
  missing.forEach((id, i) => (out[id] = [x, top - (missing.length - i) * (LIGHT_HEIGHT + 14)]));
  return out;
}

// ---- 編集 ----
function exclude(scene: SceneJson, passOf: (o: SceneObjectJson, list: string[]) => string[]): SceneJson {
  let changed = false;
  const objects = scene.objects.map((o) => {
    if (!o.light) return o;
    const now = o.light.excludePasses ?? [];
    const next = [...new Set(passOf(o, now))];
    if (next.length === now.length && next.every((x) => now.includes(x))) return o;
    changed = true;
    const { excludePasses: _old, ...rest } = o.light;
    void _old;
    return { ...o, light: next.length > 0 ? { ...rest, excludePasses: next } : rest };
  });
  return changed ? { ...scene, objects } : scene;
}

export type LightEditResult = { scene: SceneJson; label: string } | { error: string };

export function connectLight(scene: SceneJson, link: LightLink, use: LightUse | undefined, types: LightTypeInfo[]): LightEditResult {
  const { light, pass } = link;
  const obj = scene.objects.find((o) => o.id === light);
  if (!obj?.light) return { error: tr('lightMissing', light) };
  if (!use) return { error: tr('shaderUsesNoLights', pass) };
  if (use === 'direction' && !isDirectional(obj, types)) return { error: tr('shaderUsesDirectionOnly', pass, obj.name) };
  if (lightsOf(scene, pass, use, types).some((o) => o.id === light)) return { error: tr('alreadyConnectedTo', obj.name, pass) };
  // 向きだけのパスは 1 本なので、ほかの平行光源と付け替える
  const next = exclude(scene, (o, list) => (o.id === light ? list.filter((p) => p !== pass) : use === 'direction' && isDirectional(o, types) ? [...list, pass] : list));
  return { scene: next, label: msg('lightPassLabel', obj.name, pass) };
}

// ライトを読めるようにしたばかりのパス: 今までのライト (keep) と、つないだものだけで照らす
export function connectFirstLight(scene: SceneJson, link: LightLink, keep: string[]): LightEditResult {
  const obj = scene.objects.find((o) => o.id === link.light);
  if (!obj?.light) return { error: tr('lightMissing', link.light) };
  const next = exclude(scene, (o, list) => (o.id === link.light || keep.includes(o.id) ? list.filter((p) => p !== link.pass) : [...list, link.pass]));
  return { scene: next, label: msg('lightPassLabel', obj.name, link.pass) };
}

export function disconnectLights(scene: SceneJson, links: LightLink[], uses: Record<string, LightUse>, types: LightTypeInfo[]): SceneJson {
  // 向きだけのパスは、切ったあとに次の平行光源がつながらないように、すべて外す
  return exclude(scene, (o, list) => [...list, ...links.filter((l) => l.light === o.id || (uses[l.pass] === 'direction' && isDirectional(o, types))).map((l) => l.pass)]);
}

// 新しいライトを足す。pass があれば、そのパスだけを照らす
export function addLight(scene: SceneJson, light: SceneObjectJson, pass: string | undefined, uses: Record<string, LightUse>, types: LightTypeInfo[]): LightEditResult {
  const added = { ...scene, objects: [...scene.objects, light] };
  const label = msg('addLightLabel', light.name);
  if (!pass) return { scene: added, label };
  if (uses[pass] === 'direction' && !isDirectional(light, types)) return connectLight(added, { light: light.id, pass }, uses[pass], types);
  const only = exclude(added, (o, list) => (o.id === light.id ? Object.keys(uses).filter((p) => p !== pass) : list));
  const r = connectLight(only, { light: light.id, pass }, uses[pass], types);
  return { scene: 'error' in r ? only : r.scene, label: msg('lightsPassSuffix', label, pass) };
}

export function renameLightPass(scene: SceneJson, from: string, to: string): SceneJson {
  return exclude(scene, (_, list) => list.map((p) => (p === from ? to : p)));
}

// 新しく足したパス: 複製なら元のパスと同じライト、そうでなければすべてのライトで照らす (同じ名前の消したパスの指定を残さない)
export function adoptLightPasses(scene: SceneJson, added: { from?: string; to: string }[]): SceneJson {
  return exclude(scene, (_, list) => [...list.filter((p) => !added.some((a) => a.to === p)), ...added.filter((a) => a.from !== undefined && list.includes(a.from)).map((a) => a.to)]);
}
