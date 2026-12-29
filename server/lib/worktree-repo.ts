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
import { LATE, hear, pollQueue } from './drive-queue.js';

/** `<repo>/.claude/worktrees/<name>` (Claude Code) and `<repo>/.worktrees/<name>` (backlog-orchestrate). */
const WORKTREE_PATH_RE = /^(.*?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+\/?$/;

/** Most names held, least recently used out past it (#948): every worktree a session ever started in asks for one. */
export const REPO_NAMES_MAX = 4096;
const memo = new Map<string, string | null>();
/** Asked by {@link warmRepoNames} and not heard: reading one synchronously could hold the server on a dead drive. */
const unheard = new Set<string>();

/**
 * Basename of the main checkout when `projectPath` is a linked worktree, else null (a main checkout, a plain folder, or no path).
 *
 * The worktree's own `.git` file is authoritative: `gitdir: <common>/worktrees/<name>`, absolute or relative to the worktree
 * ({@link linkedWorktreeGitdir}). Once the worktree is removed that file is gone with it, and the path shape is the only evidence left — so a deleted
 * worktree still shows its repo. Memoised per path: a live session's launch dir does not change repo, and the scan asks every poll.
 * A removed worktree whose name was dropped past {@link REPO_NAMES_MAX} is named by its path shape from then on, as after a restart.
 * A path the warm has not heard about is named by its shape too, for now.
 */
export function repoNameFor(projectPath: string | null): string | null {
  if (!projectPath) return null;
  const hit = memo.get(projectPath);
  if (hit === undefined && unheard.has(projectPath)) return fromPathShape(projectPath);
  const name = hit !== undefined ? hit : repoOfGitdir(linkedWorktreeGitdir(projectPath)) ?? fromPathShape(projectPath);
  putNewest(memo, projectPath, name, REPO_NAMES_MAX);
  return name;
}

/**
 * Fill the memo for `paths` the way {@link repoNameFor} would, asynchronously and through the poll's queue (`drive-queue.ts`), so that the synchronous scan
 * after it reads no `.git`. A read that fails only after the queue's time is a drive going away, not a folder without a `.git`: it is not remembered, and the
 * next warm asks again.
 */
export async function warmRepoNames(paths: Iterable<string>, queue = pollQueue, read = readDotGitAsync): Promise<void> {
  const cold = [...new Set(paths)].filter(p => !memo.has(p));
  if (!cold.length) return;
  await queue.settle(Promise.all(cold.map(p => {
    unheard.add(p);
    return queue.ask(`repo:${p}`, async () => {
      const text = await hear(() => read(path.join(p, '.git')), queue.waitMs);
      if (text === LATE) return;
      putNewest(memo, p, repoOfGitdir(gitdirIn(p, text)) ?? fromPathShape(p), REPO_NAMES_MAX);
      unheard.delete(p);
    });
  })));
}

/** The text of a `.git` file, or null for a `.git` dir. Rejects when there is none. */
async function readDotGitAsync(dotGit: string): Promise<string | null> {
  return (await fs.promises.stat(dotGit)).isFile() ? fs.promises.readFile(dotGit, 'utf8') : null;
}

/**
 * The gitdir a linked worktree's `.git` file points at, resolved against `dir`, when its parent directory is named `worktrees` — `<common>/worktrees/<name>`,
 * whatever `<common>` is: a checkout's `.git`, a bare `proj.git`, or a `--separate-git-dir`. Null for no `.git`, a `.git` dir, an unreadable file, a file
 * without a `gitdir:` line, and a submodule's `gitdir: ../.git/modules/x`. Pure `fs`, no `git` subprocess.
 */
export function linkedWorktreeGitdir(dir: string): string | null {
  const dotGit = path.join(dir, '.git');
  try {
    return fs.statSync(dotGit).isFile() ? gitdirIn(dir, fs.readFileSync(dotGit, 'utf8')) : null;
  } catch {
    return null;
  }
}

function gitdirIn(dir: string, text: string | null): string | null {
  const m = /^gitdir:\s*(.+)$/m.exec(text ?? '');
  if (!m) return null;
  const gitdir = path.resolve(dir, m[1].trim());
  return path.basename(path.dirname(gitdir)) === 'worktrees' ? gitdir : null;
}

/** The repo a worktree's gitdir belongs to: `<common>`'s parent when `<common>` is a `.git` dir, else `<common>` with one trailing `.git` dropped. */
function repoOfGitdir(gitdir: string | null): string | null {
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
  unheard.clear();
}
