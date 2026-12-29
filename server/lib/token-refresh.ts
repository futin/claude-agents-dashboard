/**
 * token-refresh.ts — renew an expired OAuth token by making the *CLI* do it.
 *
 * The dashboard never writes credentials itself. Direct OAuth refresh was
 * rejected on purpose (undocumented endpoint, and refresh-token rotation can
 * log the CLI out if we take a rotation and drop it) — see
 * docs/superpowers/specs/2026-07-01-usage-token-refresh-design.md. So we ask
 * the thing that owns the credential to renew it, and then re-read the store.
 *
 * Two steps, cheapest first:
 *   1. `claude auth status` — costs nothing.
 *   2. `claude -p ok --model haiku` — one cheap turn, only if step 1 didn't
 *      renew.
 * Success is defined by re-probing the credential store, never by an exit
 * code: `claude` exits 0 in plenty of states that leave the token untouched.
 *
 * ⚠️ Never add `--bare` here. It reads neither OAuth nor the keychain
 * (ANTHROPIC_API_KEY only), so a `--bare` turn would exit 0 having renewed
 * nothing — the exact false success this module's probe exists to catch.
 *
 * The turn runs in a dedicated cwd so the transcript it writes lands under a
 * known project dir, which scan.ts filters out (phantom-session mitigation).
 * Zero runtime deps — Node built-ins only.
 */

import fs from 'node:fs';
import path from 'node:path';

import { folderEnv, type LoginFolder } from './account-folders.js';
import { runChild } from './child-run.js';
import { claudeHome } from './paths.js';
import { isSafeSessionId } from './session-id.js';

/** `claude auth status` is a local read; it should never take this long. */
const STATUS_TIMEOUT_MS = 15_000;
/** A haiku turn is a network round trip — give it the old, roomier budget. */
const TURN_TIMEOUT_MS = 60_000;
/**
 * How often to re-read the credential store while a spawn is still running.
 * Measured on macOS 2026-08-27: `claude -p` finishes its turn — renewing the
 * token — and then does not exit for 90s+ (unchanged by --strict-mcp-config or
 * --no-session-persistence). Waiting on the *process* would keep serving
 * `token-expired` long after the *token* was good, so watch the credential
 * instead and stop as soon as it turns over.
 */
const PROBE_POLL_MS = 2_000;

/** Backoff after a failed attempt: 5 min, doubling, capped at an hour. */
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/** cwd for the spawned turn. Exported so scan.ts can filter its transcript. */
export function refreshCwd(homeDir?: string): string {
  return path.join(claudeHome(homeDir), 'dashboard-refresh');
}

/**
 * Env var stamped on every refresh child. The user-global Stop hook exits on it before doing anything — no reply hold, no "finished" push — because nobody
 * started this turn and nobody will answer it (#178).
 */
export const REFRESH_MARKER_ENV = 'CLAUDE_DASHBOARD_REFRESH';

/** `parent` without the variables that send Claude to an API key or a gateway, for a child whose whole point is the OAuth login. */
export function withoutApiLogin(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...parent };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDE_CODE_API_BASE_URL;
  return env;
}

/**
 * The env a refresh child runs with. Without the API-key/proxy vars: with them the spawned turn could bill an API key or route to a gateway and exit 0 WITHOUT
 * touching the OAuth creds this refresh exists to renew (same misroute class as the usage endpoint vs ANTHROPIC_BASE_URL — see CLAUDE.md "Usage limits").
 */
export function refreshEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutApiLogin(parent), [REFRESH_MARKER_ENV]: '1' };
}

/**
 * Is `sessionId` one of the refresh turns? True when its transcript sits in the project dir Claude Code names for {@link refreshCwd} (every character
 * outside `[A-Za-z0-9]` → `-`, as `encodeProjectDir` in management.ts). The server-side backstop for a Stop hook that predates the marker: the turn's
 * transcript exists from its first prompt, long before the Stop hook fires.
 */
