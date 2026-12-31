/**
 * usage.ts — account rate-limit usage (5-hour + weekly), the same numbers
 * Claude Code's `/usage` shows. These are NOT on disk: they're fetched live
 * from Anthropic's private OAuth usage endpoint using the CLI's stored token.
 *
 * Zero runtime deps (Node built-ins only): `https` for the request,
 * `child_process`/`fs` to read the OAuth token from the macOS keychain or the
 * `~/.claude/.credentials.json` fallback.
 *
 * Everything fails open: any missing token / network error / bad payload
 * yields `null`, so the dashboard never breaks when usage is unavailable.
 *
 * ⚠️ The endpoint is private/undocumented — a CLI-minted OAuth token used
 * outside its intended path. Anthropic may change it between CLI versions.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

import type { RateLimit, UsageLimits, UsageStatus } from '../../shared/types.js';
import { createPace, plainPace, type PaceStore } from './usage-pace.js';
import { createRecorder, deriveProfile, plainRecorder, rehydrate, type ProfileState, type UsageRecorder } from './usage-history.js';
import { resetLedgerRecorder } from './usage-ledger.js';
import { onUsageReading } from './usage-alerts.js';
import { getSettings } from './settings.js';
import { runChild, type ChildRunResult } from './child-run.js';
import { readReply } from './http-reply.js';
import { autoRenew, type AutoRenewOptions } from './token-refresh.js';
import { keychainService, type LoginFolder } from './account-folders.js';
import { claudeHome } from './paths.js';

/**
 * What a credential store said about its OAuth token. `signed-out` is separate from
 * `missing` because it is the one absent-bars cause the user can fix in one
 * command — the credential is there, its fields are just blank.
 */
export type StoredToken =
  | { state: 'ok'; token: string }
  | { state: 'expired' }
  | { state: 'signed-out' }
  | { state: 'missing' };

/** Outcome of looking for a token. `unread`: the keychain could not be asked and no other store had a usable token; `otherwise` is what those said. */
export type TokenState = StoredToken | { state: 'unread'; otherwise: Exclude<StoredToken, { state: 'ok' }> };

/** One keychain read: the item's text, no such item, or a read that failed and so says nothing about the login. */
export type KeychainRead = { state: 'item'; text: string } | { state: 'no-item' } | { state: 'unreadable' };

const USAGE_PATH = '/api/oauth/usage';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
/** `security`'s exit code for errSecItemNotFound (-25300), of which the shell sees the low byte. */
const KEYCHAIN_NO_ITEM = 44;
const CACHE_TTL_MS = 60_000;
/**
 * How long the last good reading is served without a newer one — through failed fetches (a 429, a timeout, a bad body), a fetch that hangs, or no fetch at
 * all — before the bars blank: ten missed polls, well inside the 5h
 * window's ~10 %/h step (#521). Token states are real states, not misses, and still blank at once; `unread` is the miss among them (#1015).
 */
export const STALE_MAX_MS = 10 * 60_000;
/**
 * How long an in-flight refresh may run before the next call is allowed to
 * abandon it and start its own. A whole cycle is bounded well under this
 * (≤3 credential reads at 5s each + one 5s request), so crossing it means the
 * cycle is stuck. The read and the request each end by themselves now
 * (`child-run.ts`, `http-reply.ts`); before they did, a cycle that never settled
 * pinned the single flight and froze `usageStatus` until restart.
 */
const REFRESH_STALL_MS = 45_000;
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Base URL for the usage endpoint. This is an Anthropic first-party API keyed to
 * the account's OAuth token, so it must always hit api.anthropic.com — NOT
 * `ANTHROPIC_BASE_URL`/`CLAUDE_CODE_API_BASE_URL`, which point model inference at
 * a proxy/gateway (Bedrock, Vertex, Ollama, LiteLLM) that has no /api/oauth/usage.
 * `CLAUDE_USAGE_BASE_URL` is a narrow escape hatch for tests only.
 */
function baseUrl(): string {
  return process.env.CLAUDE_USAGE_BASE_URL || 'https://api.anthropic.com';
}

