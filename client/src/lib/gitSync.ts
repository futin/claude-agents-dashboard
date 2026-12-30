/**
 * gitSync.ts — the rules behind Management › Git's Sync button (git-stats spec §9): which repos get one, the `POST /api/spawn` body it sends, what a
 * remembered run is doing now, and every string the button and its note show. Pure, so `test/git/git-sync-client.test.ts` drives it without React.
 */

import type { HealthResponse, RepoGitStats, Session, SessionsResponse, SpawnRequest } from '../../../shared/types';
import { LIMITS, type Settings } from './settings';
import { UNREADABLE_LAUNCH_REPLY } from './spawnResponse';
import { NAME_CAP } from './spawnOptions';
import { needsTokenText } from './writeRefusal';

export type OkRepo = Extract<RepoGitStats, { state: 'ok' }>;

/** The plugin's skill, by name: the client never imports plugin code. */
export const GIT_SYNC_PROMPT = '/claude-agents-dashboard:git-sync';
export const SYNC_RUNS_KEY = 'management.syncRuns';
/**
 * The server's `SCAN_CAPS.limit`, through the Settings slider's own copy of it: the gated sessions poll asks for every row it may, so a parked sync
 * rarely falls off the list. Pinned by `test/guards/client-server-caps.test.ts`.
 */
export const SYNC_SCAN_LIMIT = LIMITS.maxSessions.max;
/** A run nobody has seen for this long after launch is taken as over. */
export const SYNC_UNSEEN_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A run whose session row was never seen is taken as over this soon after launch: its launch most likely failed while no tab watched, and the server forgets
 * a failed launch after 5 min (`FAIL_TTL_MS`), so waiting the full day would hold a dead pill for 24h. Accepted limit: a launch whose answer was lost may
 * still be running then, unnamed, and Sync and the quick Pull and Push are offered beside it.
 */
export const SYNC_NEVER_SEEN_TTL_MS = 10 * 60 * 1000;

export const SYNC_NEEDS_TOKEN = needsTokenText('Sync');

/** One launched sync, remembered per device under its repo's toplevel. */
export interface SyncRun {
  /** Empty while no answer has named the session: the POST is out, or its answer was lost. It matches no row, so the run ends after `SYNC_NEVER_SEEN_TTL_MS`. */
  sessionId: string;
  dirName: string;
  /** `repo.name`, for the notes — not the session name. */
  name: string;
  launchedAtMs: number;
  /** Its session row has shown in a payload at least once; until then absence ends it after `SYNC_NEVER_SEEN_TTL_MS`, not the full day. */
  seen: boolean;
}

export type SyncRuns = Record<string, SyncRun>;

export type SyncPhase =
  | { kind: 'launching' }
  | { kind: 'running'; session: Session }
  | { kind: 'unseen' }
  | { kind: 'ended' }
  | { kind: 'failed'; error: string | null };

type SyncSettings = Pick<Settings, 'syncModel' | 'syncEffort'>;
/** The two launch fields the host decides, read off `/api/health`; either may be missing before it answers or on an older server. */
export type SyncHost = Partial<Pick<HealthResponse, 'syncPermissionMode' | 'remoteAnswer'>>;

/** git-sync refuses a repo it cannot read or one with no origin to sync against. */
export function canSync(repo: RepoGitStats): repo is OkRepo {
  return repo.state === 'ok' && repo.hasOrigin;
}

/**
 * Why Sync is off on a repo `canSync` accepts, null when it is not: the server's reason in words. Apart from `canSync`, which also decides whether the
 * split key with Pull and Push draws at all, and those two still work here. An older server sends no reason.
 */
export function syncOffText(repo: OkRepo): string | null {
  if (repo.syncBlocked === 'worktree') return "This pin is a git worktree. Sync runs only in the repo's main checkout.";
  if (repo.syncBlocked === 'unlisted') return "Sessions can't start from this pin, so Sync can't run here.";
  return null;
}

/** `git-sync <repo>`, made to pass the server's `NAME_RE` and `NAME_CAP`, which drop a bad name silently. */
export function syncSessionName(repoName: string): string {
  return `git-sync ${repoName.replace(/[^A-Za-z0-9 ._-]/g, '-')}`.slice(0, NAME_CAP);
}

/**
 * The launch body. Permission mode is the host's `SYNC_PERMISSION_MODE`, already clamped to its ceiling by the server; unknown, it is left out and the
 * server's own default applies. Remote control follows Remote answers, and is off until health says otherwise. Always one-shot: the run closes when done,
 * and a follow-up goes through Resume.
 */
export function syncRequest(repo: OkRepo, s: SyncSettings, host: SyncHost): SpawnRequest {
  const req: SpawnRequest = {
    project: repo.dirName,
    prompt: GIT_SYNC_PROMPT,
    name: syncSessionName(repo.name),
    remoteControl: host.remoteAnswer === true,
    oneShot: true,
  };
  if (host.syncPermissionMode) req.permissionMode = host.syncPermissionMode;
  if (s.syncModel) req.model = s.syncModel;
  if (s.syncEffort) req.effort = s.syncEffort;
  return req;
}

