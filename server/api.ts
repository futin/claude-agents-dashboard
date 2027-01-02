/**
 * api.ts — the `/api/sessions` endpoints. `serveSessions` writes the ranked
 * snapshot; `serveSessionDetail` writes one session's subagent activity. Both
 * fall back to a safe empty payload if the scan throws.
 */

import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import nodePath from 'node:path';

import type { HubHandler } from 'lookout-widgets';

import { launchRowIds, projectsRoot } from './lib/scan.js';
import { scanSnapshot, sessionStatus, sharedProcProbe } from './lib/scan-snapshot.js';
import { resolveTranscript, sharedListing } from './lib/transcript-listing.js';
import { readSessionAnalyticsLog } from './lib/sessionAnalyticsLog.js';
import { ownItems } from './lib/account-links.js';
import { cancelSignIn, signInState, startSignIn } from './lib/account-login.js';
import { machineAccounts, rowAccounts } from './lib/account-of.js';
import { removable, removeAccount } from './lib/account-remove.js';
import { patchAccount, setDefaultAccount } from './lib/account-store.js';
import { desktopAccountUuids, desktopStoreIds, desktopStoreReady, transcriptLookup } from './lib/archived.js';
import { lastSessionPermissionMode } from './lib/transcript.js';
import { SAFE_SESSION_ID_RE as ID_RE } from './lib/session-id.js';
import { buildSessionRowAsync } from './lib/session-row.js';
import { resumeLaunchModes } from './lib/resume-modes.js';
import { buildSessionDetail } from './lib/session-detail.js';
import { readSessionRegistry } from './lib/session-registry.js';
import { readSessionSpendAsync } from './lib/session-spend.js';
import { accountProfile, accountTokens, accountUsage, defaultAccount, defaultProfile, defaultUsage, servedUsageDir, refreshAccount } from './lib/account-usage.js';
import { isRefreshSession } from './lib/token-refresh.js';
import { readAccountProfile } from './lib/account.js';
import { RATES_HISTORY_BYTES, readRecentSamples, readSamplesSince } from './lib/usage-history.js';
import { buildUsageHistory } from './lib/usage-history-series.js';
import { ledgerStartMs, readLedgerSince } from './lib/usage-ledger.js';
import { BASELINE_MS, joinIntervals, separationBands } from './lib/usage-rate.js';
import { localOffsetMinutes } from './lib/usage-forecast.js';
import { blankUsageProfile, emptyHistory, emptyRates, shapeUsageProfile, shapeUsageRates } from './lib/usage-shape.js';
import {
  encodeProjectDir, listOlderProjects, listPinRows, listRecentProjects, pinResolveOptions, pinWarmsReady, readGlobalScope, readProjectScope, readServableFile,
  resolveProject, servablePathsFor
} from './lib/management.js';
import type { ProjectsOptions } from './lib/management.js';
import { readReadyPinRows, readyStoredPinOptions } from './lib/pin-rows.js';
import { claudeHome } from './lib/paths.js';
import { listReports, reviewStatus } from './lib/analytics.js';
import {
  CHAT_PAGE_MESSAGES, DEFAULT_CAPS, NO_CAPS, readChatAfter, readChatBefore, readChatTail
} from './lib/chat.js';
import {
  answer as answerPending, cancel as cancelPending, clampTimeout,
  dismissAll, getPending, noteUserActive, register, sanitizeQuestions, unheldResult
} from './lib/pending.js';
import {
  answer as answerPlan, cancel as cancelPlan, dismissAll as dismissAllPlans,
  getPendingPlan, register as registerPlan, sanitizePlan
} from './lib/plans.js';
import {
  answer as answerMessage, cancel as cancelMessage, dismissAll as dismissAllMessages,
  getPendingMessage, register as registerMessage
} from './lib/messages.js';
import { notifyPermission } from './lib/permissions.js';
import { failurePhrase, maybeSend, sendTest } from './lib/notify.js';
import { getState, setEnabled } from './lib/remoteState.js';
import { GIT_FETCH_SECS, getPinnedProjects, getSettings, recordingState, setPinOrder, setPinned, setSettings, settingsPersisted, SettingsUnreadableError } from './lib/settings.js';
import { fetchAll, markGitWatched } from './lib/git-fetch.js';
import {
  desktopAvailable, handOverInFlight, openDesktopUrl, releaseDesktopLaunch, reserveDesktopLaunch, resumeUrl
} from './lib/desktop.js';
import { clearHandOverFailed, handOverFailedIds, watchHandOver } from './lib/handover.js';
import { canOpenFolder, openFolder, revealFile } from './lib/open-folder.js';
import { runQuickOp } from './lib/git-quick.js';
import { scrubSecretText } from './lib/redact.js';
import { launchesOf } from './lib/account-launches.js';
import { launchAccount } from './lib/launch-account.js';
import { askResumeFolder, copyTarget, resumeTarget, warmResumeTarget } from './lib/resume-target.js';
import { ANY_PR_RE, readSessionPrAsync } from './lib/pr-detect.js';
import { readSessionProposals, type FoldedProposal } from './lib/proposals.js';
import { TASK_ID_RE, isListed, readAppStore, readTaskEntries, taskState, writeTaskEntry, type AppStore } from './lib/started-tasks.js';
import { askTaskFolder, taskFolders } from './lib/task-folder.js';
import {
  TASK_DID_NOT_START, TASK_STORE_UNREADABLE, baseNote, blockedReason, folderRefusal, opensWorktree, shownBrief, taskOwnBlock, taskPrompt, taskSessionName,
  taskWorktreeName
} from './lib/task-launch.js';
import { readPrStatus } from './lib/pr-status.js';
import { invalidateGitStatsWindow, readGitStats, readGitStatsOrLast } from './lib/git-stats.js';
import { classifyOrigin, resolvePeer, type PeerOptions } from './lib/origin.js';
import { releasesPayload } from './lib/releases.js';
import { extForMime, isTranscribing, probeTranscribe, transcribe } from './lib/transcribe.js';
import {
  adoptLaunched, clampPermission, copyLaunching, copyName, forceStopSession, launch, launchEntryState, launchRailFull, listLaunching, parseSpawnRequest,
  ownsLiveChild, probeSpawn, spawnEnv, stopSession, stoppedSessions, type ParseResult
} from './lib/spawn.js';
import { copyTrimFile, existingTrimFile, trimMap, writeTrimFile } from './lib/plugin-trim.js';
import { claudeCommand, staleEnvKeys, toPosInt, type Config } from './lib/config.js';
import { describeCron, isManualCron, nextAfter, parseCron } from '../shared/cron.js';
import { NAME_RE, checkPins, parseJob, serializeEnabled } from '../shared/routine-file.js';
import type { JobError, PinSnapshot } from '../shared/routine-file.js';
import { foldForPush, ownerStatus, runsReader } from './lib/routine-boot.js';
import { machineName, routineDirs } from './lib/routine-config.js';
import { computeStats } from './lib/routine-log.js';
import { applyReconcile, lastReconcile, planReconcile, planReconcileCached, scheduled, UNREAD } from './lib/routine-reconcile.js';
import { runJob, stopJob } from './lib/routine-run.js';
import { RoutineStoreError, deleteJob, isOwner, readJobs, writeJob, writePinsSnapshot } from './lib/routine-store.js';
import type { StoredJob } from './lib/routine-store.js';
import type {
  AccountDefaultRequest, AccountInfo, AccountPatch, AccountSignInRequest, AccountsResponse, AccountTokensResponse,
  AnalyticsResponse, GitQuickRequest, ManagementIndex, MessageWaitResult, OpenFolderResponse, PinRow, PinsResponse, PinsSavedError, PlanWaitResult, ScopeConfig,
  SessionMessage, SessionPlan, SessionPrInfo, SessionPrResponse, SessionQuestion, SessionsResponse, SessionChat, SessionDetail, SessionSpend, SpawnRequest, SpendBatch,
  ProjectRef, ServerSettings, SpawnResponse, ProposalConflict, ProposalStartResponse, SessionProposals,
  UsageHistoryResponse, UsageRatesResponse, WaitResult, ConnectionOrigin, WriteAccess,
  ReconcileReport, RoutineFile, RoutineJob, RoutineJobRow, RoutineRunsResponse, RoutinesResponse, RoutineValidateResponse, Session,
  AccountResponse, GitFetchResponse, GitStatsResponse, HealthResponse, NotifyTestResponse, OkResponse, RemoteAnswerToggleResponse, RoutineErrorsResponse,
  RoutineWriteResponse, StopResponse, TranscribeResponse,
  HookNotifyEvent, NotifyEventRequest, OpenFolderError, OpenFolderRequest, RoutineRunState, RoutineRunsQuery,
  RoutineRunsWindow, RoutineWriteError, SpawnError, Unvalidated, WriteRefusalError,
  HookWaitRequest, MessageWaitRequest, PermissionNotifyRequest, PinOrderRequest, PinWriteRequest, RemoteAnswerRequest, RoutineCreateRequest,
  RoutinePatch, RoutineReconcileRequest, RoutineRevealRequest, RoutineRunRequest, RoutineRunResponse, RoutineValidateRequest, RoutineWriteRequest, SessionStopRequest,
} from '../shared/types.js';

/**
 * Hard ceilings for the per-request scan overrides below. `limit` is the one
 * that matters: unclamped, a single typo'd query string would make the server
 * tail-read thousands of transcripts on every 3-second poll.
 */
export const SCAN_CAPS = { limit: 50, lookback: 168, active: 120 } as const;

/**
 * Apply the Settings page's scan knobs, which ride along as query params on the
 * poll the client already makes (`?limit=&lookback=&active=`). They are per
 * device, so they stay stateless request input rather than server state —
 * nothing here is persisted, and an absent or unusable value falls back to the
 * configured default. Pure; unit-tested in `test/scan-params.test.ts`.
 */
export function scanOverrides(config: Config, params?: URLSearchParams): Config {
  if (!params) return config;
  const pick = (key: string, fallback: number, cap: number): number => {
    const raw = params.get(key);
    if (raw === null) return fallback;
    return Math.min(cap, toPosInt(raw, fallback));
  };
  return {
    ...config,
    maxSessions: pick('limit', config.maxSessions, SCAN_CAPS.limit),
    lookbackHours: pick('lookback', config.lookbackHours, SCAN_CAPS.lookback),
    activeWindowMin: pick('active', config.activeWindowMin, SCAN_CAPS.active)
  };
}

/** The Sessions toolbar's project filter, as repeated `?project=` params; empty values dropped. null = no filter. */
export function projectParams(params?: URLSearchParams): Set<string> | null {
  const names = (params?.getAll('project') ?? []).filter(Boolean);
  return names.length ? new Set(names) : null;
}

/** The account picked in the header, as `?account=<accountUuid>`. null = no filter. */
export function accountParam(params?: URLSearchParams): string | null {
  return params?.getAll('account').find(Boolean) ?? null;
}

/** {@link accountParam} for the usage pages, where an id this machine does not list is refused: answering for the default account would put its numbers under
 * another's name. */
export function usageAccountParam(params: URLSearchParams): { ok: true; account: string | null } | { ok: false } {
  const account = accountParam(params);
  return account === null || machineAccounts().accounts.some(a => a.accountUuid === account) ? { ok: true, account } : { ok: false };
}

