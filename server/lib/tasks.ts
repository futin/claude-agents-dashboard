/**
 * tasks.ts — rebuild a session's task list by folding every `TaskCreate` / `TaskUpdate` call in its transcript with the result that confirmed it.
 *
 * Not `record-cache.ts`: that finds the one newest record of a kind, while a task list needs every Task record from the session's first line, and the
 * creates are usually written far below `readTranscript`'s 256 KB tail. So the whole file is folded once, the byte offset reached is remembered, and every
 * later poll reads only what was appended. Transcripts are append-only; a file that shrank was rotated or truncated and starts over.
 *
 * The read loop is `jsonl-tail.ts`'s `foldLines`: bytes split on `0x0A` before decoding, chunked, a line longer than a chunk carried whole, and only the
 * file's own unterminated last line deferred to the next poll.
 *
 * The sessions poll reads it synchronously, row by row inside `scanSessions`, so a cold fold of a large transcript would hold the event loop for the whole
 * file. `warmSessionTasks` folds the poll's candidate rows first, in slices with a yield between them (`foldLinesInSlices`), and `scanSnapshot` awaits it,
 * so the scan's own `readSessionTasks` finds each entry folded and reads only the appended tail (#721).
 *
 * The same fold also collects plan signals (`plan-progress.ts`): which superpowers plan the session executes and which of its tasks are running or done.
 * When a plan yields rows it is the list, and the TaskCreate list is the fallback: since Claude Code v2.1.268 the task tools are on by default only for Claude
 * 3.x, Opus 4–4.7, Sonnet 4–4.6 and Haiku 4.5, and the last call to one on this machine is dated 2026-08-20 (measured 2026-10-07). Only the main transcript is
 * folded, never a subagent's, and the legacy `TodoWrite` is ignored.
 *
 * Design: docs/superpowers/specs/2026-10-07-task-progress-design.md §2; docs/superpowers/specs/2026-10-07-plan-progress-design.md §2.2, §2.4, §2.5.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { SessionTask, TaskStatus } from '../../shared/types.js';
import { FOLD_CHUNK_BYTES, foldLines, foldLinesInSlices, SESSION_CACHE_MAX } from './jsonl-tail.js';
import { openAhead } from './open-ahead.js';
import { composePlanTasks, planSignals, readPlanHeadings, resetPlanCache, resolvePlanFile, type PlanSignal } from './plan-progress.js';
import { isConversationRecord } from './transcript-record.js';

/** Most bytes per read (MiB, as `record-cache.ts`): `jsonl-tail.ts`'s chunk, named here for the tests that pin a chunk boundary. */
export const CHUNK_BYTES = FOLD_CHUNK_BYTES;

const CREATE = 'TaskCreate';
const UPDATE = 'TaskUpdate';
// The plan markers are what the signals in plan-progress.ts need present on a line; a line with none of them cannot hold a signal. `"name":"Agent"` lines
// carry whole dispatch prompts (several KB), so parsing them is most of a cold fold: a 23.0 MB transcript's first call went from 38 ms to 132–148 ms with
// the plan markers, against a 1.5 s limit (2026-10-07).
const CALL_MARKERS = [
  `"${CREATE}"`, `"${UPDATE}"`,
  'progress.md', 'task-brief', 'task-start', 'task-done', 'review-package', '"name":"Agent"', 'subagent-driven-development', 'executing-plans'
];
const STATUSES: ReadonlySet<string> = new Set<TaskStatus>(['pending', 'in_progress', 'completed']);

interface PendingCall {
  name: typeof CREATE | typeof UPDATE;
  input: Record<string, unknown>;
}

/**
 * The plan being executed. `key` is the plan file's basename: the same plan is named relative from whichever directory the shell sits in (`/r`, `/r/server`,
 * `/r/client`), and a lexical resolve against each of those would call it three plans and reset the run on every cwd change. `path` and `base` follow the
 * newest signal so the file still resolves from where the session is now. The accepted cost: two different plans with one basename in a session share progress.
 */
interface PlanState {
  path: string;
  base: string | null;
  key: string;
  done: Set<string>;
  live: string | null;
}

interface Entry {
  /** Everything before this byte has been folded; it always sits just past a newline. */
  offset: number;
  /** File size at the last call — a smaller size later means the file was replaced. */
  size: number;
  /** Calls whose result has not been seen yet, by tool_use id. */
  pending: Map<string, PendingCall>;
  /** Insertion order is creation order: a re-created id is replaced in place, never re-appended. */
  tasks: Map<string, SessionTask>;
  /** A create was confirmed at some point, so an emptied list reads `[]`, not null. */
  created: boolean;
  plan: PlanState | null;
  /** Done and running signals seen before any plan: a ledger is often written before the first `task-brief`. The first plan takes them. */
  heldDone: Set<string>;
  heldLive: string | null;
}

