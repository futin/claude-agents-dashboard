/**
 * scan.ts — enumerate Claude Code session transcripts under ~/.claude/projects,
 * parse the most-recent ones, and build the ranked session list.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { inSlices, launchCwd, readTranscript, sliceClock, warmTranscripts } from './transcript.js';
import type { ParsedTranscript } from './transcript.js';
import { readAgentsCached } from './agents-cache.js';
import { cachedEntries, entriesIfRead } from './dir-cache.js';
import { runChild } from './child-run.js';
import { SUBAGENT_DIR, subagentDirOf } from './subagent-usage.js';
import { refreshCwd } from './token-refresh.js';
import { DASHBOARD_ENTRYPOINT, HEADLESS_ENTRYPOINT } from './entrypoint.js';
import { readSessionTasks } from './tasks.js';
import { folderGoneOf } from './session-folder.js';
import { repoNameFor } from './worktree-repo.js';
import { claudeHome, defaultClaudeRoots, isClaudeOwned, normCwd } from './paths.js';
import { readSessionAnalyticsLog, lessonForSession } from './sessionAnalyticsLog.js';
import type { SessionAnalyticsLesson } from './sessionAnalyticsLog.js';
import type { Config } from './config.js';
import type { Session, SessionSurface, SessionsResponse, StopState } from '../../shared/types.js';

export interface TranscriptRef {
  file: string;
  dirName: string;
  id: string;
  mtimeMs: number;
  /** Bytes at listing time — lets the usage ledger skip a second `stat` per file. */
  size: number;
}

/** What a transcript itself says about the account it is on ({@link ScanOptions.accountOf}). */
export interface AccountEvidence {
  sessionId: string;
  lastRecordMs: number | null;
  /** The newest record was written by the desktop app. */
  desktop: boolean;
  /** {@link ParsedTranscript.owner}. */
  owner: string | null;
}

/** When the newest conversational message was written; NaN when none carries a time. */
function messageMsOf(parsed: ParsedTranscript): number {
  return parsed.lastMessageTs ? Date.parse(parsed.lastMessageTs) : NaN;
}

/** When a session last did something: its newest message, or the file's mtime when that has no time. */
function lastActivityMs(ref: TranscriptRef, parsed: ParsedTranscript): number {
  const ms = messageMsOf(parsed);
  return Number.isFinite(ms) ? ms : ref.mtimeMs;
}

/** One parsed transcript as {@link AccountEvidence}: the row and a reply to it must agree on the account. */
export function accountEvidence(ref: TranscriptRef, parsed: ParsedTranscript): AccountEvidence {
  return { sessionId: ref.id, lastRecordMs: lastActivityMs(ref, parsed), desktop: parsed.entrypoint === 'claude-desktop', owner: parsed.owner };
}

export interface ScanOptions {
  homeDir?: string;
  now?: number;
  root?: string;
  /**
   * The process probe the caller already ran ({@link probeProcesses}, shared through `scan-snapshot.ts`'s `sharedProcProbe`). The scan spawns
   * nothing itself, so absent or null fails open: no liveness gate, no `processLive`, `runningClaudeProcs` null.
   */
  proc?: ProcProbe | null;
  /** Ignore `proc`, as if the probe was skipped (tests). */
  skipProcScan?: boolean;
  /** Override the live-cwd set (tests). null disables gating; undefined takes `proc`'s. */
  liveCwds?: Set<string> | null;
  /** Override the set of session ids named by a live `claude` argv (tests). null = unknown, no row is flagged `processLive`; undefined takes `proc`'s. */
  liveSessionIds?: Set<string> | null;
  /** Override kaizen lessons (tests). null skips tagging; undefined reads the log. */
  lessons?: readonly SessionAnalyticsLesson[] | null;
  /**
   * Sessions with a remote-answer wait held right now (`pending.ts`
   * `pendingSessionIds()`), injected by the handler so this module stays pure and
   * free of the store. Omitted/null ⇒ no session is flagged.
   */
  pendingIds?: ReadonlySet<string> | null;
  /**
   * Sessions with a remote plan wait held right now (`plans.ts`
   * `planSessionIds()`). Same injection rule and same lead over the transcript
   * as {@link pendingIds}. Omitted/null ⇒ no session is flagged.
   */
  planIds?: ReadonlySet<string> | null;
  /**
   * Sessions holding a turn-end reply window, same injected-Set pattern as
   * {@link pendingIds}. Omitted/null ⇒ no session is flagged.
   */
  messageIds?: ReadonlySet<string> | null;
  /**
   * Sessions the PermissionRequest hook reported as showing a permission dialog
   * (`permissions.ts` `permissionWaits()`), as `sessionId → notifiedAt` epoch ms,
   * injected by the handler so this module stays free of the store. A flag is
   * ignored once the transcript has advanced past `notifiedAt` — answering the
   * dialog, either way, appends a record. Omitted/null ⇒ no session is flagged.
   */
  permissionWaits?: ReadonlyMap<string, number> | null;
  /**
   * Transcript ids the desktop app has archived — "deleted" in its session list
   * (`archived.ts` `archivedSessionIds()`), injected by the handler so this
   * module never reaches into the app's own store. Omitted/null ⇒ nothing is
   * hidden, which is also what every tmpdir fixture wants.
   */
  archivedIds?: ReadonlySet<string> | null;
  /**
   * Transcript ids the desktop app holds in a non-archived record (`archived.ts` `desktopLiveSessionIds()`), injected like `archivedIds`. A row in the
   * set carries `desktopOwned`, whatever its surface; omitted/null ⇒ none does.
   */
  desktopOwnedIds?: ReadonlySet<string> | null;
  /** The account a row is on (`account-of.ts` `rowAccounts()`), injected like `archivedIds`. Omitted ⇒ no row carries `accountUuid`. */
  accountOf?: (evidence: AccountEvidence) => string | null;
  /**
   * Transcript ids whose hand-over watch gave up (`handover.ts` `handOverFailedIds()`), injected the same way. A `dashboard` row in the set carries
   * `handOverFailed`, unless the app holds it.
   */
  handOverFailedIds?: ReadonlySet<string> | null;
  /** Whether a session's folder is there, as `lookAtFolders` heard it before this scan. Left out, the row stats it, which a dead network drive never ends. */
  folderStands?: (cwd: string) => boolean;
  /**
   * Sessions this server spawned and still holds a live child handle for
   * (`spawn.ts` `stopStates()`), as `sessionId → StopState`, injected by the
   * handler so this module stays free of the launch store. A Map rather than a
   * Set because the one field carries two states. Omitted/null ⇒ no row is
   * flagged, and an id simply absent from it means the session cannot be
   * stopped — see {@link Session.stopState}.
   */
  stopStates?: ReadonlyMap<string, StopState> | null;
  /**
   * Sessions this server stopped (`spawn.ts` `stoppedSessions()`), as `sessionId → ms the stop took effect`. A row whose newest record is no newer
   * than its mark reads dead: the per-cwd liveness gate cannot see that its own process is gone while another `claude` shares the folder. Omitted ⇒ no
   * row is affected.
   */
  stoppedAt?: ReadonlyMap<string, number> | null;
  /**
   * Keep only sessions whose picker name ({@link pickerProjectOf}) is one of these, chosen *before* the `maxSessions` cap — so a project with no session
   * among the newest N overall still fills its rows. Omitted/null/empty ⇒ every project. `GET /api/sessions?project=…` passes it.
   */
  projects?: ReadonlySet<string> | null;
  /**
   * Keep only sessions `accountOf` puts on this account, chosen before the cap like `projects`. A session no account claims matches none. Omitted, null, or
   * without `accountOf` ⇒ every account. `GET /api/sessions?account=…` passes it.
   */
  account?: string | null;
  /** Override the dirs Claude makes for itself (tests); undefined ⇒ `defaultClaudeRoots(homeDir)`. */
  claudeRoots?: readonly string[];
  /**
   * A listing the caller already took (`scanSnapshot` shares one with the held-wait sweep), used in place of `listTranscripts(root)`. The archived,
   * lookback and newest-per-id steps still apply to it. Omitted ⇒ the scan lists `root` itself.
   */
  transcripts?: readonly TranscriptRef[];
}

/** Default transcripts root. */
export function projectsRoot(homeDir?: string): string {
  return path.join(claudeHome(homeDir), 'projects');
}

