/**
 * git-fetch.ts — runs `git fetch origin` over the pinned repos, once per common dir, and remembers how each one went.
 *
 * Design: `docs/superpowers/specs/2026-10-02-git-fetch-design.md` §1. Node built-ins only. This is a second git process per repo by design (D13): Git Stats'
 * "one git process per repo" rule is about its reader's own calls, and the reader stays read-only. Nothing here pulls, pushes, prunes or prompts.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FetchClock, FetchError, RepoLastFetch } from '../../shared/types.js';
import type { Config } from './config.js';
import { gitBin } from './git-bin.js';
import { hasOrigin, repoIdentity } from './git-identity.js';
import { anyRepoLockHeld, heldRepoLocks, resetRepoLocks } from './git-locks.js';
import { readReadyPinRows } from './pin-rows.js';
import { getGitFetchSecs } from './settings.js';

/**
 * Exit code and output of one git call. `env` is an overlay the runner spreads over `process.env`. Resolves on any exit, `timedOut` when the timeout stopped
 * the group; rejects only when the process could not be spawned.
 */
export type FetchRunner = (cwd: string, args: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;

export const FETCH_TIMEOUT_MS = 30_000;

/** How long a timed-out child gets to act on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 3_000;

/**
 * The flags make the "refs only" guarantee hold against a user's `fetch.prune` / `remote.origin.prune` / `fetch.recurseSubmodules`; the hooks path keeps a repo's
 * `reference-transaction` hook from running unattended every interval; `--no-auto-maintenance` needs git ≥ 2.29 (D4).
 */
export const FETCH_ARGS: readonly string[] = Object.freeze([
  '-c', 'core.hooksPath=/dev/null', 'fetch', 'origin', '--quiet', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance',
]);

/** Overlay for the read-only calls (`rev-parse`, `remote`, `config`): one language to parse, and no `index.lock` taken under the user's own git. */
const READ_ENV: Record<string, string> = { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };

/**
 * Never prompt (D5): git consults an askpass before `GIT_TERMINAL_PROMPT`, and an empty one falls through to the disabled terminal prompt; ssh has an askpass
 * of its own.
 */
const FETCH_ENV: Record<string, string> = { ...READ_ENV, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };

const SSH_BATCH = 'ssh -o BatchMode=yes';

/** Signals the child's whole process group, so an ssh grandchild dies with git; falls back to the child alone when the group is not reachable. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * The children that end with the server, each with the signal its group gets then: SIGTERM, or SIGKILL once it is past its limit, because the timer that would
 * escalate dies with the server. A child leaves on its `exit`: after that its pid may belong to something else.
 */
const running = new Map<ChildProcess, NodeJS.Signals>();
let exitHooked = false;

/** Without this a detached child outlives the server with no limit: the timeout is a timer in here, and a signal to the server's group misses it (#895). */
function endWithServer(child: ChildProcess): void {
  if (child.pid === undefined) return; // never started: no `exit` will come either
  running.set(child, 'SIGTERM');
  child.once('exit', () => running.delete(child));
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => { for (const [c, signal] of running) signalGroup(c, signal); });
}

/**
 * Stops the group: SIGTERM, then SIGKILL only if the child is still running after `graceMs`. Git removes its `.lock` files in its SIGTERM handler; SIGKILL
 * cannot be caught, so a fetch killed outright while it writes refs leaves a lock that fails every later fetch in the user's repo (#824).
 */
function stopGroup(child: ChildProcess, graceMs: number): void {
  signalGroup(child, 'SIGTERM');
  // Already exited (a grandchild held its pipes open): its pid may be reused by the end of the grace, so there is nothing safe to escalate on.
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (running.has(child)) running.set(child, 'SIGKILL');
  const escalate = setTimeout(() => signalGroup(child, 'SIGKILL'), graceMs);
  child.once('exit', () => clearTimeout(escalate));
}

interface OutputFiles { fds: [number, number]; read(): { stdout: string; stderr: string }; close(): void }

/**
 * Two files for a kept child to write to instead of pipes: a pipe breaks when the server exits, and the next write ends the child with SIGPIPE (#895). Their
 * names are removed as soon as they are open, so nothing is left behind however the server or the child ends. Null when they cannot be made.
 */
