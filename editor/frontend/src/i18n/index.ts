// ============================================================
//  画面の文を、選んでいる言語で出す (文は messages.ts)
//
//  tr   今の言語の文字列。部品の中では useTr() で取る (言語を変えると描き直し、useMemo の依存にもなる)
//  msg  言語が決まっていない文。元に戻す操作の名前のように、出したあとで言語が変わるものに使う。
//       ただの文字列なので、つなげたり C++ に渡したりできる。見せるときに plain() で今の言語にする
// ============================================================
import { studioStore, useStudio } from '../state/store';
import { formatMessage } from '../state/text';
import { LANGUAGES, MESSAGES, type MsgId } from './messages';

export type { MsgId } from './messages';
export type MsgArg = string | number | boolean | null | undefined;
export type Tr = (id: MsgId, ...args: MsgArg[]) => string;

const languageIndex = (language: string | undefined) => Math.max(0, LANGUAGES.findIndex((l) => l === language));

export const tr: Tr = (id, ...args) => {
  const language = studioStore.get().texts?.language;
  return formatMessage(MESSAGES[id][languageIndex(language)], args.map((a) => plain(String(a ?? ''), language)));
};

// 言語ごとに別の関数を返す。中身は同じで、呼んだときの言語の文になる
const PER_LANGUAGE: Tr[] = LANGUAGES.map(() => (id, ...args) => tr(id, ...args));
export function useTr(): Tr {
  return PER_LANGUAGE[useStudio((s) => languageIndex(s.texts?.language))];
}

// ID と値を、文に出てこない制御文字で囲む。C++ のエンジンの文 (\x02 …) とは別の文字にする
const [BEGIN, NEXT, END] = ['\u0011', '\u0012', '\u0013'];
export const msg: Tr = (id, ...args) => BEGIN + [id, ...args.map((a) => String(a ?? ''))].join(NEXT) + END;

// msg の部分を language の文にする。値の中の msg は、内側から順に文にする
export function plain(text: string, language = studioStore.get().texts?.language): string {
  if (!text.includes(BEGIN)) return text;
  const at = languageIndex(language);
  for (let next = text; ; text = next) {
    next = text.replace(/\u0011([^\u0011\u0013]*)\u0013/g, (_, body: string) => {
      const [id, ...args] = body.split(NEXT);
      return id in MESSAGES ? formatMessage(MESSAGES[id as MsgId][at], args) : body.replaceAll(NEXT, ' ');
    });
    if (next === text) return text;
  }
}