/**
 * Best-effort human label for a project when no cwd is available: decode the
 * Claude Code directory name (`-a-b-c` → `a/b/c`) and take the basename.
 * Lossy (can't distinguish `/` from original `-`), so only a fallback.
 */
export function decodeProjectName(dirName: string): string {
  const decoded = String(dirName).replace(/^-/, '').replace(/-/g, '/');
  const base = decoded.split('/').filter(Boolean).pop();
  return base || dirName;
}

/**
 * Which surfaces a session exists on, from the transcript's own `entrypoint`
 * (see {@link SessionSurface} for what each value promises the reader).
 *
 * Only `sdk-cli` — a headless `-p` run, which is what a dashboard spawn is —
 * and `claude-agents-dashboard` — what a spawn stamps under `SPAWN_OWN_ENTRYPOINT`
 * (`entrypoint.ts`), read whatever the switch says now so a session launched
 * with it on stays resumable after it is turned off — earn `dashboard`. Everything else, **an unrecognized or absent value
 * included**, is `local`: the failure direction matters, because `local` is the
 * unremarkable case that prints no pill, while a wrong `dashboard` would tell
 * you a session is invisible to the desktop app when it is sitting in its
 * sidebar. Under-claiming loses a pill; over-claiming makes the row lie.
 *
 * The known imprecision, in the honest direction: `sdk-cli` says *headless*,
 * not *launched by this dashboard*. Another SDK launcher on this machine reads
 * the same — and the pill's claim (no other surface lists this session) is
 * still true for it. Precise attribution would need a record of the ids
 * `launch()` minted, and the RAM-only launch store (`spawn.ts`) keeps one only
 * until its child exits or the server restarts.
 */
export function sessionSurface(entrypoint: string | null | undefined): SessionSurface {
  return entrypoint === HEADLESS_ENTRYPOINT || entrypoint === DASHBOARD_ENTRYPOINT ? 'dashboard' : 'local';
}

/** `statRef` calls since the last {@link resetStatRefCount}: a test reads it to count what a walk stat-ed. */
let statRefCalls = 0;

/** Test seam: how many transcript files have been stat-ed since {@link resetStatRefCount}. */
export function statRefCount(): number {
  return statRefCalls;
}

/** Test seam: zero {@link statRefCount}. */
export function resetStatRefCount(): void {
  statRefCalls = 0;
}

/** One transcript file as a ref, or null when it is gone or not a file. */
function statRef(full: string, dirName: string): TranscriptRef | null {
  statRefCalls++;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(full);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return {
    file: full,
    dirName,
    id: path.basename(full).replace(/\.jsonl$/, ''),
    mtimeMs: stat.mtimeMs,
    size: stat.size
  };
}

/** A held ref stat-ed again, so its `mtimeMs` and `size` are current — null when the file has gone since it was listed. */
export function restatRef(ref: TranscriptRef): TranscriptRef | null {
  return statRef(ref.file, ref.dirName);
}

/** Directory entry names ending `.jsonl`, or [] when the dir is unreadable. Read through `dir-cache.ts`, so an unchanged dir costs one stat. */
function jsonlNames(dir: string): string[] {
  return cachedEntries(dir).filter(e => e.name.endsWith('.jsonl')).map(e => e.name);
}

/**
 * Whether every project dir was read and none names a transcript of `id`. False as soon as one could not be read, which {@link findTranscript} answers like
 * one that holds nothing: for a caller to whom "there is none" is a verdict.
 */
export function namesNoTranscript(root: string, id: string): boolean {
  const wanted = id + '.jsonl';
  const dirs = entriesIfRead(root);
  return dirs !== null && dirs.every(d => !d.isDir || entriesIfRead(path.join(root, d.name))?.every(e => e.name !== wanted) === true);
}

/** Visit every `.jsonl` name in every project dir, statting nothing. An unreadable root visits nothing and an unreadable dir is skipped. */
function forEachJsonlName(root: string, visit: (name: string, dir: string, dirName: string) => void): void {
  for (const d of cachedEntries(root)) {
    if (!d.isDir) continue;
    const dir = path.join(root, d.name);
    for (const name of jsonlNames(dir)) visit(name, dir, d.name);
  }
}

/**
 * Which files a tiered walk stats (#662). Directory mtime cannot replace the per-file stat — an append moves the file's mtime, not its dir's — so a walk
 * given tiers still stats every file it has never seen and every **hot** one (last-seen mtime within `hotAfterMs` of the walk's clock), but re-stats the
 * **cold** rest round-robin: `ceil(coldCount × elapsed / coldCycleMs)` of them per walk, least recently stat-ed first, the whole cold set once `elapsed`
 * reaches the cycle. Every other cold file is answered from its remembered ref. Accepted lag: an append to a file idle longer than `hotAfterMs` reaches
 * the listing at most one cycle late, and the re-stat that sees it makes it hot again. Owned by the caller ({@link createStatTiers}), one per root.
 */
export interface StatTiers {
  readonly hotAfterMs: number;
  readonly coldCycleMs: number;
  /** Per file: the ref its last stat produced, and the walk clock of that stat. */
  readonly seen: Map<string, { ref: TranscriptRef; statAtMs: number }>;
  /** The clock of the last walk, null before the first. */
  lastWalkMs: number | null;
}

export function createStatTiers(opts: { hotAfterMs: number; coldCycleMs: number }): StatTiers {
  return { hotAfterMs: opts.hotAfterMs, coldCycleMs: opts.coldCycleMs, seen: new Map(), lastWalkMs: null };
}

/** One enumerated file, with whatever its caller needs back alongside the ref. */
interface Candidate { full: string; dirName: string }

/**
 * Stat `cands` — all of them without `tiers`, else the subset {@link StatTiers} picks — and return each one still present with its ref, in input order.
 * With tiers, the state is updated: refreshed refs, files no longer enumerated dropped, a file whose stat fails dropped and left out.
 */
function statCandidates<T extends Candidate>(cands: readonly T[], tiers: StatTiers | undefined, nowMs: number): [T, TranscriptRef][] {
  const out: [T, TranscriptRef][] = [];
  if (!tiers) {
    for (const c of cands) {
      const ref = statRef(c.full, c.dirName);
      if (ref) out.push([c, ref]);
    }
    return out;
  }
  const cold: T[] = [];
  const restat = new Set<string>();
  for (const c of cands) {
    const prev = tiers.seen.get(c.full);
    if (!prev || nowMs - prev.ref.mtimeMs < tiers.hotAfterMs) restat.add(c.full);
    else cold.push(c);
  }
  const elapsed = tiers.lastWalkMs === null ? Infinity : Math.max(0, nowMs - tiers.lastWalkMs);
  const budget = elapsed >= tiers.coldCycleMs ? cold.length : Math.min(cold.length, Math.ceil(cold.length * elapsed / tiers.coldCycleMs));
  if (budget > 0) {
    const due = budget === cold.length ? cold : [...cold].sort((a, b) => tiers.seen.get(a.full)!.statAtMs - tiers.seen.get(b.full)!.statAtMs).slice(0, budget);
    for (const c of due) restat.add(c.full);
  }
  const listed = new Set<string>();
  for (const c of cands) {
    listed.add(c.full);
    if (!restat.has(c.full)) {
      out.push([c, tiers.seen.get(c.full)!.ref]);
      continue;
    }
    const ref = statRef(c.full, c.dirName);
    if (!ref) { tiers.seen.delete(c.full); continue; }
    tiers.seen.set(c.full, { ref, statAtMs: nowMs });
    out.push([c, ref]);
  }
  for (const file of tiers.seen.keys()) if (!listed.has(file)) tiers.seen.delete(file);
  tiers.lastWalkMs = nowMs;
  return out;
}

/**
 * List every `.jsonl` transcript with its mtime, across all project dirs. Readdirs are gated by directory mtime: an entry added, removed or renamed moves
 * it, so each dir is re-read only then (`dir-cache.ts`), and a new file is seen — and stat-ed — on the very next walk. Without `tiers` every file is stat-ed
 * on every walk, so the listing is never stale; with them a walk stats only what {@link StatTiers} picks, and `nowMs` is its clock.
 */
export function listTranscripts(root: string, tiers?: StatTiers, nowMs: number = Date.now()): TranscriptRef[] {
  const cands: Candidate[] = [];
  forEachJsonlName(root, (name, dir, dirName) => { cands.push({ full: path.join(dir, name), dirName }); });
  return statCandidates(cands, tiers, nowMs).map(([, ref]) => ref);
}

