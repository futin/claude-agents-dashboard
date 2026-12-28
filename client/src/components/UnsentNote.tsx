import { useEffect, useRef, useState } from 'react';

import { copyText } from '../lib/clipboard';

/**
 * Typed text with no box to show it: from a reply that ended before it was sent, or a follow-up a next-step tap replaced or no composer is left for. It
 * stays until Discard, or until its box is back: nothing else may erase typed text.
 */
export default function UnsentNote({ texts, onDiscard }: { texts: readonly string[]; onDiscard: () => void }) {
  const text = texts.join('\n\n');
  const [note, setNote] = useState<'copied' | 'copy failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await copyText(text);
    clearTimeout(timer.current);
    setNote(ok ? 'copied' : 'copy failed');
    timer.current = setTimeout(() => setNote(null), 1500);
  };
  return (
    <div className="qpanel gone">
      <span className="qp-note">This text was not sent.</span>
      <div className="qp-unsent">{text}</div>
      <div className="qp-actions">
        <button type="button" className="qp-term" onClick={() => void copy()}>{note ?? 'copy'}</button>
        <button type="button" className="qp-term" onClick={onDiscard}>discard</button>
      </div>
    </div>
  );
}
