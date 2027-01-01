/**
 * archived.ts — which sessions the Claude Code desktop app has archived.
 *
 * "Delete" in the app's session list is an **archive**: it flips `isArchived`
 * in the app's own record and never touches `~/.claude/projects/*.jsonl`, so a
 * deleted session keeps a transcript on disk and the dashboard keeps showing it
 * until it ages out of the lookback window. Reading the flag is what mirrors the
 * app's list — and it mirrors un-deleting for free, since reopening from the
 * Archived list rewrites the record.
 *
 * The store is one JSON file per session:
 * `~/Library/Application Support/<data dir>/claude-code-sessions/<accountUuid>/<organizationUuid>/local_<uuid>.json`.
 * Every data dir of the app is read (`desktopDataDirs`): a second copy of the app keeps its own. The
 * first segment is the account the session ran on, which `account-of.ts` asks
 * for; both are wildcards here. The app's own `sessionId` (`local_<uuid>`) is *not* the
 * transcript's name; `cliSessionId` is, and it's the only join key to
 * `~/.claude/projects`. A record without one never started a CLI run.
 *
 * **This module is the only place that touches the app's store.** The call sites
 * that filter take the id set as an argument (`scanSessions`, `listRecentProjects`),
 * so they stay pure and their tmpdir fixtures keep working with no store present.
 *
 * Fail open, always: a missing directory (every non-macOS host), an unreadable
 * file, malformed JSON, an absent flag — all return "not archived" and hide
 * nothing. Wrongly hiding a live session is the harmful direction.
 *
 * `desktopLiveSessionIds` is a second verdict from the same pass over the same files, with the **inverse** failure direction. It names the sessions the app holds open, so a
 * session the dashboard must not resume or hand over (a second writer on one transcript, spec decision 11 of the desktop-launch design). A false "not
 * owned" admits that second writer, so a record is live unless `isArchived` is exactly `true` — an absent or odd flag counts as live — and every
 * shortcut may only ever add a live id, never drop one. What it cannot read it cannot attribute: a missing root, an unreadable or malformed record, or
 * one with no string `cliSessionId` contributes nothing, and the rest are still read.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';

import { putNewest } from './bounded-map.js';
import { desktopDataDirs } from './paths.js';
import { readFault } from './read-fault.js';

export interface ArchivedOptions {
  /** One store root instead of every data dir's (tests). Wins over homeDir. */
  root?: string;
  /** $HOME override (tests). */
  homeDir?: string;
}

/** Test seam: where the desktop app keeps its session records, in its standard data dir, so a fixture plants its store where the scan looks. */
export function appSessionsRoot(homeDir?: string): string {
  return storeRoots({ homeDir })[0]!;
}

/** Every record store on this machine: one per data dir of the app, the standard one first. */
function storeRoots(options: ArchivedOptions): string[] {
  return options.root ? [options.root] : desktopDataDirs(options.homeDir).map(dir => path.join(dir, 'claude-code-sessions'));
}

/**
 * Verdict cache, keyed by absolute path, one entry per record holding both verdicts from one classification pass: `archivedId` is the record's
 * `cliSessionId` when it is archived, `liveId` its `cliSessionId` when it is not — each null in every other case (no CLI run, malformed). One map, so a
 * poll that asks both readers opens each record at most once. Keyed on mtime because a full parse of the store is not affordable against a 3 s poll —
 * measured 2026-09-01 on a 669-record store, stat-sweeping all of them costs 3 ms while parsing all of them costs 4.0 s; the store has since grown to
 * 1,646 records, 227 MB (2026-11-25), and a cold pass of both readers cost ~5.6 s. Archiving rewrites the record, so its mtime moves and the next sweep
 * re-reads it. `warmDesktopStore` fills it at startup, yielding between records, and the sessions poll awaits that warm (`desktopStoreReady`) instead of
 * paying the cold pass inline.
 */
const cache = new Map<string, Verdicts>();

interface Verdicts {
  mtimeMs: number;
  archivedId: string | null;
  liveId: string | null;
}

