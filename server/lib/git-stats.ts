/**
 * git-stats.ts — read-only local git state of each pinned project, for the Management tab's Git sub-view.
 *
 * Design: `docs/superpowers/specs/2026-10-01-git-stats-design.md` §2. Node built-ins only, and every git call here runs against local refs only: no fetch, no
 * push, no `gh`, nothing that writes to a repo (D4). The one fetch the server makes lives in `git-fetch.ts`, which this file only reads the verdicts of. This is
 * the server's own reader, not git-sync's engine (§1): nothing under `plugin/` is imported here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { GitBranch, GitStatsResponse, RepoGitStats } from '../../shared/types.js';
import { runChild } from './child-run.js';
import type { Config } from './config.js';
import { GIT_ENV, gitBin } from './git-bin.js';
import { gitFingerprint, type GitDirs } from './git-fingerprint.js';
import { getFetchClock, lastFetchFor } from './git-fetch.js';
import { currentBranch, hasOrigin, repoIdentity, shortRefName } from './git-identity.js';
import { readSpawnPinRows } from './pin-rows.js';
import type { SpawnPinRow } from './pin-rows.js';

/**
 * Exit code and output of one git call. Rejects only when git could not be spawned or outlived its timeout; a non-zero exit resolves. `env` is laid over
 * the runner's own environment for this call only.
 */
export type GitRunner = (cwd: string, args: string[], env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

/** `rev-list --left-right --count <base>...<ref>`: commits only on `<ref>` (ahead) and only on the base (behind). */
export type AheadBehind = { ahead: number; behind: number };

/**
 * A memo value. `merged` is the §2 proof, filled the first time a branch needs it; the trunk's own row stores counts only, and a branch whose shas match
 * that row computes the proof on top of the shared entry.
 */
export type MemoEntry = AheadBehind & { merged?: boolean };

/**
 * Keyed by `` `${toplevel}\0${refSha}\0${baseSha}` ``, so counts and the merged proof are only recomputed when a sha moves. One map may serve many repos:
 * each read replaces only its own toplevel's entries.
 */
export type GitMemo = Map<string, MemoEntry>;

type RepoGitStatsOk = Extract<RepoGitStats, { state: 'ok' }>;

/**
 * What a full read learns that only moves when `.git` moves: everything but the working-tree count, the two fetch readings (#747) and `syncBlocked`, which
 * also reads the pin row.
 */
export type RepoFacts = Omit<RepoGitStatsOk, 'dirName' | 'name' | 'path' | 'uncommitted' | 'fetchedAtMs' | 'lastFetch' | 'syncBlocked'>;

/** One pin's last full read, kept while its `.git` print holds. */
export interface FactsEntry {
  identity: GitDirs;
  fingerprint: string;
  takenAtMs: number;
  facts: RepoFacts;
}

/** Keyed by the pin's path. */
export type FactsCache = Map<string, FactsEntry>;

/**
 * A full read at least this often even when the print holds: the net under a change an mtime missed. 15 min, not 5: each age-out costs a warm full read
 * (~9 launches per pin), and at 5 min those alone put 11 pins at ~0.66 launches/s, over the 0.5/s budget (#747, test case 21).
 */
export const FACTS_MAX_AGE_MS = 15 * 60_000;

/** `readRepo`'s optional cache and clock. Without `facts` every read is a full one, as before #747. */
export interface ReadRepoOptions {
  facts?: FactsCache;
  now?: () => number;
}

/** The most branches one repo serves; `unmergedTotal` counts the rest. */
export const MAX_BRANCHES = 50;

/** The most files the merged proof checks one by one, four git calls each (about 8 ms a file). A branch with more is "not proven". */
export const MAX_PLACE_FILES = 100;

export const GIT_TIMEOUT_MS = 5000;

export { GIT_ENV } from './git-bin.js';

/** A git call killed by its timeout. `code` is what `readRepo` keys on, so a test runner can raise it without this class. */
export class GitTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(readonly timeoutMs: number) {
    super(`git timed out after ${timeoutMs}ms`);
  }
}

/** How long git gets after SIGTERM to remove its lock files, before SIGKILL. */
const GIT_GRACE_MS = 1000;

/** The real runner, with knobs only tests turn: a short timeout, or a `bin` that is not git. */
export function makeGitRunner(opts: { timeoutMs?: number; bin?: string } = {}): GitRunner {
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  const binOf = opts.bin !== undefined ? () => Promise.resolve(opts.bin as string) : gitBin;
  return async (cwd, args, env) => {
    const r = await runChild(await binOf(), args, {
      cwd, env: { ...process.env, ...GIT_ENV, ...env }, timeoutMs, graceMs: GIT_GRACE_MS, signal: 'SIGTERM', maxBuffer: 16 * 1024 * 1024,
    });
    if (r.code !== null) return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    if (r.timedOut) throw new GitTimeoutError(timeoutMs);
    throw r.error ?? new Error(`git was ended by ${r.signal}`);
  };
}