/**
 * Read the OAuth access token. Tries `CLAUDE_CREDENTIALS_JSON` first (the
 * container path — a Linux container has no `security` binary to reach the
 * host Keychain, so the host reads it and passes the blob in via env; see
 * scripts/host-credentials.sh), then the macOS keychain, then the
 * `.credentials.json` fallback file. With a `folder`, the last two are that login's own, and the
 * env var, which can only be one login's, is read for the main one alone. Stores that disagree are
 * resolved by {@link pickTokenState}; a keychain that could not be asked makes any answer but `ok` an `unread` one.
 * NOTE: the first keychain read by this process triggers a macOS access
 * prompt ("… wants to use your confidential information") — approve once
 * with "Always Allow".
 *
 * Async, so a slow or prompting keychain never blocks the loop for the full
 * timeout (spec `2026-11-14-poll-path-probes-design.md` A2). Never rejects.
 */
export async function readToken(
  folder: LoginFolder | null = null, keychain: (service: string) => Promise<KeychainRead> = readKeychain
): Promise<TokenState> {
  const seen: StoredToken[] = [];

  // 0. Env var — the container-passthrough path (host Keychain isn't reachable
  // from inside a Linux container). Empty/unset is normal and falls through.
  if (process.env.CLAUDE_CREDENTIALS_JSON && (!folder || folder.main)) {
    const t = tokenFromCredsBlob(process.env.CLAUDE_CREDENTIALS_JSON);
    if (t.state === 'ok') return t;
    seen.push(t);
  }

  // 1. macOS keychain.
  const item = await keychain(folder ? keychainService(folder.dir) : KEYCHAIN_SERVICE);
  if (item.state === 'item') {
    const t = tokenFromCredsBlob(item.text);
    if (t.state === 'ok') return t;
    seen.push(t);
  }

  // 2. .credentials.json fallback.
  try {
    const raw = fs.readFileSync(path.join(folder?.dir ?? claudeHome(), '.credentials.json'), 'utf8');
    const t = tokenFromCredsBlob(raw);
    if (t.state === 'ok') return t;
    seen.push(t);
  } catch {
    /* no file — give up */
  }

  const best = pickTokenState(seen);
  return item.state === 'unreadable' && best.state !== 'ok' ? { state: 'unread', otherwise: best } : best;
}

/**
 * What a finished `security` says. No program (every host but a Mac; EACCES when a PATH folder may not be searched, as on WSL) and its own "not found" are
 * "no item"; a timeout, a locked keychain, a cancelled prompt and any code not listed are "unreadable", because a wrong guess there costs ten minutes of an
 * old reading and the other way round blanks a good one.
 */
export function judgeKeychain(r: ChildRunResult): KeychainRead {
  if (r.code === 0) return { state: 'item', text: r.stdout.trim() };
  const startError = (r.error as NodeJS.ErrnoException | null)?.code;
  const noProgram = startError === 'ENOENT' || startError === 'EACCES';
  return { state: noProgram || r.code === KEYCHAIN_NO_ITEM ? 'no-item' : 'unreadable' };
}

/** Reads one keychain item. Never rejects. */
async function readKeychain(service: string): Promise<KeychainRead> {
  let user: string;
  try { user = os.userInfo().username; } catch { return { state: 'no-item' }; }
  const r = await runChild('security', ['find-generic-password', '-a', user, '-w', '-s', service], { timeoutMs: REQUEST_TIMEOUT_MS, input: '' });
  return judgeKeychain(r);
}

/**
 * The keychain/file payload is JSON `{ claudeAiOauth: { accessToken, expiresAt, ... } }`.
 * Distinguishes a usable token from an expired one so the header can label why
 * the bars are absent (`usageStatus`). We never refresh creds ourselves: an
 * expired token hides the bars until `token-refresh.ts` has the CLI renew it.
 */
export function tokenFromCredsBlob(blob: string, now = Date.now()): StoredToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(blob);
  } catch {
    return { state: 'missing' };
  }
  const oauth = (parsed as { claudeAiOauth?: unknown })?.claudeAiOauth as
    | { accessToken?: unknown; expiresAt?: unknown }
    | undefined;
  const token = oauth && typeof oauth.accessToken === 'string' ? oauth.accessToken : null;
  if (token === null) return { state: 'missing' };
  // Before the expiry test, not after: `claude auth logout` blanks the token
  // *and* zeroes `expiresAt`, so an expiry-first read would call a logout
  // `expired` and fire a renewal turn at a credential with no refresh token.
  if (token.trim() === '') return { state: 'signed-out' };
  if (typeof oauth!.expiresAt === 'number' && oauth!.expiresAt <= now) return { state: 'expired' };
  return { state: 'ok', token };
}