/**
 * {@link listTranscripts} for a `tiers` no walk has seeded yet, in slices (#721): that first walk reads every dir and stats every file — ~100 ms over
 * 3700 transcripts on this machine (2026-12-03) — so it yields between dirs and between stats instead of holding the loop for all of it. It seeds
 * `tiers` exactly as a synchronous first walk would. Given seeded tiers it is the synchronous walk, which then stats only the hot and due files.
 */
export async function listTranscriptsInSlices(root: string, tiers: StatTiers, nowMs: number = Date.now()): Promise<TranscriptRef[]> {
  if (tiers.lastWalkMs !== null) return listTranscripts(root, tiers, nowMs);
  const tick = sliceClock();
  const cands: Candidate[] = [];
  for (const d of cachedEntries(root)) {
    if (!d.isDir) continue;
    const dir = path.join(root, d.name);
    for (const name of jsonlNames(dir)) cands.push({ full: path.join(dir, name), dirName: d.name });
    await tick();
  }
  const refs: TranscriptRef[] = [];
  for (const c of cands) {
    const ref = statRef(c.full, c.dirName);
    if (ref) {
      tiers.seen.set(c.full, { ref, statAtMs: nowMs });
      refs.push(ref);
    }
    await tick();
  }
  tiers.lastWalkMs = nowMs;
  return refs;
}

/** A transcript that carries spend, and whose session it belongs to. */
export interface UsageTranscriptRef extends TranscriptRef {
  /**
   * The session that launched this subagent, for a
   * `<sessionId>/subagents/*.jsonl` file — null for a top-level transcript.
   */
  parentId: string | null;
}

/**
 * Every transcript that carries *spend*: the top-level files plus the nested
 * `<projectDir>/<sessionId>/subagents/agent-*.jsonl` ones the CLI writes for
 * each subagent a session launches.
 *
 * Deliberately a second enumeration rather than a wider {@link listTranscripts}:
 * that one's callers treat one file as one session, so a subagent file reaching
 * them would become an extra session row, an extra analytics report and a
 * resolvable `/api/sessions/:id`. Only the usage ledger asks the question a
 * subagent file answers — what the *account* spent, where a subagent turn spends
 * like any other — so only it reads this list.
 *
 * The nesting depth is exactly one session dir plus `subagents/`, matching what
 * the CLI writes; nothing deeper is walked.
 */
export function listUsageTranscripts(root: string): UsageTranscriptRef[] {
  const top: UsageTranscriptRef[] = [];
  const nested: UsageTranscriptRef[] = [];
  // One pass per project dir: its cached entries give both the top-level `.jsonl` names and the session dirs.
  for (const d of cachedEntries(root)) {
    if (!d.isDir) continue;
    const dir = path.join(root, d.name);
    for (const e of cachedEntries(dir)) {
      if (!e.isDir) {
        if (!e.name.endsWith('.jsonl')) continue;
        const ref = statRef(path.join(dir, e.name), d.name);
        if (ref) top.push({ ...ref, parentId: null });
        continue;
      }
      const agentDir = path.join(dir, e.name, SUBAGENT_DIR);
      for (const name of jsonlNames(agentDir)) {
        const ref = statRef(path.join(agentDir, name), d.name);
        if (ref) nested.push({ ...ref, parentId: e.name });
      }
    }
  }
  return top.concat(nested);
}

/**
 * {@link listUsageTranscripts} in slices: the same refs in the same order, every file stat-ed on every call (no {@link StatTiers} — a lagged stat drops
 * ledger spend for good, #662), but it yields between project dirs and between stats, as {@link listTranscriptsInSlices} does, so the usage ledger's
 * minute tick (~9,600 files on 2026-12-07) never holds the loop for the whole walk.
 */
export async function listUsageTranscriptsInSlices(root: string): Promise<UsageTranscriptRef[]> {
  const tick = sliceClock();
  const topCands: Candidate[] = [];
  const nestedCands: (Candidate & { parentId: string })[] = [];
  for (const d of cachedEntries(root)) {
    if (!d.isDir) continue;
    const dir = path.join(root, d.name);
    for (const e of cachedEntries(dir)) {
      if (!e.isDir) {
        if (e.name.endsWith('.jsonl')) topCands.push({ full: path.join(dir, e.name), dirName: d.name });
        continue;
      }
      const agentDir = path.join(dir, e.name, SUBAGENT_DIR);
      for (const name of jsonlNames(agentDir)) nestedCands.push({ full: path.join(agentDir, name), dirName: d.name, parentId: e.name });
    }
    await tick();
  }
  const top: UsageTranscriptRef[] = [];
  for (const c of topCands) {
    const ref = statRef(c.full, c.dirName);
    if (ref) top.push({ ...ref, parentId: null });
    await tick();
  }
  const nested: UsageTranscriptRef[] = [];
  for (const c of nestedCands) {
    const ref = statRef(c.full, c.dirName);
    if (ref) nested.push({ ...ref, parentId: c.parentId });
    await tick();
  }
  return top.concat(nested);
}

/**
 * Collapse per-file refs to one per session id, keeping the newest file.
 *
 * An id does not name a file: Claude Code files each record under the project
 * dir derived from the cwd at write time, so a session that `cd`s into a git
 * worktree keeps its id and starts a second `.jsonl` in a second project dir.
 * `listTranscripts` stays the raw per-file enumeration — the usage ledger and
 * analytics need every half — and this reduction is the one answer to "which
 * file *is* this session now".
 */
function newestPerId(refs: readonly TranscriptRef[]): TranscriptRef[] {
  const byId = new Map<string, TranscriptRef>();
  for (const ref of refs) {
    const seen = byId.get(ref.id);
    if (!seen || ref.mtimeMs > seen.mtimeMs) byId.set(ref.id, ref);
  }
  return [...byId.values()];
}

/**
 * The live transcript for one session id, or undefined when nothing names it.
 *
 * Every caller resolving an id to a file to *read* goes through here (or
 * {@link findTranscriptByPrefix}) rather than a plain `find` over a listing,
 * which returns whichever half
 * `readdirSync` yielded first, so a split session's chat drawer or detail pane
 * could be served the abandoned half of its own transcript.
 *
 * `refs`, when given, is a listing the caller already took this request (`scanSnapshot` lists once and resolves every held wait from it); nothing is
 * read from disk then. Without them each call walks the directory names and stats only the matches, so an id is compared with enumerated names and
 * never joined into a path, and nothing is cached: a transcript created a moment ago is found.
 */
export function findTranscript(root: string, id: string, refs?: readonly TranscriptRef[]): TranscriptRef | undefined {
  if (refs) return newestPerId(refs.filter(t => t.id === id))[0];
  const wanted = id + '.jsonl';
  const matches: TranscriptRef[] = [];
  forEachJsonlName(root, (name, dir, dirName) => {
    if (name !== wanted) return;
    const ref = statRef(path.join(dir, name), dirName);
    if (ref) matches.push(ref);
  });
  return newestPerId(matches)[0];
}

/**
 * The live transcript for a logged id *prefix* (the `/kaizen` log keys sessions by one), or undefined. Same rule as {@link findTranscript}: newest half
 * per id, then the newest of those ids, so a split session resolves to the half it is writing now rather than whichever `readdirSync` yielded first.
 */
export function findTranscriptByPrefix(refs: readonly TranscriptRef[], prefix: string): TranscriptRef | undefined {
  return newestPerId(refs.filter(t => t.id.startsWith(prefix))).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
}

/**
 * Newest conversational message in one session's transcript, in ms — or null
 * when the session is unknown, unreadable, or has no stamped message yet.
 *
 * The staleness probe behind the remote stores' `sweepDecided`. Deliberately
 * `lastMessageTs` and not `lastTimestamp`: hook and queue-operation records bump
 * the file without a turn happening, and treating one of those as "the terminal
 * decided it" would yank a plan out of the dashboard while it was still live.
 * Same field, and so the same fail direction, as the `permissionWait` gate in
 * {@link scanSessions}.
 *
 * A subagent cannot move this value: it writes its own file under
 * `<id>/subagents/`, and no sidechain record ever lands in the parent transcript
 * `findTranscript` returns, so the newest message is always the main thread's.
 */
