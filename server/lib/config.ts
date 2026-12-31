/**
 * config.ts — zero-dependency config loader.
 * Precedence: process.env > .env file > defaults.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { PermissionMode } from '../../shared/types.js';

export interface Config {
  port: number;
  /** Vite dev-server port (the `pnpm dev` UI). Only vite.config.ts reads it. */
  webPort: number;
  maxSessions: number;
  activeWindowMin: number;
  lookbackHours: number;
  showUsage: boolean;
  /**
   * Renew an expired OAuth token automatically by asking the CLI to (see
   * server/lib/token-refresh.ts). A kill switch, not a feature flag: renewal
   * spawns `claude` and may spend one haiku turn, so a host that wants neither
   * sets `USAGE_AUTO_REFRESH=false` and gets the old "token expired" hint back.
   */
  usageAutoRefresh: boolean;
  skipProcScan: boolean;
  /** How many generated analytics reports the Analytics tab shows (newest-first). */
  analyticsKeep: number;
  /** Feature toggle for the Analytics section. */
  showAnalytics: boolean;
  /** Feature toggle for remote answers (kill switch for the session write paths). Off → the wait endpoint 404s. */
  remoteAnswer: boolean;
  /**
   * Optional pass for every write route, from any address. Empty (default): only this machine and, while `trustTailnet` is on, the tailnet can
   * write; a LAN client is read-only. See docs/subsystems/remote-access.md.
   */
  answerToken: string;
  /**
   * ntfy topic for push notifications. Empty (default) disables pushes outright,
   * the same way `REMOTE_ANSWER=false` disables remote answers. Kept in `.env`
   * and never returned by an endpoint: ntfy topics are unauthenticated, so the
   * string is both the address and the credential.
   */
  ntfyTopic: string;
  /** Base URL of the ntfy server. Override for a self-hosted instance. */
  ntfyServer: string;
  /**
   * How a phone reaches this dashboard, used for the notification's tap-through
   * link. Cannot be inferred: a push is not triggered by a browser request, so
   * there is no Host header to read. Set it to the tailnet hostname.
   *
   * Empty when unset, and deliberately so. This used to fall back to
   * `http://localhost:<port>` "so the link at least works at the desk", but a
   * push exists to reach the device you are *not* sitting at, and the fallback
   * made two guards unreachable: `clickUrl` could never omit the Click header,
   * and `sendTest` could never warn that taps would go nowhere — it reported the
   * synthesized localhost URL as though someone had configured it. An absent
   * value must stay distinguishable from a chosen one.
   */
  publicUrl: string;
  /**
   * ntfy topic for the **desk** channel — the one a browser on this machine is
   * subscribed to. Empty (default) means every push goes to `ntfyTopic` exactly
   * as before; there is no separate on/off flag, the same "unset means off" rule
   * `ntfyTopic` itself uses.
   *
   * Same credential warning as `ntfyTopic`: unauthenticated, so the string is
   * both the address and the credential, and no endpoint ever returns it.
   */
  ntfyTopicDesk: string;
  /**
   * How a browser **on this machine** reaches this server, used for the desk
   * push's tap-through — which points at `/api/dismiss` and does nothing but
   * close the tab it opened in (see `notify.ts` `deskClickUrl`).
   *
   * Unlike `publicUrl` this *is* defaulted (`http://localhost:<port>`), and the
   * difference is deliberate: an absent `publicUrl` has to stay distinguishable
   * from a chosen one, because `clickUrl` drops the header without it and
   * `sendTest` warns about it. A desk URL is by construction "this machine", so
   * there is nothing to distinguish — a synthesized default is simply right.
   *
   * The default is right in dev too: `/api/dismiss` is an API route, so `port`
   * serves it whether or not Vite is running the UI on `webPort`. (It needed a
   * dev override while the desk push deep-linked into the dashboard *page*;
   * that link is gone — tapping a desk push only dismisses.)
   */
  localUrl: string;
  /**
   * Where the backlog-manager board is served, for the `tick-capped` push's tap-through (the board is where a plan awaiting review is approved). Empty
   * (the default) sends that tap to this dashboard's Routines view instead. Not defaulted, for the reason `publicUrl` is not: absent must stay
   * distinguishable from chosen.
   */
  backlogBoardUrl: string;
  /**
   * Path to a GGML whisper model. Empty (the default) disables dictation
   * outright, the same way an empty `NTFY_TOPIC` disables pushes — one
   * "unset means off" rule rather than a separate boolean.
   */
  whisperModel: string;
  /** whisper.cpp CLI. Override for a non-PATH install. */
  whisperBin: string;
  /** ffmpeg, used to make whisper-readable 16kHz mono WAV from browser audio. */
  ffmpegBin: string;
  /**
   * The `claude` CLI to spawn for a new headless session. Empty (the default)
   * disables the whole spawn-a-session feature outright — the same "unset
   * means off" rule `NTFY_TOPIC` and `WHISPER_MODEL` already use, rather than
   * a separate boolean. Signing in and renewing a login read it through
   * {@link claudeCommand}, where empty means the one on `PATH`.
   */
  claudeBin: string;
  /**
   * The permission mode ceiling every spawn request is clamped to
   * (`clampPermission` in `server/lib/spawn.ts`), no matter what the launch
   * form asks for. Validated by `toPermissionMode` at load time — this is
   * the one knob that bounds the spawn feature's blast radius, so an
   * unrecognized value is never silently accepted; it warns and falls back
   * to `'auto'` instead.
   */
  spawnMaxPermission: PermissionMode;
  /**
   * The permission mode the Git Sync button launches with (`SYNC_PERMISSION_MODE`, default `'auto'`). The button has no launch sheet, so this is the
   * whole choice; `/api/health` publishes it clamped to `spawnMaxPermission`, never above.
   */
  syncPermissionMode: PermissionMode;
  /**
   * Stamp dashboard-launched `claude` children — spawns and routine runs — with this tool's own entrypoint label (`SPAWN_OWN_ENTRYPOINT=true`) instead
   * of the default `sdk-cli`. Off by default: an unsupported workaround for anthropics/claude-code#97074, see `entrypoint.ts`.
   */
  spawnOwnEntrypoint: boolean;
  /**
   * Extra `Host` names the server answers to (`ALLOWED_HOSTS`, comma-separated: exact names, `.suffix` rules, or `*` for any). Loopback, IP literals,
   * single-label names and `.localhost`/`.local`/`.ts.net` are always allowed — this is for public tunnels. See `lib/request-guard.ts`. A name only
   * `*` admits never earns loopback trust (`resolvePeer`, `lib/origin.ts`).
   */
  allowedHosts: string[];
  /** Routine job files (`ROUTINES_DIR`), as written — `~` is expanded by `routineDirs`, not here. `''` = unset: `routineDirs` puts them under the state root. */
  routinesDir: string;
  /** Machine name override (`ROUTINE_MACHINE`: `mac` or `wsl`). Empty = detect; any other value is reported by `machineName`, not coerced. */
  routineMachine: string;
  /** Opt this server in to owning the OS jobs, `pins.json` and the lock sweep (`ROUTINES_OWNER=true`). Off by default: only one server per machine may. */
  routinesOwner: boolean;
  /** Test and verification seam (`ROUTINES_STATE_ROOT`) moving the whole machine-local state folder; empty = `~/.claude/routines`. Undocumented on purpose. */
  routinesStateRoot: string;
}

