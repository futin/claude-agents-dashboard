/**
 * scan-snapshot.ts — one scan of the session rows with every RAM-store injection applied: the held question, plan and reply-window ids, permission waits,
 * the desktop app's archived ids and the Stop states. The scan half of `GET /api/sessions`, and what the hub's sessions widget reads, so it lives here and
 * not in the router: a lib module importing `api.ts` would close a cycle through every route the router pulls in.
 */

import { machineAccounts, rowAccounts } from './account-of.js';
import { desktopStoreIds, desktopStoreReady } from './archived.js';
import { readAgentsCachedAsync } from './agents-cache.js';
import type { Config } from './config.js';
import { handOverFailedIds } from './handover.js';
import { messageSessionIds } from './messages.js';
import { pendingSessionIds, sweepDecided as sweepDecidedPending } from './pending.js';
import { permissionWaits } from './permissions.js';
import { planSessionIds, sweepDecided as sweepDecidedPlans } from './plans.js';
import {
  findTranscript, lastMessageMs, lookbackRefs, parentsWithFreshSubagents, probeProcesses, projectsRoot, scanCandidates, scanSessions, warmSubagentVerdicts
} from './scan.js';
import type { ProcProbe, ScanOptions, TranscriptRef } from './scan.js';
import { buildSessionRowAsync } from './session-row.js';
import { lookAtFolders } from './session-folder.js';
import { stopStates, stoppedSessions } from './spawn.js';
import { warmSessionTasks } from './tasks.js';
import { launchCwd, readTranscript, warmLaunchCwds, warmTranscripts } from './transcript.js';
import { warmRepoNames } from './worktree-repo.js';
import { resolveTranscript, sharedListing, warmListing } from './transcript-listing.js';
import type { Session, SessionsResponse } from '../../shared/types.js';

/**
 * Release held question/plan waits whose session has moved on — the terminal
 * card decided it. The CLI renders that card *alongside* the hook and, when the
 * card wins, abandons the hook without killing it: `curl` stays connected, so no
 * socket closes and neither store hears anything. Without this the entry sits
 * out its whole deadline (up to 10 min) with the dashboard still offering an
 * answer nothing will read.
 *
 * Runs off the scan tick and only while holds exist, so an idle server does no
 * extra IO — the same shape as the stores' idle reaper in `wait-store.ts`. One transcript read
 * per held wait, and there is at most one per session; the ids resolve from the
 * scan's own listing, so a held wait costs no directory walk. It runs before the poll's own warm, so it warms the files it reads first: cold, a long
 * transcript would be searched whole in one turn (#1018). The stores are read again after that await, so a wait answered meanwhile is not touched.
 */
async function sweepTerminalDecisions(root: string, transcripts: readonly TranscriptRef[]): Promise<void> {
  const held = new Set([...pendingSessionIds(), ...planSessionIds()]);
  if (held.size === 0) return;
  await warmTranscripts([...held].flatMap(id => findTranscript(root, id, transcripts)?.file ?? []));
  const movedOn = (sessionId: string, askedAtMs: number): boolean => {
    const ms = lastMessageMs(root, sessionId, transcripts);
    return ms !== null && ms > askedAtMs;
  };
  sweepDecidedPending(movedOn);
  sweepDecidedPlans(movedOn);
}

/**
 * How long a finished process probe answers every reader. Under the 3 s client poll, so one tab still gets a fresh probe on each poll, while a second
 * tab and the hub tile inside the same second share it. Serving a stale probe instead would show a just-launched session `idle` for a whole poll.
 */
export const PROBE_TTL_MS = 1000;

/**
 * How old a held transcript listing the poll may read, for the same reason as {@link PROBE_TTL_MS}: under the 3 s poll, so one tab still lists fresh on
 * every poll, while a second tab and the hub tile inside the same second share one walk.
 */
export const POLL_LISTING_MAX_AGE_MS = 1000;

let probeInFlight: Promise<ProcProbe> | null = null;
let lastProbe: { probe: ProcProbe; doneAt: number } | null = null;
let probeClock: () => number = Date.now;

