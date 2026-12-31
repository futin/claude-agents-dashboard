/**
 * settings.ts — the server-side half of the Settings page.
 *
 * Almost every knob the Settings page offers is per-device and lives in the
 * browser's localStorage: a phone showing 5 rows in the light theme while the
 * laptop shows 20 in the dark one is the point, not drift. Only settings that a
 * *separate process* has to agree on can live here. The hooks read two:
 *
 *   `idleSecs`   — how long you must be away from the keyboard before the
 *                  remote-answer hooks stop handing questions to the terminal
 *                  (one from a session this server started is offered here at
 *                  the desk too: it has no terminal).
 *   `answerSecs` — how long a question (or plan) then stays answerable in the
 *                  dashboard before the hook gives up and the terminal dialog
 *                  appears instead, or, in a session with none, the model is
 *                  told that nobody answered. The hooks' wait window.
 *
 * Plus `pinnedProjects` (#161): shared by every device, and read by the server
 * itself rather than a hook, so it cannot live in localStorage either. It has
 * its own routes (`/api/pins`, `/api/pins/order`) and stays out of the
 * `ServerSettings` payload.
 *
 * A web app can't set an environment variable inside Claude Code's process, so
 * the hooks read both off `GET /api/health` — a request they already make as
 * their reachability probe, before the idle check. Zero added latency, no new
 * hook round trip.
 *
 * Deliberately shaped like `remoteState.ts` (module cache, fail-open read,
 * `persisted` flag, `reset*` test seam) — this is the same kind of store with a
 * different payload.
 *
 * A file that is there but cannot be read right now (`EMFILE`) is not the same as no file (#949). A read then answers the defaults for that one call, with
 * `trustTailnet` off, since on would open what the file may have closed; a save throws {@link SettingsUnreadableError}, since it writes the whole file and
 * would put the defaults over everything else in it. A file that was read and does not parse is another matter: it gives the plain defaults, tailnet trusted,
 * also when its text still holds a `"trustTailnet": false`, and a save replaces it.
 *
 * The two hook numbers as a contract with the scripts: `docs/workflows/configuration.md` §Hook-side.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { signedInFolders } from './account-folders.js';
import { writeFileAtomic } from './atomic-write.js';
import { claudeHome, dashboardStateDir } from './paths.js';
import { readFault } from './read-fault.js';
import type {
  EnvOverride, GitFetchSecs, LaunchSurface, NoneMissing, NotifyEvent, NotifyPatch, NotifyPolicy, ServerSettings, ServerSettingsPatch, SuggestionSource, Unvalidated, UsageRecording
} from '../../shared/types.js';

/** Gitignored, at the repo root (or under `DASHBOARD_STATE_DIR`) — never inside `~/.claude` (read-only under Docker). */
export const SETTINGS_FILE = '.dashboard-settings.json';

/**
 * Matches the hooks' own fallback (`hook_idle_secs`, `scripts/hook-common.sh`), so an unreachable server behaves identically;
 * `test/hooks/hook-at-desk.test.ts` pins it.
 */
export const DEFAULT_IDLE_SECS = 60;
/** An hour of idle is already absurd; past that it's a typo, not an intent. */
export const MAX_IDLE_SECS = 3600;

/** Matches the hooks' `CLAUDE_DASHBOARD_ANSWER_TIMEOUT` fallback (`hook_answer_secs`, pinned by `test/hooks/hook-at-desk.test.ts`), and `pending.ts`. */
export const DEFAULT_ANSWER_SECS = 600;
/** Mirrors `MIN_TIMEOUT_MS` / `MAX_TIMEOUT_MS` in `pending.ts` — the same window. */
export const MIN_ANSWER_SECS = 5;
export const MAX_ANSWER_SECS = 1800;

/** The env vars whose presence in the hooks' environment beats what we store. */
const IDLE_ENV = 'CLAUDE_DASHBOARD_IDLE_SECS';
const ANSWER_ENV = 'CLAUDE_DASHBOARD_ANSWER_TIMEOUT';

/** Every switch off. Pushes are opt-in — nothing leaves the machine unasked. */
export const DEFAULT_NOTIFY: NotifyPolicy = {
  enabled: false,
  events: {
    question: false, stop: false, permission: false, plan: false, 'routine-failed': false, 'tick-capped': false, 'usage-limit': false,
    'usage-reset': false
  },
  requireRemoteAnswer: false,
  requireAfk: false,
  requireAutoMode: false
};