export const DEFAULTS = {
  PORT: 4173,
  WEB_PORT: 5174,
  MAX_SESSIONS: 5,
  ACTIVE_WINDOW_MIN: 5,
  LOOKBACK_HOURS: 48,
  SHOW_USAGE: true,
  USAGE_AUTO_REFRESH: true,
  ANALYTICS_KEEP: 5,
  SHOW_ANALYTICS: true,
  REMOTE_ANSWER: true,
  ANSWER_TOKEN: '',
  NTFY_TOPIC: '',
  NTFY_SERVER: 'https://ntfy.sh',
  DASHBOARD_PUBLIC_URL: '',
  NTFY_TOPIC_DESK: '',
  // Port-derived, so the real default is applied in `loadConfig` — this literal
  // is flat and cannot see `port`.
  DASHBOARD_LOCAL_URL: '',
  BACKLOG_BOARD_URL: '',
  WHISPER_MODEL: '',
  WHISPER_BIN: 'whisper-cli',
  FFMPEG_BIN: 'ffmpeg',
  CLAUDE_BIN: '',
  SPAWN_MAX_PERMISSION: 'auto',
  SYNC_PERMISSION_MODE: 'auto',
  SPAWN_OWN_ENTRYPOINT: false,
  ALLOWED_HOSTS: '',
  ROUTINES_DIR: '',
  ROUTINE_MACHINE: '',
  ROUTINES_OWNER: false,
  ROUTINES_STATE_ROOT: ''
} as const;

