/**
 * `server/lib/git-quick.ts`: fast-forward Pull and Push without a Claude session (spec `docs/superpowers/specs/2026-10-19-quick-pull-push-design.md`).
 * Every repo is real: a bare origin, the clone under test (`work`) and a second clone (`other`) that pushes the commits `work` is behind on. Git runs through
 * `overrideQuickRunner` with a spy over the real runner that records every call and adds a hermetic config overlay, so the user's own global git config
 * (a hooks path, an ssh command) cannot change a result.
 */
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchAll, overrideFetchRunner, resetGitFetch } from '../../server/lib/git-fetch.js';
import type { FetchRunner } from '../../server/lib/git-fetch.js';
import { makeFetchRunner } from '../../server/lib/git-fetch.js';
import { tryLockRepo } from '../../server/lib/git-locks.js';
import { QUICK_TIMEOUT_MS, gitReason, keepOnExit, overrideQuickRunner, runQuickOp } from '../../server/lib/git-quick.js';
import type { GitQuickPart, GitQuickResponse } from '../../shared/types.js';
import { GitFixture, withGitFixture } from '../git-fixture.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

interface Call { cwd: string; args: string[]; env: Record<string, string> }
type Answer = Awaited<ReturnType<FetchRunner>>;

const HERMETIC = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };

/** Records every call; `canned` may answer one itself, `undefined` delegates to real git. */
function spy(canned?: (c: Call) => Promise<Answer> | undefined): { run: FetchRunner; calls: Call[] } {
  const inner = makeFetchRunner({ timeoutMs: QUICK_TIMEOUT_MS });
  const calls: Call[] = [];
  const run: FetchRunner = (cwd, args, env) => {
    const c = { cwd, args, env };
    calls.push(c);
    return canned?.(c) ?? inner(cwd, args, { ...env, ...HERMETIC });
  };
  return { run, calls };
}

interface Repo { fx: GitFixture; work: string; other: string; calls: Call[] }

/** A bare origin with `main`, cloned twice. Installs a plain spy unless the case installs its own. */
async function withRepo(fn: (r: Repo) => Promise<void>): Promise<void> {
  await withGitFixture(async fx => {
    await resetGitFetch();
    const o = fx.bare('o.git');
    const work = fx.clone(o, 'work');
    const other = fx.clone(o, 'other');
    const s = spy();
    overrideQuickRunner(s.run);
    try {
      await fn({ fx, work, other, calls: s.calls });
    } finally {
      overrideQuickRunner(null);
      overrideFetchRunner(null);
      await resetGitFetch();
    }
  });
}

