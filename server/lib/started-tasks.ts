/**
 * started-tasks.ts — which proposed tasks this dashboard has started or hidden, and what has become of each proposal. It is what keeps one task from being
 * started twice, so it never guesses: a file it cannot read is not an empty one, and nothing starts until somebody repairs it.
 *
 * Nothing is held in memory. A second dashboard on the same state folder and a restarted one both read what was last written.
 */

import fs from 'node:fs';
import path from 'node:path';

import { transcriptIdOf } from './archived.js';
import { writeFileAtomic } from './atomic-write.js';
import { dashboardStateDir } from './paths.js';
import type { FoldedProposal } from './proposals.js';
import { projectsRoot } from './scan.js';
import { LAUNCH_TTL_MS, launchEntryState, listLaunching } from './spawn.js';
import { TASK_DID_NOT_START } from './task-launch.js';
import { resolveTranscript } from './transcript-listing.js';

/** Gitignored, beside the dashboard's other state files. */
export const STARTED_TASKS_FILE = '.started-tasks.json';

/** How long a proposal can be started, and how long a started one is listed: the desktop app's own limit. */
const TASK_TTL_MS = 7 * 86_400_000;
/** Over {@link TASK_TTL_MS}, so that an entry never goes while its proposal could still be started. */
const ENTRY_TTL_MS = 8 * 86_400_000;

export const TASK_ID_RE = /^task_[0-9a-f]{8}$/;

export type TaskEntry =
  | { state: 'started'; sessionId: string; atMs: number }
  | { state: 'failed'; sessionId: string; atMs: number; error: string }
  | { state: 'hidden'; atMs: number };

const storePath = (): string => path.join(dashboardStateDir(), STARTED_TASKS_FILE);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isEntry(v: unknown): v is TaskEntry {
  if (!isObject(v) || typeof v.atMs !== 'number') return false;
  if (v.state === 'hidden') return true;
  return typeof v.sessionId === 'string' && (v.state === 'started' || (v.state === 'failed' && typeof v.error === 'string'));
}

/** Every entry by task id; empty when there is no file, null when there is one and it cannot be trusted. */
export function readTaskEntries(): Map<string, TaskEntry> | null {
  let tasks: unknown;
  try {
    tasks = (JSON.parse(fs.readFileSync(storePath(), 'utf8')) as { tasks?: unknown } | null)?.tasks;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Map() : null;
  }
  if (!isObject(tasks)) return null;
  const entries = new Map<string, TaskEntry>();
  for (const [taskId, entry] of Object.entries(tasks)) {
    if (!TASK_ID_RE.test(taskId) || !isEntry(entry)) return null;
    entries.set(taskId, entry);
  }
  return entries;
}

/** Put one entry in the file, dropping those past their time. Throws when the file cannot be read or written; the file is then as it was. */
export function writeTaskEntry(taskId: string, entry: TaskEntry, now: number = Date.now()): void {
  const entries = readTaskEntries();
  if (!entries) throw new Error(`${STARTED_TASKS_FILE} cannot be read`);
  entries.set(taskId, entry);
  const kept = [...entries].filter(([, e]) => now - e.atMs <= ENTRY_TTL_MS);
  writeFileAtomic(storePath(), JSON.stringify({ tasks: Object.fromEntries(kept) }) + '\n');
}

/**
 * The entry as it stands now: a launch that failed turns it into a failed one, in the file as well, because the launch store forgets the reason.
 *
 * A launch the store no longer knows and that left no transcript never ran; a restart right after the start looks the same. That verdict is worked out each
 * time and never written down: a slow session's transcript can still come, and the task must then read as started again.
 */
function settled(taskId: string, entry: TaskEntry, now: number): TaskEntry {
  if (entry.state !== 'started') return entry;
  const { sessionId, atMs } = entry;
  const launch = listLaunching(now).find(l => l.sessionId === sessionId);
  if (launch?.state === 'failed') {
    const failed: TaskEntry = { state: 'failed', sessionId, atMs, error: launch.error || TASK_DID_NOT_START };
    try { writeTaskEntry(taskId, failed, now); } catch (e) { console.error('[dashboard] a failed start could not be written down:', (e as Error).message); }
    return failed;
  }
  if (now - atMs <= LAUNCH_TTL_MS || launchEntryState(sessionId) !== null || resolveTranscript(projectsRoot(), sessionId)) return entry;
  return { state: 'failed', sessionId, atMs, error: TASK_DID_NOT_START };
}

export type TaskState =
  | { is: 'open'; hidden: boolean; startError: string | null }
  | { is: 'started'; hidden: boolean; startedIn: 'dashboard' | 'app'; sessionId: string | null; atMs: number }
  | { is: 'over' };

/**
 * What became of a proposal, from its transcript and this dashboard's own `entries` (null: unreadable). Synchronous, so that a start can ask and launch in one
 * step. Reads the desktop app's records: await `desktopStoreReady` first.
 */
export function taskState(p: FoldedProposal, entries: ReadonlyMap<string, TaskEntry> | null, now: number = Date.now()): TaskState {
  const written = entries?.get(p.taskId);
  const entry = written && settled(p.taskId, written, now);
  const hidden = entry?.state === 'hidden';
  if (entry?.state === 'started') return { is: 'started', hidden, startedIn: 'dashboard', sessionId: entry.sessionId, atMs: entry.atMs };
  if (p.status === 'started') {
    const sessionId = p.startedLocalId === null ? null : transcriptIdOf(p.startedLocalId);
    return { is: 'started', hidden, startedIn: 'app', sessionId, atMs: p.startedAtMs ?? p.proposedAtMs };
  }
  if (p.status === 'closed' || now - p.proposedAtMs > TASK_TTL_MS) return { is: 'over' };
  return { is: 'open', hidden, startError: entry?.state === 'failed' ? entry.error : null };
}

/** Whether the panel shows it. A started one goes once the user has typed since. */
export function isListed(state: TaskState, lastTypedMs: number | null, now: number = Date.now()): state is Exclude<TaskState, { is: 'over' }> {
  if (state.is === 'over' || state.hidden) return false;
  if (state.is === 'open') return true;
  return now - state.atMs <= TASK_TTL_MS && !(lastTypedMs !== null && lastTypedMs > state.atMs);
}