export async function serveSessions(baseConfig: Config, res: ServerResponse, params?: URLSearchParams): Promise<void> {
  const config = scanOverrides(baseConfig, params);
  let data: SessionsResponse;
  try {
    data = await scanSnapshot(config, { projects: projectParams(params), account: accountParam(params) });
  } catch (e) {
    console.error('[dashboard] scan failed:', (e as Error).message);
    data = {
      error: true,
      generatedAt: new Date().toISOString(),
      activeWindowMin: config.activeWindowMin,
      maxSessions: config.maxSessions,
      runningClaudeProcs: null,
      sessions: [],
      totals: { shown: 0, active: 0 }
    };
  }
  // Adopt before listing: a launch id that just showed up in `sessions` must
  // not also be reported as still `launching` in the same poll. Attached on
  // the error snapshot too — a failed scan is exactly when "did my launch
  // work?" matters most (see server/lib/spawn.ts).
  const adopt = data.sessions.map(s => s.id);
  // The rows above passed the `?project=` and `?account=` filters, so a launch they hide is never among them: ask its transcript directly (#471).
  // Not on the error snapshot, which has no rows to compare with.
  if (!data.error) {
    const shown = new Set(adopt);
    const unseen = listLaunching().filter(e => e.state === 'launching' && !e.resume && !shown.has(e.sessionId)).map(e => e.sessionId);
    if (unseen.length) adopt.push(...launchRowIds(unseen, { root: projectsRoot(), refs: sharedListing(projectsRoot()) }));
  }
  adoptLaunched(adopt);
  data.launching = listLaunching();
  // Account usage (5h + weekly). Synchronous cache read; refresh happens in the
  // background. Fails open to null so it never blocks or breaks the response.
  if (config.showUsage) {
    const u = defaultUsage();
    data.usage = u.usage;
    data.usageStatus = u.status;
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

/**
 * `GET /api/sessions/:id` — the subagents a session launched. First selection
 * reads the full transcript once, in yielding slices and in a pass shared with the spend route
 * (`readSessionFoldAsync`, agents-cache.ts); while the session stays selected, the 3s detail
 * poll goes through the incremental cache and costs O(new bytes) (see
 * agents-cache.ts). The list poll touches the same cache only through scan.ts
 * `subagentRunning`, and only for a session with a fresh, unfinished subagent.
 * The id is resolved against the enumerated transcript list, never joined into a
 * path directly, so a hostile id can't escape the projects root. Each row also carries its subagent's own file facts and the body `parentLive`
 * (`session-detail.ts`, #588); the process probe is the one `/api/sessions` shares, null under `skipProcScan`.
 */
export async function serveSessionDetail(config: Config, id: string, res: ServerResponse): Promise<void> {
  const fail = (code: number): void => {
    const body: SessionDetail = { id, agents: [], running: 0, finished: 0, parentLive: null, error: true };
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  if (!ID_RE.test(id)) return fail(400);

  let detail: SessionDetail;
  try {
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return fail(404);
    const probe = await sharedProcProbe(config);
    const built = await buildSessionDetail(id, ref.file, { probe, registry: readSessionRegistry() });
    if (!built) return fail(404);
    detail = built;
  } catch (e) {
    console.error('[dashboard] session detail failed:', (e as Error).message);
    return fail(500);
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(detail));
}

/** One id's spend with the status code its single route answers: the shared core of {@link serveSessionSpend} and {@link serveSpendBatch}. */
async function spendOf(id: string): Promise<{ code: number; body: SessionSpend }> {
  const fail = (code: number) => ({ code, body: { id, main: 0, subagents: 0, total: 0, compactions: 0, uncountedSubagents: 0, error: true } });
  if (!ID_RE.test(id)) return fail(400);
  try {
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return fail(404);
    const first = launchesOf(id)[0];
    const spend = await readSessionSpendAsync(ref.file, first?.copyOf ? first.atMs : undefined);
    if (!spend) return fail(404);
    return { code: 200, body: { id, ...spend } };
  } catch (e) {
    console.error('[dashboard] session spend failed:', (e as Error).message);
    return fail(500);
  }
}

/** GET /api/sessions/:id/spend — tokens the session has spent, followed incrementally (see session-spend.ts). Same id handling as the detail route. */
export async function serveSessionSpend(id: string, res: ServerResponse): Promise<void> {
  const { code, body } = await spendOf(id);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Most ids one batch answers: the sessions list's own ceiling plus the drawer, with room to spare. A longer list is a 400, not a truncation. */
export const SPEND_BATCH_MAX = 64;

/**
 * How long a batch waits for its folds. An id still folding when it passes answers `pending` and its fold runs on, cached, so the next tick reads only
 * what it had left; a cold page fills in over a few ticks instead of holding one reply for the slowest transcript.
 */
let spendBatchDeadlineMs = 250;
/** Test seam: how long a batch waits. */
export function setSpendBatchDeadline(ms: number): void { spendBatchDeadlineMs = ms; }

/**
 * GET /api/spend?ids=a,b,c — every listed session's spend in one reply, so the Sessions views poll once per tick instead of once per row (each row's own
 * poll held one of the browser's six connections per host, and the sessions poll queued behind them). Each entry is what the single route would answer,
 * its failure as `error: true`, or `pending: true` past the deadline. 400 when `ids` is missing, empty or longer than {@link SPEND_BATCH_MAX}.
 */
export async function serveSpendBatch(params: URLSearchParams, res: ServerResponse): Promise<void> {
  const ids = [...new Set((params.get('ids') ?? '').split(',').filter(Boolean))];
  if (ids.length === 0 || ids.length > SPEND_BATCH_MAX) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: ids.length === 0 ? 'ids required' : `at most ${SPEND_BATCH_MAX} ids` }));
    return;
  }
  const done = new Map<string, SessionSpend>();
  let timer: NodeJS.Timeout | undefined;
  // Armed before the reads: what they do in this turn counts against the deadline too.
  const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, spendBatchDeadlineMs); });
  const all = Promise.all(ids.map(id => spendOf(id).then(r => { done.set(id, r.body); })));
  await Promise.race([all, deadline]);
  clearTimeout(timer);
  const spends = ids.map(id => done.get(id) ?? { id, main: 0, subagents: 0, total: 0, compactions: 0, uncountedSubagents: 0, pending: true });
  const body: SpendBatch = { spends };
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** A markdown link to another session, named by the desktop app's own id. */
const SESSION_LINK_RE = /\]\(#(local_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\)/gi;

/** The desktop app's ids the messages link to, each once. */
function linkedSessions(messages: SessionChat['messages']): string[] {
  const texts = messages.flatMap(m => [m.text, ...m.tools.map(t => t.body ?? '')]);
  return [...new Set(texts.flatMap(t => [...t.matchAll(SESSION_LINK_RE)].map(found => found[1]!)))];
}

/**
 * `GET /api/sessions/:id/chat` — a page of the session's chat history.
 * No query → the newest page (tail); `?after=<cursor>` → only what was appended
 * since (the 3s live tail); `?before=<headOffset>` → the page above. Offsets are
 * byte offsets into the transcript (see lib/chat.ts). The id is resolved against
 * the enumerated transcript list, never joined into a path.
 *
 * `?full=1` lifts the per-message caps — request input, not stored state, the
 * same way the scan knobs ride the sessions poll. The page is still bounded by
 * one `CHAT_WINDOW_BYTES` window either way.
 */
export async function serveSessionChat(id: string, params: URLSearchParams, res: ServerResponse): Promise<void> {
  const fail = (code: number): void => {
    const body: SessionChat = { id, messages: [], cursor: 0, headOffset: 0, hasMore: false, error: true };
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  if (!ID_RE.test(id)) return fail(400);

  const offset = (name: string): number | null | undefined => {
    const raw = params.get(name);
    if (raw === null) return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const after = offset('after');
  const before = offset('before');
  if (after === null || before === null) return fail(400);
  const caps = params.get('full') === '1' ? NO_CAPS : DEFAULT_CAPS;

  let body: SessionChat;
  try {
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return fail(404);
    const chat =
      after !== undefined ? readChatAfter(ref.file, after, caps)
      : before !== undefined ? readChatBefore(ref.file, before, CHAT_PAGE_MESSAGES, caps)
      : readChatTail(ref.file, CHAT_PAGE_MESSAGES, caps);
    if (!chat) return fail(404);
    body = { id, ...chat };
    const linked = linkedSessions(chat.messages);
    if (linked.length > 0) {
      // The store's first pass takes seconds, so only a page that has an id to look up waits for it.
      await desktopStoreReady();
      const transcriptOf = transcriptLookup();
      const known = linked.flatMap(localId => {
        const to = transcriptOf(localId);
        // A record can outlive its transcript, or come before it: a link there would open nothing.
        return to === null || !sessionExists(to) ? [] : [[localId, to] as const];
      });
      if (known.length > 0) body.links = Object.fromEntries(known);
    }
  } catch (e) {
    console.error('[dashboard] session chat failed:', (e as Error).message);
    return fail(500);
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/* -------------------------------------------------- remote-answer endpoints */

/** Request-body cap. A sanitized AskUserQuestion input is ~1 KB. */
const BODY_CAP = 64 * 1024;

/** Audio-body cap. A 120s AAC clip is ~2MB; 8MB leaves room for verbose codecs. */
const AUDIO_CAP = 8 * 1024 * 1024;

/** A fully buffered request body, or the reason it never completed. */
export type ReadBody =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: 'overflow' | 'aborted' };

/**
 * Buffer a request body up to `cap` bytes — the only request-stream plumbing in
 * this file. `readJsonBody` and `readBinaryBody` are wrappers over it. They were
 * two near-identical copies that differed only in how they finished, and they
 * drifted on exactly the point below, so it is stated once, here.
 *
 * On overflow this resolves but deliberately does NOT `req.destroy()`: `req` and
 * `res` share one socket, so destroying the request tears that socket down
 * before the caller's error response can go out, and the client gets a bare
 * connection reset instead of the JSON. Closing is the caller's job, sequenced
 * from `res.on('finish')` once the response has flushed — see `sendBadBody` for
 * the 400 path and `send413` for the transcribe path.
 *
 * Buffered chunks are dropped on overflow rather than left sitting at ~cap bytes
 * until GC; `size` never shrinks, so every later chunk lands in the same branch
 * and memory stays bounded from then on. The stream still drains because this
 * 'data' listener stays attached and keeps it flowing — removing it as a later
 * "optimization" would stall the socket instead of draining it.
 */
export function readBody(req: IncomingMessage, cap: number): Promise<ReadBody> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: ReadBody): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) {
        chunks.length = 0;
        finish({ ok: false, reason: 'overflow' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ ok: true, bytes: Buffer.concat(chunks) }));
    req.on('error', () => finish({ ok: false, reason: 'aborted' }));
    req.on('aborted', () => finish({ ok: false, reason: 'aborted' }));
    // A handler that awaited before reading (`serveTranscribe`'s async engine probe, #721) can start after the client hung up: 'aborted' and 'error'
    // have already fired, and without these two the read would wait for an 'end' that never comes. 'close' after a whole body is a no-op (`done`).
    req.on('close', () => finish({ ok: false, reason: 'aborted' }));
    if (req.destroyed) finish({ ok: false, reason: 'aborted' });
  });
}

/**
 * Buffer and parse a JSON request body. null on overflow, bad JSON, or abort:
 * every caller answers 400 to all three, so `readBody`'s distinction is
 * collapsed here rather than re-branched at every call site.
 */
export async function readJsonBody(req: IncomingMessage, cap = BODY_CAP): Promise<unknown | null> {
  const body = await readBody(req, cap);
  if (!body.ok) return null;
  try { return JSON.parse(body.bytes.toString('utf8')); }
  catch { return null; }
}

/**
 * Buffer a raw request body. Keeps the overflow/abort distinction that
 * `readJsonBody` throws away, because the transcribe endpoint answers 413 for
 * one and 400 for the other.
 */
export function readBinaryBody(req: IncomingMessage, cap = AUDIO_CAP): Promise<ReadBody> {
  return readBody(req, cap);
}

/**
 * Send the 413 and close the connection afterwards. `readBinaryBody` can't
 * sequence this itself — it never sees `res` — so the other half of "don't
 * leave an over-cap client sitting on an open socket" lives here. Waits for
 * `finish` (the response fully handed to the socket) before destroying, so
 * the 413 body itself is never truncated. Without this, a rejected upload
 * could otherwise hold its connection for up to Node's default requestTimeout
 * on the one endpoint whose whole job is spawning CPU-saturating subprocesses.
 *
 * The JSON body is best-effort, not guaranteed: a client still mid-upload when
 * this fires typically sees the destroyed socket as a TCP RST, which discards
 * whatever of the response was sitting in its receive buffer, body included.
 * That's fine — severing the connection is the actual point, not the body
 * reaching the client (the composer maps a network error and a 413 to the
 * same message either way).
 */
function send413(res: ServerResponse, body: unknown): void {
  res.setHeader('Connection', 'close');
  res.on('finish', () => res.socket?.destroy());
  sendJson(res, 413, body);
}

/**
 * `POST /api/transcribe` — a recorded clip in, one line of text out.
 *
 * Gated like the session write paths (remote-answer switch, then the write gate)
 * even though it writes no session state, so it is not counted as one: it
 * spawns processes and writes files on this machine, which is firmly the write
 * side of the line this codebase draws. The write gate comes before the engine probe so
 * an unauthenticated caller gets no further than 403 on a path that spawns
 * processes — not to hide the capability itself: `GET /api/health` already
 * publishes `transcribe` with no auth at all, by design. `serveSpawn` below
 * runs those two in the same order but for a different reason (its probe depends on the body), and buffers the body before probing where this
 * refuses first; the paragraph there explains why, so read both before reordering either. See
 * docs/subsystems/dictation.md.
 */
export async function serveTranscribe(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!(await probeTranscribe(config))) return sendJson(res, 404, { error: 'no transcription engine' });
  // Cheap pre-buffer peek: refuse a second caller before its audio is ever
  // read into memory, rather than after.
  // This is an optimisation, not the authority — the `busy` mapping below,
  // driven by `transcribe()`'s own `inFlight` check, still has to stay:
  // `inFlight` only flips true once `transcribe()` starts, after the body
  // below is already buffered, so this only catches a caller arriving while
  // a transcription is already running — simultaneous callers can each read
  // `isTranscribing() === false` and buffer before any of them sets the flag.
  if (isTranscribing()) return sendJson(res, 429, { error: 'busy' });

  const mime = String(req.headers['content-type'] || '');
  const ext = extForMime(mime);
  if (!ext) return sendJson(res, 400, { error: `unsupported audio type: ${mime}` });

  // An honest Content-Length already over the cap needs no bytes read to
  // reject — skip straight to the same 413 an overflow would reach after
  // buffering the whole thing. Chunked transfers, which carry no
  // Content-Length, still fall through to the byte-counted check below. A
  // header that under-declares never gets there: Node's parser ends the body
  // at the declared length, so the route reads no more than was declared.
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > AUDIO_CAP) {
    return send413(res, { error: 'clip too large' });
  }

  const body = await readBinaryBody(req, AUDIO_CAP);
  if (!body.ok) {
    return body.reason === 'overflow'
      ? send413(res, { error: 'clip too large' })
      : sendJson(res, 400, { error: 'upload aborted' });
  }
  if (body.bytes.length === 0) return sendJson(res, 400, { error: 'empty body' });

  // `res`, not `req`: a request's own 'close' fires once its body has been read, which is every request by now. The response closing before it was
  // written is the client gone — a closed tab or a navigation — and nobody is left to read the text.
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });
  if (req.socket.destroyed) gone.abort();
  const out = await transcribe(config, body.bytes, ext, gone.signal);
  if (!out.ok && out.reason === 'aborted') return;
  if (out.ok) return sendJson(res, 200, { text: out.text } satisfies TranscribeResponse);
  const code = out.reason === 'busy' ? 429 : out.reason === 'timeout' ? 504 : 500;
  return sendJson(res, code, { error: out.reason });
}

/**
 * Answer 400 to a body we refused, then close the connection.
 *
 * `readJsonBody` cannot sequence this itself — it never sees `res` — so the
 * other half of "an over-cap client must not keep uploading a body we already
 * rejected" lives here. Waiting for `finish` (the response fully handed to the
 * socket) before destroying is what makes the reply arrive at all: tearing the
 * shared socket down any earlier truncates the 400 into a connection reset.
 *
 * Used for every bad-body 400, not just overflow — the reader collapses
 * overflow and malformed JSON into the same `null`, and closing after a
 * malformed body costs nothing, since that request has already ended.
 */
function sendBadBody(res: ServerResponse, body: unknown): void {
  res.setHeader('Connection', 'close');
  res.on('finish', () => res.socket?.destroy());
  sendJson(res, 400, body);
}

/** How long one rejected path stays quiet after it has been logged once. */
const REJECT_LOG_WINDOW_MS = 60_000;

/** Last log time per `METHOD /path`. Capped — see `logRejectedWrite`. */
const rejectLogged = new Map<string, number>();

/** Test seam: reset the throttle. Same convention as the `resetStore` exports in `lib/*`. */
export function resetRejectedWriteLog(): void {
  rejectLogged.clear();
}

/**
 * Say once, on stderr, that a write was refused, from which kind of peer, and whether a token would have helped.
 *
 * Silence here is what made backlog bug-6 cost twelve hours: the installer had
 * written no token file, every hook POST came back 403, and the hooks swallow
 * that (`curl -sf`, then `exit 0`). Nothing on any surface distinguished a
 * misconfigured token from a feature nobody had switched on.
 *
 * Method, path and peer class only. Never the expected token, the received header, or a
 * prefix of either — a log that carries the credential is a worse bug than the
 * one it diagnoses — and never the query string, which is the one part of a URL
 * a caller might have put a secret in.
 *
 * Throttled per path because a held `stop` hook retries: an unthrottled line
 * would bury the output it is supposed to draw attention to.
 */
function logRejectedWrite(req: IncomingMessage, peer: ConnectionOrigin, kind: 'token' | 'read-only'): void {
  const key = `${req.method || 'GET'} ${(req.url || '').split('?')[0]}`;
  const now = Date.now();
  const last = rejectLogged.get(key);
  if (last !== undefined && now - last < REJECT_LOG_WINDOW_MS) return;
  // Paths carry session ids, so the key space is unbounded over a long run.
  if (rejectLogged.size >= 256) rejectLogged.clear();
  rejectLogged.set(key, now);
  const why = kind === 'token' ? 'bad or missing token' : 'read-only, no token set';
  console.error(`[dashboard] rejected write: ${key} from ${peer} (${why})`);
}

/**
 * What a peer may do without presenting a token: `open` for this machine, and for the tailnet while `trustTailnet` is on; otherwise `token` when one
 * is configured, else `none`. The rule table lives in docs/subsystems/remote-access.md.
 */
export function writeAccessFor(peer: ConnectionOrigin, trustTailnet: boolean, tokenSet: boolean): WriteAccess {
  if (peer === 'local' || (peer === 'tailnet' && trustTailnet)) return 'open';
  return tokenSet ? 'token' : 'none';
}

/** What `resolvePeer` needs beyond the headers. Shared by the gate and the badge, so the two cannot be given different inputs. */
function peerOptions(config: Config, req: IncomingMessage): PeerOptions {
  return { allowedHosts: config.allowedHosts, localAddress: req.socket?.localAddress };
}

/** `writeAccessFor` for this request. Reads the switch per call, which is what makes it live without a restart. */
function requestWriteAccess(config: Config, req: IncomingMessage): { peer: ConnectionOrigin; access: WriteAccess } {
  const peer = resolvePeer(req.socket?.remoteAddress, req.headers, peerOptions(config, req));
  return { peer, access: writeAccessFor(peer, getSettings().trustTailnet, config.answerToken !== '') };
}

/** `header` is exactly `Bearer <token>`, compared in constant time. Both sides are hashed first, so a length mismatch neither throws nor answers early. */
function bearerMatches(header: string | undefined, token: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(header ?? ''), digest(`Bearer ${token}`));
}

/** Whether this request may write: a trusted peer, or an exact `Bearer <ANSWER_TOKEN>` from anywhere. Answers nothing and logs nothing, so a read may ask. */
export function mayWrite(config: Config, req: IncomingMessage): boolean {
  const { access } = requestWriteAccess(config, req);
  return access === 'open' || (access === 'token' && bearerMatches(req.headers.authorization, config.answerToken));
}

/**
 * The gate every write route runs: true when it has already sent the 403 and the caller must return ({@link mayWrite} decides).
 * The two refusal bodies tell a client whether a token could help (`bad token`) or not (`read-only from this
 * network`).
 */
export function refuseWrite(config: Config, req: IncomingMessage, res: ServerResponse): boolean {
  if (mayWrite(config, req)) return false;
  const { peer, access } = requestWriteAccess(config, req);
  const kind = access === 'token' ? 'token' : 'read-only';
  logRejectedWrite(req, peer, kind);
  sendJson(res, 403, { error: (kind === 'token' ? 'bad token' : 'read-only from this network') satisfies WriteRefusalError });
  return true;
}

