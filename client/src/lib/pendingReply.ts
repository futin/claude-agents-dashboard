/**
 * pendingReply.ts — the state machine the three chat-drawer reply panels share (question, plan, message). Apart from React so a node test can pin every
 * transition; `hooks/usePendingReply.ts` holds the React state and applies what these return.
 *
 * Each panel names its "accepted" phase itself — `submitted` for a question, `sent` for a plan or a message — so every function that can land there takes
 * that name as `sent`, and the panels' own phase types stay as they were.
 */

import type { WriteResult } from './postWrite';
import { guardRefusalText, refusalFlags } from './writeRefusal';

export type ReplyOutcome = 'ok' | 'gone' | 'token' | 'read-only' | 'error';

/** A panel's phase: `S` is its own name for the accepted phase. */
export type ReplyPhase<S extends string> = 'idle' | 'submitting' | S | 'gone';

/** What a send or a dismiss changes. A key left out means "leave as is". */
export interface ReplyPatch<S extends string> {
  phase: ReplyPhase<S>;
  needsToken?: boolean;
  readOnly?: boolean;
  /** The request guard's refusal text to show (a host not in ALLOWED_HOSTS, a cross-site request), or null to clear it. */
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

/** The request guard's text when a 403 came from it rather than from the write gate, else null. A guard 403 is an `'error'` outcome with this text. */
export function replyRefusedText(result: WriteResult): string | null {
  return result.status === 403 ? guardRefusalText(result.body) : null;
}

/**
 * After a send: success clears both flags, and each refusal sets its own flag and clears the other. Only an error shows `refused` (the guard's text,
 * null for any other failure); every other outcome clears it, so a guard note never outlives the request that earned it.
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
 * After a dismiss: either way the panel goes away, dismissed here or already over. Unlike `afterSend`, a refusal sets only its own flag and leaves the
 * other as it was, and a success touches neither. The guard text follows `afterSend`'s rule: an error shows `refused`, every other outcome clears it.
 */
export function afterDismiss(outcome: ReplyOutcome, refused: string | null = null): ReplyPatch<never> {
  switch (outcome) {
    case 'ok': return { phase: 'idle', clearPending: true, refused: null };
    case 'token': return { phase: 'idle', needsToken: true, refused: null };
    case 'read-only': return { phase: 'idle', readOnly: true, refused: null };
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
