// ============================================================
//  インスペクター: 物体の描画レイヤー (どの描画ノードでこのメッシュを描くか)
//
//  物体のレイヤー (書いていなければ既定の Opaque) と、スロットごとの上書き。選べるのはグラフの描画ノード
//  (drawList) の layer。1 行に 1 つのドロップダウンで選び、横の「＋」で行を足す (2 つ以上のノードで描く)、
//  「×」で外す。最初の行には「既定」/「物体と同じ」/「なし」も出す。
//  どのノードにも入らないメッシュはビューポートでピンクになる (state/layers.ts)。
// ============================================================
import type { SceneJson, SceneObjectJson } from '../bridge/protocol';
import {
  DEFAULT_DRAW_LAYER,
  type DrawLayerInfo,
  graphDrawLayers,
  isUndrawn,
  nextUnusedLayer,
  objectDrawLayers,
  removeLayerAt,
  setLayerAt,
  withObjectLayers,
  withSlotLayers,
} from '../state/layers';
import { useStudio } from '../state/store';
import { msg, useTr } from '../i18n';

interface Props {
  scene: SceneJson;
  obj: SceneObjectJson;
  slots: string[];
  apply: (next: SceneJson, label: string) => Promise<void>;
}

const DEFAULT = '__default';
const OBJECT = '__object';
const NONE = '__none';

export function DrawLayerEditor({ scene, obj, slots, apply }: Props) {
  const tr = useTr();
  const graph = useStudio((s) => s.graph);
  const available = graphDrawLayers(graph?.graph);
  const layers = objectDrawLayers(obj);
  const setObject = (next: string[] | undefined, label: string) => void apply(withObjectLayers(scene, obj.id, next), msg('drawLayerColon', label));
  const setSlot = (slot: string, next: string[] | undefined, label: string) =>
    void apply(withSlotLayers(scene, obj.id, slot, next), msg('slotDrawLayerColon', slot, label));

  return (
    <>
      <div className="form-section muted" title={tr('drawLayerTitle')}>
        {tr('drawLayer')}
      </div>
      <div className="form-row">
        <span className="form-label">{tr('object')}</span>
        <LayerRows
          layers={obj.layers ?? null}
          effective={layers}
          special={obj.layers === undefined ? DEFAULT : NONE}
          specials={[
            { value: DEFAULT, label: tr('defaultParen', DEFAULT_DRAW_LAYER) },
            { value: NONE, label: tr('noneDrawnNowhere') },
          ]}
          available={available}
          onSpecial={(v) => (v === DEFAULT ? setObject(undefined, msg('backToDefault', DEFAULT_DRAW_LAYER)) : setObject([], msg('none')))}
          onLayers={setObject}
        />
      </div>
      {isUndrawn(layers, available) && <UndrawnNote />}
      {slots.map((slot) => {
        const override = obj.slotLayers?.[slot];
        return (
          <div key={slot}>
            <div className="form-row">
              <span className="form-label" title={tr('slotLayerTitle', slot)}>{slot}</span>
              <LayerRows
                layers={override ?? null}
                effective={override ?? layers}
                special={override === undefined ? OBJECT : NONE}
                specials={[
                  { value: OBJECT, label: tr('sameAsObject') },
                  { value: NONE, label: tr('noneDrawnNowhere') },
                ]}
                available={available}
                onSpecial={(v) => (v === OBJECT ? setSlot(slot, undefined, msg('backToSameAsObject')) : setSlot(slot, [], msg('none')))}
                onLayers={(next, label) => setSlot(slot, next, label)}
              />
            </div>
            {override && isUndrawn(override, available) && <UndrawnNote />}
          </div>
        );
      })}
    </>
  );
}

function UndrawnNote() {
  const tr = useTr();
  return <div className="inspector-status error">{tr('inNoDrawNode')}</div>;
}

interface RowsProps {
  layers: string[] | null; // null = 指定なし (既定 / 物体と同じ)
  effective: string[]; // 実際に描くレイヤー (「＋」はこれに足す)
  special: string; // 指定なし、または空のときに最初の行で選んでいるもの
  specials: { value: string; label: string }[];
  available: DrawLayerInfo[];
  onSpecial: (value: string) => void;
  onLayers: (next: string[], label: string) => void;
}

// 1 行に 1 つのドロップダウン。最後の行の横に「＋」、2 行以上なら各行に「×」 (ない所は空けて、行の幅をそろえる)
function LayerRows({ layers, effective, special, specials, available, onSpecial, onLayers }: RowsProps) {
  const tr = useTr();
  const next = nextUnusedLayer(effective, available);
  const add = (
    <button
      className="draw-layer-add"
      disabled={!next}
      onClick={() => next && onLayers([...effective, next], msg('addToName', next))}
      title={next ? tr('addDrawNodeName', next) : tr('noLayersToAdd')}
    >
      ＋
    </button>
  );
  const option = (a: DrawLayerInfo) => (
    <option key={a.layer} value={a.layer} title={tr('drawingNodes', a.passes.join(', '))}>
      {a.passes.length === 1 && a.passes[0] === a.layer ? a.layer : `${a.layer} (${a.passes.join(', ')})`}
    </option>
  );

  // 指定なし / 空: 最初の行だけ
  if (!layers || layers.length === 0) {
    return (
      <span className="form-control draw-layers">
        <span className="draw-layer-row">
          <select value={special} onChange={(e) => (specials.some((s) => s.value === e.target.value) ? onSpecial(e.target.value) : onLayers([e.target.value], e.target.value))}>
            {specials.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
            {available.map(option)}
          </select>
          {add}
          <span className="draw-layer-spacer" />
        </span>
      </span>
    );
  }

  return (
    <span className="form-control draw-layers">
      {layers.map((layer, i) => {
        const known = available.some((a) => a.layer === layer);
        return (
          <span className="draw-layer-row" key={`${i}:${layer}`}>
            <select
              value={layer}
              onChange={(e) =>
                specials.some((s) => s.value === e.target.value)
                  ? onSpecial(e.target.value)
                  : onLayers(setLayerAt(layers, i, e.target.value), `${layer} → ${e.target.value}`)
              }
            >
              {i === 0 &&
                specials.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              {available.filter((a) => a.layer === layer || !layers.includes(a.layer)).map(option)}
              {!known && <option value={layer}>{layer}{tr('notInGraph')}</option>}
            </select>
            {i === layers.length - 1 ? add : <span className="draw-layer-spacer" />}
            {layers.length > 1 ? (
              <button className="draw-layer-remove" onClick={() => onLayers(removeLayerAt(layers, i), msg('removeName', layer))} title={tr('removeName', layer)}>
                ×
              </button>
            ) : (
              <span className="draw-layer-spacer" />
            )}
          </span>
        );
      })}
    </span>
  );
}
