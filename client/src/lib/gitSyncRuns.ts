/**
 * gitSyncRuns.ts — what a new sessions payload does to the remembered Git Sync runs, and the launch that is still waiting for its answer. Kept apart from
 * `useGitSync` so the transition is tested without React (`test/git/git-sync-client.test.ts`), and so a launch outlives the page that sent it.
 */

import type { SessionsResponse } from '../../../shared/types';
import { SYNC_RUNS_KEY, parseSyncRuns, syncPhase, type OkRepo, type SyncRun, type SyncRuns } from './gitSync';
import { readPersisted, writePersisted } from './persistedValue';

/**
 * What a mounted Git page is told when a launch starts or settles: the repo's run as it stands now (null: forget it) and the note to show (null: nothing to
 * say, not a clear).
 */
export type SyncLaunchWatcher = (toplevel: string, run: SyncRun | null, note: string | null) => void;

/** How a launch settled. No `sessionId` and not `mayHaveRun` is a definite refusal, the only end that forgets the run at once. */
export interface SyncLaunchEnd { sessionId: string | null; mayHaveRun: boolean; note: string | null }

/** The sync launch that is out, null when none is. Module level: the page may be left, and opened again, before the answer. */
let launching: { toplevel: string; run: SyncRun } | null = null;
/** The note of a launch that settled while no Git page was mounted, held for the next one to take. */
let heldNote: string | null = null;
const watchers = new Set<SyncLaunchWatcher>();

export function syncLaunching(): string | null {
  return launching?.toplevel ?? null;
}

export function watchSyncLaunch(fn: SyncLaunchWatcher): () => void {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

/** The note no page has shown yet, given once. */
export function takeSyncNote(): string | null {
  const note = heldNote;
  heldNote = null;
  return note;
}

/** `runs` with the repo's run set, or with `null` its unanswered launch dropped; a run that has a session is never dropped here. */
export function withSyncRun(runs: SyncRuns, toplevel: string, run: SyncRun | null): SyncRuns {
  if (run !== null) return { ...runs, [toplevel]: run };
  if (runs[toplevel]?.sessionId !== '') return runs;
  const { [toplevel]: _, ...rest } = runs;
  return rest;
}

/** Stored here, not through a page's state: a page that was left writes nothing any more, and Sync would be offered again. */
function record(toplevel: string, run: SyncRun | null, note: string | null): void {
  const storage = () => (typeof localStorage === 'undefined' ? undefined : localStorage);
  writePersisted(storage, SYNC_RUNS_KEY, withSyncRun(parseSyncRuns(readPersisted<unknown>(storage, SYNC_RUNS_KEY, {})), toplevel, run));
  heldNote = watchers.size === 0 ? note : null;
  for (const fn of watchers) fn(toplevel, run, note);
}

/**
 * Remembers the launch before its POST goes out, with no session yet: a page reloaded before the answer, or another tab, finds the run and offers no second
 * sync. If no answer ever names the session, the run ends after `SYNC_NEVER_SEEN_TTL_MS`, so a launch that never happened blocks Sync no longer than that.
 */
export function beginSyncLaunch(repo: Pick<OkRepo, 'toplevel' | 'dirName' | 'name'>): void {
  const run: SyncRun = { sessionId: '', dirName: repo.dirName, name: repo.name, launchedAtMs: Date.now(), seen: false };
  launching = { toplevel: repo.toplevel, run };
  record(repo.toplevel, run, null);
}

/** The launch settled: its run gets the session, stays as it is when the session may be running, or is forgotten on a definite refusal. */
export function endSyncLaunch({ sessionId, mayHaveRun, note }: SyncLaunchEnd): void {
  if (launching === null) return;
  const { toplevel, run } = launching;
  launching = null;
  record(toplevel, sessionId !== null ? { ...run, sessionId, launchedAtMs: Date.now() } : mayHaveRun ? run : null, note);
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
