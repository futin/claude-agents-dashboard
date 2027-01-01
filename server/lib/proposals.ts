/**
 * proposals.ts — the tasks a session proposed for a new session (`start_session` with `initiation: "own_initiative"`), and what became of each, folded out of
 * its transcript for the chat drawer's suggested-task panel.
 *
 * Only tool results and the app's own reminder decide a state, never assistant text. An unknown wording leaves a proposal open, and a start wins over a close
 * whichever comes first. Subagent files are not read — only the parent transcript the caller hands in.
 *
 * The same pass notes when the user last typed, because the panel drops its "started" line after that and the route should not read the file twice.
 *
 * The fold is `pr-detect.ts`'s: incremental from the offset reached, sliced (#721) and single flight. A proposal can be older than the chat's tail page, so
 * the whole file is read.
 *
 * Design: docs/superpowers/specs/2027-01-01-suggested-task-design.md §Reading proposals.
 */

import fs from 'node:fs';

import { putNewest } from './bounded-map.js';
import { foldLinesInSlices, SESSION_CACHE_MAX } from './jsonl-tail.js';
import { unwrapRemoteMessage } from './remote-message-prose.js';
import { isConversationRecord } from './transcript-record.js';
import { toolResultText, turnKind, userText } from './transcript-text.js';

const START_TOOL = 'mcp__ccd_session__start_session';
const DISMISS_TOOL = 'mcp__ccd_session__dismiss_task';
const TOOL_MARKERS = [Buffer.from(START_TOOL), Buffer.from(DISMISS_TOOL), Buffer.from('The user started your proposal')];
/** A typed message has no marker of its own, so every user record that is not a tool's answer is parsed. */
const USER_ROLE = Buffer.from('"role":"user"');
const TOOL_RESULT = Buffer.from('"type":"tool_result"');

/** Input fields that send a task somewhere a launch from here cannot go. */
const PLACE_FIELDS = ['cwd', 'host', 'preset', 'environment', 'repository'] as const;

const TASK_ID_RE = /task_id: (task_[0-9a-f]{8})(?![0-9a-f])/;
const SESSION_ID_RE = /session_id: (local_[0-9a-f-]+)/;
/**
 * Anchored on the opening tag, so a reminder that only talks about one does not count. The title is matched greedily, to the end of its line or of its
 * reminder: it may itself hold `") as session`, and the real one is the last, but the next reminder can stand on the same line.
 */
const REMINDER_RE = /<system-reminder>\s*The user started your proposal (task_[0-9a-f]{8}) \("(?:(?!<\/system-reminder>).)*"\) as session (local_[0-9a-f-]+)\./g;

export interface FoldedProposal {
  taskId: string;
  title: string;
  prompt: string;
  background: string;
  proposedAtMs: number;
  /** The shell cwd Claude Code stamped on the call's record; null when absent. */
  cwd: string | null;
  /** Null when the call left the field out. */
  useWorktree: boolean | null;
  sourceBranch: string | null;
  elsewhere: 'fork' | 'place' | null;
  status: 'open' | 'started' | 'closed';
  /** The app's `local_<uuid>`; null when no record names it. */
  startedLocalId: string | null;
  startedAtMs: number | null;
}

export interface SessionFold {
  /** In transcript order, oldest first. */
  proposals: FoldedProposal[];
  lastTypedMs: number | null;
}

/** A call whose result has not been seen yet. */
type Pending =
  | { kind: 'propose'; input: Record<string, any>; atMs: number | null; cwd: string | null }
  | { kind: 'start' | 'dismiss'; taskId: string };

interface Entry {
  offset: number;
  size: number;
  /** By tool_use id. */
  pending: Map<string, Pending>;
  /** By task id. */
  proposals: Map<string, FoldedProposal>;
  lastTypedMs: number | null;
}