export function isRefreshSession(sessionId: string, homeDir?: string): boolean {
  if (!isSafeSessionId(sessionId)) return false;
  const dir = refreshCwd(homeDir).replace(/[^A-Za-z0-9]/g, '-');
  return fs.existsSync(path.join(claudeHome(homeDir), 'projects', dir, `${sessionId}.jsonl`));
}

export interface SpawnResult {
  /** Exit code; null when the process never ran or was killed (ENOENT/timeout). */
  code: number | null;
  error?: string;
  /** ENOENT — the `claude` to run is missing. Distinct from "ran and failed": unfixable here. */
  notFound?: boolean;
}

/** Injectable for tests — the real one is {@link defaultSpawner}. `graceMs` is how long `claude` may take to end after its SIGTERM. */
export type Spawner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv; graceMs?: number }
) => Promise<SpawnResult>;

/** What a program that handles SIGTERM and then exits reports: 128 + 15. */
export const SIGTERM_EXIT = 143;

/** Runs `claude`. SIGTERM first, so that a turn that is writing the renewed credential can finish the write. Stdin is closed: a prompt-less turn waits on it. */
export const defaultSpawner: Spawner = async (cmd, args, opts) => {
  const r = await runChild(cmd, args, { cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeout, graceMs: opts.graceMs ?? 3000, signal: 'SIGTERM', input: '' });
  if (r.code === 0) return { code: 0 };
  if (r.timedOut || r.code === SIGTERM_EXIT) return { code: null, error: 'claude timed out' };
  if ((r.error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { code: null, error: 'claude CLI not found', notFound: true };
  if (r.code !== null) return { code: r.code, error: `claude exited with code ${r.code}` };
  return { code: null, error: r.error?.message ?? `claude was ended by ${r.signal}` };
};

/** Which step renewed the token — reported so the log can say what it cost. */
export type RefreshStep = 'already-ok' | 'auth-status' | 'spawn-turn';

export type RefreshOutcome =
  | { ok: true; step: RefreshStep }
  | { ok: false; httpStatus: 409 | 502; error: string; cliMissing?: boolean };

export interface RefreshOptions {
  /** The `claude` both steps run (`claudeCommand`, config.ts). Required, so a caller that forgets it fails the typecheck. */
  command: string;
  spawner?: Spawner;
  cwd?: string;
  /** The login to renew; absent on a machine with no account to name, where the child gets this process's own environment. */
  folder?: LoginFolder | null;
  /**
   * Re-read the credential store: `true` once the stored token is usable.
   * Required, not defaulted, so this module never imports usage.ts back —
   * the dependency runs one way, and there is no import cycle to reason about.
   * The real probe is async (the keychain read); every call site awaits it.
   */
  probe: () => boolean | Promise<boolean>;
  /** How often to re-probe while a spawn runs. Tests shorten it. */
  probePollMs?: number;
}

/** What {@link shouldAutoRefresh} decides on. */
export interface AutoRefreshGate {
  inFlight: boolean;
  /** When the last attempt started; 0 = never attempted. */
  lastAttempt: number;
  /** Consecutive failures — resets on success. */
  failures: number;
  /** The CLI is missing on this host (Docker). Nothing here can ever work; stop trying. */
  disabled: boolean;
}

/**
 * How long to wait after `failures` consecutive failures. Pure. Doubling
 * matters because the common failure is *structural* (logged out, no CLI on
 * PATH under a launchd PATH, subscription lapsed) rather than transient, and
 * a fixed retry would spawn a process every minute forever against it.
 */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

/**
 * May an automatic refresh start? Pure, so the retry policy is testable
 * without spawning anything.
 */
export function shouldAutoRefresh(gate: AutoRefreshGate, now: number): boolean {
  if (gate.disabled || gate.inFlight) return false;
  if (gate.lastAttempt === 0) return true;
  return now - gate.lastAttempt >= backoffMs(gate.failures);
}

/**
 * Deliberately a *ref'd* timer. Unref'ing it looks tidier — a renewal poll
 * should not hold a process open — but it makes the poll unreliable: with no
 * other ref'd handle, Node exits the moment the last ref'd timer fires and the
 * pending poll never runs (it silently killed the test suite mid-run). The
 * server that calls this is held open by its HTTP listener regardless.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Run one spawn, but stop waiting the moment the credential store goes good.
 * Returns `'renewed'` for that, or the spawn's own result if it settles first.
 * The spawn is left to its own timeout — we simply stop caring about it.
 */
async function spawnWatching(
  start: () => Promise<SpawnResult>,
  probe: () => boolean | Promise<boolean>,
  pollMs: number
): Promise<SpawnResult | 'renewed'> {
  // Settled into a value rather than assigned to a captured `let`: the promise
  // itself carries the outcome, so there is no narrowing to fight and no window
  // where `done` is true but the result has not been written yet.
  const running: Promise<{ ok: true; result: SpawnResult } | { ok: false; error: unknown }> =
    start().then(
      (result) => ({ ok: true as const, result }),
      (error) => ({ ok: false as const, error })
    );
  let done = false;
  void running.then(() => { done = true; });
  while (!done) {
    if (await probe()) return 'renewed';
    // Races the spawn so a fast, well-behaved CLI costs no extra wait.
    await Promise.race([running, sleep(pollMs)]);
  }
  const outcome = await running;
  if (!outcome.ok) throw outcome.error;
  return outcome.result;
}

interface FolderState {
  inFlight: boolean;
  /** The `claude` processes running for it. One may outlive its flight: see {@link PROBE_POLL_MS}. */
  children: number;
  gate: AutoRefreshGate;
}

/** Per login folder, so one account's failing or slow renewal never holds another's back. */
const states = new Map<string, FolderState>();

function stateOf(folder: LoginFolder | null | undefined): FolderState {
  const key = folder?.dir ?? '';
  let s = states.get(key);
  if (!s) states.set(key, s = { inFlight: false, children: 0, gate: { inFlight: false, lastAttempt: 0, failures: 0, disabled: false } });
  return s;
}

/** Whether a renewal, or a `claude` one left running, may still write to the login in `dir`. */
export function renewalRunning(dir: string): boolean {
  const s = states.get(dir);
  return s !== undefined && (s.inFlight || s.children > 0);
}

/** The removal of an account that keeps renewals from starting; null without one. */
let hold: object | null = null;

/**
 * Let no renewal start, in any folder, until the returned function is called. For the removal of an account: signing its first folder out makes the second one
 * the account's, whose expired token would be renewed at once, and that could sign the account in again. One that runs already goes on:
 * {@link renewalRunning}.
 */
export function holdRenewals(): () => void {
  const mine = hold = {};
  return () => { if (hold === mine) hold = null; };
}

/**
 * Get the stored token renewed. Single-flight per folder: a second call while one runs
 * bounces with 409. Costs nothing when `claude auth status` suffices, and one
 * haiku turn when it doesn't.
 */
export async function runTokenRefresh(opts: RefreshOptions): Promise<RefreshOutcome> {
  if (hold) return { ok: false, httpStatus: 409, error: 'an account is being removed' };
  const state = stateOf(opts.folder);
  if (state.inFlight) return { ok: false, httpStatus: 409, error: 'refresh already running' };
  state.inFlight = true;
  const env = refreshEnv(opts.folder ? folderEnv(process.env, opts.folder.dir) : process.env);
  const spawner = opts.spawner || defaultSpawner;
  const cwd = opts.cwd || refreshCwd();
  const claude = async (args: string[], timeout: number): Promise<SpawnResult> => {
    state.children++;
    try { return await spawner(opts.command, args, { cwd, timeout, env }); } finally { state.children--; }
  };
  try {
    // Another cycle may have renewed it while we waited to be called.
    if (await opts.probe()) return { ok: true, step: 'already-ok' };
    fs.mkdirSync(cwd, { recursive: true });

    let lastError = '';
    let notFound = 0;
    const note = (r: SpawnResult) => {
      if (r.error) lastError = r.error;
      if (r.notFound) notFound++;
    };

    const pollMs = opts.probePollMs ?? PROBE_POLL_MS;

    // 1. Free path. A non-zero exit here is not fatal — step 2 still might work.
    const status = await spawnWatching(
      () => claude(['auth', 'status'], STATUS_TIMEOUT_MS),
      opts.probe,
      pollMs
    );
    if (status === 'renewed') return { ok: true, step: 'auth-status' };
    note(status);
    if (await opts.probe()) return { ok: true, step: 'auth-status' };

    // 2. Cheapest real turn.
    const turn = await spawnWatching(
      () => claude(['-p', 'ok', '--model', 'haiku'], TURN_TIMEOUT_MS),
      opts.probe,
      pollMs
    );
    if (turn === 'renewed') return { ok: true, step: 'spawn-turn' };
    note(turn);
    if (await opts.probe()) return { ok: true, step: 'spawn-turn' };

    return {
      ok: false,
      httpStatus: 502,
      error: lastError || 'claude ran but the stored token is still expired',
      // Only when BOTH steps hit ENOENT: one missing binary and one working
      // one would mean the CLI is there and something else failed.
      ...(notFound === 2 ? { cliMissing: true } : {})
    };
  } catch (e) {
    return { ok: false, httpStatus: 502, error: (e as Error).message };
  } finally {
    state.inFlight = false;
  }
}

/**
 * A copy of a folder's gate — for tests and for anything that wants to report state. The gate lives in this module for the life of the process rather than
 * with the caller so every call site shares one backoff: two poll paths both noticing the same expired token must not each spawn a CLI.
 */
export function autoRenewGate(folder?: LoginFolder | null): AutoRefreshGate {
  return { ...stateOf(folder).gate };
}

/** Tests only: every folder's gate as at boot. A renewal still running keeps its flight. */
export function resetAutoRenew(): void {
  for (const s of states.values()) s.gate = { inFlight: false, lastAttempt: 0, failures: 0, disabled: false };
}

export interface AutoRenewOptions {
  /** As {@link RefreshOptions.command}. */
  command: string;
  /** Re-read the credential store: `true` once the stored token is usable. */
  probe: () => boolean | Promise<boolean>;
  /** Injectable clock (tests). */
  now?: number;
  /** Injectable runner (tests). Defaults to {@link runTokenRefresh}. */
  run?: (o: RefreshOptions) => Promise<RefreshOutcome>;
  spawner?: Spawner;
  cwd?: string;
  /** As {@link RefreshOptions.folder}. */
  folder?: LoginFolder | null;
  /** Called once the token is usable again — e.g. to invalidate a usage cache. */
  onRenewed?: () => void;
}

/**
 * The automatic path: renew if the gate allows it, and record what happened.
 * Never throws and never rejects — it is called from a fetch cycle whose only
 * job is to fail open, so a renewal problem must degrade to "no bars", exactly
 * as before this existed.
 */
export async function autoRenew(opts: AutoRenewOptions): Promise<void> {
  if (hold) return; // before the gate: being held off is no attempt, so the next poll after it may try at once
  const now = opts.now ?? Date.now();
  const state = stateOf(opts.folder);
  if (!shouldAutoRefresh(state.gate, now)) return;
  state.gate = { ...state.gate, inFlight: true, lastAttempt: now };
  try {
    const run = opts.run || runTokenRefresh;
    const r = await run({ command: opts.command, probe: opts.probe, spawner: opts.spawner, cwd: opts.cwd, folder: opts.folder });
    if (r.ok) {
      state.gate = { ...state.gate, failures: 0 };
      opts.onRenewed?.();
    } else if (r.httpStatus !== 409) {
      // 409 means another call already holds the flight — losing that race is
      // not evidence that renewal is broken, so it must not extend the backoff.
      state.gate = {
        ...state.gate,
        failures: state.gate.failures + 1,
        disabled: state.gate.disabled || r.cliMissing === true
      };
    }
  } catch {
    state.gate = { ...state.gate, failures: state.gate.failures + 1 };
  } finally {
    state.gate = { ...state.gate, inFlight: false };
  }
}