export const defaultGitRunner: GitRunner = makeGitRunner();

/** The memo's keys, in insertion order. Tests observe the memo only through this. */
export function memoKeys(memo: GitMemo): string[] {
  return [...memo.keys()];
}

/** A non-zero exit no caller expected. Carries the message the repo's `error` state shows. */
class GitCallError extends Error {}

/**
 * D7, copied from git-sync's `trunkOf` (never imported, §1): the branch `origin/HEAD` points at, else `main`, else `master`, each candidate's
 * remote-tracking ref checked before its local one. Null where git-sync would refuse with `no-trunk`.
 */
export async function trunkOf(run: GitRunner, cwd: string): Promise<string | null> {
  const symbolic = await run(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (symbolic.code === 0) {
    // The whole name after the prefix, never the last segment: a trunk may be `release/x`.
    const ref = symbolic.stdout.trim();
    const prefix = 'refs/remotes/origin/';
    if (ref.startsWith(prefix) && ref.length > prefix.length) return ref.slice(prefix.length);
  }
  for (const name of ['main', 'master']) {
    if ((await refExists(run, cwd, `refs/remotes/origin/${name}`)) || (await refExists(run, cwd, `refs/heads/${name}`))) return name;
  }
  return null;
}

async function refExists(run: GitRunner, cwd: string, ref: string): Promise<boolean> {
  return (await run(cwd, ['show-ref', '--verify', '--quiet', ref])).code === 0;
}

/**
 * Entries of `status --porcelain=v1 -z`, counted the way `git status` lists them. A rename or copy carries its source path as one extra NUL-separated field,
 * which is skipped rather than counted as a second entry.
 */
function countStatusEntries(z: string): number {
  const fields = z.split('\0');
  let n = 0;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.length < 4) continue; // the trailing empty field after the last NUL
    n++;
    if (/[RC]/.test(f.slice(0, 2))) i++;
  }
  return n;
}

/** One local branch, as `for-each-ref refs/heads` reports it. */
interface LocalRef {
  name: string;
  sha: string;
  committedMs: number;
  /** Set for a branch checked out in any worktree, the main one included. */
  worktreePath: string | null;
  /** The configured upstream's full refname and short name; null when the branch tracks nothing. Set even when that ref is gone. */
  upstream: { ref: string; short: string } | null;
}

// Not `%(upstream:track)`: that walks ahead/behind for every tracked branch on every poll, unmemoised.
const LOCAL_REF_FORMAT = '%(refname)%00%(objectname)%00%(committerdate:unix)%00%(worktreepath)%00%(upstream)';

function parseLocalRefs(out: string): LocalRef[] {
  const refs: LocalRef[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [refname, sha, unix, wt, up] = line.split('\0');
    refs.push({
      name: shortRefName(refname),
      sha,
      committedMs: Number(unix) * 1000,
      worktreePath: wt || null,
      upstream: up ? { ref: up, short: shortRefName(up) } : null,
    });
  }
  return refs;
}

/** Newest mtime of `FETCH_HEAD` across every worktree: a fetch inside a linked worktree writes only `<common-dir>/worktrees/<name>/FETCH_HEAD`. */
async function newestFetchHead(commonDir: string): Promise<number | null> {
  const candidates = [path.join(commonDir, 'FETCH_HEAD')];
  try {
    for (const name of await fs.promises.readdir(path.join(commonDir, 'worktrees'))) candidates.push(path.join(commonDir, 'worktrees', name, 'FETCH_HEAD'));
  } catch {
    // No linked worktrees.
  }
  let newest: number | null = null;
  for (const file of candidates) {
    try {
      const { mtimeMs } = await fs.promises.stat(file);
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      // Never fetched from this worktree.
    }
  }
  return newest;
}

/**
 * One pin's git state. Never rejects: a git failure becomes that repo's `error` state so the other repos in the response are unaffected. The folder is
 * stat'd before any git runs, and calls run strictly one after another, so a pinned repo never has more than one git process alive on its behalf.
 */
export async function readRepo(pin: SpawnPinRow, run: GitRunner, memo: GitMemo, opts: ReadRepoOptions = {}): Promise<RepoGitStats> {
  const base = { dirName: pin.dirName, name: pin.name, path: pin.path };
  const cache = opts.facts;
  const now = opts.now ?? Date.now;
  if (pin.path === null) return { ...base, state: 'missing' };
  try {
    if (!(await fs.promises.stat(pin.path)).isDirectory()) {
      cache?.delete(pin.path);
      return { ...base, state: 'missing' };
    }
  } catch {
    cache?.delete(pin.path);
    return { ...base, state: 'missing' };
  }

  try {
    const hit = cache ? await readFromFacts(base, pin.path, pin.spawnable, cache, run, now) : null;
    if (hit) return hit;
    return await readGitFacts(base, pin.path, pin.spawnable, run, memo, cache, now);
  } catch (err) {
    cache?.delete(pin.path);
    // A missing cwd fails the spawn with the same ENOENT as a missing git binary, so a folder deleted since the stat would read as "git not found".
    if ((err as { code?: unknown }).code === 'ENOENT' && !(await isDirectory(pin.path))) return { ...base, state: 'missing' };
    return { ...base, state: 'error', message: errorMessage(err) };
  }
}

