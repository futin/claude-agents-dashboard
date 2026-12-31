/**
 * Quick Pull and Push from the Sync menu: fast-forward only, no Claude session (spec `docs/superpowers/specs/2026-10-19-quick-pull-push-design.md`).
 * Everything is re-read from disk; the client only names the pin and the op, so a stale menu can never make this move a ref the rules forbid. Hooks run
 * as the user configured them: a pre-push hook that refuses is a failed part, never bypassed.
 */
import fs from 'node:fs';

import { isTrunkUpstream } from '../../shared/gitUpstream.js';
import type { GitQuickOp, GitQuickPart, GitQuickPartKind, GitQuickRefusal, GitQuickResponse } from '../../shared/types.js';
import { fetchInFlight, makeFetchRunner, promptlessEnv } from './git-fetch.js';
import type { FetchRunner } from './git-fetch.js';
import { currentBranch, hasOrigin, repoIdentity, shortRefName } from './git-identity.js';
import { tryLockRepo } from './git-locks.js';
import { trunkOf } from './git-stats.js';
import { scrubSecretText } from './redact.js';

/** Longer than fetch-all's 30s: a push runs the user's pre-push hook, which may run a test suite. */
export const QUICK_TIMEOUT_MS = 60_000;

const LOCAL_ENV: Record<string, string> = { LC_ALL: 'C' };

/** Any of these under the git dir means an operation the user started is unfinished; a fast-forward on top of it would be a surprise. */
const IN_PROGRESS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];

/**
 * The one call that may outlive the server: the fast-forward is local, so it does not hang on a network, and a merge stopped half way leaves the files it had
 * already written behind as untracked ones, with HEAD not moved. The runner gives it files to print to, so the server's end does not break its output either;
 * when it cannot make them, the merge has pipes and that does not hold (`makeFetchRunner`).
 */
export const keepOnExit = (args: string[]): boolean => args[0] === 'merge';

const defaultRunner = (): FetchRunner => makeFetchRunner({ timeoutMs: QUICK_TIMEOUT_MS, keepOnExit });
let runner: FetchRunner = defaultRunner();

/** Test seam: replace the git runner; null restores the default. */
export function overrideQuickRunner(run: FetchRunner | null): void {
  runner = run ?? defaultRunner();
}

/** A refused ref in what a push or a fetch prints: ` ! [rejected] feat/x -> feat/x (fetch first)`. A ref name may hold parentheses, never a space. */
const REJECTED = /^! \[[^\]]+\].* -> \S+\s+\((.*)\)$/;
/** Lines that name an address or give advice, never a reason. */
const NOT_A_REASON = /^(To|From|hint:)( |$)/;

/** Why git refused, for the reply: {@link reasonLine} with secrets redacted, since a remote's address in it can hold a login (#1009). */
export function gitReason(stderr: string, op: 'push' | 'merge' | 'fetch'): string {
  return scrubSecretText(reasonLine(stderr, op));
}

/**
 * Why git refused, as one line read from its stderr, without the `error: ` / `fatal: ` prefix the UI would only repeat; `''` when git said nothing. Which
 * line says it depends on the operation:
 * - a refused ref (push, fetch): git's reason in brackets, after the first line the server itself sent (`remote:`), if any
 * - a push with no such line that failed all the same: the last line before git's closing `error: failed to push some refs`, which is the local hook's
 * - a merge whose first line ends in a colon: that line and the first of the files listed under it
 * - a fetch: the first line that is not indented, since the indented ones are the refs it did move; git's own advice to prune goes on over two lines
 * - anything else: the first line
 */
