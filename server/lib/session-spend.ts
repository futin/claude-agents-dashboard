/**
 * session-spend.ts — what a session has spent so far, main agent plus subagents,
 * followed incrementally so the 3s drawer poll costs O(new bytes).
 *
 * The figure is `billableApprox` (input + output + cache writes; cache reads stay
 * out) with the same record rules as the session analysis: main like
 * `analyzeSession`, subagents once per `message.id`. Tests pin the two equal.
 *
 * It is also the one reader of subagent transcripts for Analytics: {@link readSubagentUsage} folds every `agent-*.jsonl` through the same per-session
 * cache (LRU over `SESSION_CACHE_MAX` sessions) the drawer poll uses, so a repeat Analytics read with no new bytes reads nothing and a grown file costs
 * its appended bytes.
 *
 * Compaction cannot lower it. Transcripts are append-only, a replayed turn dedupes
 * by `message.id`, and the summary record is skipped. The compaction call itself is
 * written nowhere (no usage near the boundary in 3 transcripts, 0 `agent-*compact*`
 * files in 74 subagent dirs, 2026-11-05), so a compacted session's total is a
 * minimum, which `compactions` reports.
 *
 * The main figure is not followed here: it rides the agents-cache pass ({@link readSessionFold}), which folds the main transcript once for both the
 * agents list and this tally, so this cache holds subagent tallies only and an Analytics sweep evicting it costs the drawer subagent bytes, never the
 * main transcript's.
 *
 * The server reads through the async pair, {@link readSessionSpendAsync} and {@link readSubagentUsageAsync}: subagent files are followed at most one slice
 * (`FOLD_CHUNK_BYTES`, counted across files) per event-loop turn, so a cold session never holds the loop for all its subagents (#803). The turns come from
 * jsonl-tail.ts `foldTurn`, the queue every sliced fold shares, so a batch over many cold sessions does not either (#891); a read with nothing new waits
 * for none. The sync pair is for the CLIs and is the oracle the tests hold the async one to. Both advance the same tallies, by the rules agents-cache.ts
 * sets out: one async follow per file at a time, and no offset remembered across a wait, so a sync read may land before any slice.
 *
 * The meta files that pair a launch with its transcript are small but can be hundreds, so the async pair reads the ones it lacks in slices before it pairs
 * ({@link warmToolUseIds}), and remembers one that names no launch until the file changes.
 *
 * Only a transcript a launch claims is followed, so an orphan file never counts. The
 * harness's `AgentJob.tokens` is final context size, not spend: it is never added,
 * only compared, because a finished transcript summing below it has lost turns.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AgentJob, SessionSpend } from '../../shared/types.js';
import { readSessionFold, readSessionFoldAsync } from './agents-cache.js';
import { createTail, foldTurn, followJsonl, FOLD_CHUNK_BYTES, SESSION_CACHE_MAX, type JsonlTail } from './jsonl-tail.js';
import { readFault } from './read-fault.js';
import { billableOf, combinedOf, createTally, onMainRecord, onSubagentRecord, totalsOf, type SpendTally } from './spend-tally.js';
import { claimTranscript, subagentDirOf, type SubagentFileUsage } from './subagent-usage.js';
import { inSlices } from './transcript.js';

/** A subagent transcript's tally and how far into the file it has read. */
interface Tally extends SpendTally {
  tail: JsonlTail;
}

type OnRecord = (t: Tally, rec: any) => void;

/** The main-transcript rule for a copy: the records it brought along keep their original times and were spent by the original. */
function onOwnMainRecord(sinceMs: number): OnRecord {
  return (t, rec) => {
    const at = Date.parse(rec?.timestamp);
    if (!(at < sinceMs)) onMainRecord(t, rec);
  };
}