/**
 * Resolve the states the credential stores returned into the one this process
 * reports. Priority: `ok` > `expired` > `signed-out` > `missing`. `expired`
 * outranks `signed-out` on purpose — an expired token in *any* store renews
 * itself with no user action, so a blank blob elsewhere must not suppress that.
 */
export function pickTokenState(seen: StoredToken[]): StoredToken {
  const rank = { ok: 3, expired: 2, 'signed-out': 1, missing: 0 } as const;
  let best: StoredToken = { state: 'missing' };
  for (const s of seen) if (rank[s.state] > rank[best.state]) best = s;
  return best;
}

/** What the client is told about a non-`ok` (or `ok`) token read. */
export function statusForToken(state: StoredToken['state']): UsageStatus {
  if (state === 'ok') return 'ok';
  if (state === 'expired') return 'token-expired';
  if (state === 'signed-out') return 'signed-out';
  return 'unavailable';
}

/** One window from the raw `rate_limits` payload → our RateLimit shape. */
function toRateLimit(win: unknown): RateLimit {
  const w = (win || {}) as { utilization?: unknown; resets_at?: unknown };
  return {
    utilization: typeof w.utilization === 'number' ? w.utilization : null,
    resetsAt: typeof w.resets_at === 'string' ? w.resets_at : null
  };
}

/**
 * Map the endpoint's JSON body to {@link UsageLimits}. Pure — no I/O — so it's
 * unit-testable with a fixture. The live endpoint returns the windows at the top
 * level (`{ five_hour, seven_day, … }`); we also accept a `{ rate_limits: {…} }`
 * wrapper defensively. Returns null when neither window is present.
 */
export function mapUsage(payload: unknown): UsageLimits | null {
  const root = (payload || {}) as { rate_limits?: unknown; five_hour?: unknown; seven_day?: unknown };
  const limits = (root.rate_limits || root) as { five_hour?: unknown; seven_day?: unknown };
  if (limits.five_hour == null && limits.seven_day == null) return null;
  return {
    fiveHour: toRateLimit(limits.five_hour),
    sevenDay: toRateLimit(limits.seven_day)
  };
}

/**
 * Request headers for the usage endpoint. The `claude-code/` User-Agent
 * matters: without one the endpoint routes to an aggressively rate-limited
 * bucket and answers persistent 429s (anthropics/claude-code#30930). The
 * version is a placeholder — the bucket keys off the product prefix.
 */
export function requestHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'User-Agent': 'claude-code/2.0 (claude-agents-dashboard)',
    'anthropic-beta': 'oauth-2025-04-20',
    'anthropic-version': '2023-06-01',
    'Content-Type': 'application/json'
  };
}

/**
 * GET the usage endpoint with the OAuth headers the CLI uses. Fails open to null, within `timeoutMs`. That is injectable so a test of the never-answering
 * endpoint does not wait out the real 5s.
 */