function reasonLine(stderr: string, op: 'push' | 'merge' | 'fetch'): string {
  const raw = stderr.split('\n').filter(l => l.trim().length > 0);
  const lines = raw.map(l => l.trim());
  const plain = (l: string): string => l.replace(/^(error|fatal): /, '');

  const rejected = lines.map(l => REJECTED.exec(l)?.[1]).find(why => why !== undefined);
  if (rejected !== undefined) {
    const remote = lines.map(l => /^remote:\s*(.*\w.*)$/.exec(l)?.[1]).find(l => l !== undefined);
    return remote === undefined ? rejected : `${plain(remote)} (${rejected})`;
  }

  const first = lines.findIndex((l, i) => !NOT_A_REASON.test(l) && !(op === 'fetch' && /^\s/.test(raw[i])));
  if (first === -1) return '';
  if (op === 'push') {
    const end = lines.findIndex(l => l.startsWith('error: failed to push some refs'));
    const said = lines.slice(0, Math.max(0, end)).filter(l => !NOT_A_REASON.test(l)).at(-1);
    if (said !== undefined) return plain(said);
  }
  const goesOn = (op === 'merge' && lines[first].endsWith(':')) || (op === 'fetch' && lines[first].endsWith('try running'));
  const rest = goesOn ? raw.slice(first + 1).find(l => /^\s/.test(l)) : undefined;
  return rest === undefined ? plain(lines[first]) : `${plain(lines[first])} ${rest.trim()}`;
}

/**
 * Runs one quick op on the repo at `pin.toplevel`. Never throws for a git failure: the answer is either one refusal or the parts it attempted, some of
 * which may have failed.
 */
