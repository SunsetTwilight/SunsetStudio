import { describe, expect, it } from 'vitest';
import type { TextTable } from '../bridge/protocol';
import { formatMessage, localize, textOf } from './text';

const table = (language: string): TextTable => ({
  language,
  languages: [],
  messages: {
    ja: { Saved: '保存しました: {}', Problem: 'モデル {}: {}', Missing: 'ありません' },
    en: { Saved: 'Saved: {}', Problem: '{1} (model {0})', Missing: 'missing' },
  },
});

describe('言語で変わる文', () => {
  it('値を順番か番号で入れる', () => {
    expect(formatMessage('{} の {}', ['a', 'b'])).toBe('a の b');
    expect(formatMessage('line {1} of {0}', ['a', '3'])).toBe('line 3 of a');
    expect(formatMessage('{{{}}}', ['x'])).toBe('{x}');
    expect(formatMessage('{}', ['{0} $& {'])).toBe('{0} $& {');
  });
  it('言語を変えると、入れ子の文も変わる', () => {
    const t = { id: 'Problem', args: ['m1', { id: 'Missing', args: [] }] };
    expect(textOf(t, table('ja'))).toBe('モデル m1: ありません');
    expect(textOf(t, table('en'))).toBe('missing (model m1)');
  });
  it('返答の中の文だけを文字列にする', () => {
    const plain = { scene: { objects: [{ id: 'a', args: 1 }] } };
    expect(localize(plain, table('en'))).toBe(plain);   // 文がなければ写しも作らない
    const reply = { message: { id: 'Saved', args: ['a'] }, warnings: ['raw', { id: 'Missing', args: [] }], node: { id: 'Unknown', args: [] } };
    expect(localize(reply, table('en'))).toEqual({ message: 'Saved: a', warnings: ['raw', 'missing'], node: { id: 'Unknown', args: [] } });
  });
  it('ただの文字列と、テーブルにない ID', () => {
    expect(textOf('raw', table('en'))).toBe('raw');
    expect(textOf({ id: 'Saved', args: ['a'] }, null)).toBe('Saved a');
  });
});
