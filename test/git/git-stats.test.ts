/**
 * `server/lib/git-stats.ts`: repo-level facts and the unmerged-branch list (spec `docs/superpowers/specs/2026-10-01-git-stats-design.md` §2, §7).
 * Every repo is real and built by `test/git-fixture.ts`; the reader runs through the real git runner wrapped in a spy that counts calls and in-flight
 * overlap.
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GIT_ENV,
  GATE_PREFIX,
  GitTimeoutError,
  MAX_PLACE_FILES,
  defaultGitRunner,
  makeGitRunner,
  memoKeys,
  readRepo,
  stripUserinfo,
  trunkOf,
} from '../../server/lib/git-stats.js';
import type { FactsCache, GitMemo, GitRunner } from '../../server/lib/git-stats.js';
import { ChildTimeoutError } from '../../server/lib/child-run.js';
import { memoGitBin, resolveGitBin } from '../../server/lib/git-bin.js';
import type { SpawnPinRow } from '../../server/lib/pin-rows.js';
import type { RepoGitStats } from '../../shared/types.js';
import { GitFixture, withGitFixture } from '../git-fixture.js';
import { holdTimeout, pidGone, pidIn } from '../hold-timeout.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

interface Spy {
  run: GitRunner;
  calls: string[][];
  maxInFlight: number;
}

/** Wraps `inner` and records every call's args plus the highest number of calls ever in flight at once. */
function spy(inner: GitRunner = defaultGitRunner): Spy {
  const s: Spy = { calls: [], maxInFlight: 0, run: async () => ({ code: 0, stdout: '', stderr: '' }) };
  let inFlight = 0;
  s.run = async (cwd, args, env) => {
    s.calls.push(args);
    s.maxInFlight = Math.max(s.maxInFlight, ++inFlight);
    try { return await inner(cwd, args, env); } finally { inFlight--; }
  };
  return s;
}

function pin(p: string | null, name = 'repo'): SpawnPinRow {
  return { dirName: `-dir-${name}`, name, path: p, lastActiveMs: null, listed: true, spawnable: true };
}

async function read(p: string | null, run: GitRunner = defaultGitRunner): Promise<RepoGitStats> {
  const memo: GitMemo = new Map();
  return readRepo(pin(p), run, memo);
}

/** Narrows to the `ok` variant, failing with the whole result otherwise. */
function ok(r: RepoGitStats): Extract<RepoGitStats, { state: 'ok' }> {
  assert.strictEqual(r.state, 'ok', `expected ok, got ${JSON.stringify(r)}`);
  return r as Extract<RepoGitStats, { state: 'ok' }>;
}

/** The branch list and both counts, for the cases that assert all three at once. */
function tally(r: Extract<RepoGitStats, { state: 'ok' }>) {
  return { branches: r.branches, unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount };
}

/** A clone of a one-commit `main` origin. */
function cleanClone(fx: GitFixture): string {
  return fx.clone(fx.bare('origin.git'), 'work');
}

/**
 * A clone with two branches off the first commit: `slow`, one unmerged commit (2 behind origin/main), and `picked`, cherry-picked onto main and pushed, so
 * the cherry proof hides it.
 */
function slowAndPicked(fx: GitFixture): string {
  const work = cleanClone(fx);
  fx.git(work, ['checkout', '-q', '-b', 'slow']);
  fx.commit(work, 'slow work');
  fx.git(work, ['checkout', '-q', '-b', 'picked', 'main']);
  fx.commit(work, 'picked work');
  fx.git(work, ['checkout', '-q', 'main']);
  fx.commit(work, 'main moves');
  fx.git(work, ['cherry-pick', 'picked']);
  fx.git(work, ['push', '-q', 'origin', 'main']);
  return work;
}

/** A file with one block twice, the first copy holding `new` and the second holding `second`; the context around both is the same. */
const twoBlocks = (second: string): string => {
  const block = (line: string) => `a\nb\nc\n${line}d\ne\nf\n`;
  return `top\n${block('new\n')}middle\n${block(second)}end\n`;
};

/** A clone where `feat` adds `new` to the second block of `f.txt` and `main`, checked out and not pushed, has picked it. */
function pickedIntoSecondBlock(fx: GitFixture): string {
  const work = cleanClone(fx);
  fx.commit(work, 'f', { 'f.txt': twoBlocks('') });
  fx.git(work, ['push', '-q', 'origin', 'main']);
  fx.git(work, ['checkout', '-q', '-b', 'feat']);
  fx.commit(work, 'new in the second block', { 'f.txt': twoBlocks('new\n') });
  fx.git(work, ['checkout', '-q', 'main']);
  fx.commit(work, 'main moves');
  fx.git(work, ['cherry-pick', 'feat']);
  return work;
}

/** The real runner, except `git cherry` against `refs/heads/slow` outlives its timeout. */
const slowCherry: GitRunner = async (cwd, args, env) => {
  if (args[0] === 'cherry' && args.includes('refs/heads/slow')) throw new GitTimeoutError(5000);
  return defaultGitRunner(cwd, args, env);
};