const cache = new Map<string, Entry>();

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function recordMs(rec: Record<string, any>): number | null {
  const ms = Date.parse(rec.timestamp);
  return Number.isNaN(ms) ? null : ms;
}

/** The first `re` group after the quoted title, so an id written inside the title is not taken for the result's own. */
function idAfter(result: string, title: string, re: RegExp): string | undefined {
  const at = title ? result.indexOf(title) : -1;
  return re.exec(at < 0 ? result : result.slice(at + title.length))?.[1];
}

/** A later record may name the session an earlier one could not; that record is then the one that marks the start. */
function markStarted(p: FoldedProposal | undefined, atMs: number | null, localId: string | null): void {
  if (!p || (p.status === 'started' && (p.startedLocalId !== null || localId === null))) return;
  p.status = 'started';
  p.startedLocalId = localId;
  p.startedAtMs = atMs;
}

function markClosed(p: FoldedProposal | undefined): void {
  if (p?.status === 'open') p.status = 'closed';
}

function noteCall(entry: Entry, block: Record<string, any>, rec: Record<string, any>): void {
  if (typeof block.id !== 'string' || !isObject(block.input)) return;
  const input = block.input;
  if (block.name === START_TOOL) {
    if (typeof input.proposal_id === 'string') entry.pending.set(block.id, { kind: 'start', taskId: input.proposal_id });
    else if (input.initiation === 'own_initiative') entry.pending.set(block.id, { kind: 'propose', input, atMs: recordMs(rec), cwd: nonEmpty(rec.cwd) });
  } else if (block.name === DISMISS_TOOL && typeof input.task_id === 'string') {
    entry.pending.set(block.id, { kind: 'dismiss', taskId: input.task_id });
  }
}

function addProposal(entry: Entry, call: Extract<Pending, { kind: 'propose' }>, result: string): void {
  const { input } = call;
  const title = text(input.title);
  const taskId = idAfter(result, title, TASK_ID_RE);
  // A record written twice must not reopen a task that has since been settled.
  if (!taskId || entry.proposals.has(taskId)) return;
  const place = PLACE_FIELDS.some((k) => (input[k] ?? '') !== '') || (input.target || 'local') !== 'local';
  entry.proposals.set(taskId, {
    taskId,
    title,
    prompt: text(input.prompt),
    background: text(input.background),
    proposedAtMs: call.atMs ?? 0,
    cwd: call.cwd,
    useWorktree: typeof input.use_worktree === 'boolean' ? input.use_worktree : null,
    sourceBranch: nonEmpty(input.source_branch),
    elsewhere: input.context === 'fork' ? 'fork' : place ? 'place' : null,
    status: 'open',
    startedLocalId: null,
    startedAtMs: null
  });
}

function settle(entry: Entry, block: Record<string, any>, rec: Record<string, any>): void {
  const call = entry.pending.get(block.tool_use_id);
  if (!call) return;
  entry.pending.delete(block.tool_use_id);
  const result = toolResultText(block).trimStart();
  const failed = block.is_error === true;

  if (call.kind === 'propose') {
    if (!failed) addProposal(entry, call, result);
    return;
  }
  const p = entry.proposals.get(call.taskId);
  if (!p) return;
  if (call.kind === 'start') {
    const localId = failed ? undefined : idAfter(result, p.title, SESSION_ID_RE);
    if (localId) markStarted(p, recordMs(rec), localId);
    else if (result.startsWith(`Proposal ${p.taskId} was dismissed`)) markClosed(p);
    return;
  }
  // "already started" first: its sentence also says "no longer pending" and "withdrawn".
  const task = `Task ${p.taskId}`;
  if (result.startsWith(`${task} was already started`)) markStarted(p, recordMs(rec), null);
  else if (result.startsWith(`${task} withdrawn`) || result.startsWith(`${task} is no longer pending`) || result.includes('had already left the queue')) {
    markClosed(p);
  }
}