export async function runQuickOp(pin: { name: string; toplevel: string }, op: GitQuickOp): Promise<GitQuickResponse> {
  const run = runner;
  const local = (args: string[]) => run(pin.toplevel, args, LOCAL_ENV);
  const answer = (refusal: GitQuickRefusal | null, parts: GitQuickPart[] = [], detail: string | null = null, timedOut = false): GitQuickResponse =>
    ({ op, repo: pin.name, parts, refusal, detail, timedOut });

  const gitRun = (cwd: string, args: string[]) => run(cwd, args, LOCAL_ENV);
  // The runner rejects when git cannot spawn, a deleted pin folder (ENOENT on its cwd) included; before the lock nothing is attempted yet, so that is a
  // refusal like any other.
  const id = await repoIdentity(pin.toplevel, gitRun).catch(() => null);
  if (!id?.ok) return answer('not-ok');
  const { toplevel, commonDir } = id;
  const origin = await hasOrigin(pin.toplevel, gitRun).catch(() => null);
  if (origin === null) return answer('not-ok');
  if (!origin) return answer('no-origin');

  // Both checks and the lock happen in one synchronous stretch, so fetch-all cannot start between "not in flight" and "locked".
  if (fetchInFlight()) return answer('fetch-running');
  const release = tryLockRepo(commonDir);
  if (release === null) return answer('busy');
  // A call whose result is the answer the user reads settles a spawn rejection into a failed result, so the existing failure path reports it.
  const settle = (p: ReturnType<FetchRunner>): ReturnType<FetchRunner> =>
    p.catch((e: unknown) => ({ code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false }));
  // Above the `try` so its `catch` can still report a fast-forward that already landed.
  const parts: GitQuickPart[] = [];
  try {
    for (const name of IN_PROGRESS) {
      // Absolute: a relative `--git-path` is relative to the pin's cwd, which may be a subfolder of the toplevel.
      const p = await local(['rev-parse', '--path-format=absolute', '--git-path', name]);
      if (p.code === 0 && fs.existsSync(p.stdout.trim())) return answer('in-progress');
    }

    const head = await currentBranch(pin.toplevel, gitRun);
    if (!head.ok || !head.branch) return answer('detached');
    const branch = head.branch;
    const trunk = await trunkOf(gitRun, toplevel);
    if (trunk === null) return answer('nothing');

    const upstream = await (async (): Promise<string | null> => {
      // The plain name: git refuses `refs/heads/<branch>@{u}`, and before `@{u}` it only looks for a branch, never a tag.
      const u = await local(['rev-parse', '--symbolic-full-name', `${branch}@{u}`]);
      const ref = u.stdout.trim();
      const name = shortRefName(ref);
      return u.code === 0 && ref.startsWith('refs/remotes/origin/') && !isTrunkUpstream(name, trunk) ? name : null;
    })();

    /** `[ahead, behind]` of `a` against `b`, or null when either ref is missing. */
    const counts = async (a: string, b: string): Promise<[number, number] | null> => {
      const r = await local(['rev-list', '--left-right', '--count', `${a}...${b}`]);
      if (r.code !== 0) return null;
      const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
      return Number.isFinite(ahead) && Number.isFinite(behind) ? [ahead, behind] : null;
    };

    const opOf = { push: 'push', ff: 'merge', move: 'fetch' } as const satisfies Record<GitQuickPartKind, Parameters<typeof gitReason>[1]>;
    const part = (kind: GitQuickPartKind, partBranch: string, target: string, r: Awaited<ReturnType<FetchRunner>>, commits: number): GitQuickPart =>
      (r.code === 0 && !r.timedOut
        ? { kind, branch: partBranch, target, ok: true, commits }
        : { kind, branch: partBranch, target, ok: false, timedOut: r.timedOut, detail: r.timedOut ? '' : gitReason(r.stderr, opOf[kind]) });

    const env = await promptlessEnv(toplevel, run);

    if (op === 'push') {
      if (branch === trunk || upstream === null) return answer('nothing');
      const c = await counts(`refs/heads/${branch}`, `refs/remotes/${upstream}`);
      if (c === null || c[0] === 0 || c[1] !== 0) return answer('nothing');
      if (env === null) return answer(null, [{ kind: 'push', branch, target: upstream, ok: false, timedOut: false, detail: '' }]);
      // Both full refnames, so the user's `push.default` cannot widen the push beyond this branch.
      const r = await settle(run(toplevel, ['push', 'origin', `refs/heads/${branch}:refs/heads/${upstream.slice('origin/'.length)}`], env));
      return answer(null, [part('push', branch, upstream, r, c[0])]);
    }

    if (env === null) return answer('fetch-failed', [], '');
    const fetched = await settle(run(toplevel, ['fetch', 'origin'], env));
    if (fetched.code !== 0 || fetched.timedOut) return answer('fetch-failed', [], fetched.timedOut ? '' : gitReason(fetched.stderr, 'fetch'), fetched.timedOut);

    const ffTarget = branch === trunk ? `origin/${trunk}` : upstream;
    if (ffTarget !== null) {
      const c = await counts('HEAD', `refs/remotes/${ffTarget}`);
      if (c !== null && c[1] > 0 && c[0] === 0) {
        const r = await settle(local(['merge', '--ff-only', '-q', `refs/remotes/${ffTarget}`]));
        parts.push(part('ff', branch, ffTarget, r, c[1]));
      }
    }

    if (branch !== trunk) {
      const wt = await local(['for-each-ref', '--format=%(worktreepath)', `refs/heads/${trunk}`]);
      // An empty listing with code 0 is either "no local trunk" or "checked out nowhere"; the counts below need the ref, which settles which.
      if (wt.code === 0 && wt.stdout.trim() === '') {
        const c = await counts(`refs/heads/${trunk}`, `refs/remotes/origin/${trunk}`);
        if (c !== null && c[1] > 0 && c[0] === 0) {
          // A non-`+` refspec: git itself refuses a non-fast-forward or a branch checked out since the re-read above.
          // Full refs, because origin may hold a tag of the trunk's name, and git would fetch that one.
          const r = await settle(run(toplevel, ['fetch', 'origin', `refs/heads/${trunk}:refs/heads/${trunk}`], env));
          parts.push(part('move', trunk, `origin/${trunk}`, r, c[1]));
        }
      }
    }

    return parts.length > 0 ? answer(null, parts) : answer('nothing');
  } catch {
    // Any other in-lock call whose git could not spawn: the same refusal as before the lock, unless a fast-forward already landed — then that is reported.
    return parts.length > 0 ? answer(null, parts) : answer('not-ok');
  } finally {
    release();
  }
}
