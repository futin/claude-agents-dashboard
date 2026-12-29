import {
  DESKTOP_FAILED_TEXT, DESKTOP_HANDOVER_FAILED_TEXT, DESKTOP_OPENED_TEXT, DESKTOP_OWNED_TEXT, DESKTOP_STOP_FIRST_TEXT,
} from './launchSurface';
import { NEEDS_TOKEN_TEXT } from './answerToken';
import type { Session, SpawnError } from '../../../shared/types';

/** The two spawn errors this file words, typed by the shared union so a reworded one fails the typecheck here and in `server/api.ts`. */
const OPEN_FAILED: SpawnError = 'open failed';
const STILL_RUNNING: SpawnError = 'session is still running';

/** A session this dashboard may drive: a headless one the desktop app has not taken over. `handOverState` alone answers the two halves apart. */
export function oursToDrive(session: Pick<Session, 'surface' | 'desktopOwned'>): boolean {
  return session.surface === 'dashboard' && !session.desktopOwned;
}

/** The turn is over, or was cut short. Says nothing about the process, which can outlive its turn. */
export function turnOver(session: Pick<Session, 'status'>): boolean {
  return session.status === 'idle' || session.status === 'incomplete';
}

/**
 * Should the chat drawer offer the resume composer for this session?
 *
 * Pure — the drawer computes the inputs, this decides. Eligible means:
 *
 *  - spawn is actually available (strict `true`; an unknown health snapshot
 *    hides the composer rather than offering a button that can only 404),
 *  - the session is `dashboard`-surface — headless `claude -p`, the only kind
 *    `POST /api/spawn` will resume (terminal sessions stay terminal-owned),
 *  - nothing is pending: a held question, plan, or reply window means the
 *    process is alive, and its own panel is the composer to use,
 *  - no `stopState`: it is present only while this server holds a live child
 *    for the session, and resuming one would put a second writer on its
 *    transcript. `incomplete` stays eligible — it is the ordinary "your turn"
 *    state and the reason the feature exists — but a post-turn `claude -p`
 *    lingers (measured 90s+) reading `incomplete` the whole time, so status
 *    alone never meant the process was gone (`bug-19`).
 *  - no `processLive`: the server's `ps` scan found a live `claude` carrying this id that it holds no handle for (a restarted dashboard, an
 *    orchestrator or routine run, a pending background Monitor). The drawer shows a "still running" note in the composer's place instead.
 *  - the turn is over (`idle`), or was cut short (`incomplete`) — never
 *    `working` (resuming would double-run it) or `question` (alive, waiting).
 *
 *  - not `desktopOwned`: the desktop app holds the session, and `claude -p --resume` beside it would put a second writer on its transcript.
 *  - no `folderGone`: the server refuses a resume without the folder, and `goneNote` says so in the composer's place.
 *
 * The server re-checks liveness on POST (409) — the launch store for its own
 * children, a `ps` argv scan for everyone else's — so this gate is UX, not the
 * safety boundary.
 */
export function resumeEligible(
  session: Pick<Session, 'surface' | 'status' | 'stopState' | 'processLive' | 'desktopOwned' | 'folderGone'>,
  holds: { question: boolean; plan: boolean; message: boolean },
  spawnAvailable: boolean | undefined
): boolean {
  if (spawnAvailable !== true) return false;
  if (!oursToDrive(session)) return false;
  if (holds.question || holds.plan || holds.message) return false;
  if (session.stopState) return false;
  if (session.processLive) return false;
  if (session.folderGone) return false;
  return turnOver(session);
}

/**
 * What the drawer's "Open in desktop app" control does for this session. `hidden` unless the host can open the app (strict `true`, like `resumeEligible`)
 * and the session is a headless `dashboard` one — terminal and cloud sessions have no `claude -p` transcript to hand over. `owned` once the app already
 * holds it. Otherwise the same liveness facts that keep the resume composer away say `stop-first`, and so does every status but the two that mean the
 * turn is over: handing over a `working` or `question` session would open a second writer on a transcript still being written. The server re-checks
 * (409) — this is UX, not the safety boundary.
 */
export function handOverState(
  session: Pick<Session, 'surface' | 'status' | 'stopState' | 'processLive' | 'desktopOwned'>,
  holds: { question: boolean; plan: boolean; message: boolean },
  desktopAvailable: boolean | undefined
): 'hidden' | 'offer' | 'stop-first' | 'owned' {
  if (desktopAvailable !== true) return 'hidden';
  if (session.surface !== 'dashboard') return 'hidden';
  if (session.desktopOwned) return 'owned';
  if (holds.question || holds.plan || holds.message) return 'stop-first';
  if (session.stopState || session.processLive) return 'stop-first';
  return turnOver(session) ? 'offer' : 'stop-first';
}

