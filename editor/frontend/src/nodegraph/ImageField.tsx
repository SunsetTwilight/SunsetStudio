// ============================================================
//  リソースの画像を選ぶ欄。リソースのノードとインスペクターの両方で使う
// ============================================================
import { useEffect, useRef, useState } from 'react';
import { call, on } from '../bridge/client';
import type { LibraryThumbnail } from '../bridge/protocol';
import { useStudio } from '../state/store';
import { assetName } from '../state/library';
import type { ResourceImage } from './images';

const cache = new Map<string, Promise<LibraryThumbnail>>();
on('library.changed', () => cache.clear());

export function Thumbnail({ id }: { id: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const library = useStudio((s) => s.library);
  const [size, setSize] = useState('');
  useEffect(() => {
    let alive = true;
    let p = cache.get(id);
    if (!p) cache.set(id, (p = call('library.thumbnail', { id })));
    p.then((t) => {
      const c = canvas.current;
      if (!alive || !c) return;
      c.width = t.width;
      c.height = t.height;
      const bytes = Uint8ClampedArray.from(atob(t.rgba), (ch) => ch.charCodeAt(0));
      c.getContext('2d')?.putImageData(new ImageData(bytes, t.width, t.height), 0, 0);
      setSize(`${t.sourceWidth} × ${t.sourceHeight}`);
    }).catch(() => {
      cache.delete(id);
      if (alive) setSize('読めません');
    });
    return () => {
      alive = false;
    };
  }, [id, library]);
  return <canvas ref={canvas} className="image-thumb" title={size} />;
}

export function ImageSelect({ image, onSet }: { image?: ResourceImage; onSet: (image: ResourceImage | null, label: string) => void }) {
  const library = useStudio((s) => s.library);
  const textures = (library?.assets ?? []).filter((a) => a.importer === 'texture');
  const known = !image || textures.some((a) => a.id === image.asset);
  return (
    <select
      className="image-select"
      title={textures.length === 0 ? 'ライブラリに画像がありません。ライブラリの「取り込む…」で加える' : 'このリソースに使う、ライブラリの画像'}
      value={image?.asset ?? ''}
      onChange={(e) => {
        const a = textures.find((t) => t.id === e.target.value);
        onSet(a ? { asset: a.id, srgb: image?.srgb ?? true } : null, a ? assetName(a.path) : '画像を外す');
      }}
    >
      <option value="">{image ? '画像を外す' : textures.length === 0 ? '画像なし (ライブラリが空)' : '画像を選ぶ…'}</option>
      {!known && image && <option value={image.asset}>⚠ ないアセット</option>}
      {textures.map((a) => (
        <option key={a.id} value={a.id}>
          {a.missing ? '⚠ ' : ''}
          {assetName(a.path)}
        </option>
      ))}
    </select>
  );
}
