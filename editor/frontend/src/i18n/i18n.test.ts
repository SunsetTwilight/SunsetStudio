import { afterEach, describe, expect, it } from 'vitest';
import { studioStore } from '../state/store';
import { msg, plain, tr } from './index';
import { LANGUAGES, MESSAGES } from './messages';

const setLanguage = (language: string) => studioStore.setTexts({ language, languages: [], messages: {} });
afterEach(() => setLanguage('ja'));

const slots = (text: string) => {
  let next = 0;
  return new Set([...text.matchAll(/\{(\d*)\}/g)].map((m) => (m[1] ? Number(m[1]) : next++)));
};
const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../i18n/**', '!../**/*.test.ts'], { query: '?raw', import: 'default', eager: true });

describe('画面の文のテーブル', () => {
  it('どの言語にも文があり、値の数が同じ', () => {
    for (const [id, texts] of Object.entries(MESSAGES)) {
      expect(texts.length, id).toBe(LANGUAGES.length);
      for (const t of texts) expect([...slots(t)].sort(), id).toEqual([...slots(texts[0])].sort());
    }
  });
  it('英語の文に日本語が残っていない', () => {
    for (const [id, [, en]] of Object.entries(MESSAGES)) if (id !== 'menuLanguage') expect(en, id).not.toMatch(/[ぁ-んァ-ヶ一-龠、。]/);
  });
  it('使っていない文がない', () => {
    const code = Object.values(sources).join('\n');
    expect(code.length).toBeGreaterThan(100000);
    expect(Object.keys(MESSAGES).filter((id) => !code.includes(`'${id}'`))).toEqual([]);
  });
});

describe('tr と msg', () => {
  it('今の言語で出す', () => {
    expect(tr('gizmoMove')).toBe('移動');
    setLanguage('en');
    expect(tr('gizmoMove')).toBe('Move');
    setLanguage('xx'); // 知らない言語は日本語
    expect(tr('gizmoMove')).toBe('移動');
  });
  it('msg は、見せるときの言語になる (入れ子、つなげた文字列、値の中の {} も)', () => {
    const label = `Cube {0}: ${msg('modelEquals', msg('none'))} / ${msg('gizmoMove')}`;
    expect(plain(label)).toBe('Cube {0}: モデル = なし / 移動');
    setLanguage('en');
    expect(plain(label)).toBe('Cube {0}: Model = None / Move');
    expect(tr('undoLabel', label)).toBe('Undo: Cube {0}: Model = None / Move');
  });
});