export function lastMessageMs(root: string, sessionId: string, refs?: readonly TranscriptRef[]): number | null {
  let ref: TranscriptRef | undefined;
  try { ref = findTranscript(root, sessionId, refs); }
  catch { return null; }
  if (!ref) return null;
  const parsed = readTranscript(ref.file);
  if (!parsed || !parsed.lastMessageTs) return null;
  const ms = Date.parse(parsed.lastMessageTs);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * How long a subagent file may go unwritten and still count as running. Longer
 * than the Bash tool's 10-minute maximum timeout, so a subagent sitting inside
 * its longest possible single tool call is still evidence.
 */
export const SUBAGENT_STALL_MS = 15 * 60 * 1000;

/**
 * Each subagent file's last verdict, keyed by path: reused while its `mtimeMs` and `size` hold, so an unchanged file is not re-parsed every poll.
 * {@link pruneSubagentVerdicts} drops every entry past {@link SUBAGENT_STALL_MS} once per scan, which bounds the map to files written in the last 15
 * minutes — including those of sessions that have left the candidate pool, whose files {@link subagentRunning} never visits again (#790).
 */
const subagentVerdicts = new Map<string, { mtimeMs: number; size: number; unfinished: boolean }>();
let subagentReads = 0;
/** The part of {@link subagentReads} {@link warmSubagentVerdicts} made. */
let subagentWarmReads = 0;

/** Test seam: how many subagent files were actually parsed for a verdict in this process, how many of them by the warm, and how many verdicts are held. */
export function subagentCheckStats(): { reads: number; warmReads: number; entries: number } {
  return { reads: subagentReads, warmReads: subagentWarmReads, entries: subagentVerdicts.size };
}

/** The `agent-*.jsonl` files in `dir`, in listing order. */
function agentFilesIn(dir: string): string[] {
  return cachedEntries(dir).filter(({ name }) => name.startsWith('agent-') && name.endsWith('.jsonl')).map(({ name }) => path.join(dir, name));
}

/** The `stat` of a subagent file written within {@link SUBAGENT_STALL_MS} of `nowMs`; null, and its verdict dropped, for a gone or older one. */
function freshSubagentStat(file: string, nowMs: number): fs.Stats | null {
  let stat: fs.Stats | null = null;
  try { stat = fs.statSync(file); } catch { /* gone */ }
  if (stat && nowMs - stat.mtimeMs <= SUBAGENT_STALL_MS) return stat;
  subagentVerdicts.delete(file);
  return null;
}

/** The held verdict on `file`, undefined when there is none or the file changed since. */
function heldVerdict(file: string, stat: fs.Stats): boolean | undefined {
  const seen = subagentVerdicts.get(file);
  return seen && seen.mtimeMs === stat.mtimeMs && seen.size === stat.size ? seen.unfinished : undefined;
}

/** Was `file` written recently, with its newest message mid-turn? Parsed only when its size or mtime moved since the last call. */
function subagentUnfinished(file: string, nowMs: number): boolean {
  const stat = freshSubagentStat(file, nowMs);
  if (!stat) return false;
  const held = heldVerdict(file, stat);
  if (held !== undefined) return held;
  subagentReads++;
  const sub = readTranscript(file, { memo: false });
  if (!sub) return false; // a failed read is no verdict: the next call reads again
  const unfinished = sub.hasMessages && !sub.turnComplete;
  subagentVerdicts.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, unfinished });
  return unfinished;
}

/**
 * Reach, a few files per event-loop turn, the verdicts {@link subagentRunning} would otherwise reach in the turn that asks (#891): for each of
 * `parentFiles`, its subagent files up to and including the first unfinished one, which is where that check stops too. Not `warmTranscripts`: hundreds of
 * finished subagents would push listed sessions out of the tail memo.
 */
export async function warmSubagentVerdicts(parentFiles: readonly string[], nowMs: number): Promise<void> {
  const settled = new Set<string>();
  const files = parentFiles.flatMap(parent => agentFilesIn(subagentDirOf(parent)).map(file => ({ parent, file })));
  await inSlices(files, ({ parent, file }) => {
    if (settled.has(parent)) return null;
    const stat = freshSubagentStat(file, nowMs);
    return stat && heldVerdict(file, stat) === undefined ? file : null;
  }, ({ parent, file }) => {
    if (settled.has(parent)) return;
    const before = subagentReads;
    if (subagentUnfinished(file, nowMs)) settled.add(parent);
    subagentWarmReads += subagentReads - before;
  });
}

/**
 * Is a subagent of this session still running? The status ladder's evidence for
 * a parent parked on a dispatched agent (bug-25): the parked parent writes
 * nothing while it waits, so its own transcript reads finished (background
 * launch → `end_turn`) or stalled (sync `tool_use` gone quiet).
 *
 * True only when all three hold, cheapest first:
 *  1. an `agent-*.jsonl` under `<dir>/<sessionId>/subagents/` was written within
 *     {@link SUBAGENT_STALL_MS} — no directory is the common case, one `stat` (the listing goes through `dir-cache.ts`);
 *  2. that file's newest message is mid-turn (a finished subagent ends `end_turn`, on an API-error record or on an interrupt) — parsed only when its
 *     size or mtime moved since the last call, which the poll and the row route do ahead of this in slices ({@link warmSubagentVerdicts});
 *  3. the parent still has a launch `running` per `readAgentsCached` — the veto
 *     for an interrupted run, where Esc gives the parent a `tool_result` but
 *     leaves the subagent file fresh and mid-turn.
 */
export function subagentRunning(parentFile: string, sessionId: string, nowMs: number): boolean {
  const dir = path.join(path.dirname(parentFile), sessionId, SUBAGENT_DIR);
  if (!agentFilesIn(dir).some(file => subagentUnfinished(file, nowMs))) return false;
  const jobs = readAgentsCached(parentFile);
  return !!jobs && jobs.some(j => j.status === 'running');
}

/**
 * Drop every held subagent verdict whose file was last written more than {@link SUBAGENT_STALL_MS} before `nowMs`. `scanSessions` calls it once per
 * pass: {@link subagentRunning} only evicts the files it visits, and a session that left the candidate pool is never visited again (#790).
 */
export function pruneSubagentVerdicts(nowMs: number): void {
  for (const [file, v] of subagentVerdicts) if (nowMs - v.mtimeMs > SUBAGENT_STALL_MS) subagentVerdicts.delete(file);
}

/**
 * The parents among `refs` with an `agent-*.jsonl` written within {@link SUBAGENT_STALL_MS} of `nowMs` — exactly the parents step 3 of
 * {@link subagentRunning} may parse a subagent file of, or fold with the synchronous `readAgentsCached`. The poll's warm does both first in slices, so the
 * scan after it finds them cached (#790, #891). One listing per parent through `dir-cache.ts`, one `stat` per agent file; no file is parsed.
 */
export function parentsWithFreshSubagents(refs: readonly TranscriptRef[], nowMs: number): string[] {
  const out: string[] = [];
  for (const ref of refs) {
    const dir = path.join(path.dirname(ref.file), ref.id, SUBAGENT_DIR);
    if (agentFilesIn(dir).some(file => freshSubagentStat(file, nowMs) !== null)) out.push(ref.file);
  }
  return out;
}

/**
 * Running `claude` processes (informational cross-check), counted from the `ps -Ao pid=,comm=` stdout the live-cwd set already reads — so one probe
 * forks one `ps` for both. `null` when `ps` failed; `0` when it ran and matched nothing, where the cwd set answers `null` instead.
 */
export function countClaudeProcs(psOut: string | null): number | null {
  return psOut === null ? null : parsePsClaudePids(psOut).length;
}

/**
 * Pids of every running `claude` CLI process, from `ps -Ao pid=,comm=` stdout.
 *
 * Matches comm against `/(^|\/)claude$/`; `countClaudeProcs` counts these same
 * matches, so the live-cwd probe and the process count cannot disagree. Comm is everything after the pid and
 * may contain spaces (`…/Application Support/Claude/…`), so the split is at the
 * first whitespace run only.
 */
export function parsePsClaudePids(out: string): string[] {
  const pids: string[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m && /(^|\/)claude$/.test(m[2])) pids.push(m[1]);
  }
  return pids;
}

/** Cwd set from `lsof … -Fn` stdout. Non-`n` lines and a bare `n` are ignored. */
export function parseLsofCwds(out: string): Set<string> {
  const set = new Set<string>();
  for (const line of out.split('\n')) {
    if (line.startsWith('n') && line.length > 1) set.add(normCwd(line.slice(1)));
  }
  return set;
}