/** The payload's `syncBlocked`. A git dir other than the common one is git-sync's own test for a linked worktree, and it holds in a subfolder of one too. */
function syncBlockedOf(where: Pick<GitDirs, 'gitDir' | 'commonDir'>, spawnable: boolean): RepoGitStatsOk['syncBlocked'] {
  if (where.gitDir !== where.commonDir) return 'worktree';
  return spawnable ? null : 'unlisted';
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    // A worktree folder deleted without `git worktree prune` is still listed; its recorded path is the best we have.
    return p;
  }
}

function errorMessage(err: unknown): string {
  const e = err as { code?: unknown; timeoutMs?: unknown; message?: unknown; args?: string[] };
  const sub = e.args?.[0] ?? 'call';
  if (e.code === 'ENOENT') return 'git not found';
  if (e.code === 'ETIMEDOUT') {
    const ms = typeof e.timeoutMs === 'number' ? e.timeoutMs : GIT_TIMEOUT_MS;
    return `git ${sub} timed out after ${ms / 1000}s`;
  }
  return typeof e.message === 'string' && e.message ? e.message : `git ${sub} failed`;
}

/**
 * Drops a URL's username and password so a token in `origin` never reaches the client. An scp-like `user@host:path` has no scheme for `URL` to parse, so
 * it is cut by hand; a local path passes through. null for an empty or unparseable value, and for any other scheme-less value with an `@` before its first `/`.
 */
export function stripUserinfo(url: string): string | null {
  if (url.trim() === '') return null;
  if (url.includes('://')) {
    let u: URL;
    try { u = new URL(url); } catch { return null; }
    if (u.username === '' && u.password === '') return url;
    u.username = '';
    u.password = '';
    return u.href;
  }
  const scp = /^[^@/:]+@([^/:]+):(.+)$/.exec(url);
  if (scp) return `${scp[1]}:${scp[2]}`;
  // An `@` ahead of the first `/` that the scp shape rejects (`user:token@host:path`) may still carry a credential: drop it rather than pass it on.
  const at = url.indexOf('@');
  const slash = url.indexOf('/');
  if (at !== -1 && (slash === -1 || at < slash)) return null;
  return url;
}

/**
 * The main worktree's realpath from `git worktree list --porcelain`'s first record; `null` when that record is bare. No `-z`: it needs git 2.36, and an
 * older git refusing it would land every read on the fallback guess, the one that is wrong for a submodule.
 */