/** True when the id names a transcript we can see. Never joined into a path. */
function sessionExists(id: string): boolean {
  try { return resolveTranscript(projectsRoot(), id) !== undefined; }
  catch { return false; }
}

/**
 * `GET /api/health` — the hook's reachability probe, and the client's read of the
 * remote-answer switch. `remoteAnswer` is the single field the hook acts on; the
 * rest lets the UI explain *why* it's off.
 *
 * `idleSecs` and `answerSecs` ride along because the hooks need both immediately
 * after this probe (`ask-remote-hook.sh`), and a second round trip to fetch two
 * integers would add latency to every question they intercept.
 */
export async function serveHealth(config: Config, res: ServerResponse, req: IncomingMessage): Promise<void> {
  // Both probes are async children (#721), kicked at startup; awaited together, so a cold first call waits on the slower one, not their sum.
  const [transcribe, spawnAvailable] = await Promise.all([probeTranscribe(config), probeSpawn(config)]);
  const settings = getSettings();
  const { access } = requestWriteAccess(config, req);
  sendJson(res, 200, {
    ok: true,
    ...getState(config),
    idleSecs: settings.idleSecs,
    answerSecs: settings.answerSecs,
    launchSurfaceDefault: settings.launchSurfaceDefault,
    suggestionSource: settings.suggestionSource,
    origin: classifyOrigin(req.socket?.remoteAddress, req.headers, peerOptions(config, req)),
    writeAccess: access,
    tokenRequired: access === 'token',
    transcribe,
    spawnAvailable,
    desktopAvailable: desktopAvailable(),
    spawnMaxPermission: config.spawnMaxPermission,
    syncPermissionMode: clampPermission(config.syncPermissionMode, config.spawnMaxPermission)
  } satisfies HealthResponse);
}

/**
 * `GET /api/dismiss` — where a tapped desk notification lands, and it does
 * nothing on purpose.
 *
 * ntfy's service worker always acts on a click: with a `Click` header it
 * `openWindow`s that URL, and **without** one it opens its own topic page and
 * leaves that tab behind. There is no "inert notification" option. So the desk
 * push points here, and here serves a page whose only job is to close the tab it
 * arrived in — a click becomes a flash and nothing else.
 *
 * The tab can close itself because `clients.openWindow` gives it a single history
 * entry and no opener, which satisfies Blink's rule (`LocalDOMWindow::close`).
 * Confirmed in real use on 2026-09-04. The message is the fallback for an engine
 * that refuses.
 *
 * Static, no parameters, no state: this replaced a deep-link handoff that opened
 * the session's drawer in an already-open dashboard tab (see git history for
 * `lib/focus.ts`). That worked, and was dropped as more machinery than the
 * feature was worth.
 */