/** Test seam: forget the cached and in-flight probe, and optionally swap the clock the TTL and the poll's listing age read. */
export function resetProcProbeCache(clock: () => number = Date.now): void {
  probeInFlight = null;
  lastProbe = null;
  probeClock = clock;
}

/**
 * The process probe every `/api/sessions` reader shares: a call while one runs joins it, and one within {@link PROBE_TTL_MS} of its completion reuses
 * its answer. null when the config switches the probe off (Docker, where `ps` sees only the container).
 */
export function sharedProcProbe(config: Config): Promise<ProcProbe | null> {
  if (config.skipProcScan) return Promise.resolve(null);
  if (probeInFlight) return probeInFlight;
  if (lastProbe && probeClock() - lastProbe.doneAt < PROBE_TTL_MS) return Promise.resolve(lastProbe.probe);
  const run = probeProcesses()
    .then(probe => { lastProbe = { probe, doneAt: probeClock() }; return probe; })
    .finally(() => { probeInFlight = null; });
  probeInFlight = run;
  return run;
}

/**
 * The task warm the server kicks at startup beside the desktop-store and cwd warms: the default rows' task folds (no project filter, the configured
 * `maxSessions`) over the held listing, so the first poll usually finds them done. Never rejects.
 */
export async function warmDefaultSessionTasks(config: Config): Promise<void> {
  try {
    await desktopStoreReady();
    const root = projectsRoot();
    await warmListing(root, probeClock(), POLL_LISTING_MAX_AGE_MS);
    const transcripts = sharedListing(root, probeClock(), POLL_LISTING_MAX_AGE_MS);
    await warmPoll(config, { archivedIds: desktopStoreIds().archived, root, transcripts });
  } catch { /* best-effort: the poll's own warm covers what this missed */ }
}

/**
 * Everything the synchronous scan would otherwise read cold, read first in slices (#721): the lookback's heads (`scanCandidates`' project pre-filter),
 * then the candidate pool's task folds and tails (`scanSessions`' rows), then the agent fold of each candidate with a fresh subagent file (#790) and those
 * parents' subagent verdicts (#891) — what `subagentRunning` would otherwise fold and parse synchronously. The scan after it then reads only what was
 * appended since. An account filter picks its pool by the tails themselves, so under one the whole lookback's tails go first. Answers which of the
 * candidates' folders stand, for the scan's `folderStands`.
 */
async function warmPoll(config: Config, options: ScanOptions): Promise<(cwd: string) => boolean> {
  const lookback = lookbackRefs(config, options);
  await warmLaunchCwds(lookback);
  // Before `scanCandidates`, whose project filter names each one by its repo.
  await warmRepoNames(lookback.flatMap(t => launchCwd(t.file, t.size) ?? []));
  if (options.account && options.accountOf) await warmTranscripts(lookback.map(t => t.file));
  const candidates = scanCandidates(config, options).candidates;
  const files = candidates.map(t => t.file);
  await warmSessionTasks(files);
  await warmTranscripts(files);
  const parents = parentsWithFreshSubagents(candidates, Date.now());
  for (const file of parents) await readAgentsCachedAsync(file);
  await warmSubagentVerdicts(parents, Date.now());
  const parsed = files.flatMap(file => readTranscript(file) ?? []);
  // Again for the few whose head held no cwd; every other name is already known.
  await warmRepoNames(parsed.flatMap(t => t.originCwd || t.cwd || []));
  return lookAtFolders(parsed.flatMap(t => t.cwd ?? []));
}

/** Which sessions a caller wants, applied before the row limit. An `account` this machine does not list is ignored: it is another machine's. */
export interface ScanFilter { projects?: ReadonlySet<string> | null; account?: string | null }

