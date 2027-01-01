import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

import { ContinueOn } from './ContinueOn';
import TokenPrompt from './TokenPrompt';
import { NextStepChoices, OWN_REPLY_PLACEHOLDER, SuggestionChip, composerKeyDown } from './ComposerSuggestion';
import MicButton from './MicButton';
import { MinimisedPanel, PanelHead } from './PanelChrome';
import { visibleSuggestion } from '../lib/composer';
import type { DictationState } from '../hooks/useDictation';
import { useSpawn } from '../hooks/useSpawn';
import { useShowComposer } from '../hooks/useShowComposer';
import type { ContinueOffer } from '../lib/continueOn';
import { collapsedSummary } from '../lib/panelCollapse';
import { resumeErrorText } from '../lib/resume';
import { PROMPT_CAP } from '../lib/spawnOptions';
import type { Session, WrapUpNextStep } from '../../../shared/types';

/**
 * How long the "resuming" note stands in for the row waking up. A healthy
 * resume shows activity well inside this (the drawer live-tails every poll);
 * past it the composer returns so a silently failed resume can be retried —
 * the failed launch itself is also visible as a phantom row in the list.
 */
const SENT_RESET_MS = 15_000;

/**
 * The composer for an ENDED dashboard session — the counterpart to
 * `MessagePanel`, which needs the session still holding a reply window. This
 * one needs the opposite (nothing pending, turn over — `resumeEligible`
 * decides, in the drawer): it POSTs `/api/spawn` with `resume: session.id`,
 * which relaunches `claude -p --resume <id>` in the session's own cwd; the
 * transcript keeps its id, so this very drawer live-tails the continuation.
 */
export default function ResumePanel({ session, text, setText, dictation, onComposer, onAside, suggestion, nextStep = null, continueOn = null, onDraft }: {
  session: Session;
  /** The follow-up typed so far. ChatDrawer holds it, so it outlives this panel: text begun in a reply window is here once the window ends. */
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  /** The take that fills `text`, held beside it for the same reason. */
  dictation: DictationState;
  /** Told whether the composer, and so its mic, is on screen; `false` on unmount (as `MessagePanel`'s). */
  onComposer: (shown: boolean) => void;
  /** Takes the typed text a next-step tap is about to replace. */
  onAside: (text: string) => void;
  /** The last turn's suggested reply (`latestSuggestion`), offered on Tab only where `visibleSuggestion` says the panel shows it. */
  suggestion: string | null;
  /** The waiting turn's next-step box (`latestNextStep`): drawn above the composer as a choice list. */
  nextStep?: WrapUpNextStep | null;
  /** The other accounts this session can go on with, null for none (`continueOffer`). */
  continueOn?: ContinueOffer | null;
  /** Told whether this panel holds unsent text, and `false` on unmount: ChatDrawer's stray exits stay shut while it does. */
  onDraft?: (held: boolean) => void;
}) {
  const { launch, pending, error, needsToken, setToken } = useSpawn();
  // Two starts of one session: the second is refused, and its reason would read as the first one's.
  const [continuing, setContinuing] = useState(false);
  const busy = pending || continuing;
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const showComposer = useShowComposer(() => boxRef.current);
  const accept = (s: string) => {
    setText(s);
    showComposer();
  };
  const offered = visibleSuggestion(suggestion, nextStep);
  const [sent, setSent] = useState(false);
  const [minimised, setMinimised] = useState(false);
  const draft = text.trim() !== '';
  useEffect(() => { onDraft?.(draft); return () => onDraft?.(false); }, [draft, onDraft]);

  const composing = !sent && !minimised;
  useLayoutEffect(() => { onComposer(composing); return () => onComposer(false); }, [composing, onComposer]);

  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(false), SENT_RESET_MS);
    return () => clearTimeout(timer);
  }, [sent]);

  function onStarted() {
    setSent(true);
    setText(cur => (cur === text ? '' : cur));
  }

  async function onSend() {
    const result = await launch({ prompt: text, resume: session.id });
    if (result?.surface === 'dashboard') onStarted();
  }

  if (sent) {
    return (
      <div className="qpanel sent">
        <span className="qp-note">✓ Resuming · the session is picking your follow-up back up</span>
      </div>
    );
  }

  if (minimised) {
    return (
      <MinimisedPanel
        badge="session ended"
        summary={collapsedSummary({ kind: 'resume' })}
        tone="resume"
        onExpand={() => setMinimised(false)}
      />
    );
  }

  return (
    <div className="qpanel resume">
      <PanelHead badge="session ended" hint="send a follow-up to resume it" onMinimise={() => setMinimised(true)} locked={busy} />

      {continueOn && (
        <ContinueOn
          s={session} offer={continueOn} prompt={text} disabled={pending}
          onStart={step => { setContinuing(step === 'sent'); if (step === 'started') onStarted(); }}
        />
      )}

      {needsToken && <TokenPrompt onSave={setToken} />}

      {error && <div className="qp-note">{resumeErrorText(error)}</div>}

      {nextStep && <NextStepChoices nextStep={nextStep} text={text} disabled={busy} onPick={accept} onAside={onAside} />}

      <textarea
        ref={boxRef}
        className="qp-feedback"
        maxLength={PROMPT_CAP}
        rows={3}
        placeholder={nextStep ? OWN_REPLY_PLACEHOLDER : suggestion ?? 'Follow-up for this session (resumes it with this as your next message)'}
        value={text}
        disabled={busy}
        onChange={e => setText(e.target.value)}
        onKeyDown={composerKeyDown({
          text, suggestion: offered, canSend: !busy && !!text.trim(), onSend: () => void onSend(), onAccept: accept
        })}
      />

      {offered && !text && !nextStep?.choices.length && <SuggestionChip suggestion={offered} disabled={busy} onAccept={accept} />}

      <div className="qp-actions">
        <MicButton dictation={dictation} disabled={busy} />
        <button
          type="button"
          className="qp-send"
          disabled={busy || !text.trim()}
          onClick={() => void onSend()}
        >
          {pending ? 'resuming…' : 'resume session'}
        </button>
      </div>
    </div>
  );
}