/** `n` commits on `branch` in `dir`, pushed to origin. */
function pushCommits(fx: GitFixture, dir: string, branch: string, n: number, tag = branch): void {
  for (let i = 0; i < n; i++) fx.commit(dir, `${tag} ${i}`, { [`${tag.replace(/\W+/g, '-')}-${i}.txt`]: `${tag} ${i}` });
  fx.git(dir, ['push', '-q', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
}

/** `branch` created in `other`, pushed, and checked out in `work` tracking `origin/<remoteName>`. */
function trackedBranch(fx: GitFixture, work: string, other: string, branch: string, remoteName = branch): void {
  fx.git(other, ['checkout', '-q', '-b', branch]);
  fx.git(other, ['push', '-q', 'origin', `${branch}:${remoteName}`]);
  fx.git(work, ['fetch', '-q', 'origin']);
  fx.git(work, ['checkout', '-q', '-b', branch, '--track', `origin/${remoteName}`]);
}

/** A server of its own that starts a pull on `work` through the real runner, with the real stop signals. */
function pullServer(fx: GitFixture, work: string): { server: ChildProcess; exited: Promise<number | null> } {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const url = (rel: string): string => pathToFileURL(path.join(repo, rel)).href;
  const script = fx.p('server.mts');
  fs.writeFileSync(script, [
    `import { runQuickOp } from ${JSON.stringify(url('server/lib/git-quick.ts'))};`,
    `import { hookStopSignals } from ${JSON.stringify(url('server/lib/stop-signals.ts'))};`,
    `hookStopSignals(() => {});`,
    `void runQuickOp(${JSON.stringify(pin(work))}, 'pull');`,
  ].join('\n'));
  const server = spawn(process.execPath, ['--import', url('node_modules/tsx/dist/loader.mjs'), script],
    { cwd: fx.root, env: { ...process.env, ...HERMETIC }, stdio: 'ignore' });
  return { server, exited: new Promise(res => server.once('exit', res)) };
}

const pin = (dir: string) => ({ name: 'repo', toplevel: dir });
const sha = (fx: GitFixture, dir: string, ref: string): string => fx.git(dir, ['rev-parse', ref]);
const isRefspecFetch = (c: Call): boolean => c.args[0] === 'fetch' && c.args.length === 3;

function parts(r: GitQuickResponse): GitQuickPart[] {
  assert.strictEqual(r.refusal, null, `expected parts, got refusal ${r.refusal} (${r.detail})`);
  return r.parts;
}

export async function run(): Promise<number> {
  console.log('\n=== git-quick: fast-forward pull and push ===\n');
  let ok_ = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok_++; };

  check(await test('pull on the trunk, 1 behind an origin it has not fetched yet → fetches first, then one ff part of 1', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      const r = await runQuickOp(pin(work), 'pull');
      assert.deepStrictEqual(parts(r), [{ kind: 'ff', branch: 'main', target: 'origin/main', ok: true, commits: 1 }]);
      assert.strictEqual(r.repo, 'repo');
      assert.strictEqual(sha(fx, work, 'HEAD'), sha(fx, other, 'HEAD'));
    });
  }));

  check(await test('pull on feat/x 3 behind its upstream, trunk 5 behind and checked out nowhere → ff feat/x 3, then move main 5', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      pushCommits(fx, other, 'feat/x', 3);
      fx.git(other, ['checkout', '-q', 'main']);
      pushCommits(fx, other, 'main', 5);
      const r = await runQuickOp(pin(work), 'pull');
      assert.deepStrictEqual(parts(r), [
        { kind: 'ff', branch: 'feat/x', target: 'origin/feat/x', ok: true, commits: 3 },
        { kind: 'move', branch: 'main', target: 'origin/main', ok: true, commits: 5 },
      ]);
      assert.strictEqual(fx.git(work, ['symbolic-ref', '--short', 'HEAD']), 'feat/x');
      assert.strictEqual(sha(fx, work, 'refs/heads/main'), sha(fx, other, 'main'));
      assert.strictEqual(sha(fx, work, 'refs/heads/feat/x'), sha(fx, other, 'feat/x'));
    });
  }));

  check(await test('pull with a local change the fast-forward would overwrite → failed ff part, HEAD and the change untouched', async () => {
    await withRepo(async ({ fx, work, other }) => {
      fx.commit(other, 'touch shared', { 'shared.txt': 'theirs' });
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fs.writeFileSync(path.join(work, 'shared.txt'), 'mine');
      const before = sha(fx, work, 'HEAD');
      const [p] = parts(await runQuickOp(pin(work), 'pull'));
      assert.strictEqual(p.ok, false);
      assert.ok(!p.ok, JSON.stringify(p));
      assert.strictEqual(p.detail, 'The following untracked working tree files would be overwritten by merge: shared.txt');
      assert.strictEqual(sha(fx, work, 'HEAD'), before);
      assert.strictEqual(fs.readFileSync(path.join(work, 'shared.txt'), 'utf8'), 'mine');
    });
  }));

  check(await test('pull over an edited tracked file → the detail is the sentence and the file it is about', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      fx.commit(other, 'dirty base', { 'dirty.txt': 'base' });
      fx.git(other, ['push', '-q', 'origin', 'main']);
      await runQuickOp(pin(work), 'pull');
      fx.commit(other, 'dirty theirs', { 'dirty.txt': 'theirs' });
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fs.writeFileSync(path.join(work, 'dirty.txt'), 'mine');
      const [p] = parts(await runQuickOp(pin(work), 'pull'));
      assert.ok(!p.ok, JSON.stringify(p));
      assert.strictEqual(p.detail, 'Your local changes to the following files would be overwritten by merge: dirty.txt');
    });
  }));

  check(await test('pull with an origin that is gone → fetch-failed with the first line, without its fatal: prefix', async () => {
    await withRepo(async ({ fx, work }) => {
      const o = fx.p('o.git');
      fs.rmSync(o, { recursive: true, force: true });
      const r = await runQuickOp(pin(work), 'pull');
      assert.strictEqual(r.refusal, 'fetch-failed');
      assert.strictEqual(r.detail, `'${o}' does not appear to be a git repository`);
    });
  }));

  check(await test('pull with an unrelated local change → ff ok (decided with the user)', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      fs.writeFileSync(path.join(work, 'scratch.txt'), 'mine');
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'pull')).map(p => p.ok), [true]);
    });
  }));

  check(await test('pull on a diverged trunk (ahead 1, behind 1) → nothing; local main unchanged', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      fx.commit(work, 'local only');
      const before = sha(fx, work, 'main');
      const r = await runQuickOp(pin(work), 'pull');
      assert.strictEqual(r.refusal, 'nothing');
      assert.strictEqual(sha(fx, work, 'main'), before);
    });
  }));

  check(await test('pull from a linked worktree on feat/y (no upstream) while main is checked out in the main checkout and 2 behind → nothing, no move', async () => {
    await withRepo(async ({ fx, work, other, calls }) => {
      pushCommits(fx, other, 'main', 2);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'feat/y', wt]);
      const before = sha(fx, work, 'refs/heads/main');
      const r = await runQuickOp(pin(wt), 'pull');
      assert.strictEqual(r.refusal, 'nothing');
      assert.strictEqual(sha(fx, work, 'refs/heads/main'), before);
      assert.strictEqual(calls.filter(isRefspecFetch).length, 0);
    });
  }));

  check(await test('move refused by git → one failed move part carrying the stderr line without its fatal: prefix', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 2);
      fx.git(work, ['checkout', '-q', '-b', 'feat/z']);
      const s = spy(c => (isRefspecFetch(c)
        ? Promise.resolve({ code: 1, stdout: '', stderr: "fatal: refusing to fetch into branch 'refs/heads/main'\n", timedOut: false })
        : undefined));
      overrideQuickRunner(s.run);
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'pull')), [
        { kind: 'move', branch: 'main', target: 'origin/main', ok: false, timedOut: false, detail: "refusing to fetch into branch 'refs/heads/main'" },
      ]);
    });
  }));

  check(await test('pull while a merge is in progress → in-progress, no fetch', async () => {
    await withRepo(async ({ fx, work, other, calls }) => {
      fx.commit(other, 'theirs', { 'c.txt': 'theirs' });
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fx.commit(work, 'mine', { 'c.txt': 'mine' });
      fx.git(work, ['fetch', '-q', 'origin']);
      fx.git(work, ['merge', 'origin/main'], { allowFail: true });
      assert.ok(fs.existsSync(path.join(work, '.git', 'MERGE_HEAD')), 'the fixture should be mid-merge');
      calls.length = 0;
      assert.strictEqual((await runQuickOp(pin(work), 'pull')).refusal, 'in-progress');
      assert.strictEqual(calls.filter(c => c.args[0] === 'fetch').length, 0);
    });
  }));

  check(await test('a pin on a subfolder of a repo mid-merge → in-progress for pull and push, no fetch', async () => {
    await withRepo(async ({ fx, work, other, calls }) => {
      fx.commit(other, 'theirs', { 'c.txt': 'theirs' });
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fx.commit(work, 'mine', { 'c.txt': 'mine' });
      fx.git(work, ['fetch', '-q', 'origin']);
      fx.git(work, ['merge', 'origin/main'], { allowFail: true });
      assert.ok(fs.existsSync(path.join(work, '.git', 'MERGE_HEAD')), 'the fixture should be mid-merge');
      const sub = path.join(work, 'sub');
      fs.mkdirSync(sub);
      calls.length = 0;
      assert.strictEqual((await runQuickOp(pin(sub), 'pull')).refusal, 'in-progress');
      assert.strictEqual((await runQuickOp(pin(sub), 'push')).refusal, 'in-progress');
      assert.strictEqual(calls.filter(c => c.args[0] === 'fetch' || c.args[0] === 'push').length, 0);
    });
  }));

  check(await test('pull on a detached HEAD → detached', async () => {
    await withRepo(async ({ fx, work }) => {
      fx.git(work, ['checkout', '-q', '--detach']);
      assert.strictEqual((await runQuickOp(pin(work), 'pull')).refusal, 'detached');
    });
  }));

  check(await test('a repo with no origin → no-origin', async () => {
    await withRepo(async ({ fx }) => {
      const lone = fx.init('lone');
      fx.commit(lone, 'root');
      assert.strictEqual((await runQuickOp(pin(lone), 'pull')).refusal, 'no-origin');
    });
  }));

  check(await test('a pinned folder deleted after pinning → not-ok for pull and push, no rejection', async () => {
    await withRepo(async ({ fx }) => {
      const gone = fx.clone(fx.bare('gone.git'), 'gone');
      fs.rmSync(gone, { recursive: true, force: true });
      for (const op of ['pull', 'push'] as const) {
        const r = await runQuickOp(pin(gone), op);
        assert.deepStrictEqual({ refusal: r.refusal, parts: r.parts }, { refusal: 'not-ok', parts: [] });
      }
    });
  }));

  check(await test('a runner that rejects with ENOENT on the identity probe → not-ok, no rejection', async () => {
    await withRepo(async ({ work }) => {
      overrideQuickRunner(() => Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })));
      const r = await runQuickOp(pin(work), 'pull');
      assert.deepStrictEqual({ refusal: r.refusal, parts: r.parts }, { refusal: 'not-ok', parts: [] });
    });
  }));

  check(await test('a runner that rejects with ENOENT on the origin probe only → not-ok, no rejection', async () => {
    await withRepo(async ({ work }) => {
      const s = spy(c => (c.args[0] === 'remote' ? Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })) : undefined));
      overrideQuickRunner(s.run);
      const r = await runQuickOp(pin(work), 'push');
      assert.deepStrictEqual({ refusal: r.refusal, parts: r.parts }, { refusal: 'not-ok', parts: [] });
      assert.ok(s.calls.some(c => c.args[0] === 'remote'), 'the origin probe should have run');
    });
  }));

  check(await test('push feat/x 2 ahead → one push part of 2 to origin/feat/x; origin matches local', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      fx.commit(work, 'a');
      fx.commit(work, 'b');
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'push')), [
        { kind: 'push', branch: 'feat/x', target: 'origin/feat/x', ok: true, commits: 2 },
      ]);
      assert.strictEqual(fx.git(fx.p('o.git'), ['rev-parse', 'refs/heads/feat/x']), sha(fx, work, 'HEAD'));
    });
  }));

  check(await test('push feat/x tracking origin/feature/x → target origin/feature/x; that branch moves, no feat/x appears on origin', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x', 'feature/x');
      fx.commit(work, 'a');
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'push')), [
        { kind: 'push', branch: 'feat/x', target: 'origin/feature/x', ok: true, commits: 1 },
      ]);
      const o = fx.p('o.git');
      assert.strictEqual(fx.git(o, ['rev-parse', 'refs/heads/feature/x']), sha(fx, work, 'HEAD'));
      assert.strictEqual(fx.git(o, ['show-ref', '--verify', 'refs/heads/feat/x'], { allowFail: true }), '');
    });
  }));

  check(await test('push the remote rejects as non-fast-forward (origin moved since the last fetch) → failed part, origin unchanged', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      pushCommits(fx, other, 'feat/x', 1, 'theirs');
      fx.commit(work, 'mine');
      const o = fx.p('o.git');
      const before = fx.git(o, ['rev-parse', 'refs/heads/feat/x']);
      const [p] = parts(await runQuickOp(pin(work), 'push'));
      assert.strictEqual(p.kind, 'push');
      assert.ok(!p.ok, JSON.stringify(p));
      assert.strictEqual(p.detail, 'fetch first');
      assert.strictEqual(fx.git(o, ['rev-parse', 'refs/heads/feat/x']), before);
    });
  }));

  check(await test('push on a branch tracking another remote → nothing, and no push call', async () => {
    await withRepo(async ({ fx, work, calls }) => {
      fx.git(work, ['remote', 'add', 'upstream', fx.p('o.git')]);
      fx.git(work, ['fetch', '-q', 'upstream']);
      fx.git(work, ['checkout', '-q', '-b', 'feat/x', '--track', 'upstream/main']);
      fx.commit(work, 'a');
      assert.strictEqual((await runQuickOp(pin(work), 'push')).refusal, 'nothing');
      assert.strictEqual(calls.filter(c => c.args[0] === 'push').length, 0);
    });
  }));

  check(await test('push on a branch tracking origin/main → nothing', async () => {
    await withRepo(async ({ fx, work, calls }) => {
      fx.git(work, ['checkout', '-q', '-b', 'feat/x', '--track', 'origin/main']);
      fx.commit(work, 'a');
      assert.strictEqual((await runQuickOp(pin(work), 'push')).refusal, 'nothing');
      assert.strictEqual(calls.filter(c => c.args[0] === 'push').length, 0);
    });
  }));

  check(await test('push on the trunk 1 ahead → nothing (the trunk is never pushed)', async () => {
    await withRepo(async ({ fx, work, calls }) => {
      fx.commit(work, 'a');
      assert.strictEqual((await runQuickOp(pin(work), 'push')).refusal, 'nothing');
      assert.strictEqual(calls.filter(c => c.args[0] === 'push').length, 0);
    });
  }));

  check(await test('push runs the pre-push hook: a hook that exits 1 → failed part, origin unchanged', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      fx.commit(work, 'a');
      const hook = path.join(work, '.git', 'hooks', 'pre-push');
      fs.writeFileSync(hook, '#!/bin/sh\necho "running tests" >&2\necho "2 tests failed" >&2\nexit 1\n');
      fs.chmodSync(hook, 0o755);
      const o = fx.p('o.git');
      const before = fx.git(o, ['rev-parse', 'refs/heads/feat/x']);
      const [p] = parts(await runQuickOp(pin(work), 'push'));
      assert.ok(!p.ok, JSON.stringify(p));
      assert.strictEqual(p.detail, '2 tests failed');
      assert.strictEqual(fx.git(o, ['rev-parse', 'refs/heads/feat/x']), before);
    });
  }));

  check(await test('push the server hook declines → the hook\'s own line, then git\'s reason', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      fx.commit(work, 'a');
      const hook = path.join(fx.p('o.git'), 'hooks', 'pre-receive');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\necho\necho "error: no pushes on friday"\necho "ask ops"\nexit 1\n');
      fs.chmodSync(hook, 0o755);
      const [p] = parts(await runQuickOp(pin(work), 'push'));
      assert.ok(!p.ok, JSON.stringify(p));
      assert.strictEqual(p.detail, 'no pushes on friday (pre-receive hook declined)');
    });
  }));

  check(await test('gitReason: never a To, From or hint line; a branch name with parentheses is not the reason; nothing said is empty', async () => {
    const push = (s: string) => gitReason(s, 'push');
    assert.strictEqual(push('To /o.git\n ! [rejected]        fix(x) -> fix(x) (non-fast-forward)\nerror: failed to push some refs to \'/o.git\'\nhint: x\n'), 'non-fast-forward');
    assert.strictEqual(push("error: failed to push some refs to '/o.git'\n"), "failed to push some refs to '/o.git'");
    assert.strictEqual(push("fatal: Authentication failed for 'https://x/'\n"), "Authentication failed for 'https://x/'");
    assert.strictEqual(push('hint: a\nTo /o.git\n'), '');
    assert.strictEqual(gitReason('From /o\n ! [rejected]        main       -> main  (non-fast-forward)\n', 'fetch'), 'non-fast-forward');
    assert.strictEqual(gitReason('hint: Diverging branches\nfatal: Not possible to fast-forward, aborting.\n', 'merge'), 'Not possible to fast-forward, aborting.');
    assert.strictEqual(gitReason('error: a colon at the end:\nno indented line\n', 'merge'), 'a colon at the end:');
    assert.strictEqual(gitReason('', 'fetch'), '');
  }));

  check(await test('gitReason: a login in the remote address is redacted, the host stays (#1009)', async () => {
    const said = "fatal: unable to access 'https://bob:hunter2@git.lan/x.git/': Could not resolve host\n";
    for (const op of ['push', 'fetch'] as const) {
      assert.strictEqual(gitReason(said, op), "unable to access 'https://[redacted]@git.lan/x.git/': Could not resolve host", op);
    }
    assert.strictEqual(gitReason('remote: token=hunter2 expired\n ! [remote rejected] main -> main (denied)\n', 'push'), 'token=[redacted] expired (denied)');
  }));

  check(await test('gitReason: a fetch that moved some refs and then failed → the error, never a ref it did move', async () => {
    const moved = 'From /o\n   040430d..1cc0b88  main       -> origin/main\n * [new branch]      feat       -> origin/feat\n';
    assert.strictEqual(gitReason(`${moved}error: some local refs could not be updated; try running\n 'git remote prune origin' to remove any old, conflicting branches\n`, 'fetch'),
      "some local refs could not be updated; try running 'git remote prune origin' to remove any old, conflicting branches");
    assert.strictEqual(gitReason(`${moved}fatal: the remote end hung up unexpectedly\n`, 'fetch'), 'the remote end hung up unexpectedly');
    assert.strictEqual(gitReason(moved, 'fetch'), '');
  }));

  check(await test('#946: tags named like the branch and like its upstream → the push goes out, and a pull fast-forwards', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'v2');
      fx.git(work, ['tag', 'v2', 'main']);
      fx.git(work, ['tag', 'origin/v2', 'main']);
      fx.commit(work, 'a');
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'push')), [{ kind: 'push', branch: 'v2', target: 'origin/v2', ok: true, commits: 1 }]);
      assert.strictEqual(fx.git(fx.p('o.git'), ['rev-parse', 'refs/heads/v2']), sha(fx, work, 'HEAD'));
      fx.git(other, ['pull', '-q', 'origin', 'v2']);
      pushCommits(fx, other, 'v2', 2);
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'pull')), [{ kind: 'ff', branch: 'v2', target: 'origin/v2', ok: true, commits: 2 }]);
    });
  }));

  check(await test('#946: a tag named like the trunk on origin → the trunk still moves to origin/main, and on the trunk it fast-forwards', async () => {
    await withRepo(async ({ fx, work, other }) => {
      fx.git(other, ['tag', 'main']);
      fx.git(other, ['push', '-q', 'origin', 'refs/tags/main']);
      pushCommits(fx, other, 'main', 2);
      fx.git(work, ['fetch', '-q', 'origin', 'refs/tags/main:refs/tags/main']);
      fx.git(work, ['checkout', '-q', '-b', 'feat/z']);
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'pull')), [{ kind: 'move', branch: 'main', target: 'origin/main', ok: true, commits: 2 }]);
      assert.strictEqual(sha(fx, work, 'refs/heads/main'), sha(fx, other, 'refs/heads/main'));
      fx.git(work, ['checkout', '-q', 'main', '--']);
      pushCommits(fx, other, 'main', 1, 'more');
      assert.deepStrictEqual(parts(await runQuickOp(pin(work), 'pull')), [{ kind: 'ff', branch: 'main', target: 'origin/main', ok: true, commits: 1 }]);
    });
  }));

  check(await test('a second op on the same common dir while its lock is held → busy', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      const commonDir = fs.realpathSync(path.join(work, '.git'));
      const release = tryLockRepo(commonDir);
      assert.ok(release);
      try {
        assert.strictEqual((await runQuickOp(pin(work), 'pull')).refusal, 'busy');
      } finally {
        release();
      }
    });
  }));

  check(await test('an op while fetch-all is in flight → fetch-running', async () => {
    await withRepo(async ({ work }) => {
      // Fetch-all stays in flight while it waits on a lock elsewhere; its own git calls are canned so it touches nothing real once released.
      overrideFetchRunner(() => Promise.resolve({ code: 0, stdout: '', stderr: '', timedOut: false }));
      const release = tryLockRepo('/elsewhere')!;
      const p = fetchAll({});
      try {
        assert.strictEqual((await runQuickOp(pin(work), 'pull')).refusal, 'fetch-running');
      } finally {
        release();
        await p;
      }
    });
  }));

  check(await test('a git call that outlives the timeout → failed part with timedOut', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      overrideQuickRunner(spy(c => (c.args[0] === 'merge' ? Promise.resolve({ code: -1, stdout: '', stderr: '', timedOut: true }) : undefined)).run);
      const [p] = parts(await runQuickOp(pin(work), 'pull'));
      assert.deepStrictEqual(p, { kind: 'ff', branch: 'main', target: 'origin/main', ok: false, timedOut: true, detail: '' });
    });
  }));

  // A git child that cannot spawn once the lock is taken (#752): the op resolves — a refusal, or the parts it attempted — and leaves the lock free.
  const eagain = (): Promise<Answer> => Promise.reject(Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' }));
  /** Runs `op` with a runner that rejects EAGAIN on the calls `when` picks, then proves a second op on the same repo is not `busy`. */
  const spawnFailure = async (dir: string, op: 'pull' | 'push', when: (c: Call) => boolean): Promise<{ r: GitQuickResponse; calls: Call[] }> => {
    const s = spy(c => (when(c) ? eagain() : undefined));
    overrideQuickRunner(s.run);
    const r = await runQuickOp(pin(dir), op);
    assert.ok(s.calls.some(when), 'the failing call should have run');
    overrideQuickRunner(spy().run);
    assert.notStrictEqual((await runQuickOp(pin(dir), op)).refusal, 'busy', 'the lock should be released');
    return { r, calls: s.calls };
  };

  check(await test('spawn failure on the in-progress probe → not-ok, no rejection, lock released', async () => {
    await withRepo(async ({ work }) => {
      const { r } = await spawnFailure(work, 'pull', c => c.args[0] === 'rev-parse' && c.args.includes('--git-path'));
      assert.deepStrictEqual({ refusal: r.refusal, parts: r.parts }, { refusal: 'not-ok', parts: [] });
    });
  }));

  check(await test('spawn failure inside promptlessEnv → not-ok, no rejection, lock released', async () => {
    await withRepo(async ({ work }) => {
      const { r } = await spawnFailure(work, 'pull', c => c.args.join(' ') === 'config --get core.sshCommand');
      assert.deepStrictEqual({ refusal: r.refusal, parts: r.parts }, { refusal: 'not-ok', parts: [] });
    });
  }));

  check(await test('spawn failure on fetch origin → fetch-failed carrying the error, lock released', async () => {
    await withRepo(async ({ work }) => {
      const { r } = await spawnFailure(work, 'pull', c => c.args.length === 2 && c.args[0] === 'fetch' && c.args[1] === 'origin');
      assert.strictEqual(r.refusal, 'fetch-failed');
      assert.ok(r.detail?.includes('EAGAIN'), JSON.stringify(r));
    });
  }));

  check(await test('spawn failure on merge --ff-only → one failed ff part carrying the error, lock released', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      const { r } = await spawnFailure(work, 'pull', c => c.args[0] === 'merge');
      const [p, ...rest] = parts(r);
      assert.strictEqual(rest.length, 0);
      assert.ok(p.kind === 'ff' && !p.ok && p.timedOut === false && p.detail.includes('EAGAIN'), JSON.stringify(p));
    });
  }));

  check(await test('spawn failure on the trunk-move probe after a fast-forward → the ff part is reported, not lost', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      pushCommits(fx, other, 'feat/x', 1);
      fx.git(other, ['checkout', '-q', 'main']);
      pushCommits(fx, other, 'main', 1);
      const { r } = await spawnFailure(work, 'pull', c => c.args[0] === 'for-each-ref' && c.args.includes('--format=%(worktreepath)'));
      assert.deepStrictEqual(parts(r), [{ kind: 'ff', branch: 'feat/x', target: 'origin/feat/x', ok: true, commits: 1 }]);
      assert.strictEqual(sha(fx, work, 'HEAD'), sha(fx, other, 'feat/x'));
    });
  }));

  check(await test('spawn failure on the trunk move → one failed move part carrying the error, lock released', async () => {
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 2);
      fx.git(work, ['checkout', '-q', '-b', 'feat/z']);
      const { r } = await spawnFailure(work, 'pull', isRefspecFetch);
      const [p, ...rest] = parts(r);
      assert.strictEqual(rest.length, 0);
      assert.ok(p.kind === 'move' && !p.ok && p.timedOut === false && p.detail.includes('EAGAIN'), JSON.stringify(p));
    });
  }));

  check(await test('spawn failure on push → one failed push part carrying the error, lock released', async () => {
    await withRepo(async ({ fx, work, other }) => {
      trackedBranch(fx, work, other, 'feat/x');
      fx.commit(work, 'a');
      const { r } = await spawnFailure(work, 'push', c => c.args[0] === 'push');
      const [p, ...rest] = parts(r);
      assert.strictEqual(rest.length, 0);
      assert.ok(p.kind === 'push' && !p.ok && p.timedOut === false && p.detail.includes('EAGAIN'), JSON.stringify(p));
    });
  }));

  check(await test('no trunk (develop only, origin/HEAD unset), 2 ahead of origin/develop → nothing for both ops, and no call to origin', async () => {
    await withGitFixture(async fx => {
      const work = fx.clone(fx.bare('dev.git', ['develop']), 'dev');
      fx.git(work, ['remote', 'set-head', 'origin', '--delete']);
      fx.commit(work, 'one');
      fx.commit(work, 'two');
      const s = spy();
      overrideQuickRunner(s.run);
      try {
        for (const op of ['push', 'pull'] as const) assert.strictEqual((await runQuickOp(pin(work), op)).refusal, 'nothing', op);
        assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'push' || c.args[0] === 'fetch').map(c => c.args), []);
      } finally {
        overrideQuickRunner(null);
      }
    });
  }));

  check(await test('#895: only the merge may outlive the server; both fetches and the push end with it', async () => {
    await withRepo(async ({ fx, work, other, calls }) => {
      trackedBranch(fx, work, other, 'feat/x');
      pushCommits(fx, other, 'feat/x', 1);
      fx.git(other, ['checkout', '-q', 'main']);
      pushCommits(fx, other, 'main', 1);
      assert.strictEqual(parts(await runQuickOp(pin(work), 'pull')).length, 2);
      fx.commit(work, 'mine');
      assert.strictEqual(parts(await runQuickOp(pin(work), 'push')).length, 1);
      const seen = calls.filter(c => ['fetch', 'merge', 'push'].includes(c.args[0])).map(c => [c.args[0], c.args.length, keepOnExit(c.args)]);
      assert.deepStrictEqual(seen, [['fetch', 2, false], ['merge', 4, true], ['fetch', 3, false], ['push', 3, false]]);
      assert.deepStrictEqual(calls.filter(c => keepOnExit(c.args)).map(c => c.args[0]), ['merge']);
    });
  }));

  check(await test('#895: a pull whose merge is running when the server stops keeps that merge running', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withRepo(async ({ fx, work, other }) => {
      pushCommits(fx, other, 'main', 1);
      // git runs this hook inside `git merge`, in its process group, so the hook lives exactly as long as the merge is left alone.
      const pidFile = fx.p('hook.pid');
      const hook = path.join(work, '.git', 'hooks', 'post-merge');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`);
      fs.chmodSync(hook, 0o755);
      const { server, exited } = pullServer(fx, work);
      const hookPid = (): number => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0);
      try {
        for (let i = 0; i < 400 && hookPid() === 0 && server.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
        assert.ok(hookPid() > 1, 'the merge reached its hook');
        server.kill('SIGTERM');
        assert.strictEqual(await exited, 143);
        await new Promise(r => setTimeout(r, 500));
        assert.doesNotThrow(() => process.kill(hookPid(), 0), 'the merge was stopped with the server');
      } finally {
        server.kill('SIGKILL');
        if (hookPid() > 1) try { process.kill(hookPid(), 'SIGKILL'); } catch { /* gone */ }
      }
    });
  }));

  check(await test('#895: a merge that prints after the server has stopped still ends, with HEAD at the target and no file left behind', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withRepo(async ({ fx, work, other }) => {
      fx.commit(other, 'filtered', { '.gitattributes': '*.dat filter=slow\n', 'a.dat': 'a\n', 'b.dat': 'b\n' });
      fx.git(other, ['push', '-q', 'origin', 'main:main']);
      // git runs this filter while it writes the files, before HEAD moves. It holds the merge there until the case says the server is gone, then prints.
      const started = fx.p('filter.started');
      const gone = fx.p('server.gone');
      const filter = fx.p('filter.sh');
      fs.writeFileSync(filter,
        `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -f '${gone}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done\necho noise >&2 || exit 1\nexec cat\n`);
      fs.chmodSync(filter, 0o755);
      fx.git(work, ['config', 'filter.slow.smudge', `'${filter}'`]);
      fx.git(work, ['config', 'filter.slow.clean', 'cat']);
      fx.git(work, ['config', 'filter.slow.required', 'true']);
      const target = sha(fx, other, 'HEAD');
      const { server, exited } = pullServer(fx, work);
      try {
        for (let i = 0; i < 400 && !fs.existsSync(started) && server.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
        assert.ok(fs.existsSync(started), 'the merge reached its filter');
        assert.notStrictEqual(sha(fx, work, 'HEAD'), target, 'HEAD has not moved yet');
        server.kill('SIGTERM');
        assert.strictEqual(await exited, 143);
      } finally {
        server.kill('SIGKILL');
        fs.writeFileSync(gone, '');
      }
      for (let i = 0; i < 100 && sha(fx, work, 'HEAD') !== target; i++) await new Promise(r => setTimeout(r, 50));
      assert.strictEqual(sha(fx, work, 'HEAD'), target, `HEAD did not move; status: ${fx.git(work, ['status', '--porcelain'])}`);
      assert.strictEqual(fx.git(work, ['status', '--porcelain']), '');
    });
  }));

  console.log(`\ngit-quick: ${ok_}/${total} passed`);
  return total - ok_;
}