export const NOTIFY_EVENTS: readonly NotifyEvent[] = [
  'question', 'stop', 'permission', 'plan', 'routine-failed', 'tick-capped', 'usage-limit', 'usage-reset'
];

/** Off by default — recording makes the server poll Anthropic unattended. */
export const DEFAULT_RECORD_USAGE_HISTORY = false;

/** The fetch intervals the Settings card offers, in seconds; 0 is off. A literal on each side of the boundary, each pinned by a test, and the `GitFetchSecs` union ties them together at compile time. */
export const GIT_FETCH_SECS = [0, 30, 60, 120, 300, 600] as const satisfies readonly GitFetchSecs[];
type GitFetchSecsComplete = NoneMissing<Exclude<GitFetchSecs, (typeof GIT_FETCH_SECS)[number]>>;
/** Off by default — fetching makes the server talk to every pinned repo's remote unattended. */
export const DEFAULT_GIT_FETCH_SECS: GitFetchSecs = 0;
/** The launch form preselects the dashboard's own headless launch; the desktop app is opt-in. */
export const DEFAULT_LAUNCH_SURFACE: LaunchSurface = 'dashboard';
export const DEFAULT_SUGGESTION_SOURCE: SuggestionSource = 'echo';
/** On by default — the point of the switch is a phone on the tailnet that writes with nothing stored on it. */
export const DEFAULT_TRUST_TAILNET = true;

/** Cap on stored pins. The list is offered as rows in two UIs, not searched. */
export const MAX_PINNED_PROJECTS = 50;

/** The `encodeProjectDir` alphabet — a pin is a dir name, never a path. */
const PIN_RE = /^[A-Za-z0-9-]+$/;

interface Stored {
  idleSecs: number;
  answerSecs: number;
  notify: NotifyPolicy;
  recordUsageHistory: boolean;
  gitFetchSecs: GitFetchSecs;
  launchSurfaceDefault: LaunchSurface;
  suggestionSource: SuggestionSource;
  trustTailnet: boolean;
  /**
   * Encoded project dir names that stay listed past `LOOKBACK_HOURS` (#161).
   * This key rides in the same file as the rest of this store, it is not a
   * file of its own.
   */
  pinnedProjects: string[];
}

let cached: Stored | null = null;
let persisted = true;

/** A save was refused because the file could not be read, so what it holds besides the saved keys is unknown. The routes answer it with a 503. */
export class SettingsUnreadableError extends Error {
  constructor() {
    super('cannot read the settings file');
  }
}

/** Where the settings file lives: {@link dashboardStateDir}, whatever directory the server was started from. */
export function settingsPath(): string {
  return path.join(dashboardStateDir(), SETTINGS_FILE);
}

/** Coerce to a whole second count inside the allowed range, or null if unusable. */
export function clampIdleSecs(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_IDLE_SECS, Math.max(0, Math.round(n)));
}

/**
 * Same shape as `clampIdleSecs`, but the floor is 5s rather than 0: there is no
 * "skip it" value for a wait window — a zero-length wait is just the hook not
 * running, which is what turning the toggle off already means.
 */
export function clampAnswerSecs(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_ANSWER_SECS, Math.max(MIN_ANSWER_SECS, Math.round(n)));
}

/** The value itself when it is one of {@link GIT_FETCH_SECS}, else null — a stray 45 or "300" is refused, not rounded to a neighbour. */
export function parseGitFetchSecs(value: unknown): GitFetchSecs | null {
  return GIT_FETCH_SECS.find(secs => secs === value) ?? null;
}

/** The value itself when it is one of the two {@link LaunchSurface} literals, else null — a stray `42` or `"terminal"` is refused, not coerced. */
export function parseLaunchSurface(value: unknown): LaunchSurface | null {
  return value === 'dashboard' || value === 'desktop' ? value : null;
}

/** The value itself when it is one of the three {@link SuggestionSource} literals, else null — refused, not coerced. */
export function parseSuggestionSource(value: unknown): SuggestionSource | null {
  return value === 'off' || value === 'echo' || value === 'marker' ? value : null;
}

/** Keep only dir-name strings, deduped in first-seen order, at most {@link MAX_PINNED_PROJECTS}. */
export function clampPinned(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string' || !PIN_RE.test(v) || out.includes(v)) continue;
    out.push(v);
    if (out.length === MAX_PINNED_PROJECTS) break;
  }
  return out;
}