/**
 * The live-cwd set from both probes' stdout, or `null` to skip the gate.
 *
 * Fail open on every uncertain input — a `null` here costs a stalled session a
 * yellow badge instead of a gray one, while a wrongly empty set would mark
 * *every* session dead, which is exactly the bug this replaced. So: `ps` failed,
 * `ps` matched no pid at all (a launcher we no longer recognize), or `lsof`
 * produced nothing usable all return `null`.
 */
export function composeLiveCwds(psOut: string | null, lsofOut: string | null): Set<string> | null {
  if (psOut === null) return null;
  if (parsePsClaudePids(psOut).length === 0) return null;
  if (lsofOut === null) return null;
  const set = parseLsofCwds(lsofOut);
  // Pids exist but lsof named no cwd: it answered nothing usable, so fail open
  // rather than let an empty set condemn every session.
  return set.size === 0 ? null : set;
}

/**
 * The stdout of a *failed* `lsof` run, when it can still be trusted.
 *
 * A non-zero exit is normal here — lsof warns and exits 1 on processes it may
 * not inspect, having already printed the ones it could, so that stdout is a
 * complete answer about a subset. A timeout or signal kill is not: the child was
 * cut off mid-stream, so its stdout is a *truncated* list, and a truncated live
 * set marks live sessions dead — the very failure this probe exists to avoid.
 * Everything but a clean non-zero exit therefore fails open with `null`.
 */
export function usableLsofStdout(err: unknown): string | null {
  const e = (err ?? {}) as { status?: number | null; signal?: string | null; stdout?: string | Buffer };
  if (typeof e.status !== 'number' || e.status === 0) return null;  // killed, or never ran
  if (e.signal) return null;
  const out = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '';
  return out === '' ? null : out;
}

/** One finished probe child: its exit code (null when it never ran, or died by a signal), the signal, and whatever stdout it printed. */
export interface ProbeResult {
  code: number | null;
  signal: string | null;
  stdout: string;
}

/** What runs one probe child. Resolves on every outcome, a failed spawn included; {@link setProbeExec} swaps it in tests. */
export type ProbeExec = (bin: string, args: string[], opts: { timeoutMs: number; maxBuffer?: number }) => Promise<ProbeResult>;

/** Every process-liveness answer one scan needs; each field null when its probe could not answer (callers fail open). */
export interface ProcProbe {
  /** Running `claude` CLI processes, from `ps -Ao pid=,comm=`. */
  runningClaudeProcs: number | null;
  /** Cwds of those processes, from `lsof` ({@link composeLiveCwds}). */
  liveCwds: Set<string> | null;
  /** Session ids named in a live `claude` argv, from `ps -Ao pid=,args=` ({@link parsePsSessionIds}). */
  liveSessionIds: Set<string> | null;
  /** Pids of those `claude` processes ({@link parsePsClaudePids} over the same `comm` read); matched against Claude Code's session registry (#588 D3). */
  claudePids: Set<string> | null;
}

/** Per-child kill timer for the probe. */
export const PROBE_CHILD_TIMEOUT_MS = 2000;

/**
 * Run one probe child without blocking the event loop, for at most `timeoutMs` and `runChild`'s grace. A child that was killed or given up on reads
 * `code: null`, so its truncated stdout is never taken for a complete answer.
 */
export async function runProbeChild(bin: string, args: string[], opts: { timeoutMs: number; maxBuffer?: number }): Promise<ProbeResult> {
  const r = await runChild(bin, args, opts);
  return { code: r.code, signal: r.signal ?? (r.timedOut ? 'SIGKILL' : null), stdout: r.stdout };
}

let probeExec: ProbeExec | null = null;

/** Test seam: swap what runs the probe's children. `null` restores {@link runProbeChild}. Mirrors {@link setPsRunner}. */
export function setProbeExec(fn: ProbeExec | null): void {
  probeExec = fn;
}

/**
 * The process-liveness probe: which `claude` CLI processes run, in which working directories, under which session ids. The transcript records a
 * session's `cwd`; if no live process shares it, the session is dead (closed/cleaned) and cannot be actively working.
 *
 * Pids come from `ps` rather than `lsof -c claude`, which matches the *binary's filename*: the native installer runs each version as a file named
 * after it (`~/.local/share/claude/versions/2.1.250`) reached through a `claude` symlink, so lsof reported it as `2.1.250` and every session under it
 * read dead. `ps` reports the launcher path, which ends in `claude` for both install flavours.
 *
 * Async, with both `ps` reads in parallel and `lsof` after them, so a hung child costs this probe its kill timer and never blocks every other request
 * for it. Each field fails open on its own: `ps comm` failed → count and cwds null; no claude pid → `lsof` is not run, cwds null, count 0; `ps args`
 * failed → ids null. Granularity of the cwd set is per-cwd: two sessions in one directory cannot be told apart. Resolves on every failed or killed
 * child; only an exec that breaks the {@link ProbeResult} contract can make it reject.
 */
export async function probeProcesses(opts: { exec?: ProbeExec; timeoutMs?: number } = {}): Promise<ProcProbe> {
  const exec = opts.exec ?? probeExec ?? runProbeChild;
  const timeoutMs = opts.timeoutMs ?? PROBE_CHILD_TIMEOUT_MS;
  const run = (bin: string, args: string[], maxBuffer?: number): Promise<ProbeResult | null> =>
    Promise.resolve().then(() => exec(bin, args, { timeoutMs, maxBuffer })).catch(() => null);
  const stdoutOf = (r: ProbeResult | null): string | null => (r && r.code === 0 ? r.stdout : null);

  const [comm, args] = await Promise.all([
    run('ps', ['-Ao', 'pid=,comm=']).then(stdoutOf),
    run('ps', ['-Ao', 'pid=,args='], 8 * 1024 * 1024).then(stdoutOf)
  ]);
  const pids = comm === null ? [] : parsePsClaudePids(comm);
  let lsofOut: string | null = null;
  if (pids.length) {
    const r = await run('lsof', ['-p', pids.join(','), '-a', '-d', 'cwd', '-Fn']);
    lsofOut = !r ? null : r.code === 0 ? r.stdout : usableLsofStdout({ status: r.code, signal: r.signal, stdout: r.stdout });
  }
  return {
    runningClaudeProcs: countClaudeProcs(comm),
    liveCwds: composeLiveCwds(comm, lsofOut),
    liveSessionIds: args === null ? null : parsePsSessionIds(args),
    claudePids: comm === null ? null : new Set(pids)
  };
}

/**
 * Session ids carried by live `claude` command lines, from `ps -Ao pid=,args=`
 * stdout. Pure; {@link liveSessionIds} runs the probe.
 *
 * Both flags are collected — `--session-id <id>` (a fresh headless
 * launch names its own id) and `--resume <id>` — and a hand-typed `--flag=<id>`
 * is the same live process, so `=` counts too. So does `-r <id>`, the short form of `--resume`, as a word of its own; it takes no `=`. An "id" that
 * starts with `-` is the next option after a bare `--resume` (the picker), not a value. The id charset mirrors
 * `SAFE_SESSION_ID_RE` in `session-id.ts`, and the match must end on whitespace or the end
 * of the line: an id with an out-of-charset character (`--resume a/b`) is not
 * this repo's id shape, and a prefix of it (`a`) would be a different session.
 *
 * A line only counts if it mentions `claude` at all. That is a substring test,
 * not the launcher-basename test {@link parsePsClaudePids} does, because `args=`
 * carries the whole command line: an argv-based match can therefore false-
 * positive on some unrelated command mentioning both. Deliberate — a false
 * positive costs one refused resume, a false negative costs a second writer.
 *
 * What no pattern can find: `claude --continue`, and `--resume`/`-r` with the picker or a title, put no id on the command line.
 * `session-registry.ts` can name those sessions, and only the session detail asks it.
 *
 * A fork only reads its `--resume` (or `-r`) id, so the original is free: `--fork-session` beside a `--session-id`, which names the session the process writes, or
 * right next to the `--resume`, as a terminal has it (before it, only among the first options, which no prompt comes before). Anywhere else the word may be prompt text, which is on the line too, so the id counts.
 */
export function parsePsSessionIds(out: string): Set<string> {
  const ids = new Set<string>();
  for (const line of out.split('\n')) {
    if (!line.includes('claude')) continue;
    const fork = /--fork-session(?=\s|$)/.test(line) && /--session-id[ =]/.test(line);
    for (const m of line.matchAll(/(claude\S*(?: +-\S+)* +--fork-session +)?(?:--(session-id|resume)[ =]|(?<=\s)-r )(?!-)([A-Za-z0-9._-]+)(?=\s|$)( +--fork-session(?=\s|$))?/g)) {
      if (m[2] === 'session-id' || !(fork || m[1] || m[4])) ids.add(m[3]);
    }
  }
  return ids;
}

