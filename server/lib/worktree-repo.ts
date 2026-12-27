/**
 * worktree-repo.ts — the repo a linked git worktree belongs to, for the Sessions table's Project column.
 *
 * A session launched inside a worktree has the worktree folder as its `project` (`zen-joliot-19719c`), which names nothing a reader recognises. Measured
 * 2026-10-19: 111 of the 181 dirs under `~/.claude/projects` are worktree sessions.
 *
 * One "is this a linked worktree" rule, {@link linkedWorktreeGitdir}, shared with `management.ts`'s `unlistedReason`. The path-shape fallback stays
 * narrower than that file's path rule on purpose: this one names a repo, and a bare `.../worktrees/<x>` segment does not say which folder is the repo
 * (`ab/worktrees/v1/repo`), while `unlistedReason` only hides a project, which fails safe.
 */

import fs from 'node:fs';
import path from 'node:path';

import { putNewest } from './bounded-map.js';

/** `<repo>/.claude/worktrees/<name>` (Claude Code) and `<repo>/.worktrees/<name>` (backlog-orchestrate). */
const WORKTREE_PATH_RE = /^(.*?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+\/?$/;

/** Most names held, least recently used out past it (#948): every worktree a session ever started in asks for one. */
export const REPO_NAMES_MAX = 4096;
const memo = new Map<string, string | null>();

/**
 * Basename of the main checkout when `projectPath` is a linked worktree, else null (a main checkout, a plain folder, or no path).
 *
 * The worktree's own `.git` file is authoritative: `gitdir: <common>/worktrees/<name>`, absolute or relative to the worktree
 * ({@link linkedWorktreeGitdir}). Once the worktree is removed that file is gone with it, and the path shape is the only evidence left — so a deleted
 * worktree still shows its repo. Memoised per path: a live session's launch dir does not change repo, and the scan asks every poll.
 * A removed worktree whose name was dropped past {@link REPO_NAMES_MAX} is named by its path shape from then on, as after a restart.
 */
export function repoNameFor(projectPath: string | null): string | null {
  if (!projectPath) return null;
  const hit = memo.get(projectPath);
  const name = hit !== undefined ? hit : fromGitFile(projectPath) ?? fromPathShape(projectPath);
  putNewest(memo, projectPath, name, REPO_NAMES_MAX);
  return name;
}

/**
 * The gitdir a linked worktree's `.git` file points at, resolved against `dir`, when its parent directory is named `worktrees` — `<common>/worktrees/<name>`,
 * whatever `<common>` is: a checkout's `.git`, a bare `proj.git`, or a `--separate-git-dir`. Null for no `.git`, a `.git` dir, an unreadable file, a file
 * without a `gitdir:` line, and a submodule's `gitdir: ../.git/modules/x`. Pure `fs`, no `git` subprocess.
 */
export function linkedWorktreeGitdir(dir: string): string | null {
  const dotGit = path.join(dir, '.git');
  let text: string;
  try {
    if (!fs.statSync(dotGit).isFile()) return null;
    text = fs.readFileSync(dotGit, 'utf8');
  } catch {
    return null;
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m) return null;
  const gitdir = path.resolve(dir, m[1].trim());
  return path.basename(path.dirname(gitdir)) === 'worktrees' ? gitdir : null;
}

/** The repo a worktree's gitdir belongs to: `<common>`'s parent when `<common>` is a `.git` dir, else `<common>` with one trailing `.git` dropped. */
function fromGitFile(dir: string): string | null {
  const gitdir = linkedWorktreeGitdir(dir);
  if (!gitdir) return null;
  const common = path.dirname(path.dirname(gitdir));
  const base = path.basename(common);
  const name = base === '.git' ? path.basename(path.dirname(common)) : base.replace(/\.git$/, '');
  return name || null;
}

function fromPathShape(p: string): string | null {
  const m = WORKTREE_PATH_RE.exec(p);
  return m ? path.basename(m[1]) || null : null;
}

/** Tests only: forget every memoised answer. */
export function clearRepoNameMemo(): void {
  memo.clear();
}