export async function fetchUsage(token: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<UsageLimits | null> {
  const url = new URL(USAGE_PATH, baseUrl());
  // The base URL may be http: the tests' local server, through CLAUDE_USAGE_BASE_URL.
  const client = url.protocol === 'http:' ? http : https;
  const req = client.request(url, { method: 'GET', headers: requestHeaders(token) });
  req.end();
  const reply = await readReply(req, timeoutMs);
  if (reply.failed || reply.status < 200 || reply.status >= 300) return null;
  try {
    return mapUsage(JSON.parse(reply.body));
  } catch {
    return null;
  }
}

// ── Cache: serve a synchronous snapshot; refresh in the background on TTL ──
/**
 * Whether an expired token may be renewed automatically. Set once at boot from
 * `USAGE_AUTO_REFRESH`; a kill switch rather than a feature flag, because the
 * renewal spawns a process and can spend one (haiku) turn.
 */
let autoRefreshEnabled = false;
/** The `claude` a renewal runs. {@link setUsageAutoRefresh} sets it together with the switch; until then nothing is renewed, so no program is named here. */
let renewCommand = '';

/**
 * Where a fetch cycle reads its token, renews an expired one, and hands each reading to the recorder. Production never changes it; a test swaps any of
 * them through {@link setUsageCycleDeps}, so no cycle under test reaches the real keychain (`security`), spawns a `claude` renewal turn, or writes the
 * history and ledger files — and a test can see what the recording branch fed each recorder.
 */
export interface UsageCycleDeps {
  readToken: (folder: LoginFolder | null) => TokenState | Promise<TokenState>;
  autoRenew: (opts: AutoRenewOptions) => Promise<void>;
  onUsageReading: typeof onUsageReading;
  resetLedgerRecorder: typeof resetLedgerRecorder;
  /** Absent in production, where a cycle feeds its own recorder and its own pace store. */
  recordTick?: UsageRecorder['recordTick'];
  setForecastProfile?: PaceStore['setForecastProfile'];
}
const DEFAULT_CYCLE_DEPS: UsageCycleDeps = {
  readToken, autoRenew, onUsageReading, resetLedgerRecorder
};
let cycleDeps: UsageCycleDeps = DEFAULT_CYCLE_DEPS;

/** Test seam: override the cycle's token source, renewer or recorders; `null` restores the real ones. */
export function setUsageCycleDeps(over: Partial<UsageCycleDeps> | null): void {
  cycleDeps = over ? { ...DEFAULT_CYCLE_DEPS, ...over } : DEFAULT_CYCLE_DEPS;
}

export interface UsageState {
  usage: UsageLimits | null;
  status: UsageStatus;
}

/** What {@link shouldRefresh} decides on: the in-flight cycle + the cache age. */
export interface RefreshGate {
  inFlight: boolean;
  startedAt: number;
  cachedAt: number;
}

/**
 * May a new fetch cycle start? Pure, so the stall rule is testable without a
 * network. An in-flight cycle holds the single flight until it is stalled —
 * past that, it is abandoned rather than trusted, which is the whole point:
 * `refreshing` must never be a permanent latch.
 */
export function shouldRefresh(gate: RefreshGate, now: number, force = false): boolean {
  if (gate.inFlight) return now - gate.startedAt >= REFRESH_STALL_MS;
  if (force) return true;
  return gate.cachedAt === 0 || now - gate.cachedAt > CACHE_TTL_MS;
}

export interface UsageReading extends UsageState {
  /** When `usage` was fetched; null without one. */
  readAtMs: number | null;
}

/** One login's limits: its token, its cache, its single flight. */
export interface UsageCycle {
  /** One fetch, unless the cache is fresh or one is running; the promise is for tests, callers read {@link state}. */
  refreshNow(force?: boolean): Promise<void>;
  /**
   * The last fetched value, at once; starts a refresh in the background when it is stale. `unavailable` until the first fetch lands, and once the last good
   * reading is past {@link STALE_MAX_MS}.
   */
  state(): UsageReading;
  /** What this login's recorder has learned about its week. */
  profile(): ProfileState;
  /** Test seam: forget the reading and any in-flight cycle, as at boot. */
  reset(): void;
}

/** A window whose reset time has passed is empty, whatever the last fetch said, and the next one starts only with the next message. */
function sinceReset(w: RateLimit, now: number): RateLimit {
  return w.resetsAt !== null && Date.parse(w.resetsAt) <= now ? { utilization: 0, resetsAt: null, ratePerHour: null, projectedExhaustAt: null } : w;
}

/**
 * The fetch cycle of one login, with its history in `dir`. `folder` null is a machine where no account can be named (a container with the credentials passed
 * in, a login without an identity): it reads where this server always read and records in the state folder itself. The token ledger is not a login's to write
 * — one walk serves them all (`account-usage.ts`).
 */
export function createUsageCycle({ folder, dir }: { folder: LoginFolder | null; dir?: string }): UsageCycle {
  const pace = folder ? createPace() : plainPace;
  const recorder = folder ? createRecorder(dir) : plainRecorder;
  if (folder) rehydrate(recorder, pace, dir);
  const recordTick: UsageRecorder['recordTick'] = s => (cycleDeps.recordTick ?? recorder.recordTick)(s);
  const setForecastProfile: PaceStore['setForecastProfile'] = p => (cycleDeps.setForecastProfile ?? pace.setForecastProfile)(p);
  let cached: UsageLimits | null = null;
  let cachedStatus: UsageStatus = 'unavailable';
  let cachedAt = 0;
  /** When a cycle last stored a fresh `ok` reading; bounds how long it may be served ({@link STALE_MAX_MS}). */
  let lastGoodAt = 0;
  let refreshing: Promise<void> | null = null;
  let refreshStartedAt = 0;
  let cycleSeq = 0;

  /** This cycle's state as the gate sees it. */
  function gateState(): RefreshGate {
    return { inFlight: refreshing !== null, startedAt: refreshStartedAt, cachedAt };
  }

  /** Whether the last good reading may still be served: the one place its age is judged, for a failed fetch and for every read alike. */
  function youngEnough(now: number): boolean {
    return now - lastGoodAt <= STALE_MAX_MS;
  }

  /**
   * What a cycle stores when the fetch itself missed: the last good reading while it is {@link youngEnough}, else `unavailable`. The kept
   * reading already carries its pace, so it is not fed to the pace store again.
   */
  function missed(): UsageState {
    return cachedStatus === 'ok' && youngEnough(Date.now())
      ? { usage: cached, status: 'ok' }
      : { usage: null, status: 'unavailable' };
  }

  /**
   * One fetch cycle: token → endpoint → cache. Single-flight via `refreshing`,
   * but the flight is *abandonable* — see {@link shouldRefresh}.
   */
  function refreshNow(force = false): Promise<void> {
    const now = Date.now();
    if (!shouldRefresh(gateState(), now, force)) return refreshing ?? Promise.resolve();
    const mine = ++cycleSeq;
    refreshStartedAt = now;
    const cycle = (async () => {
      let next: UsageState = { usage: null, status: 'unavailable' };
      let fresh = false;
      try {
        const read = await cycleDeps.readToken(folder);
        // Not knowing is a miss: it gets a failed fetch's grace, and only without a reading to keep does what the other stores said count.
        if (read.state === 'unread') {
          next = missed();
          if (next.status === 'ok') return;
        }
        const t = read.state === 'unread' ? read.otherwise : read;
        if (t.state !== 'ok') {
          next = { usage: null, status: statusForToken(t.state) };
          // A stored token only ever expires — and nothing renews it in a
          // desktop-only workflow, since only a real `claude` CLI process writes
          // the keychain item we read. So ask the CLI to, in the background.
          // This cycle still reports `token-expired`; a later poll picks up the
          // renewed token. `missing` and `signed-out` are deliberately excluded:
          // no spawn can conjure credentials that were never stored, and a
          // blanked-out one has no refresh token left to renew — both need a
          // login. Widening this gate spends a `claude -p` turn to learn that.
          if (t.state === 'expired' && autoRefreshEnabled) {
            void cycleDeps.autoRenew({
              command: renewCommand,
              folder,
              probe: async () => (await cycleDeps.readToken(folder)).state === 'ok',
              // Drop the TTL so the very next poll refetches, instead of serving
              // a known-stale `token-expired` for up to another CACHE_TTL_MS.
              onRenewed: () => { cachedAt = 0; }
            });
          }
          return;
        }
        const limits = await fetchUsage(t.token);
        // Record before pacing: the classifier ring the weekly active rate is
        // measured against must already include the interval ending now. The 5h
        // window is the sensor (its utilization is verified monotonic and moves
        // in ~10%/h steps, where the weekly crawls in ~1% ones).
        if (getSettings().recordUsageHistory) {
          try {
            if (limits && limits.fiveHour.utilization != null) {
              // The weekly reading rides along on the same line — one log, one
              // rotation policy, no join between two files written on different
              // grids. Omitted entirely when the endpoint reported no weekly
              // utilization: a window it did not report is not a window at 0%.
              const week = limits.sevenDay.utilization != null
                ? {
                    utilization: limits.sevenDay.utilization,
                    resetsAt: limits.sevenDay.resetsAt
                  }
                : undefined;
              recordTick({
                t: Date.now(),
                utilization: limits.fiveHour.utilization,
                resetsAt: limits.fiveHour.resetsAt,
                ...(week ? { week } : {})
              });
            }
            // Outside that `if`: a failed fetch (`limits === null`) is still a reading the detector must see as "no reading".
            cycleDeps.onUsageReading(limits, Date.now(), folder);
            setForecastProfile(deriveProfile(recorder.profileSnapshot()));
          } catch {
            /* recording must never break the usage fetch */
          }
        } else {
          // Retire the profile the moment recording is switched off, in the same
          // place the active-time source retires itself. Leaving the last-pushed
          // profile in place would shape the walk with learned weights while the
          // rate had already reverted to a raw *wall* slope — the double discount,
          // inverted, and a silently under-projected week.
          setForecastProfile(null);
          // The ledger's offsets go with it: kept, the first tick back on would read everything appended while off and book it as one abutting line.
          cycleDeps.resetLedgerRecorder();
        }
        // Feed the pace store one sample per window and attach burn rate +
        // projected exhaustion (null until enough history accumulates).
        next = {
          usage: limits
            ? {
                fiveHour: pace.recordAndPace('fiveHour', limits.fiveHour),
                sevenDay: pace.recordAndPace('sevenDay', limits.sevenDay)
              }
            : null,
          status: limits ? 'ok' : 'unavailable'
        };
        fresh = limits !== null;
        if (!limits) next = missed();
      } catch {
        // Fail open: this promise is often fire-and-forget (`void refreshNow()`),
        // so a rejection here would be unhandled and kill the process.
        next = missed();
      } finally {
        // Only the newest cycle owns the cache: one the gate already abandoned as
        // stalled must not clobber fresher state if it ever wakes up.
        if (mine === cycleSeq) {
          cached = next.usage;
          cachedStatus = next.status;
          cachedAt = Date.now();
          if (fresh) lastGoodAt = cachedAt;
        }
      }
    })();
    refreshing = cycle;
    // Released here rather than in the body's `finally`: a cycle with no usable
    // token settles synchronously, before `refreshing = cycle` above runs, and
    // clearing from inside would then leave a settled promise pinned in its place.
    const release = () => {
      if (refreshing === cycle) refreshing = null;
    };
    cycle.then(release, release);
    return cycle;
  }

  return {
    refreshNow,
    state() {
      const now = Date.now();
      if (shouldRefresh(gateState(), now)) void refreshNow();
      // Asked here too, not only when a fetch fails: with no poll for hours, or a fetch that hangs, no cycle has settled to blank it (#861).
      if (cachedStatus === 'ok' && !youngEnough(now)) return { usage: null, status: 'unavailable', readAtMs: null };
      const usage = cached && { fiveHour: sinceReset(cached.fiveHour, now), sevenDay: sinceReset(cached.sevenDay, now) };
      return { usage, status: cachedStatus, readAtMs: cached ? lastGoodAt : null };
    },
    profile: () => recorder.profileSnapshot(),
    reset() {
      cached = null;
      cachedStatus = 'unavailable';
      cachedAt = 0;
      lastGoodAt = 0;
      refreshing = null;
      refreshStartedAt = 0;
    }
  };
}

/**
 * Arm or disarm automatic token renewal (boot-time, from `USAGE_AUTO_REFRESH`).
 * Server-side rather than a per-device UI toggle for the same reason the usage
 * recorder is: the renewal runs inside the server's fetch cycle, and a browser
 * preference cannot gate a process spawn that happens whether or not anyone
 * has the page open. `command` is the `claude` that renews (`claudeCommand`, config.ts).
 */
export function setUsageAutoRefresh(on: boolean, command: string): void {
  autoRefreshEnabled = on;
  renewCommand = command;
}

/** The cycle of a machine where no account can be named; `account-usage.ts` has the others and says which one a reader gets. */
export const plainCycle = createUsageCycle({ folder: null });

/** {@link plainCycle}'s fetch, for tests. */
export const refreshNow = plainCycle.refreshNow;
/** Test seam: {@link plainCycle} as at boot. */
export const resetUsageCache = plainCycle.reset;

export function getCachedUsageState(): UsageState {
  const { usage, status } = plainCycle.state();
  return { usage, status };
}