/** One scan of the session rows with every RAM-store injection applied — what `/api/sessions` serves before launches and usage are attached. */
export async function scanSnapshot(config: Config, filter: ScanFilter = {}): Promise<SessionsResponse> {
  const { projects } = filter;
  // A desktop-store warm still running (the first poll after a restart) is awaited, not raced: reading the store now would classify every record the
  // warm has not reached synchronously, holding the loop for seconds. The poll answers later instead of guessing the desktop-owned set. First, so the
  // probe and listing below are taken after the wait, not seconds before it.
  await desktopStoreReady();
  const proc = await sharedProcProbe(config);
  const root = projectsRoot();
  // One listing shared by the sweep and the scan: the held listing every request path reads (`transcript-listing.ts`), walked afresh once it is over
  // POLL_LISTING_MAX_AGE_MS old. A held one may predate this request's probe by up to that age; the poll accepts that lag, as it does the probe's TTL.
  // A root's first walk stats every file, so it is made in slices first (`warmListing`, #721).
  await warmListing(root, probeClock(), POLL_LISTING_MAX_AGE_MS);
  const transcripts = sharedListing(root, probeClock(), POLL_LISTING_MAX_AGE_MS);
  // Before the scan, not after: a wait the terminal already decided must not
  // colour this tick's row blue either.
  await sweepTerminalDecisions(root, transcripts);
  // One sweep of the desktop app's store for all it answers (#721): two readers each re-stat every record.
  const desktop = desktopStoreIds();
  // The scan below reads heads, task folds and tails synchronously; cold (the first poll after a restart, a newly listed session) that held the loop for
  // whole files. Read exactly what it will read in slices first (#721).
  const accountOf = rowAccounts(desktop.accounts);
  const account = filter.account && machineAccounts().accounts.some(a => a.accountUuid === filter.account) ? filter.account : null;
  const folderStands = await warmPoll(config, { archivedIds: desktop.archived, projects, accountOf, account, root, transcripts });
  // pendingIds comes from the RAM store, not disk: a question held by the
  // AskUserQuestion hook is flagged on its row before the transcript knows
  // about it, so it's visible without opening the chat drawer. planIds and
  // messageIds are the same thing, for a held ExitPlanMode call and a held
  // Stop-hook reply window respectively.
  // permissionWaits likewise: a terminal permission dialog is TUI-only and
  // never reaches the transcript, so the Notification hook is the only way the
  // scan can know a session is parked on one.
  // archivedIds mirrors the desktop app's own list: "delete" there is an
  // archive that leaves the transcript on disk, so without this the row keeps
  // showing until it ages out of the lookback window. Read here, not in
  // scan.ts, so the scan stays free of the app's store (see archived.ts).
  return scanSessions(config, {
    proc,
    pendingIds: pendingSessionIds(),
    planIds: planSessionIds(),
    messageIds: messageSessionIds(),
    permissionWaits: permissionWaits(),
    archivedIds: desktop.archived,
    desktopOwnedIds: desktop.live,
    accountOf,
    account,
    handOverFailedIds: handOverFailedIds(),
    folderStands,
    // stopStates is the same injection again, and the only one that is not a
    // hint about a wait: it says which rows this server can actually signal,
    // so the Stop control is offered only where it would work.
    stopStates: stopStates(),
    // Same store: the ids it stopped, so a row stopped mid-turn reads dead even when another session keeps its cwd live.
    stoppedAt: stoppedSessions(Date.now(), config.activeWindowMin * 60_000),
    projects,
    root,
    transcripts
  });
}

/** One session's status as the list would show it now, or null when it has no readable transcript. */
export async function sessionStatus(config: Config, id: string): Promise<Session['status'] | null> {
  await desktopStoreReady();
  const probe = await sharedProcProbe(config);
  const ref = resolveTranscript(projectsRoot(), id);
  if (!ref) return null;
  const now = Date.now();
  const row = await buildSessionRowAsync(ref, {
    now, activeWindowMin: config.activeWindowMin, liveCwds: probe?.liveCwds ?? null, liveSessionIds: probe?.liveSessionIds ?? null, lessons: null,
    pendingIds: pendingSessionIds(), planIds: planSessionIds(), messageIds: messageSessionIds(), permissionWaits: permissionWaits(),
    stopStates: stopStates(), stoppedAt: stoppedSessions(now, config.activeWindowMin * 60_000)
  });
  return row?.status ?? null;
}