/**
 * Parse a .env file body into a flat key/value object. Tolerant, minimal. Inline comments follow dotenv: a quoted value is taken
 * whole up to its closing quote and anything after it dropped; an unquoted one is cut at the first `#` with whitespace before it,
 * so `KEY=abc#def` keeps its `#` (generated tokens, URL fragments).
 */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof text !== 'string') return out;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const raw = line.slice(eq + 1);
    const val = raw.trim();
    const quote = val[0];
    const close = quote === '"' || quote === "'" ? val.indexOf(quote, 1) : -1;
    if (close > 0) {
      out[key] = val.slice(1, close);
    } else {
      const hash = raw.search(/\s#/);
      out[key] = (hash === -1 ? raw : raw.slice(0, hash)).trim();
    }
  }
  return out;
}

/** Coerce to a positive integer, or fall back. */
export function toPosInt(value: unknown, fallback: number): number {
  const n = Number.parseInt(value as string, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Coerce to a boolean. Accepts false/0/no/off (case-insensitive); else fallback. */
export function toBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  const s = String(value).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return fallback;
}

/** The exact literal set of `PermissionMode` — mirrors `PERMISSION_MODES` in `server/lib/spawn.ts`. */
function isPermissionMode(s: string): s is PermissionMode {
  return s === 'plan' || s === 'acceptEdits' || s === 'auto' || s === 'bypassPermissions';
}

/**
 * Coerce to a `PermissionMode`. Unlike `toPosInt`/`toBool`, a present but
 * unrecognized value doesn't fail silently: this field is the ceiling that
 * bounds the whole spawn feature's blast radius (`clampPermission` in
 * `server/lib/spawn.ts`), so a typo that silently raises it — e.g.
 * `SPAWN_MAX_PERMISSION=Plan` (capital P) falling open to `'auto'` — must be
 * visible in the log rather than a silent, invisibly-widened ceiling. An
 * absent or explicitly empty value is the normal "unset" case, though, and
 * stays silent, the same "empty means default" rule every other optional
 * value in this file follows.
 */
export function toPermissionMode(value: unknown, fallback: PermissionMode, key = 'SPAWN_MAX_PERMISSION'): PermissionMode {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s === '') return fallback;
  if (isPermissionMode(s)) return s;
  console.warn(
    `[dashboard] ${key}="${s}" is not a recognized permission mode ` +
    `(plan, acceptEdits, auto, bypassPermissions) — falling back to "${fallback}".`
  );
  return fallback;
}

/**
 * True inside a Docker container (standard `/.dockerenv` marker file). The
 * process-liveness gate (`scan.ts` `liveCwds`) shells out to `lsof`/`ps` to
 * find running `claude` processes — but a containerized dashboard only sees
 * its own container's process namespace, never the host's. Since the whole
 * point of that gate is watching for the host session's CLI process, it can
 * never see anything there and would force every session to `idle`. So
 * containerized runs default the gate off (same as "probe unavailable").
 */
export function isDockerContainer(marker = '/.dockerenv'): boolean {
  try {
    return fs.existsSync(marker);
  } catch {
    return false;
  }
}

/**
 * What the last {@link loadConfig} read, so {@link staleEnvKeys} can tell an
 * edited `.env` from the values this process is actually running on.
 *
 * Module state rather than a field on `Config`: staleness is not a property of
 * the snapshot, it is a comparison between the snapshot and the disk *now*, and
 * the answer changes without the snapshot changing.
 */
