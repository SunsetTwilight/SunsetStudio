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

// テーブルが届く前や、テーブルにない ID は、ID と値をそのまま出す
export function textOf(text: Text, table: TextTable | null): string {
  if (typeof text === 'string') return text;
  const args = text.args.map((a) => textOf(a, table));
  const message = table?.messages[table.language]?.[text.id];
  return message === undefined ? [text.id, ...args].join(' ') : formatMessage(message, args);
}