/** A hand-over's failure as the line beside the button: the 500 `open failed` becomes the fixed copy, every other server text (409s) passes through. */
export function handOverErrorText(error: string): string {
  return error === OPEN_FAILED ? DESKTOP_FAILED_TEXT : error;
}

/** The drawer's note for a `handOverFailed` row. A first turn that timed out is usually still running, so `stop-first` also says what a retry needs first. */
export function handOverFailedText(state: ReturnType<typeof handOverState>): string {
  return state === 'stop-first' ? `${DESKTOP_HANDOVER_FAILED_TEXT} ${DESKTOP_STOP_FIRST_TEXT}` : DESKTOP_HANDOVER_FAILED_TEXT;
}

/** The drawer's hand-over note while the server wants an answer token this dashboard has not stored. */
export const HANDOVER_NEEDS_TOKEN_TEXT = NEEDS_TOKEN_TEXT;

/**
 * The line beside the drawer's "Open in desktop app" control, or `null` for none. First match wins: stop-first (its failed text when the last hand-over
 * failed), owned, a token the server wants, this drawer's own spawn error, a hand-over that just succeeded, an offered session whose last hand-over failed.
 */
export function handOverNote(s: {
  handOver: ReturnType<typeof handOverState>; handOverFailed: boolean; needsToken: boolean; error: string | null; handedOver: boolean;
}): string | null {
  if (s.handOver === 'stop-first') return s.handOverFailed ? handOverFailedText(s.handOver) : DESKTOP_STOP_FIRST_TEXT;
  if (s.handOver === 'owned') return DESKTOP_OWNED_TEXT;
  if (s.needsToken) return HANDOVER_NEEDS_TOKEN_TEXT;
  if (s.error) return handOverErrorText(s.error);
  if (s.handedOver) return DESKTOP_OPENED_TEXT;
  if (s.handOver === 'offer' && s.handOverFailed) return handOverFailedText(s.handOver);
  return null;
}

/**
 * Should the drawer show the "still running" note where the resume composer would have been? True for the rows `resumeEligible` turns away only
 * because `processLive` says a process this server cannot stop still holds the session: `dashboard`, its turn over (`idle`/`incomplete`), nothing
 * held. Held panels and `working` already say the session is alive, so they get no second note. Nor does a session the desktop app holds: the composer
 * the note promises does not come back there, and the hand-over line already says who has it. Nor one whose folder is gone, for the same reason.
 */
export function stillRunningNote(
  session: Pick<Session, 'surface' | 'status' | 'stopState' | 'processLive' | 'desktopOwned' | 'folderGone'>,
  holds: { question: boolean; plan: boolean; message: boolean }
): boolean {
  if (!session.processLive || session.stopState || session.folderGone) return false;
  if (!oursToDrive(session)) return false;
  if (holds.question || holds.plan || holds.message) return false;
  return turnOver(session);
}

/**
 * Should the drawer say, where the composer would have been, that the session cannot be resumed here because its folder is gone? Asked of every session on
 * this machine whose turn is over. A lingering process or the desktop app holding it changes nothing: neither brings the folder back.
 */
export function goneNote(
  session: Pick<Session, 'surface' | 'status' | 'stopState' | 'folderGone'>,
  holds: { question: boolean; plan: boolean; message: boolean }
): boolean {
  if (!session.folderGone || session.surface === 'cloud' || session.stopState) return false;
  if (holds.question || holds.plan || holds.message) return false;
  return turnOver(session);
}

/** The folder as the note prints it: a worktree from its worktrees folder on, since the repo is already in the drawer's head; any other path in full. */
export function goneFolderText(path: string): string {
  return /\/((?:\.claude\/worktrees|\.worktrees)\/.*)$/.exec(path)?.[1] ?? path;
}

/** What the drawer says about a session whose process is still alive: the note's own text and the plain form of the server's 409. */
export const STILL_RUNNING_HINT = 'waiting on background work — resume once it exits';
export const STILL_RUNNING_DETAIL =
  'This session’s process is still running, so it cannot be resumed yet. This dashboard did not start it (or restarted since), so it cannot stop it from here. ' +
  'The composer comes back on its own once the process exits.';

/** The server's 409 for a live session, as the plain explanation; every other error passes through unchanged. */
export function resumeErrorText(error: string): string {
  return error === STILL_RUNNING ? STILL_RUNNING_DETAIL : error;
}
