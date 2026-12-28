import { useEffect, useRef, useState } from 'react';

import Chevron from './Chevron';
import TokenPrompt from './TokenPrompt';
import { useContinueOffer } from '../hooks/useContinueOffer';
import { useSpawn } from '../hooks/useSpawn';
import { limitsText } from '../lib/accounts';
import { CONTINUE_PROMPT, type ContinueOffer } from '../lib/continueOn';
import { resumeErrorText } from '../lib/resume';
import { serverNow } from '../lib/serverClock';
import type { AccountInfo, Session } from '../../../shared/types';

/** How long the button stays shut after a start: the row wakes well inside this, and past it a start that came to nothing can be tried again. */
const SENT_RESET_MS = 15_000;

/** Goes on with the session's conversation on another account: the one with most room on the button, the rest behind the arrow. */
export function ContinueOn({ s, offer, prompt, disabled = false, onStart, onOpenChat }: {
  s: Session;
  offer: ContinueOffer;
  /** A follow-up already typed beside the control, sent in place of the usual line: the panel holding it goes away once the session wakes. */
  prompt?: string;
  /** The panel beside the control is starting the session itself. */
  disabled?: boolean;
  /** Told how a start goes, for that panel: it offers the same session a second way. */
  onStart?: (step: 'sent' | 'started' | 'refused') => void;
  /** Opens the copy's chat. Left out where the page cannot show another session, and answers `false` where it will not now: the control then says where the copy is. */
  onOpenChat?: (id: string) => boolean | void;
}) {
  const { launch, error, needsToken, setToken } = useSpawn();
  const [open, setOpen] = useState(false);
  /** The account a start is running for, or has just been made for. */
  const [going, setGoing] = useState<AccountInfo | null>(null);
  const [copied, setCopied] = useState(false);
  // State alone lets a second click through before the first one has rendered.
  const busy = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A start can be answered after the control has gone (the session woke), and a timer set then would have nobody to clear it.
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; clearTimeout(timer.current); }; }, []);

  async function onPick(a: AccountInfo) {
    if (busy.current || disabled) return;
    busy.current = true;
    setOpen(false);
    setGoing(a);
    onStart?.('sent');
    const free = () => { busy.current = false; setGoing(null); };
    const result = await launch({ prompt: prompt?.trim() || CONTINUE_PROMPT, resume: s.id, account: a.accountUuid, ...(offer.copy && { copy: true }) });
    if (result?.surface !== 'dashboard') { onStart?.('refused'); return free(); }
    if (!gone.current) timer.current = setTimeout(free, SENT_RESET_MS);
    onStart?.('started');
    if (!offer.copy) return;
    if (!onOpenChat || onOpenChat(result.sessionId) === false) setCopied(true);
  }

  const nowMs = serverNow();
  const [best, ...rest] = offer.targets;
  const target = going ?? best;
  return (
    // The control stands inside cards that open on a click.
    <div className="cont" onClick={e => e.stopPropagation()}>
      {copied ? (
        <span className="cont-done" role="status">The copy is running. Find it under Sessions.</span>
      ) : !target ? (
        <span className="cont-none">No other account has room</span>
      ) : (
        <div className="cont-row">
          <button type="button" className="cbtn go cont-go" disabled={!!going || disabled} onClick={() => void onPick(target)}>
            <span className="cont-t">
              {going ? `Continuing on ${target.name}…` : `${offer.copy ? 'Continue a copy on' : 'Continue on'} ${target.name}`}
              {!going && limitsText(target, nowMs) === 'limits unknown' && ' · limits unknown'}
            </span>
          </button>
          {rest.length > 0 && !going && (
            <button type="button" className="cbtn go cont-more" disabled={disabled} aria-label="Other accounts" aria-expanded={open} onClick={() => setOpen(!open)}>
              <Chevron dir={open ? 'up' : 'down'} />
            </button>
          )}
        </div>
      )}
      {open && !going && !disabled && (
        <div className="cont-list">
          {rest.map(a => (
            <button key={a.accountUuid} type="button" className="opt" onClick={() => void onPick(a)}>
              <span className="cont-t">{a.name}</span><span className="hint">{limitsText(a, nowMs)}</span>
            </button>
          ))}
        </div>
      )}
      {target && !copied && <span className="cont-note">The account you continue on gets the whole conversation.</span>}
      {needsToken && <TokenPrompt onSave={setToken} />}
      {error && <div className="cont-err" role="alert">{resumeErrorText(error)}</div>}
    </div>
  );
}

/** The control on a session's card, nothing where there is no offer. */
export function ContinueRow({ s, spawnAvailable, onOpenChat }: { s: Session; spawnAvailable?: boolean; onOpenChat: (id: string) => void }) {
  const offer = useContinueOffer(s, spawnAvailable);
  return offer && <ContinueOn s={s} offer={offer} onOpenChat={onOpenChat} />;
}
