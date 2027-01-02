// ============================================================
//  関数の名前を決めるダイアログ (まとめる / 名前を変える / 登録する)
// ============================================================
import { useState } from 'react';
import { errorText } from '../state/graph';
import { useTr } from '../i18n';
import { validFuncName } from './functions';

export interface FuncNameRequest {
  title: string;
  note: string;
  name: string;
  ok: string;
  run: (name: string) => void; // できなければ投げる
}

export function FuncNameDialog({ request, onClose }: { request: FuncNameRequest; onClose: () => void }) {
  const tr = useTr();
  const [name, setName] = useState(request.name);
  const [error, setError] = useState('');
  const commit = () => {
    if (!validFuncName(name.trim())) return setError(tr('functionNameRule'));
    try {
      request.run(name.trim());
      onClose();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{request.title}</div>
        <div className="muted modal-note">{request.note}</div>
        <label className="modal-row">
          {tr('name')}
          <input
            value={name}
            autoFocus
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
              if (e.key === 'Escape') onClose();
            }}
          />
        </label>
        {error && <div className="inspector-status error">{error}</div>}
        <div className="modal-actions">
          <button onClick={onClose}>{tr('dontDo')}</button>
          <button onClick={commit}>{request.ok}</button>
        </div>
      </div>
    </div>
  );
}
