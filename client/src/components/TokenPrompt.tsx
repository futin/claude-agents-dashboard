import { useState } from 'react';

import { NEEDS_TOKEN_TEXT } from '../lib/answerToken';

/** The "needs its answer token" prompt every write panel shows on a token refusal: a note, a password input, and save. It owns its own draft. */
export default function TokenPrompt({ onSave }: { onSave(token: string): void }) {
  const [draft, setDraft] = useState('');
  return (
    <div className="qp-token">
      <span className="qp-note">{NEEDS_TOKEN_TEXT}</span>
      <input
        className="qp-other"
        type="password"
        placeholder="ANSWER_TOKEN"
        value={draft}
        onChange={e => setDraft(e.target.value)}
      />
      <button type="button" className="qp-send" onClick={() => onSave(draft.trim())}>
        save
      </button>
    </div>
  );
}