function openOutputFiles(): OutputFiles | null {
  const fds: number[] = [];
  const close = (): void => { for (const fd of fds.splice(0)) try { fs.closeSync(fd); } catch { /* closed */ } };
  let dir: string | null = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-git-out-'));
    for (const name of ['stdout', 'stderr']) fds.push(fs.openSync(path.join(dir, name), 'ax+', 0o600));
  } catch {
    close();
    return null;
  } finally {
    if (dir !== null) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* an empty private folder at worst */ }
  }
  const text = (fd: number): string => {
    try {
      const buf = Buffer.alloc(fs.fstatSync(fd).size);
      let at = 0;
      // Reads by position: the child shares the descriptor's own offset.
      for (let n = 1; n > 0 && at < buf.length; at += n) n = fs.readSync(fd, buf, at, buf.length - at, at);
      return buf.toString('utf8', 0, at);
    } catch { return ''; }
  };
  const [out, err] = fds;
  return { fds: [out, err], read: () => ({ stdout: text(out), stderr: text(err) }), close };
}

/**
 * The real runner. `timeoutMs` and `bin` default to git's — the binary `gitBin()` resolves, the same one `git-stats.ts`'s runner launches; `pr-status.ts`
 * turns both to launch `gh`, tests turn them for a short timeout. An explicit `bin` is used as-is. Never a shell. `graceMs` is a test seam for
 * `KILL_GRACE_MS`; the timeout resolves at once and never waits for it.
 *
 * A child still running when the server exits is stopped with it, unless `keepOnExit` accepts its arguments. Such a child writes to files, so it can go on
 * printing after the server is gone, and its call answers on its own exit, without waiting for a process it left behind. When no temp file can be made it gets
 * pipes: its next write after a stop ends it, and its call behaves like any other. That call waits, up to the limit, for every process that still holds the
 * pipes, such as one a hook left in the background, and past the limit it answers `timedOut` even when the child itself exited with 0.
 *
 * Accepted limit for the others: after a SIGKILL of the server none of its code runs, so a child that hangs then stays. A supervisor process, as git-sync has,
 * would cover that at the cost of one more Node process for every short `rev-parse` and `config` call.
 */
export function makeFetchRunner(
  opts: { timeoutMs?: number; bin?: string; graceMs?: number; keepOnExit?: (args: string[]) => boolean } = {}
): FetchRunner {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const graceMs = opts.graceMs ?? KILL_GRACE_MS;
  return async (cwd, args, env) => {
    const bin = opts.bin ?? await gitBin();
    return new Promise((resolve, reject) => {
      const kept = opts.keepOnExit?.(args) === true;
      const files = kept ? openOutputFiles() : null;
      const [out, err] = files?.fds ?? ['pipe', 'pipe'] as const;
      let child: ChildProcess;
      try {
        // Detached with stdin ignored: no controlling terminal for git or ssh to ask on, and a group of its own to kill on a timeout.
        child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', out, err] });
      } catch (e) {
        files?.close();
        reject(e);
        return;
      }
      if (!kept) endWithServer(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      child.stdout?.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
      child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      /** What the child has printed so far, once: it lets go of the files. */
      const output = (): { stdout: string; stderr: string } => {
        const said = files?.read() ?? { stdout, stderr };
        files?.close();
        return said;
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stopGroup(child, graceMs);
        resolve({ code: -1, ...output(), timedOut: true });
      }, timeoutMs);

      child.on('error', e => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        files?.close();
        reject(e);
      });
      child.on('close', code => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({ code: code ?? -1, ...output(), timedOut: false });
      });
    });
  };
}

let runner: FetchRunner = makeFetchRunner();

/** Test seam: route every call through `run`, or back to the real runner with `null`. */
export function overrideFetchRunner(run: FetchRunner | null): void {
  runner = run ?? makeFetchRunner();
}

type Classified = Exclude<FetchError, 'timeout' | 'other'>;