/**
 * Merge a partial notify patch over the current policy.
 *
 * Returns `null` when any present key is unusable — the caller turns that into a
 * 400 for the whole patch, because a half-applied save is the one outcome the UI
 * cannot report honestly. Absent keys keep their current value, so the UI can
 * send a single changed checkbox rather than the whole policy.
 */
export function mergeNotify(current: NotifyPolicy, patch: unknown): NotifyPolicy | null {
  if (!patch || typeof patch !== 'object') return null;
  const p = patch as Unvalidated<NotifyPatch>;
  const next: NotifyPolicy = { ...current, events: { ...current.events } };

  for (const key of ['enabled', 'requireRemoteAnswer', 'requireAfk', 'requireAutoMode'] as const) {
    if (p[key] === undefined) continue;
    if (typeof p[key] !== 'boolean') return null;
    next[key] = p[key] as boolean;
  }

  if (p.events !== undefined) {
    if (!p.events || typeof p.events !== 'object') return null;
    for (const [name, value] of Object.entries(p.events as Record<string, unknown>)) {
      if (!NOTIFY_EVENTS.includes(name as NotifyEvent)) return null;
      if (typeof value !== 'boolean') return null;
      next.events[name as NotifyEvent] = value;
    }
  }
  return next;
}

/**
 * A file saved before Schedules became Routines stores `schedule-failed`, and `mergeNotify` refuses a whole policy over one unknown key — every switch
 * would read as off. Carry that one key over to its new name.
 */
function renameLegacyEvents(notify: unknown): unknown {
  const events = (notify as { events?: unknown } | null)?.events;
  if (!events || typeof events !== 'object' || !('schedule-failed' in events)) return notify;
  const { 'schedule-failed': old, ...rest } = events as Record<string, unknown>;
  return { ...(notify as object), events: { 'routine-failed': old, ...rest } };
}

function defaults(): Stored {
  return {
    idleSecs: DEFAULT_IDLE_SECS,
    answerSecs: DEFAULT_ANSWER_SECS,
    notify: DEFAULT_NOTIFY,
    recordUsageHistory: DEFAULT_RECORD_USAGE_HISTORY,
    gitFetchSecs: DEFAULT_GIT_FETCH_SECS,
    launchSurfaceDefault: DEFAULT_LAUNCH_SURFACE,
    suggestionSource: DEFAULT_SUGGESTION_SOURCE,
    trustTailnet: DEFAULT_TRUST_TAILNET,
    pinnedProjects: []
  };
}

/** The stored values, each falling back independently to its default; null when the file could not be read. */
function readStored(): Stored | null {
  const fallback = defaults();
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      idleSecs: clampIdleSecs(raw.idleSecs) ?? fallback.idleSecs,
      answerSecs: clampAnswerSecs(raw.answerSecs) ?? fallback.answerSecs,
      notify: mergeNotify(DEFAULT_NOTIFY, renameLegacyEvents(raw.notify)) ?? DEFAULT_NOTIFY,
      recordUsageHistory:
        typeof raw.recordUsageHistory === 'boolean'
          ? raw.recordUsageHistory
          : fallback.recordUsageHistory,
      gitFetchSecs: parseGitFetchSecs(raw.gitFetchSecs) ?? DEFAULT_GIT_FETCH_SECS,
      launchSurfaceDefault: parseLaunchSurface(raw.launchSurfaceDefault) ?? DEFAULT_LAUNCH_SURFACE,
      suggestionSource: parseSuggestionSource(raw.suggestionSource) ?? DEFAULT_SUGGESTION_SOURCE,
      trustTailnet: typeof raw.trustTailnet === 'boolean' ? raw.trustTailnet : fallback.trustTailnet,
      pinnedProjects: clampPinned(raw.pinnedProjects)
    };
  } catch (e) {
    return readFault(e) === 'failed' ? null : fallback; // absent / malformed — fall back to the defaults
  }
}

/** The values, read from disk once; null while the file cannot be read, and the next call tries again. */
function load(): Stored | null {
  if (cached === null) cached = readStored();
  return cached;
}

/** The values to show or act on. While the file cannot be read: the defaults, the tailnet not trusted. */
function current(): Stored {
  return load() ?? { ...defaults(), trustTailnet: false };
}

