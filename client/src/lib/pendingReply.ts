/**
 * pendingReply.ts — the state machine the three chat-drawer reply panels share (question, plan, message). Apart from React so a node test can pin every
 * transition; `hooks/usePendingReply.ts` holds the React state and applies what these return.
 *
 * Each panel names its "accepted" phase itself — `submitted` for a question, `sent` for a plan or a message — so every function that can land there takes
 * that name as `sent`, and the panels' own phase types stay as they were.
 */

import type { WriteResult } from './postWrite';
import { refusalFlags } from './writeRefusal';

export type ReplyOutcome = 'ok' | 'gone' | 'token' | 'read-only' | 'error';

/** A panel's phase: `S` is its own name for the accepted phase. */
export type ReplyPhase<S extends string> = 'idle' | 'submitting' | S | 'gone';

/** What a send or a dismiss changes. A key left out means "leave as is". */
export interface ReplyPatch<S extends string> {
  phase: ReplyPhase<S>;
  needsToken?: boolean;
  readOnly?: boolean;
  /** Why the send or dismiss failed (`failedWriteText`), or null to clear it. */
  refused?: string | null;
  /** The reply is over here: drop `pending` without waiting for the next poll. */
  clearPending?: boolean;
}

/** How one answer POST ended. 404 (nothing waiting) and 409 (a newer one now) both mean the reply on screen is no longer answerable. */
export function replyOutcome(result: WriteResult): ReplyOutcome {
  if (result.status === 200) return 'ok';
  if (result.refusal === 'read-only') return 'read-only';
  if (result.refusal === 'token') return 'token';
  if (result.status === 404 || result.status === 409) return 'gone';
  return 'error';
}

/**
 * After a send: success clears both flags, and each refusal sets its own flag and clears the other. Only an error shows `refused`, the reason it
 * failed, and leaves the flags as they were; every other outcome clears it, so the note never outlives the request that earned it.
 */
export function afterSend<S extends string>(outcome: ReplyOutcome, sent: S, refused: string | null = null): ReplyPatch<S> {
  switch (outcome) {
    case 'ok': return { phase: sent, needsToken: false, readOnly: false, refused: null };
    case 'token':
    case 'read-only': return { phase: 'idle', ...refusalFlags(outcome), refused: null };
    case 'gone': return { phase: 'gone', refused: null };
    default: return { phase: 'idle', refused };
  }
}

/**
 * After a dismiss: accepted, the panel goes away without waiting for the poll. The flags and `refused` follow `afterSend`'s rules, so the next reply never
 * opens on a refusal that has since been lifted.
 */
export function afterDismiss(outcome: ReplyOutcome, refused: string | null = null): ReplyPatch<never> {
  switch (outcome) {
    case 'ok': return { phase: 'idle', clearPending: true, needsToken: false, readOnly: false, refused: null };
    case 'token':
    case 'read-only': return { phase: 'idle', ...refusalFlags(outcome), refused: null };
    case 'gone': return { phase: 'gone', refused: null };
    default: return { phase: 'idle', refused };
  }
}

/**
 * After a poll answered. `phaseFor` is the reply id the current phase refers to, `nextId` the one waiting now (null when none is). When the wait is over a
 * fresh accepted banner stays and anything else resets; a different id waiting resets the panel, and `fresh` says so.
 */
export function afterPoll<S extends string>(
  phaseFor: string | null, nextId: string | null, phase: ReplyPhase<S>, sent: S
): { phaseFor: string | null; phase: ReplyPhase<S>; fresh: boolean } {
  if (nextId === null) {
    return { phaseFor, phase: phaseFor !== null && phase !== sent ? 'idle' : phase, fresh: false };
  }
  if (phaseFor !== nextId) return { phaseFor: nextId, phase: 'idle', fresh: true };
  return { phaseFor, phase, fresh: false };
}

/** Whether a send or dismiss may start: something is pending, no POST is out, and `text`, when given, is not blank. */
export function canSend(pending: unknown, phase: string, text?: string): boolean {
  if (!pending || phase === 'submitting') return false;
  return text === undefined || text.trim() !== '';
}

/**
 * Whether a message or plan panel holds unsent text, for ChatDrawer's stray-exit guard. The panel outlives its composer (the gone and sent notes, or
 * nothing), so text left behind stops counting once no composer shows it; a POST still out does not stop it, since the text is still in the box.
 */
export function replyDraftHeld(pending: unknown, phase: string, text: string): boolean {
  return !!pending && phase !== 'gone' && phase !== 'sent' && text.trim() !== '';
}

/** A text a plan or question panel keeps after the reply it was typed for, `id`, went away unsent. */
export interface UnsentText { id: string | null; text: string }

/**
 * The texts a panel keeps, oldest first: `kept` with `text`, typed for the reply `id`, below it. Nothing but spaces is not kept. The same array comes back
 * when nothing changed, so a state update with it does not render again.
 */
export function keepUnsent(kept: readonly UnsentText[], id: string | null, text: string): readonly UnsentText[] {
  return text.trim() === '' ? kept : [...kept, { id, text }];
}

/**
 * `kept` without the `text` that the server has now accepted for the reply `id`: a poll can take a reply off the screen, and so put its text in the note,
 * before the server's yes is in. The same words typed for another reply were still never sent, so they stay.
 */
export function dropSent(kept: readonly UnsentText[], id: string | null, text: string): readonly UnsentText[] {
  const at = kept.map(k => k.id === id && k.text === text).lastIndexOf(true);
  return at === -1 ? kept : kept.filter((_, i) => i !== at);
}