export async function run(): Promise<number> {
  console.log('\n=== git-stats: repo facts and branches ===\n');
  let ok_ = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok_++; };

  check(await test('clean clone on main: ok, on trunk, nothing uncommitted, level with origin, calls one at a time', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const s = spy();
      const r = ok(await read(work, s.run));
      assert.deepStrictEqual(
        { branch: r.branch, detachedSha: r.detachedSha, onTrunk: r.onTrunk, uncommitted: r.uncommitted, trunk: r.trunk, hasOrigin: r.hasOrigin },
        { branch: 'main', detachedSha: null, onTrunk: true, uncommitted: 0, trunk: 'main', hasOrigin: true },
      );
      assert.deepStrictEqual(r.trunkVsOrigin, { ahead: 0, behind: 0 });
      assert.deepStrictEqual(r.trunkRefs, { local: true, origin: true });
      assert.strictEqual(r.toplevel, work);
      assert.deepStrictEqual(
        { branches: r.branches, unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount },
        { branches: [], unmergedTotal: 0, mergedCount: 0 },
      );
      assert.deepStrictEqual({ dirName: r.dirName, name: r.name, path: r.path }, { dirName: '-dir-repo', name: 'repo', path: work });
      assert.strictEqual(s.maxInFlight, 1);
    });
  }));

  check(await test('one modified tracked file + one untracked file at the root → uncommitted 2', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const tracked = fs.readdirSync(work).find(f => f.endsWith('.txt'))!;
      fs.appendFileSync(path.join(work, tracked), 'more\n');
      fs.writeFileSync(path.join(work, 'new.txt'), 'x');
      assert.strictEqual(ok(await read(work)).uncommitted, 2);
    });
  }));

  check(await test('one staged rename + one untracked dir holding 2 files → uncommitted 2', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.commit(work, 'rename me', { 'old-name.txt': 'content that git can follow across a rename\n' });
      fx.git(work, ['mv', 'old-name.txt', 'new-name.txt']);
      fs.mkdirSync(path.join(work, 'loose'));
      fs.writeFileSync(path.join(work, 'loose', 'a.txt'), 'a');
      fs.writeFileSync(path.join(work, 'loose', 'b.txt'), 'b');
      assert.strictEqual(ok(await read(work)).uncommitted, 2);
    });
  }));

  check(await test('one .gitignored file and nothing else changed → uncommitted 0', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.commit(work, 'ignore logs', { '.gitignore': '*.log\n' });
      fs.writeFileSync(path.join(work, 'debug.log'), 'noise');
      assert.strictEqual(ok(await read(work)).uncommitted, 0);
    });
  }));

  check(await test('detached HEAD → branch null, detachedSha = git rev-parse --short HEAD', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '--detach']);
      // The machine's own config, as the reader sees it: a global core.abbrev must not make this differ.
      const expected = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
      const r = ok(await read(work));
      assert.strictEqual(r.branch, null);
      assert.strictEqual(r.detachedSha, expected);
      assert.strictEqual(r.onTrunk, false);
    });
  }));

  check(await test('unborn HEAD (fresh git init -b main) → ok, branch main, trunk null', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('fresh');
      const r = ok(await read(repo));
      assert.deepStrictEqual(
        {
          branch: r.branch, detachedSha: r.detachedSha, trunk: r.trunk, onTrunk: r.onTrunk,
          hasOrigin: r.hasOrigin, trunkVsOrigin: r.trunkVsOrigin, trunkRefs: r.trunkRefs, branches: r.branches,
        },
        { branch: 'main', detachedSha: null, trunk: null, onTrunk: false, hasOrigin: false, trunkVsOrigin: null, trunkRefs: null, branches: [] },
      );
    });
  }));

  check(await test('no remote, branch master → trunk master, hasOrigin false, trunkVsOrigin null', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('legacy', 'master');
      fx.commit(repo, 'first');
      const r = ok(await read(repo));
      assert.deepStrictEqual(
        { trunk: r.trunk, hasOrigin: r.hasOrigin, trunkVsOrigin: r.trunkVsOrigin, trunkRefs: r.trunkRefs, onTrunk: r.onTrunk },
        { trunk: 'master', hasOrigin: false, trunkVsOrigin: null, trunkRefs: { local: true, origin: false }, onTrunk: true },
      );
    });
  }));

  check(await test('origin exists but has no origin/main → trunkRefs {local: true, origin: false}, hasOrigin true', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('unpushed', 'main');
      fx.commit(repo, 'first');
      fx.git(repo, ['remote', 'add', 'origin', fx.bare('other-origin.git', ['elsewhere'])]);
      const r = ok(await read(repo));
      assert.deepStrictEqual(
        { trunk: r.trunk, hasOrigin: r.hasOrigin, trunkVsOrigin: r.trunkVsOrigin, trunkRefs: r.trunkRefs },
        { trunk: 'main', hasOrigin: true, trunkVsOrigin: null, trunkRefs: { local: true, origin: false } },
      );
    });
  }));

  check(await test('only branch dev, no origin → trunk null', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('devonly', 'dev');
      fx.commit(repo, 'first');
      const r = ok(await read(repo));
      assert.strictEqual(r.trunk, null);
      assert.strictEqual(r.trunkRefs, null);
      assert.strictEqual(await trunkOf(defaultGitRunner, repo), null);
    });
  }));

  check(await test('origin/HEAD → origin/develop with a local develop → trunk develop (origin/HEAD beats main)', async () => {
    await withGitFixture(async fx => {
      const work = fx.clone(fx.bare('origin.git', ['main', 'develop'], 'develop'), 'work');
      const r = ok(await read(work));
      assert.deepStrictEqual(
        { trunk: r.trunk, branch: r.branch, onTrunk: r.onTrunk, trunkVsOrigin: r.trunkVsOrigin },
        { trunk: 'develop', branch: 'develop', onTrunk: true, trunkVsOrigin: { ahead: 0, behind: 0 } },
      );
    });
  }));

  check(await test('origin/HEAD → origin/develop, no local develop → trunk develop, no trunkVsOrigin, off trunk, refs/heads/develop unnamed', async () => {
    await withGitFixture(async fx => {
      const work = fx.clone(fx.bare('origin.git', ['main', 'develop'], 'develop'), 'work');
      fx.git(work, ['checkout', '-q', '-b', 'feature']);
      fx.git(work, ['branch', '-q', '-D', 'develop']);
      const s = spy();
      const r = ok(await read(work, s.run));
      assert.deepStrictEqual(
        { trunk: r.trunk, trunkVsOrigin: r.trunkVsOrigin, trunkRefs: r.trunkRefs, onTrunk: r.onTrunk, branch: r.branch },
        { trunk: 'develop', trunkVsOrigin: null, trunkRefs: { local: false, origin: true }, onTrunk: false, branch: 'feature' },
      );
      const named = s.calls.filter(args => args.some(a => a.includes('refs/heads/develop')));
      assert.deepStrictEqual(named, []);
    });
  }));

  check(await test('local main 1 ahead, 2 behind origin/main → trunkVsOrigin {ahead: 1, behind: 2}', async () => {
    await withGitFixture(async fx => {
      const bare = fx.bare('origin.git');
      const work = fx.clone(bare, 'work');
      const other = fx.clone(bare, 'other');
      fx.commit(other, 'upstream one');
      fx.commit(other, 'upstream two');
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fx.commit(work, 'local only');
      fx.git(work, ['fetch', '-q', 'origin']);
      assert.deepStrictEqual(ok(await read(work)).trunkVsOrigin, { ahead: 1, behind: 2 });
    });
  }));

  check(await test('mid-rebase with a conflict → ok, branch null, detachedSha set, uncommitted ≥ 1', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feature']);
      fx.commit(work, 'feature side', { 'clash.txt': 'feature\n' });
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main side', { 'clash.txt': 'main\n' });
      fx.git(work, ['checkout', '-q', 'feature']);
      fx.git(work, ['rebase', 'main'], { allowFail: true });
      const stopped = ['rebase-merge', 'rebase-apply'].some(d => fs.existsSync(path.join(work, '.git', d)));
      assert.ok(stopped, 'fixture: rebase should be stopped');
      const r = ok(await read(work));
      assert.strictEqual(r.branch, null);
      assert.ok(r.detachedSha && /^[0-9a-f]{4,}$/.test(r.detachedSha), `detachedSha ${r.detachedSha}`);
      assert.ok(r.uncommitted >= 1, `uncommitted ${r.uncommitted}`);
    });
  }));

  check(await test('mid-merge with a conflict on main → ok, branch main, detachedSha null, uncommitted ≥ 1', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'other']);
      fx.commit(work, 'other side', { 'clash.txt': 'other\n' });
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main side', { 'clash.txt': 'main\n' });
      fx.git(work, ['merge', 'other'], { allowFail: true });
      assert.ok(fs.existsSync(path.join(work, '.git', 'MERGE_HEAD')), 'fixture: merge should be stopped');
      const r = ok(await read(work));
      assert.strictEqual(r.branch, 'main');
      assert.strictEqual(r.detachedSha, null);
      assert.ok(r.uncommitted >= 1, `uncommitted ${r.uncommitted}`);
    });
  }));

  check(await test('pin with path null → missing, no git call', async () => {
    const s = spy();
    const r = await read(null, s.run);
    assert.strictEqual(r.state, 'missing');
    assert.strictEqual(s.calls.length, 0);
  }));

  check(await test('pin to a deleted folder → missing, no git call', async () => {
    await withGitFixture(async fx => {
      const gone = cleanClone(fx);
      fs.rmSync(gone, { recursive: true, force: true });
      const s = spy();
      const r = await read(gone, s.run);
      assert.strictEqual(r.state, 'missing');
      assert.strictEqual(s.calls.length, 0);
    });
  }));

  check(await test('pin to a plain folder → not-git', async () => {
    await withGitFixture(async fx => {
      const r = await read(fx.plain('notes'));
      assert.deepStrictEqual(r, { dirName: '-dir-repo', name: 'repo', path: fx.p('notes'), state: 'not-git' });
    });
  }));

  check(await test('pin to a repo subdirectory → toplevel is the repo root, same facts as pinning the root', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.commit(work, 'nested', { 'pkg/src/index.txt': 'x' });
      fs.writeFileSync(path.join(work, 'top-level-untracked.txt'), 'x');
      const sub = path.join(work, 'pkg', 'src');
      const fromSub = ok(await read(sub));
      const fromRoot = ok(await read(work));
      assert.strictEqual(fromSub.toplevel, work);
      assert.strictEqual(fromSub.path, sub);
      assert.deepStrictEqual({ ...fromSub, path: null }, { ...fromRoot, path: null });
      assert.strictEqual(fromSub.uncommitted, 1);
    });
  }));

  check(await test('no FETCH_HEAD anywhere → fetchedAtMs null', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      assert.ok(!fs.existsSync(path.join(work, '.git', 'FETCH_HEAD')), 'fixture: a clone should not write FETCH_HEAD');
      assert.strictEqual(ok(await read(work)).fetchedAtMs, null);
    });
  }));

  check(await test('.git/FETCH_HEAD mtime set 2h ago → fetchedAtMs is that mtime', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['fetch', '-q', 'origin']);
      const fetchHead = path.join(work, '.git', 'FETCH_HEAD');
      const at = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(fetchHead, at, at);
      assert.strictEqual(ok(await read(work)).fetchedAtMs, fs.statSync(fetchHead).mtimeMs);
    });
  }));

  check(await test('fetch run only from a linked worktree, 1h ago → fetchedAtMs is that worktree FETCH_HEAD mtime, .git/FETCH_HEAD absent', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      fx.git(wt, ['fetch', '-q', 'origin']);
      const wtFetchHead = path.join(work, '.git', 'worktrees', 'wt', 'FETCH_HEAD');
      assert.ok(fs.existsSync(wtFetchHead), 'fixture: the worktree fetch should write its own FETCH_HEAD');
      assert.ok(!fs.existsSync(path.join(work, '.git', 'FETCH_HEAD')), 'fixture: .git/FETCH_HEAD should be absent');
      const at = new Date(Date.now() - 3600_000);
      fs.utimesSync(wtFetchHead, at, at);
      assert.strictEqual(ok(await read(work)).fetchedAtMs, fs.statSync(wtFetchHead).mtimeMs);
    });
  }));

  check(await test('runner that rejects with a timeout → error whose message names the timeout', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const timingOut: GitRunner = async () => { throw new GitTimeoutError(5000); };
      const r = await read(work, timingOut);
      assert.strictEqual(r.state, 'error');
      assert.match((r as { message: string }).message, /timed out after 5s/);
    });
  }));

  check(await test('runner whose spawn fails with ENOENT → error "git not found"', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const noGit = makeGitRunner({ bin: fx.p('no-such-dir/git') });
      const r = await read(work, noGit);
      assert.deepStrictEqual(r, { dirName: '-dir-repo', name: 'repo', path: work, state: 'error', message: 'git not found' });
    });
  }));

  check(await test('the real runner rejects with GitTimeoutError when git outlives its timeout', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      // `hash-object --stdin` waits on a stdin the runner never closes, so it can only end by the timeout. It writes nothing without `-w`.
      await assert.rejects(
        makeGitRunner({ timeoutMs: 200 })(work, ['hash-object', '--stdin']),
        (e: unknown) => e instanceof GitTimeoutError && e.timeoutMs === 200,
      );
    });
  }));

  check(await test('a git that ignores SIGTERM still ends in GitTimeoutError, after the grace, and is killed', async () => {
    await withGitFixture(async fx => {
      const bin = fx.p('stubborn-git');
      const pidFile = fx.p('stubborn.pid');
      fs.writeFileSync(bin, `#!/bin/sh\ntrap "" TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
      const limit = holdTimeout(200, () => pidIn(pidFile) > 0);
      let hung: NodeJS.Timeout | undefined;
      try {
        const call = makeGitRunner({ timeoutMs: 200, bin })(fx.root, ['status']);
        await assert.rejects(
          Promise.race([call, new Promise((_, reject) => { hung = setTimeout(reject, 25_000, new Error('hung')); })]),
          (e: unknown) => e instanceof GitTimeoutError && e.timeoutMs === 200,
        );
        const took = Date.now() - limit.firedAt();
        assert.ok(took >= 900, `git gets a second to remove its lock files before the SIGKILL, not ${took} ms`);
        assert.ok(took < 3800, `the call ends with the grace, not after ${took} ms`);
        const pid = pidIn(pidFile);
        for (let i = 0; i < 40 && !pidGone(pid); i++) await new Promise(r => setTimeout(r, 50));
        assert.strictEqual(pidGone(pid), true, 'the SIGKILL ended it');
      } finally {
        limit.restore();
        clearTimeout(hung);
        // It ignores SIGTERM and loops for ever, so a case that failed must not leave it behind.
        const pid = pidIn(pidFile);
        if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ }
      }
    });
  }));

  // A main thread blocked past the timeout lets the timer fire before the already-exited child's exit is read. `execFile`'s own `timeout` then destroys
  // stdout and still reports success with empty output (#168); the runner must keep whatever the child really printed.
  const stall = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy-wait */ } };

  check(await test('a stalled event loop past the timeout keeps a finished call\'s stdout', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['branch', 'feat']);
      const refsArgs = ['for-each-ref', '--format=%(refname)', 'refs/heads'];
      const headArgs = ['rev-parse', '--verify', '--quiet', 'HEAD'];
      const runner = makeGitRunner({ timeoutMs: 200 });
      const expected = [await runner(work, refsArgs), await runner(work, headArgs)];
      assert.ok(expected[0].stdout.includes('refs/heads/feat'), 'fixture: for-each-ref should list feat');
      assert.match(expected[1].stdout, /^[0-9a-f]{40}\n$/, 'fixture: rev-parse should print a sha');
      const pending = Promise.all([runner(work, refsArgs), runner(work, headArgs)]);
      stall(600);
      const got = await pending;
      assert.deepStrictEqual(got.map(r => ({ code: r.code, stdout: r.stdout })), expected.map(r => ({ code: 0, stdout: r.stdout })));
    });
  }));

  check(await test('a stalled event loop past the timeout keeps a finished call\'s non-zero exit', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const pending = makeGitRunner({ timeoutMs: 200 })(work, ['show-ref', '--verify', '--quiet', 'refs/heads/no-such-branch']);
      stall(600);
      assert.strictEqual((await pending).code, 1);
    });
  }));

  check(await test('GIT_ENV holds the three overrides, and the real runner hands them to the child', async () => {
    assert.strictEqual(GIT_ENV.GIT_OPTIONAL_LOCKS, '0');
    assert.strictEqual(GIT_ENV.GIT_TERMINAL_PROMPT, '0');
    assert.strictEqual(GIT_ENV.LC_ALL, 'C');
    await withGitFixture(async fx => {
      const res = await makeGitRunner({ bin: '/usr/bin/env' })(fx.root, []);
      const lines = res.stdout.split('\n');
      for (const kv of ['GIT_OPTIONAL_LOCKS=0', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C']) assert.ok(lines.includes(kv), `child env lacks ${kv}`);
    });
  }));

  // ── Branches: unmerged list, ahead/behind against the base, merged proof, worktree badge, memo ──

  check(await test('branch 3 ahead / 2 behind origin/main → ahead 3, behind 2', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      for (const m of ['f1', 'f2', 'f3']) fx.commit(work, m);
      fx.git(work, ['checkout', '-q', 'main']);
      for (const m of ['m1', 'm2']) fx.commit(work, m);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual(r.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })), [{ name: 'feat', ahead: 3, behind: 2 }]);
      assert.deepStrictEqual({ unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount }, { unmergedTotal: 1, mergedCount: 0 });
      assert.strictEqual(r.branches[0].lastCommitMs, Number(fx.git(work, ['log', '-1', '--format=%ct', 'feat'])) * 1000);
    });
  }));

  check(await test('branch fast-forward merged into main, pushed → hidden, mergedCount 1', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'done');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.git(work, ['merge', '-q', '--ff-only', 'feat']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual(tally(r), { branches: [], unmergedTotal: 0, mergedCount: 1 });
    });
  }));

  check(await test('branch created at origin/main tip with no commits → hidden, mergedCount 1', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['branch', 'empty']);
      const r = ok(await read(work));
      assert.deepStrictEqual(tally(r), { branches: [], unmergedTotal: 0, mergedCount: 1 });
    });
  }));

  check(await test('single commit cherry-picked onto main, pushed → hidden by git cherry, mergedCount 1', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'pick me');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['cherry-pick', 'feat']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      assert.strictEqual(fx.git(work, ['rev-list', '--count', 'origin/main..feat']), '1', 'fixture: feat should not be an ancestor of origin/main');
      const s = spy();
      const r = ok(await read(work, s.run));
      assert.deepStrictEqual(tally(r), { branches: [], unmergedTotal: 0, mergedCount: 1 });
      assert.ok(s.calls.some(a => a[0] === 'cherry'), 'the proof should have come from git cherry');
    });
  }));

  check(await test('cherry-picked commit also passes the containment gate: an apply --check runs against a scratch index', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'pick me');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['cherry-pick', 'feat']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const indexBefore = fs.readFileSync(path.join(work, '.git', 'index'));
      const seen: (string | undefined)[] = [];
      const run: GitRunner = async (cwd, args, env) => {
        if (args.includes('apply')) seen.push(env?.GIT_INDEX_FILE);
        return defaultGitRunner(cwd, args, env);
      };
      const r = ok(await read(work, run));
      assert.strictEqual(r.mergedCount, 1);
      assert.strictEqual(seen.length, 1, 'the gate should run one apply --check');
      const index = seen[0];
      assert.ok(index !== undefined && index.startsWith(path.join(os.tmpdir(), GATE_PREFIX)), `apply should read a scratch index, got ${index}`);
      assert.ok(!fs.existsSync(path.dirname(index)), 'the scratch dir should be gone after the read');
      assert.ok(fs.readFileSync(path.join(work, '.git', 'index')).equals(indexBefore), 'the repo index must be untouched');
    });
  }));

  for (const cfg of [null, '[apply]\n\tignoreWhitespace = change\n']) {
    check(await test(`whitespace-only behavioural edit picked onto main with other whitespace → shown, not merged${cfg ? ' (apply.ignoreWhitespace=change globally)' : ''}`, async () => {
      await withGitFixture(async fx => {
        const work = cleanClone(fx);
        const py = (indent: string) => ({ 'f.py': `def f(x):\n    if x:\n        a()\n${indent}b()\n` });
        fx.commit(work, 'f four', py('    '));
        fx.git(work, ['push', '-q', 'origin', 'main']);
        fx.git(work, ['checkout', '-q', '-b', 'feat']);
        fx.commit(work, 'f eight', py('        '));
        fx.git(work, ['checkout', '-q', 'main']);
        fx.commit(work, 'f tab', py('\t'));
        fx.git(work, ['push', '-q', 'origin', 'main']);
        assert.ok(fx.git(work, ['cherry', 'origin/main', 'feat']).startsWith('-'), 'fixture: cherry should call feat patch-equivalent');
        let run: GitRunner = defaultGitRunner;
        if (cfg) {
          const global = fx.p('global.gitconfig');
          fs.writeFileSync(global, cfg);
          run = (cwd, args, env) => defaultGitRunner(cwd, args, { ...env, GIT_CONFIG_GLOBAL: global });
        }
        const r = ok(await read(work, run));
        assert.deepStrictEqual(
          { branches: r.branches.map(b => b.name), unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount },
          { branches: ['feat'], unmergedTotal: 1, mergedCount: 0 },
        );
      });
    }));
  }

  // #936: `apply` takes a hunk at any line where its context fits, so another copy of the same block answers for the one the branch changed.
  check(await test('change picked onto main and then reverted, while an identical block elsewhere in the file still holds it → shown, not merged', async () => {
    await withGitFixture(async fx => {
      const work = pickedIntoSecondBlock(fx);
      fx.git(work, ['revert', '--no-edit', 'HEAD']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      assert.ok(fx.git(work, ['cherry', 'origin/main', 'feat']).startsWith('-'), 'fixture: cherry should call feat patch-equivalent');
      const r = ok(await read(work));
      assert.deepStrictEqual({ names: r.branches.map(b => b.name), mergedCount: r.mergedCount }, { names: ['feat'], mergedCount: 0 });
    });
  }));

  check(await test('change picked onto main, which then edits other lines of the file and moves it → still hidden, mergedCount 1', async () => {
    await withGitFixture(async fx => {
      const work = pickedIntoSecondBlock(fx);
      fx.commit(work, 'lines above and below', { 'f.txt': `é above\n${twoBlocks('new\n')}below\n` });
      fx.git(work, ['push', '-q', 'origin', 'main']);
      assert.deepStrictEqual(tally(ok(await read(work))), { branches: [], unmergedTotal: 0, mergedCount: 1 });
    });
  }));

  check(await test('the same with a byte that is not UTF-8 in the file → shown: text the runner cannot carry unchanged is no proof', async () => {
    await withGitFixture(async fx => {
      const work = pickedIntoSecondBlock(fx);
      fs.writeFileSync(path.join(work, 'f.txt'), Buffer.concat([Buffer.from([0xe9, 0x0a]), Buffer.from(twoBlocks('new\n'))]));
      fx.git(work, ['commit', '-q', '-am', 'latin1 line above']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual({ names: r.branches.map(b => b.name), mergedCount: r.mergedCount }, { names: ['feat'], mergedCount: 0 });
    });
  }));

  check(await test('a file elsewhere on main whose name is not UTF-8 → the picked branch is still hidden, mergedCount 1', async () => {
    await withGitFixture(async fx => {
      const work = pickedIntoSecondBlock(fx);
      // Through the index: macOS refuses such a name on disk.
      const blob = fx.git(work, ['rev-parse', 'HEAD:f.txt']);
      const entry = Buffer.concat([Buffer.from(`100644 ${blob}\tcaf`), Buffer.from([0xe9]), Buffer.from('.txt\0')]);
      execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: work, input: entry });
      fx.git(work, ['commit', '-q', '-m', 'a latin1 name']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      assert.ok(fx.git(work, ['ls-tree', '--name-only', 'origin/main']).includes('caf\\351.txt'), 'fixture: main should hold the latin1 name');
      assert.deepStrictEqual(tally(ok(await read(work))), { branches: [], unmergedTotal: 0, mergedCount: 1 });
    });
  }));

  check(await test('two picked files, the second one reverted since → shown: the place check asks every file of the branch', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.commit(work, 'two files', { 'a.txt': twoBlocks(''), 'b.txt': twoBlocks('') });
      fx.git(work, ['push', '-q', 'origin', 'main']);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'new in both', { 'a.txt': twoBlocks('new\n'), 'b.txt': twoBlocks('new\n') });
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['cherry-pick', 'feat']);
      fx.commit(work, 'a goes on, b goes back', { 'a.txt': `${twoBlocks('new\n')}below\n`, 'b.txt': twoBlocks('') });
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual({ names: r.branches.map(b => b.name), mergedCount: r.mergedCount }, { names: ['feat'], mergedCount: 0 });
    });
  }));

  check(await test('more files to check one by one than MAX_PLACE_FILES → shown, and none of them is read', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const files = (content: string) => Object.fromEntries(Array.from({ length: MAX_PLACE_FILES + 1 }, (_, i) => [`f${i}.txt`, content]));
      fx.commit(work, 'many files', files(twoBlocks('')));
      fx.git(work, ['push', '-q', 'origin', 'main']);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'new in all', files(twoBlocks('new\n')));
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['cherry-pick', 'feat']);
      fx.commit(work, 'a line below in all', files(`${twoBlocks('new\n')}below\n`));
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const s = spy();
      assert.strictEqual(ok(await read(work, s.run)).mergedCount, 0);
      assert.ok(s.calls.some(a => a.includes('apply')) && !s.calls.some(a => a[0] === 'cat-file'), 'the gate should stop between apply and the first file');
    });
  }));

  check(await test('a file too big for the runner in the place check → branch shown, repo ok', async () => {
    await withGitFixture(async fx => {
      const work = pickedIntoSecondBlock(fx);
      fx.commit(work, 'line below', { 'f.txt': `${twoBlocks('new\n')}below\n` });
      fx.git(work, ['push', '-q', 'origin', 'main']);
      let asked = 0;
      const run: GitRunner = async (cwd, args, env) => {
        if (args[0] !== 'cat-file') return defaultGitRunner(cwd, args, env);
        asked++;
        throw Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      };
      const r = ok(await read(work, run));
      assert.strictEqual(asked, 1, 'the place check should read the file, and stop at the first refusal');
      assert.deepStrictEqual({ names: r.branches.map(b => b.name), mergedCount: r.mergedCount }, { names: ['feat'], mergedCount: 0 });
    });
  }));

  check(await test('the gate\'s apply times out → cherry-picked branch shown, repo ok', async () => {
    await withGitFixture(async fx => {
      const work = slowAndPicked(fx);
      const run: GitRunner = async (cwd, args, env) => {
        if (args.includes('apply')) throw new GitTimeoutError(5000);
        return defaultGitRunner(cwd, args, env);
      };
      const r = ok(await read(work, run));
      assert.deepStrictEqual(r.branches.map(b => b.name).sort(), ['picked', 'slow']);
      assert.strictEqual(r.mergedCount, 0);
    });
  }));

  check(await test('a runner that drops the per-call env → the gate refuses (branch shown) and the repo index is untouched', async () => {
    await withGitFixture(async fx => {
      const work = slowAndPicked(fx);
      const indexBefore = fs.readFileSync(path.join(work, '.git', 'index'));
      const calls: string[][] = [];
      const envBlind: GitRunner = async (cwd, args) => { calls.push(args); return defaultGitRunner(cwd, args); };
      const r = ok(await read(work, envBlind));
      assert.strictEqual(r.mergedCount, 0);
      assert.ok(!calls.some(a => a.includes('read-tree') || a.includes('apply')), 'no read-tree or apply without the scratch index');
      assert.ok(fs.readFileSync(path.join(work, '.git', 'index')).equals(indexBefore), 'the repo index must be untouched');
    });
  }));

  check(await test('2 commits squash-merged as 1 → shown as unmerged, ahead 2 (the accepted error)', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'part one');
      fx.commit(work, 'part two');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.git(work, ['merge', '-q', '--squash', 'feat']);
      fx.git(work, ['commit', '-q', '-m', 'squash feat']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual(r.branches.map(b => ({ name: b.name, ahead: b.ahead })), [{ name: 'feat', ahead: 2 }]);
      assert.strictEqual(r.mergedCount, 0);
    });
  }));

  check(await test('X on the branch and cherry-picked onto main, plus a merge of main in the branch → shown (the no-merges rule refuses)', async () => {
    await withGitFixture(async fx => {
      // The merge lands before the cherry-pick. Merged after it, the merge would carry X' into the branch, leave no upstream-only commit for X to match,
      // and cherry would print `+`, so the no-merges rule would never be what refuses.
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'X');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'other');
      fx.git(work, ['checkout', '-q', 'feat']);
      fx.git(work, ['merge', '-q', '--no-edit', 'main']);
      fx.git(work, ['checkout', '-q', 'main']);
      fx.git(work, ['cherry-pick', fx.git(work, ['rev-parse', 'feat^1'])]);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const signs = fx.git(work, ['cherry', 'origin/main', 'feat']).split('\n').map(l => l[0]);
      assert.ok(signs.length >= 1 && signs.every(c => c === '-'), `fixture: cherry should print only '-', got ${JSON.stringify(signs)}`);
      const r = ok(await read(work));
      assert.deepStrictEqual(r.branches.map(b => ({ name: b.name, ahead: b.ahead })), [{ name: 'feat', ahead: 2 }]);
      assert.strictEqual(r.mergedCount, 0);
    });
  }));

  check(await test('local main behind origin/main, branch merged on origin only → hidden (base is origin/main)', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'landed upstream');
      fx.git(work, ['push', '-q', 'origin', 'feat:main']);
      fx.git(work, ['checkout', '-q', 'main']);
      assert.strictEqual(fx.git(work, ['rev-list', '--count', 'main..feat']), '1', 'fixture: local main should not contain feat');
      const r = ok(await read(work));
      assert.deepStrictEqual(tally(r), { branches: [], unmergedTotal: 0, mergedCount: 1 });
      assert.deepStrictEqual(r.trunkVsOrigin, { ahead: 0, behind: 1 });
    });
  }));

  check(await test('no trunk, branches a and b → both listed with ahead/behind null, mergedCount 0', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('notrunk', 'a');
      fx.commit(repo, 'on a');
      fx.git(repo, ['checkout', '-q', '-b', 'b']);
      fx.commit(repo, 'on b');
      const s = spy();
      const r = ok(await read(repo, s.run));
      assert.strictEqual(r.trunk, null);
      assert.deepStrictEqual(
        r.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })),
        [{ name: 'b', ahead: null, behind: null }, { name: 'a', ahead: null, behind: null }],
      );
      assert.deepStrictEqual({ unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount }, { unmergedTotal: 2, mergedCount: 0 });
      assert.ok(!s.calls.some(a => a[0] === 'rev-list' || a[0] === 'cherry'), 'nothing to compare against, so no rev-list or cherry');
    });
  }));

  check(await test('worktree badge: linked worktree branch → its realpath, main worktree branch → null, also from a pin on that worktree', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'mainside']);
      fx.commit(work, 'in main worktree');
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      fx.commit(wt, 'in linked worktree');
      const badges = (r: RepoGitStats) => Object.fromEntries(ok(r).branches.map(b => [b.name, b.worktreePath]));

      assert.deepStrictEqual(badges(await read(work)), { side: fs.realpathSync(wt), mainside: null });

      const fromWt = ok(await readRepo({ ...pin(wt), listed: false }, defaultGitRunner, new Map()));
      assert.strictEqual(fromWt.branch, 'side');
      assert.strictEqual(fromWt.toplevel, wt);
      assert.deepStrictEqual(badges(fromWt), { side: fs.realpathSync(wt), mainside: null });
    });
  }));

  check(await test('mainWorktree: the main checkout, from a pin on it and from one on its linked worktree; null when the main record is bare', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      assert.strictEqual(ok(await read(work)).mainWorktree, fs.realpathSync(work));
      assert.strictEqual(ok(await read(wt)).mainWorktree, fs.realpathSync(work));

      const bare = fx.bare('alone.git');
      const ofBare = fx.p('of-bare');
      fx.git(bare, ['worktree', 'add', '-q', '-b', 'side', ofBare]);
      assert.strictEqual(ok(await read(ofBare)).mainWorktree, null);
    });
  }));

  check(await test('mainWorktree: a submodule gives its own checkout, from a pin on it and from one on its linked worktree, sparse checkout or not; the badge is unchanged', async () => {
    await withGitFixture(async fx => {
      const sup = cleanClone(fx);
      fx.git(sup, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', fx.bare('sub-origin.git'), 'sub']);
      const sub = path.join(sup, 'sub');
      fx.git(sub, ['checkout', '-q', '-b', 'feat']);
      fx.commit(sub, 'in submodule');
      const wt = fx.p('sub-wt');
      fx.git(sub, ['worktree', 'add', '-q', '-b', 'side', wt]);
      fx.commit(wt, 'in linked worktree');
      const check = async (state: string) => {
        for (const dir of [sub, wt]) {
          const r = ok(await read(dir));
          assert.strictEqual(r.mainWorktree, fs.realpathSync(sub), `${state}: ${dir}`);
          assert.deepStrictEqual(Object.fromEntries(r.branches.map(b => [b.name, b.worktreePath])), { side: fs.realpathSync(wt), feat: null }, `${state}: ${dir}`);
        }
      };
      await check('plain');
      // Sparse checkout moves `core.worktree` from the common dir's `config` to its `config.worktree`.
      fx.git(sub, ['sparse-checkout', 'set', 'd']);
      const common = fx.git(sub, ['rev-parse', '--absolute-git-dir']).trim();
      assert.doesNotMatch(fs.readFileSync(path.join(common, 'config'), 'utf8'), /worktree = /, 'the fixture has moved the setting');
      await check('sparse');
    });
  }));

  check(await test('mainWorktree: a --separate-git-dir repo gives its checkout from a pin on it, and null from its linked worktree, where git does not name it', async () => {
    await withGitFixture(async fx => {
      const sep = fx.p('sep');
      fx.git(fx.root, ['clone', '-q', '--separate-git-dir', fx.p('sep-gitdir'), fx.bare('origin.git'), sep]);
      const wt = fx.p('sep-wt');
      fx.git(sep, ['worktree', 'add', '-q', '-b', 'side', wt]);
      assert.strictEqual(ok(await read(sep)).mainWorktree, fs.realpathSync(sep));
      assert.strictEqual(ok(await read(wt)).mainWorktree, null);
    });
  }));

  check(await test('syncBlocked: main checkout → null; linked worktree outside any `worktrees` folder, and a subfolder of it → worktree', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      const sub = path.join(wt, 'pkg');
      fs.mkdirSync(sub);
      assert.strictEqual(ok(await read(work)).syncBlocked, null);
      assert.strictEqual(ok(await read(wt)).syncBlocked, 'worktree');
      assert.strictEqual(ok(await read(sub)).syncBlocked, 'worktree');
    });
  }));

  check(await test('syncBlocked: a submodule and a --separate-git-dir checkout, whose git dir is not `<toplevel>/.git`, → null', async () => {
    await withGitFixture(async fx => {
      const sup = fx.clone(fx.bare('super-origin.git'), 'super');
      fx.git(sup, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', fx.bare('sub-origin.git'), 'sub']);
      const sep = fx.p('sep');
      fx.git(fx.root, ['clone', '-q', '--separate-git-dir', fx.p('sep-gitdir'), fx.bare('origin.git'), sep]);
      assert.strictEqual(ok(await read(path.join(sup, 'sub'))).syncBlocked, null);
      assert.strictEqual(ok(await read(sep)).syncBlocked, null);
    });
  }));

  check(await test('syncBlocked: a full clone spawn refuses → unlisted; a linked worktree it refuses → worktree, which wins', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      const unlisted = async (p: string) => ok(await readRepo({ ...pin(p), spawnable: false }, defaultGitRunner, new Map())).syncBlocked;
      assert.strictEqual(await unlisted(work), 'unlisted');
      assert.strictEqual(await unlisted(wt), 'worktree');
    });
  }));

  check(await test('syncBlocked: cached reads of an unchanged repo take `spawnable` from the pin row: null, then unlisted; a cached linked worktree stays worktree', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      const facts: FactsCache = new Map();
      const memo: GitMemo = new Map();
      const s = spy();
      const cached = async (p: string, spawnable: boolean) => ok(await readRepo({ ...pin(p), spawnable }, s.run, memo, { facts })).syncBlocked;
      assert.strictEqual(await cached(work, true), null);
      s.calls.length = 0;
      assert.strictEqual(await cached(work, false), 'unlisted');
      assert.deepStrictEqual(s.calls.map(a => a[0]), ['status'], 'the second read came from the facts cache');
      assert.strictEqual(await cached(wt, true), 'worktree');
      s.calls.length = 0;
      assert.strictEqual(await cached(wt, true), 'worktree');
      assert.deepStrictEqual(s.calls.map(a => a[0]), ['status'], 'the second worktree read came from the facts cache');
    });
  }));

  // #521: the main worktree was guessed as the common dir's parent, which is wrong whenever the git dir is not `<worktree>/.git`.
  check(await test('worktree badge: a pinned submodule\'s own branch → null (common dir under <super>/.git/modules)', async () => {
    await withGitFixture(async fx => {
      const sup = cleanClone(fx);
      const subOrigin = fx.bare('sub-origin.git');
      fx.git(sup, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subOrigin, 'sub']);
      const sub = path.join(sup, 'sub');
      fx.git(sub, ['checkout', '-q', '-b', 'feat']);
      fx.commit(sub, 'in submodule');
      const feat = ok(await read(sub)).branches.find(b => b.name === 'feat');
      assert.ok(feat, 'feat is listed');
      assert.strictEqual(feat.worktreePath, null);
    });
  }));

  check(await test('worktree badge: a --separate-git-dir repo\'s own branch → null', async () => {
    await withGitFixture(async fx => {
      const sep = fx.p('sep');
      fx.git(fx.root, ['clone', '-q', '--separate-git-dir', fx.p('sep-gitdir'), fx.bare('origin.git'), sep]);
      fx.git(sep, ['checkout', '-q', '-b', 'feat']);
      fx.commit(sep, 'in separate repo');
      const feat = ok(await read(sep)).branches.find(b => b.name === 'feat');
      assert.ok(feat, 'feat is listed');
      assert.strictEqual(feat.worktreePath, null);
    });
  }));

  check(await test('worktree badge: a failing `worktree list` falls back to the common dir\'s parent: the clone\'s own branch unbadged, a linked one badged', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'on feat');
      const wt = fx.p('wt-side');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'side', wt]);
      fx.commit(wt, 'on side');
      const s = spy(async (cwd, args, env) => (args[0] === 'worktree' ? { code: 129, stdout: '', stderr: 'error: unknown switch' } : defaultGitRunner(cwd, args, env)));
      const branches = ok(await read(work, s.run)).branches;
      assert.ok(s.calls.some(a => a[0] === 'worktree'), 'the worktree list call was made');
      assert.strictEqual(branches.find(b => b.name === 'feat')?.worktreePath, null);
      assert.strictEqual(branches.find(b => b.name === 'side')?.worktreePath, fs.realpathSync(wt));
    });
  }));

  check(await test('trunkCheckedOutElsewhere: main checkout on main, pin on a linked worktree → true', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'feat/x', wt]);
      assert.strictEqual(ok(await read(wt)).trunkCheckedOutElsewhere, true);
    });
  }));

  check(await test('trunkCheckedOutElsewhere: the pin itself on main → false', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['worktree', 'add', '-q', '-b', 'feat/x', fx.p('wt')]);
      assert.strictEqual(ok(await read(work)).trunkCheckedOutElsewhere, false);
    });
  }));

  check(await test('trunkCheckedOutElsewhere: main checkout on feat/x, pin on feat/y, main checked out nowhere → false', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat/x']);
      const wt = fx.p('wt');
      fx.git(work, ['worktree', 'add', '-q', '-b', 'feat/y', wt]);
      assert.strictEqual(ok(await read(wt)).trunkCheckedOutElsewhere, false);
    });
  }));

  check(await test('trunkCheckedOutElsewhere: no local trunk (only origin/main) → false', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat/x']);
      fx.git(work, ['branch', '-q', '-D', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual(r.trunkRefs, { local: false, origin: true });
      assert.strictEqual(r.trunkCheckedOutElsewhere, false);
    });
  }));

  check(await test('7 unmerged branches with distinct commit dates → all 7, newest first, unmergedTotal 7', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const order = [3, 7, 1, 5, 2, 6, 4];
      order.forEach((rank, i) => {
        const name = `b${i + 1}`;
        fx.git(work, ['checkout', '-q', '-b', name, 'main']);
        fx.commit(work, name, { [`${name}.txt`]: name }, 1_800_000_000 + rank * 1000);
      });
      fx.git(work, ['checkout', '-q', 'main']);
      const r = ok(await read(work));
      const expected = order.map((rank, i) => ({ name: `b${i + 1}`, rank })).sort((x, y) => y.rank - x.rank).map(x => x.name);
      assert.deepStrictEqual(r.branches.map(b => b.name), expected);
      assert.deepStrictEqual(r.branches.map(b => b.lastCommitMs), [...r.branches.map(b => b.lastCommitMs)].sort((x, y) => y - x));
      assert.strictEqual(r.unmergedTotal, 7);
    });
  }));

  check(await test('60 unmerged branches → 50 newest listed, unmergedTotal 60, never two git calls in flight', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const names = Array.from({ length: 60 }, (_, i) => `b${String(i).padStart(2, '0')}`);
      for (const name of names) {
        fx.git(work, ['checkout', '-q', '-b', name, 'main']);
        fx.commit(work, name);
      }
      fx.git(work, ['checkout', '-q', 'main']);
      const s = spy();
      const r = ok(await read(work, s.run));
      assert.strictEqual(r.branches.length, 50);
      assert.strictEqual(r.unmergedTotal, 60);
      assert.deepStrictEqual(r.branches.map(b => b.name), names.slice(10).reverse());
      assert.strictEqual(s.maxInFlight, 1);
    });
  }));

  check(await test('branches feat/ü-x and fix/a.b → listed under those exact names with correct numbers', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat/ü-x']);
      fx.commit(work, 'u one');
      fx.commit(work, 'u two');
      fx.git(work, ['checkout', '-q', '-b', 'fix/a.b', 'main']);
      fx.commit(work, 'dot one');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['push', '-q', 'origin', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual(
        r.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })),
        [{ name: 'fix/a.b', ahead: 1, behind: 1 }, { name: 'feat/ü-x', ahead: 2, behind: 1 }],
      );
    });
  }));

  check(await test('second read with no sha moved → no rev-list of any form and no cherry, trunk row included; same result', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'unmerged work');
      fx.git(work, ['checkout', '-q', '-b', 'picked', 'main']);
      fx.commit(work, 'picked work');
      fx.git(work, ['checkout', '-q', 'main']);
      fx.commit(work, 'main moves');
      fx.git(work, ['cherry-pick', 'picked']);
      fx.git(work, ['push', '-q', 'origin', 'main']);
      fx.commit(work, 'local main only'); // local trunk 1 ahead of origin/main: the trunk row has something to count
      const memo: GitMemo = new Map();
      const first = spy();
      const r1 = ok(await readRepo(pin(work), first.run, memo));
      assert.ok(first.calls.some(a => a[0] === 'rev-list') && first.calls.some(a => a[0] === 'cherry'), 'fixture: the cold read should compute');
      assert.deepStrictEqual(r1.trunkVsOrigin, { ahead: 1, behind: 0 });
      assert.deepStrictEqual({ names: r1.branches.map(b => b.name), mergedCount: r1.mergedCount }, { names: ['feat'], mergedCount: 1 });
      const second = spy();
      const r2 = ok(await readRepo(pin(work), second.run, memo));
      assert.deepStrictEqual(second.calls.filter(a => a[0] === 'rev-list' || a[0] === 'cherry'), []);
      assert.deepStrictEqual(r2, r1);
    });
  }));

  check(await test('cherry times out for one branch → repo ok, that branch listed with its counts, the other still proven merged', async () => {
    await withGitFixture(async fx => {
      const work = slowAndPicked(fx);
      const r = ok(await read(work, slowCherry));
      assert.deepStrictEqual(r.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })), [{ name: 'slow', ahead: 1, behind: 2 }]);
      assert.deepStrictEqual({ unmergedTotal: r.unmergedTotal, mergedCount: r.mergedCount }, { unmergedTotal: 1, mergedCount: 1 });
    });
  }));

  check(await test('after a cherry timeout, a second read with no sha moved makes no cherry and no rev-list', async () => {
    await withGitFixture(async fx => {
      const work = slowAndPicked(fx);
      const memo: GitMemo = new Map();
      const r1 = ok(await readRepo(pin(work), slowCherry, memo));
      const second = spy();
      const r2 = ok(await readRepo(pin(work), second.run, memo));
      assert.deepStrictEqual(second.calls.filter(a => a[0] === 'rev-list' || a[0] === 'cherry'), []);
      assert.deepStrictEqual(r2, r1);
    });
  }));

  check(await test('rev-list counts time out on a later branch → error; the next read recomputes only that branch; an errored read prunes nothing', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      for (const b of ['a', 'b', 'c']) {
        fx.git(work, ['checkout', '-q', '-b', b, 'main']);
        fx.commit(work, `${b} work`);
      }
      fx.git(work, ['checkout', '-q', 'main']);
      const countsOfC: GitRunner = async (cwd, args, env) => {
        if (args[0] === 'rev-list' && args[1] === '--left-right' && args[args.length - 1].endsWith('...refs/heads/c')) throw new GitTimeoutError(5000);
        return defaultGitRunner(cwd, args, env);
      };
      const stale = `${work}\0${'0'.repeat(40)}\0${'1'.repeat(40)}`;
      const memo: GitMemo = new Map([[stale, { ahead: 0, behind: 0 }]]);
      const r1 = await readRepo(pin(work), countsOfC, memo);
      assert.strictEqual(r1.state, 'error');
      assert.ok(memoKeys(memo).includes(stale), 'an errored read should prune nothing');

      const second = spy();
      ok(await readRepo(pin(work), second.run, memo));
      const expensive = second.calls.filter(a => a[0] === 'rev-list' || a[0] === 'cherry');
      assert.deepStrictEqual(expensive.filter(a => a.some(x => /refs\/heads\/(a|b|main)$/.test(x))), [], 'main, a and b were computed before the throw');
      assert.ok(expensive.some(a => a.some(x => x.endsWith('refs/heads/c'))), 'fixture: c was never computed, so it should be now');
      assert.ok(!memoKeys(memo).includes(stale), 'a clean read prunes what it did not touch');
    });
  }));

  check(await test('cherry fails with a non-timeout error → repo error, not swallowed', async () => {
    await withGitFixture(async fx => {
      const work = slowAndPicked(fx);
      const exploding: GitRunner = async (cwd, args, env) => {
        if (args[0] === 'cherry') throw new Error('cherry exploded');
        return defaultGitRunner(cwd, args, env);
      };
      const r = await read(work, exploding);
      assert.deepStrictEqual(r.state === 'error' ? r.message : r.state, 'cherry exploded');
    });
  }));

  check(await test('branch deleted between reads → memo holds no key with its sha afterwards', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'keep']);
      fx.commit(work, 'kept');
      fx.git(work, ['checkout', '-q', '-b', 'doomed', 'main']);
      fx.commit(work, 'doomed');
      fx.git(work, ['checkout', '-q', 'main']);
      const keepSha = fx.git(work, ['rev-parse', 'keep']);
      const doomedSha = fx.git(work, ['rev-parse', 'doomed']);
      const memo: GitMemo = new Map();
      await readRepo(pin(work), defaultGitRunner, memo);
      assert.ok(memoKeys(memo).some(k => k.includes(doomedSha)), 'fixture: the first read should memoise doomed');
      fx.git(work, ['branch', '-q', '-D', 'doomed']);
      await readRepo(pin(work), defaultGitRunner, memo);
      assert.deepStrictEqual(memoKeys(memo).filter(k => k.includes(doomedSha)), []);
      assert.ok(memoKeys(memo).some(k => k.includes(keepSha)), 'a branch that still exists keeps its entry');
    });
  }));

  check(await test('the trunk itself is never in branches nor counted merged (local main ahead of origin; no-remote master)', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.commit(work, 'unpushed on main');
      const r = ok(await read(work));
      assert.deepStrictEqual(tally(r), { branches: [], unmergedTotal: 0, mergedCount: 0 });

      const legacy = fx.init('legacy', 'master');
      fx.commit(legacy, 'first');
      fx.git(legacy, ['checkout', '-q', '-b', 'feat']);
      fx.commit(legacy, 'feature');
      const l = ok(await read(legacy));
      assert.deepStrictEqual(l.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })), [{ name: 'feat', ahead: 1, behind: 0 }]);
      assert.deepStrictEqual({ unmergedTotal: l.unmergedTotal, mergedCount: l.mergedCount }, { unmergedTotal: 1, mergedCount: 0 });
    });
  }));

  check(await test('origin/HEAD → origin/develop, no local develop; branch 2 ahead → ahead 2, behind 0, refs/heads/develop never named', async () => {
    await withGitFixture(async fx => {
      const work = fx.clone(fx.bare('origin.git', ['main', 'develop'], 'develop'), 'work');
      fx.git(work, ['checkout', '-q', '-b', 'feature']);
      fx.git(work, ['branch', '-q', '-D', 'develop']);
      fx.commit(work, 'feature one');
      fx.commit(work, 'feature two');
      const s = spy();
      const r = ok(await read(work, s.run));
      assert.deepStrictEqual(r.branches.map(b => ({ name: b.name, ahead: b.ahead, behind: b.behind })), [{ name: 'feature', ahead: 2, behind: 0 }]);
      assert.deepStrictEqual(s.calls.filter(args => args.some(a => a.includes('refs/heads/develop'))), []);
    });
  }));

  check(await test('folder deleted between the stat and the first git call → missing, not "git not found"', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      let first = true;
      const vanishing: GitRunner = async (cwd, args, env) => {
        if (first) { first = false; fs.rmSync(work, { recursive: true, force: true }); }
        return defaultGitRunner(cwd, args, env);
      };
      const r = await read(work, vanishing);
      assert.deepStrictEqual(r, { dirName: '-dir-repo', name: 'repo', path: work, state: 'missing' });
    });
  }));

  // currentVsUpstream: the checked-out branch against the ref it tracks. "Another machine" is a second clone pushing to the same bare origin.
  /** `feat` pushed with `-u` from `work`; a second clone `other` checks it out. */
  const featTracked = (fx: GitFixture) => {
    const bare = fx.bare('origin.git');
    const work = fx.clone(bare, 'work');
    fx.git(work, ['checkout', '-q', '-b', 'feat']);
    fx.commit(work, 'feat start');
    fx.git(work, ['push', '-q', '-u', 'origin', 'feat']);
    const other = fx.clone(bare, 'other');
    fx.git(other, ['checkout', '-q', 'feat']);
    return { bare, work, other };
  };
  /** `feat` tracked, the other clone pushes 2 commits, `work` fetches: 2 behind origin/feat. */
  const featBehindTwo = (fx: GitFixture) => {
    const t = featTracked(fx);
    fx.commit(t.other, 'other one');
    fx.commit(t.other, 'other two');
    fx.git(t.other, ['push', '-q', 'origin', 'feat']);
    fx.git(t.work, ['fetch', '-q', 'origin']);
    return t;
  };

  check(await test('upstream: another clone pushes 2 to feat, fetch → { origin/feat, 0 ahead, 2 behind }', async () => {
    await withGitFixture(async fx => {
      const { work } = featBehindTwo(fx);
      assert.deepStrictEqual(ok(await read(work)).currentVsUpstream, { upstream: 'origin/feat', counts: { ahead: 0, behind: 2 } });
    });
  }));

  check(await test('#946: tags named like the branch and like its upstream → plain names, and the upstream counts stay', async () => {
    await withGitFixture(async fx => {
      const { work } = featBehindTwo(fx);
      fx.git(work, ['tag', 'feat', 'main']);
      fx.git(work, ['tag', 'origin/feat', 'main']);
      const r = ok(await read(work));
      assert.strictEqual(r.branch, 'feat');
      assert.deepStrictEqual(r.currentVsUpstream, { upstream: 'origin/feat', counts: { ahead: 0, behind: 2 } });
    });
  }));

  check(await test('#946: a tag named like the trunk → branch main, on the trunk, level with origin', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['tag', 'main']);
      const r = ok(await read(work));
      assert.deepStrictEqual({ branch: r.branch, onTrunk: r.onTrunk, trunkVsOrigin: r.trunkVsOrigin }, { branch: 'main', onTrunk: true, trunkVsOrigin: { ahead: 0, behind: 0 } });
    });
  }));

  check(await test('upstream: 2 behind plus 1 unpushed local commit → 1 ahead, 2 behind; calls one at a time', async () => {
    await withGitFixture(async fx => {
      const { work } = featBehindTwo(fx);
      fx.commit(work, 'local only');
      const s = spy();
      assert.deepStrictEqual(ok(await read(work, s.run)).currentVsUpstream, { upstream: 'origin/feat', counts: { ahead: 1, behind: 2 } });
      assert.strictEqual(s.maxInFlight, 1);
    });
  }));

  check(await test('upstream: feat pushed with -u, nothing else → level, 0 / 0', async () => {
    await withGitFixture(async fx => {
      const { work } = featTracked(fx);
      assert.deepStrictEqual(ok(await read(work)).currentVsUpstream, { upstream: 'origin/feat', counts: { ahead: 0, behind: 0 } });
    });
  }));

  check(await test('upstream: never-pushed branch (no upstream) → null', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'feat work');
      assert.strictEqual(ok(await read(work)).currentVsUpstream, null);
    });
  }));

  check(await test('upstream: detached HEAD → null', async () => {
    await withGitFixture(async fx => {
      const { work } = featTracked(fx);
      fx.git(work, ['checkout', '-q', '--detach']);
      assert.strictEqual(ok(await read(work)).currentVsUpstream, null);
    });
  }));

  check(await test('upstream: on main tracking origin/main, 1 behind → null; trunkVsOrigin still 0 / 1', async () => {
    await withGitFixture(async fx => {
      const bare = fx.bare('origin.git');
      const work = fx.clone(bare, 'work');
      const other = fx.clone(bare, 'other');
      fx.commit(other, 'main moves');
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fx.git(work, ['fetch', '-q', 'origin']);
      const r = ok(await read(work));
      assert.strictEqual(r.currentVsUpstream, null);
      assert.deepStrictEqual(r.trunkVsOrigin, { ahead: 0, behind: 1 });
    });
  }));

  check(await test('upstream: remote branch deleted, fetch --prune → ok, { origin/feat, counts: null }', async () => {
    await withGitFixture(async fx => {
      const { work } = featTracked(fx);
      fx.git(work, ['push', '-q', 'origin', '--delete', 'feat']);
      fx.git(work, ['fetch', '-q', '--prune', 'origin']);
      assert.deepStrictEqual(ok(await read(work)).currentVsUpstream, { upstream: 'origin/feat', counts: null });
    });
  }));

  check(await test('upstream: on remote fork, another clone of fork pushes 1, fetch fork → { fork/feat, 0 ahead, 1 behind }', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      const fork = fx.bare('fork.git');
      fx.git(work, ['remote', 'add', 'fork', fork]);
      fx.git(work, ['checkout', '-q', '-b', 'feat']);
      fx.commit(work, 'feat start');
      fx.git(work, ['push', '-q', '-u', 'fork', 'feat']);
      const other = fx.clone(fork, 'other');
      fx.git(other, ['checkout', '-q', 'feat']);
      fx.commit(other, 'fork moves');
      fx.git(other, ['push', '-q', 'origin', 'feat']);
      fx.git(work, ['fetch', '-q', 'fork']);
      assert.deepStrictEqual(ok(await read(work)).currentVsUpstream, { upstream: 'fork/feat', counts: { ahead: 0, behind: 1 } });
    });
  }));

  check(await test('upstream: unborn branch → ok, null', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('unborn');
      assert.strictEqual(ok(await read(repo)).currentVsUpstream, null);
    });
  }));

  check(await test('upstream: memoised — a second read with no sha moved makes no rev-list or cherry; the cold one names both refs in full', async () => {
    await withGitFixture(async fx => {
      const { work } = featBehindTwo(fx);
      const memo: GitMemo = new Map();
      const first = spy();
      const r1 = ok(await readRepo(pin(work), first.run, memo));
      assert.ok(
        first.calls.some(a => a[0] === 'rev-list' && a[a.length - 1] === 'refs/remotes/origin/feat...refs/heads/feat'),
        `the cold read should count feat against refs/remotes/origin/feat: ${JSON.stringify(first.calls.filter(a => a[0] === 'rev-list'))}`,
      );
      const second = spy();
      const r2 = ok(await readRepo(pin(work), second.run, memo));
      assert.deepStrictEqual(second.calls.filter(a => a[0] === 'rev-list' || a[0] === 'cherry'), []);
      assert.deepStrictEqual(r2, r1);
    });
  }));

  check(await test('originUrl: a clone of a local bare repo reports the bare path unchanged', async () => {
    await withGitFixture(async fx => {
      const bare = fx.bare('origin.git');
      const work = fx.clone(bare, 'work');
      assert.strictEqual(ok(await read(work)).originUrl, bare);
    });
  }));

  check(await test('originUrl: https with credentials comes back without them', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['remote', 'set-url', 'origin', 'https://alice:s3cret@github.com/o/r.git']);
      const r = ok(await read(work));
      assert.strictEqual(r.originUrl, 'https://github.com/o/r.git');
      assert.ok(!JSON.stringify(r).includes('s3cret'), 'the password must not appear anywhere in the result');
      assert.ok(!JSON.stringify(r).includes('alice'), 'the username must not appear anywhere in the result');
    });
  }));

  check(await test('originUrl: scp-like git@github.com:o/r.git → github.com:o/r.git', async () => {
    await withGitFixture(async fx => {
      const work = cleanClone(fx);
      fx.git(work, ['remote', 'set-url', 'origin', 'git@github.com:o/r.git']);
      assert.strictEqual(ok(await read(work)).originUrl, 'github.com:o/r.git');
    });
  }));

  check(await test('originUrl: no origin → null and no get-url call', async () => {
    await withGitFixture(async fx => {
      const repo = fx.init('solo');
      fx.commit(repo, 'first');
      const s = spy();
      assert.strictEqual(ok(await read(repo, s.run)).originUrl, null);
      assert.deepStrictEqual(s.calls.filter(a => a[0] === 'remote' && a[1] === 'get-url'), []);
    });
  }));

  check(await test('stripUserinfo: userinfo goes, everything else stays', async () => {
    const table: [string, string | null][] = [
      ['', null],
      ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
      ['https://tok@gitlab.com/g/s/r.git', 'https://gitlab.com/g/s/r.git'],
      ['ssh://git@github.com/o/r.git', 'ssh://github.com/o/r.git'],
      ['ssh://git@github.com:2222/o/r.git', 'ssh://github.com:2222/o/r.git'],
      ['http://[bad', null],
      ['/tmp/x/origin.git', '/tmp/x/origin.git'],
      ['git@github.com:o/r.git', 'github.com:o/r.git'],
      ['user:pw@host:o/r.git', null],
      ['https://:pw@github.com/o/r.git', 'https://github.com/o/r.git'],
      ['https://u:p@github.com/o/r.git', 'https://github.com/o/r.git'],
    ];
    for (const [input, want] of table) assert.strictEqual(stripUserinfo(input), want, JSON.stringify(input));
  }));

  check(await test('resolveGitBin: the binary in --exec-path when it is executable, else plain git', async () => {
    const asked: string[] = [];
    const isExec = (file: string) => { asked.push(file); return file === path.join('/x/libexec/git-core', 'git'); };
    assert.equal(await resolveGitBin(async () => '/x/libexec/git-core\n', isExec), path.join('/x/libexec/git-core', 'git'));
    assert.equal(await resolveGitBin(async () => '/y/libexec/git-core\n', isExec), 'git', 'not executable');
    assert.equal(await resolveGitBin(async () => '  \n', isExec), 'git', 'empty answer');
    assert.equal(await resolveGitBin(() => Promise.reject(new Error('ENOENT')), isExec), 'git', 'git not found');
    assert.deepStrictEqual(asked, [path.join('/x/libexec/git-core', 'git'), path.join('/y/libexec/git-core', 'git')]);
  }));

  check(await test('memoGitBin: asked once, except that a timed-out probe is not kept', async () => {
    const isExec = (): boolean => true;
    const timeout = (): Promise<string> => Promise.reject(new ChildTimeoutError('git', 5000));
    let asked = 0;
    const answers = [timeout, async () => '/x/libexec/git-core\n'];
    const bin = memoGitBin(() => answers[Math.min(asked++, 1)](), isExec);
    assert.deepStrictEqual(await Promise.all([bin(), bin()]), ['git', 'git'], 'callers share the probe in flight, and fall back to plain git');
    assert.strictEqual(asked, 1);
    assert.strictEqual(await bin(), path.join('/x/libexec/git-core', 'git'), 'the next call tries again');
    assert.strictEqual(await bin(), path.join('/x/libexec/git-core', 'git'));
    assert.strictEqual(asked, 2, 'an answer is kept');

    let missing = 0;
    const noGit = memoGitBin(() => { missing++; return Promise.reject(new Error('ENOENT')); }, isExec);
    assert.deepStrictEqual([await noGit(), await noGit()], ['git', 'git']);
    assert.strictEqual(missing, 1, 'only a timeout is asked again');
  }));

  console.log(`\ngit-stats: ${ok_}/${total} passed`);
  return total - ok_;
}