/** The values a save builds on. Throws {@link SettingsUnreadableError} while the file cannot be read. */
function base(): Stored {
  const stored = load();
  if (stored === null) throw new SettingsUnreadableError();
  return stored;
}

function homeAsTilde(file: string, home: string): string {
  return file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file;
}

/**
 * Is an exported `CLAUDE_DASHBOARD_*` var going to beat what we store?
 *
 * The hooks resolve `${VAR:-<from health>}`, so a var set anywhere in Claude
 * Code's environment wins — and the user would change the number here and see
 * nothing happen. We can't read that process's environment, but the two
 * realistic sources are visible from here: the `env` block of a login folder's
 * `settings.json` (which the CLI injects into every hook), and this server's own
 * shell, which in practice comes from the same profile. Every signed-in folder is
 * asked, the main one first, because a second account's sessions read their own
 * file (#890); then the folder this server reads, for a machine whose Claude has
 * no login on disk. The first hit is the one named, so a file the other folders
 * link to is reported once, under the main folder.
 *
 * Detection only. The app never edits `settings.json` — the UI just names the file
 * so the fix is one line away. Read fresh each call, not cached: the point is to
 * stop warning the moment the user removes it.
 */
export function detectEnvOverride(name: string, homeDir?: string): EnvOverride | null {
  for (const dir of new Set([...signedInFolders(homeDir).map(f => f.dir), claudeHome(homeDir)])) {
    const file = path.join(dir, 'settings.json');
    try {
      const env = (JSON.parse(fs.readFileSync(file, 'utf8')) as { env?: Record<string, unknown> } | null)?.env;
      const value = env?.[name];
      if (value !== undefined && value !== null && String(value) !== '') {
        return { value: String(value), source: 'settings.json', path: homeAsTilde(file, homeDir || os.homedir()) };
      }
    } catch {
      /* absent / unreadable / malformed — nothing to warn about */
    }
  }
  const fromShell = process.env[name];
  if (fromShell) return { value: fromShell, source: 'environment' };
  return null;
}

/** `detectEnvOverride` for the idle threshold. */
export function detectIdleOverride(homeDir?: string): EnvOverride | null {
  return detectEnvOverride(IDLE_ENV, homeDir);
}

/** `detectEnvOverride` for the answer window. */
export function detectAnswerOverride(homeDir?: string): EnvOverride | null {
  return detectEnvOverride(ANSWER_ENV, homeDir);
}

/** Current settings. The values are resolved from disk once ({@link load}); overrides are live. */
export function getSettings(homeDir?: string): ServerSettings {
  const { pinnedProjects: _pins, ...values } = current();
  return {
    ...values,
    persisted,
    idleOverride: detectIdleOverride(homeDir),
    answerOverride: detectAnswerOverride(homeDir),
    // All three overwritten by the API layer (`settingsBody` in api.ts, for GET and
    // POST alike), which is where Config — and therefore NTFY_TOPIC, SHOW_USAGE and
    // the .env baseline — is available. This module never reads config.
    notifyAvailable: false,
    usageAvailable: false,
    staleEnvKeys: []
  };
}

/**
 * Whether usage is being recorded: the one place that asks both gates (`test/guards/recording-gate.test.ts`). `SHOW_USAGE` is the outer one and comes in as
 * a parameter, since this module never reads config.
 */
export function recordingState(showUsage: boolean): UsageRecording {
  return showUsage ? { recording: getSettings().recordUsageHistory } : { recording: false, usageOff: true };
}

/**
 * Apply a patch — either key, or both. Returns null when the body carries
 * nothing usable, which the handler turns into a 400: silently keeping the old
 * value would leave the UI showing a number the server never accepted. A key
 * that is *present but unusable* rejects the whole patch for the same reason —
 * a half-applied save is the one outcome the UI can't report honestly.
 * Throws {@link SettingsUnreadableError}, as the two pin writes do, when the file cannot be read.
 */