/** Test seam for {@link liveSessionIds}, the resume guard's synchronous `ps`. */
export type PsRunner = () => string;

let psRunner: PsRunner | null = null;

/**
 * Test seam: swap the `ps` runner. `null` restores the real `execFileSync`.
 * Mirrors `setSpawner` in `spawn.ts` — no test shells out for real, and none
 * depends on what happens to be running on the machine.
 */
export function setPsRunner(fn: PsRunner | null): void {
  psRunner = fn;
}

/**
 * Every session id a live `claude` process names in its argv, or `null` when
 * the probe could not run.
 *
 * The per-session-id answer the live-cwd set cannot give: it resolves to a
 * *directory*, so two sessions in one repo are indistinguishable. `serveSpawn`'s
 * resume guard needs the id, and needs it for children this process never
 * spawned — a session started from a terminal, from a second dashboard, or
 * before the last restart, none of which the launch store can see.
 *
 * **`null` means the opposite of what it means for the cwd set.** There, failing
 * open costs a badge colour; here it means the guard cannot fire, so the
 * store-based check stands alone and a legal resume is never refused on a
 * probe that never ran. Keep this probe as simple as it looks.
 *
 * A second `ps` fork rather than teaching the cwd probe's one to serve both: that
 * one parses `comm=`, and the launcher path can contain spaces
 * (`…/Application Support/…`), so a merged format reintroduces exactly the
 * parsing ambiguity its comment warns about — for one saved fork per poll.
 *
 * Synchronous, unlike {@link probeProcesses}, which answers the same question for the scan: the resume guard runs on a rare POST and must see a
 * session launched a moment ago, which the shared probe's cache could miss.
 */
export function liveSessionIds(): Set<string> | null {
  try {
    const out = psRunner
      ? psRunner()
      : execFileSync('ps', ['-Ao', 'pid=,args='], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 });
    return parsePsSessionIds(out);
  } catch {
    return null;
  }
}

/** What one row needs beyond its transcript: the clock, the activity window and the injected sets `scanSessions` documents on {@link ScanOptions}. */
export interface RowOptions extends Pick<ScanOptions, 'homeDir' | 'claudeRoots' | 'pendingIds' | 'planIds' | 'messageIds' | 'permissionWaits' | 'stopStates' | 'stoppedAt' | 'desktopOwnedIds' | 'handOverFailedIds' | 'accountOf' | 'folderStands'> {
  now: number;
  activeWindowMin: number;
  /** The live-cwd set; null fails open, as `skipProcScan` does. */
  liveCwds: Set<string> | null;
  /** Session ids named by a live `claude` argv; null or omitted fails open, as `skipProcScan` does: no row is flagged `processLive`. */
  liveSessionIds?: Set<string> | null;
  lessons: readonly SessionAnalyticsLesson[] | null;
  /**
   * Apply the list's skips (no conversational message, slash-command only, the token-refresh cwd) by answering null. The row-by-id route leaves them
   * off, so a routine run the list would hide still opens.
   */
  scanSkips?: boolean;
}

/** One `Session` row from one transcript; null when it cannot be read, or when `scanSkips` drops it. */
export function sessionFromRef(ref: TranscriptRef, opts: RowOptions): Session | null {
  const skips = opts.scanSkips === true;
  const live = opts.liveCwds;
  const parsed = readTranscript(ref.file);
  if (!parsed) return null;
  // Skip transcripts with no conversational message: a session just started or
  // just `/clear`ed writes a fresh UUID file holding only queue-operation/
  // attachment/meta records. Its fresh mtime would read recent + turnComplete
  // = "incomplete", showing a phantom "pending" row beside the real session
  // (which `/clear` abandoned). Nothing to display → drop it.
  if (skips && !parsed.hasMessages) return null;
  // Skip a transcript whose whole conversation is local slash-command plumbing
  // — `/login` (or `!ls`) run in a fresh terminal. Those records are user-role
  // messages, so the guard above passes them, but no assistant ever answered
  // and no tokens were spent: a 0% phantom row reading "your turn". Same
  // policy as above — nothing to display → drop it.
  if (skips && parsed.commandOnly) return null;
  // The launch cwd, not the newest record's: a `cd` inside a Bash tool call
  // moves the transcript's cwd for the rest of the session, which would label
  // the row with a fragment like `open` and group it there in the Settings
  // filter. Falls back to the newest cwd when the head window held none.
  const projectPath = parsed.originCwd || parsed.cwd || null;
  // The dashboard's own token-renewal turns run in a dedicated cwd; their
  // transcripts are plumbing, not a session to display.
  if (skips && projectPath && normCwd(projectPath) === normCwd(refreshCwd(opts.homeDir))) return null;
  const project = projectPath ? projectNameOf(projectPath) : decodeProjectName(ref.dirName);
  // Recency tracks real agent activity, not file touches: selecting a session
  // in Claude Code appends timestamp-less mode/last-prompt/custom-title records
  // that bump the file mtime without any turn happening. Use the newest
  // conversational message's timestamp; fall back to mtime only if absent. The row's
  // `updatedMs` (the Last column) reads the same value: Claude Code also appends `cost-state`
  // records to several idle transcripts at once, which made them all read the same "Last".
  // `candidateWalk` ranks the rows by it too, or those touches push a waiting session off the board (#1084).
  const lastMsgMs = messageMsOf(parsed);
  const activityMs = lastActivityMs(ref, parsed);
  const recent = opts.now - activityMs <= opts.activeWindowMin * 60 * 1000;
  let status: Session['status'];
  // Dead process (cwd not in the live set) → nothing is running and nothing
  // will resume on its own, so the session is idle no matter what the last
  // transcript record implies (interrupted mid-turn, unanswered question…).
  // Two keys, either one matching is proof of life. `lsof` reports the
  // *process* cwd, and the transcript's newest cwd drifts away from it in
  // both directions — shell drift moves the transcript (a `cd` in a tool
  // call), process drift moves the process (entering a worktree) — so
  // neither key alone is reliable (bug-7). Still exact equality per key: no
  // containment, so per-cwd granularity stays the documented limit.
  const liveKeys = [parsed.originCwd, parsed.cwd].filter((k): k is string => !!k);
  // A mark from this server's own Stop is per-session proof the process is gone, and wins over a live cwd it may share with other sessions. A record
  // newer than the mark means something wrote since (a resume), so it no longer applies.
  const stoppedAtMs = opts.stoppedAt?.get(ref.id);
  const stoppedHere = stoppedAtMs !== undefined && !(Number.isFinite(lastMsgMs) && lastMsgMs > stoppedAtMs);
  const dead = stoppedHere || (live !== null && liveKeys.length > 0
    && !liveKeys.some(k => live.has(normCwd(k))));
  // A held wait outranks even the liveness gate: the hook is holding a socket
  // open right now, which is stronger evidence of a live session than lsof's
  // per-cwd view. It also beats the transcript, which won't show the question
  // until the tool call resolves.
  const remoteQuestion = opts.pendingIds ? opts.pendingIds.has(ref.id) : false;
  // A held plan is the same kind of evidence as a held question — an open
  // socket right now — so it sits beside it, above the liveness gate.
  const remotePlan = !remoteQuestion && (opts.planIds ? opts.planIds.has(ref.id) : false);
  // A held reply window is the same kind of evidence again — the Stop hook is
  // holding a socket open right now — so it joins the chain above the gates.
  const remoteReply = !remoteQuestion && !remotePlan
    && (opts.messageIds ? opts.messageIds.has(ref.id) : false);
  // A permission dialog is open in the terminal. It never reaches the
  // transcript, so the flag comes from the Notification hook — and it is
  // believed only until the transcript moves on: answering the dialog (allow
  // OR deny) appends a record, so a message newer than the notification means
  // the dialog is gone (the `tool_use` is stamped before it opens, and both times are this host's clock). Unlike a held remote wait this carries no liveness
  // evidence (the hook fired and exited), so it sits BELOW the dead gate.
  const notifiedAt = opts.permissionWaits?.get(ref.id);
  const permissionWait = !remoteQuestion && !remotePlan && !remoteReply && !dead && notifiedAt !== undefined
    && !(Number.isFinite(lastMsgMs) && lastMsgMs > notifiedAt);
  if (remoteQuestion) status = 'question';                           // blue — a wait is held for it
  else if (remotePlan) status = 'question';                          // blue — a plan is held for a verdict
  else if (remoteReply) status = 'question';                         // blue — a reply window is open
  else if (dead) status = 'idle';                                    // gray — no live process
  else if (permissionWait) status = 'question';                      // blue — dialog open in the terminal
  else if (parsed.waitingOnQuestion) status = 'question';            // blue — needs an answer, beats all
  else if (recent && !parsed.turnComplete) status = 'working';       // green — machine actively churning
  // A parent parked on a subagent writes nothing, so its own transcript reads
  // done or stalled. Below `dead` and every question arm; evaluated only when
  // the ladder would otherwise say idle/incomplete, so the probe stays off
  // every row the arm above already settled.
  else if (subagentRunning(ref.file, ref.id, opts.now)) status = 'working';   // green — parked on a running subagent
  else if (parsed.turnComplete && !recent) status = 'idle';          // gray — finished and dormant
  else status = 'incomplete';                                        // yellow — your turn (recent+done) OR stalled (stale+pending)
  // Only present when this server holds a live handle for the id — the field
  // is deliberately absent, not false, for every other row (see `stopState`).
  const stopState = opts.stopStates?.get(ref.id);
  const surface = sessionSurface(parsed.entrypoint);
  // A process this server cannot signal but the process table shows (see `processLive`): the same absent-not-false encoding.
  const processLive = surface === 'dashboard' && !stopState && !!opts.liveSessionIds?.has(ref.id);
  // Which of its two states an `incomplete` row is in.
  const turnOpen = status === 'incomplete' && !parsed.turnComplete;
  // Any row the desktop app lists. A `dashboard` one was imported but not yet continued there, so its transcript still reads `dashboard`. A `local` one
  // was started or continued in the app: this dashboard's own readers gate on `surface === 'dashboard'` and ignore it, but `local` alone cannot tell a
  // terminal from the app, and a consumer of `/api/sessions` (backlog-manager's Jira cards) needs that to say where the session runs and whether opening
  // it in the app is safe mid-turn.
  const desktopOwned = !!opts.desktopOwnedIds?.has(ref.id);
  // A mark outlives the failure until the user acts, and the app may have imported the session by then: it holds it, so nothing is left to report.
  const handOverFailed = surface === 'dashboard' && !desktopOwned && !!opts.handOverFailedIds?.has(ref.id);
  const taskState = readSessionTasks(ref.file, projectPath);
  const repo = repoNameFor(projectPath);
  const folderGone = folderGoneOf({ cwd: parsed.cwd, projectPath, repo }, opts.folderStands);
  return {
    id: ref.id,
    project,
    projectPath,
    repo,
    // A row with no launch cwd is named only by its parsed `project`, which stands in.
    pickerProject: projectPath === null ? project : pickerProjectOf(projectPath, opts.claudeRoots ?? defaultClaudeRoots(opts.homeDir)),
    sessionName: parsed.sessionName || null,
    gitBranch: parsed.gitBranch || null,
    model: parsed.model || '',
    effort: parsed.effort,
    tokens: parsed.tokens,
    contextWindow: parsed.contextWindow,
    contextPct: parsed.contextPct,
    status,
    surface,
    remoteQuestion,
    remotePlan,
    remoteReply,
    permissionWait,
    ...(stopState ? { stopState } : {}),
    ...(processLive ? { processLive: true as const } : {}),
    ...(folderGone ? { folderGone } : {}),
    ...(turnOpen ? { turnOpen: true as const } : {}),
    ...(desktopOwned ? { desktopOwned: true as const } : {}),
    ...(handOverFailed ? { handOverFailed: true as const } : {}),
    ...(opts.accountOf ? { accountUuid: opts.accountOf(accountEvidence(ref, parsed)) } : {}),
    ...(parsed.apiError ? { apiError: parsed.apiError } : {}),
    activity: parsed.activity,
    lastTimestamp: parsed.lastTimestamp,
    updatedMs: activityMs,
    version: parsed.version || null,
    kaizenLesson: opts.lessons ? lessonForSession(opts.lessons, ref.id) : null,
    tasks: taskState.tasks,
    taskPlan: taskState.plan
  };
}

