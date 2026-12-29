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

/**
 * {@link Session.folderGone} for a transcript, or null while its folder stands. Never cached: a folder can come back.
 *
 * With the folder gone its `.git` file is too, so what it was is read off the path, or off the `repo` the row already has when `cwd` is in the launch folder.
 */
export function folderGoneOf({ cwd, projectPath, repo }: Pick<Session, 'projectPath' | 'repo'> & { cwd: string | null }): NonNullable<Session['folderGone']> | null {
  if (!cwd || isFolder(cwd)) return null;
  const parents = path.resolve(cwd).split(path.sep).slice(0, -1);
  const inLaunchFolder = projectPath !== null && (cwd === projectPath || cwd.startsWith(projectPath + path.sep));
  return { path: cwd, worktree: parents.some(seg => seg === 'worktrees' || seg === '.worktrees') || (inLaunchFolder && repo !== null) };
}
