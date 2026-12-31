// ============================================================
//  パスの結果を、前の結果にどう重ねるか (パイプラインのブレンドの、よく使う形)
//
//    上書き   そのまま書く (深度を使うパスなら、手前のものが残る)
//    半透明   SV_Target の a で混ぜる
//    加算     足す (光、発光)
//    乗算     掛ける (影、色付け)
//  ほかの設定は「カスタム」。細かい設定はパイプラインの編集で変える。
//  メッシュを描くパスで上書き以外にしたら、深度は調べるだけで書かない (奥の半透明が消えないように)。
// ============================================================
import type { JsonObject, JsonValue } from '../bridge/protocol';
import { asArray, asObject } from './graph';
import { type MsgId } from '../i18n';

export type BlendMode = 'replace' | 'alpha' | 'add' | 'multiply';
export const BLEND_LABEL: Record<BlendMode, MsgId> = { replace: 'blendOpaque', alpha: 'blendAlpha', add: 'blendAdd', multiply: 'blendMultiply' };

const FACTORS: Record<Exclude<BlendMode, 'replace'>, JsonObject> = {
  alpha: { srcBlend: 'SrcAlpha', destBlend: 'InvSrcAlpha', blendOp: 'Add', srcBlendAlpha: 'One', destBlendAlpha: 'InvSrcAlpha', blendOpAlpha: 'Add' },
  add: { srcBlend: 'One', destBlend: 'One', blendOp: 'Add', srcBlendAlpha: 'Zero', destBlendAlpha: 'One', blendOpAlpha: 'Add' },
  multiply: { srcBlend: 'DestColor', destBlend: 'Zero', blendOp: 'Add', srcBlendAlpha: 'Zero', destBlendAlpha: 'One', blendOpAlpha: 'Add' },
};

// desc: pipeline.get の desc
export function blendModeOf(desc: JsonObject): BlendMode | 'custom' {
  const blend = asObject(desc.blendState);
  if (blend.independentBlendEnable === true) return 'custom';
  return blendModeOfTarget(asObject(asArray(blend.renderTarget)[0]));
}
// rt: 出力 1 つの設定 (重ね方のノードの値も同じ形)
export function blendModeOfTarget(rt: JsonObject): BlendMode | 'custom' {
  if (rt.blendEnable !== true) return 'replace';
  for (const [mode, f] of Object.entries(FACTORS)) if (Object.entries(f).every(([k, v]) => rt[k] === v)) return mode as BlendMode;
  return 'custom';
}

export const blendValues = (mode: BlendMode): JsonObject => (mode === 'replace' ? { blendEnable: false } : { blendEnable: true, ...FACTORS[mode] });

// desc を mode にする pipeline.update の desc (変えるところだけ)
export function withBlendMode(desc: JsonObject, mode: BlendMode, drawsMeshes: boolean): JsonObject {
  const targets = asArray(asObject(desc.blendState).renderTarget).map(asObject);
  const first: JsonObject = { ...(targets[0] ?? {}), ...blendValues(mode) };
  const renderTarget: JsonValue[] = [first, ...targets.slice(1)];
  const out: JsonObject = { blendState: { independentBlendEnable: false, renderTarget } };
  if (drawsMeshes && asObject(desc.depthStencilState).depthEnable === true) out.depthStencilState = { depthWriteMask: mode === 'replace' ? 'All' : 'Zero' };
  return out;
}