/**
 * What `run` is doing in `data`. A row that is not in the payload is not proof of an end: the scan caps its rows by recency, and a sync parked on its
 * question writes nothing, so absence only ends a run after `SYNC_UNSEEN_TTL_MS` — or `SYNC_NEVER_SEEN_TTL_MS` for a run whose row never showed.
 * Nor is an `incomplete` row whose process is still alive, in two cases, because forgetting the run would re-arm Sync beside a child still at work. One is an
 * API error: a server error's retry can land seconds later, and the row goes `idle` when it turns stale, which bounds the wait. The other is an open turn
 * (`turnOpen`): `verify` can run longer than the Active window without writing a record. That one lasts as long as the process does, so a child that hangs
 * keeps the key on "Syncing", which opens the chat, where Stop is for a child this server started. Once its row leaves the payload, the limits above apply.
 */
export function syncPhase(run: SyncRun, data: SessionsResponse | null, nowMs: number): SyncPhase {
  if (!data) return { kind: 'unseen' };
  const launch = data.launching?.find(l => l.sessionId === run.sessionId);
  if (launch) return launch.state === 'failed' ? { kind: 'failed', error: launch.error ?? null } : { kind: 'launching' };
  const row = data.sessions.find(s => s.id === run.sessionId);
  if (row) {
    const processAlive = !!row.stopState || !!row.processLive;
    const stillAtWork = row.status === 'incomplete' && processAlive && (!!row.apiError || !!row.turnOpen);
    return row.status === 'working' || row.status === 'question' || stillAtWork ? { kind: 'running', session: row } : { kind: 'ended' };
  }
  return nowMs - run.launchedAtMs < (run.seen ? SYNC_UNSEEN_TTL_MS : SYNC_NEVER_SEEN_TTL_MS) ? { kind: 'unseen' } : { kind: 'ended' };
}

export function runFor(runs: SyncRuns, repo: RepoGitStats): SyncRun | null {
  return repo.state === 'ok' ? runs[repo.toplevel] ?? null : null;
}

/** The stored map as it may come back from `localStorage`: anything malformed is dropped, never thrown. */
export function parseSyncRuns(raw: unknown): SyncRuns {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: SyncRuns = {};
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !v || typeof v !== 'object') continue;
    const r = v as Record<string, unknown>;
    if (typeof r.sessionId !== 'string' || typeof r.dirName !== 'string' || typeof r.name !== 'string') continue;
    if (typeof r.launchedAtMs !== 'number' || !Number.isFinite(r.launchedAtMs)) continue;
    out[key] = { sessionId: r.sessionId, dirName: r.dirName, name: r.name, launchedAtMs: r.launchedAtMs, seen: r.seen === true };
  }
  return out;
}

/**
 * The Sync key's disabled rule: a running sync's key stays live (it opens the chat), an idle one waits out any launch POST in flight, and launching or
 * unseen is always disabled. `blocked` is the split's own reason: no spawn on this host, a repo Sync is off for (`syncOffText`), or a quick op running on this repo. Its twin is
 * `quickMenu(...).sync.enabled`, which also disables a running repo's menu item while a POST is out — the one known disagreement, pinned in
 * `test/git/git-sync-client.test.ts`.
 */
export function syncKeyDisabled(phase: SyncPhase | null, s: { pending: boolean; blocked: boolean }): boolean {
  if (s.blocked) return true;
  if (phase?.kind === 'running') return false;
  const idle = phase === null || phase.kind === 'ended' || phase.kind === 'failed';
  return !idle || s.pending;
}

/** The label on the Git keys. A POST that is out and the live phases speak first; an idle key says the caller's own wording, else the verbs the repo needs, else plain `Sync`. */
export function syncKeyLabel(phase: SyncPhase | null, pending: boolean, opts: { verbs?: readonly string[]; label?: string } = {}): string {
  if (pending) return 'Starting…';
  // No "· open" suffix: the running key is already tinted and turning, which says it is live and clickable; the disabled states carry the ellipsis.
  if (phase?.kind === 'running') return 'Syncing';
  if (phase?.kind === 'launching' || phase?.kind === 'unseen') return 'Syncing…';
  if (opts.label) return opts.label;
  return opts.verbs && opts.verbs.length > 0 ? `Sync · ${opts.verbs.join(' + ')}` : 'Sync';
}

export function syncFailedText(name: string, error: string | null): string {
  return error ? `git-sync in ${name} failed to start: ${error}` : `git-sync in ${name} failed to start.`;
}

export function syncLaunchErrorText(name: string, error: string, mayHaveRun = false): string {
  // The sync may be running: "couldn't start" would invite a second one.
  if (error === UNREADABLE_LAUNCH_REPLY) return `Sync in ${name}: ${error}`;
  if (mayHaveRun) return `Sync in ${name}: ${error} It may be running — check Sessions before trying again.`;
  return `Sync in ${name} couldn't start: ${error}`;
}
