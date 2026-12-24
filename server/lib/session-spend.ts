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
 * (`FOLD_CHUNK_BYTES`, counted across files) per event-loop turn, so a cold session never holds the loop for all its subagents (#803). The sync pair is
 * for the CLIs and is the oracle the tests hold the async one to. Both advance the same tallies, by the rules agents-cache.ts sets out: one async follow
 * per file at a time, and no offset remembered across a yield, so a sync read may land between two slices.
 *
 * Only a transcript a launch claims is followed, so an orphan file never counts. The
 * harness's `AgentJob.tokens` is final context size, not spend: it is never added,
 * only compared, because a finished transcript summing below it has lost turns.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AgentJob, SessionSpend } from '../../shared/types.js';
import { readSessionFold, readSessionFoldAsync } from './agents-cache.js';
import { createTail, followJsonl, FOLD_CHUNK_BYTES, SESSION_CACHE_MAX, type JsonlTail } from './jsonl-tail.js';
import { billableOf, combinedOf, createTally, onMainRecord, onSubagentRecord, totalsOf, type SpendTally } from './spend-tally.js';
import { claimTranscript, subagentDirOf, type SubagentFileUsage } from './subagent-usage.js';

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
const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Bytes one async read may still take in this event-loop turn, shared by all the files it follows so many small ones yield too. */
interface Pace { left: number }

/** Spent from the start: the caller may have folded a slice of the main transcript in this same turn. */
const newPace = (): Pace => ({ left: 0 });

/** What {@link followSlices} returns when its file shrank or a sync read replaced its tally, so the caller starts over from a fresh `stat`. */
const RESTART = Symbol('restart');

async function followSlices(
  entry: CacheEntry, filePath: string, t: Tally, size: number, pace: Pace, onRecord: OnRecord
): Promise<Tally | typeof RESTART> {
  do {
    if (pace.left <= 0) {
      await nextTurn();
      pace.left = sliceBytes;
      entry.lastUsed = Date.now();
      if (entry.files.get(filePath) !== t) return RESTART;
    }
    const from = t.tail.offset;
    const end = Math.min(size, from + pace.left);
    followJsonl(filePath, end, t.tail, rec => onRecord(t, rec), { eof: end >= size });
    const read = t.tail.offset - from;
    pace.left -= read;
    if (end > from && read === 0) {
      pace.left = 0; // so the retry yields before it reads
      return RESTART;
    }
  } while (t.tail.offset < size);
  return t;
}

