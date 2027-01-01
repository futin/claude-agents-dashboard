import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

import TokenPrompt from './TokenPrompt';
import type { WrapUpNextStep } from '../../../shared/types';
import { NextStepChoices, OWN_REPLY_PLACEHOLDER, SuggestionChip, composerKeyDown } from './ComposerSuggestion';
import MicButton from './MicButton';
import { MinimisedPanel, PanelHead } from './PanelChrome';
import { visibleSuggestion } from '../lib/composer';
import { collapsedSummary, fmtLeft, replyDeadlineMs, secsLeftAt } from '../lib/panelCollapse';
import { replyDraftHeld } from '../lib/pendingReply';
import { MESSAGE_TEXT_CAP } from '../lib/textCaps';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';
import type { DictationState } from '../hooks/useDictation';
import type { PendingMessageState } from '../hooks/usePendingMessage';
import { useShowComposer } from '../hooks/useShowComposer';

/**
 * The composer for a turn-end reply window. The session finished a turn while
 * you were away and is holding briefly — anything typed here continues the
 * model as its next instruction; "let it stop" releases the hold instead.
 *
 * Coming back to the keyboard also releases every hold within ~5s (the server
 * sweeps idle), so this panel can vanish on its own — that is the feature, not
 * a bug. The window carries no content: the turn's final message is already the
 * last message in the transcript above.
 */
export default function MessagePanel({ state, text, setText, dictation, onComposer, onAside, suggestion, nextStep = null, onDraft }: {
  state: PendingMessageState;
  /** The follow-up typed so far. ChatDrawer holds it, so it outlives the window and is in the resume box, or the next window, afterwards. */
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  /** The take that fills `text`, held beside it for the same reason. */
  dictation: DictationState;
  /** Told whether the composer, and so its mic, is on screen; `false` on unmount. Required: ChatDrawer draws a live take's stop button when no composer does. */
  onComposer: (shown: boolean) => void;
  /** Takes the typed text a next-step tap is about to replace. */
  onAside: (text: string) => void;
  /** The finished turn's suggested reply (`latestSuggestion`), offered on Tab only where `visibleSuggestion` says the panel shows it. */
  suggestion: string | null;
  /** The waiting turn's next-step box (`latestNextStep`): drawn above the composer as a choice list. */
  nextStep?: WrapUpNextStep | null;
  /** Told whether this panel holds unsent text, and `false` on unmount: ChatDrawer's stray exits stay shut while it does. */
  onDraft?: (held: boolean) => void;
}) {
  const { pending, phase, needsToken, readOnly, refused, send, dismiss, setToken } = state;
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const showComposer = useShowComposer(() => boxRef.current);
  const [left, setLeft] = useState(0);
  const [minimised, setMinimised] = useState(false);
  const draft = replyDraftHeld(pending, phase, text);
  useEffect(() => { onDraft?.(draft); return () => onDraft?.(false); }, [draft, onDraft]);

  // A new window (or a fresh drawer) starts expanded, so it is never hidden
  // behind an old stub.
  const messageId = pending?.messageId ?? null;
  useEffect(() => { setMinimised(false); }, [messageId]);

  // Before paint, so the mic never shows twice or not at all.
  const composing = !!pending && phase !== 'gone' && phase !== 'sent' && !minimised;
  useLayoutEffect(() => { onComposer(composing); return () => onComposer(false); }, [composing, onComposer]);

  // 1s countdown while a window is open — typing against an invisible
  // deadline is worse than watching it tick. Each poll's `remainingMs` re-anchors
  // the deadline on this browser's clock, so skew never shows and drift stays
  // within one poll.
  const expiresAt = pending?.expiresAt ?? null;
  const remainingMs = pending?.remainingMs;
  useEffect(() => {
    if (!expiresAt) return;
    const deadline = replyDeadlineMs({ expiresAt, remainingMs }, Date.now());
    const tick = (): void => setLeft(secsLeftAt(deadline, Date.now()));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [expiresAt, remainingMs]);

  if (phase === 'gone') {
    return (
      <div className="qpanel gone">
        <span className="qp-note">That window closed — the session stopped, or another tab replied.</span>
      </div>
    );
  }

  // Checked before `pending`: the poll can take a tick to notice the wait is
  // over, and until then the form must not re-offer a send that would just 404.
  if (phase === 'sent') {
    return (
      <div className="qpanel sent">
        <span className="qp-note">✓ Sent · the session is continuing with your follow-up</span>
      </div>
    );
  }

  if (!pending) return null;

  if (minimised) {
    return (
      <MinimisedPanel
        badge="turn finished"
        summary={collapsedSummary({ kind: 'message', secsLeft: left })}
        tone="msg"
        onExpand={() => setMinimised(false)}
      />
    );
  }

  const busy = phase === 'submitting';
  const onSend = () => void send(text, () => setText(cur => (cur === text ? '' : cur)));
  const accept = (s: string) => {
    setText(s);
    showComposer();
  };
  const offered = visibleSuggestion(suggestion, nextStep);

  return (
    <div className="qpanel msg">
      <PanelHead
        badge="turn finished"
        hint={`reply to continue it · closes in ${fmtLeft(left)}`}
        onMinimise={() => setMinimised(true)}
      />

      {readOnly && <div className="qp-token"><span className="qp-note">{READ_ONLY_TEXT}</span></div>}
      {refused && <div className="qp-token"><span className="qp-note qp-refused">{refused}</span></div>}
      {needsToken && <TokenPrompt onSave={setToken} />}

      {nextStep && <NextStepChoices nextStep={nextStep} text={text} disabled={busy} onPick={accept} onAside={onAside} />}

      <textarea
        ref={boxRef}
        className="qp-feedback"
        maxLength={MESSAGE_TEXT_CAP}
        rows={3}
        placeholder={nextStep ? OWN_REPLY_PLACEHOLDER : suggestion ?? 'Follow-up for this session (sent to the model verbatim)'}
        value={text}
        disabled={busy}
        onChange={e => setText(e.target.value)}
        onKeyDown={composerKeyDown({
          text, suggestion: offered, canSend: !busy && !!text.trim(), onSend, onAccept: accept
        })}
      />

      {offered && !text && !nextStep?.choices.length && <SuggestionChip suggestion={offered} disabled={busy} onAccept={accept} />}

      <div className="qp-actions">
        <MicButton dictation={dictation} disabled={busy} />
        <button
          type="button"
          className="qp-send"
          disabled={busy || !text.trim()}
          onClick={onSend}
        >
          {busy ? 'sending…' : 'send'}
        </button>
        <button type="button" className="qp-term" disabled={busy} onClick={() => void dismiss()}>
          let it stop
        </button>
      </div>
    </div>
  );
}
