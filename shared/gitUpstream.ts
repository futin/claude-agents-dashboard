/**
 * gitUpstream.ts — the one rule for which upstream of the current branch counts (zero deps): the branch's own, never `origin/<trunk>`. Shared so the board's
 * chip and level rule, Matrix, the Sync menu, the quick pull and push behind it (`server/lib/git-quick.ts`) and the hub widget (`server/lib/hub-widgets.ts`)
 * cannot disagree about the same repo. `test/guards/git-upstream.test.ts` keeps copies out.
 */
import type { RepoGitStats } from './types.js';

type OkRepo = Extract<RepoGitStats, { state: 'ok' }>;

/** Whether `upstream` (a short name, `origin/main`) is the trunk's own remote branch. False when no trunk is known. */
export function isTrunkUpstream(upstream: string, trunk: string | null): boolean {
  return trunk !== null && upstream === `origin/${trunk}`;
}

/**
 * The branch's upstream, or null when it has none, the field is absent (an older server), or it is `origin/<trunk>` itself: the branch's own row in
 * `branches` already counts it against the trunk. Unlike `gitUpstreamShown`, a level (0 / 0) upstream stays: Inspector's list figure reads it.
 */
export function gitTracked(r: OkRepo): NonNullable<OkRepo['currentVsUpstream']> | null {
  const u = r.currentVsUpstream ?? null;
  return u === null || isTrunkUpstream(u.upstream, r.trunk) ? null : u;
}

/** The upstream facts the page draws: `gitTracked` without a level (0 / 0) one, which has nothing to say. The chip and the level rule both read this. */
export function gitUpstreamShown(r: OkRepo): NonNullable<OkRepo['currentVsUpstream']> | null {
  const u = gitTracked(r);
  return u !== null && u.counts !== null && u.counts.ahead === 0 && u.counts.behind === 0 ? null : u;
}
