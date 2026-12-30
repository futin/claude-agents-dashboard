/**
 * resume-target.ts — the one place for the resume refusal chain. A headless resume (`POST /api/spawn` with `resume`) and a desktop hand-over both ask
 * {@link resumeTarget} whether a session may be continued, and both must refuse in the same order for the same reasons. It used to be private to
 * `server/api.ts`, so its order was testable only through the HTTP handler.
 *
 * Its own module, not `spawn.ts`: the chain reads the scan, transcript, pending-socket and desktop-store modules, and `scan-snapshot.ts` imports
 * `spawn.ts`, so folding it in would risk a runtime cycle and turn a near-leaf into a hub. Why it refuses: docs/subsystems/spawn-resume.md §Two writers.
 */

import { desktopLiveSessionIds } from './archived.js';
import { getPendingMessage } from './messages.js';
import { getPending } from './pending.js';
import { getPendingPlan } from './plans.js';
import { liveSessionIds, projectsRoot, sessionSurface } from './scan.js';
import { askFolder, type FolderAnswer } from './session-folder.js';
import { hasLiveChild, listLaunching } from './spawn.js';
import { resolveTranscript } from './transcript-listing.js';
import { readTranscript, warmTranscripts } from './transcript.js';
import type { Session, SpawnError } from '../../shared/types.js';

/** The 400 a headless resume answers when the session's recorded working folder is not on disk. Not "removed": it can be on a drive that is unmounted. */
export const FOLDER_GONE = 'the session’s working folder can’t be found, so it cannot be resumed here';

/** The 503 for a folder whose drive did not answer. Refused, not tried: starting a process in it would hold this server until the drive answers. */
export const FOLDER_SILENT = 'the session’s working folder did not answer, so it cannot be resumed right now';

/** The 409 every live-process check below answers; the client words it (`resumeErrorText`). */
export const STILL_RUNNING: SpawnError = 'session is still running';

type Refusal = { refuse: { status: number; error: string } };
const refuse = (status: number, error: string): Refusal => ({ refuse: { status, error } });

/** What a launch can continue: the transcript and its parse. */
export type ResumeTarget = { t: NonNullable<ReturnType<typeof resolveTranscript>>; tr: NonNullable<ReturnType<typeof readTranscript>> };

/** The session needs a folder to run in, and the folder can be gone while the transcript stays: an /improve round's worktree is removed when its loop
 * ends. Spawning in it would fail as a misleading `spawn claude ENOENT` failed row, so refuse up front. */
function folderRefusal(cwd: string | null | undefined, folder: FolderAnswer): Refusal | null {
  if (!cwd) return refuse(400, 'session has no working directory');
  if (folder === 'silent') return refuse(503, FOLDER_SILENT);
  return folder === 'stands' ? null : refuse(400, FOLDER_GONE);
}

/** The transcript {@link resumeTarget} will read, read ahead of it: a first read asks the project's drive for its settings (`warmTranscripts`). */
export async function warmResumeTarget(rid: string): Promise<string | null> {
  const t = resolveTranscript(projectsRoot(), rid);
  if (t) await warmTranscripts([t.file]);
  return t?.file ?? null;
}

/**
 * The answer {@link resumeTarget} and {@link copyTarget} need, asked before them because it is an await and they are not. A session with no transcript or no
 * folder reads `gone`; both refuse it by its own reason first.
 */
export async function askResumeFolder(rid: string): Promise<FolderAnswer> {
  const file = await warmResumeTarget(rid);
  const cwd = file && readTranscript(file)?.cwd;
  return cwd ? askFolder(cwd) : 'gone';
}

/** A held question, plan, or reply window means the process is alive. */
function holdsWait(rid: string): boolean {
  return !!(getPending(rid) || getPendingPlan(rid) || getPendingMessage(rid));
}

