/**
 * gitSyncRuns.ts — what a new sessions payload does to the remembered Git Sync runs, and the launch that is still waiting for its answer. Kept apart from
 * `useGitSync` so the transition is tested without React (`test/git/git-sync-client.test.ts`), and so a launch outlives the page that sent it.
 */

import type { SessionsResponse } from '../../../shared/types';
import { SYNC_RUNS_KEY, parseSyncRuns, syncPhase, type SyncRun, type SyncRuns } from './gitSync';
import { readPersisted, writePersisted } from './persistedValue';

/** The toplevel whose sync launch is out, null when none is. Module level: the page may be left, and opened again, before the answer. */
let launching: string | null = null;
/** The mounted Git pages, each told when a launch starts (`run` null) and when it settles, with the run it left or null for a refused or failed one. */
const watchers = new Set<(toplevel: string, run: SyncRun | null) => void>();

export function syncLaunching(): string | null {
  return launching;
}

export function watchSyncLaunch(fn: (toplevel: string, run: SyncRun | null) => void): () => void {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

export function beginSyncLaunch(toplevel: string): void {
  launching = toplevel;
  for (const fn of watchers) fn(toplevel, null);
}

/** The launch settled. Its run is stored here, not through a page's state: a page that was left writes nothing any more, and Sync would be offered again. */
export function endSyncLaunch(toplevel: string, run: SyncRun | null): void {
  launching = null;
  if (run !== null) {
    const storage = () => (typeof localStorage === 'undefined' ? undefined : localStorage);
    writePersisted(storage, SYNC_RUNS_KEY, { ...parseSyncRuns(readPersisted<unknown>(storage, SYNC_RUNS_KEY, {})), [toplevel]: run });
  }
  for (const fn of watchers) fn(toplevel, run);
}

export interface Reconciled {
  /** The same object as the input when nothing was dropped or newly marked seen, so the caller can skip a write. */
  runs: SyncRuns;
  /** Toplevels whose run ended: their repos are worth a re-poll. */
  ended: string[];
  /** Runs whose launch failed, for the note. */
  failed: { name: string; error: string | null }[];
}

export function reconcileRuns(runs: SyncRuns, data: SessionsResponse | null, nowMs: number): Reconciled {
  const ended: string[] = [];
  const failed: { name: string; error: string | null }[] = [];
  let next: SyncRuns | null = null;
  for (const [toplevel, run] of Object.entries(runs)) {
    const phase = syncPhase(run, data, nowMs);
    if (phase.kind === 'running' && !run.seen) {
      next ??= { ...runs };
      next[toplevel] = { ...run, seen: true };
      continue;
    }
    if (phase.kind !== 'ended' && phase.kind !== 'failed') continue;
    if (phase.kind === 'ended') ended.push(toplevel);
    else failed.push({ name: run.name, error: phase.error });
    next ??= { ...runs };
    delete next[toplevel];
  }
  return { runs: next ?? runs, ended, failed };
}