/** Bytes read to *rule out* an archive without parsing the whole record. */
const PREFIX_BYTES = 8192;

/** Test seam: forget everything read from the store. */
export function resetArchivedCache(): void {
  cache.clear();
  spawnedFrom.clear();
  inFlight = null;
  classified = 0;
  sweeps = 0;
}

/** Records classified since the last reset, warm and sweep alike: a test reads it to prove a request path classified nothing itself (#662). */
let classified = 0;

/** Test seam: how many records {@link classifyRecord} has read since {@link resetArchivedCache}. */
export function desktopClassifications(): number {
  return classified;
}

/** Store sweeps since the last reset: a test reads it to prove one poll lists the store once, not once per reader. */
let sweeps = 0;

/** Test seam: how many times {@link sweep} has listed the store since {@link resetArchivedCache}. */
export function desktopSweeps(): number {
  return sweeps;
}

/**
 * Test seam: install a warm that stays in flight until the returned function is called, so a test can prove a reader waits for
 * {@link desktopStoreReady} instead of sweeping the store on the request path (#662).
 */
export function holdDesktopWarm(): () => void {
  let release!: () => void;
  const held: Promise<void> = new Promise<void>(r => { release = r; }).finally(() => {
    if (inFlight === held) inFlight = null;
  });
  inFlight = held;
  return release;
}

/** Every `local_*.json` under `<root>/<accountUuid>/<organizationUuid>/`, with its mtime. */
function listRecords(root: string): { file: string; mtimeMs: number }[] {
  const out: { file: string; mtimeMs: number }[] = [];
  for (const account of subdirs(root)) {
    for (const organization of subdirs(account)) {
      let names: string[];
      try {
        names = fs.readdirSync(organization);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.startsWith('local_') || !name.endsWith('.json')) continue;
        const file = path.join(organization, name);
        try {
          const stat = fs.statSync(file);
          if (stat.isFile()) out.push({ file, mtimeMs: stat.mtimeMs });
        } catch {
          continue;
        }
      }
    }
  }
  return out;
}

/** Absolute paths of the directories directly under `dir`. */
function subdirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => path.join(dir, d.name));
  } catch {
    return [];
  }
}

/**
 * Both verdicts for one record, from at most one prefix read and at most one full `JSON.parse`.
 *
 * Two-step on purpose. The records are ~200 KB each — they embed `remoteMcpServersConfig` with full tool descriptions — but `isArchived` and
 * `cliSessionId` are top-level fields sitting in the first few hundred bytes, so a prefix read rules out the ~95% of records that are live for 0.7 ms
 * instead of 6 ms. That prefix scan is a regex over partial JSON, so each verdict trusts it only in its safe direction:
 *
 * - `archivedId` trusts it only to say **"not archived"**: hiding a session always costs a real `JSON.parse`, so a false positive in the cheap path can't
 *   reach the caller.
 * - `liveId` trusts it only to confirm a live record whose id it shows exactly once, so it can add an id but never drop one; anything it cannot settle — an
 *   archive flag in view, no id, two ids — takes the full parse.
 *
 * Both are null for a malformed record. The verdict as a whole is null when the record could not be read: that is none, and neither caller keeps it.
 */
function classifyRecord(file: string): Verdict | null {
  classified++;
  const prefix = readPrefix(file);
  return prefixVerdict(prefix) ?? parsedVerdict(prefix, () => fs.readFileSync(file, 'utf8'));
}

/** {@link classifyRecord} for the warm: the same verdict, from one asynchronous open instead of up to two that hold the event loop. */
async function classifyRecordAsync(file: string): Promise<Verdict | null> {
  classified++;
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(file, 'r');
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(PREFIX_BYTES), 0, PREFIX_BYTES, 0);
    const prefix = buffer.toString('utf8', 0, bytesRead);
    const quick = prefixVerdict(prefix);
    if (quick) return quick;
    // The read above named its position, so this one still starts at byte 0.
    const text = await handle.readFile('utf8');
    return parsedVerdict(prefix, () => text);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

type Verdict = Omit<Verdicts, 'mtimeMs'>;