/**
 * The launch ids whose transcript already makes a row under the list's own skips, whatever project filter the poll carries. Adoption asks this for the
 * launches the served rows did not cover: a filtered-out launch never reaches `sessions`, and without it would read `launching` until its TTL (#471).
 * `scanSkips` keeps adoption at the poll where the row is a real conversation, so an unfiltered board never loses the phantom before its row arrives.
 * `refs` is required: the caller passes the listing the poll already took (`sharedListing`), so adoption never walks the tree; a launch whose
 * transcript appears after that listing is adopted on the next poll.
 */
export function launchRowIds(ids: readonly string[], opts: { root: string; refs: readonly TranscriptRef[]; homeDir?: string }): string[] {
  const rowOptions: RowOptions = { homeDir: opts.homeDir, now: Date.now(), activeWindowMin: 1, liveCwds: null, lessons: null, scanSkips: true, folderStands: () => true };
  return ids.filter(id => {
    const ref = findTranscript(opts.root, id, opts.refs);
    return !!ref && sessionFromRef(ref, rowOptions) !== null;
  });
}

/** A `Session.project` from its launch cwd: the folder's basename. */
function projectNameOf(cwd: string): string {
  return cwd.split('/').filter(Boolean).pop() || cwd;
}

/**
 * The name the Sessions project picker files a cwd under, or null when it offers none: a linked worktree folds into its repo, so its sessions come with
 * the repo's chip instead of a chip of their own, and a dir Claude made for itself (a scratchpad, a scratch workspace, `~/.claude`) has no chip at all —
 * its sessions show only under "All projects". Every row carries the answer as `Session.pickerProject`, which the client's `filterProjectOf` reads
 * instead of re-deriving the rule.
 */
function pickerProjectOf(cwd: string, claudeRoots: readonly string[]): string | null {
  if (isClaudeOwned(cwd, claudeRoots)) return null;
  return repoNameFor(cwd) ?? projectNameOf(cwd);
}

/** The rows a scan may render, before any is parsed: see {@link scanCandidates}. */
export interface ScanCandidates {
  /** The candidate pool, newest activity first ({@link lastActivityMs}): every ref the row loop may parse, at most `maxSessions * 2` per pool. */
  candidates: TranscriptRef[];
  /**
   * Project of every transcript in the lookback but the token renewals', from the cached head read alone; null = unknown until the row is parsed, '' = no
   * picker project.
   */
  projectOf: Map<TranscriptRef, string | null>;
  /** The `?project=` filter, null when there is none. */
  wanted: ReadonlySet<string> | null;
  maxSessions: number;
  now: number;
}

/**
 * Every transcript the scan considers, before the pool is cut: archived ids dropped, the lookback window applied, one ref per id, newest mtime first. That
 * order is the bound that tells {@link candidateWalk} when to stop reading, not the ranking: an mtime moves with no turn run. The walk's project pre-filter
 * reads one head per ref here, so the sessions poll warms those heads over exactly this list first (#721).
 */
