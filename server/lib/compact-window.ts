/**
 * compact-window.ts — the auto-compact window a monitored session runs under,
 * read from that session's own settings files.
 *
 * Claude Code resolves its compaction window as `min(modelMax, configured)`,
 * so a `[1m]` session with `"autoCompactWindow": 200000` compacts near 170k
 * while `resolveWindow` would otherwise measure it against 1M. `configured` is,
 * first hit wins: the session's `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env (floored
 * at 100k), then `modelSettings[<model>].autoCompactWindow`, then the
 * top-level `autoCompactWindow` setting — all ignored when
 * `autoCompactEnabled` is `false`, because then nothing compacts at all.
 *
 * Settings merge lowest precedence first, later wins key by key (`env` key
 * by key, `modelSettings` model by model): the login folder's `settings.json` →
 * `<project>/.claude/settings.json` → `<project>/.claude/settings.local.json`
 * → the managed file. `<project>` is the session's launch directory, since
 * Claude Code loads project settings once, from where it started. The login
 * folder is the one signed in to the session's account (#890): the account of
 * its newest dashboard launch, else the owner its transcript names, and with
 * neither, or an account signed in nowhere here, the folder the server reads.
 *
 * Not recoverable from disk, so not read: `--settings` flag settings, a
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` exported in the shell that launched the
 * session, and the server-side `clientdata` / experiment windows.
 *
 * A session reads these files once, at start, so `frozenCompactWindow` pins
 * each transcript to the value seen the first time the dashboard resolved it
 * (#159) — a later edit moves only sessions first seen after it. What the files
 * said at a session's start is not recoverable either: a session the dashboard
 * first sees after an edit, or after a server restart (the pins live in memory),
 * gets the value current at that first sight. The pins are bounded (#662): a
 * transcript `readTranscript` finds gone drops its pin, and past `FROZEN_MAX`
 * the least recently read pin is evicted — an evicted transcript re-resolves on
 * its next read exactly as one first seen after a restart does. An answer that rests on a failed read makes no pin (#949): the next poll resolves again.
 * A file refused for want of permission stops no pin, because waiting does not help there: it contributes nothing.
 *
 * Every file is cached by `mtimeMs` + `size`: one `stat` per file per poll in
 * the steady state. Past `SETTINGS_FILES_MAX` the least recently used file is
 * dropped and read again when it is next asked for (#948). A missing, unreadable or malformed file contributes nothing
 * and never throws; one that could not be read is not cached either.
 */

import fs from 'node:fs';
import path from 'node:path';

import { scanLoginFolders } from './account-folders.js';
import { launchesPending, readLaunches } from './account-launches.js';
import { putNewest } from './bounded-map.js';
import { LATE, hear, pollQueue } from './drive-queue.js';
import { claudeHome } from './paths.js';
import { readFault, readRefused } from './read-fault.js';

/** Claude Code clamps an env-supplied window up to this floor. */
export const ENV_WINDOW_FLOOR = 100000;

const MARKER_1M = '[1m]';

const MANAGED_PATH = process.platform === 'darwin'
  ? '/Library/Application Support/ClaudeCode/managed-settings.json'
  : '/etc/claude-code/managed-settings.json';

interface Entry { mtimeMs: number; size: number; value: Record<string, any> | null }

/** Most settings files held: each launch directory with one adds an entry, and nothing stats the files of a deleted directory again (#948). */
export const SETTINGS_FILES_MAX = 4096;
const cache = new Map<string, Entry>();
let settingsFilesMax = SETTINGS_FILES_MAX;
/** 4 × `TRANSCRIPT_MEMO_MAX` (`transcript.ts`): far above the sessions any poll shows, so eviction only ever reaches long-idle transcripts. */
export const FROZEN_MAX = 4096;
/** Insertion-ordered oldest first; a hit moves its entry to the newest end, so the first key is always the least recently read. */
const frozen = new Map<string, { size: number; value: Snapshot; account: string | null; dir: string }>();
let frozenMax = FROZEN_MAX;
/** Project dirs asked about by {@link hearProject} and not heard: reading their settings synchronously could hold the server on a dead drive. */
const unheard = new Set<string>();
let reads = 0;
let lookups = 0;
let homeOverride: string | null = null;
let managedOverride: string | null = null;

/**
 * Parsed JSON object at `file`, null when it has none or we have no permission to read it, undefined when the read failed and may work next time — re-read only
 * when its stat changes.
 */