export function serveDismiss(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html>
<meta charset="utf-8">
<title>Dismissed</title>
<body style="font:14px system-ui;padding:2rem;color:#888">
<p id="m">Dismissed.</p>
<script>
window.close();
setTimeout(function () {
  document.getElementById('m').textContent = 'You can close this tab.';
}, 600);
</script>
`);
}

/**
 * The one `/api/settings` body, for GET and POST alike: the client replaces its
 * whole state with either reply, so a field only one of them filled would vanish
 * on the first save.
 *
 * `notifyAvailable`, `usageAvailable` and `staleEnvKeys` are filled here rather than in the store:
 * all three derive from `Config` or the `.env` baseline, and `lib/settings.ts`
 * deliberately never reads config. The topic itself is never returned — it is
 * both the address and the credential.
 */
function settingsBody(config: Config, settings: ServerSettings): ServerSettings {
  return {
    ...settings,
    notifyAvailable: config.ntfyTopic !== '',
    usageAvailable: config.showUsage,
    // Read per request, not cached: the whole point is to notice a file that
    // changed after this process read it. One `readFileSync` of a small file.
    staleEnvKeys: staleEnvKeys()
  } satisfies ServerSettings;
}

/** `GET /api/settings` — the settings that aren't per-device (see lib/settings.ts). */
export function serveSettingsRead(config: Config, res: ServerResponse): void {
  sendJson(res, 200, settingsBody(config, getSettings()));
}

/**
 * `GET /api/usage/profile` — the duty-cycle inspector's data, of `account` or, without one, of the default account. Read-only.
 *
 * Fails open to an empty grid rather than a 500: this is a disclosure view, and
 * a torn one is worse than an honest empty one.
 */
export function serveUsageProfile(config: Config, res: ServerResponse, account: string | null = null): void {
  try {
    const now = Date.now();
    sendJson(res, 200, shapeUsageProfile({
      ...recordingState(config.showUsage),
      state: account ? accountProfile(account) : defaultProfile(),
      weekly: (config.showUsage && (account ? accountUsage(account) : defaultUsage()).usage?.sevenDay) || null,
      nowMs: now,
      offsetMinutes: localOffsetMinutes(now)
    }));
  } catch {
    sendJson(res, 200, blankUsageProfile(localOffsetMinutes(Date.now()), true));
  }
}

/**
 * `GET /api/account` — who the default account is, plus its two rate windows.
 *
 * The header account chip sits in the shell above every section, so it cannot
 * ride `/api/sessions`: that snapshot is a full transcript scan, polled every
 * 3s and only while the Sessions section is mounted. This body is two cached
 * reads — the memoised profile from the default account's identity file and the same 60s usage cache
 * `serveSessions` attaches — so the client can poll it slowly from anywhere.
 *
 * `usage`/`usageStatus` are gated on `SHOW_USAGE` and absent when it is off,
 * exactly as they are on the sessions snapshot; the profile is not, because a
 * name is not a usage number and hiding it would leave the chip nameless for a
 * reason the reader could not guess.
 *
 * Fails open to `{ profile: null }` rather than a 500: this is a disclosure
 * view, and an empty one is better than a torn one.
 *
 * `homeDir` is injectable so a test can point the profile reader at a fixture.
 */
export function serveAccount(config: Config, res: ServerResponse, homeDir?: string): void {
  try {
    const account = defaultAccount();
    // A default account whose login is gone has no profile to read, and somebody else's name over its missing numbers would be wrong.
    const profile = (account && !account.folder) || machineAccounts().defaultLost ? null : readAccountProfile(homeDir, account?.folder);
    if (!config.showUsage) return sendJson(res, 200, { profile } satisfies AccountResponse);
    const u = defaultUsage();
    sendJson(res, 200, { profile, usage: u.usage, usageStatus: u.status } satisfies AccountResponse);
  } catch {
    sendJson(res, 200, { profile: null } satisfies AccountResponse);
  }
}

function accountsBody(config: Config): AccountsResponse {
  const known = machineAccounts();
  return {
    accounts: known.accounts.filter(a => !a.removed).map(({ folder, accountUuid, number, name, badge, color, nameSet, badgeSet }): AccountInfo => {
      const { usage, status, readAtMs } = config.showUsage ? accountUsage(accountUuid) : { usage: null, status: 'unavailable' as const, readAtMs: null };
      return {
        accountUuid, number, name, badge, color, nameSet, badgeSet, usage, readAtMs, usageStatus: status, signedIn: folder !== null,
        plan: (folder && readAccountProfile(undefined, folder)?.plan) || null, ownItems: folder ? ownItems(folder.dir) : [],
        removable: removable(accountUuid)
      };
    }),
    removed: known.accounts.filter(a => a.removed).map(({ accountUuid, name, badge, color }) => ({ accountUuid, name, badge, color })),
    defaultAccountUuid: known.defaultUuid,
    mainAccountUuid: known.mainUuid,
    editable: known.editable,
    usageShown: config.showUsage,
    machine: os.hostname().replace(/\.local$/, ''),
    mac: process.platform === 'darwin',
    signIn: signInState()
  };
}

/** `GET /api/accounts` — every account of this machine with its limits, the default, and the sign-in that is open or last ended. */
export function serveAccounts(config: Config, res: ServerResponse): void {
  sendJson(res, 200, accountsBody(config));
}

/** A parsed body that is a plain object; null for anything else. */
function objectBody(body: unknown): Record<string, unknown> | null {
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** `POST /api/accounts/:uuid` — name, badge and colour. A gate-only write; 400 with the store's reason. */
export async function serveAccountPatch(config: Config, uuid: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const patch = objectBody(await readJsonBody(req)) as AccountPatch | null;
  if (!patch) return sendBadBody(res, { error: 'expected {name?, badge?, color?}' });
  const done = patchAccount(uuid, patch, { desktopUuids: desktopAccountUuids() });
  if (!done.ok) return sendJson(res, 400, { error: done.error });
  sendJson(res, 200, accountsBody(config));
}

/** `POST /api/accounts/:uuid/remove` — sign the account out here and take it off the list. A gate-only write; 409 with the reason. */
export async function serveAccountRemove(config: Config, uuid: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (!objectBody(await readJsonBody(req))) return sendBadBody(res, { error: 'expected {}' });
  const done = await removeAccount(uuid, { command: claudeCommand(config), probe: () => sharedProcProbe(config) });
  if (!done.ok) return sendJson(res, 409, { error: done.error });
  sendJson(res, 200, accountsBody(config));
}

/** `POST /api/accounts/default` — the account new sessions, routines and the board's own launches run on. A gate-only write. */
export async function serveAccountDefault(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = objectBody(await readJsonBody(req)) as Unvalidated<AccountDefaultRequest> | null;
  if (typeof body?.accountUuid !== 'string') return sendBadBody(res, { error: 'expected {accountUuid: string}' });
  const done = setDefaultAccount(body.accountUuid, { desktopUuids: desktopAccountUuids() });
  if (!done.ok) return sendJson(res, 409, { error: done.error });
  sendJson(res, 200, accountsBody(config));
}

/** `POST /api/accounts/sign-in` — open Claude's sign-in page on this machine. A gate-only write; the caller names an account, never a folder or a program. */
export async function serveAccountSignIn(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = objectBody(await readJsonBody(req)) as Unvalidated<AccountSignInRequest> | null;
  if (!body || (body.accountUuid !== undefined && typeof body.accountUuid !== 'string')) return sendBadBody(res, { error: 'expected {accountUuid?: string}' });
  const started = await startSignIn({ command: claudeCommand(config), accountUuid: body.accountUuid }, async uuid => { if (config.showUsage) await refreshAccount(uuid); });
  if (!started.ok) return sendJson(res, 409, { error: started.error });
  sendJson(res, 200, accountsBody(config));
}

/** `POST /api/accounts/sign-in/cancel` — stop the open sign-in, answered once it is over. A gate-only write; with none open it changes nothing. */
export async function serveAccountSignInCancel(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  await cancelSignIn();
  sendJson(res, 200, accountsBody(config));
}

/** `GET /api/releases` — the dashboard's own release history; always 200, the empty shape when there is nothing to read (lib/releases.ts). */
export async function serveReleases(res: ServerResponse): Promise<void> {
  sendJson(res, 200, await releasesPayload());
}

/**
 * `GET /api/usage/rates` — what a percent of the 5-hour window costs, per model.
 *
 * Read-only and unpolled: it reads two files and does arithmetic, and the
 * numbers move on a scale of days. Fails open to an empty, honest body rather
 * than a 500 — the same posture as `serveUsageProfile`, and for the same
 * reason: this is a disclosure view, and a torn one is worse than an empty one.
 *
 * `dir` is injectable so a test can point all three readers at a fixture;
 * production passes the folder of the account asked for, or the default one's.
 */
export async function serveUsageRates(config: Config, res: ServerResponse, dir: string | undefined = servedUsageDir()): Promise<void> {
  const now = Date.now();
  try {
    const state = recordingState(config.showUsage);
    if (!state.recording) return sendJson(res, 200, { ...emptyRates(now, false), ...state } satisfies UsageRatesResponse);
    const samples = readRecentSamples(dir, RATES_HISTORY_BYTES);
    const ledger = readLedgerSince(now - BASELINE_MS, dir);
    const startMs = ledgerStartMs(dir);
    // Joined once, here, because the bands need the intervals before the shaping does. The bootstrap is awaited in slices (#619): a cold one is
    // ~1.4 s of fits, which used to hold every other request behind it.
    const intervals = joinIntervals(samples, ledger, startMs);
    const bands = await separationBands(intervals, now, dir);
    sendJson(res, 200, shapeUsageRates({ recording: true, samples, ledger, ledgerStartMs: startMs, nowMs: now, intervals, bands }));
  } catch {
    sendJson(res, 200, emptyRates(now, false, true));
  }
}

/** `GET /api/usage/accounts` — tokens of the last 7 days by account. Fails open to an empty 200, as the other usage pages do. */
export function serveAccountTokens(config: Config, res: ServerResponse, nowMs: number = Date.now()): void {
  try {
    sendJson(res, 200, { ...recordingState(config.showUsage), ...accountTokens(nowMs) } satisfies AccountTokensResponse);
  } catch {
    const none: AccountTokensResponse = { recording: false, sinceT: nowMs, nowT: nowMs, fromT: null, accounts: [], unknown: 0, error: true };
    sendJson(res, 200, none);
  }
}

/** `days` as `GET /api/usage/history` accepts it: digits only, clamped to [1, 365]; missing or anything else is 7. */
function historyDays(raw: string | null): number {
  if (raw === null || !/^\d+$/.test(raw)) return 7;
  return Math.min(365, Math.max(1, Number(raw)));
}

/**
 * `GET /api/usage/history?days=N` — recorded 5-hour and weekly utilization over the last N days, downsampled, with recording gaps.
 *
 * Served whenever the log has data, recording on or off: switching recording off stops new samples, it does not hide the past, and `recording`
 * and `usageOff` tell the view why the line stops. Fails open to a 200 with empty series and one gap over the range — the same posture as `serveUsageRates`.
 * `dir` and `nowMs` are injectable for tests.
 */
export function serveUsageHistory(
  config: Config, res: ServerResponse, query: URLSearchParams, dir: string | undefined = servedUsageDir(), nowMs: number = Date.now()
): void {
  const days = historyDays(query.get('days'));
  const sinceMs = nowMs - days * 86_400_000;
  const head = { days, sinceT: sinceMs, nowT: nowMs };
  try {
    const { samples, olderT } = readSamplesSince(sinceMs, dir);
    const series = buildUsageHistory(samples, { sinceMs, nowMs });
    // An empty range alone cannot tell an empty log from one that ends before it.
    const lastT = olderT !== undefined && series.fiveHour.length === 0 && series.weekly.length === 0 ? { lastT: olderT } : {};
    const body: UsageHistoryResponse = { ...recordingState(config.showUsage), ...head, ...series, ...lastT };
    sendJson(res, 200, body);
  } catch {
    sendJson(res, 200, emptyHistory(days, sinceMs, nowMs, true));
  }
}

/** What a settings save returned, or undefined once a 503 has gone out because the file could not be read. The save changed nothing then. */
function trySave<T>(res: ServerResponse, save: () => T): T | undefined {
  try {
    return save();
  } catch (e) {
    if (!(e instanceof SettingsUnreadableError)) throw e;
    sendJson(res, 503, { error: e.message });
    return undefined;
  }
}

/**
 * `POST /api/settings` — change them from the Settings page. A gate-only write,
 * like the other config writes; 400 rather than a silent no-op when the body
 * carries nothing usable, so the UI never shows a value the server refused.
 */
export async function serveSettingsWrite(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req);
  const next = trySave(res, () => setSettings(body));
  if (next === undefined) return;
  if (!next) {
    return sendBadBody(res, {
      error: `expected {idleSecs?: number, answerSecs?: number, notify?: NotifyPolicy, recordUsageHistory?: boolean, gitFetchSecs?: ${GIT_FETCH_SECS.join('|')}, trustTailnet?: boolean, launchSurfaceDefault?: 'dashboard'|'desktop', suggestionSource?: 'off'|'echo'|'marker'}`
    });
  }
  sendJson(res, 200, settingsBody(config, next));
}

/**
 * `POST /api/remote-answer` — flip the toggle from the dashboard. 409 when
 * `REMOTE_ANSWER=false` has disabled the feature outright (a UI toggle must not
 * silently override the config kill switch).
 */
export async function serveRemoteAnswerToggle(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<RemoteAnswerRequest> | null;
  if (!body || typeof body.enabled !== 'boolean') return sendBadBody(res, { error: 'expected {enabled: boolean}' });
  const state = setEnabled(config, body.enabled);
  if (!state) return sendJson(res, 409, { error: 'disabled by REMOTE_ANSWER=false' });
  // Switching off releases the waits we already hold — their terminal dialogs
  // appear within a second instead of sitting out the full window. One switch,
  // all three stores: a held plan or reply window is as remote as a held question.
  const released = body.enabled ? 0 : dismissAll() + dismissAllPlans() + dismissAllMessages();
  sendJson(res, 200, { ...state, released } satisfies RemoteAnswerToggleResponse);
}

/**
 * `POST /api/questions/wait` — a session's AskUserQuestion hook offers its
 * question and waits here. The response is HELD until the browser answers, the
 * user sends it back to the terminal, the deadline passes, or a newer question
 * supersedes it; the body is then a {@link WaitResult}.
 *
 * Any non-200 makes the hook exit 0, i.e. the terminal dialog appears — so every
 * rejection below degrades to the pre-feature behaviour rather than blocking the
 * session; one with no dialog goes on without an answer. The id is checked against the enumerated transcript list, never joined
 * into a path (same rule as the read endpoints).
 */
export async function serveQuestionWait(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Unvalidated<HookWaitRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId || !ID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad sessionId' });
  if (!sessionExists(sessionId)) return sendJson(res, 404, { error: 'unknown session' });

  const questions = sanitizeQuestions(body.toolInput);
  if (questions.length === 0) return sendJson(res, 400, { error: 'no usable questions' });

  // A session this server started has no dialog anywhere, so its question is held at the desk too. The hook cannot tell it from another front end without a
  // TTY (an editor extension, some program's `claude -p`), so it offers both and the store decides, as for the Stop hook's hold (#781). Those others keep
  // the at-desk rule: `dismissed` hands the question back to whatever they show.
  const headless = body.headless === true && ownsLiveChild(sessionId);
  if (body.atDesk === true && !headless) return sendJson(res, 200, { status: 'dismissed' } satisfies WaitResult);
  // One wait per session with nobody there: no hold, no push.
  const unheld = headless ? unheldResult(sessionId) : null;
  if (unheld) return sendJson(res, 200, unheld);

  // The hook's socket closing IS the signal that nobody is waiting any more
  // (session interrupted, hook killed, CLI hook timeout). Listen before
  // registering, and re-check after, so a socket that dies during the body read
  // can't leave an entry parked until its deadline.
  let questionId = '';
  res.on('close', () => { if (questionId) cancelPending(sessionId, questionId); });
  questionId = register(sessionId, questions, clampTimeout(body.timeoutMs), (result: WaitResult) => {
    if (res.writableEnded) return;
    sendJson(res, 200, result);
  }, headless);
  if (res.destroyed) cancelPending(sessionId, questionId);

  // Last, so a refused registration never pushes. Returns immediately — the
  // response above stays held either way.
  maybeSend(config, 'question', {
    sessionId,
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined
  });
}

/** `GET /api/sessions/:id/question` — what this session is waiting on, if anything. */
export function serveSessionQuestion(id: string, res: ServerResponse): void {
  if (!ID_RE.test(id)) {
    const body: SessionQuestion = { id, pending: null, error: true };
    return sendJson(res, 400, body);
  }
  sendJson(res, 200, { id, pending: getPending(id) } satisfies SessionQuestion);
}

/**
 * `POST /api/sessions/:id/answer` — deliver the user's pick (or `dismiss: true`
 * to hand the question back to the terminal). 404 means the wait is already over:
 * answered elsewhere, expired, or the hook is gone.
 */
export async function serveSessionAnswer(
  config: Config, id: string, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (!config.remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });

  const body = await readJsonBody(req);
  if (!body) return sendBadBody(res, { error: 'bad body' });

  switch (answerPending(id, body)) {
    case 'ok': return sendJson(res, 200, { ok: true } satisfies OkResponse);
    case 'not-found': return sendJson(res, 404, { error: 'no question is waiting' });
    case 'mismatch': return sendJson(res, 409, { error: 'that question is no longer the one waiting' });
    default: return sendJson(res, 400, { error: 'bad answer' });
  }
}

/**
 * `POST /api/plans/wait` — a session's `PermissionRequest[ExitPlanMode]` hook
 * offers its proposed plan and waits here. Held exactly like the question wait,
 * and every rejection below likewise degrades to the plan card rather than
 * blocking the session.
 */
export async function servePlanWait(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Unvalidated<HookWaitRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId || !ID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad sessionId' });
  if (!sessionExists(sessionId)) return sendJson(res, 404, { error: 'unknown session' });

  const { plan, truncated } = sanitizePlan(body.toolInput);
  if (!plan) return sendJson(res, 400, { error: 'no usable plan' });

  let planId = '';
  res.on('close', () => { if (planId) cancelPlan(sessionId, planId); });
  planId = registerPlan(sessionId, plan, clampTimeout(body.timeoutMs), (result: PlanWaitResult) => {
    if (res.writableEnded) return;
    sendJson(res, 200, result);
  }, truncated);
  if (res.destroyed) cancelPlan(sessionId, planId);

  maybeSend(config, 'plan', {
    sessionId,
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined
  });
}

/** `GET /api/sessions/:id/plan` — the plan this session is waiting on, if any. */
export function serveSessionPlan(id: string, res: ServerResponse): void {
  if (!ID_RE.test(id)) {
    const body: SessionPlan = { id, pending: null, error: true };
    return sendJson(res, 400, body);
  }
  sendJson(res, 200, { id, pending: getPendingPlan(id) } satisfies SessionPlan);
}

/** `GET /api/sessions/:id/pr` — the newest PR this session created, with its live `gh` state or the reason there is none. */
export async function serveSessionPr(id: string, res: ServerResponse): Promise<void> {
  const fail = (code: number): void => sendJson(res, code, { id, pr: null, error: true } satisfies SessionPrResponse);
  if (!ID_RE.test(id)) return fail(400);

  try {
    const ref = resolveTranscript(projectsRoot(), id);
    const detected = ref ? await readSessionPrAsync(ref.file) : null;
    if (!detected) return sendJson(res, 200, { id, pr: null } satisfies SessionPrResponse);

    const { live, unavailable } = await readPrStatus(detected.url, detected.cwd);
    const repo = ANY_PR_RE.exec(detected.url)?.[1] ?? null;
    const pr: SessionPrInfo = { url: detected.url, number: detected.number, repo, title: live?.title ?? detected.title, live, unavailable };
    sendJson(res, 200, { id, pr } satisfies SessionPrResponse);
  } catch (e) {
    console.error('[dashboard] session pr failed:', (e as Error).message);
    fail(500);
  }
}

/**
 * `POST /api/sessions/:id/plan-answer` — send a plan back for revision
 * (`{verdict: 'reject', feedback}`) or hand it to its card (`'dismiss'`).
 *
 * ⚠️ No accept verdict, and adding one would not work: the CLI discards a hook
 * `allow` for tools that declare `requiresUserInteraction()`. See
 * {@link PlanAnswerRequest}.
 */
export async function serveSessionPlanAnswer(
  config: Config, id: string, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (!config.remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });

  const body = await readJsonBody(req);
  if (!body) return sendBadBody(res, { error: 'bad body' });

  switch (answerPlan(id, body)) {
    case 'ok': return sendJson(res, 200, { ok: true } satisfies OkResponse);
    case 'not-found': return sendJson(res, 404, { error: 'no plan is waiting' });
    case 'mismatch': return sendJson(res, 409, { error: 'that plan is no longer the one waiting' });
    default: return sendJson(res, 400, { error: 'bad verdict' });
  }
}

/**
 * `POST /api/messages/wait` — a session's Stop hook reports a finished turn and
 * holds here for a follow-up. Held exactly like the question wait; any non-200
 * (and any non-`answered` result) makes the hook exit 0, so the session stops
 * exactly as it did before the feature existed.
 *
 * Deliberately NO `sessionExists` check, unlike the question/plan waits: a Stop
 * hook fires as the turn ends, which is exactly when the transcript may not yet
 * be flushed for the scan to see (same reasoning as `serveNotifyEvent`). The id
 * is still shape-checked and never joined into a path — the store is RAM-keyed.
 */
export async function serveMessageWait(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Unvalidated<MessageWaitRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId || !ID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad sessionId' });
  // Backstop for a Stop hook installed before CLAUDE_DASHBOARD_REFRESH: the token-renewal turn is never held and never pushed (#178). `dismissed`, not an
  // error — any non-`answered` 200 makes the hook exit 0, while a non-2xx sends it to `notify_fallback` for a second, pointless round trip.
  if (isRefreshSession(sessionId)) return sendJson(res, 200, { status: 'dismissed' } satisfies MessageWaitResult);
  // A headless session nobody here can answer (#781): no terminal, and not a child this server spawned — some other program's `claude -p`, waiting on
  // the exit. Holding it would only stall that program for the whole answer window. Send the plain "finished" push the hook's `notify_fallback` would
  // have sent, and answer `dismissed` so the hook exits 0 in one round trip.
  if (body.headless === true && !ownsLiveChild(sessionId)) {
    if (body.stopHookActive !== true) {
      maybeSend(config, 'stop', { sessionId, permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined });
    }
    return sendJson(res, 200, { status: 'dismissed' } satisfies MessageWaitResult);
  }

  let messageId = '';
  res.on('close', () => { if (messageId) cancelMessage(sessionId, messageId); });
  // Strictly `=== true`, same rule as spawn's `remoteControl`: anything else
  // fails soft to the terminal-backed default, and a caller "lying" headless
  // only opts its own hold out of the idle release — the deadline still caps it.
  messageId = registerMessage(sessionId, clampTimeout(body.timeoutMs), (result: MessageWaitResult) => {
    if (res.writableEnded) return;
    sendJson(res, 200, result);
  }, body.headless === true);
  if (res.destroyed) cancelMessage(sessionId, messageId);

  // Mid-conversation stops (stop_hook_active) don't re-push — you are already
  // in the drawer typing. First stops do, with a phrase that says the window is
  // open; the user's per-event `stop` switch keeps governing both.
  if (body.stopHookActive !== true) {
    maybeSend(config, 'stop', {
      sessionId,
      permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
      phrase: 'Finished — reply window open'
    });
  }
}

/** `GET /api/sessions/:id/message` — the reply window this session holds, if any. */
export function serveSessionMessage(id: string, res: ServerResponse): void {
  if (!ID_RE.test(id)) {
    const body: SessionMessage = { id, pending: null, error: true };
    return sendJson(res, 400, body);
  }
  sendJson(res, 200, { id, pending: getPendingMessage(id) } satisfies SessionMessage);
}

/**
 * `POST /api/sessions/:id/message-answer` — deliver the follow-up
 * (`{messageId, text}`) or release the hold (`{messageId, dismiss: true}`).
 * 404 means the window is already over: expired, released, or the hook is gone.
 */
export async function serveSessionMessageAnswer(
  config: Config, id: string, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (!config.remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });

  const body = await readJsonBody(req);
  if (!body) return sendBadBody(res, { error: 'bad body' });

  switch (answerMessage(id, body)) {
    case 'ok':
      noteUserActive(id);
      return sendJson(res, 200, { ok: true } satisfies OkResponse);
    case 'not-found': return sendJson(res, 404, { error: 'no reply window is open' });
    case 'mismatch': return sendJson(res, 409, { error: 'that window is no longer the one open' });
    default: return sendJson(res, 400, { error: 'bad message' });
  }
}

/**
 * `POST /api/permissions/notify` — the PermissionRequest hook (or the older
 * Notification one) reporting that a session is showing an interactive
 * permission dialog. Body
 * `{sessionId, message?}`; the store keeps only the id and the arrival time.
 *
 * Write-shaped but not a control path: the flag decorates a row, and nothing
 * can answer the dialog remotely. Still behind the write gate like the other POSTs, since
 * it can otherwise be used to light up rows from anywhere on the LAN. The hook
 * ignores the response entirely — every failure here is invisible to the CLI.
 */
export async function servePermissionNotify(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Unvalidated<PermissionNotifyRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId || !ID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad sessionId' });
  if (!sessionExists(sessionId)) return sendJson(res, 404, { error: 'unknown session' });

  // Two hook events report one dialog (`PermissionRequest`, then `Notification`
  // ~6s later). The flag is idempotent, a push is not, so the store's own
  // "is this a new dialog" answer is what gates the buzz. Same shape as the
  // `stopHookActive` suppression on the message-wait route: the route decides,
  // `notifyGateOpen` stays a pure policy predicate.
  const freshDialog = notifyPermission(sessionId);
  if (freshDialog) {
    maybeSend(config, 'permission', {
      sessionId,
      permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined
    });
  }
  sendJson(res, 200, { ok: true } satisfies OkResponse);
}

/** The events `POST /api/notify/event` accepts, keyed by the shared union so the server's set and the type cannot part. */
const HOOK_EVENTS: Record<HookNotifyEvent, true> = { question: true, stop: true, permission: true, plan: true };
const isHookEvent = (v: unknown): v is HookNotifyEvent => typeof v === 'string' && Object.hasOwn(HOOK_EVENTS, v);

/**
 * `POST /api/notify/event` — the `Stop` and `StopFailure` hooks' path in. Fire-and-forget like
 * `/api/permissions/notify`: the hook does not care what happens next, and a
 * push must never delay the end of a turn.
 *
 * It takes the four hook-driven events, {@link HookNotifyEvent} (`HOOK_EVENTS`); `question`, `permission` and `plan`
 * normally notify inline from the route their hook already registers through, and the server-side events never come here.
 *
 * Unlike the wait endpoints this does NOT call `sessionExists`: a `stop` hook
 * fires as the turn ends, which is exactly when the transcript may not yet be
 * on disk for the scan to see, and rejecting there would drop the most common
 * push. The id is still shape-checked and never joined into a path.
 */
export async function serveNotifyEvent(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Unvalidated<NotifyEventRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId || !ID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad sessionId' });

  const event = body.event;
  if (!isHookEvent(event)) return sendJson(res, 400, { error: 'bad event' });
  const failure = body.failure;
  if (failure !== undefined && (typeof failure !== 'string' || event !== 'stop' || failure.length > 64)) {
    return sendJson(res, 400, { error: 'bad failure' });
  }
  // The token-renewal turn is plumbing nobody started — no event from it is worth a push (#178). Same backstop as `serveMessageWait`.
  if (isRefreshSession(sessionId)) return sendJson(res, 200, { ok: true } satisfies OkResponse);

  const sentMode = typeof body.permissionMode === 'string' ? body.permissionMode : undefined;
  if (failure === undefined) {
    maybeSend(config, event, { sessionId, permissionMode: sentMode });
  } else {
    // A failed turn rides `stop`'s gate. The `StopFailure` payload carries no permission mode, so `requireAutoMode` would close on every failure push:
    // read the mode the transcript last recorded instead — only here, so the ordinary `stop` push pays no disk read.
    maybeSend(config, 'stop', {
      sessionId,
      permissionMode: sentMode || recordedPermissionMode(sessionId),
      phrase: failurePhrase(failure),
      tags: 'warning'
    });
  }
  sendJson(res, 200, { ok: true } satisfies OkResponse);
}

/** The permission mode a session's transcript last recorded, or undefined — no transcript, no mode, or a read that threw (fail closed, like `requireAutoMode`). */
function recordedPermissionMode(sessionId: string): string | undefined {
  try {
    const ref = resolveTranscript(projectsRoot(), sessionId);
    return (ref && lastSessionPermissionMode(ref.file)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `POST /api/notify/test` — fire one push regardless of policy and report the outcome. */
export async function serveNotifyTest(
  config: Config, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  sendJson(res, 200, (await sendTest(config)) satisfies NotifyTestResponse);
}

/* -------------------------------------------------- spawn endpoints */

/**
 * `POST /api/spawn` — start a session in an existing recent or pinned project: a headless `claude -p` child (`surface` absent or `dashboard`), or a
 * `claude://` link handed to the desktop app (`surface: 'desktop'`). `resume` continues an existing dashboard session the same two ways; with
 * `desktop` that is the hand-over.
 *
 * Gated on the remote-answer toggle exactly like `serveTranscribe` above, and
 * for the stronger version of its reason: spawn writes a whole new session on
 * this machine. The pill is the app's only *runtime* kill switch (`CLAUDE_BIN`
 * is restart-scoped), so a switch that silently excluded the widest session write path
 * would be worse than none — the user infers coverage. It is not an auth
 * boundary: `REMOTE_ANSWER` defaults to true and whoever can flip the pill off
 * can flip it back on. `HealthResponse.spawnAvailable` and `desktopAvailable` stay pure capability
 * probes regardless, the same split `transcribe` uses on that payload. Both gates cover a desktop launch too: they decide who may make this Mac do
 * things, whichever program then does them.
 *
 * Check order: toggle, `refuseWrite`, read the body, `parseSpawnRequest`, the chosen surface's probe, the chosen surface's rail, launch. The write gate
 * now precedes the probe, as `serveTranscribe` above documents for itself — but here because the probe cannot run earlier, not as a correction: which
 * probe applies (`probeSpawn` for headless, `desktopAvailable` for desktop) is in the body, and so is which rail. That does mean the probe no longer
 * refuses before the body is buffered; it was never hiding anything, since `GET /api/health` publishes both answers unauthenticated from the same
 * memoised probes, and the 64KB body cap bounds the buffering. Cross-referenced from `serveTranscribe` on purpose: read both paragraphs before
 * reordering either. Parse runs before any filesystem work — it is pure and decides the shape (fresh vs resume, headless vs desktop) — so a fresh
 * request sees parse errors before `unknown project`. A headless request still gets the codes it always got; only their precedence moved — a
 * malformed body is 400 where 404 or 429 used to win, and an unauthenticated caller 403 where 404 `spawn unavailable` used to.
 *
 * Neither `body.project` nor `body.resume` ever reaches the filesystem by
 * being joined into a path — the former resolves through `resolveProject`'s
 * membership check against the enumerated recent-or-pinned project list (the same
 * reasoning `serveConfigsProject` documents for its `dirName` query param),
 * the latter through an exact-id match against the enumerated transcripts.
 * Resume, headless or hand-over, additionally requires the target to be a `dashboard`-surface
 * (`sdk-cli` or `claude-agents-dashboard`) session that is not still running. Three checks answer that, and
 * none of them covers the whole set: a held question/plan/reply socket, the
 * launch store (`hasLiveChild` — exact, but only for children *this* process
 * spawned), and a `ps` argv scan (`liveSessionIds` — inexact, but the only one
 * that can see a session started from a terminal, by a second dashboard, or
 * before the last restart). Two more see the desktop app, whose `claude` child carries no id in its argv: its live registry records
 * (`desktopLiveSessionIds`, 409 `session is open in the desktop app`) and, for the seconds before the app writes one, the hand-over mark in
 * `desktop.ts` (409 `already resuming`). The chain is `resumeTarget` (server/lib/resume-target.ts); see docs/subsystems/spawn-resume.md §Two writers.
 */
