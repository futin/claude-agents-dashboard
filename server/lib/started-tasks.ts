/**
 * started-tasks.ts — which proposed tasks this dashboard has started or hidden, and what has become of each proposal. It is what keeps one task from being
 * started twice, so it never guesses: a file it cannot read is not an empty one, and nothing starts until somebody repairs it.
 *
 * Nothing is held in memory. A second dashboard on the same state folder and a restarted one both read what was last written.
 */

import fs from 'node:fs';
import path from 'node:path';

import { tasksStartedInApp, transcriptLookup } from './archived.js';
import type { AppStart, TranscriptLookup } from './archived.js';
import { writeFileAtomic } from './atomic-write.js';
import { dashboardStateDir } from './paths.js';
import type { FoldedProposal } from './proposals.js';
import { projectsRoot } from './scan.js';
import { LAUNCH_TTL_MS, launchEntryState, listLaunching } from './spawn.js';
import { TASK_DID_NOT_START } from './task-launch.js';
import { hasNoTranscript } from './transcript-listing.js';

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
 *
 * A session with a transcript did run, however it ended, so its task stays started even where the launch store calls it failed: the store does so for any
 * child that ends badly before a sessions poll has seen it, which a closed page never sends.
 */
function settled(taskId: string, entry: TaskEntry, now: number): TaskEntry {
  if (entry.state !== 'started') return entry;
  const { sessionId, atMs } = entry;
  const launch = listLaunching(now).find(l => l.sessionId === sessionId);
  if (launch?.state === 'failed' && hasNoTranscript(projectsRoot(), sessionId)) {
    const failed: TaskEntry = { state: 'failed', sessionId, atMs, error: launch.error || TASK_DID_NOT_START };
    try { writeTaskEntry(taskId, failed, now); } catch (e) { console.error('[dashboard] a failed start could not be written down:', (e as Error).message); }
    return failed;
  }
  if (now - atMs <= LAUNCH_TTL_MS || launchEntryState(sessionId) !== null || !hasNoTranscript(projectsRoot(), sessionId)) return entry;
  return { state: 'failed', sessionId, atMs, error: TASK_DID_NOT_START };
}

export type TaskState =
  | { is: 'open'; hidden: boolean; startError: string | null }
  | { is: 'started'; hidden: boolean; startedIn: 'dashboard' | 'app'; sessionId: string | null; atMs: number }
  | { is: 'over' };

const isOver = (p: FoldedProposal, now: number): boolean => p.status === 'closed' || now - p.proposedAtMs > TASK_TTL_MS;

/** What one request knows from the desktop app's store: the sessions started from a task, and the transcript of a session the app names. */
export interface AppStore {
  starts: ReadonlyMap<string, AppStart>;
  transcriptOf: TranscriptLookup;
}

/**
 * The app's store as far as `proposals` need it. Only those still open by their transcript are looked for, since a start's reminder reaches the transcript with
 * the user's next message, often minutes late. With none open, no record is read.
 */
export async function readAppStore(proposals: readonly FoldedProposal[], now: number = Date.now()): Promise<AppStore> {
  const open = proposals.filter(p => p.status === 'open' && !isOver(p, now));
  const starts = open.length === 0 ? new Map<string, AppStart>() : await tasksStartedInApp(Math.min(...open.map(p => p.proposedAtMs)));
  return { starts, transcriptOf: transcriptLookup() };
}

/**
 * What became of a proposal, from its transcript, this dashboard's own `entries` (null: unreadable) and the desktop app's store (null: not asked, so a task
 * started in the app may read as open). Synchronous, so that a start can ask and launch in one step. Await `desktopStoreReady` before it looks an id up.
 */
export function taskState(
  p: FoldedProposal, entries: ReadonlyMap<string, TaskEntry> | null, app: AppStore | null, now: number = Date.now()
): TaskState {
  const written = entries?.get(p.taskId);
  const entry = written && settled(p.taskId, written, now);
  const hidden = entry?.state === 'hidden';
  if (entry?.state === 'started') return { is: 'started', hidden, startedIn: 'dashboard', sessionId: entry.sessionId, atMs: entry.atMs };
  const inApp = (localId: string | null, atMs: number | null): TaskState => {
    // An old one is hardly ever listed, so it is not worth a look at the whole store.
    const sessionId = localId === null ? null : app?.transcriptOf(localId, !isOver(p, now)) ?? null;
    return { is: 'started', hidden, startedIn: 'app', sessionId, atMs: atMs ?? p.proposedAtMs };
  };
  if (p.status === 'started') return inApp(p.startedLocalId, p.startedAtMs);
  if (isOver(p, now)) return { is: 'over' };
  const start = app?.starts.get(p.taskId);
  if (start) return inApp(start.localId, start.createdAtMs);
  return { is: 'open', hidden, startError: entry?.state === 'failed' ? entry.error : null };
}

/** Whether the panel shows it. A started one goes once the user has typed since. */
export function isListed(state: TaskState, lastTypedMs: number | null, now: number = Date.now()): state is Exclude<TaskState, { is: 'over' }> {
  if (state.is === 'over' || state.hidden) return false;
  if (state.is === 'open') return true;
  return now - state.atMs <= TASK_TTL_MS && !(lastTypedMs !== null && lastTypedMs > state.atMs);
}
