/**
 * pollSeq.ts — kept apart from `routines.ts` so `useSessions`, in the eager Sessions bundle, can use it without pulling the lazy Routines section's view
 * logic in with it. `routines.ts` re-exports it for the Routines hooks and their tests.
 */
import { noteServerDate } from './serverClock';

/**
 * The poll hooks' ordering rule, apart from React. A timed or visibility tick (`next(false)`) is skipped while a fetch is out, so a slow 90-day fold is not
 * piled on; `refresh()` (`next(true)`) always goes, because its caller just changed something the fetch in flight may predate. Each fetch carries the number
 * `next` gave it, and `settle` says whether its answer is still the newest issued: only then may the hook apply it, so an older fold resolving late can never
 * overwrite a newer one. A superseded fetch settles as stale and leaves the in-flight flag to the newest. Only a fetch settling opens the skip again, so one
 * that never settles would stop the poll for good: every guarded poll goes through {@link pollFetch}.
 */
export function createPollSeq(): { next(force: boolean): number | null; settle(seq: number): boolean } {
  let issued = 0;
  let inFlight = false;
  return {
    next(force) {
      if (inFlight && !force) return null;
      inFlight = true;
      return ++issued;
    },
    settle(seq) {
      if (seq !== issued) return false;
      inFlight = false;
      return true;
    }
  };
}

/**
 * A one-shot request's ordering rule, apart from React, for a fetch the user starts (a click, not a tick): every `next()` goes — nothing is skipped — and
 * supersedes the ones before it; `cancel()` supersedes every request out, for a close that must not be undone when a late answer lands. A caller applies
 * its answer only while `isLatest` holds for the number `next` gave it.
 */
export function createLatest(): { next(): number; cancel(): void; isLatest(seq: number): boolean } {
  let issued = 0;
  return {
    next: () => ++issued,
    cancel: () => { issued++; },
    isLatest: seq => seq === issued
  };
}

/** Clears a legitimately slow answer: a too-short bound would turn a slow board into one that never updates. The cost is a hang taking this long to show. */
export const POLL_TIMEOUT_MS = 30_000;

/**
 * `fetch` for a one-shot GET (a page load, a click), bounded like a poll: a server that accepts the socket and goes quiet would otherwise leave the hook on
 * its loading state for good. The signal also fails a stalled body read, so the caller's `res.json()` is bounded too; a timeout rejects like any failed
 * fetch. Every GET a hook or component sends goes through this or {@link pollFetch} (`test/guards/poll-hooks.test.ts`), which is why the server clock is
 * read here, from the answer's `Date` header (`serverClock.ts`).
 */
export async function boundedFetch(url: string, timeoutMs = POLL_TIMEOUT_MS, headers?: Record<string, string>): Promise<Response> {
  const res = await fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(timeoutMs) });
  // `headers?.get?.` because test doubles answer without them.
  noteServerDate(res.headers?.get?.('date'));
  return res;
}

/** `fetch` for a guarded poll: {@link boundedFetch} under the name the poll hooks read, so the two bounds cannot drift. A timeout reads as any failed poll. */
export function pollFetch(url: string, timeoutMs = POLL_TIMEOUT_MS): Promise<Response> {
  return boundedFetch(url, timeoutMs);
}
