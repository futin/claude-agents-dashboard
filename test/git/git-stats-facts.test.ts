/**
 * #747 — `readRepo`'s facts cache (`server/lib/git-stats.ts`): a pin whose `.git` print still holds runs only `git status`; anything that moves `.git`, an
 * error, or {@link FACTS_MAX_AGE_MS} brings back the full read. Real repos from `test/git-fixture.ts`, the real runner wrapped in a recorder.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { FACTS_MAX_AGE_MS, defaultGitRunner, readRepo } from '../../server/lib/git-stats.js';
import type { FactsCache, GitMemo, GitRunner } from '../../server/lib/git-stats.js';
import type { SpawnPinRow } from '../../server/lib/pin-rows.js';
import type { RepoGitStats } from '../../shared/types.js';
import { GitFixture } from '../git-fixture.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

function pin(p: string, name = 'repo'): SpawnPinRow {
  return { dirName: `-dir-${name}`, name, path: p, lastActiveMs: null, listed: true, spawnable: true };
}

/** Records every argv; `hook` runs after each call with its index and args. */
function recorder(hook?: (i: number, args: string[]) => void, inner: GitRunner = defaultGitRunner): { run: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: GitRunner = async (cwd, args, env) => {
    const i = calls.push(args) - 1;
    const r = await inner(cwd, args, env);
    hook?.(i, args);
    return r;
  };
  return { run, calls };
}

const STATUS = ['status', '--porcelain=v1', '-z', '--untracked-files=normal'];

/** A clone of a bare origin (`main`, `feat`) with a local `feat` one commit ahead. */
function repo(fx: GitFixture): string {
  const dir = fx.clone(fx.bare('origin.git', ['main', 'feat']), 'work');
  fx.git(dir, ['checkout', '-q', '-b', 'feat', 'origin/feat']);
  fx.commit(dir, 'feat local');
  fx.git(dir, ['checkout', '-q', 'main']);
  return dir;
}

function ok(r: RepoGitStats): Extract<RepoGitStats, { state: 'ok' }> {
  assert.strictEqual(r.state, 'ok', `expected ok, got ${JSON.stringify(r)}`);
  return r as Extract<RepoGitStats, { state: 'ok' }>;
}