/** What a user record's own text says: the app's note of a start, and whether a person typed it. */
function foldUserText(entry: Entry, rec: Record<string, any>): void {
  const own = userText(rec.message);
  const atMs = recordMs(rec);
  for (const [, taskId, localId] of own.matchAll(REMINDER_RE)) markStarted(entry.proposals.get(taskId!), atMs, localId!);

  if (atMs === null || rec.hostSaysNotTyped === true || rec.isCompactSummary === true) return;
  // A follow-up from the drawer is the one `isMeta` record a person wrote (as `chat.ts` reads it).
  const typed = rec.isMeta === true ? unwrapRemoteMessage(rec.message.content) !== null : turnKind(own) === 'typed';
  if (typed) entry.lastTypedMs = Math.max(atMs, entry.lastTypedMs ?? atMs);
}

function foldLine(entry: Entry, line: Buffer): void {
  // Most lines are assistant turns or tool output; skip them without decoding.
  let hit = (line.includes(USER_ROLE) && !line.includes(TOOL_RESULT)) || TOOL_MARKERS.some((m) => line.includes(m));
  if (!hit) for (const id of entry.pending.keys()) if (line.includes(id)) { hit = true; break; }
  if (!hit) return;

  let rec: any;
  try { rec = JSON.parse(line.toString('utf8')); } catch { return; }
  if (!isObject(rec) || rec.isSidechain === true || !isConversationRecord(rec) || !isObject(rec.message)) return;
  const { role, content } = rec.message;

  // The substring hit is not trusted: the words also turn up in prose, so only the exact block shape counts.
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isObject(block)) continue;
      if (block.type === 'tool_use') noteCall(entry, block, rec);
      else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') settle(entry, block, rec);
    }
  }
  if (role === 'user') foldUserText(entry, rec);
}

/** Folds in flight, by file: a second reader waits on the first, then folds only what was appended since, never the same bytes twice. */
const inflight = new Map<string, Promise<unknown>>();

/** Copies, so a caller cannot edit what the next read builds on. */
const snapshot = (entry: Entry): SessionFold => ({ proposals: [...entry.proposals.values()].map((p) => ({ ...p })), lastTypedMs: entry.lastTypedMs });

/**
 * Every task the session proposed, whatever became of it, and when the user last typed. Empty when the file is gone; rejects on any other I/O error,
 * keeping what was folded. A file that shrank is folded again from the start.
 */
export async function readSessionProposals(filePath: string): Promise<SessionFold> {
  const none = (): SessionFold => ({ proposals: [], lastTypedMs: null });
  for (;;) {
    // Single-flight: wait out the fold in flight (its failure is ours too), then fold only what was appended since.
    for (let busy = inflight.get(filePath); busy; busy = inflight.get(filePath)) await busy;

    let size: number;
    try {
      size = fs.statSync(filePath).size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return none(); }
      throw e;
    }

    let entry = cache.get(filePath);
    if (entry && size < entry.size) { cache.delete(filePath); entry = undefined; }
    entry ??= { offset: 0, size: 0, pending: new Map(), proposals: new Map(), lastTypedMs: null };
    putNewest(cache, filePath, entry, SESSION_CACHE_MAX);
    if (size === entry.offset) return snapshot(entry);

    const folding = entry;
    const run = foldLinesInSlices(filePath, folding, size, (line) => foldLine(folding, line));
    inflight.set(filePath, run);
    let result: Awaited<typeof run>;
    try {
      result = await run;
    } finally {
      if (inflight.get(filePath) === run) inflight.delete(filePath);
    }
    if (result.status === 'done') {
      if (folding.size < size) folding.size = size;
      return snapshot(folding);
    }
    if (cache.get(filePath) === folding) cache.delete(filePath);
    if (result.status === 'gone') return none();
  }
}

/** Test seam: forget every file. */
export function resetProposalsCache(): void {
  cache.clear();
  inflight.clear();
}
