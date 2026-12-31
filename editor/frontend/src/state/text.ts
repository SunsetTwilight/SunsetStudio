// ============================================================
//  言語で変わる文 (ID と値) を、選んでいる言語の文にする。テーブルは C++ が持つ (services/Messages.def)
// ============================================================
import type { Text, TextTable } from '../bridge/protocol';

// {} と {番号} に値を入れる。{{ と }} は { と } (C++ の formatMessage と同じ)
export function formatMessage(text: string, args: string[]): string {
  let next = 0;
  return text.replace(/\{\{|\}\}|\{(\d*)\}/g, (m, index: string | undefined) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    return args[index ? Number(index) : next++] ?? '';
  });
}

// 返答やイベントの中の文 (エラーの理由など) を、全部今の言語の文字列にした写しを返す。文がなければ元のまま
export function localize(value: unknown, table: TextTable | null): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) {
    const out = value.map((v) => localize(v, table));
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 2 && typeof o.id === 'string' && Array.isArray(o.args) && (!table || o.id in (table.messages[table.language] ?? {}))) {
    return textOf(o as unknown as Text, table);
  }
  let out: Record<string, unknown> | null = null;
  for (const k of keys) {
    const v = localize(o[k], table);
    if (v !== o[k]) (out ??= { ...o })[k] = v;
  }
  return out ?? value;
}

// テーブルが届く前や、テーブルにない ID は、ID と値をそのまま出す
export function textOf(text: Text, table: TextTable | null): string {
  if (typeof text === 'string') return text;
  const args = text.args.map((a) => textOf(a, table));
  const message = table?.messages[table.language]?.[text.id];
  return message === undefined ? [text.id, ...args].join(' ') : formatMessage(message, args);
}