export function lookbackRefs(config: Partial<Config>, options: ScanOptions = {}): TranscriptRef[] {
  const cfg = config || {};
  const lookbackHours = (cfg.lookbackHours ?? 0) > 0 ? (cfg.lookbackHours as number) : 48;
  const lookbackMs = lookbackHours * 60 * 60 * 1000;
  const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
  const root = options.root || projectsRoot(options.homeDir);
  const archived = options.archivedIds || null;
  // Deduped by id *before* the slice: a session split across two project dirs
  // (see `newestPerId`) would otherwise spend two pool slots on itself and be
  // pushed as two `Session`s with the same id — one row per half, parsed from
  // different halves, so reading `working` and `idle` at once.
  return newestPerId(
    (options.transcripts ?? listTranscripts(root))
      .filter(t => !archived || !archived.has(t.id))
      .filter(t => now - t.mtimeMs <= lookbackMs))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** One pool of {@link candidateWalk}: its refs, newest activity first. `nth` is a ref's place in the walk, which settles equal activities. */
type RankedPool = { ref: TranscriptRef; activityMs: number; nth: number }[];

/**
 * The selection behind {@link scanCandidates}, as a walk: it yields each ref whose tail it needs and is sent back the parsed transcript, or null when it could
 * not be read. So the synchronous scan and the poll's sliced warm ({@link warmScanCandidates}) ask for the same tails, one reading inline and one in slices.
 *
 * A pool holds its `maxSessions * 2` refs with the newest {@link lastActivityMs}. The refs come newest mtime first, and a message is written no later than the
 * append that carries it, so a file's activity is never after its mtime: a full pool whose oldest activity is at or after the next ref's mtime is closed, for
 * nothing further down can beat it. With no file touched since its last message that reads about one tail per slot; each touched file costs one more.
 */
function* candidateWalk(config: Partial<Config>, options: ScanOptions): Generator<TranscriptRef, ScanCandidates, ParsedTranscript | null> {
  const cfg = config || {};
  const maxSessions = (cfg.maxSessions ?? 0) > 0 ? (cfg.maxSessions as number) : 5;
  const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
  const inLookback = lookbackRefs(config, { ...options, now });

  // Project of every transcript in the lookback from the cached head read alone (`launchCwd`), never the tail parse: this runs over all of them each
  // poll, ~226 at a 7-day lookback (2026-10-21). null = the head holds no cwd yet, so the project is unknown until the row is parsed. The dashboard's own
  // token-renewal transcripts are left out here, before anything is counted or a tail is read: `sessionFromRef` would drop them only after each had taken a
  // pool slot. Its own check stays for a renewal whose head holds no cwd.
  const refresh = normCwd(refreshCwd(options.homeDir));
  const claudeRoots = options.claudeRoots ?? defaultClaudeRoots(options.homeDir);
  const projectOf = new Map<TranscriptRef, string | null>();
  for (const t of inLookback) {
    const cwd = launchCwd(t.file, t.size);
    if (cwd && normCwd(cwd) === refresh) continue;
    // '' = a cwd the picker offers nothing for: known, so a `?project=` filter drops it here instead of parsing it.
    projectOf.set(t, cwd ? pickerProjectOf(cwd, claudeRoots) ?? '' : null);
  }
  const wanted = options.projects && options.projects.size ? options.projects : null;

  // Candidate POOL, not the display count: the two skips in `sessionFromRef` (no messages,
  // slash-command-only) can only be decided after parsing, so a slice of exactly
  // maxSessions let a dropped transcript cost a display slot — two `/login`
  // phantoms on a maxSessions=5 config showed 3 rows. Over-fetch, then hold the
  // real cap in the row loop.
  // Archived first, so a deleted session doesn't eat a pool slot either (`lookbackRefs`).
  const poolSize = maxSessions * 2;
  // Under a filter, matching and still-unknown transcripts each get a pool of their own: unknowns sharing one pool could fill it ahead of every
  // match, leaving a filtered board short of rows while matching transcripts exist. An unknown stays a candidate because the parsed row settles it.
  const matched: RankedPool = [], unknown: RankedPool = [];
  const pools = wanted ? [matched, unknown] : [matched];
  const closedTo = (pool: RankedPool, ref: TranscriptRef): boolean => pool.length >= poolSize && pool[pool.length - 1]!.activityMs >= ref.mtimeMs;
  const { accountOf, account } = options;
  let nth = 0;
  for (const [ref, project] of projectOf) {
    if (pools.every(pool => closedTo(pool, ref))) break;
    if (wanted && project !== null && !wanted.has(project)) continue;
    const pool = wanted && project === null ? unknown : matched;
    if (closedTo(pool, ref)) continue;
    const parsed = yield ref;
    if (!parsed) continue;
    if (accountOf && account && accountOf(accountEvidence(ref, parsed)) !== account) continue;
    const activityMs = lastActivityMs(ref, parsed);
    const below = pool.findIndex(c => c.activityMs < activityMs);
    pool.splice(below < 0 ? pool.length : below, 0, { ref, activityMs, nth: nth++ });
    if (pool.length > poolSize) pool.pop();
  }

  const candidates = [...matched, ...unknown].sort((a, b) => b.activityMs - a.activityMs || a.nth - b.nth).map(c => c.ref);
  return { candidates, projectOf, wanted, maxSessions, now };
}

/**
 * The candidate pool {@link scanSessions} parses rows from, from the same inputs it reads: archived ids dropped, the lookback window applied, one ref per
 * id, then the `maxSessions * 2` with the newest message, newest first — or, under a project filter, that many matching and that many still-unknown refs. An
 * account filter drops the other accounts' refs before either cut. It is the pool, not the rows: the row loop skips refs that parse to nothing and stops at
 * `maxSessions`, so a warm over it may fold up to twice the rows shown.
 */
export function scanCandidates(config: Partial<Config>, options: ScanOptions = {}): ScanCandidates {
  const walk = candidateWalk(config, options);
  let step = walk.next();
  while (!step.done) step = walk.next(readTranscript(step.value.file));
  return step.value;
}

/**
 * {@link scanCandidates} with each tail it asks for warmed in slices first, so the sessions poll (`scan-snapshot.ts`) can warm the task folds of exactly these
 * files and the synchronous scan then ranks from the tail memo (#721). The clock is the walk's own: `warmTranscripts` starts a new one on every call, so calls
 * with one file each would never yield on theirs.
 */
export async function warmScanCandidates(config: Partial<Config>, options: ScanOptions = {}): Promise<ScanCandidates> {
  const tick = sliceClock();
  const walk = candidateWalk(config, options);
  let step = walk.next();
  while (!step.done) {
    const { file } = step.value;
    await warmTranscripts([file]);
    step = walk.next(readTranscript(file));
    await tick();
  }
  return step.value;
}

/** Build the ranked session snapshot. */
export function scanSessions(config: Partial<Config>, options: ScanOptions = {}): SessionsResponse {
  const cfg = config || {};
  const activeWindowMin = (cfg.activeWindowMin ?? 0) > 0 ? (cfg.activeWindowMin as number) : 5;
  const { candidates, projectOf, wanted, maxSessions, now } = scanCandidates(cfg, options);
  pruneSubagentVerdicts(now);
  const claudeRoots = options.claudeRoots ?? defaultClaudeRoots(options.homeDir);

  const proc = options.skipProcScan ? null : options.proc ?? null;
  // Set of cwds with a live `claude` process. null = probe skipped/unavailable
  // → fail open (no gating). A session whose cwd is absent has no live process,
  // so it can't be working/pending — force it to idle regardless of transcript.
  const live = options.liveCwds !== undefined ? options.liveCwds : proc?.liveCwds ?? null;
  // Session ids in a live `claude` argv. A null probe fails open (no row flagged), leaving the server-side 409 on POST as the safety net.
  const liveIds = options.liveSessionIds !== undefined ? options.liveSessionIds : proc?.liveSessionIds ?? null;

  // `/kaizen` lessons keyed to each session by UUID-prefix match. Read once per
  // scan (tiny, fail-open file). Skipped when analytics is disabled or injected
  // (tests). null ⇒ no tagging → every session's kaizenLesson stays null.
  const lessons = options.lessons !== undefined
    ? options.lessons
    : cfg.showAnalytics === false ? null : readSessionAnalyticsLog();

  const rowOptions: RowOptions = {
    homeDir: options.homeDir, claudeRoots, now, activeWindowMin, liveCwds: live, liveSessionIds: liveIds, lessons, scanSkips: true,
    pendingIds: options.pendingIds, planIds: options.planIds, messageIds: options.messageIds,
    permissionWaits: options.permissionWaits, stopStates: options.stopStates, stoppedAt: options.stoppedAt, desktopOwnedIds: options.desktopOwnedIds,
    handOverFailedIds: options.handOverFailedIds, accountOf: options.accountOf, folderStands: options.folderStands
  };
  const sessions: Session[] = [];
  for (const c of candidates) {
    if (sessions.length >= maxSessions) break;   // the pool over-fetches; this is the cap
    const row = sessionFromRef(c, rowOptions);
    if (row && (!wanted || wanted.has(row.pickerProject ?? ''))) sessions.push(row);
  }

  const projects = new Set<string>();
  for (const s of sessions) if (s.pickerProject) projects.add(s.pickerProject);
  for (const p of projectOf.values()) if (p) projects.add(p);

  return {
    generatedAt: new Date(now).toISOString(),
    activeWindowMin,
    maxSessions,
    runningClaudeProcs: proc?.runningClaudeProcs ?? null,
    totals: {
      shown: sessions.length,
      active: sessions.filter(s => s.status === 'working').length
    },
    sessions,
    projects: Array.from(projects).sort((a, b) => a.localeCompare(b))
  };
}