export async function run(): Promise<number> {
  console.log('\n=== git-stats facts cache (#747) ===\n');
  let p = 0, f = 0;
  const check = (passed: boolean): void => { if (passed) p++; else f++; };

  const withRepo = async (fn: (fx: GitFixture, dir: string) => Promise<void>): Promise<void> => {
    const fx = new GitFixture();
    try { await fn(fx, repo(fx)); } finally { fx.cleanup(); }
  };

  check(await test('case 6: a cold read with the cache makes the same calls as a read without it, and the same answer', async () => {
    await withRepo(async (_fx, dir) => {
      const plain = recorder();
      const without = await readRepo(pin(dir), plain.run, new Map());
      const cached = recorder();
      const withCache = await readRepo(pin(dir), cached.run, new Map(), { facts: new Map() });
      assert.deepStrictEqual(cached.calls, plain.calls);
      assert.deepStrictEqual(withCache, without);
      assert.deepStrictEqual(cached.calls[0], ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
    });
  }));

  check(await test('case 7: a second read with nothing changed runs exactly one launch, `status`, and answers the same', async () => {
    await withRepo(async (_fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      const first = await readRepo(pin(dir), defaultGitRunner, memo, { facts });
      const rec = recorder();
      const second = await readRepo(pin(dir), rec.run, memo, { facts });
      assert.deepStrictEqual(rec.calls, [STATUS]);
      assert.deepStrictEqual(second, first);
    });
  }));

  check(await test('case 8: an untracked file after a warm read → still one launch, uncommitted +1, the rest equal', async () => {
    await withRepo(async (_fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      const first = ok(await readRepo(pin(dir), defaultGitRunner, memo, { facts }));
      fs.writeFileSync(path.join(dir, 'new.txt'), 'n');
      const rec = recorder();
      const second = ok(await readRepo(pin(dir), rec.run, memo, { facts }));
      assert.deepStrictEqual(rec.calls, [STATUS]);
      assert.strictEqual(second.uncommitted, first.uncommitted + 1);
      assert.deepStrictEqual({ ...second, uncommitted: first.uncommitted }, first);
    });
  }));

  check(await test('case 9: a commit on a non-trunk branch → full read, ahead +1, the memo swaps that key', async () => {
    await withRepo(async (fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      const first = ok(await readRepo(pin(dir), defaultGitRunner, memo, { facts }));
      const keysBefore = [...memo.keys()];
      fx.git(dir, ['checkout', '-q', 'feat']);
      fx.commit(dir, 'feat two');
      fx.git(dir, ['checkout', '-q', 'main']);
      const rec = recorder();
      const second = ok(await readRepo(pin(dir), rec.run, memo, { facts }));
      assert.ok(rec.calls.length > 1, 'a full read');
      assert.strictEqual(rec.calls[0][0], 'rev-parse');
      const before = first.branches.find(b => b.name === 'feat');
      const after = second.branches.find(b => b.name === 'feat');
      assert.ok(before && after && before.ahead !== null);
      assert.strictEqual(after.ahead, (before.ahead as number) + 1);
      const keysAfter = [...memo.keys()];
      assert.ok(keysAfter.some(k => !keysBefore.includes(k)), 'a new key for the new sha');
      assert.ok(keysBefore.some(k => !keysAfter.includes(k)), 'the old sha key is gone');
    });
  }));

  check(await test('case 11: past FACTS_MAX_AGE_MS with nothing changed → a full read', async () => {
    await withRepo(async (_fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      let t = 1_000_000;
      await readRepo(pin(dir), defaultGitRunner, memo, { facts, now: () => t });
      t += FACTS_MAX_AGE_MS - 1;
      const young = recorder();
      await readRepo(pin(dir), young.run, memo, { facts, now: () => t });
      assert.deepStrictEqual(young.calls, [STATUS], 'still young');
      t += 1;
      const old = recorder();
      await readRepo(pin(dir), old.run, memo, { facts, now: () => t });
      assert.strictEqual(old.calls[0][0], 'rev-parse', 'aged out: a full read');
    });
  }));

  check(await test('case 12: a full read that errors drops the entry, and the next read is full', async () => {
    await withRepo(async (fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      await readRepo(pin(dir), defaultGitRunner, memo, { facts });
      assert.ok(facts.has(dir));
      fx.commit(dir, 'moves main');
      const failing: GitRunner = async (cwd, args, env) => {
        if (args[0] === 'for-each-ref') throw Object.assign(new Error('boom'), { code: 'EBOOM' });
        return defaultGitRunner(cwd, args, env);
      };
      assert.strictEqual((await readRepo(pin(dir), failing, memo, { facts })).state, 'error');
      assert.ok(!facts.has(dir), 'entry dropped');
      const rec = recorder();
      ok(await readRepo(pin(dir), rec.run, memo, { facts }));
      assert.strictEqual(rec.calls[0][0], 'rev-parse');
    });
  }));

  check(await test('case 12b: a folder that is gone drops the entry (missing, no git)', async () => {
    await withRepo(async (_fx, dir) => {
      const facts: FactsCache = new Map();
      await readRepo(pin(dir), defaultGitRunner, new Map(), { facts });
      fs.rmSync(dir, { recursive: true, force: true });
      const rec = recorder();
      assert.strictEqual((await readRepo(pin(dir), rec.run, new Map(), { facts })).state, 'missing');
      assert.deepStrictEqual(rec.calls, []);
      assert.ok(!facts.has(dir));
    });
  }));

  check(await test('case 14: only FETCH_HEAD touched → fetchedAtMs moves on a skipped read, one launch', async () => {
    await withRepo(async (_fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      const first = ok(await readRepo(pin(dir), defaultGitRunner, memo, { facts }));
      const fh = path.join(dir, '.git', 'FETCH_HEAD');
      // Whole seconds: `utimes` goes through float seconds, so a millisecond-precision time can come back a fraction off.
      const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000);
      fs.writeFileSync(fh, '');
      fs.utimesSync(fh, at, at);
      const rec = recorder();
      const second = ok(await readRepo(pin(dir), rec.run, memo, { facts }));
      assert.deepStrictEqual(rec.calls, [STATUS]);
      assert.notStrictEqual(second.fetchedAtMs, first.fetchedAtMs);
      assert.strictEqual(second.fetchedAtMs, at.getTime());
    });
  }));

  check(await test('case 15: a ref that moves during a full read → the next read is full again', async () => {
    await withRepo(async (fx, dir) => {
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      // Cold read; the second call (after the print) moves feat behind the reader's back.
      const mover = recorder(i => {
        if (i !== 1) return;
        const sha = fx.git(dir, ['commit-tree', '-p', 'feat', '-m', 'sneaky', 'feat^{tree}']);
        fx.git(dir, ['update-ref', 'refs/heads/feat', sha]);
      });
      await readRepo(pin(dir), mover.run, memo, { facts });
      const rec = recorder();
      await readRepo(pin(dir), rec.run, memo, { facts });
      assert.strictEqual(rec.calls[0][0], 'rev-parse', 'the change during the read was not absorbed into the print');
      const again = recorder();
      await readRepo(pin(dir), again.run, memo, { facts });
      assert.deepStrictEqual(again.calls, [STATUS], 'and then it settles');
    });
  }));

  check(await test('a linked-worktree pin is cached and skipped like any other', async () => {
    await withRepo(async (fx, dir) => {
      fx.git(dir, ['worktree', 'add', '-q', fx.p('wt'), 'feat']);
      const wt = fx.p('wt');
      const memo: GitMemo = new Map();
      const facts: FactsCache = new Map();
      const first = await readRepo(pin(wt, 'wt'), defaultGitRunner, memo, { facts });
      const rec = recorder();
      assert.deepStrictEqual(await readRepo(pin(wt, 'wt'), rec.run, memo, { facts }), first);
      assert.deepStrictEqual(rec.calls, [STATUS]);
      fx.commit(wt, 'in the worktree');
      const moved = recorder();
      await readRepo(pin(wt, 'wt'), moved.run, memo, { facts });
      assert.strictEqual(moved.calls[0][0], 'rev-parse');
    });
  }));

  console.log(`\ngit-stats facts: ${p}/${p + f} passed`);
  return f;
}