export async function serveSpawn(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;

  const body = await readJsonBody(req) as Partial<SpawnRequest> | null;
  if (!body || typeof body !== 'object') return sendBadBody(res, { error: 'bad body' });

  const parsed = parseSpawnRequest(body, config.spawnMaxPermission);
  if (!parsed.ok) return sendBadBody(res, { error: parsed.error });

  // Both startup warms, before any check reads the pins or the desktop store (`resumeTarget`'s desktop-owned ids) — and before the cap is counted below, so
  // the count and `launch()` stay one synchronous step. Resolving with `archivedIds: null` sweeps no store at all (#662).
  const options = await pinResolveOptions(getPinnedProjects());

  if (parsed.surface === 'desktop') return spawnDesktop(config, body, parsed, options, res);

  if (!(await probeSpawn(config))) return sendJson(res, 404, { error: 'spawn unavailable' });
  // A trimmed fresh launch lists the project's plugins. Like every await here — the warms and `probeSpawn` above, a copy's `sessionStatus` and a resume's folder below — it runs
  // before the cap is counted, so the count and `launch()` stay one synchronous step: two concurrent POSTs can never both pass the rail while one waits on
  // the inventory (§Plugin trim).
  let fresh: ProjectRef | { refuse: string } | undefined;
  let trim: Record<string, false> | null = null;
  if (!parsed.resumeId && parsed.trim) {
    try {
      fresh = resolveSpawnProject(config, body, options);
      if (!('refuse' in fresh)) {
        // Asked again below, after this await: a login can change while the plugins are being listed.
        const on = launchAccount({ account: parsed.account });
        if ('refuse' in on) return sendJson(res, on.refuse.status, { error: on.refuse.error });
        trim = await trimMap(config, fresh, parsed.trim.keep, spawnEnv(config, false, undefined, on.folder));
      }
    } catch (e) {
      console.error('[dashboard] spawn failed:', (e as Error).message);
      return sendJson(res, 500, { error: 'spawn failed' });
    }
  }
  // Read before the rail for the same reason: the process probe behind it is an await.
  const copyStatus = parsed.copy && parsed.resumeId ? await sessionStatus(config, parsed.resumeId).catch(e => {
    console.error('[dashboard] session status failed:', (e as Error).message);
    return null;
  }) : null;
  const folder = parsed.resumeId ? await askResumeFolder(parsed.resumeId).catch(e => {
    console.error('[dashboard] session folder failed:', (e as Error).message);
    return 'silent' as const;
  }) : 'gone';
  // The accident rail (`launchRailFull`, server/lib/spawn.ts).
  if (launchRailFull()) {
    return sendJson(res, 429, { error: 'too many launches in flight' });
  }

  // Read at launch time, so a switch of the setting reaches the very next launch.
  const suggestMarker = getSettings().suggestionSource === 'marker';

  // resolveProject / the transcript hunt read disk and launch() spawns a process — all can throw on an unexpected failure. The floor in index.ts
  // (`answerFailure`) would answer that with a bare 500; the catch below says that it was the spawn.
  let sessionId: string;
  try {
    if (parsed.resumeId) {
      const rid = parsed.resumeId;
      const target = parsed.copy ? copyTarget(rid, copyStatus, folder) : resumeTarget(rid, folder);
      if ('refuse' in target) return sendJson(res, target.refuse.status, { error: target.refuse.error });
      // A hand-over leaves no trace in the launch store, and until the app writes its registry record nothing above can see it.
      if (!parsed.copy && handOverInFlight(rid)) return sendJson(res, 409, { error: 'already resuming' });
      const on = launchAccount({ account: parsed.account, resumeId: rid });
      if ('refuse' in on) return sendJson(res, on.refuse.status, { error: on.refuse.error });
      const { t, tr } = target;
      const cwd = tr.cwd as string;
      const ref = { dirName: t.dirName, name: nodePath.basename(cwd), path: cwd, lastActiveMs: t.mtimeMs };
      const modes = resumeLaunchModes(t.file, {
        ...parsed.input, permissionModeNamed: typeof body.permissionMode === 'string', ceiling: config.spawnMaxPermission
      });
      const input = { ...parsed.input, ...modes, suggestMarker, folder: on.folder };
      if (parsed.copy) {
        if (copyLaunching(rid, on.folder?.accountUuid)) return sendJson(res, 409, { error: 'already resuming' });
        const id = randomUUID();
        const settingsFile = copyTrimFile(rid, id) ?? undefined;
        const name = copyName(tr.sessionName, ref.name);
        sessionId = launch(config, ref, { ...input, copyFrom: rid, name, ...(settingsFile ? { settingsFile } : {}) }, undefined, id);
      } else {
        // A resume keeps the plugin set its first launch had, whatever this request asks: the trim file that launch wrote, or none.
        const settingsFile = existingTrimFile(rid) ?? undefined;
        sessionId = launch(config, ref, { ...input, allowAccountSwitch: on.switched, ...(settingsFile ? { settingsFile } : {}) }, rid);
        clearHandOverFailed(rid);
        noteUserActive(rid);
      }
    } else {
      const ref = fresh ?? resolveSpawnProject(config, body, options);
      if ('refuse' in ref) return sendJson(res, 400, { error: ref.refuse });
      const on = launchAccount({ account: parsed.account });
      if ('refuse' in on) return sendJson(res, on.refuse.status, { error: on.refuse.error });
      const input = { ...parsed.input, suggestMarker, folder: on.folder };
      // The trim file is named by the session id, so a trimmed launch mints the id itself.
      const id = randomUUID();
      const settingsFile = trim ? writeTrimFile(id, trim) : null;
      sessionId = settingsFile
        ? launch(config, ref, { ...input, settingsFile }, undefined, id)
        : launch(config, ref, input);
    }
  } catch (e) {
    console.error('[dashboard] spawn failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'spawn failed' });
  }
  sendJson(res, 200, { surface: 'dashboard', sessionId } satisfies SpawnResponse);
}

/**
 * `GET /api/sessions/:id/proposals` — the tasks the session proposed for a new session, newest first: open ones, and started ones until the user has typed
 * again. A list with none asks nothing but the transcript.
 */
export async function serveSessionProposals(config: Config, id: string, res: ServerResponse): Promise<void> {
  const fail = (code: number): void => sendJson(res, code, { id, proposals: [], error: true } satisfies SessionProposals);
  if (!ID_RE.test(id)) return fail(400);

  try {
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return fail(404);
    const fold = await readSessionProposals(ref.file);
    if (fold.proposals.length === 0) return sendJson(res, 200, { id, proposals: [] } satisfies SessionProposals);

    // A task started from here stays open in the transcript for good, and is not worth reading the app's records for.
    const before = readTaskEntries();
    const [canSpawn, app] = await Promise.all([probeSpawn(config), readAppStore(fold.proposals.filter(p => taskState(p, before, null).is === 'open'))]);
    // The store's first pass takes seconds, so only a list that has an app id to look up waits for it.
    if (fold.proposals.some(p => p.startedLocalId || app.starts.has(p.taskId))) await desktopStoreReady();
    const entries = readTaskEntries();
    const shown = fold.proposals.reverse().sort((a, b) => b.proposedAtMs - a.proposedAtMs).flatMap(p => {
      const state = taskState(p, entries, app);
      return isListed(state, fold.lastTypedMs) ? [{ p, state }] : [];
    });
    const folderOf = await taskFolders(shown.flatMap(({ p }) => p.cwd ?? []));
    const means = { remoteAnswer: getState(config).remoteAnswer, canSpawn, storeRead: entries !== null };

    const proposals = shown.map(({ p, state }) => {
      const at = p.cwd === null ? null : folderOf(p.cwd);
      const newWorktree = opensWorktree(p.useWorktree, at?.linked ?? false);
      const open = state.is === 'open';
      return {
        taskId: p.taskId, title: p.title, brief: shownBrief(taskPrompt(p.prompt, p.background)), proposedAt: new Date(p.proposedAtMs).toISOString(),
        project: at?.project ?? '', folder: at?.folder ?? null, newWorktree,
        baseNote: baseNote(p.sourceBranch, newWorktree, at ?? { linked: false, hasOrigin: false }),
        state: state.is, startedIn: open ? null : state.startedIn, sessionId: open ? null : state.sessionId,
        startError: open ? state.startError : null, blocked: open ? blockedReason(p, means) : null
      };
    });
    sendJson(res, 200, { id, proposals } satisfies SessionProposals);
  } catch (e) {
    console.error('[dashboard] session proposals failed:', (e as Error).message);
    fail(500);
  }
}

/** One proposal as its transcript has it at this moment, or null when the session never made it, and what the desktop app's store says of it. */
async function readProposal(file: string, taskId: string): Promise<{ task: FoldedProposal | null; app: AppStore }> {
  const task = (await readSessionProposals(file)).proposals.find(p => p.taskId === taskId) ?? null;
  return { task, app: await readAppStore(task ? [task] : []) };
}
type AskedProposal = Awaited<ReturnType<typeof readProposal>>;

type ProposalRefusal = { status: number; body: { error: string } | ProposalConflict };

/** Why a proposal can be neither started nor hidden any more, or null. Synchronous: a start asks it in the same step as its launch. */
function settledRefusal({ task, app }: AskedProposal): ProposalRefusal | null {
  if (!task) return { status: 404, body: { error: 'unknown task' } };
  const entries = readTaskEntries();
  if (!entries) return { status: 500, body: { error: TASK_STORE_UNREADABLE } };
  const state = taskState(task, entries, app);
  if (state.is === 'started') return { status: 409, body: { error: 'already started', startedIn: state.startedIn, sessionId: state.sessionId } };
  return state.is === 'over' ? { status: 409, body: { error: 'no longer open' } } : null;
}

/** {@link settledRefusal}, and what blocks this one proposal from starting here. */
function startRefusal(asked: AskedProposal): ProposalRefusal | null {
  const settled = settledRefusal(asked);
  if (settled || !asked.task) return settled;
  const own = taskOwnBlock(asked.task);
  return own === null ? null : { status: 400, body: { error: own } };
}

/** Four characters of a worktree's name. */
const worktreeSuffix = (): string => randomInt(36 ** 4).toString(36).padStart(4, '0');

/**
 * `POST /api/sessions/:id/proposals/:taskId/start` — launch a proposed task as a dashboard session.
 *
 * **The two ids are the whole request.** The text, the name and the folder come from the transcript, and the body is never read, so a caller can launch only
 * what a session on this machine proposed, only where that session ran. Everything else is fixed here, to what an untouched launch form sends. This is the
 * one launch that may run in a linked worktree, which the project list leaves out.
 *
 * The gates are {@link serveSpawn}'s, in its order, and for its reasons every await comes before the rail. What matters more here is that a task starts once:
 * the transcript and the app's records are read again after the last slow question, the drive's, so a start made in the app meanwhile is seen, and from there
 * to `launch()` nothing awaits. The entry is written before the launch, so a crash in between leaves a task that reads as started for a minute, never one
 * that runs unrecorded.
 */
export async function serveProposalStart(config: Config, id: string, taskId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
  if (!TASK_ID_RE.test(taskId)) return sendJson(res, 400, { error: 'bad task id' });

  let sessionId: string;
  try {
    await desktopStoreReady();
    if (!(await probeSpawn(config))) return sendJson(res, 404, { error: 'spawn unavailable' });
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return sendJson(res, 404, { error: 'unknown session' });
    // Asked twice: here so that a refused start waits for no drive, and below because the answer can change while one is asked.
    const asked = await readProposal(ref.file, taskId);
    const early = startRefusal(asked);
    if (early) return sendJson(res, early.status, early.body);
    const folder = await askTaskFolder(asked.task!.cwd!);
    const now = await readProposal(ref.file, taskId);

    // No await from here to `launch()`.
    const late = startRefusal(now);
    if (late) return sendJson(res, late.status, late.body);
    const noFolder = folderRefusal(folder.answer);
    if (noFolder) return sendJson(res, noFolder.status, { error: noFolder.error });
    if (launchRailFull()) return sendJson(res, 429, { error: 'too many launches in flight' });
    const on = launchAccount({});
    if ('refuse' in on) return sendJson(res, on.refuse.status, { error: on.refuse.error });

    const { title, prompt, background, useWorktree } = now.task!;
    const project: ProjectRef = { dirName: encodeProjectDir(folder.root), name: nodePath.basename(folder.root), path: folder.root, lastActiveMs: Date.now() };
    const input = {
      prompt: taskPrompt(prompt, background), name: taskSessionName(title), permissionMode: clampPermission('auto', config.spawnMaxPermission),
      remoteControl: true, oneShot: false, suggestMarker: getSettings().suggestionSource === 'marker', folder: on.folder,
      ...(opensWorktree(useWorktree, folder.linked) ? { worktree: taskWorktreeName(title, worktreeSuffix) } : {})
    };
    sessionId = randomUUID();
    writeTaskEntry(taskId, { state: 'started', sessionId, atMs: Date.now() });
    launch(config, project, input, undefined, sessionId);
  } catch (e) {
    console.error('[dashboard] starting a proposed task failed:', (e as Error).message);
    return sendJson(res, 500, { error: TASK_DID_NOT_START });
  }
  // A spawn that threw. The next list turns the entry into a failed one, with the reason.
  if (launchEntryState(sessionId) === 'failed') return sendJson(res, 500, { error: TASK_DID_NOT_START });
  sendJson(res, 200, { sessionId } satisfies ProposalStartResponse);
}

/** `POST /api/sessions/:id/proposals/:taskId/hide` — take an open proposal off this dashboard's panel. The desktop app keeps its card. Twice is 204 too. */
export async function serveProposalHide(config: Config, id: string, taskId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
  if (!TASK_ID_RE.test(taskId)) return sendJson(res, 400, { error: 'bad task id' });

  try {
    await desktopStoreReady();
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return sendJson(res, 404, { error: 'unknown session' });
    const refusal = settledRefusal(await readProposal(ref.file, taskId));
    if (refusal) return sendJson(res, refusal.status, refusal.body);
    writeTaskEntry(taskId, { state: 'hidden', atMs: Date.now() });
  } catch (e) {
    console.error('[dashboard] hiding a proposed task failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'hide failed' });
  }
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

/**
 * The desktop half of {@link serveSpawn}, past parse. A fresh launch is headless first: the app's `claude://code/new` link leaves the prompt as an unsent
 * draft behind its own trust prompt, so the first turn runs here as a one-shot `claude -p` and `watchHandOver` (`lib/handover.ts`) fires the resume link
 * once that turn ends. The headless gates apply to it, and so do model, effort, permission mode and name; remote control is forced off and one-shot on,
 * since the session leaves this dashboard after its first turn. A hand-over (`resume`) is the link alone: probe, the resume checks, a rail slot, `open`.
 * The slot is taken only once the request is known to be launchable, so a refused one never holds a place the next request needs.
 */
async function spawnDesktop(
  config: Config, body: Partial<SpawnRequest>, parsed: Extract<ParseResult, { ok: true }>, options: ProjectsOptions, res: ServerResponse
): Promise<void> {
  if (!desktopAvailable()) return sendJson(res, 501, { error: 'desktop app unavailable' });
  const rid = parsed.resumeId;
  if (!rid) return launchForDesktop(config, body, parsed, options, res);

  try {
    await warmResumeTarget(rid);
    // No cwd needed: the resume link names the session, not a folder.
    const target = resumeTarget(rid, null);
    if ('refuse' in target) return sendJson(res, target.refuse.status, { error: target.refuse.error });
  } catch (e) {
    console.error('[dashboard] spawn failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'spawn failed' });
  }

  // `in-flight` is the hand-over mark: a second tap, or a second device, in the seconds before the app writes the registry record.
  const slot = reserveDesktopLaunch(rid);
  if (slot.status !== 'ok') {
    return slot.status === 'in-flight'
      ? sendJson(res, 409, { error: 'already resuming' })
      : sendJson(res, 429, { error: 'too many launches in flight' });
  }

  try {
    await openDesktopUrl(resumeUrl(rid));
  } catch (e) {
    // A launch that never reached the app holds neither a slot nor the mark, so the retry the failure line invites is not refused.
    releaseDesktopLaunch(rid, slot.at);
    console.error('[dashboard] desktop open failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'open failed' satisfies SpawnError });
  }
  clearHandOverFailed(rid);
  sendJson(res, 200, { surface: 'desktop' } satisfies SpawnResponse);
}

/** A fresh desktop launch: the headless launch's own gates and `launch()`, then the hand-over watch. Answers with the id so the chat drawer can follow the first turn. */
async function launchForDesktop(
  config: Config, body: Partial<SpawnRequest>, parsed: Extract<ParseResult, { ok: true }>, options: ProjectsOptions, res: ServerResponse
): Promise<void> {
  if (!(await probeSpawn(config))) return sendJson(res, 404, { error: 'spawn unavailable' });
  if (launchRailFull()) {
    return sendJson(res, 429, { error: 'too many launches in flight' });
  }
  let sessionId: string;
  try {
    const ref = resolveSpawnProject(config, body, options);
    if ('refuse' in ref) return sendJson(res, 400, { error: ref.refuse });
    const on = launchAccount({ account: parsed.account });
    if ('refuse' in on) return sendJson(res, on.refuse.status, { error: on.refuse.error });
    sessionId = launch(config, ref, { ...parsed.input, oneShot: true, remoteControl: false, kickoff: true, folder: on.folder });
  } catch (e) {
    console.error('[dashboard] spawn failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'spawn failed' });
  }
  watchHandOver(sessionId);
  sendJson(res, 200, { surface: 'desktop', sessionId } satisfies SpawnResponse);
}

/** `body.project` through `resolveProject`'s membership check against `options` ({@link pinResolveOptions}, awaited by the caller), or the 400 text naming it. */
function resolveSpawnProject(config: Config, body: Partial<SpawnRequest>, options: ProjectsOptions): ProjectRef | { refuse: string } {
  const projectName = typeof body.project === 'string' ? body.project : '';
  const ref = resolveProject(config, projectName, options);
  // Named, but bounded: the body cap is 64KB, and every other rejection in
  // this file answers with a fixed string.
  return ref ?? { refuse: `unknown project: ${projectName.slice(0, 60)}` };
}

/**
 * `POST /api/spawn/:id/stop` — SIGTERM a still-`launching` entry's child and
 * drop it from the store immediately (see `stopSession`'s own doc comment for
 * why a stopped launch can't be told apart from a crashed one downstream).
 *
 * Kept, not folded into {@link serveSessionStop}: this route is documented and
 * may already be scripted against. The two now share one store operation, which
 * is what "two endpoints behind one button is the wrong seam" actually asked
 * for — the button only ever calls the newer route.
 *
 * Toggle-gated like `serveSpawn`, so the pill covers the whole feature rather
 * than half of it. Deliberately **not** `async`: it awaits nothing (no body to
 * read — the id is in the path), and this handler is `void`-dispatched from
 * `index.ts`, so returning a promise would put it in the unhandled-rejection
 * class for no benefit. `serveSessionQuestion`/`serveSessionPlan` are plain
 * sync for the same reason.
 *
 * ⚠️ The child's pid lives only in this process's RAM (the store in
 * `server/lib/spawn.ts`), so after a server restart this always 404s — the
 * entry is gone even though the real process may still be running. Killing it
 * at that point is a terminal job (`kill <pid>`), not something this endpoint
 * can reach any more.
 */
export function serveSpawnStop(
  config: Config, id: string, req: IncomingMessage, res: ServerResponse
): void {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
  switch (stopSession(id)) {
    case 'not-found': return sendJson(res, 404, { error: 'no live launch' });
    // A launch inside its pre-adoption window is killed outright, which is what
    // this route has always answered. An id that has since become a running
    // session reaches the graceful path instead and honestly says so, rather
    // than claiming `stopped` for a SIGTERM that has not landed yet.
    case 'stopped': return sendJson(res, 200, { stopped: true } satisfies StopResponse);
    default: return sendJson(res, 200, { stopping: true } satisfies StopResponse);
  }
}

/**
 * `POST /api/sessions/:id/stop` — stop a session this dashboard spawned, at any
 * point in its life. The button on the row only ever calls this one; the older
 * `/api/spawn/:id/stop` above stays for the documented pre-adoption case and now
 * shares its implementation, so there are two routes but one behaviour.
 *
 * Body is optional and usually absent — the common request is a bare POST — so
 * an empty body means "graceful stop", not 400. Only a body that is present and
 * unparseable is refused. `force` is honoured on a strict `=== true`, the same
 * rule `remoteControl` and the dismiss flag follow; anything else (including the
 * string `"true"`) routes to the graceful path, because a coerced truthy value
 * is not evidence the caller meant to skip the grace window and SIGKILL.
 *
 * Async, unlike `serveSpawnStop`, purely because it reads that body; the guard
 * order is otherwise identical.
 */
export async function serveSessionStop(
  config: Config, id: string, req: IncomingMessage, res: ServerResponse
): Promise<void> {
  if (!getState(config).remoteAnswer) return sendJson(res, 404, { error: 'remote answers disabled' });
  if (refuseWrite(config, req, res)) return;
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });

  // `readJsonBody` collapses "empty" and "malformed" into the same null, and
  // those must not answer the same here — so read the raw bytes and branch.
  const raw = await readBody(req, BODY_CAP);
  if (!raw.ok) return sendBadBody(res, { error: 'bad body' });
  let force = false;
  if (raw.bytes.length > 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw.bytes.toString('utf8')); }
    catch { return sendBadBody(res, { error: 'bad body' }); }
    force = (parsed as Unvalidated<SessionStopRequest> | null)?.force === true;
  }

  switch (force ? forceStopSession(id) : stopSession(id)) {
    case 'not-found': return sendJson(res, 404, { error: 'no live session' });
    case 'stopped': return sendJson(res, 200, { stopped: true } satisfies StopResponse);
    default: return sendJson(res, 200, { stopping: true } satisfies StopResponse);
  }
}

/* -------------------------------------------------- configs endpoints */

/**
 * One request to the Lookout hub routes. Resolves `false` when the hub does not own the path, so the caller falls through to its own table. A POST runs
 * the write gate before anything else, so an action a widget declares later is gated the day it lands. A POST body that is not JSON (or empty) reaches
 * the hub as `undefined`; no action is declared, so every POST path a trusted caller sends answers 404 regardless. A body over the cap, or one the
 * client aborted, is the 400 that closes the connection, like every other bad-body route, before the hub is asked.
 */
export async function serveHub(config: Config, hub: HubHandler, u: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let body: unknown;
  if (req.method === 'POST') {
    if (refuseWrite(config, req, res)) return true;
    const read = await readBody(req, BODY_CAP);
    if (!read.ok) { sendBadBody(res, { error: read.reason === 'overflow' ? 'body too large' : 'body aborted' }); return true; }
    try { body = JSON.parse(read.bytes.toString('utf8')) ?? undefined; } catch { body = undefined; }
  }
  const reply = await hub.handle({ method: req.method ?? 'GET', path: u.pathname, query: u.searchParams, body });
  if (reply === null) return false;
  sendJson(res, reply.status, reply.json);
  return true;
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function emptyScope(scope: 'global' | 'project', root = ''): ScopeConfig {
  return { scope, root, skills: [], agents: [], commands: [], rules: [], hooks: [], memory: [], settings: [], plugins: [], mcpServers: [] };
}

/**
 * `GET /api/configs` — the global scope (incl. plugins) + recent and pinned projects.
 * Fetched on section open, not polled: config changes on the order of days.
 */
export async function serveConfigsIndex(config: Config, res: ServerResponse): Promise<void> {
  let data: ManagementIndex;
  try {
    const [global, projects] = await Promise.all([
      readGlobalScope(),
      readyStoredPinOptions().then(options => listRecentProjects(config, options))
    ]);
    data = { generatedAt: new Date().toISOString(), global, projects };
  } catch (e) {
    console.error('[dashboard] configs index failed:', (e as Error).message);
    data = { error: true, generatedAt: new Date().toISOString(), global: emptyScope('global', claudeHome()), projects: [] };
  }
  sendJson(res, 200, data);
}

/**
 * `GET /api/configs/project?dir=<dirName>` — one project's scope. The
 * dirName is resolved against the enumerated recent-or-pinned project list, never
 * joined into a path (same philosophy as serveSessionDetail).
 */
export async function serveConfigsProject(config: Config, dirName: string, res: ServerResponse): Promise<void> {
  if (!ID_RE.test(dirName)) return sendJson(res, 400, { ...emptyScope('project'), error: true });
  try {
    const ref = resolveProject(config, dirName, await pinResolveOptions(getPinnedProjects()));
    if (!ref) return sendJson(res, 404, { ...emptyScope('project'), error: true });
    sendJson(res, 200, await readProjectScope(ref.path, ref.dirName));
  } catch (e) {
    console.error('[dashboard] configs project failed:', (e as Error).message);
    sendJson(res, 500, { ...emptyScope('project'), error: true });
  }
}

/**
 * `GET /api/configs/file?path=<abs>` — one enumerated file's content.
 * 400 malformed path, 403 not in the servable set, 404 vanished on disk or a settings file that no longer parses.
 */
export async function serveConfigsFile(config: Config, rawPath: string, res: ServerResponse): Promise<void> {
  const p = rawPath;
  const fail = (code: number) => sendJson(res, code, { path: p, content: '', size: 0, truncated: false, error: true });
  if (!p || !p.startsWith('/') || p.includes('..')) return fail(400);
  try {
    const allowed = await servablePathsFor(p, config, await pinResolveOptions(getPinnedProjects()));
    if (!allowed.has(p)) return fail(403);
    const file = await readServableFile(p, allowed);
    if (!file) return fail(404);
    sendJson(res, 200, file);
  } catch (e) {
    console.error('[dashboard] configs file failed:', (e as Error).message);
    fail(500);
  }
}

/* ------------------------------------------------------- pins endpoints */

let pinsPayloadOverride: ((config: Config) => PinsResponse) | null = null;

/** Test seam: replace {@link pinsPayload} process-wide, null to restore. No disk fault reaches it, since the listing swallows its readdir errors. */
export function overridePinsPayload(fn: ((config: Config) => PinsResponse) | null): void {
  pinsPayloadOverride = fn;
}

let pinRowsOverride: ((config: Config) => ReturnType<typeof listPinRows>) | null = null;

/** Test seam: replace the pin-row read the POST handlers make (git quick, open folder, routine validation), null to restore. */
export function overridePinRows(fn: ((config: Config) => ReturnType<typeof listPinRows>) | null): void {
  pinRowsOverride = fn;
}

/**
 * The stored pins as rows, the same read `GET /api/pins` makes for `pinned`, once the startup warms have settled. Rejects when the listing throws; every
 * caller answers that as a 500.
 */
async function readPinRows(config: Config): Promise<ReturnType<typeof listPinRows>> {
  return pinRowsOverride ? pinRowsOverride(config) : readReadyPinRows(config);
}

/**
 * The first stored pin with a path that `match` accepts. Not `listed`: git-stats draws every pin with a path, a linked worktree's included, so the Git page's
 * writes (Pull, Push, Open folder) must accept the same set. `test/guards/pin-listed.test.ts` pins that.
 */
function pinWithPath(rows: readonly PinRow[], match: (pin: PinRow) => boolean): (PinRow & { path: string }) | undefined {
  return rows.find((r): r is PinRow & { path: string } => r.path !== null && match(r));
}

/**
 * A project Claude made for itself (a scratch workspace, a dir under `~/.claude`) is on no list at all (`readyPinListOptions`). A pin stored there before that
 * rule still shows under `pinned`, unlisted — that is where it can be removed.
 */
async function pinsPayload(config: Config): Promise<PinsResponse> {
  if (pinsPayloadOverride) return pinsPayloadOverride(config);
  // One listing for all three lists, which used to enumerate the tree five times between them.
  const options = await readyStoredPinOptions();
  return {
    pinned: listPinRows(config, getPinnedProjects(), options),
    recent: listRecentProjects(config, options).filter(r => !r.pinned),
    older: listOlderProjects(config, options),
    home: os.homedir(),
    persisted: settingsPersisted()
  };
}

/** `GET /api/pins` — the stored pins plus the recent and older projects offered for pinning (#161). */
export async function servePinsRead(config: Config, res: ServerResponse): Promise<void> {
  try {
    sendJson(res, 200, await pinsPayload(config));
  } catch (e) {
    console.error('[dashboard] pins read failed:', (e as Error).message);
    sendJson(res, 500, { error: 'pins read failed' });
  }
}

/**
 * `GET /api/git-stats` — the local git state of every pinned project (git-stats spec §3). Two parameters, `stale=ok` ({@link readGitStatsOrLast}) and
 * `fresh=1` (skip the shared window, {@link readGitStats}); any other value of either is ignored. No method check, like the read routes beside it:
 * the repo paths come from the stored pins, never from the request. A repo that fails reports its own `error` state; only an unreadable pin list is a 500.
 * Every answer marks the Git view watched, which is what lets the fetch timer run (git-fetch spec D2).
 */
export async function serveGitStats(config: Config, params: URLSearchParams, res: ServerResponse): Promise<void> {
  try {
    markGitWatched();
    await pinWarmsReady();
    const body = await (params.get('stale') === 'ok' ? readGitStatsOrLast(config) : readGitStats(config, { fresh: params.get('fresh') === '1' }));
    sendJson(res, 200, { ...body, canOpenFolder: canOpenFolder() } satisfies GitStatsResponse);
  } catch (e) {
    console.error('[dashboard] git stats read failed:', (e as Error).message);
    sendJson(res, 500, { error: 'git stats read failed' });
  }
}

/**
 * `POST /api/git-fetch` — fetch every pinned repo's `origin` now and answer with the clock as the run leaves it (git-fetch spec §2). The method check is the
 * router's; the write gate is here, because this is the one route that makes git talk to the network. A run already in flight is joined, not doubled (D6).
 */
export async function serveGitFetch(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  try {
    markGitWatched();
    sendJson(res, 200, { fetch: await fetchAll(config) } satisfies GitFetchResponse);
  } catch (e) {
    console.error('[dashboard] git fetch failed:', (e as Error).message);
    sendJson(res, 500, { error: 'git fetch failed' });
  }
}

/**
 * `POST /api/git-quick` — a fast-forward Pull or a Push of one pinned repo, no Claude session (quick pull/push spec §API). The body names a pin and an op,
 * never a path: the repo is the pin's own folder, read from the stored pin list exactly as `/api/git-stats` reads it. `fetch-running` and `busy` are 409,
 * since retrying in a moment is the answer to both; every other refusal is a 200 the client words.
 */
export async function serveGitQuick(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<GitQuickRequest> | null;
  if (!body || typeof body !== 'object' || typeof body.dirName !== 'string' || (body.op !== 'pull' && body.op !== 'push')) {
    return sendBadBody(res, { error: "expected {dirName: string, op: 'pull' | 'push'}" });
  }
  const { dirName, op } = body as GitQuickRequest;
  let rows: Awaited<ReturnType<typeof readPinRows>>;
  try {
    rows = await readPinRows(config);
  } catch (e) {
    console.error('[dashboard] git quick failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'pins read failed' });
  }
  const pin = pinWithPath(rows, r => r.dirName === dirName);
  if (!pin) return sendJson(res, 404, { error: 'not a pinned project' });
  try {
    const answer = await runQuickOp({ name: pin.name, toplevel: pin.path }, op);
    // Anything past the 409s may have moved a ref — a pull's own fetch included, even one that then found `nothing` — so the poll this answer queues must
    // read, not get the shared window's copy (#747).
    if (answer.refusal !== 'fetch-running' && answer.refusal !== 'busy') invalidateGitStatsWindow();
    sendJson(res, answer.refusal === 'fetch-running' || answer.refusal === 'busy' ? 409 : 200, answer);
  } catch (e) {
    // runQuickOp settles git failures itself (#752); a throw here came after the op started, so refs may have moved all the same.
    invalidateGitStatsWindow();
    console.error('[dashboard] git quick failed:', (e as Error).message);
    sendJson(res, 500, { error: 'git quick failed' });
  }
}

/**
 * The owner keeps `pins.json` current for the routine wrapper, which never calls the dashboard (spec §The job file, Pins on disk). Called here rather
 * than from `settings.ts`, which `management.ts` imports. The pin change already stands, so a failed snapshot is logged, not answered.
 */
async function snapshotPins(config: Config): Promise<void> {
  if (!isOwner()) return;
  try { writePinsSnapshot(config, await readPinRows(config)); } catch (e) { console.error('[dashboard] pins snapshot failed:', (e as Error).message); }
}

/**
 * The reply to a pin write that stands. On disk is another matter: a file that could not be written leaves the change in memory until a restart, which the
 * payload's `persisted` says, and the 500's text when there is no payload. The routes are dispatched unawaited, so a throw here would leave the request open
 * forever. A 200 without the payload is what the client reads as no reply, hence the 500 whose `saved` says the change stood.
 */
async function sendPinsSaved(config: Config, res: ServerResponse): Promise<void> {
  let payload: PinsResponse;
  try {
    payload = await pinsPayload(config);
  } catch (e) {
    console.error('[dashboard] pins reload after write failed:', (e as Error).message);
    const error = settingsPersisted() ? 'Saved, but the pin list could not be re-read — reopen to refresh.'
      : "Changed, but it couldn't be written to disk and the pin list could not be re-read — reopen to refresh.";
    return sendJson(res, 500, { error, saved: true } satisfies PinsSavedError);
  }
  sendJson(res, 200, payload);
}

/**
 * `POST /api/pins` `{dirName, pinned}` — pin or unpin one project (#161).
 * A gate-only write, like `POST /api/settings`. A pin must name a dir the server
 * itself enumerated (older ∪ recent), compared as a string and never joined into
 * a path — a pinned dir becomes spawnable and its config servable, so this is
 * the gate. An unpin accepts any stored dir, so a dead pin can be removed.
 * Success answers with the fresh `GET /api/pins` payload.
 */
export async function servePinsWrite(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<PinWriteRequest> | null;
  if (!body || typeof body.dirName !== 'string' || typeof body.pinned !== 'boolean') {
    return sendBadBody(res, { error: 'expected {dirName: string, pinned: boolean}' });
  }
  const { dirName, pinned } = body;
  if (pinned) {
    let known: boolean;
    try {
      const options = await readyStoredPinOptions();
      known = [...listRecentProjects(config, options), ...listOlderProjects(config, options)]
        .some(r => r.dirName === dirName);
    } catch (e) {
      console.error('[dashboard] pins write failed:', (e as Error).message);
      return sendJson(res, 500, { error: 'pins write failed' });
    }
    if (!known) return sendJson(res, 404, { error: 'no such project' });
  }
  const pins = trySave(res, () => setPinned(dirName, pinned));
  if (pins === undefined) return;
  if (pins === null) return sendJson(res, 409, { error: 'pin limit reached' });
  await snapshotPins(config);
  await sendPinsSaved(config, res);
}

/**
 * `POST /api/pins/order` `{order}` — the whole pin list in its new order. Same token gate as `POST /api/pins`, but no membership check against the
 * enumerated projects: a permutation of the stored list cannot add a dir, which is the property that check protects. Anything but an exact permutation
 * is a 409, so a stale tab can neither drop nor resurrect a pin. Success answers with the fresh `GET /api/pins` payload.
 */
export async function servePinsOrder(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<PinOrderRequest> | null;
  if (!body || !Array.isArray(body.order) || !body.order.every(d => typeof d === 'string')) {
    return sendBadBody(res, { error: 'expected {order: string[]}' });
  }
  const pins = trySave(res, () => setPinOrder(body.order));
  if (pins === undefined) return;
  if (pins === null) return sendJson(res, 409, { error: 'pins changed — reload' });
  await snapshotPins(config);
  await sendPinsSaved(config, res);
}

/**
 * `POST /api/open-folder` `{path}` — open a pinned project's folder in Finder on the server host (management redesign spec §6.3). The method check is the
 * router's. This launches a process on the host from a request that may come over LAN or the tailnet, so beyond the write gate the path must string-equal the
 * path of a stored pin ({@link pinWithPath}, so a pinned linked worktree counts): nothing is joined or normalised, so the request can name only a folder the
 * user pinned. The platform gate sits before the pin read so a non-macOS host answers 501 without listing anything.
 */
export async function serveOpenFolder(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<OpenFolderRequest> | null;
  if (!body || typeof body !== 'object' || typeof body.path !== 'string' || body.path === '') {
    return sendBadBody(res, { error: 'expected {path: string}' });
  }
  const { path } = body;
  if (!canOpenFolder()) return sendJson(res, 501, { error: 'open folder needs macOS' });
  // A pin's path is absolute; a relative or `-`-prefixed value never names one, so it is refused before the pin list is even read.
  if (!nodePath.isAbsolute(path)) return sendJson(res, 403, { error: 'not a pinned project' satisfies OpenFolderError });
  let rows: Awaited<ReturnType<typeof readPinRows>>;
  try {
    rows = await readPinRows(config);
  } catch (e) {
    console.error(`[dashboard] open folder failed: ${(e as Error).message}`);
    return sendJson(res, 500, { error: 'pins read failed' });
  }
  if (!pinWithPath(rows, r => r.path === path)) return sendJson(res, 403, { error: 'not a pinned project' satisfies OpenFolderError });
  try {
    await openFolder(path);
  } catch (e) {
    console.error(`[dashboard] open folder failed: ${(e as Error).message}`);
    return sendJson(res, 500, { error: 'open failed' satisfies OpenFolderError });
  }
  sendJson(res, 200, { ok: true } satisfies OpenFolderResponse);
}

/* -------------------------------------------------- routines (docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md §HTTP) */

/** The wrapper takes `--only` as argv; a list longer than any pin set is refused rather than handed to a spawn. */
const ONLY_MAX = 200;
const ROUTINE_WINDOWS: readonly RoutineRunsWindow[] = [7, 30, 90];
/** Keyed by the shared union, so a state added to `RoutineRunState` is a type error here until the filter accepts it. */
const RUN_OUTCOMES: Record<RoutineRunState, true> = { running: true, ok: true, failed: true, lost: true, refused: true };
/** The search params of `GET /api/routines/runs`, each name checked against `RoutineRunsQuery`'s keys. */
const RUNS_PARAM: { [K in keyof RoutineRunsQuery]: K } = {
  days: 'days', job: 'job', outcome: 'outcome', runner: 'runner', limit: 'limit', focus: 'focus'
};
/** How many runs `GET /api/routines/runs` sends when `limit` is absent or unusable, and the most it sends whatever `limit` says (`SCAN_CAPS`' reason). */
export const RUNS_LIMIT = { page: 100, max: 1000 } as const;

/** `limit` as a whole number from 0 up — 0 is a valid ask, for the stats alone — clamped to {@link RUNS_LIMIT}. */
function runsLimit(raw: string | null): number {
  return raw !== null && /^\d+$/.test(raw) ? Math.min(Number(raw), RUNS_LIMIT.max) : RUNS_LIMIT.page;
}

/**
 * The checks every job-scoped routine write makes after the write gate: the name (400, nothing touched) and ownership (409 — only the owning server
 * writes job files, installs or runs, spec §Owning server). True when it has answered and the caller must return.
 */
function refuseRoutineWrite(res: ServerResponse, name?: string): boolean {
  if (name !== undefined && !NAME_RE.test(name)) { sendJson(res, 400, { error: 'bad name' }); return true; }
  if (!isOwner()) { sendJson(res, 409, { error: 'not-owner' satisfies RoutineWriteError }); return true; }
  return false;
}

/** The pins as the wrapper will see them in `pins.json`, for `checkPins`: the same rows `GET /api/pins` lists. */
async function pinSnapshot(config: Config): Promise<PinSnapshot[]> {
  return (await readPinRows(config))
    .map(r => ({ dirName: r.dirName, name: r.name, path: r.path, listed: r.listed }));
}

/**
 * `parseJob` plus the ambiguous-pin check against the pins of this machine now — what PUT, POST, `/validate` and a redacted read all run. A pin read that
 * throws is not caught here: a validation that cannot see the pins must not report "no pin errors", so each caller answers it as a 500 through
 * {@link validateOr500}. A settings file that cannot be read does not throw: `settings.ts` answers it with no pins, and so no pin error is found.
 */
async function validateRoutineText(config: Config, name: string, text: string): Promise<{ job: RoutineJob | null; errors: JobError[] }> {
  const parsed = parseJob(name, text, machineName(config).name);
  if (!parsed.job) return parsed;
  const pinErrors = checkPins(parsed.job, await pinSnapshot(config));
  return pinErrors.length > 0 ? { job: null, errors: pinErrors } : parsed;
}

/** {@link validateRoutineText}, or null once a throw has been answered `500 {error: 'validate failed'}`. */
async function validateOr500(config: Config, name: string, text: string, res: ServerResponse): Promise<Awaited<ReturnType<typeof validateRoutineText>> | null> {
  try {
    return await validateRoutineText(config, name, text);
  } catch (e) {
    console.error('[dashboard] routine validate failed:', (e as Error).message);
    sendJson(res, 500, { error: 'validate failed' });
    return null;
  }
}

/** The drawer's one-line reading of a valid job: when, how, where. */
function routineSummary(job: RoutineJob): string {
  const cron = parseCron(job.cron);
  const when = cron.ok ? describeCron(cron.cron) : job.cron;
  const where = job.foreach === 'pinned' ? 'every pinned repo'
    : Array.isArray(job.foreach) ? `${job.foreach.length} repo${job.foreach.length === 1 ? '' : 's'}`
      : job.cwd ?? 'your home folder';
  return [when, job.run, where, job.enabled || isManualCron(job.cron) ? null : 'paused'].filter(Boolean).join(' · ');
}

/** Whether the OS holds a job for `name`, read off a planned report. A bare report (not owner, no plugin, bad machine) knows nothing: false. */
export function installedFrom(report: ReconcileReport, name: string, desired: boolean): boolean {
  const planned = report.state !== 'not-owner' && report.state !== 'no-plugin' && report.state !== 'bad-machine'
    && !(report.state === 'failed' && report.changes.length === 0 && report.unchanged === 0);
  if (!planned) return false;
  const change = report.changes.find(c => c.name === name);
  if (!change) return desired;
  if (change.action === 'install') return false;
  if (change.action === 'pending') return change.why === 'running' || change.why === UNREAD;
  return true;
}

function nextFire(job: RoutineJob, now: Date): string | null {
  const cron = parseCron(job.cron);
  return cron.ok ? nextAfter(cron.cron, now)?.toISOString() ?? null : null;
}

/**
 * A job file as any peer may read it: its text, and every part of the parse and of the errors that repeats free text, with secrets redacted (#1009). Never
 * for a text that goes back to disk.
 */
function publicJob(stored: StoredJob): StoredJob {
  const { job } = stored;
  const orNull = (s: string | null): string | null => (s === null ? null : scrubSecretText(s));
  return {
    ...stored,
    text: scrubSecretText(stored.text),
    job: job && {
      ...job, body: scrubSecretText(job.body), script: orNull(job.script), when: orNull(job.when), allowedTools: job.allowedTools?.map(scrubSecretText) ?? null
    },
    errors: stored.errors.map(e => ({ ...e, message: scrubSecretText(e.message) }))
  };
}

/** `GET /api/routines` — the ledger. Read-only and open to every peer; plans reconcile against the OS (no writes), and folds the log for pushes. */
export async function serveRoutines(config: Config, res: ServerResponse): Promise<void> {
  try {
    const machine = machineName(config).name;
    const dir = routineDirs(config).routines;
    const stored = readJobs(dir, machine);
    const runs = runsReader(config).read();
    foldForPush(config, runs);
    const plan = await planReconcileCached(config);
    // The plan re-reads the OS at most every few seconds (`PLAN_TTL_MS`); a failed apply's message would otherwise vanish behind the drift it left.
    const last = lastReconcile();
    const reconcile = plan.state === 'drift' && plan.error === null && last?.state === 'failed' ? { ...plan, error: last.error } : plan;
    const now = new Date();
    const jobs: RoutineJobRow[] = stored.map(s => {
      const desired = s.job !== null && scheduled(s.job);
      return {
        ...publicJob(s),
        installed: installedFrom(reconcile, s.name, desired),
        nextAt: desired && s.job ? nextFire(s.job, now) : null,
        last: runs.find(r => r.job === s.name && r.state !== 'running') ?? null,
        running: runs.find(r => r.job === s.name && r.state === 'running') ?? null
      };
    });
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    sendJson(res, 200, { machine, dir, owner: ownerStatus(), reconcile, jobs, timeZone } satisfies RoutinesResponse);
  } catch (e) {
    console.error('[dashboard] routines read failed:', (e as Error).message);
    sendJson(res, 500, { error: 'routines read failed' });
  }
}

/**
 * `GET /api/routines/runs?days=30&limit=100&job=&outcome=&runner=&focus=` — the newest `limit` folded runs of the window, newest first, how many matched, and
 * the stats of the whole window. `days` outside 7 | 30 | 90 reads as 30. `runner` is looked up in the job's file (a run carries none), so a run of a job whose
 * file is gone is excluded once that filter is set. `focus` names one run to send although it is older than the page; it still has to match the filters.
 */
export function serveRoutineRuns(config: Config, params: URLSearchParams, res: ServerResponse): void {
  try {
    const rawDays = Number(params.get(RUNS_PARAM.days));
    const days = ROUTINE_WINDOWS.find(d => d === rawDays) ?? 30;
    const job = params.get(RUNS_PARAM.job) || null;
    const outcome = params.get(RUNS_PARAM.outcome) || null;
    if (outcome !== null && !Object.hasOwn(RUN_OUTCOMES, outcome)) return sendJson(res, 400, { error: 'bad outcome' });
    const runner = params.get(RUNS_PARAM.runner) || null;
    const all = runsReader(config).read();
    foldForPush(config, all);
    const runnerOf = new Map(readJobs(routineDirs(config).routines, machineName(config).name).map(s => [s.name, s.job?.run ?? null]));
    const scoped = all.filter(r => (job === null || r.job === job) && (runner === null || runnerOf.get(r.job) === runner));
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();
    const matches = scoped.filter(r => {
      const t = Date.parse(r.startedAt);
      return Number.isFinite(t) && t >= from && (outcome === null || r.state === outcome);
    });
    const limit = runsLimit(params.get(RUNS_PARAM.limit));
    const focus = params.get(RUNS_PARAM.focus) || null;
    const older = focus === null ? undefined : matches.slice(limit).find(r => r.id === focus);
    const runs = [...matches.slice(0, limit), ...(older ? [older] : [])];
    sendJson(res, 200, { runs, matched: matches.length, stats: computeStats(scoped, days, now) } satisfies RoutineRunsResponse);
  } catch (e) {
    console.error('[dashboard] routine runs read failed:', (e as Error).message);
    sendJson(res, 500, { error: 'routine runs read failed' });
  }
}

/**
 * `GET /api/routines/:name` — the file and its parse. Raw for a peer that may write, since the editor saves what it loaded; every other peer gets
 * {@link publicJob} marked `redacted`, with an `mtimeMs` no file has, so a page that saves that text all the same is refused as `changed`. Its errors are the
 * ones `/validate` finds in the raw file, pins included: that page cannot ask for them, having only the text with its secrets cut out.
 */
export async function serveRoutineRead(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!NAME_RE.test(name)) return sendJson(res, 400, { error: 'bad name' });
  const stored = readJobs(routineDirs(config).routines, machineName(config).name).find(s => s.name === name);
  if (!stored) return sendJson(res, 404, { error: 'no such job' });
  if (mayWrite(config, req)) return sendJson(res, 200, stored satisfies RoutineFile);
  const checked = await validateOr500(config, name, stored.text, res);
  if (checked) sendJson(res, 200, { ...publicJob({ name, text: stored.text, mtimeMs: 0, ...checked }), redacted: true } satisfies RoutineFile);
}

/** Answers a {@link writeJob} refused because the file is not the one the save was made from: `404` when it is gone, `409 changed` when it moved. */
function refusedStale(res: ServerResponse, e: unknown): boolean {
  if (!(e instanceof RoutineStoreError)) return false;
  if (e.code === 'gone') { sendJson(res, 404, { error: 'no such job' }); return true; }
  if (e.code === 'changed') { sendJson(res, 409, { error: 'changed' satisfies RoutineWriteError }); return true; }
  return false;
}

/**
 * `PUT /api/routines/:name` `{text, mtimeMs?}` — replace an existing job's file. Validated first; `422 {errors}` writes nothing. `mtimeMs` is the
 * file's mtime when the editor loaded it: a file that has moved since (another device, an editor) is `409 {error: 'changed'}` and stays as it is.
 * Without it whatever version is there is replaced, as for an older client. Both are checked again at the write, because validation can wait seconds for the
 * startup warms (#860); a file deleted meanwhile is `404` and stays deleted.
 */
export async function serveRoutineWrite(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res, name)) return;
  const body = await readJsonBody(req) as Unvalidated<RoutineWriteRequest> | null;
  if (!body || typeof body !== 'object' || typeof body.text !== 'string' || (body.mtimeMs !== undefined && typeof body.mtimeMs !== 'number')) {
    return sendBadBody(res, { error: 'expected {text: string, mtimeMs?: number}' });
  }
  const dir = routineDirs(config).routines;
  const stored = readJobs(dir, machineName(config).name).find(s => s.name === name);
  if (!stored) return sendJson(res, 404, { error: 'no such job' });
  if (body.mtimeMs !== undefined && body.mtimeMs !== stored.mtimeMs) return sendJson(res, 409, { error: 'changed' satisfies RoutineWriteError });
  const checked = await validateOr500(config, name, body.text, res);
  if (!checked) return;
  const { job, errors } = checked;
  if (!job) return sendJson(res, 422, { errors } satisfies RoutineErrorsResponse);
  try {
    writeJob(dir, name, body.text, body.mtimeMs === undefined ? 'present' : { mtimeMs: body.mtimeMs });
  } catch (e) {
    if (refusedStale(res, e)) return;
    console.error('[dashboard] routine write failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'write failed' });
  }
  sendJson(res, 200, { job, reconcile: await applyReconcile(config) } satisfies RoutineWriteResponse);
}

/** `POST /api/routines` `{name, text}` — a new job: `409` when the file exists, else validated and written like PUT. */
export async function serveRoutineCreate(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<RoutineCreateRequest> | null;
  if (!body || typeof body !== 'object' || typeof body.name !== 'string' || typeof body.text !== 'string') {
    return sendBadBody(res, { error: 'expected {name: string, text: string}' });
  }
  const { name, text } = body;
  if (refuseRoutineWrite(res, name)) return;
  const dir = routineDirs(config).routines;
  if (readJobs(dir, machineName(config).name).some(s => s.name === name)) return sendJson(res, 409, { error: 'exists' satisfies RoutineWriteError });
  const checked = await validateOr500(config, name, text, res);
  if (!checked) return;
  const { job, errors } = checked;
  if (!job) return sendJson(res, 422, { errors } satisfies RoutineErrorsResponse);
  try {
    writeJob(dir, name, text, 'absent');
  } catch (e) {
    if (e instanceof RoutineStoreError && e.code === 'exists') return sendJson(res, 409, { error: 'exists' satisfies RoutineWriteError });
    console.error('[dashboard] routine create failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'write failed' });
  }
  sendJson(res, 200, { job, reconcile: await applyReconcile(config) } satisfies RoutineWriteResponse);
}

/** `DELETE /api/routines/:name` — remove the file and reconcile; the run log keeps the job's rows. */
export async function serveRoutineDelete(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res, name)) return;
  let removed: boolean;
  try {
    removed = deleteJob(routineDirs(config).routines, name);
  } catch (e) {
    console.error('[dashboard] routine delete failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'delete failed' });
  }
  if (!removed) return sendJson(res, 404, { error: 'no such job' });
  sendJson(res, 200, { reconcile: await applyReconcile(config) } satisfies RoutineWriteResponse);
}

/** `PATCH /api/routines/:name` `{enabled}` — rewrite the `enabled:` line only (every other byte kept), then reconcile. */
export async function serveRoutinePatch(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res, name)) return;
  const body = await readJsonBody(req) as Unvalidated<RoutinePatch> | null;
  if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') return sendBadBody(res, { error: 'expected {enabled: boolean}' });
  const dir = routineDirs(config).routines;
  const stored = readJobs(dir, machineName(config).name).find(s => s.name === name);
  if (!stored) return sendJson(res, 404, { error: 'no such job' });
  // An unparseable file has no trustworthy `enabled:` line to rewrite; the drawer fixes it through PUT.
  if (!stored.job) return sendJson(res, 422, { errors: stored.errors } satisfies RoutineErrorsResponse);
  const text = serializeEnabled(stored.text, body.enabled);
  try {
    writeJob(dir, name, text, { mtimeMs: stored.mtimeMs });
  } catch (e) {
    if (refusedStale(res, e)) return;
    console.error('[dashboard] routine toggle failed:', (e as Error).message);
    return sendJson(res, 500, { error: 'write failed' });
  }
  sendJson(res, 200, { job: parseJob(name, text, machineName(config).name).job, reconcile: await applyReconcile(config) } satisfies RoutineWriteResponse);
}