/** True when the prefix rules an archive out. */
function isProvenLive(prefix: string | null): prefix is string {
  return prefix !== null && /"isArchived"\s*:\s*false/.test(prefix) && !/"isArchived"\s*:\s*true/.test(prefix);
}

/** The verdict of a record its prefix alone settles, else null. */
function prefixVerdict(prefix: string | null): Verdict | null {
  if (!isProvenLive(prefix)) return null;
  const ids = [...prefix.matchAll(/"cliSessionId"\s*:\s*"([^"\\]+)"/g)];
  return ids.length === 1 && !/"cliSessionId"\s*:\s*(?!")/.test(prefix) ? { archivedId: null, liveId: ids[0]![1]! } : null;
}

/** The verdict of a record that needs the full parse; null when `read` throws because the file could not be read. */
function parsedVerdict(prefix: string | null, read: () => string): Verdict | null {
  let record: { isArchived?: unknown; cliSessionId?: unknown };
  try {
    record = JSON.parse(read());
  } catch (e) {
    return readFault(e) === 'unusable' ? { archivedId: null, liveId: null } : null;
  }
  const id = typeof record?.cliSessionId === 'string' && record.cliSessionId ? record.cliSessionId : null;
  const archived = record?.isArchived === true;
  return {
    archivedId: isProvenLive(prefix) || !archived ? null : id,
    liveId: archived ? null : id
  };
}

/** First `PREFIX_BYTES` of a file as text, or null if unreadable. */
function readPrefix(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.allocUnsafe(PREFIX_BYTES);
    const read = fs.readSync(fd, buf, 0, PREFIX_BYTES, 0);
    return buf.toString('utf8', 0, read);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Bring the cache in line with the stores under `roots`: re-classify only the records whose mtime moved, and drop the entries for records no longer there.
 * Records the app deleted for real (or another store root's, in tests) must not keep answering from the cache.
 */
function sweep(roots: readonly string[]): void {
  sweeps++;
  const seen = new Set<string>();
  for (const rec of roots.flatMap(listRecords)) {
    seen.add(rec.file);
    const cached = cache.get(rec.file);
    if (cached && cached.mtimeMs === rec.mtimeMs) continue;
    const verdict = classifyRecord(rec.file);
    if (verdict) cache.set(rec.file, { mtimeMs: rec.mtimeMs, ...verdict });
    else cache.delete(rec.file);
  }
  for (const file of cache.keys()) {
    if (!seen.has(file) && rootOf(roots, file)) cache.delete(file);
  }
}

/** The store a cached record lies in, or undefined when it is another store's. */
function rootOf(roots: readonly string[], file: string): string | undefined {
  return roots.find(root => file.startsWith(root + path.sep));
}

const ACCOUNT_SEGMENT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * `cliSessionId` → the account whose folder its record lies in. An archived session still ran on an account, so archived records count; where two stores list
 * one session, the record still held open wins, then the newer one.
 */
function accountsIn(roots: readonly string[]): ReadonlyMap<string, string> {
  const best = new Map<string, { uuid: string; live: boolean; mtimeMs: number }>();
  for (const [file, v] of cache) {
    const id = v.liveId ?? v.archivedId;
    const root = id && rootOf(roots, file);
    if (!id || !root) continue;
    const uuid = path.relative(root, file).split(path.sep)[0]!;
    if (!ACCOUNT_SEGMENT.test(uuid)) continue;
    const rec = { uuid, live: v.liveId !== null, mtimeMs: v.mtimeMs };
    const prev = best.get(id);
    if (!prev || (rec.live !== prev.live ? rec.live : rec.mtimeMs > prev.mtimeMs)) best.set(id, rec);
  }
  return new Map([...best].map(([id, rec]) => [id, rec.uuid]));
}

/** Every account the app keeps sessions of, sorted. Folder names only: no record is opened. */
export function desktopAccountUuids(options: ArchivedOptions = {}): string[] {
  const names = storeRoots(options).flatMap(subdirs).map(dir => path.basename(dir)).filter(name => ACCOUNT_SEGMENT.test(name));
  return [...new Set(names)].sort();
}

/** The non-null `field` of every cached record under `roots`. */
function project(roots: readonly string[], field: 'archivedId' | 'liveId'): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [file, v] of cache) {
    const id = v[field];
    if (id && rootOf(roots, file)) ids.add(id);
  }
  return ids;
}

/** The archived ids that no data folder still holds open: hiding a session somebody works in is the harmful mistake. */
function archivedIn(roots: readonly string[], live: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...project(roots, 'archivedId')].filter(id => !live.has(id)));
}

