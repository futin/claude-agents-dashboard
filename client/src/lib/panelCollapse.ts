/**
 * panelCollapse.ts — the one line a minimised pinned panel leaves behind.
 *
 * A pinned panel floats over the transcript and may grow to the column's full
 * height, so a multi-question ask can cover the chat body — exactly when the
 * reader needs to scroll the transcript back to decide what to answer.
 * Minimising drops the panel to a single row, and this is the text on it: what
 * is waiting, and how urgent it is. Pure, so it can be tested without a DOM.
 */

/** Which panel is minimised, plus whatever its stub has to say. */
export type CollapsedPanel =
  | { kind: 'question'; questions: number }
  | { kind: 'plan' }
  | { kind: 'message'; secsLeft: number }
  | { kind: 'resume' };

/** Whole seconds until `deadlineMs`, rounded up and clamped at 0 — the reply window's countdown, both stamps on this browser's clock. */
export function secsLeftAt(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

/**
 * The reply window's deadline on this browser's clock: the server's `remainingMs` anchored at `nowMs`, the moment the answer arrived, so a client clock
 * that runs ahead or behind the server's cannot shift it. An older server sends no `remainingMs`, and its absolute `expiresAt` is the fallback.
 */
export function replyDeadlineMs(pending: { expiresAt: string; remainingMs?: unknown }, nowMs: number): number {
  return typeof pending.remainingMs === 'number' ? nowMs + pending.remainingMs : Date.parse(pending.expiresAt);
}

/** Seconds as a compact countdown — `45s`, `2m`. Never negative. */
export function fmtLeft(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return s >= 120 ? `${Math.floor(s / 60)}m` : `${s}s`;
}

export function collapsedSummary(panel: CollapsedPanel): string {
  switch (panel.kind) {
    case 'question': {
      // Clamped: a stub reading "0 questions" would be worse than one that
      // under-promises, and the store never holds an empty question set.
      const n = Math.max(1, Math.floor(panel.questions));
      return `${n} question${n === 1 ? '' : 's'} · tap to answer`;
    }
    case 'plan':
      return 'plan waiting · revise from here';
    case 'message':
      return `closes in ${fmtLeft(panel.secsLeft)}`;
    case 'resume':
      return 'tap to send a follow-up';
  }
}
