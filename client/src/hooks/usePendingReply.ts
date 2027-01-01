import { useCallback, useEffect, useRef, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { useSettings } from './useSettings';
import { failedWriteText, postWrite } from '../lib/postWrite';
import { afterDismiss, afterPoll, afterSend, canSend, replyOutcome } from '../lib/pendingReply';
import { createPollSeq, pollFetch } from '../lib/pollSeq';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import type { ReplyOutcome, ReplyPatch, ReplyPhase } from '../lib/pendingReply';
import type { SessionMessage, SessionPlan, SessionQuestion } from '../../../shared/types';

/** What each `/api/sessions/:id/<pollPath>` answers: `serveSessionQuestion`, `serveSessionPlan` and `serveSessionMessage` in `server/api.ts`. */
export interface PendingReplyPolls {
  question: SessionQuestion;
  plan: SessionPlan;
  message: SessionMessage;
}

export type PendingPollPath = keyof PendingReplyPolls;

/** The entry a poll path holds while a reply is awaited. */
export type PendingOf<P extends PendingPollPath> = NonNullable<PendingReplyPolls[P]['pending']>;

export interface PendingReplyOptions<P extends PendingPollPath, S extends string> {
  /** The session the drawer shows. */
  id: string;
  /** `/api/sessions/:id/<pollPath>` answers `{ id, pending, error? }`. */
  pollPath: P;
  /** `/api/sessions/:id/<answerPath>` takes the reply. */
  answerPath: string;
  /** The pending entry's own id — a new one resets the panel. */
  idOf: (pending: PendingOf<P>) => string;
  /** This panel's name for the accepted phase. */
  sentPhase: S;
  /** Called when the panel resets: a new session id, or a new reply id replacing the old one. */
  onFresh?: () => void;
}

export interface PendingReplyControl<P extends PendingPollPath, S extends string> {
  pending: PendingOf<P> | null;
  /** A poll has answered for this session: until then a null `pending` is not known to mean that nothing waits. */
  answered: boolean;
  phase: ReplyPhase<S>;
  needsToken: boolean;
  readOnly: boolean;
  /** Why the last send or dismiss failed when it was no token or read-only refusal, shown as a note; null when none. */
  refused: string | null;
  setToken: (t: string) => void;
  /**
   * Post `bodyOf(pending)` as the reply. A no-op unless `canSend(pending, phase, text)`; leave `text` out to skip the blank check. `onOk` runs on success,
   * in the same update as the accepted phase. A result that ends once another reply is on screen is dropped whole, `onOk` included. Only `onAccepted` still
   * runs then: what was sent did arrive, so whoever holds the text can let it go.
   */
  send: <B>(bodyOf: (pending: PendingOf<P>) => B, opts?: { text?: string; onOk?: () => void; onAccepted?: () => void }) => Promise<void>;
  /** Post `bodyOf(pending)` as a dismissal; a late result is dropped as `send`'s is. */
  dismiss: <B>(bodyOf: (pending: PendingOf<P>) => B) => Promise<void>;
}

/**
 * The poll-and-reply loop behind `usePendingQuestion`, `usePendingPlan` and `usePendingMessage`. Polls the pending store while the drawer is open and posts
 * the user's reply back; every decision is `lib/pendingReply.ts`'s, so this holds only the React state and the requests.
 *
 * The poll is also how a panel disappears: any resolution (answered here or in the terminal, expired, hook gone) empties the store, so `pending` goes null.
 */
export function usePendingReply<P extends PendingPollPath, S extends string>(
  { id, pollPath, answerPath, idOf, sentPhase, onFresh }: PendingReplyOptions<P, S>
): PendingReplyControl<P, S> {
  const [pending, setPending] = useState<PendingOf<P> | null>(null);
  const [answered, setAnswered] = useState(false);
  const [phase, setPhase] = useState<ReplyPhase<S>>('idle');
  const [needsToken, setNeedsToken] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // Only used when the write gate wants a token from this browser (a LAN client, a container, tailnet trust off). One token for all three panels.
  const [token, setToken] = useAnswerToken();
  const { settings: { refreshMs } } = useSettings();

  /** The reply id the current phase refers to. */
  const phaseFor = useRef<string | null>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Refs, so a caller passing fresh closures each render does not restart the poll.
  const idOfRef = useRef(idOf);
  idOfRef.current = idOf;
  const onFreshRef = useRef(onFresh);
  onFreshRef.current = onFresh;
  /** The current poll loop's read; a no-op once the panel unmounts. */
  const readRef = useRef<(force: boolean) => void>(() => {});

  // Kept separate from the poll below: retuning the refresh rate restarts the
  // interval, and it must not wipe the panel of a reply already on screen.
  useEffect(() => {
    setPending(null);
    setAnswered(false);
    setPhase('idle');
    setRefused(null);
    onFreshRef.current?.();
    phaseFor.current = null;
  }, [id]);

  useEffect(() => {
    let live = true;
    // A tick is skipped while a request is out, and an answer a newer one superseded is dropped. A dismiss forces a read (`dismiss` below), so a poll sent
    // before it can never put the dismissed panel back.
    const seq = createPollSeq();

    async function poll(force: boolean): Promise<void> {
      const mine = seq.next(force);
      if (mine === null) return;
      let body: PendingReplyPolls[P] | null = null;
      try {
        const res = await pollFetch(`/api/sessions/${encodeURIComponent(id)}/${pollPath}`);
        body = (await res.json()) as PendingReplyPolls[P];
      } catch {
        seq.settle(mine);
        return; // keep the last snapshot; the next tick retries
      }
      if (!seq.settle(mine) || !live || !body || body.error) return;

      const next = body.pending;
      setPending(next);
      setAnswered(true);
      const before = phaseFor.current;
      const nextId = next ? idOfRef.current(next) : null;
      const step = afterPoll(before, nextId, 'idle', sentPhase);
      phaseFor.current = step.phaseFor;
      setPhase(cur => afterPoll(before, nextId, cur, sentPhase).phase);
      if (step.fresh) {
        setRefused(null); // a failure note belongs to the reply it failed on, not the next one
        onFreshRef.current?.();
      }
    }

    readRef.current = force => void poll(force);
    const stop = startVisiblePoll({ ...documentVisibility(), poll: () => void poll(false), intervalMs: refreshMs });
    return () => {
      live = false;
      readRef.current = () => {};
      stop();
    };
  }, [id, pollPath, sentPhase, refreshMs]);

  const apply = useCallback((patch: ReplyPatch<S>) => {
    if (patch.needsToken !== undefined) setNeedsToken(patch.needsToken);
    if (patch.readOnly !== undefined) setReadOnly(patch.readOnly);
    if (patch.refused !== undefined) setRefused(patch.refused);
    setPhase(patch.phase);
    if (patch.clearPending) setPending(null);
  }, []);

  /** Post `body` for the reply `current`. Null when that reply is not the one on screen, before the POST (nothing is sent) or by the time it ends. */
  const post = useCallback(async (
    current: PendingOf<P>, body: unknown, onAccepted?: () => void
  ): Promise<{ outcome: ReplyOutcome; refused: string | null } | null> => {
    const replyId = idOfRef.current(current);
    // A poll can swap the reply just before the render that shows it: 'submitting' would then stick on the new one, its result being dropped below.
    if (phaseFor.current !== replyId) return null;
    setPhase('submitting');
    const result = await postWrite(`/api/sessions/${encodeURIComponent(id)}/${answerPath}`, { token: tokenRef.current, body });
    const outcome = replyOutcome(result);
    if (outcome === 'ok') onAccepted?.();
    if (phaseFor.current !== replyId) return null;
    return { outcome, refused: outcome === 'error' ? failedWriteText(result) : null };
  }, [id, answerPath]);

  const send = useCallback(async <B>(bodyOf: (pending: PendingOf<P>) => B, opts: { text?: string; onOk?: () => void; onAccepted?: () => void } = {}): Promise<void> => {
    const current = pending;
    if (!current || !canSend(current, phase, opts.text)) return;
    const result = await post(current, bodyOf(current), opts.onAccepted);
    if (!result) return;
    if (result.outcome === 'ok') opts.onOk?.();
    apply(afterSend(result.outcome, sentPhase, result.refused));
  }, [pending, phase, post, apply, sentPhase]);

  const dismiss = useCallback(async <B>(bodyOf: (pending: PendingOf<P>) => B): Promise<void> => {
    const current = pending;
    if (!current || !canSend(current, phase)) return;
    const result = await post(current, bodyOf(current));
    if (!result) return;
    apply(afterDismiss(result.outcome, result.refused));
    // Only when accepted: after a 'gone' an immediate null answer would take the "answered elsewhere" note away at once.
    if (result.outcome === 'ok') readRef.current(true);
  }, [pending, phase, post, apply]);

  return { pending, answered, phase, needsToken, readOnly, refused, setToken, send, dismiss };
}