const cache = new Map<string, Entry>();
let bytesRead = 0;
/** The part of {@link bytesRead} the warm read, so a test can tell the sliced warm's reads from the scan's synchronous ones. */
let warmBytesRead = 0;

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function apply(entry: Entry, call: PendingCall, result: unknown): void {
  const res = isObject(result) ? result : null;
  const { input } = call;

  if (call.name === CREATE) {
    const id = nonEmpty(res?.task?.id);
    if (id === null) return;
    entry.tasks.set(id, { id, subject: typeof input.subject === 'string' ? input.subject : '', status: 'pending', activeForm: nonEmpty(input.activeForm) });
    entry.created = true;
    return;
  }

  if (res?.success !== true) return;
  const id = nonEmpty(input.taskId);
  const task = id === null ? undefined : entry.tasks.get(id);
  if (!task) return;

  const next: unknown = res?.statusChange?.to ?? input.status;
  if (next === 'deleted') { entry.tasks.delete(task.id); return; }
  // Replaced, not mutated: a list already handed out stays a snapshot.
  entry.tasks.set(task.id, {
    ...task,
    status: typeof next === 'string' && STATUSES.has(next) ? (next as TaskStatus) : task.status,
    subject: nonEmpty(input.subject) ?? task.subject,
    activeForm: nonEmpty(input.activeForm) ?? task.activeForm
  });
}

function applySignal(entry: Entry, sig: PlanSignal): void {
  if (sig.kind === 'plan') {
    const key = path.basename(sig.path);
    if (entry.plan?.key === key) {
      // A path still carrying an unexpanded `$VAR` names no readable file; it must not replace one that may.
      if (sig.path.includes('$') && !entry.plan.path.includes('$')) return;
      entry.plan.path = sig.path;
      entry.plan.base = sig.base;
      return;
    }
    // The held signals were consumed by the first plan, so a later plan starts empty.
    const first = entry.plan === null;
    entry.plan = {
      path: sig.path, base: sig.base, key,
      done: first ? entry.heldDone : new Set(), live: first ? entry.heldLive : null
    };
    entry.heldDone = new Set();
    entry.heldLive = null;
    return;
  }
  const state = entry.plan ?? { done: entry.heldDone, live: entry.heldLive };
  if (sig.kind === 'done') {
    state.done.add(sig.id);
    if (state.live === sig.id) state.live = null;
  } else if (!state.done.has(sig.id)) {
    state.live = sig.id;
  }
  if (!entry.plan) entry.heldLive = state.live;
}

function foldLine(entry: Entry, line: Buffer): void {
  // Most lines are neither a Task call nor an answer to one; skip them without decoding. An answer is found by its call's id: it never names the tool.
  let hit = CALL_MARKERS.some((m) => line.includes(m));
  if (!hit && entry.pending.size > 0) for (const id of entry.pending.keys()) if (line.includes(id)) { hit = true; break; }
  if (!hit) return;

  let rec: any;
  try { rec = JSON.parse(line.toString('utf8')); } catch { return; }
  // An api-request-blob replays a turn with no cwd: folding it nulls a plan's base and re-arms an answered Task id (#676).
  if (!isConversationRecord(rec)) return;
  const content = rec?.message?.content;
  if (!Array.isArray(content)) return;

  // The substring hit is not trusted: the words also turn up in message text and a pending id in progress records, so only the exact block shape counts.
  const cwd = nonEmpty(rec.cwd);
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'tool_use' && (block.name === CREATE || block.name === UPDATE)) {
      if (typeof block.id === 'string') entry.pending.set(block.id, { name: block.name, input: isObject(block.input) ? block.input : {} });
    } else if (block.type === 'tool_use' && typeof block.name === 'string' && isObject(block.input)) {
      for (const sig of planSignals(block.name, block.input, cwd)) applySignal(entry, sig);
    } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const call = entry.pending.get(block.tool_use_id);
      if (!call) continue;
      entry.pending.delete(block.tool_use_id);
      apply(entry, call, rec.toolUseResult);
    }
  }
}

/** Fold `[entry.offset, size)` (`foldLines`); `entry.offset` advances line by line, so a read error leaves it at the last fully folded line. */
function foldFrom(fd: number, entry: Entry, size: number): void {
  foldLines(fd, entry, size, line => foldLine(entry, line), { chunkBytes: CHUNK_BYTES, onRead: n => { bytesRead += n; } });
}

function freshEntry(): Entry {
  return { offset: 0, size: 0, pending: new Map(), tasks: new Map(), created: false, plan: null, heldDone: new Set(), heldLive: null };
}

/** Insert a fresh entry for `filePath` as the newest, evicting the least recently used past {@link SESSION_CACHE_MAX}. */
function insertEntry(filePath: string): Entry {
  const entry = freshEntry();
  cache.set(filePath, entry);
  if (cache.size > SESSION_CACHE_MAX) cache.delete(cache.keys().next().value!);
  return entry;
}

