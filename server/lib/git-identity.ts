/**
 * git-identity.ts — which repo a path belongs to, asked one way. The Sync menu's lock (`git-quick.ts`), fetch-all's groups (`git-fetch.ts`) and the Git view
 * (`git-stats.ts`) each ran their own copy of this probe, and only one realpathed the common dir, so the lock key and the group key could differ for one
 * repo reached through a symlink (#617). A leaf: Node built-ins only, and it launches nothing itself — each caller passes a closure over its own runner and
 * env, so the outbound guard has nothing to pin here.
 */

import fs from 'node:fs';

/** One git call, as each caller already runs it: its own binary, timeout and env. */
export type IdentityRun = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

/**
 * `ok` with the toplevel (as git spells it, from the caller's path), the REALPATHED common dir — the key every per-repo lock and group takes — and the
 * realpathed per-worktree git dir (`<common>/worktrees/<name>` for a linked worktree, the common dir otherwise), whose `HEAD` and `index` are this
 * checkout's own. Otherwise
 * why not: `not-git` when rev-parse exits non-zero (no repo there), `malformed` when it exits 0 but a line is missing or the common dir does not resolve.
 */
export type RepoIdentity = { ok: true; toplevel: string; commonDir: string; gitDir: string } | { ok: false; reason: 'not-git' | 'malformed' };

/** `git rev-parse --path-format=absolute --show-toplevel --git-common-dir --absolute-git-dir` from `cwd`, both dirs realpathed. Rejects only when `run` rejects. */
export async function repoIdentity(cwd: string, run: IdentityRun): Promise<RepoIdentity> {
  // `--path-format` applies to the options after it; `--show-toplevel` is absolute anyway.
  const r = await run(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
  if (r.code !== 0) return { ok: false, reason: 'not-git' };
  const [toplevel, rawCommon, rawGitDir] = r.stdout.split('\n').map(l => l.trim());
  if (!toplevel || !rawCommon || !rawGitDir) return { ok: false, reason: 'malformed' };
  try {
    return { ok: true, toplevel, commonDir: fs.realpathSync(rawCommon), gitDir: fs.realpathSync(rawGitDir) };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

/** Whether `git remote` lists `origin` (lines trimmed); null when `git remote` itself exits non-zero. */
export async function hasOrigin(cwd: string, run: IdentityRun): Promise<boolean | null> {
  const r = await run(cwd, ['remote']);
  if (r.code !== 0) return null;
  return r.stdout.split('\n').some(l => l.trim() === 'origin');
}