/**
 * The checks a headless resume and a hand-over share, in order, ending at the first refusal; otherwise the transcript to resume. `folder` is
 * {@link askResumeFolder}'s answer for a headless resume, whose child runs in the session's cwd, and null for a hand-over, whose link carries no folder.
 * Synchronous on purpose: its caller, `serveSpawn` (server/api.ts), has already awaited the desktop-store warm (through `pinResolveOptions`) before any check here sweeps that store (#662).
 */
export function resumeTarget(rid: string, folder: FolderAnswer | null): Refusal | ResumeTarget {
  // Membership check against the enumerated transcripts, same posture as
  // resolveProject: the id never becomes a path by joining.
  const t = resolveTranscript(projectsRoot(), rid);
  if (!t) return refuse(400, 'unknown session');
  const tr = readTranscript(t.file);
  // Only `dashboard`-pill sessions (`sessionSurface`: `sdk-cli` or `claude-agents-dashboard`): a terminal
  // session is terminal-owned, and resuming one here could race a still-
  // open interactive session on the same transcript.
  if (!tr || sessionSurface(tr.entrypoint) !== 'dashboard') return refuse(400, 'only dashboard sessions can be resumed');
  // A hand-over needs no folder and is not refused for one.
  const noFolder = folder ? folderRefusal(tr.cwd, folder) : null;
  if (noFolder) return noFolder;
  // Resuming a live process would put a second writer on the same session.
  if (holdsWait(rid)) return refuse(409, STILL_RUNNING);
  // A held socket is only *one* way to be alive. A session this server
  // spawned can be mid-tool-call, or lingering after its turn (measured at
  // 90s+), holding nothing at all — and the row shows `incomplete`, which
  // the resume composer offers. Launching then would put a second `claude`
  // on one transcript AND replace the live entry in the store, dropping the
  // first child's kill handle. The store knows, so ask it.
  if (hasLiveChild(rid)) return refuse(409, STILL_RUNNING);
  // And the store can only answer for children *this* process spawned. A
  // session started from a terminal, by a second dashboard, or before the
  // last restart still reads `dashboard` and still offers resume, so the
  // fallback is the argv itself: `--session-id` / `--resume` / `-r` carry the id.
  // Ordered second because the store is free and exact while this costs a
  // `ps`. A `null` probe means "could not answer" — never a refusal. Synchronous and fresh, not the poll's shared probe: up to 1 s old, that one
  // could miss a session launched inside that second.
  if (liveSessionIds()?.has(rid)) return refuse(409, STILL_RUNNING);
  // `'launching'` only, as at the cap: a `failed` row for this id lingers
  // FAIL_TTL_MS for display, holds no process, and must not refuse a retry.
  if (listLaunching().some(e => e.sessionId === rid && e.state === 'launching')) return refuse(409, 'already resuming');
  // Imported into the desktop app but not yet continued there: the transcript still reads `dashboard` and the app's child carries no id in its argv,
  // so only the app's own registry can say so (archived.ts).
  if (desktopLiveSessionIds().has(rid)) return refuse(409, 'session is open in the desktop app');
  return { t, tr };
}

/**
 * The checks before a copy, in {@link resumeTarget}'s order. The original is only read, so any surface will do, a session the desktop app holds included,
 * and a live process matters only while it is mid-turn: the copy would then start from half an answer. `status` is the server's own reading of the session
 * (`sessionStatus`, `scan-snapshot.ts`), null when it has none.
 */
export function copyTarget(rid: string, status: Session['status'] | null, folder: FolderAnswer): Refusal | ResumeTarget {
  const t = resolveTranscript(projectsRoot(), rid);
  const tr = t ? readTranscript(t.file) : null;
  if (!t || !tr) return refuse(400, 'unknown session');
  const noFolder = folderRefusal(tr.cwd, folder);
  if (noFolder) return noFolder;
  if (holdsWait(rid) || (status !== 'idle' && status !== 'incomplete')) return refuse(409, STILL_RUNNING);
  return { t, tr };
}