/** Walked in order, first match wins (§1). */
const CLASSIFIERS: ReadonlyArray<readonly [Classified, readonly RegExp[]]> = [
  ['auth', [/Permission denied \(publickey/i, /Authentication failed/i, /could not read Username/i, /terminal prompts disabled/i, /Host key verification failed/i]],
  ['offline', [
    /Could not resolve host/i, /Network is unreachable/i, /Connection refused/i, /Connection timed out/i, /Could not connect/i, /Couldn't connect to server/i,
    /Failed to connect to/i, /No route to host/i,
  ]],
  ['lock', [/cannot lock ref/i, /\.lock': File exists/i, /Unable to create .*\.lock/i]],
];

/** Why a failed fetch failed, as far as its stderr says. `timedOut` wins over whatever stderr held when the timeout stopped the group. */
export function classifyFetchError(stderr: string, timedOut: boolean): FetchError {
  if (timedOut) return 'timeout';
  for (const [kind, patterns] of CLASSIFIERS) if (patterns.some(p => p.test(stderr))) return kind;
  return 'other';
}

let now: () => number = Date.now;

/** Test seam: the clock `fetchAll` stamps with, or the real one with `null`. */
export function overrideFetchClock(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}

// Module state. `nextAtMs` is owned by the schedule rules below and by the end of `fetchAll`; null while the interval is Off or nobody is watching.
const lastFetch = new Map<string, RepoLastFetch>();
let runningSinceMs: number | null = null;
let lastEndedMs: number | null = null;
let nextAtMs: number | null = null;
let inFlight: Promise<FetchClock> | null = null;
let watchedAtMs: number | null = null;
// The interval the last tick (or the mark that entered the schedule) saw; 0 at boot, so a stored 300 reads as Off -> 300 and waits for a watcher.
let seenIntervalSecs = 0;

/** The verdict of the last fetch of the repo whose toplevel is `toplevel`; null before one ran, after its group was skipped, or once it is unpinned. */
export function lastFetchFor(toplevel: string): RepoLastFetch | null {
  const hit = lastFetch.get(toplevel);
  return hit ? { ...hit } : null;
}

export function getFetchClock(): FetchClock {
  return { intervalSecs: getGitFetchSecs(), nextAtMs, runningSinceMs, lastEndedMs };
}

/** Test seam: wait out a fetch in flight (it would otherwise write its clock into the next case), then forget everything. */
export async function resetGitFetch(): Promise<void> {
  // Before the await: a fetch-all still waiting on a lock a case left held would otherwise never settle.
  resetRepoLocks();
  if (inFlight) await inFlight.catch(() => undefined);
  inFlight = null;
  lastFetch.clear();
  runningSinceMs = null;
  lastEndedMs = null;
  nextAtMs = null;
  watchedAtMs = null;
  seenIntervalSecs = 0;
}

/** The floor of the watched window: a 30s interval would otherwise expire between two polls of a slow tab. */
export const WATCH_GRACE_MIN_MS = 90_000;

/** `serveGitStats` calls this on every answer: the Git view is open, so the timer may run (D2). */
export function markGitWatched(): void {
  const secs = getGitFetchSecs();
  const wasWatched = isGitWatched();
  watchedAtMs = now();
  // A read inside an already-watched stretch leaves the schedule alone, interval changes included: those belong to the tick, which compares against what
  // it saw last.
  if (wasWatched) return;
  seenIntervalSecs = secs;
  if (secs > 0) nextAtMs = scheduleFrom(now(), secs);
}

/**
 * Whether a Git view polled within the grace window. Always derived from the stamp and the live setting, never stored, so a closed tab stops counting
 * without anything having to notice it close.
 */
export function isGitWatched(): boolean {
  return watchedAtMs !== null && now() - watchedAtMs <= Math.max(2 * getGitFetchSecs() * 1000, WATCH_GRACE_MIN_MS);
}

/** D11: a last fetch older than the interval (or none) is due at once; a fresh one keeps its own interval. Never fed a null `lastEndedMs`. */
function scheduleFrom(at: number, secs: number): number {
  return lastEndedMs === null || at - lastEndedMs >= secs * 1000 ? at : lastEndedMs + secs * 1000;
}

/** One pass of the 1s timer; exported so tests drive it with the injected clock. Starts a fetch without awaiting it. */
export async function tickGitFetch(config: Partial<Config>): Promise<void> {
  const secs = getGitFetchSecs();
  const changed = secs !== seenIntervalSecs;
  seenIntervalSecs = secs;
  // The stamp is read here, not latched: a tab that closed stops being watched on the tick after its window ends.
  if (secs === 0 || !isGitWatched()) {
    nextAtMs = null;
    return;
  }
  // Off -> on with nobody watching never reaches here; the next `markGitWatched` enters the schedule instead of a stale tick doing it.
  if (changed || nextAtMs === null) nextAtMs = scheduleFrom(now(), secs);
  // A quick pull or push holds its repo's lock for a second or two; the tick after it ends starts the fetch instead of queueing one behind it.
  if (inFlight === null && !anyRepoLockHeld() && now() >= nextAtMs) void fetchAll(config);
}

let timer: NodeJS.Timeout | null = null;

/** Called once from the server's main guard, never at import time (the API test harness imports `index.ts`). Replaces an earlier timer. */
export function startGitFetchTimer(config: Config): void {
  stopGitFetchTimer();
  // A tick that throws must not become an unhandled rejection; the next second tries again.
  timer = setInterval(() => { tickGitFetch(config).catch(() => undefined); }, 1000);
  timer.unref();
}

export function stopGitFetchTimer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Fetches every pinned repo's `origin` now. A call while one runs gets that run's promise (D6), timer and button alike. Always resolves, with the clock as it
 * stands when the run ends.
 */
export function fetchAll(config: Partial<Config>): Promise<FetchClock> {
  if (inFlight) return inFlight;
  // The wait for held quick-op locks lives inside the stored promise, so `fetchInFlight()` covers it and no new lock is taken while it waits (quick
  // pull/push spec §Shared preconditions): the set only shrinks, and the fetch never meets git's own ref lock.
  const p = Promise.all(heldRepoLocks())
    .then(() => runFetch(config))
    .finally(() => { if (inFlight === p) inFlight = null; });
  inFlight = p;
  return p;
}

/** Fetch-all has been asked for and has not ended, including while it waits for a quick op's lock. A quick op refuses then. */
export function fetchInFlight(): boolean {
  return inFlight !== null;
}

async function runFetch(config: Partial<Config>): Promise<FetchClock> {
  runningSinceMs = now();
  try {
    await fetchGroups(config, runner);
  } catch {
    // A failure outside one group's own handling (the pin listing) must not lose the clock below or reject the caller.
  } finally {
    runningSinceMs = null;
    lastEndedMs = now();
    // The interval is read now, not when the run started: an Off set while it ran must leave no next run behind, and a watcher that left mid-run no
    // schedule either.
    const secs = getGitFetchSecs();
    nextAtMs = secs > 0 && isGitWatched() ? lastEndedMs + secs * 1000 : null;
  }
  return getFetchClock();
}

interface Resolved { toplevel: string; commonDir: string }

/**
 * The same pin rows `readGitStats` builds, so a pin resolves to the same path in both (git-stats.ts `readAll`). Keyed by `repoIdentity`'s realpathed common
 * dir — the key `git-quick.ts` locks on.
 */
async function resolvePins(config: Partial<Config>, run: FetchRunner): Promise<Resolved[]> {
  const pins = await readReadyPinRows(config);
  const found = await Promise.all(pins.map(async (pin): Promise<Resolved | null> => {
    if (pin.path === null) return null;
    try {
      const id = await repoIdentity(pin.path, (cwd, args) => run(cwd, args, READ_ENV));
      return id.ok ? { toplevel: id.toplevel, commonDir: id.commonDir } : null;
    } catch {
      return null;
    }
  }));
  return found.filter((r): r is Resolved => r !== null);
}

async function fetchGroups(config: Partial<Config>, run: FetchRunner): Promise<void> {
  const resolved = await resolvePins(config, run);

  // Pin order is preserved: the group's cwd is its first toplevel, and a repeated toplevel (two pins in one repo) is one entry.
  const groups = new Map<string, string[]>();
  for (const { toplevel, commonDir } of resolved) {
    const tops = groups.get(commonDir) ?? [];
    if (!tops.includes(toplevel)) tops.push(toplevel);
    groups.set(commonDir, tops);
  }

  // A repo no pin resolved to this run keeps no verdict, so re-pinning it later cannot resurrect a stale "needs auth".
  const live = new Set([...groups.values()].flat());
  for (const key of [...lastFetch.keys()]) if (!live.has(key)) lastFetch.delete(key);

  await Promise.all([...groups.values()].map(tops => fetchGroup(tops, run)));
}

/**
 * The env overlay for a git call that talks to origin: never prompt, and BatchMode ssh unless the user chose their own ssh (D5). Null when `git config`
 * itself fails — 0 is set, 1 is unset, anything else is git failing, which callers treat as a skip rather than a guess about the user's ssh.
 * Rejects when `run` does, so a caller needs a catch.
 */
export async function promptlessEnv(cwd: string, run: FetchRunner): Promise<Record<string, string> | null> {
  const sshCommand = await run(cwd, ['config', '--get', 'core.sshCommand'], READ_ENV);
  if (sshCommand.code !== 0 && sshCommand.code !== 1) return null;
  // The user's own ssh, however they chose it, is left exactly as set.
  const userSsh = sshCommand.code === 0 || process.env.GIT_SSH_COMMAND !== undefined || process.env.GIT_SSH !== undefined;
  return userSsh ? FETCH_ENV : { ...FETCH_ENV, GIT_SSH_COMMAND: SSH_BATCH };
}

/** One group, never rejecting: whatever goes wrong is this group's entry, not the others'. */
async function fetchGroup(toplevels: string[], run: FetchRunner): Promise<void> {
  const cwd = toplevels[0];
  const skip = (): void => { for (const t of toplevels) lastFetch.delete(t); };
  let error: FetchError | null;
  try {
    if (await hasOrigin(cwd, (dir, args) => run(dir, args, READ_ENV)) !== true) return skip();

    const env = await promptlessEnv(cwd, run);
    if (env === null) return skip();

    try {
      const r = await run(cwd, [...FETCH_ARGS], env);
      error = r.code === 0 && !r.timedOut ? null : classifyFetchError(r.stderr, r.timedOut);
    } catch {
      error = 'other';
    }
  } catch {
    return skip();
  }
  const atMs = now();
  for (const t of toplevels) lastFetch.set(t, { atMs, error });
}