interface CacheEntry {
  /** Subagent transcript path to its tally. */
  files: Map<string, Tally>;
  /** Transcript name to launching tool_use id. A sidecar can appear after its transcript, so only hits are kept. */
  toolUseIds: Map<string, string>;
  /** Transcript name to the {@link metaStamp} of a sidecar that was read and names no tool_use id, so it is not opened again until it changes. */
  noToolUseId: Map<string, string>;
  /** Subagent transcript path to the async follow running over it; a second async caller waits on it rather than slicing the same tally concurrently. */
  inflight: Map<string, Promise<unknown>>;
  lastUsed: number;
}

const cache = new Map<string, CacheEntry>();

/** The tally of `filePath` at `size`: created when absent, replaced when the file shrank below what it consumed. */
function tallyAt(files: Map<string, Tally>, filePath: string, size: number): Tally {
  let t = files.get(filePath);
  if (!t || size < t.tail.offset) {
    t = { ...createTally(), tail: createTail() };
    files.set(filePath, t);
  }
  return t;
}

function upToDate(t: Tally, size: number): boolean {
  return size === t.tail.offset && t.tail.partial.length === 0;
}

function follow(files: Map<string, Tally>, filePath: string, size: number): Tally {
  const t = tallyAt(files, filePath, size);
  if (!upToDate(t, size)) followJsonl(filePath, size, t.tail, rec => onSubagentRecord(t, rec));
  return t;
}

let sliceBytes = FOLD_CHUNK_BYTES;

/** Bytes one async read may still take in this event-loop turn, shared by all the files it follows so many small ones yield too. */
interface Pace { left: number }

/** Spent from the start: the caller may have folded a slice of the main transcript in this same turn. */
const newPace = (): Pace => ({ left: 0 });

/** What {@link followSlices} returns when its file shrank or a sync read replaced its tally, so the caller starts over from a fresh `stat`. */
const RESTART = Symbol('restart');

async function followSlices(
  entry: CacheEntry, filePath: string, t: Tally, size: number, pace: Pace, onRecord: OnRecord
): Promise<Tally | typeof RESTART> {
  const drop = (): typeof RESTART => {
    if (entry.files.get(filePath) === t) entry.files.delete(filePath);
    pace.left = 0; // so the retry waits for a turn before it reads
    return RESTART;
  };
  // Only an unterminated last line is left from an earlier read: try it again. Nothing is read, so no turn is needed.
  if (t.tail.offset >= size) followJsonl(filePath, size, t.tail, rec => onRecord(t, rec));
  while (t.tail.offset < size) {
    if (pace.left <= 0) {
      await foldTurn();
      pace.left = sliceBytes;
      entry.lastUsed = Date.now();
      if (entry.files.get(filePath) !== t) return RESTART;
      // Shorter than when this read was asked for: what was counted may be of other content, even below the consumed offset.
      if (fs.statSync(filePath).size < size) return drop();
      continue; // a sync read may have finished it during the wait
    }
    const from = t.tail.offset;
    const end = Math.min(size, from + pace.left);
    followJsonl(filePath, end, t.tail, rec => onRecord(t, rec), { eof: end >= size });
    const read = t.tail.offset - from;
    pace.left -= read;
    if (read === 0) return drop();
  }
  return t;
}

/** {@link follow} in slices, each in a turn from {@link foldTurn}, to the file's size now. Rejects where `stat` or a read throws; what was counted stays. */
async function followInSlices(entry: CacheEntry, filePath: string, pace: Pace, onRecord: OnRecord = onSubagentRecord): Promise<Tally> {
  for (;;) {
    // Single-flight: wait out the follow in flight (its failure is ours too), then read only what was appended since.
    for (let busy = entry.inflight.get(filePath); busy; busy = entry.inflight.get(filePath)) {
      pace.left = 0; // what was left belonged to a turn that is over by then
      await busy;
    }

    const size = fs.statSync(filePath).size;
    const t = tallyAt(entry.files, filePath, size);
    if (upToDate(t, size)) return t;

    const run = followSlices(entry, filePath, t, size, pace, onRecord);
    entry.inflight.set(filePath, run);
    try {
      const result = await run;
      if (result !== RESTART) return result;
    } finally {
      entry.inflight.delete(filePath);
    }
  }
}