export function setSettings(patch: unknown): ServerSettings | null {
  const body = patch as Unvalidated<ServerSettingsPatch> | null;
  if (!body || typeof body !== 'object') return null;

  const next: Partial<Stored> = {};
  if (body.idleSecs !== undefined) {
    const idleSecs = clampIdleSecs(body.idleSecs);
    if (idleSecs === null) return null;
    next.idleSecs = idleSecs;
  }
  if (body.answerSecs !== undefined) {
    const answerSecs = clampAnswerSecs(body.answerSecs);
    if (answerSecs === null) return null;
    next.answerSecs = answerSecs;
  }
  if (body.notify !== undefined) {
    // Judged before the file is read, so a bad patch is refused as one while the file cannot be; merged over the stored policy below.
    const notify = mergeNotify(DEFAULT_NOTIFY, body.notify);
    if (notify === null) return null;
    next.notify = notify;
  }
  if (body.recordUsageHistory !== undefined) {
    if (typeof body.recordUsageHistory !== 'boolean') return null;
    next.recordUsageHistory = body.recordUsageHistory;
  }
  if (body.gitFetchSecs !== undefined) {
    const gitFetchSecs = parseGitFetchSecs(body.gitFetchSecs);
    if (gitFetchSecs === null) return null;
    next.gitFetchSecs = gitFetchSecs;
  }
  if (body.launchSurfaceDefault !== undefined) {
    const launchSurfaceDefault = parseLaunchSurface(body.launchSurfaceDefault);
    if (launchSurfaceDefault === null) return null;
    next.launchSurfaceDefault = launchSurfaceDefault;
  }
  if (body.suggestionSource !== undefined) {
    const suggestionSource = parseSuggestionSource(body.suggestionSource);
    if (suggestionSource === null) return null;
    next.suggestionSource = suggestionSource;
  }
  if (body.trustTailnet !== undefined) {
    if (typeof body.trustTailnet !== 'boolean') return null;
    next.trustTailnet = body.trustTailnet;
  }
  if (Object.keys(next).length === 0) return null;

  const stored = base();
  if (next.notify) next.notify = mergeNotify(stored.notify, body.notify) ?? stored.notify;
  cached = { ...stored, ...next };
  persist(cached);
  return getSettings();
}

/** The fetch interval alone, for the timer: no env-override probes, which `getSettings` runs on every call. */
export function getGitFetchSecs(): number {
  return current().gitFetchSecs;
}

function persist(values: Stored): void {
  try {
    writeFileAtomic(settingsPath(), JSON.stringify(values) + '\n');
    persisted = true;
  } catch {
    persisted = false; // read-only fs / container — the values still hold this run
  }
}

/** False when the last write of the settings file failed, so the settings and pins held now are gone at a restart. {@link getSettings} carries it too. */
export function settingsPersisted(): boolean {
  return persisted;
}

/** The pinned project dir names, in the user's order: pin order until {@link setPinOrder} rewrites it. */
export function getPinnedProjects(): string[] {
  return [...current().pinnedProjects];
}

/** {@link getPinnedProjects} for a caller that stores what it gets: null while the file cannot be read, when "no pins" would be a guess. */
export function readPinnedProjects(): string[] | null {
  const stored = load();
  return stored && [...stored.pinnedProjects];
}

/**
 * Pin or unpin one dir name and return the new list — or null when a new pin
 * would pass {@link MAX_PINNED_PROJECTS}, which the route answers with a 409.
 * Pinning a stored dir and unpinning an absent one are both no-ops, not errors.
 * The caller decides *which* dir names may be pinned; this only stores them.
 */
export function setPinned(dirName: string, pinned: boolean): string[] | null {
  const stored = base();
  const cur = stored.pinnedProjects;
  const has = cur.includes(dirName);
  if (pinned === has) return [...cur];
  if (pinned && cur.length >= MAX_PINNED_PROJECTS) return null;
  const next = pinned ? clampPinned([...cur, dirName]) : cur.filter(d => d !== dirName);
  cached = { ...stored, pinnedProjects: next };
  persist(cached);
  return [...next];
}

/**
 * Replace the stored pin order and return the new list — or null, storing nothing, unless `order` is an exact permutation of the stored pins. A tab that
 * missed a pin or an unpin elsewhere would otherwise drop or resurrect one by reordering; the route answers null with a 409. String equality only.
 */
export function setPinOrder(order: unknown): string[] | null {
  const stored = base();
  const cur = stored.pinnedProjects;
  if (!Array.isArray(order) || order.length !== cur.length) return null;
  const seen = new Set<string>();
  for (const d of order) {
    if (typeof d !== 'string' || !cur.includes(d) || seen.has(d)) return null;
    seen.add(d);
  }
  const next = [...order] as string[];
  cached = { ...stored, pinnedProjects: next };
  persist(cached);
  return [...next];
}

/** Test seam: forget the cached values so the next read re-resolves them. */
export function resetSettings(): void {
  cached = null;
  persisted = true;
}
