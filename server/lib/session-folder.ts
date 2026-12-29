/**
 * session-folder.ts — whether the folder a session would resume in is still there. A transcript outlives its folder: a worktree is removed after its merge.
 *
 * Its own module, because the refusal (`resume-target.ts`) and the row that warns of it (`scan.ts`) must ask the same function, and the first imports the second.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { Session } from '../../shared/types.js';

/** Any failure to look reads as "no folder": a resume there would fail the same way. */
export function isFolder(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** How long a poll waits for its folders. A local disk answers in microseconds; past this the drive is not answering. */
const LOOK_MS = 500;

/**
 * {@link isFolder} for a poll: many folders, asked without holding the event loop, answered within `waitMs`. A `statSync` on a network drive that is mounted
 * but dead does not return, and with it the whole server stops.
 *
 * One stat at a time, because each that hangs keeps one of the few threads every other async file read needs. What was not heard in time, or failed only after
 * that time, stands: no mark is the safe answer, since the resume itself still checks.
 */
export function createFolderLook(stat: (p: string) => Promise<{ isDirectory(): boolean }> = p => fs.promises.stat(p), waitMs = LOOK_MS) {
  const asking = new Map<string, Promise<boolean>>();
  let last: Promise<unknown> = Promise.resolve();
  // Set while a stat is known to hang, so that later polls do not each wait out the time for it.
  let stuck = false;

  const ask = (p: string): Promise<boolean> => {
    const running = asking.get(p);
    if (running) return running;
    const run = last.then(async () => {
      const started = performance.now();
      let stands: boolean;
      try { stands = (await stat(p)).isDirectory(); } catch { stands = performance.now() - started > waitMs; }
      stuck = false;
      asking.delete(p);
      return stands;
    });
    asking.set(p, run);
    last = run;
    return run;
  };

  return async (cwds: Iterable<string>): Promise<(cwd: string) => boolean> => {
    const gone = new Set<string>();
    const all = Promise.all(Array.from(new Set(cwds), async p => { if (!await ask(p)) gone.add(p); }));
    if (!stuck) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([all, new Promise<void>(resolve => { timer = setTimeout(() => { stuck = true; resolve(); }, waitMs); })]);
      clearTimeout(timer);
    }
    const heard = new Set(gone);
    return cwd => !heard.has(cwd);
  };
}

/** The one look every reader shares, so that two tabs do not each hang a thread on the same drive. */
export const lookAtFolders = createFolderLook();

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