/**
 * Transcript ids (`cliSessionId`) of every session the app has archived, and holds open in none of its data folders.
 *
 * Empty when the store is absent or unreadable — nothing is hidden. Cheap
 * enough to call once per poll: a stat sweep plus a re-read of only the records
 * whose mtime advanced.
 */
export function archivedSessionIds(options: ArchivedOptions = {}): ReadonlySet<string> {
  const roots = storeRoots(options);
  sweep(roots);
  return archivedIn(roots, project(roots, 'liveId'));
}

/**
 * Transcript ids (`cliSessionId`) of every session the app holds in a non-archived record: the sessions a second writer must not touch.
 *
 * Empty when the store is absent. Same sweep as {@link archivedSessionIds}, over the same cache: calling both re-lists and re-stats the whole store a
 * second time (opening no record), so a caller that wants both sets calls {@link desktopStoreIds} instead. HOME is resolved at call time
 * (`appSessionsRoot`), so a test can point it at a fixture.
 */
export function desktopLiveSessionIds(options: ArchivedOptions = {}): ReadonlySet<string> {
  const roots = storeRoots(options);
  sweep(roots);
  return project(roots, 'liveId');
}

/**
 * Every projection of one sweep: the archived ids ({@link archivedSessionIds}), the live ids ({@link desktopLiveSessionIds}) and the account of each
 * session, archived ones included. What the sessions poll calls, so it stats the store once per poll rather than once per set.
 */
export function desktopStoreIds(options: ArchivedOptions = {}): {
  archived: ReadonlySet<string>; live: ReadonlySet<string>; accounts: ReadonlyMap<string, string>;
} {
  const roots = storeRoots(options);
  sweep(roots);
  const live = project(roots, 'liveId');
  return { archived: archivedIn(roots, live), live, accounts: accountsIn(roots) };
}

/** The transcript id of the session the app calls `localId` (`local_<uuid>`), or null when nothing known names one. False `look`: held answers only. */
export type TranscriptLookup = (localId: string, look?: boolean) => string | null;

/**
 * A {@link TranscriptLookup} for one request. Archived sessions count: archiving only takes one off the app's list. An id says what the record names, not that its
 * transcript is on disk, so a caller that opens it asks for that itself. Answered from the verdict cache; the first id that lacks costs a sweep, which finds
 * a session started since the last one, and every id after it only the cache, so a request lists the store at most once however many unknown ids it holds.
 * That sweep classifies a cold store inline, so a request awaits {@link desktopStoreReady} first.
 */
export function transcriptLookup(options: ArchivedOptions = {}): TranscriptLookup {
  const roots = storeRoots(options);
  let looked = false;
  const held = (localId: string): string | null => {
    for (const [file, v] of cache) {
      if (path.basename(file) === `${localId}.json` && rootOf(roots, file)) return v.liveId ?? v.archivedId;
    }
    return null;
  };
  return (localId, look = true) => {
    const known = held(localId);
    if (known !== null || looked || !look) return known;
    looked = true;
    sweep(roots);
    return held(localId);
  };
}

/** A session the app started from a proposed task: its `local_<uuid>`, and when the app made it, if the record says. */
export interface AppStart {
  localId: string;
  createdAtMs: number | null;
}

/**
 * What each record read by {@link tasksStartedInApp} says, by path; null for one that names no task. Its own map, because the verdicts above come from a
 * record's first 8 KB and `spawnedFrom` lies about 145 KB in (48 records, 2027-01-01). Well over the 190 records touched in eight days (2027-01-01), so a
 * list read again and again opens none of them twice.
 */