let envAtLoad: { path: string; values: Record<string, string> } | null = null;

/** Read and parse a .env, treating an unreadable file as an empty one. */
function readEnvFile(envPath: string): Record<string, string> {
  try {
    return parseEnv(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return {}; /* no .env — fine */
  }
}

/**
 * Env keys whose value in the `.env` file now differs from what this process
 * loaded at startup — **names only, never values**. `NTFY_TOPIC`,
 * `NTFY_TOPIC_DESK` and `ANSWER_TOKEN` are credentials, and this list is served
 * over the API.
 *
 * Config is read once, at startup. Editing `.env` and not restarting therefore
 * leaves the process running on values nobody can see any more — and the failure
 * is silent in the worst possible way: on 2026-09-04 a desk push was published,
 * accepted by ntfy with a 2xx, and reported "sent" by the test button, to the
 * topic `.env` held *before* it was edited. Nothing was subscribed there. The
 * banner that arrived was Claude Code's own notification, which looks identical.
 * See `docs/subsystems/push-notify.md`.
 *
 * Keys pinned in `process.env` are skipped: those beat the file whatever it says,
 * so a restart would not change them and naming them would be false advice.
 * Comment and whitespace edits are invisible here — `parseEnv` drops them — so
 * this reports a changed *setting*, not a touched file.
 *
 * Empty when nothing has changed, and also when `loadConfig` was never called
 * (a test double, or a `Config` built by hand): with no baseline there is
 * nothing to compare against and claiming staleness would be a guess.
 */
export function staleEnvKeys(): string[] {
  if (!envAtLoad) return [];
  const now = readEnvFile(envAtLoad.path);
  const keys = new Set([...Object.keys(envAtLoad.values), ...Object.keys(now)]);
  return [...keys]
    .filter(key => process.env[key] === undefined && now[key] !== envAtLoad!.values[key])
    .sort();
}

/**
 * Test seam: forget the baseline. The suites load configs from tmpdirs that are
 * gone by the time the next one asks — a dangling baseline would report every
 * key as changed.
 */
export function resetEnvBaseline(): void {
  envAtLoad = null;
}

/**
 * The startup line for `ALLOWED_HOSTS=*`, or null when no entry is `*`. `*` switches the Host guard off, so every read route is open to a page that
 * rebinds its own name at 127.0.0.1; writes stay gated, because a loopback request under a name only `*` admitted never resolves `local` (#562).
 */
export function allowedHostsWarning(hosts: readonly string[]): string | null {
  if (!hosts.some(h => h.trim() === '*')) return null;
  return 'ALLOWED_HOSTS=* — every read route is open to any site in this browser (DNS rebinding); loopback writes under an unlisted name need '
    + 'ANSWER_TOKEN. Prefer a .suffix rule (e.g. .ngrok.app).';
}

/**
 * The `claude` that signs an account in and renews a login: the configured one, else the one on `PATH`. An empty `CLAUDE_BIN` switches off launching
 * sessions, and only that, so launches read `claudeBin` itself.
 */
export function claudeCommand(config: Pick<Config, 'claudeBin'>): string {
  return config.claudeBin || 'claude';
}

/**
 * Load config from an optional .env file (defaults to <cwd>/.env), overlaid by
 * process.env, over hard defaults.
 *
 * Records what it read, so {@link staleEnvKeys} can answer "is this process
 * still running the file's values?" later.
 */
export function loadConfig(options: { envPath?: string } = {}): Config {
  const envPath = options.envPath || path.join(process.cwd(), '.env');
  const fileEnv = readEnvFile(envPath);
  envAtLoad = { path: envPath, values: fileEnv };

  const src = (key: string): string | undefined =>
    (process.env[key] !== undefined ? process.env[key] : fileEnv[key]);

  return {
    port: toPosInt(src('PORT'), DEFAULTS.PORT),
    webPort: toPosInt(src('WEB_PORT'), DEFAULTS.WEB_PORT),
    maxSessions: toPosInt(src('MAX_SESSIONS'), DEFAULTS.MAX_SESSIONS),
    activeWindowMin: toPosInt(src('ACTIVE_WINDOW_MIN'), DEFAULTS.ACTIVE_WINDOW_MIN),
    lookbackHours: toPosInt(src('LOOKBACK_HOURS'), DEFAULTS.LOOKBACK_HOURS),
    showUsage: toBool(src('SHOW_USAGE'), DEFAULTS.SHOW_USAGE),
    usageAutoRefresh: toBool(src('USAGE_AUTO_REFRESH'), DEFAULTS.USAGE_AUTO_REFRESH),
    skipProcScan: toBool(src('SKIP_PROC_SCAN'), isDockerContainer()),
    analyticsKeep: toPosInt(src('ANALYTICS_KEEP'), DEFAULTS.ANALYTICS_KEEP),
    showAnalytics: toBool(src('SHOW_ANALYTICS'), DEFAULTS.SHOW_ANALYTICS),
    remoteAnswer: toBool(src('REMOTE_ANSWER'), DEFAULTS.REMOTE_ANSWER),
    answerToken: (src('ANSWER_TOKEN') || DEFAULTS.ANSWER_TOKEN).trim(),
    ntfyTopic: (src('NTFY_TOPIC') || DEFAULTS.NTFY_TOPIC).trim(),
    ntfyServer: (src('NTFY_SERVER') || DEFAULTS.NTFY_SERVER).trim().replace(/\/+$/, ''),
    // Empty when unset — deliberately NOT defaulted to localhost. See the field's
    // doc comment: a synthesized default is indistinguishable from a real one.
    publicUrl: (src('DASHBOARD_PUBLIC_URL') || DEFAULTS.DASHBOARD_PUBLIC_URL).trim().replace(/\/+$/, ''),
    ntfyTopicDesk: (src('NTFY_TOPIC_DESK') || DEFAULTS.NTFY_TOPIC_DESK).trim(),
    localUrl: (src('DASHBOARD_LOCAL_URL') || `http://localhost:${toPosInt(src('PORT'), DEFAULTS.PORT)}`)
      .trim().replace(/\/+$/, ''),
    backlogBoardUrl: (src('BACKLOG_BOARD_URL') || DEFAULTS.BACKLOG_BOARD_URL).trim().replace(/\/+$/, ''),
    whisperModel: (src('WHISPER_MODEL') || DEFAULTS.WHISPER_MODEL).trim(),
    whisperBin: (src('WHISPER_BIN') || DEFAULTS.WHISPER_BIN).trim(),
    ffmpegBin: (src('FFMPEG_BIN') || DEFAULTS.FFMPEG_BIN).trim(),
    claudeBin: (src('CLAUDE_BIN') || DEFAULTS.CLAUDE_BIN).trim(),
    spawnMaxPermission: toPermissionMode(src('SPAWN_MAX_PERMISSION'), DEFAULTS.SPAWN_MAX_PERMISSION),
    syncPermissionMode: toPermissionMode(src('SYNC_PERMISSION_MODE'), DEFAULTS.SYNC_PERMISSION_MODE, 'SYNC_PERMISSION_MODE'),
    spawnOwnEntrypoint: toBool(src('SPAWN_OWN_ENTRYPOINT'), DEFAULTS.SPAWN_OWN_ENTRYPOINT),
    allowedHosts: (src('ALLOWED_HOSTS') || DEFAULTS.ALLOWED_HOSTS).split(',').map(h => h.trim()).filter(Boolean),
    // Each also reads its name from before Schedules became Routines (`SCHEDULES_DIR`, …), so an `.env` written then keeps working.
    routinesDir: (src('ROUTINES_DIR') || src('SCHEDULES_DIR') || DEFAULTS.ROUTINES_DIR).trim(),
    routineMachine: (src('ROUTINE_MACHINE') || src('SCHEDULE_MACHINE') || DEFAULTS.ROUTINE_MACHINE).trim(),
    routinesOwner: toBool(src('ROUTINES_OWNER') || src('SCHEDULES_OWNER'), DEFAULTS.ROUTINES_OWNER),
    routinesStateRoot: (src('ROUTINES_STATE_ROOT') || src('SCHEDULES_STATE_ROOT') || DEFAULTS.ROUTINES_STATE_ROOT).trim()
  };
}
