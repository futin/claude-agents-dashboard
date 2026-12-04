/**
 * git-fingerprint.ts — a stat-only print of everything under `.git` the Git view reads, so a poll in which nothing moved can skip every git launch but
 * `git status` (#747). A leaf: Node built-ins only, and it launches nothing.
 *
 * What it stats, and why each:
 * - `<toplevel>/.git` — a worktree removed or re-pointed. A `.git` FILE (linked worktree) is stamped whole; a `.git` DIRECTORY by inode only, since its
 *   mtime moves whenever git creates any file in it (`index.lock` from your own `git status`, `FETCH_HEAD`) and none of that is a fact the view reads;
 * - `<gitDir>/HEAD`, `<gitDir>/index` — this checkout's own (per worktree for a linked one);
 * - `<commonDir>/packed-refs`, `config`, `reftable/tables.list` — packed refs, remotes and upstreams, reftable repos; and `<gitDir>/reftable/tables.list`,
 *   where a reftable repo keeps a linked worktree's own HEAD (its `HEAD` file is a stub);
 * - every directory under `<commonDir>/refs/heads` and `refs/remotes`, recursively — a loose ref is written by lockfile + rename, which bumps only its own
 *   directory's mtime (`refs/heads/feat/` for `feat/x`), so the walk is what sees a nested branch move;
 * - `<commonDir>/worktrees/` and each `worktrees/<name>/HEAD` and `worktrees/<name>/reftable/tables.list` — another worktree's checkout drives
 *   `%(worktreepath)`.
 *
 * Working-tree edits touch none of these (the reader runs `status` with `GIT_OPTIONAL_LOCKS=0`, so it never rewrites the index either), which is why
 * `status` still runs every poll.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface GitDirs {
  toplevel: string;
  gitDir: string;
  commonDir: string;
}

/** `path mtime-ns size ino`, or `path -` when absent. */
async function stamp(p: string): Promise<string> {
  try {
    const s = await fs.promises.stat(p, { bigint: true });
    return `${p} ${s.mtimeNs} ${s.size} ${s.ino}`;
  } catch {
    return `${p} -`;
  }
}

/** Every directory under `root` (itself included), stamped; nothing when `root` is absent. */
async function walkDirs(root: string, out: string[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    out.push(`${root} -`);
    return;
  }
  out.push(await stamp(root));
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) if (e.isDirectory()) await walkDirs(path.join(root, e.name), out);
}

/**
 * The print of `dirs`, deterministic for one disk state; `null` when the toplevel, the git dir or the common dir is gone (the caller then does a full
 * read, which reports the state).
 */
export async function gitFingerprint(dirs: GitDirs): Promise<string | null> {
  for (const d of [dirs.toplevel, dirs.gitDir, dirs.commonDir]) {
    try {
      if (!(await fs.promises.stat(d)).isDirectory()) return null;
    } catch {
      return null;
    }
  }
  const { toplevel, gitDir, commonDir } = dirs;
  const files = [
    path.join(toplevel, '.git'),
    path.join(gitDir, 'HEAD'),
    path.join(gitDir, 'index'),
    path.join(commonDir, 'packed-refs'),
    path.join(commonDir, 'config'),
    path.join(commonDir, 'reftable', 'tables.list'),
    // A reftable repo keeps each linked worktree's own refs (its HEAD) here, and its `HEAD` file is a stub that never changes. Same file as the line above
    // for the main worktree.
    path.join(gitDir, 'reftable', 'tables.list'),
  ];
  const parts: string[] = [];
  try {
    const dotGit = await fs.promises.stat(files[0], { bigint: true });
    parts.push(dotGit.isDirectory() ? `${files[0]} dir ${dotGit.ino}` : await stamp(files[0]));
  } catch {
    parts.push(`${files[0]} -`);
  }
  for (const f of files.slice(1)) parts.push(await stamp(f));
  await walkDirs(path.join(commonDir, 'refs', 'heads'), parts);
  await walkDirs(path.join(commonDir, 'refs', 'remotes'), parts);
  const worktrees = path.join(commonDir, 'worktrees');
  parts.push(await stamp(worktrees));
  try {
    for (const name of (await fs.promises.readdir(worktrees)).sort()) {
      parts.push(await stamp(path.join(worktrees, name, 'HEAD')), await stamp(path.join(worktrees, name, 'reftable', 'tables.list')));
    }
  } catch {
    // No linked worktrees.
  }
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}
