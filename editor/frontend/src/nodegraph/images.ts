// ============================================================
//  ノードエディター: リソースに指定した画像 (2026-12-23)
//
//  ライブラリの画像を選ぶと、リソースは読み取り専用の画像 (kind "imported") になる。描画スレッドが毎フレーム、
//  editor.images.<リソース> = { asset, srgb, was } の画像を渡す (ViewportRenderer::importImages)。
//    was  選ぶ前のリソースの宣言。画像を外すと、これに戻す
// ============================================================
import type { JsonObject, JsonValue } from '../bridge/protocol';
import { asArray, asObject, passesOf } from '../state/graph';

export interface ResourceImage {
  asset: string; // アセットの ID
  srgb: boolean; // 色として読む (sRGB → リニア)。false は値のまま (ノイズ、マスク、法線など)
}

const imagesOf = (g: JsonObject) => asObject(asObject(g.editor).images);
const withImages = (g: JsonObject, images: JsonObject): JsonObject => ({ ...g, editor: { ...asObject(g.editor), images } });

export function imageOf(g: JsonObject, resource: string): ResourceImage | undefined {
  const i = asObject(imagesOf(g)[resource]);
  return i.asset ? { asset: String(i.asset), srgb: i.srgb !== false } : undefined;
}

// どのパスも書いていないリソースか (書いているリソースに画像を選ぶと、その線が外れる)
export function isWritten(g: JsonObject, resource: string): boolean {
  return passesOf(g).some((p) => asArray(p.outputs).some((r) => asObject(r).res === resource));
}

// resource への参照を未接続にする
function cut(refs: JsonValue | undefined, resource: string): JsonValue[] {
  return asArray(refs).map((v) => {
    const { res, ...rest } = asObject(v);
    return res === resource ? rest : v;
  });
}

export function setResourceImage(g: JsonObject, resource: string, image: ResourceImage | null): JsonObject {
  const images = { ...imagesOf(g) };
  const resources = asObject(g.resources);
  const old = asObject(images[resource]);
  if (!image) {
    if (!images[resource]) return g;
    delete images[resource];
    const was = old.was ? asObject(old.was) : { format: 'R8G8B8A8_Unorm', size: { relative: 1 } };
    // 空のテクスチャになるので、読む線も外す (どのパスも書いていないテクスチャは読めない)
    const passes = passesOf(g).map((p) => (p.inputs ? { ...p, inputs: cut(p.inputs, resource) } : p));
    return withImages({ ...g, resources: { ...resources, [resource]: was }, passes }, images);
  }
  images[resource] = { asset: image.asset, srgb: image.srgb, was: old.was ?? asObject(resources[resource]) };
  const passes = passesOf(g).map((p) => ({
    ...p,
    // 画像には書けないので、書いていた出力は未接続にする。mip / 配列の指定も画像では使えない
    outputs: cut(p.outputs, resource),
    inputs: asArray(p.inputs).map((v) => {
      const { mip: _m, slice: _s, format: _f, ...rest } = asObject(v);
      return rest.res === resource ? rest : v;
    }),
  }));
  return withImages({ ...g, resources: { ...resources, [resource]: { kind: 'imported' } }, passes }, images);
}

export function renameImage(g: JsonObject, from: string, to: string): JsonObject {
  if (!imagesOf(g)[from]) return g;
  const { [from]: image, ...rest } = imagesOf(g);
  return withImages(g, { ...rest, [to]: image });
}
export function dropImages(g: JsonObject, resources: Iterable<string>): JsonObject {
  const images = { ...imagesOf(g) };
  let changed = false;
  for (const r of resources)
    if (images[r]) {
      delete images[r];
      changed = true;
    }
  return changed ? withImages(g, images) : g;
}
