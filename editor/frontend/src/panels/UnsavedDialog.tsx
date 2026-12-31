// ============================================================
//  保存していない変更の確認 (ウィンドウを閉じる / プロジェクトを閉じる・開くとき)
//
//  「保存して続ける」「保存しない」「キャンセル」。答えは state/commands.ts の answerClosePrompt に渡す。
//  ビューポート (ネイティブの子ウィンドウ) に重なるので data-viewport-hole で切り抜く。
// ============================================================
import { useEffect } from 'react';
import { answerClosePrompt } from '../state/commands';
import { useStudio } from '../state/store';
import { useTr } from '../i18n';

export function UnsavedDialog() {
  const tr = useTr();
  const prompt = useStudio((s) => s.closePrompt);
  const unsaved = useStudio((s) => s.unsaved);
  const sceneDirty = useStudio((s) => s.scene?.dirty ?? false);

  useEffect(() => {
    if (!prompt) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void answerClosePrompt('cancel');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prompt]);

  if (!prompt) return null;
  const items: string[] = [];
  if (unsaved?.graph) items.push(tr('renderGraphNodeEditor'));
  for (const p of unsaved?.pipelines ?? []) items.push(tr('pipelineColon', p));
  if (unsaved?.scene || sceneDirty) items.push(tr('scene'));
  const what = prompt === 'window' ? tr('closeTheWindow') : tr('closeProject');

  return (
    <div className="modal-backdrop">
      <div className="modal unsaved-dialog" data-viewport-hole>
        <div className="modal-title">{tr('unsavedTitle')}</div>
        <p>{what}{tr('saveBeforeSuffix')}</p>
        <ul className="unsaved-list">
          {items.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
        <div className="modal-actions">
          <button onClick={() => void answerClosePrompt('cancel')}>{tr('cancel')}</button>
          <button onClick={() => void answerClosePrompt('discard')}>{tr('dontSave')}</button>
          <button className="primary" autoFocus onClick={() => void answerClosePrompt('save')}>
            {tr('saveAndContinue')}
          </button>
        </div>
      </div>
    </div>
  );
}