/** The plan file is read here, not in the fold, so an amended plan shows on the next poll even when the transcript did not grow. */
function snapshot(entry: Entry, projectPath: string | null): TaskState {
  const { plan } = entry;
  if (plan) {
    const file = resolvePlanFile(plan.path, plan.base, projectPath);
    const rows = composePlanTasks((file && readPlanHeadings(file)) || [], plan.done, plan.live);
    if (rows.length > 0) return { tasks: rows, plan: path.basename(plan.path).replace(/\.md$/, '') };
  }
  return { tasks: entry.created ? [...entry.tasks.values()] : null, plan: null };
}

export interface TaskState {
  tasks: SessionTask[] | null;
  /** Basename (no `.md`) of the plan `tasks` came from; null when `tasks` is the `TaskCreate` list or absent. */
  plan: string | null;
}

/**
 * The session's task list; null when neither a plan with rows nor a confirmed `TaskCreate` exists (an all-deleted list is `[]`). A plan that yields rows
 * wins over the `TaskCreate` list, in plan order; otherwise the list is in creation order. `projectPath` is the launch dir, where a relative plan path is
 * looked for when the record's own cwd has drifted. Never throws, since one unreadable transcript must not fail the whole `/api/sessions` answer: a
 * missing file is null, any other I/O error returns what was remembered and retries next call.
 */
export function readSessionTasks(filePath: string, projectPath: string | null): TaskState {
  const none: TaskState = { tasks: null, plan: null };
  let entry = cache.get(filePath);
  if (entry) { cache.delete(filePath); cache.set(filePath, entry); }

  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return none; }
    return entry ? snapshot(entry, projectPath) : none;
  }

  if (entry && size < entry.size) { cache.delete(filePath); entry = undefined; }
  if (entry && size === entry.offset) return snapshot(entry, projectPath);

  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return none; }
    return entry ? snapshot(entry, projectPath) : none;
  }

  if (!entry) entry = insertEntry(filePath);
  try {
    foldFrom(fd, entry, size);
    entry.size = size;
  } catch {
    // Keep what was folded; offset still marks the last complete line, so the next call resumes there.
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing left to do */ }
  }
  return snapshot(entry, projectPath);
}

/** Warms in flight, by file: a second warm of the same file waits on the first instead of folding the same bytes again. */
const warming = new Map<string, Promise<void>>();

/**
 * Fold one file up to its current size in slices, leaving its entry where {@link readSessionTasks} looks for it. Skips a file whose entry is already within
 * one slice of its size: the sync read's tail fold of that is no longer than one slice. Every slice resumes from the entry's own `offset`, so a sync read
 * landing between two slices just advances it and the warm carries on from there. A file that shrank under the warm drops its entry (if still cached) for
 * the next read to start over; an evicted entry is finished as an orphan and never re-inserted.
 */
async function warmOne(filePath: string): Promise<void> {
  let size: number;
  try { size = fs.statSync(filePath).size; } catch { return; }
  let entry = cache.get(filePath);
  if (entry && size < entry.size) { cache.delete(filePath); entry = undefined; }
  if (entry && size - entry.offset <= warmSliceBytes) return;
  if (!entry) entry = insertEntry(filePath);
  else { cache.delete(filePath); cache.set(filePath, entry); }

  await openAhead(filePath);
  const result = await foldLinesInSlices(filePath, entry, size, line => foldLine(entry!, line), {
    sliceBytes: warmSliceBytes, onRead: n => { bytesRead += n; warmBytesRead += n; }
  });
  if (result.status === 'done') { if (entry.size < size) entry.size = size; return; }
  if (cache.get(filePath) === entry) cache.delete(filePath);
}

/**
 * Fold every file in `files` up to its current size, one slice per event-loop turn, so the {@link readSessionTasks} calls that follow read only what was
 * appended since. Files are warmed one after another (parallel slices would interleave but multiply peak memory). Never rejects: a file that fails keeps
 * what it folded, and its sync read resumes from there.
 */
export async function warmSessionTasks(files: readonly string[]): Promise<void> {
  for (const file of files) {
    let run = warming.get(file);
    if (!run) {
      const started: Promise<void> = warmOne(file).catch(() => {}).finally(() => { if (warming.get(file) === started) warming.delete(file); });
      run = started;
      warming.set(file, run);
    }
    await run;
  }
}

let warmSliceBytes = FOLD_CHUNK_BYTES;

/** Test seam: the slice size the warm folds with; `undefined` restores {@link FOLD_CHUNK_BYTES}. */
export function _setTaskWarmSliceBytes(n?: number): void { warmSliceBytes = n ?? FOLD_CHUNK_BYTES; }

/** Test seam: forget every file. */
export function resetTaskCache(): void {
  cache.clear();
  warming.clear();
  warmSliceBytes = FOLD_CHUNK_BYTES;
  resetPlanCache();
  bytesRead = 0;
  warmBytesRead = 0;
}

/** Test seam: entries held, bytes read from disk since the last reset, and how many of those the sliced warm read. */
export function taskCacheStats(): { entries: number; bytesRead: number; warmBytesRead: number } {
  return { entries: cache.size, bytesRead, warmBytesRead };
}
