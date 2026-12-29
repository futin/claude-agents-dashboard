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
 * {@link Session.folderGone} for a transcript, or null while its folder stands. Never cached: a folder can come back.
 *
 * With the folder gone its `.git` file is too, so what it was is read off the path, or off the `repo` the row already has when `cwd` is in the launch folder.
 */
export function folderGoneOf({ cwd, projectPath, repo }: Pick<Session, 'projectPath' | 'repo'> & { cwd: string | null }): NonNullable<Session['folderGone']> | null {
  if (!cwd || isFolder(cwd)) return null;
  return { path: cwd, worktree: wasWorktree(cwd, projectPath, repo) };
}