function readSettings(file: string): Record<string, any> | null | undefined {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch (e) { cache.delete(file); return readFault(e) === 'missing' || readRefused(e) ? null : undefined; }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    putNewest(cache, file, hit, settingsFilesMax);
    return hit.value;
  }
  let value: Record<string, any> | null = null;
  reads++;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
  } catch (e) {
    if (readRefused(e)) return null; // not kept: a permission changes without the mtime
    if (readFault(e) !== 'unusable') return undefined;
    /* malformed — contributes nothing */
  }
  putNewest(cache, file, { mtimeMs: st.mtimeMs, size: st.size, value }, settingsFilesMax);
  return value;
}

function positiveInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseInt(v, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** What a session's settings files say about compaction, before a model is known. `failed`: the read of one of them may work next time. */
interface Snapshot { disabled: boolean; env: number | null; top: number | null; perModel: Record<string, number>; failed: boolean }

/** The folder the server itself reads. */
function ownFolder(homeDir?: string): string {
  return claudeHome(homeDir || homeOverride || undefined);
}

/**
 * The login folder a session on `account` runs in; without an account there is nothing to look up. Not `sure` when a login folder could not be read: it may hold
 * this account too, and come first. One we may not enter, or whose identity is no JSON (half-written, or damaged for good), counts only while no other
 * folder has the account, or nothing would ever be pinned.
 */
function folderOf(account: string | null): { dir: string; sure: boolean } {
  if (account === null) return { dir: ownFolder(), sure: true };
  lookups++;
  const { folders, complete, passing, malformed } = scanLoginFolders(homeOverride ?? undefined);
  const dir = folders.find(f => f.accountUuid === account)?.dir;
  return dir === undefined ? { dir: ownFolder(), sure: complete && !malformed.length } : { dir, sure: !passing.length };
}

function snapshot(projectDir: string | null, folder: string): Snapshot {
  const files = [path.join(folder, 'settings.json')];
  if (projectDir) {
    files.push(path.join(projectDir, '.claude', 'settings.json'), path.join(projectDir, '.claude', 'settings.local.json'));
  }
  files.push(managedOverride || MANAGED_PATH);

  const merged: Record<string, any> = {};
  const env: Record<string, unknown> = {};
  const perModel: Record<string, number> = {};
  let failed = false;
  for (const file of files) {
    const s = readSettings(file);
    if (s === undefined) failed = true;
    if (!s) continue;
    Object.assign(merged, s);
    if (s.env && typeof s.env === 'object' && !Array.isArray(s.env)) Object.assign(env, s.env);
    if (s.modelSettings && typeof s.modelSettings === 'object' && !Array.isArray(s.modelSettings)) {
      for (const [id, entry] of Object.entries(s.modelSettings as Record<string, any>)) {
        const win = entry && typeof entry === 'object' ? positiveInt(entry.autoCompactWindow) : null;
        if (win !== null) perModel[id] = win;
      }
    }
  }

  return {
    disabled: merged.autoCompactEnabled === false,
    env: positiveInt(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW),
    top: typeof merged.autoCompactWindow === 'number' ? positiveInt(merged.autoCompactWindow) : null,
    perModel,
    failed,
  };
}

function windowFor(snap: Snapshot, modelId: string | null | undefined): number | null {
  if (snap.disabled) return null;
  if (snap.env !== null) return Math.max(ENV_WINDOW_FLOOR, snap.env);
  if (typeof modelId === 'string' && modelId) {
    const own = snap.perModel[modelId] ?? snap.perModel[modelId.replace(MARKER_1M, '')];
    if (own !== undefined) return own;
  }
  return snap.top;
}

/**
 * The configured compact window for a session launched in `projectDir`, or
 * null when nothing caps it (no setting, or auto-compact switched off).
 *
 * @param projectDir the session's launch cwd (`originCwd`); null reads only the user and managed files
 * @param homeDir    test seam — the home whose `.claude/settings.json` is read
 * @param modelId    the session's model id; picks its `modelSettings` entry, tried as given and then without `[1m]`
 */
export function sessionCompactWindow(projectDir: string | null, homeDir?: string, modelId?: string | null): number | null {
  return windowFor(snapshot(projectDir, ownFolder(homeDir)), modelId);
}

/**
 * `sessionCompactWindow` for the session whose transcript is `filePath`. The
 * settings are pinned at the first answer, the model is not: a `/model` switch
 * moves the session onto the new model's `modelSettings` entry. A transcript
 * that shrank was rotated or truncated, so it is re-resolved, the same rule as
 * `record-cache.ts`. So is one that moved to an account in another login
 * folder, because that took a new start there; an account change within the
 * folder keeps the pin.
 *
 * @param size  the transcript's current size
 * @param owner the account the transcript names itself
 * @param whole false when the transcript could not be read whole, so `projectDir` and `owner` may be missing: the answer is then not pinned
 */
export function frozenCompactWindow(
  filePath: string, size: number, projectDir: string | null, modelId?: string | null, owner?: string | null, whole = true
): number | null {
  const launches = readLaunches(path.basename(filePath, '.jsonl'), homeOverride ?? undefined);
  const hit = frozen.get(filePath);
  const kept = hit && size >= hit.size ? hit : null;
  // An unread launch log does not say that the session moved, so a pin stays; without one the answer goes by the owner, for this call, or until
  // the log can be read when that is for want of permission.
  const account = launches === undefined && kept ? kept.account : launches?.at(-1)?.accountUuid ?? owner ?? null;
  const looked = kept && kept.account === account ? { dir: kept.dir, sure: true } : folderOf(account);
  const dir = looked.dir, sure = looked.sure && (launches !== undefined || !launchesPending(homeOverride ?? undefined));
  if (kept && kept.dir === dir) {
    kept.size = size;
    if (sure && whole) kept.account = account;
    frozen.delete(filePath);
    frozen.set(filePath, kept);
    return windowFor(kept.value, modelId);
  }
  // Not pinned: once the drive answers, the project's own settings count.
  if (projectDir && unheard.has(projectDir)) return windowFor(snapshot(null, dir), modelId);
  const value = snapshot(projectDir, dir);
  if (value.failed || !sure || !whole) {
    if (!kept) frozen.delete(filePath);
    return windowFor(value, modelId);
  }
  frozen.delete(filePath);
  frozen.set(filePath, { size, value, account, dir });
  while (frozen.size > frozenMax) frozen.delete(frozen.keys().next().value as string);
  return windowFor(value, modelId);
}

/**
 * Whether `projectDir`'s drive answers, asked through the poll's queue (`drive-queue.ts`) before {@link frozenCompactWindow} first reads the settings there for
 * `filePath`. A pinned transcript reads them no more, so it asks nothing.
 */
export async function hearProject(filePath: string, projectDir: string): Promise<void> {
  if (frozen.has(filePath)) return;
  unheard.add(projectDir);
  await pollQueue.settle(pollQueue.ask(`project:${projectDir}`, async () => {
    if (await hear(() => fs.promises.stat(projectDir), pollQueue.waitMs) !== LATE) unheard.delete(projectDir);
  }));
}

/** Drop `filePath`'s pin: `readTranscript` calls it when the transcript is gone, so a deleted session holds no memory. */
export function forgetCompactWindow(filePath: string): void {
  frozen.delete(filePath);
}

/** Test seam: change the pin cap; null restores {@link FROZEN_MAX}. */
export function setFrozenCompactMax(n: number | null): void {
  frozenMax = n === null ? FROZEN_MAX : n;
}

/** Test seam: change the settings-file cap; null restores {@link SETTINGS_FILES_MAX}. */
export function setSettingsFilesMax(n: number | null): void {
  settingsFilesMax = n === null ? SETTINGS_FILES_MAX : n;
}

/** Test seam: the home `sessionCompactWindow` reads when no `homeDir` is passed (null restores `os.homedir()`). */
export function setCompactWindowHome(dir: string | null): void {
  homeOverride = dir;
}

/** Test seam: the managed-settings path (null restores the platform default). */
export function setManagedSettingsPath(file: string | null): void {
  managedOverride = file;
}

/** Test seam: forget every cached settings file and every pinned session. */
export function resetCompactWindowCache(): void {
  cache.clear();
  frozen.clear();
  unheard.clear();
  reads = 0;
  lookups = 0;
}

/** Test seam: cached settings files, reads off disk, pinned transcripts, and login-folder lookups. */
export function compactWindowStats(): { entries: number; reads: number; frozen: number; lookups: number } {
  return { entries: cache.size, reads, frozen: frozen.size, lookups };
}