/** {@link follow} in slices with a yield between them, up to the file's size now. Rejects where `stat` or a read throws; what was counted stays counted. */
async function followInSlices(entry: CacheEntry, filePath: string, pace: Pace, onRecord: OnRecord = onSubagentRecord): Promise<Tally> {
  for (;;) {
    // Single-flight: wait out the follow in flight (its failure is ours too), then read only what was appended since.
    for (let busy = entry.inflight.get(filePath); busy; busy = entry.inflight.get(filePath)) await busy;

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

function readToolUseId(dir: string, agentId: string): string | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${agentId}.meta.json`), 'utf8'));
    return meta && typeof meta.toolUseId === 'string' ? meta.toolUseId : null;
  } catch {
    return null;
  }
}

/** The cache entry for `mainPath`, created when absent; marks it used and evicts the least recently used one past {@link SESSION_CACHE_MAX}. */
function entryFor(mainPath: string): CacheEntry {
  let entry = cache.get(mainPath);
  if (!entry) {
    entry = { files: new Map(), toolUseIds: new Map(), inflight: new Map(), lastUsed: Date.now() };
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

/** The session's spend so far, or null when its transcript can't be read. A later read failure on that transcript throws. */
export function readSessionSpend(mainPath: string): Spend | null {
  const claims = claimsOf(mainPath, readSessionFold(mainPath));
  if (!claims) return null;
  return sumOf(claims, claims.claimed.map(({ filePath }) => {
    try { return follow(claims.entry.files, filePath, fs.statSync(filePath).size); } catch { return null; }
  }));
}

/**
 * {@link readSessionSpend} for the drawer's route: the main transcript and the subagent files are both folded in yielding slices; rejects where that throws.
 * `sinceMs` is when a copy was made: what it brought along from the original is left out. The shared main fold cannot say how much of its figure that is,
 * so a copy's transcript is followed once more here, by its new bytes only like every other file. One session has one `sinceMs`, so its tally never mixes two.
 */
export async function readSessionSpendAsync(mainPath: string, sinceMs?: number): Promise<Spend | null> {
  const claims = claimsOf(mainPath, await readSessionFoldAsync(mainPath), sinceMs);
  if (!claims) return null;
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

interface Claims {
  /** Held for the whole read: evicted under an async follow, it is finished as an orphan and still answers its caller. */
  entry: CacheEntry;
  /** Subagent transcripts a launch claims, each once. */
  claimed: { filePath: string; job: AgentJob }[];
  /** Finished launches with no transcript. */
  unclaimed: number;
  /** The main transcript's figures, taken before any yield: its tally is live cache state and would run ahead of `claimed`. */
  main: number;
  compactions: number;
}

/** Which subagent files the session's launches claim, and the main transcript's figures; null (and the entry dropped) when there is no main fold. */
function claimsOf(mainPath: string, fold: { jobs: AgentJob[]; main: SpendTally } | null, sinceMs?: number): Claims | null {
  if (!fold) {
    cache.delete(mainPath);
    return null;
  }
  const { jobs: agents, main: mainTally } = fold;
  const entry = entryFor(mainPath);

  // Names come from the directory listing, never from an id in the transcript, so a hostile agentId can't reach another path.
  const dir = subagentDirOf(mainPath);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { /* no subagents yet */ }
  const agentIds = names.map(n => /^agent-(.+)\.jsonl$/.exec(n)?.[1]).filter((id): id is string => !!id);
  const known = new Set(agentIds);

  let byToolUseId: Map<string, string> | null = null;
  const claimedBy = (toolUseId: string): string | undefined => {
    if (!byToolUseId) {
      byToolUseId = new Map();
      for (const agentId of agentIds) {
        const found = entry.toolUseIds.get(agentId) ?? readToolUseId(dir, agentId);
        if (!found) continue;
        entry.toolUseIds.set(agentId, found);
        byToolUseId.set(found, agentId);
      }
    }
    return byToolUseId.get(toolUseId);
  };

  const claimed: Claims['claimed'] = [];
  let unclaimed = 0;
  const joined = new Set<string>();
  for (const a of agents) {
    if (a.resumed) continue;
    // Launched by the original, whose folder holds the transcript: not this copy's spend, and not lost either.
    if (sinceMs !== undefined && a.startedAt && Date.parse(a.startedAt) < sinceMs) continue;
    const agentId = claimTranscript(a, id => (known.has(id) ? id : undefined), claimedBy);
    if (!agentId) {
      if (a.status === 'done') unclaimed++;
      continue;
    }
    if (joined.has(agentId)) continue;
    joined.add(agentId);
    claimed.push({ filePath: path.join(dir, `agent-${agentId}.jsonl`), job: a });
  }
  return { entry, claimed, unclaimed, main: billableOf(mainTally), compactions: mainTally.compactions };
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

/** {@link readSubagentUsage} for the server's Analytics: the same list, its files followed in yielding slices. */
export async function readSubagentUsageAsync(mainPath: string): Promise<SubagentFileUsage[]> {
  const files = subagentFilesOf(mainPath);
  if (files.length === 0) return [];
  const entry = entryFor(mainPath);
  const pace = newPace();
  const out: SubagentFileUsage[] = [];
  for (const { agentId, filePath } of files) {
    try {
      if (fs.statSync(filePath).isFile()) out.push(usageOf(entry, agentId, filePath, await followInSlices(entry, filePath, pace)));
    } catch { /* skipped for this call */ }
  }
  return out;
}

/** The `agent-*.jsonl` entries beside `mainPath`. Names come from the directory listing, never from a transcript, as in {@link claimsOf}. */
function subagentFilesOf(mainPath: string): { agentId: string; filePath: string }[] {
  const dir = subagentDirOf(mainPath);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.flatMap(name => {
    const agentId = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
    return agentId ? [{ agentId, filePath: path.join(dir, name) }] : [];
  });
}

function usageOf(entry: CacheEntry, agentId: string, filePath: string, t: Tally): SubagentFileUsage {
  const toolUseId = entry.toolUseIds.get(agentId) ?? readToolUseId(path.dirname(filePath), agentId);
  if (toolUseId) entry.toolUseIds.set(agentId, toolUseId);
  return { agentId, toolUseId, usage: totalsOf(t) };
}

/** Test hooks. `_resetSessionSpendCache` also restores the default slice budget, as `_setSpendSliceBytes()` does. */
export function _resetSessionSpendCache(): void { cache.clear(); sliceBytes = FOLD_CHUNK_BYTES; }
export function _setSpendSliceBytes(n?: number): void { sliceBytes = n ?? FOLD_CHUNK_BYTES; }