async function readMainWorktree(git: (dir: string, args: string[]) => Promise<{ code: number; stdout: string }>, toplevel: string, commonDir: string): Promise<string | null> {
  const r = await git(toplevel, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return realpathOr(path.dirname(commonDir));
  // One attribute per line, records separated by a blank line, so the first record is everything before the first empty line.
  const fields = r.stdout.split('\n');
  const end = fields.indexOf('');
  const first = end === -1 ? fields : fields.slice(0, end);
  const wt = first.find(f => f.startsWith('worktree '));
  if (!wt || first.includes('bare')) return wt ? null : realpathOr(path.dirname(commonDir));
  return realpathOr(wt.slice('worktree '.length));
}

/**
 * The main checkout's folder for the payload's `mainWorktree`, from {@link readMainWorktree}'s `recorded`. That value stays as git spells it for the worktree
 * badge, but for a submodule or a `--separate-git-dir` repo git records the git dir there, where nobody works. A pin on the main checkout is that checkout.
 * From a linked worktree, the common dir's `core.worktree` names it (git sets it for a submodule); without that setting nothing does, so null. Git reads it
 * with the common dir as its git dir, not from one file: sparse checkout moves the setting from `config` to `config.worktree`.
 */
async function mainCheckout(git: GitCall, where: { toplevel: string; commonDir: string; gitDir: string }, recorded: string | null): Promise<string | null> {
  const { toplevel, commonDir, gitDir } = where;
  if (gitDir === commonDir) return realpathOr(toplevel);
  if (recorded !== commonDir) return recorded;
  const r = await git(toplevel, ['config', '--get', 'core.worktree'], { GIT_DIR: commonDir });
  const dir = r.code === 0 ? r.stdout.trim() : '';
  return dir === '' ? null : realpathOr(path.resolve(commonDir, dir));
}

/** The runner wrapped twice: `git` tags a rejection with the args it came from (so a timeout names the subcommand), `expect0` throws on a non-zero exit. */
function gitCalls(run: GitRunner): { git: GitCall; expect0: (dir: string, args: string[]) => Promise<string> } {
  const git: GitCall = async (dir, args, env) => {
    try {
      return await run(dir, args, env);
    } catch (err) {
      if (err && typeof err === 'object') Object.assign(err, { args });
      throw err;
    }
  };
  const expect0 = async (dir: string, args: string[]) => {
    const r = await git(dir, args);
    if (r.code !== 0) throw new GitCallError(`git ${args[0]} exited ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}`);
    return r.stdout;
  };
  return { git, expect0 };
}

// Untracked mode pinned to `normal` (the default) so a user's `status.showUntrackedFiles=all` cannot turn one untracked directory into one per file.
const STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=normal'];

/**
 * The skip path (#747): the pin's last full read when its `.git` print still holds and the read is younger than {@link FACTS_MAX_AGE_MS}, with only
 * `git status` run for the working-tree count. Null when a full read is due. The print is taken before `status` runs, so a ref that moves during it
 * shows next poll.
 */
async function readFromFacts(base: { dirName: string; name: string; path: string | null }, pinPath: string, spawnable: boolean, cache: FactsCache, run: GitRunner, now: () => number): Promise<RepoGitStats | null> {
  const entry = cache.get(pinPath);
  if (!entry || now() - entry.takenAtMs >= FACTS_MAX_AGE_MS) return null;
  const print = await gitFingerprint(entry.identity);
  if (print === null || print !== entry.fingerprint) return null;
  const { expect0 } = gitCalls(run);
  const uncommitted = countStatusEntries(await expect0(entry.identity.toplevel, STATUS_ARGS));
  return {
    ...base,
    ...entry.facts,
    syncBlocked: syncBlockedOf(entry.identity, spawnable),
    uncommitted,
    fetchedAtMs: await newestFetchHead(entry.identity.commonDir),
    lastFetch: lastFetchFor(entry.identity.toplevel),
  };
}

async function readGitFacts(base: { dirName: string; name: string; path: string | null }, cwd: string, spawnable: boolean, run: GitRunner, memo: GitMemo, cache?: FactsCache, now: () => number = Date.now): Promise<RepoGitStats> {
  const { git, expect0 } = gitCalls(run);
  const startedAtMs = now();

  const where = await repoIdentity(cwd, git);
  if (!where.ok && where.reason === 'not-git') {
    cache?.delete(cwd);
    return { ...base, state: 'not-git' };
  }
  if (!where.ok) throw new GitCallError('git rev-parse printed no toplevel');
  const { toplevel, commonDir, gitDir } = where;
  // Taken before every other call, so a ref that moves while this read runs reads as a change next poll rather than being absorbed into the print.
  const print = cache ? await gitFingerprint({ toplevel, gitDir, commonDir }) : null;

  // Every later call runs from the toplevel: the pin may be a subdirectory, and `status` paths are toplevel-relative either way.
  let branch: string | null = null;
  let detachedSha: string | null = null;
  const head = await currentBranch(toplevel, git);
  if (!head.ok) throw new GitCallError(`git symbolic-ref exited ${head.code}`);
  if (head.branch !== null) branch = head.branch;
  else detachedSha = (await expect0(toplevel, ['rev-parse', '--short', 'HEAD'])).trim();

  const uncommitted = countStatusEntries(await expect0(toplevel, STATUS_ARGS));

  const locals = parseLocalRefs(await expect0(toplevel, ['for-each-ref', `--format=${LOCAL_REF_FORMAT}`, 'refs/heads']));
  const origin = await hasOrigin(toplevel, git);
  if (origin === null) throw new GitCallError('git remote exited non-zero');
  // Read from local config, no network. Not `expect0`: an unreadable URL costs the Open PR link, not the whole repo.
  let originUrl: string | null = null;
  if (origin) {
    const got = await git(toplevel, ['remote', 'get-url', 'origin']);
    if (got.code === 0 && got.stdout.trim() !== '') originUrl = stripUserinfo(got.stdout.trim());
  }
  const trunk = await trunkOf(git, toplevel);

  // The local trunk comes from the for-each-ref list, so a trunk that exists only as `origin/<trunk>` is never named as `refs/heads/<trunk>` (§2).
  const localTrunk = trunk === null ? undefined : locals.find(r => r.name === trunk);
  const originTrunk = trunk === null ? null : await resolveRef(git, toplevel, `refs/remotes/origin/${trunk}`);

  // Every memo entry this read touches; the repo's other entries are dropped at the end, so the memo never outlives a branch.
  const used = new Map<string, MemoEntry>();
  const keyOf = (refSha: string, baseSha: string) => `${toplevel}\0${refSha}\0${baseSha}`;
  const counts = async (ref: string, refSha: string, b: { ref: string; sha: string }): Promise<MemoEntry> => {
    const key = keyOf(refSha, b.sha);
    let entry = used.get(key) ?? memo.get(key);
    if (!entry) {
      const [behind, ahead] = (await expect0(toplevel, ['rev-list', '--left-right', '--count', `${b.ref}...${ref}`])).trim().split(/\s+/).map(Number);
      entry = { ahead, behind };
    }
    used.set(key, entry);
    return entry;
  };

  let trunkVsOrigin: AheadBehind | null = null;
  // D8: branches are measured against origin's trunk when it exists, else the local one: a local trunk not pulled yet would make every branch origin already
  // merged look unmerged. No base means nothing can be counted or proved merged.
  const baseRef = originTrunk ?? (localTrunk ? { ref: `refs/heads/${localTrunk.name}`, sha: localTrunk.sha } : null);
  const unmerged: { ref: LocalRef; counts: AheadBehind | null }[] = [];
  let mergedCount = 0;
  let currentVsUpstream: RepoGitStatsOk['currentVsUpstream'] = null;
  try {
    if (trunk !== null && origin && localTrunk && originTrunk) {
      const { ahead, behind } = await counts(`refs/heads/${trunk}`, localTrunk.sha, originTrunk);
      trunkVsOrigin = { ahead, behind };
    }

    for (const ref of locals) {
      if (ref.name === trunk) continue;
      if (!baseRef) {
        unmerged.push({ ref, counts: null });
        continue;
      }
      const full = `refs/heads/${ref.name}`;
      const entry = await counts(full, ref.sha, baseRef);
      if (entry.merged === undefined) entry.merged = entry.ahead === 0 || (await patchEquivalent(git, expect0, toplevel, baseRef.ref, full));
      if (entry.merged) mergedCount++;
      else unmerged.push({ ref, counts: entry });
    }

    // An unborn branch is not in `locals`, so it never gets here; the trunk is `trunkVsOrigin`'s to report.
    const current = branch === null || branch === trunk ? undefined : locals.find(r => r.name === branch);
    if (current?.upstream) {
      const up = await resolveRef(git, toplevel, current.upstream.ref);
      const c = up ? await counts(`refs/heads/${current.name}`, current.sha, up) : null;
      currentVsUpstream = { upstream: current.upstream.short, counts: c ? { ahead: c.ahead, behind: c.behind } : null };
    }
  } finally {
    // Kept even when a call threw, so a read that errs part-way leaves its progress for the next poll; only a read that finished prunes, below.
    for (const [key, entry] of used) memo.set(key, entry);
  }
  for (const key of memo.keys()) if (key.startsWith(`${toplevel}\0`) && !used.has(key)) memo.delete(key);

  // The main worktree is git's first `worktree list` entry, not the toplevel: for a pin on a linked worktree the two differ (§2 "Worktree badge"). Nor is
  // it the common dir's parent — wrong for a submodule or a `--separate-git-dir` repo (#521) — which stays only as the fallback when the call fails.
  const mainWorktree = await readMainWorktree(git, toplevel, commonDir);
  unmerged.sort((a, b) => b.ref.committedMs - a.ref.committedMs || (a.ref.name < b.ref.name ? -1 : a.ref.name > b.ref.name ? 1 : 0));
  const branches: GitBranch[] = [];
  for (const { ref, counts: c } of unmerged.slice(0, MAX_BRANCHES)) {
    const wt = ref.worktreePath === null ? null : await realpathOr(ref.worktreePath);
    branches.push({
      name: ref.name,
      ahead: c ? c.ahead : null,
      behind: c ? c.behind : null,
      lastCommitMs: ref.committedMs,
      worktreePath: wt !== null && wt !== mainWorktree ? wt : null,
    });
  }

  // Both sides through realpath: `toplevel` keeps the pin's spelling (a symlinked tmpdir on macOS) while `%(worktreepath)` is git's own.
  const trunkWt = localTrunk?.worktreePath ?? null;
  const trunkCheckedOutElsewhere = trunkWt !== null && (await realpathOr(trunkWt)) !== (await realpathOr(toplevel));

  const facts: RepoFacts = {
    state: 'ok',
    toplevel,
    branch,
    detachedSha,
    onTrunk: branch !== null && branch === trunk,
    trunk,
    hasOrigin: origin,
    originUrl,
    trunkVsOrigin,
    trunkRefs: trunk === null ? null : { local: localTrunk !== undefined, origin: originTrunk !== null },
    trunkCheckedOutElsewhere,
    mainWorktree: await mainCheckout(git, where, mainWorktree),
    currentVsUpstream,
    branches,
    unmergedTotal: unmerged.length,
    mergedCount,
  };
  if (cache) {
    if (print !== null) cache.set(cwd, { identity: { toplevel, gitDir, commonDir }, fingerprint: print, takenAtMs: startedAtMs, facts });
    else cache.delete(cwd);
  }
  return { ...base, ...facts, syncBlocked: syncBlockedOf(where, spawnable), uncommitted, fetchedAtMs: await newestFetchHead(commonDir), lastFetch: lastFetchFor(toplevel) };
}

/** The sha `ref` points at, or null when it does not exist. */
async function resolveRef(run: GitRunner, cwd: string, ref: string): Promise<{ ref: string; sha: string } | null> {
  const r = await run(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  return r.code === 0 && r.stdout.trim() ? { ref, sha: r.stdout.trim() } : null;
}

/** The prefix of the scratch dir under `os.tmpdir()` each containment gate makes and removes. Exported for the test that checks it is gone. */
export const GATE_PREFIX = 'cad-git-gate-';

type GitCall = (dir: string, args: string[], env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * git-sync's M2 proof (`mergeProof`: `patchEquivalence` then `netDiffContained`), re-implemented: every commit on `ref` past `base` has a
 * patch-equivalent commit in `base`, AND the branch's net change since its merge-base is already contained in `base`. Cherry skips merge commits, so any
 * merge in the range refuses the proof, since a merge can carry real work cherry never sees. An empty cherry list never proves anything. Cherry runs
 * first: an unmerged branch almost always fails it, and that saves the merges walk and the gate.
 *
 * A timeout anywhere means "not proven", so the branch is shown rather than the repo failed: cherry's cost grows with how far the branch is behind,
 * and that verdict is memoised like any other, so a stale branch far behind the trunk costs one timeout per sha move, not one per poll. Output over the
 * runner's limit, such as a very large file in the gate, means the same. Any other error still propagates.
 */
async function patchEquivalent(git: GitCall, expect0: (dir: string, args: string[]) => Promise<string>, cwd: string, base: string, ref: string): Promise<boolean> {
  try {
    const lines = (await expect0(cwd, ['cherry', base, ref])).split('\n').filter(Boolean);
    if (lines.length === 0 || lines.some(l => !l.startsWith('-'))) return false;
    if ((await expect0(cwd, ['rev-list', '--merges', `${base}..${ref}`])).trim() !== '') return false;
    return await netDiffContained(git, cwd, base, ref);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return false;
    throw err;
  }
}

/**
 * git-sync's containment gate (`netDiffContained`, R11a), re-implemented: patch ids ignore whitespace (and, before git 2.39, file modes), so cherry alone
 * would call a whitespace-only behavioural edit merged when the trunk picked it with different whitespace. The gate reverse-applies the branch's net patch
 * against `base`'s tree in a scratch index; it applies cleanly only when every hunk is already in `base`, byte for byte. `apply` takes a hunk at any line where
 * its context fits, so another copy of the same block would do as well; {@link mergeAddsNothing} rules that out. Any non-zero exit means "not
 * proven". The repo is never written: the index is a scratch file under `os.tmpdir()`, and the gate refuses outright when the runner does not hand git
 * that index, since a `read-tree` without it would overwrite the repo's own.
 */
async function netDiffContained(git: GitCall, cwd: string, base: string, ref: string): Promise<boolean> {
  const mb = await git(cwd, ['merge-base', base, ref]);
  if (mb.code !== 0) return false;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), GATE_PREFIX));
  try {
    const patch = path.join(scratch, 'net.patch');
    const diff = await git(cwd, [
      'diff-tree', '-r', '-p', '--binary', '--full-index', '-U3', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
      '--ignore-submodules=none', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, mb.stdout.trim(), ref,
    ]);
    if (diff.code !== 0) return false;
    // The branch nets to no change at all (an add-then-revert pair, both picked): nothing to contain, and older git's apply rejects an empty patch.
    if (fs.statSync(patch).size === 0) return true;

    const index = path.join(scratch, 'index');
    const env = { GIT_INDEX_FILE: index };
    const where = await git(cwd, ['rev-parse', '--git-path', 'index'], env);
    if (where.code !== 0 || path.resolve(cwd, where.stdout.trim()) !== index) return false;
    if ((await git(cwd, ['read-tree', base], env)).code !== 0) return false;
    const check = await git(cwd, ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--check', '-R', '-p1', '--whitespace=nowarn', patch], env);
    if (check.code !== 0 || / has type \d+, expected \d+/.test(check.stderr)) return false;
    return await mergeAddsNothing(git, cwd, mb.stdout.trim(), ref, base, scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The gate's place check, git-sync's `mergeAddsNothing` re-implemented (#936): a three-way merge of `from..tip` into `base` leaves every file of `base` as it
 * is. A merge lines the files up as a whole, so a change missing from its own place is added there, whatever another part of the file holds. Modes are the
 * caller's to check. `merge-file` reads no merge driver from the repo's attributes and writes nothing to the object store.
 *
 * One difference from git-sync, toward showing the branch: the runner decodes output as UTF-8, so a file of the branch with other bytes in it or in its name
 * is "not proven". Such a name elsewhere in `base` does not matter: it cannot equal a path that decoded whole.
 */
async function mergeAddsNothing(git: GitCall, cwd: string, from: string, tip: string, base: string, scratch: string): Promise<boolean> {
  const tipSide = await treeChanges(git, cwd, from, tip);
  const fromSide = await treeChanges(git, cwd, tip, from);
  const baseSide = await treeChanges(git, cwd, tip, base);
  if (!tipSide || !fromSide || !baseSide) return false;
  if ([...tipSide.keys()].some(p => !decodedWhole(p))) return false;
  const moved = [...tipSide].filter(([p]) => baseSide.has(p)); // in any other file `base` has the very file of `tip`
  if (moved.length > MAX_PLACE_FILES) return false;
  for (const [p, tipBlob] of moved) {
    const files: { file: string; content: string }[] = [];
    for (const [name, oid] of [['base', baseSide.get(p)], ['from', fromSide.get(p)], ['tip', tipBlob]] as const) {
      if (!oid) return false;
      const blob = await git(cwd, ['cat-file', 'blob', oid]);
      if (blob.code !== 0 || !decodedWhole(blob.stdout)) return false;
      const file = path.join(scratch, name);
      fs.writeFileSync(file, blob.stdout);
      files.push({ file, content: blob.stdout });
    }
    // A conflict is a positive exit code, a file git takes for binary an error.
    const merged = await git(cwd, ['merge-file', '-p', '-q', ...files.map(f => f.file)]);
    if (merged.code !== 0 || merged.stdout !== files[0].content) return false;
  }
  return true;
}

/** The paths that differ between two trees, each with its blob in `to`, or null when `to` has no such path. Null as a whole when that cannot be read. */
async function treeChanges(git: GitCall, cwd: string, from: string, to: string): Promise<Map<string, string | null> | null> {
  const r = await git(cwd, [
    'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', from, to,
  ]);
  if (r.code !== 0) return null;
  const tokens = r.stdout.split('\0');
  const changes = new Map<string, string | null>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [, , , oid, status] = tokens[i].split(' ');
    changes.set(tokens[i + 1], status === 'D' ? null : oid);
  }
  return changes;
}

/** False when decoding may have replaced bytes: two different files could then read as equal. */
function decodedWhole(text: string): boolean {
  return !text.includes('\uFFFD');
}

/** The runner every API read uses. Process-wide, like `overrideClaudeRoots`: the API suites build their server from `createRequestListener(cfg)` alone. */
let runner: GitRunner = defaultGitRunner;

/** Test seam: replace the runner behind `GET /api/git-stats` process-wide; null restores {@link defaultGitRunner}. */
export function overrideGitRunner(run: GitRunner | null): void {
  runner = run ?? defaultGitRunner;
  last = null;
  shared = null;
  factsCache.clear();
}

/** Each pin's last full read, kept while its `.git` print holds (#747). Pruned to the pinned paths after every read. */
const factsCache: FactsCache = new Map();

/** The facts cache's keys (pin paths). Test-only, like {@link gitStatsMemoKeys}. */
export function gitStatsFactsKeys(): string[] {
  return [...factsCache.keys()];
}

/** The memo that outlives one API read, so a poll with no sha moved makes only the cheap calls. */
const memo: GitMemo = new Map();

/** The module memo's keys. Test-only: the API suites observe the memo through this and nothing else. */
export function gitStatsMemoKeys(): string[] {
  return memoKeys(memo);
}

let inFlight: Promise<GitStatsResponse> | null = null;

/**
 * How long a finished read answers every reader that does not ask for `fresh` (#747): the client's 30 s poll minus 5 s, so one tab still re-reads on every
 * poll while a second tab, Lookout's Git tile or a follow-up poll in between share it.
 */
export const GIT_SHARED_MS = 25_000;

let clock: () => number = Date.now;

/** Test seam: the clock the shared window and `generatedAt` read, or the real one with `null`. */
export function overrideGitStatsClock(fn: (() => number) | null): void {
  clock = fn ?? Date.now;
}

/**
 * The read the window shares, with what it was read against: the pins it covered and the fetch clock's `lastEndedMs` when it started. A different pin list
 * or a fetch that ended since means the inputs moved, so the window no longer holds.
 */
let shared: { body: GitStatsResponse; atMs: number; pinKey: string; fetchEndedMs: number | null } | null = null;

/** Close the shared window, so the next read is a real one. `POST /api/git-quick` calls it once an op ran: the refs moved under the last read. */
export function invalidateGitStatsWindow(): void {
  shared = null;
  generation++;
}

/** Bumped by {@link invalidateGitStatsWindow}: a read that started under an older generation may predate the change, so it neither opens the window nor
 * serves a `fresh` caller. */
let generation = 0;
let inFlightGeneration = 0;

function pinKeyOf(pins: readonly SpawnPinRow[]): string {
  return JSON.stringify(pins.map(p => [p.dirName, p.path, p.spawnable]));
}

/**
 * Every pinned project's git state, in pin order. Within {@link GIT_SHARED_MS} of the last finished read, over the same pins and with no fetch ended since,
 * the answer is that read again with the fetch clock as it is now — unless `fresh`, which the user's own Local sync asks for. A call that arrives while a
 * read is in flight gets that read's promise, `fresh` or not, so a slow cold poll is never doubled by a second tab or the ↻ button. Repos run in parallel;
 * each keeps its own calls strictly sequential (see {@link readRepo}). Two pins of one checkout are read, and shown, twice: merging them would hide one
 * pin's name, and it is rare.
 */
export async function readGitStats(config: Partial<Config>, opts: { fresh?: boolean } = {}): Promise<GitStatsResponse> {
  if (inFlight) {
    // A `fresh` caller after an invalidation wants a read that started after it, not one that may predate the op: wait that one out, then read.
    if (!(opts.fresh && inFlightGeneration !== generation)) return inFlight;
    await inFlight.catch(() => undefined);
    return readGitStats(config, opts);
  }
  let pins: SpawnPinRow[] | undefined;
  const win = shared;
  if (!opts.fresh && win && clock() - win.atMs < GIT_SHARED_MS && getFetchClock().lastEndedMs === win.fetchEndedMs) {
    pins = await readSpawnPinRows(config);
    if (pinKeyOf(pins) === win.pinKey && shared === win) return { ...win.body, fetch: getFetchClock() };
  }
  if (inFlight) return readGitStats(config, opts);
  const fetchEndedMs = getFetchClock().lastEndedMs;
  const gen = generation;
  inFlightGeneration = gen;
  const read = readAll(config, pins)
    .then(({ body, pinKey }) => {
      last = body;
      // Only a read that started after the last invalidation may be shared: one in flight across a quick op would show the refs as they were before it.
      if (gen === generation) shared = { body, atMs: body.generatedAt, pinKey, fetchEndedMs };
      return body;
    })
    .finally(() => { inFlight = null; });
  inFlight = read;
  return read;
}

/** The last read that finished, kept so a page that mounts can paint before its own read lands. Cleared with the runner. */
let last: GitStatsResponse | null = null;

/**
 * The last finished read marked `stale: true`, with a fresh read started behind it; with none yet, the fresh read itself. Only the Git view's first poll
 * asks for this, and on `stale` it polls again at once, joining the read this started. Every later poll waits for its own read, as before. `fetch` is the
 * clock as it is now, not as the old read left it, since the chip counts down from it.
 */
export async function readGitStatsOrLast(config: Partial<Config>): Promise<GitStatsResponse> {
  if (!last) return readGitStats(config);
  const body: GitStatsResponse = { ...last, fetch: getFetchClock(), stale: true };
  // After this answer is written: a full read spawns ~10 git processes per repo, and each spawn holds the event loop, so starting it first delayed the
  // reply. `fresh`, since the follow-up poll this answer triggers wants a real read to join, not the window's copy of the one just answered.
  setImmediate(() => { readGitStats(config, { fresh: true }).catch(() => {}); });
  return body;
}

async function readAll(config: Partial<Config>, known?: SpawnPinRow[]): Promise<{ body: GitStatsResponse; pinKey: string }> {
  const pins = known ?? await readSpawnPinRows(config);
  const run = runner;
  const repos = await Promise.all(pins.map(pin => readRepo(pin, run, memo, { facts: factsCache, now: clock })));
  const pinPaths = new Set(pins.map(pin => pin.path));
  for (const key of [...factsCache.keys()]) if (!pinPaths.has(key)) factsCache.delete(key);

  // `readRepo` replaces the entries of the repo it reads, so only a repo that is no longer read is left to drop. When a repo errored its toplevel is
  // unknown, and dropping on a guess would throw away a healthy repo's entries, so that read keeps everything and the next clean one prunes.
  if (repos.every(r => r.state !== 'error')) {
    const live = new Set(repos.flatMap(r => (r.state === 'ok' ? [r.toplevel] : [])));
    for (const key of memo.keys()) if (!live.has(key.slice(0, key.indexOf('\0')))) memo.delete(key);
  }
  return { body: { repos, fetch: getFetchClock(), generatedAt: clock() }, pinKey: pinKeyOf(pins) };
}
