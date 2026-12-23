/**
 * serverClock.ts — the one clock the client compares server times with (`docs/subsystems/sessions.md`). Every answer carries the server's time in its
 * standard `Date` header, so `boundedFetch` can tell this module how far the browser's clock is off, and a phone a minute ahead reads the same ages,
 * durations and resets as a laptop whose clock is right. Pure: no React, no DOM.
 */

/** The header has whole seconds only, so a smaller difference is rounding and travel time, and a browser in sync reads exactly its own clock. */
const NOISE_MS = 2_000;

/** How far the browser's clock is ahead of the server's; negative when it is behind. 0 until the first answer. */
let aheadMs = 0;

/** Learn the difference from an answer's `Date` header and the browser's clock at its arrival. A missing or unreadable header changes nothing. */
export function noteServerDate(header: string | null | undefined, receiptMs = Date.now()): void {
  const serverMs = header ? Date.parse(header) : NaN;
  if (!Number.isFinite(serverMs)) return;
  const diff = receiptMs - serverMs;
  aheadMs = Math.abs(diff) < NOISE_MS ? 0 : diff;
}

/** `Date.now()` on the server's clock. Use it wherever a time the server sent is compared with now; `Date.now()` is for timing the browser's own events. */
export function serverNow(): number {
  return Date.now() - aheadMs;
}

/** Test hook: forget the difference, as before the first answer. */
export function _resetServerClock(): void {
  aheadMs = 0;
}
