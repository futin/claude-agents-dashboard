/**
 * session-folder.ts — whether the folder a session would resume in is still there. A transcript outlives its folder: a worktree is removed after its merge.
 *
 * Its own module, because the refusal (`resume-target.ts`) and the row that warns of it (`scan.ts`) must ask the same thing, and the first imports the second.
 */

import fs from 'node:fs';
import path from 'node:path';

import { LATE, createDriveQueue, hear, inTime, pollQueue } from './drive-queue.js';
import type { DriveQueue } from './drive-queue.js';
import type { Session } from '../../shared/types.js';

/** Any failure to look reads as "no folder": a resume there would fail the same way. */
export function isFolder(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** `silent`: the drive did not answer in time, so the folder may be there or not. */
export type FolderAnswer = 'stands' | 'gone' | 'silent';
type Stat = (p: string) => Promise<{ isDirectory(): boolean }>;
const statOf: Stat = p => fs.promises.stat(p);

/** {@link isFolder} without holding the event loop. A failure that comes only after `waitMs` is a drive going away, not a folder that is gone. */
async function hearFolder(stat: Stat, p: string, waitMs: number): Promise<FolderAnswer> {
  const st = await hear(() => stat(p), waitMs);
  return st === LATE ? 'silent' : st?.isDirectory() ? 'stands' : 'gone';
}

/** The folders of a poll, asked through its queue (`drive-queue.ts`). A silent one stands: no mark is the safe answer, since the resume itself still asks. */
export function createFolderLook(stat: Stat = statOf, waitMs?: number, queue: DriveQueue = createDriveQueue(waitMs)) {
  return async (cwds: Iterable<string>): Promise<(cwd: string) => boolean> => {
    const gone = new Set<string>();
    await queue.settle(Promise.all(Array.from(new Set(cwds), async p => {
      if (await queue.ask(`folder:${p}`, () => hearFolder(stat, p, queue.waitMs)) === 'gone') gone.add(p);
    })));
    // A copy, because a look given up on still fills the set, and one scan must not get two answers.
    const heard = new Set(gone);
    return cwd => !heard.has(cwd);
  };
}

/** The look of the sessions poll and the row route. */
export const lookAtFolders = createFolderLook(statOf, undefined, pollQueue);

/** How long a resume, or a start of a proposed task, waits: longer than a poll, because a person asked once and a sleeping disk takes seconds to wake. */
export const ASK_MS = 3000;

/** The one folder of a resume. Outside the poll's queue: a dead drive another session ran on must not refuse this one. Asking again shares a stat still out. */
export function createFolderAsk(stat: Stat = statOf, waitMs = ASK_MS) {
  const asking = new Map<string, Promise<FolderAnswer>>();
  return async (p: string): Promise<FolderAnswer> => {
    let run = asking.get(p);
    if (!run) {
      run = hearFolder(stat, p, waitMs).finally(() => asking.delete(p));
      asking.set(p, run);
    }
    return await inTime(run, waitMs) ? run : 'silent';
  };
}

export const askFolder = createFolderAsk();

/** Whether a missing `cwd` was in a worktree that is gone too. A subfolder removed from a standing worktree is only a folder: its branch is still there. */
function wasWorktree(cwd: string, projectPath: string | null, repo: string | null): boolean {
  const parts = path.resolve(cwd).split(path.sep);
  const parents = parts.slice(0, -1);
  const kept = Math.max(parents.lastIndexOf('worktrees'), parents.lastIndexOf('.worktrees'));
  if (kept >= 0) {
    // `.git` and not the folder itself: in `worktrees/<version>/<repo>` the version folder can outlive the worktree. Never above `kept`, where the repo's own is.
    for (let end = parts.length - 1; end > kept + 1; end--) {
      if (fs.existsSync(path.join(parts.slice(0, end).join(path.sep), '.git'))) return false;
    }
    return true;
  }
  if (projectPath === null || repo === null) return false;
  return (cwd === projectPath || cwd.startsWith(projectPath + path.sep)) && !isFolder(projectPath);
}

/**
 * {@link Session.folderGone} for a transcript, or null while its folder stands. Never cached: a folder can come back. `stands` is a poll's own answer
 * ({@link lookAtFolders}).
 *
 * With the folder gone its `.git` file is too, so what it was is read off the path, or off the `repo` the row already has when `cwd` is in the launch folder.
 */
export function folderGoneOf({ cwd, projectPath, repo }: Pick<Session, 'projectPath' | 'repo'> & { cwd: string | null }, stands: (cwd: string) => boolean = isFolder): NonNullable<Session['folderGone']> | null {
  if (!cwd || stands(cwd)) return null;
  return { path: cwd, worktree: wasWorktree(cwd, projectPath, repo) };
}
