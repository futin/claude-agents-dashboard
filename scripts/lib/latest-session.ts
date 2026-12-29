/**
 * latest-session.ts — the resolver behind `pnpm session-analytics --latest`, the TS twin of kaizen.mjs's `resolveLatest`.
 *
 * A transcript matches when its first non-empty `cwd` equals the given cwd (both through `normCwd`) — the `cwd` `analyzeSession` reports. It is read with
 * `firstRecordedCwd`, which stops at the line that has it, so a candidate costs the head of one file, never a parse of the whole session (#1005).
 */

import { normCwd } from '../../server/lib/paths.js';
import { listTranscripts, type TranscriptRef } from '../../server/lib/scan.js';
import { firstRecordedCwd } from '../../server/lib/transcript-head.js';

/** The newest transcript under `root` launched in `cwd`. */
export function resolveLatest({ root, cwd }: { root: string; cwd: string }): { match: TranscriptRef | null } {
  const here = normCwd(cwd);
  for (const ref of listTranscripts(root).sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const first = firstRecordedCwd(ref.file);
    if (first && normCwd(first) === here) return { match: ref };
  }
  return { match: null };
}
