/**
 * transcript-listing.ts — one held listing of the transcript tree, shared by every request path, the sessions poll included.
 *
 * The `/api/sessions` poll reads it with a 1 s max age (`POLL_LISTING_MAX_AGE_MS`), so each tab's poll still lists fresh while a second tab and the hub
 * tile inside the same second share one walk (`docs/subsystems/sessions.md`). Session lookups, the pin and management lists and the routine pin checks
 * read it with the default {@link LISTING_MAX_AGE_MS} instead of each walking the tree again — a pin toggle used to list it four times (43–55 ms warm
 * here, 2026-11-15, 656 transcripts; 7.5–14 ms with one listing). The first caller past its max age takes one fresh walk and the rest share it.
 *
 * `listTranscripts` in `scan.ts` is the walk behind every held listing. Its readdirs are gated by directory mtime (`dir-cache.ts`), so a new or deleted
 * file shows on the next walk. The held listing walks it with tiered stats (#662, `StatTiers`): every file seen within {@link HOT_AFTER_MS} is stat-ed on
 * every walk — every row the sessions poll can show, since its lookback is shorter — while the long-idle rest is re-stat-ed round-robin over
 * {@link COLD_CYCLE_MS}. So a held ref of a file idle for more than {@link HOT_AFTER_MS} can be up to one cold cycle stale in `size` and `mtimeMs`: an
 * append to it reaches the listing at most {@link COLD_CYCLE_MS} late, and is hot from then on. Measured here 2026-12-01: 3,533 transcripts, 308 touched
 * in the last 7 days. `resolveTranscript` (which re-stats what it returns) and `readTranscript` (which stats the file itself) are unaffected.
 */

import { createStatTiers, findTranscript, listTranscripts, restatRef } from './scan.js';
import type { StatTiers, TranscriptRef } from './scan.js';

/** How old a held listing may be and still be served — the sessions poll interval, so a polling tab keeps it fresh. */
export const LISTING_MAX_AGE_MS = 3000;

/** A file whose last-seen mtime is within this of the walk is stat-ed on every walk: 7 days, comfortably above the sessions poll's 48 h default lookback. */
export const HOT_AFTER_MS = 7 * 24 * 3600_000;
/** The round-robin over every file idle longer than {@link HOT_AFTER_MS}: each is re-stat-ed at least once per cycle. */
export const COLD_CYCLE_MS = 30_000;

/** One root only: the server lists nothing but `projectsRoot()`, so a call for another root replaces it. */
let held: { root: string; refs: readonly TranscriptRef[]; atMs: number } | null = null;
/** The tier state the held listing's walks share, for the same one root. */
let tiers: { root: string; state: StatTiers } | null = null;

/** The held listing of `root` when it is at most `maxAgeMs` old, else a fresh tiered walk, held and returned. */
export function sharedListing(root: string, nowMs: number = Date.now(), maxAgeMs: number = LISTING_MAX_AGE_MS): readonly TranscriptRef[] {
  if (held && held.root === root) {
    const age = nowMs - held.atMs;
    if (age >= 0 && age <= maxAgeMs) return held.refs;
  }
  if (!tiers || tiers.root !== root) tiers = { root, state: createStatTiers({ hotAfterMs: HOT_AFTER_MS, coldCycleMs: COLD_CYCLE_MS }) };
  const refs = listTranscripts(root, tiers.state, nowMs);
  held = { root, refs, atMs: nowMs };
  return refs;
}

/** Hold a listing the caller already took. */
export function publishListing(root: string, refs: readonly TranscriptRef[], atMs: number = Date.now()): void {
  held = { root, refs, atMs };
}

/** Test seam: forget the held listing and its tier state, so the next walk stats every file. */
export function resetListingCache(): void {
  held = null;
  tiers = null;
}

/**
 * {@link findTranscript} answered from the held listing: the refs it holds for `id`, each stat-ed again so size and mtime are current, newest half
 * per id. An id the listing does not hold, or whose files have all gone, falls back to `findTranscript`'s name walk, so a session created after the
 * listing is still found on its first request. The path always comes from an enumeration and is never joined from the id.
 *
 * Accepted lag: a split session whose second half starts in a new dir resolves to the old half until the next listing, at most 3 s.
 */
export function resolveTranscript(root: string, id: string, nowMs?: number): TranscriptRef | undefined {
  const fresh: TranscriptRef[] = [];
  for (const ref of sharedListing(root, nowMs)) {
    if (ref.id !== id) continue;
    const now = restatRef(ref);
    if (now) fresh.push(now);
  }
  return fresh.length > 0 ? findTranscript(root, id, fresh) : findTranscript(root, id);
}