const spawnedFrom = new Map<string, { mtimeMs: number; taskId: string; start: AppStart } | { mtimeMs: number; taskId: null }>();
const SPAWNED_FROM_CAP = 2000;

/**
 * Task id → the session the app started from it, out of every record touched since `sinceMs`. The app writes `spawnedFrom` with the record, minutes before the
 * proposing session's transcript hears of the start. A record that cannot be read or used says nothing, and one whose read failed is asked again. Each is
 * read asynchronously and the event loop gets its turn between two; a record that named its task is never read again, because that does not change.
 */
export async function tasksStartedInApp(sinceMs: number, options: ArchivedOptions = {}): Promise<ReadonlyMap<string, AppStart>> {
  const starts = new Map<string, AppStart>();
  for (const { file, mtimeMs } of storeRoots(options).flatMap(listRecords)) {
    if (mtimeMs < sinceMs) continue;
    let known = spawnedFrom.get(file);
    if (!known || (known.taskId === null && known.mtimeMs !== mtimeMs)) {
      try {
        known = { mtimeMs, ...taskOf(file, await fsp.readFile(file, 'utf8')) };
      } catch {
        known = undefined;
      }
    }
    if (known) putNewest(spawnedFrom, file, known, SPAWNED_FROM_CAP);
    if (known && known.taskId !== null && !starts.has(known.taskId)) starts.set(known.taskId, known.start);
    await yieldToLoop();
  }
  return starts;
}

/** The task a record's `text` names, if it does. Most name none, and those are not worth the parse. */
function taskOf(file: string, text: string): { taskId: string; start: AppStart } | { taskId: null } {
  if (!text.includes('"spawnedFrom"')) return { taskId: null };
  let record: { createdAt?: unknown; spawnedFrom?: { taskId?: unknown } | null } | null;
  try {
    record = JSON.parse(text);
  } catch {
    return { taskId: null };
  }
  const taskId = record?.spawnedFrom?.taskId;
  if (typeof taskId !== 'string' || taskId === '') return { taskId: null };
  return { taskId, start: { localId: path.basename(file, '.json'), createdAtMs: typeof record!.createdAt === 'number' ? record!.createdAt : null } };
}

/** The warm now running, held so a second call and {@link desktopStoreReady} share it; cleared when it settles. */
let inFlight: Promise<void> | null = null;

/**
 * Classify every record the cache lacks or holds at an older mtime, each from one asynchronous open and yielding to the event loop between records, so
 * the first poll after a restart finds the cache warm instead of classifying the whole store synchronously on the request path. Writes the same verdict a
 * sweep would for the same mtime, so a poll that lands mid-warm is still correct. Never deletes an entry (that stays the sweep's job) and never rejects:
 * an absent root (every non-macOS host) resolves at once.
 *
 * While one warm runs, every further call returns that same promise; once it settles, the next call starts a new pass, so a record changed later is
 * re-read by a later warm.
 */
export function warmDesktopStore(options: ArchivedOptions = {}): Promise<void> {
  if (inFlight) return inFlight;
  const run = classifyStore(options).finally(() => {
    if (inFlight === run) inFlight = null;
  });
  inFlight = run;
  return run;
}

/** The running warm's promise, else an already-resolved one. Never rejects: the sessions poll awaits it before reading the store. */
export function desktopStoreReady(): Promise<void> {
  return inFlight || Promise.resolve();
}

async function classifyStore(options: ArchivedOptions): Promise<void> {
  try {
    for (const rec of storeRoots(options).flatMap(listRecords)) {
      const cached = cache.get(rec.file);
      if (!cached || cached.mtimeMs < rec.mtimeMs) {
        const verdict = await classifyRecordAsync(rec.file);
        if (verdict) cache.set(rec.file, { mtimeMs: rec.mtimeMs, ...verdict });
      }
      await yieldToLoop();
    }
  } catch {
    // Best-effort: whatever is cached stays cached, and the sweep covers the rest on the request path.
  }
}