/** `POST /api/routines/reconcile` `{apply?}` — the diff, applied when `apply` is true. The plugin sync script posts `{apply: true}`. */
export async function serveRoutineReconcile(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res)) return;
  const body = await readJsonBody(req) as Unvalidated<RoutineReconcileRequest> | null;
  try {
    sendJson(res, 200, body && typeof body === 'object' && body.apply === true ? await applyReconcile(config) : await planReconcile(config));
  } catch (e) {
    console.error('[dashboard] routine reconcile failed:', (e as Error).message);
    sendJson(res, 500, { error: 'reconcile failed' });
  }
}

/** `POST /api/routines/:name/run` `{only?: string[]}` — Run now (`routine-run.ts`); its answers map 1:1 onto HTTP. */
export async function serveRoutineRun(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res, name)) return;
  // Fail closed: a body that did not arrive whole, or did not parse, is refused rather than read as "no `only`", which would run every pin.
  const raw = await readBody(req, BODY_CAP);
  if (!raw.ok) return sendBadBody(res, { error: 'bad body' });
  let only: unknown;
  if (raw.bytes.length > 0) {
    let body: unknown;
    try { body = JSON.parse(raw.bytes.toString('utf8')); } catch { return sendBadBody(res, { error: 'bad body' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendBadBody(res, { error: 'bad body' });
    // No `only` key is a whole run; anything under the key, null included, is `runJob`'s to judge.
    only = 'only' in body ? (body as Unvalidated<RoutineRunRequest>).only : undefined;
  }
  // `runJob` reads `[]` as every pin; over HTTP an empty selection is a caller bug, not a request for a whole run.
  if (Array.isArray(only) && (only.length === 0 || only.length > ONLY_MAX)) return sendJson(res, 400, { error: 'bad-only' satisfies RoutineWriteError });
  try {
    const result = await runJob(config, name, only);
    if (result.status === 202) return sendJson(res, 202, { run: result.run } satisfies RoutineRunResponse);
    if (result.status === 404) return sendJson(res, 404, { error: 'no such job' });
    sendJson(res, result.status, { error: result.error });
  } catch (e) {
    console.error('[dashboard] routine run failed:', (e as Error).message);
    sendJson(res, 500, { error: 'spawn-failed' satisfies RoutineWriteError });
  }
}

/** `POST /api/routines/:name/stop` — SIGTERM the job's live wrapper: `204`, or `409 not-running`. */
export async function serveRoutineStop(config: Config, name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  if (refuseRoutineWrite(res, name)) return;
  const result = stopJob(config, name);
  if (result.status === 204) {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return void res.end();
  }
  sendJson(res, 409, { error: result.error });
}

/**
 * `POST /api/routines/reveal` `{name?}` — open the routines folder in Finder (macOS only, `501` elsewhere), with `<name>.md` selected when a name is sent.
 * The folder comes from config, never the request; a name must match the job-name rule before it is joined onto it, so it cannot climb out.
 */
export async function serveRoutineReveal(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (refuseWrite(config, req, res)) return;
  const body = await readJsonBody(req) as Unvalidated<RoutineRevealRequest> | null;
  // A body that is not a JSON object is a bad body, not "no name": read as `{}` it would open the folder for a malformed or over-cap request.
  if (!body || typeof body !== 'object' || Array.isArray(body)) return sendBadBody(res, { error: 'expected {name?: string}' });
  const name = body.name;
  if (name !== undefined && typeof name !== 'string') return sendBadBody(res, { error: 'expected {name?: string}' });
  if (refuseRoutineWrite(res, name)) return;
  if (!canOpenFolder()) return sendJson(res, 501, { error: 'reveal needs macOS' });
  const dir = routineDirs(config).routines;
  if (!fs.existsSync(dir)) return sendJson(res, 404, { error: 'no routines folder' });
  const file = name === undefined ? null : nodePath.join(dir, `${name}.md`);
  if (file !== null && !fs.existsSync(file)) return sendJson(res, 404, { error: 'no such job' });
  try {
    await (file === null ? openFolder(dir) : revealFile(file));
  } catch (e) {
    console.error(`[dashboard] routines reveal failed: ${(e as Error).message}`);
    return sendJson(res, 500, { error: 'open failed' satisfies OpenFolderError });
  }
  sendJson(res, 200, { ok: true } satisfies OkResponse);
}

/**
 * `POST /api/routines/validate` `{text, name?}` — what the drawer calls as the user types. Read-only, so outside the write gate: it parses and checks pins,
 * and touches no file. Without a `name` the file is judged under a neutral one, so the name rules stay the Name field's.
 */
export async function serveRoutineValidate(config: Config, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req) as Unvalidated<RoutineValidateRequest> | null;
  if (!body || typeof body !== 'object' || typeof body.text !== 'string') return sendBadBody(res, { error: 'expected {text: string}' });
  const name = typeof body.name === 'string' ? body.name : 'untitled';
  const checked = await validateOr500(config, name, body.text, res);
  if (!checked) return;
  const { job, errors } = checked;
  sendJson(res, 200, { errors, summary: job ? routineSummary(job) : null, nextAt: job ? nextFire(job, new Date()) : null } satisfies RoutineValidateResponse);
}

/**
 * `GET /api/sessions/:id/row` — one `Session` row for any transcript `resolveTranscript` resolves, whatever its age: a routine run's `session →` opens
 * the chat drawer with it. No lookback, the liveness set null (fail open) but this server's stop marks applied, no wait sets, and none of the list's skips, so a run the list would hide
 * still opens. `404` only when no transcript exists.
 */
export async function serveSessionRow(config: Config, id: string, res: ServerResponse): Promise<void> {
  if (!ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
  try {
    // The desktop-owned ids below sweep the store: wait for the startup warm rather than classify it here, as the sessions poll does (#662).
    await desktopStoreReady();
    const ref = resolveTranscript(projectsRoot(), id);
    if (!ref) return sendJson(res, 404, { error: 'no such session' });
    const desktop = desktopStoreIds();
    const row = await buildSessionRowAsync(ref, {
      now: Date.now(), activeWindowMin: config.activeWindowMin, liveCwds: null,
      lessons: config.showAnalytics === false ? null : readSessionAnalyticsLog(), desktopOwnedIds: desktop.live,
      accountOf: rowAccounts(desktop.accounts),
      handOverFailedIds: handOverFailedIds(),
      // The one liveness fact this route has: a session this server stopped is gone, and with `liveCwds` null nothing else would say so.
      stoppedAt: stoppedSessions(Date.now(), config.activeWindowMin * 60_000)
    });
    if (!row) return sendJson(res, 500, { error: 'transcript unreadable' });
    sendJson(res, 200, row satisfies Session);
  } catch (e) {
    console.error('[dashboard] session row failed:', (e as Error).message);
    sendJson(res, 500, { error: 'session row failed' });
  }
}

/* -------------------------------------------------- analytics endpoint */

/**
 * `GET /api/analytics` — the last N sessions `/kaizen` has logged, newest-first,
 * each enriched with the analyzer's read of its transcript (memoised until the transcript or its subagents change). Read-only; `/kaizen` is the
 * sole producer. Not polled; fetched on section mount and manual refresh. Fails
 * open to an empty list.
 */
export async function serveAnalytics(config: Config, res: ServerResponse): Promise<void> {
  const body: AnalyticsResponse = { generatedAt: new Date().toISOString(), keep: config.analyticsKeep, reports: [] };
  try {
    body.reports = await listReports(config.analyticsKeep);
    const review = reviewStatus();
    body.lastReviewAt = review.lastReviewAt;
    body.reviewDue = review.reviewDue;
  } catch (e) {
    console.error('[dashboard] analytics list failed:', (e as Error).message);
    body.error = true;
  }
  sendJson(res, 200, body);
}
