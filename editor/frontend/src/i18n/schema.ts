// ============================================================
//  パイプラインの項目の説明 (エンジンの ABI の表から来る tooltip) の言語
//
//  文はエンジンのヘッダーにあり、「D3D12 の名前 (日本語の補足)」の形で届く。D3D12 の名前はそのまま使い、補足だけを置き換える。
//  ここにない文は、届いたまま (日本語で) 出す。
// ============================================================
import { studioStore } from '../state/store';

const ENGLISH: [string, string][] = [
  ['記述子のバイト数 (sizeof)。バックエンドはここまでしか読まない', 'Size of the descriptor in bytes (sizeof). The backend reads only up to here'],
  ['記述子のバージョン', 'Version of the descriptor'],
  ['(false のときは renderTarget[0] だけが使われる)', '(when false, only renderTarget[0] is used)'],
  ['(0xFFFFFFFF = 直前の要素に続ける)', '(0xFFFFFFFF = right after the previous element)'],
  ['(0xFFFFFFFF = 直前のレンジに続ける)', '(0xFFFFFFFF = right after the previous range)'],
  ['(0xFFFFFFFF = 上限なし)', '(0xFFFFFFFF = unbounded)'],
  ['(bindPipeline 時に設定。primitiveTopologyType と一致させること)', '(set in bindPipeline. Must match primitiveTopologyType)'],
  ['ID3D12Object::SetName に渡す名前 (シリアライズ対象外)', 'Name passed to ID3D12Object::SetName (not serialized)'],
  ['DescriptorTable: ranges[] の先頭インデックス', 'DescriptorTable: first index in ranges[]'],
  ['全テーブルのレンジ (各テーブルは firstRange / numRanges で参照する)', 'Ranges of all tables (each table refers to them with firstRange / numRanges)'],
  ['ranges の使用数', 'Number of ranges in use'],
];

export function schemaTooltip(text: string | undefined): string | undefined {
  if (!text || (studioStore.get().texts?.language ?? 'ja') !== 'en') return text;
  return ENGLISH.reduce((s, [ja, en]) => s.replace(ja, en), text);
}