const metaFileOf = (dir: string, agentId: string): string => path.join(dir, `agent-${agentId}.meta.json`);

/** What the sidecar of `agentId` looks like now, null when there is none or, after a call of `failed`, when that cannot be told. The size is in it because a half-written file can be finished within one mtime. */
function metaStamp(dir: string, agentId: string, failed?: () => void): string | null {
  try {
    const st = fs.statSync(metaFileOf(dir, agentId));
    return `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    if (readFault(e) !== 'missing') failed?.();
    return null;
  }
}

/** The stamp of a sidecar {@link toolUseIdOf} would have to open, null when it can answer without. */
function unreadMeta(entry: CacheEntry, dir: string, agentId: string, failed?: () => void): string | null {
  if (entry.toolUseIds.has(agentId)) return null;
  const stamp = metaStamp(dir, agentId, failed);
  return stamp === entry.noToolUseId.get(agentId) ? null : stamp;
}

/** The tool_use id that launched `agentId`: remembered, or read from its sidecar. A sidecar that cannot be read is tried again next time, and `failed` is called. */
function toolUseIdOf(entry: CacheEntry, dir: string, agentId: string, failed?: () => void): string | null {
  const stamp = unreadMeta(entry, dir, agentId, failed);
  if (stamp === null) return entry.toolUseIds.get(agentId) ?? null;
  let text: string;
  try { text = fs.readFileSync(metaFileOf(dir, agentId), 'utf8'); } catch { failed?.(); return null; }
  let id: unknown;
  try { id = JSON.parse(text)?.toolUseId; } catch { /* not JSON: names no id */ }
  if (typeof id === 'string' && id) {
    entry.toolUseIds.set(agentId, id);
    return id;
  }
  entry.noToolUseId.set(agentId, stamp);
  return null;
}

/** Read the sidecars {@link toolUseIdOf} would have to open for `agentIds`, a few per event-loop turn, so the pairing after it opens none (#891). */
async function warmToolUseIds(entry: CacheEntry, dir: string, agentIds: readonly string[]): Promise<void> {
  await inSlices(agentIds, id => unreadMeta(entry, dir, id) === null ? null : metaFileOf(dir, id), id => { toolUseIdOf(entry, dir, id); });
}

/** The cache entry for `mainPath`, created when absent; marks it used and evicts the least recently used one past {@link SESSION_CACHE_MAX}. */
function entryFor(mainPath: string): CacheEntry {
  let entry = cache.get(mainPath);
  if (!entry) {
    entry = { files: new Map(), toolUseIds: new Map(), noToolUseId: new Map(), inflight: new Map(), lastUsed: Date.now() };
    cache.set(mainPath, entry);
    evictIfNeeded();
  }
  entry.lastUsed = Date.now();
  return entry;
}

function evictIfNeeded(): void {
  if (cache.size <= SESSION_CACHE_MAX) return;
  let oldestKey: string | null = null;
  let oldest = Infinity;
  for (const [k, e] of cache) {
    if (e.lastUsed < oldest) { oldest = e.lastUsed; oldestKey = k; }
  }
  if (oldestKey !== null) cache.delete(oldestKey);
}

type Spend = Omit<SessionSpend, 'id' | 'error'>;

/**
 * Test seam: the session's spend so far, or null when its transcript can't be read. A later read failure on that transcript throws. The synchronous form the
 * suites hold {@link readSessionSpendAsync} to; the two share every part but the reading.
 */
export function readSessionSpend(mainPath: string): Spend | null {
  const session = sessionOf(mainPath, readSessionFold(mainPath));
  if (!session) return null;
  const claims = claimsOf(session);
  return sumOf(claims, claims.claimed.map(({ filePath }) => {
    try { return follow(claims.entry.files, filePath, fs.statSync(filePath).size); } catch { return null; }
  }));
}

/**
 * {@link readSessionSpend} for the drawer's route: the main transcript and the subagent files are both folded in slices; rejects where that throws.
 * `sinceMs` is when a copy was made: what it brought along from the original is left out. The shared main fold cannot say how much of its figure that is,
 * so a copy's transcript is followed once more here, by its new bytes only like every other file. One session has one `sinceMs`, so its tally never mixes two.
 */
export async function readSessionSpendAsync(mainPath: string, sinceMs?: number): Promise<Spend | null> {
  const session = sessionOf(mainPath, await readSessionFoldAsync(mainPath), sinceMs);
  if (!session) return null;
  const { entry, dir, agentIds, launches } = session;
  const known = new Set(agentIds);
  // Pairing asks for a tool_use id only where the agentId does not name a transcript.
  if (launches.some(a => !a.agentId || !known.has(a.agentId))) await warmToolUseIds(entry, dir, agentIds);
  const claims = claimsOf(session);
  const pace = newPace();
  if (sinceMs !== undefined) {
    const own = await followInSlices(claims.entry, mainPath, pace, onOwnMainRecord(sinceMs));
    claims.main = billableOf(own);
    claims.compactions = own.compactions;
  }
  const tallies: (Tally | null)[] = [];
  for (const { filePath } of claims.claimed) {
    try { tallies.push(await followInSlices(claims.entry, filePath, pace)); } catch { tallies.push(null); }
  }
  return sumOf(claims, tallies);
}

/** What one read of a session works from, all of it taken before the first wait, so its parts belong together. */
interface SessionFiles {
  /** Held for the whole read: evicted under an async follow, it is finished as an orphan and still answers its caller. */
  entry: CacheEntry;
  /** The session's `subagents/` dir and the agentIds of the transcripts in it. */
  dir: string;
  agentIds: string[];
  /** The launches whose spend is this session's. */
  launches: AgentJob[];
  /** The main transcript's figures: its tally is live cache state and would run ahead of `launches`. */
  main: number;
  compactions: number;
}

interface Claims {
  entry: CacheEntry;
  /** Subagent transcripts a launch claims, each once. */
  claimed: { filePath: string; job: AgentJob }[];
  /** Finished launches with no transcript. */
  unclaimed: number;
  main: number;
  compactions: number;
}

/** The session's launches, subagent files and main figures; null (and the entry dropped) when there is no main fold. */
function sessionOf(mainPath: string, fold: { jobs: AgentJob[]; main: SpendTally } | null, sinceMs?: number): SessionFiles | null {
  if (!fold) {
    cache.delete(mainPath);
    return null;
  }
  return {
    entry: entryFor(mainPath),
    dir: subagentDirOf(mainPath),
    agentIds: subagentFilesOf(mainPath).map(f => f.agentId),
    // Launched before the copy was made means by the original, whose folder holds the transcript: not this copy's spend, and not lost either.
    launches: fold.jobs.filter(a => !a.resumed && !(sinceMs !== undefined && a.startedAt && Date.parse(a.startedAt) < sinceMs)),
    main: billableOf(fold.main),
    compactions: fold.main.compactions
  };
}

/** Which subagent files the session's launches claim. */
function claimsOf({ entry, dir, agentIds, launches, main, compactions }: SessionFiles): Claims {
  const known = new Set(agentIds);
  let byToolUseId: Map<string, string> | null = null;
  const claimedBy = (toolUseId: string): string | undefined => {
    if (!byToolUseId) {
      byToolUseId = new Map();
      for (const agentId of agentIds) {
        const found = toolUseIdOf(entry, dir, agentId);
        if (found) byToolUseId.set(found, agentId);
      }
    }
    return byToolUseId.get(toolUseId);
  };

  const claimed: Claims['claimed'] = [];
  let unclaimed = 0;
  const joined = new Set<string>();
  for (const a of launches) {
    const agentId = claimTranscript(a, id => (known.has(id) ? id : undefined), claimedBy);
    if (!agentId) {
      if (a.status === 'done') unclaimed++;
      continue;
    }
    if (joined.has(agentId)) continue;
    joined.add(agentId);
    claimed.push({ filePath: path.join(dir, `agent-${agentId}.jsonl`), job: a });
  }
  return { entry, claimed, unclaimed, main, compactions };
}

/** The spend figures from `claims` and the tally of each claimed file, in order; null marks a file that could not be read. */
function sumOf(claims: Claims, tallies: (Tally | null)[]): Spend {
  const { main } = claims;
  let subagents = 0;
  let compactions = claims.compactions;
  let uncountedSubagents = claims.unclaimed;
  claims.claimed.forEach(({ job }, i) => {
    const t = tallies[i];
    // Unreadable reads as no transcript: one lost file must not hide the session's whole figure.
    if (job.status === 'done' && (!t || combinedOf(t) < (job.tokens ?? 0))) uncountedSubagents++;
    if (!t) return;
    subagents += billableOf(t);
    compactions += t.compactions;
  });
  return { main, subagents, total: main + subagents, compactions, uncountedSubagents };
}

/**
 * Every subagent transcript beside the session transcript at `mainPath`, claimed by a launch or not — `analyzeSession` does its own pairing. Empty when
 * the session has no `subagents/` dir; an entry that is not a file, or whose read fails, is skipped for this call, never thrown. Shares
 * {@link readSessionSpend}'s per-file tallies, so each file is read once and then only by its appended bytes.
 */
export function readSubagentUsage(mainPath: string): SubagentFileUsage[] {
  const files = subagentFilesOf(mainPath);
  if (files.length === 0) return [];
  const entry = entryFor(mainPath);
  const out: SubagentFileUsage[] = [];
  for (const { agentId, filePath } of files) {
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) out.push(usageOf(entry, agentId, filePath, follow(entry.files, filePath, st.size)));
    } catch { /* skipped for this call */ }
  }
  return out;
}

/**
 * {@link readSubagentUsage} for the server's Analytics: the same list, its files followed in slices. `failed` is called when the folder, a transcript or a
 * sidecar could not be read: the list then lacks something the next call may find, so what is made of it must not be kept (#949).
 */
export async function readSubagentUsageAsync(mainPath: string, failed?: () => void): Promise<SubagentFileUsage[]> {
  const files = subagentFilesOf(mainPath, failed);
  if (files.length === 0) return [];
  const entry = entryFor(mainPath);
  await warmToolUseIds(entry, subagentDirOf(mainPath), files.map(f => f.agentId));
  const pace = newPace();
  const out: SubagentFileUsage[] = [];
  for (const { agentId, filePath } of files) {
    try {
      if (fs.statSync(filePath).isFile()) out.push(usageOf(entry, agentId, filePath, await followInSlices(entry, filePath, pace), failed));
    } catch { failed?.(); /* skipped for this call */ }
  }
  return out;
}

/**
 * The `agent-*.jsonl` entries beside `mainPath`. Names come from the directory listing, never from an id in a transcript, so a hostile agentId can't
 * reach another path.
 */
function subagentFilesOf(mainPath: string, failed?: () => void): { agentId: string; filePath: string }[] {
  const dir = subagentDirOf(mainPath);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch (e) { if (readFault(e) !== 'missing') failed?.(); return []; }
  return names.flatMap(name => {
    const agentId = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
    return agentId ? [{ agentId, filePath: path.join(dir, name) }] : [];
  });
}

function usageOf(entry: CacheEntry, agentId: string, filePath: string, t: Tally, failed?: () => void): SubagentFileUsage {
  return { agentId, toolUseId: toolUseIdOf(entry, path.dirname(filePath), agentId, failed), usage: totalsOf(t) };
}

/** Test seam: drop every fold and restore the default slice budget. */
export function _resetSessionSpendCache(): void { cache.clear(); sliceBytes = FOLD_CHUNK_BYTES; }
/** Test seam: the most bytes one slice of a fold reads; no argument restores the default. */
export function _setSpendSliceBytes(n?: number): void { sliceBytes = n ?? FOLD_CHUNK_BYTES; }
