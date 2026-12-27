/**
 * `GET /api/git-stats` through the real route table (spec §3, §7): pin order, the memo dropping an unpinned repo's keys, failure staying per repo, a missing
 * git binary not taking the server down, and a concurrent request sharing one round of git calls.
 *
 * Pins come from `setPinned` (the gated POST is `api-pins.test.ts`'s business) over transcripts whose `cwd` is a real fixture repo. The runner is
 * reached only through `overrideGitRunner`, the one seam the harness leaves, and every case restores it.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, userRecord, withServer } from '../api-harness.js';
import type { Harness } from '../api-harness.js';
import { GitFixture, withGitFixture } from '../git-fixture.js';
import {
  FACTS_MAX_AGE_MS, GIT_SHARED_MS, GitTimeoutError, defaultGitRunner, gitStatsFactsKeys, gitStatsMemoKeys, makeGitRunner, overrideGitRunner, overrideGitStatsClock,
} from '../../server/lib/git-stats.js';
import type { GitRunner } from '../../server/lib/git-stats.js';
import { overrideOpenFolder } from '../../server/lib/open-folder.js';
import { makeFetchRunner, overrideFetchClock, resetGitFetch } from '../../server/lib/git-fetch.js';
import { QUICK_TIMEOUT_MS, overrideQuickRunner } from '../../server/lib/git-quick.js';
import { encodeProjectDir, pinResolveOptions, resolveProject } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { readReadyPinRows } from '../../server/lib/pin-rows.js';
import { resetSettings, setPinOrder, setPinned } from '../../server/lib/settings.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import type { GitStatsResponse } from '../../shared/types.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nANSWER_TOKEN=secret\nCLAUDE_BIN=/bin/echo\n';
/** A LAN peer with the token, as `api-git-quick.test.ts` writes. */
const WRITE = { 'X-Forwarded-For': '192.168.1.5', Authorization: 'Bearer secret', 'Content-Type': 'application/json' };

/** One transcript whose records carry `cwd`, the way `api-pins.test.ts` `plantProject` does. Returns the project's dirName. */
function plantProject(h: Harness, name: string, cwd: string): string {
  const dirName = encodeProjectDir(cwd);
  const dir = path.join(h.home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}-1.jsonl`), JSON.stringify(userRecord(`${name}-u1`, 'hi', cwd)) + '\n');
  return dirName;
}

/** A repo on `main` with a root commit and one unmerged branch, so its read leaves ahead/behind keys in the memo. */
function repoWithBranch(fx: GitFixture, rel: string): string {
  const dir = fx.init(rel);
  fx.commit(dir, `${rel} root`);
  fx.git(dir, ['checkout', '-q', '-b', 'feature']);
  fx.commit(dir, `${rel} work`);
  fx.git(dir, ['checkout', '-q', 'main']);
  return dir;
}

/** Each case starts with no pins and the Claude-root filter off, and leaves both, and the runner, as it found them. */
async function withGitStats(fn: (h: Harness, fx: GitFixture) => Promise<void>): Promise<void> {
  overrideClaudeRoots([]);
  try {
    await withGitFixture(fx =>
      withServer(ENV, async h => {
        resetSettings();
        try { await fn(h, fx); } finally { overrideGitRunner(null); overrideGitStatsClock(null); overrideFetchClock(null); await resetGitFetch(); resetSettings(); }
      }));
  } finally {
    overrideClaudeRoots(null);
  }
}

async function get(h: Harness, query = ''): Promise<GitStatsResponse> {
  const reply = await h.req('/api/git-stats' + query);
  assert.equal(reply.status, 200, reply.raw);
  return reply.json as unknown as GitStatsResponse;
}

/** Pins `n` fresh repos and installs a counting runner; returns the dirs and the launch counter. */
function pinRepos(h: Harness, fx: GitFixture, n: number): { dirs: string[]; launches: () => number; calls: string[][] } {
  const dirs: string[] = [];
  for (let i = 0; i < n; i++) {
    const dir = repoWithBranch(fx, `repo-${i}`);
    setPinned(plantProject(h, `p${i}`, dir), true);
    dirs.push(dir);
  }
  const calls: string[][] = [];
  overrideGitRunner((cwd, args, env) => { calls.push(args); return defaultGitRunner(cwd, args, env); });
  return { dirs, launches: () => calls.length, calls };
}

export async function run(): Promise<number> {
  console.log('\n=== git stats endpoint (api.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('no pins answers 200 with no repos', async () => {
    await withGitStats(async h => {
      const body = await get(h);
      assert.deepStrictEqual(body.repos, []);
      assert.equal(typeof body.generatedAt, 'number');
    });
  }));

  check(await testAsync('two pins answer in pin order, and reordering the pins reorders the answer', async () => {
    await withGitStats(async (h, fx) => {
      const a = plantProject(h, 'a', repoWithBranch(fx, 'repo-a'));
      const b = plantProject(h, 'b', repoWithBranch(fx, 'repo-b'));
      setPinned(a, true);
      setPinned(b, true);
      let body = await get(h);
      assert.deepStrictEqual(body.repos.map(r => r.dirName), [a, b]);
      assert.deepStrictEqual(body.repos.map(r => r.state), ['ok', 'ok']);

      setPinned(a, false);
      setPinned(a, true);
      body = await get(h);
      assert.deepStrictEqual(body.repos.map(r => r.dirName), [b, a]);
    });
  }));

  check(await testAsync('follows a setPinOrder reorder', async () => {
    await withGitStats(async (h, fx) => {
      const a = plantProject(h, 'a', repoWithBranch(fx, 'repo-a'));
      const b = plantProject(h, 'b', repoWithBranch(fx, 'repo-b'));
      setPinned(a, true);
      setPinned(b, true);
      assert.deepStrictEqual(setPinOrder([b, a]), [b, a]);
      const body = await get(h);
      assert.deepStrictEqual(body.repos.map(r => r.dirName), [b, a]);
    });
  }));

  check(await testAsync('unpinning a repo drops it from the answer and its keys from the memo', async () => {
    await withGitStats(async (h, fx) => {
      const aDir = repoWithBranch(fx, 'repo-a');
      const bDir = repoWithBranch(fx, 'repo-b');
      const a = plantProject(h, 'a', aDir);
      const b = plantProject(h, 'b', bDir);
      setPinned(a, true);
      setPinned(b, true);
      await get(h);
      const has = (dir: string) => gitStatsMemoKeys().some(k => k.startsWith(dir));
      assert.ok(has(aDir) && has(bDir), 'both repos left memo entries behind');

      setPinned(b, false);
      const body = await get(h);
      assert.deepStrictEqual(body.repos.map(r => r.dirName), [a]);
      assert.ok(has(aDir), 'the pinned repo keeps its entries');
      assert.ok(!has(bDir), 'the unpinned repo left no key in the memo');
    });
  }));

  check(await testAsync('a runner that times out for one repo makes only that repo an error', async () => {
    await withGitStats(async (h, fx) => {
      const aDir = repoWithBranch(fx, 'repo-a');
      const a = plantProject(h, 'a', aDir);
      const b = plantProject(h, 'b', repoWithBranch(fx, 'repo-b'));
      setPinned(a, true);
      setPinned(b, true);
      overrideGitRunner((cwd, args, env) => cwd === aDir ? Promise.reject(new GitTimeoutError(5000)) : defaultGitRunner(cwd, args, env));

      const body = await get(h);
      const [ra, rb] = body.repos;
      assert.equal(ra.state, 'error');
      assert.equal(ra.state === 'error' && ra.message, 'git rev-parse timed out after 5s');
      assert.equal(rb.state, 'ok');
    });
  }));

  check(await testAsync('git missing for every call makes every repo "git not found" and leaves the server answering', async () => {
    await withGitStats(async (h, fx) => {
      const a = plantProject(h, 'a', repoWithBranch(fx, 'repo-a'));
      const b = plantProject(h, 'b', repoWithBranch(fx, 'repo-b'));
      setPinned(a, true);
      setPinned(b, true);
      overrideGitRunner(makeGitRunner({ bin: fx.p('no-such-git') }));

      const body = await get(h);
      assert.deepStrictEqual(body.repos.map(r => r.state), ['error', 'error']);
      assert.deepStrictEqual(body.repos.map(r => r.state === 'error' && r.message), ['git not found', 'git not found']);
      assert.equal((await h.req('/api/sessions')).status, 200, 'the server survived');
    });
  }));

  check(await testAsync('two concurrent requests share one round of git calls and one answer', async () => {
    await withGitStats(async (h, fx) => {
      const a = plantProject(h, 'a', repoWithBranch(fx, 'repo-a'));
      const b = plantProject(h, 'b', repoWithBranch(fx, 'repo-b'));
      setPinned(a, true);
      setPinned(b, true);
      // A pause on every call keeps the first read in flight for far longer than the second request needs to arrive.
      const calls: string[][] = [];
      const slow: GitRunner = async (cwd, args, env) => {
        calls.push(args);
        await new Promise(r => setTimeout(r, 40));
        return defaultGitRunner(cwd, args, env);
      };
      overrideGitRunner(slow);

      const [one, two] = await Promise.all([h.req('/api/git-stats'), h.req('/api/git-stats')]);
      assert.equal(one.status, 200);
      assert.equal(two.status, 200);
      assert.deepStrictEqual(one.json, two.json);
      assert.equal((one.json as unknown as GitStatsResponse).repos.length, 2);
      // The first call of every repo's read asks where its toplevel is: once per repo means one round, not two.
      assert.equal(calls.filter(c => c.includes('--show-toplevel')).length, 2);
    });
  }));

  check(await testAsync('?stale=ok answers the last read at once, marked stale, and the next plain GET joins the read it started', async () => {
    await withGitStats(async (h, fx) => {
      const dir = repoWithBranch(fx, 'repo-a');
      setPinned(plantProject(h, 'a', dir), true);
      const calls: string[][] = [];
      overrideGitRunner((cwd, args, env) => { calls.push(args); return defaultGitRunner(cwd, args, env); });
      // `status` runs once per repo on every read, full or skipped (#747): a warm read with nothing moved runs no `rev-parse` at all.
      const reads = () => calls.filter(c => c[0] === 'status').length;

      // No read has finished yet, so there is nothing old to answer with: the first one is fresh.
      const first = (await h.req('/api/git-stats?stale=ok')).json as unknown as GitStatsResponse;
      assert.equal(first.stale, undefined);
      assert.equal(reads(), 1);
      assert.equal(first.repos[0].state === 'ok' && first.repos[0].uncommitted, 0);

      fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
      const old = (await h.req('/api/git-stats?stale=ok')).json as unknown as GitStatsResponse;
      assert.equal(old.stale, true);
      assert.equal(old.generatedAt, first.generatedAt);
      assert.deepStrictEqual(old.repos, first.repos, 'the old read, not the new file');
      // The stale answer started a read of its own, before any plain GET asked for one.
      for (const until = Date.now() + 2000; reads() < 2 && Date.now() < until;) await new Promise(r => setTimeout(r, 10));
      assert.equal(reads(), 2, '?stale=ok started a read');

      const fresh = await get(h);
      assert.equal(fresh.stale, undefined);
      assert.equal(fresh.repos[0].state === 'ok' && fresh.repos[0].uncommitted, 1);
      assert.equal(reads(), 2, 'the plain GET joined the read ?stale=ok started');

      // A new runner is a new source, so its first ?stale=ok is fresh again.
      overrideGitRunner(defaultGitRunner);
      assert.equal(((await h.req('/api/git-stats?stale=ok')).json as unknown as GitStatsResponse).stale, undefined);
    });
  }));

  check(await testAsync('case 10: a skipped repo keeps its memo keys through the prune of a read that fully read another', async () => {
    await withGitStats(async (h, fx) => {
      const { dirs: [aDir, bDir], calls } = pinRepos(h, fx, 2);
      await get(h);
      const has = (dir: string) => gitStatsMemoKeys().some(k => k.startsWith(dir));
      assert.ok(has(aDir) && has(bDir));
      fx.commit(bDir, 'moves b');
      calls.length = 0;
      await get(h, '?fresh=1');
      assert.equal(calls.filter(c => c[0] === 'rev-parse' && c.includes('--show-toplevel')).length, 1, 'only b was read in full');
      assert.ok(has(aDir), 'the skipped repo kept its keys');
      assert.ok(has(bDir));
    });
  }));

  check(await testAsync('case 13: unpinning a repo drops its facts-cache entry and its memo keys on the next read', async () => {
    await withGitStats(async (h, fx) => {
      const aDir = repoWithBranch(fx, 'repo-a');
      const bDir = repoWithBranch(fx, 'repo-b');
      const a = plantProject(h, 'a', aDir);
      const b = plantProject(h, 'b', bDir);
      setPinned(a, true);
      setPinned(b, true);
      await get(h);
      assert.deepStrictEqual(gitStatsFactsKeys().sort(), [aDir, bDir].sort());
      setPinned(b, false);
      await get(h);
      assert.deepStrictEqual(gitStatsFactsKeys(), [aDir]);
      assert.ok(!gitStatsMemoKeys().some(k => k.startsWith(bDir)));
    });
  }));

  check(await testAsync('#946: a new, a shared and a stale=ok answer each say whether the server can open a folder', async () => {
    await withGitStats(async h => {
      try {
        for (const [platform, can] of [['darwin', true], ['linux', false]] as const) {
          overrideOpenFolder({ platform });
          assert.deepStrictEqual([await get(h, '?fresh=1'), await get(h), await get(h, '?stale=ok')].map(b => b.canOpenFolder), [can, can, can], platform);
        }
      } finally {
        overrideOpenFolder({ platform: null });
      }
    });
  }));

  check(await testAsync('case 16: a second GET 1 s later runs no git, carries the first generatedAt and a re-read fetch clock, not stale', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches } = pinRepos(h, fx, 2);
      const first = await get(h);
      const before = launches();
      t += 1000;
      const second = await get(h);
      assert.equal(launches(), before, 'no launches');
      assert.equal(second.generatedAt, first.generatedAt);
      assert.equal(second.stale, undefined);
      assert.deepStrictEqual(second.repos, first.repos);
      assert.notStrictEqual(second.fetch, first.fetch, 'the clock object is re-read, not the old one');
    });
  }));

  check(await testAsync('a pin that stops being listed closes the shared window: the next plain GET 1 s later says syncBlocked unlisted (#896)', async () => {
    await withGitStats(async (h, fx) => {
      let t = 1_800_000_000_000;
      overrideGitStatsClock(() => t);
      const { dirs } = pinRepos(h, fx, 1);
      const blocked = (body: GitStatsResponse) => body.repos.map(r => (r.state === 'ok' ? r.syncBlocked : r.state));
      assert.deepStrictEqual(blocked(await get(h)), [null]);
      overrideClaudeRoots([dirs[0]]);
      t += 1000;
      assert.deepStrictEqual(blocked(await get(h)), ['unlisted']);
    });
  }));

  check(await testAsync('a pin whose folder another project dir lists: the row stays listed, POST /api/spawn refuses the pin, and the next plain GET says unlisted (#896)', async () => {
    await withGitStats(async (h, fx) => {
      let t = 1_800_000_000_000;
      overrideGitStatsClock(() => t);
      const { dirs: [repo] } = pinRepos(h, fx, 1);
      const pinned = encodeProjectDir(repo);
      const blocked = (body: GitStatsResponse) => body.repos.map(r => (r.state === 'ok' ? r.syncBlocked : r.state));
      assert.deepStrictEqual(blocked(await get(h)), [null]);

      // A session launched in the repo that moved into a worktree, then into a subfolder of it: its dir is named for neither cwd, so it resolves to the repo.
      const worktree = path.join(repo, '.worktrees', 'x');
      const other = path.join(h.home, '.claude', 'projects', encodeProjectDir(worktree));
      fs.mkdirSync(other, { recursive: true });
      const file = path.join(other, 'drifted.jsonl');
      fs.writeFileSync(file, [userRecord('d1', 'hi', repo), userRecord('d2', 'hi', path.join(worktree, 'pkg'))].map(r => JSON.stringify(r)).join('\n') + '\n');
      const newer = Date.now() / 1000 + 5;
      fs.utimesSync(file, newer, newer);
      resetListingCache();

      const [row] = await readReadyPinRows(h.cfg);
      assert.deepStrictEqual([row.dirName, row.path, row.listed], [pinned, repo, true]);
      // Before the POST: a pin that did resolve would launch.
      assert.strictEqual(resolveProject(h.cfg, pinned, await pinResolveOptions([pinned])), null);
      const spawned = await h.req('/api/spawn', { method: 'POST', headers: WRITE, body: JSON.stringify({ project: pinned, prompt: 'hi' }) });
      assert.deepStrictEqual([spawned.status, spawned.json?.error], [400, `unknown project: ${pinned.slice(0, 60)}`]);

      t += 1000;
      assert.deepStrictEqual(blocked(await get(h)), ['unlisted']);
    });
  }));

  check(await testAsync('case 17: a GET at GIT_SHARED_MS + 1 s reads again — one launch per unchanged pin', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches } = pinRepos(h, fx, 2);
      const first = await get(h);
      const before = launches();
      t += GIT_SHARED_MS + 1000;
      const second = await get(h);
      assert.equal(launches() - before, 2);
      assert.equal(second.generatedAt, t);
      assert.notStrictEqual(second.generatedAt, first.generatedAt);
    });
  }));

  check(await testAsync('case 18: ?fresh=1 at 1 s reads; an unknown fresh value is ignored', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches } = pinRepos(h, fx, 2);
      await get(h);
      let before = launches();
      t += 1000;
      assert.equal((await get(h, '?fresh=1')).generatedAt, t);
      assert.equal(launches() - before, 2);
      before = launches();
      t += 1000;
      await get(h, '?fresh=yes');
      assert.equal(launches(), before, 'fresh=yes is not fresh=1');
    });
  }));

  check(await testAsync('case 19: after a fetch-all ends, and after a git-quick op ran, the next plain GET reads', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      overrideFetchClock(() => t);
      const { launches } = pinRepos(h, fx, 1);
      await get(h);
      let before = launches();
      t += 1000;
      const fetched = await h.req('/api/git-fetch', { method: 'POST', headers: WRITE });
      assert.equal(fetched.status, 200, fetched.raw);
      t += 1000;
      await get(h);
      assert.equal(launches() - before, 1, 'the fetch closed the window');

      before = launches();
      t += 1000;
      await get(h);
      assert.equal(launches(), before, 'and it is open again after that read');
      const dirName = (await get(h)).repos[0].dirName;
      const quick = await h.req('/api/git-quick', { method: 'POST', headers: WRITE, body: JSON.stringify({ dirName, op: 'pull' }) });
      assert.equal(quick.status, 200, quick.raw);
      t += 1000;
      await get(h);
      assert.equal(launches() - before, 1, 'the quick op closed the window');
    });
  }));

  check(await testAsync('case 19b: a quick pull whose merge cannot spawn, after its fetch ran, still closes the window (#752)', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const o = fx.bare('o.git');
      const work = fx.clone(o, 'work');
      const other = fx.clone(o, 'other');
      fx.commit(other, 'theirs');
      fx.git(other, ['push', '-q', 'origin', 'main']);
      const dirName = plantProject(h, 'w', work);
      setPinned(dirName, true);
      let launches = 0;
      overrideGitRunner((cwd, args, env) => { launches++; return defaultGitRunner(cwd, args, env); });
      const inner = makeFetchRunner({ timeoutMs: QUICK_TIMEOUT_MS });
      const hermetic = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      overrideQuickRunner((cwd, args, env) => (args[0] === 'merge'
        ? Promise.reject(Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' }))
        : inner(cwd, args, { ...env, ...hermetic })));
      try {
        await get(h);
        const before = launches;
        t += 1000;
        const quick = await h.req('/api/git-quick', { method: 'POST', headers: WRITE, body: JSON.stringify({ dirName, op: 'pull' }) });
        assert.equal(quick.status, 200, quick.raw);
        t += 1000;
        await get(h);
        // Not exactly 1 as in case 19: the fetch moved origin/main, so the facts cache misses too and the read is a full one. A window copy is 0.
        assert.ok(launches - before > 0, 'the failed quick op closed the window');
      } finally {
        overrideQuickRunner(null);
      }
    });
  }));

  check(await testAsync('I1: facts age on the window\'s clock — past FACTS_MAX_AGE_MS a plain GET is a full read', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches, calls } = pinRepos(h, fx, 2);
      await get(h);
      t += GIT_SHARED_MS;
      calls.length = 0;
      await get(h);
      assert.equal(launches(), 2, 'warm: one status each');
      t += FACTS_MAX_AGE_MS;
      calls.length = 0;
      await get(h);
      assert.equal(calls.filter(c => c[0] === 'rev-parse' && c.includes('--show-toplevel')).length, 2, 'aged out: both read in full');
    });
  }));

  /** A runner that, once `hold()` is called, parks the next call until `release()`; `parked()` resolves once one is parked. */
  const holdable = (calls: string[][]) => {
    let holding = false, release: () => void = () => {}, parkedRes: () => void = () => {};
    let parked = new Promise<void>(r => { parkedRes = r; });
    const run: GitRunner = async (cwd, args, env) => {
      calls.push(args);
      if (holding) { holding = false; parkedRes(); await new Promise<void>(r => { release = r; }); }
      return defaultGitRunner(cwd, args, env);
    };
    return { run, hold: () => { holding = true; parked = new Promise<void>(r => { parkedRes = r; }); return parked; }, release: () => release() };
  };

  /** `p`, or a rejection after 10 s: a read that joined the held one fails the case instead of hanging the suite. */
  const within = <T,>(p: Promise<T>): Promise<T> =>
    Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error('no answer within 10 s')), 10_000).unref())]);

  const quickPull = async (h: Harness, dirName: string): Promise<void> => {
    const quick = await h.req('/api/git-quick', { method: 'POST', headers: WRITE, body: JSON.stringify({ dirName, op: 'pull' }) });
    assert.equal(quick.status, 200, quick.raw);
  };

  check(await testAsync('I3: a read in flight across a git-quick op does not reopen the window the op closed', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      pinRepos(h, fx, 1);
      const calls: string[][] = [];
      const g = holdable(calls);
      overrideGitRunner(g.run);
      const dirName = (await get(h)).repos[0].dirName;
      t += GIT_SHARED_MS + 1000;
      const parked = g.hold();
      const pre = get(h);
      await within(parked);
      await within(quickPull(h, dirName));
      g.release();
      await within(pre);
      const before = calls.length;
      t += 1000;
      await within(get(h));
      assert.equal(calls.length - before, 1, 'the pre-op read is not shared after the op');
    });
  }));

  check(await testAsync('I3: ?fresh=1 after a git-quick op does not join a read that started before it', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      pinRepos(h, fx, 1);
      const calls: string[][] = [];
      const g = holdable(calls);
      overrideGitRunner(g.run);
      const dirName = (await get(h)).repos[0].dirName;
      t += GIT_SHARED_MS + 1000;
      const parked = g.hold();
      const pre = get(h);
      await within(parked);
      await within(quickPull(h, dirName));
      const before = calls.length;
      const fresh = get(h, '?fresh=1');
      g.release();
      await within(Promise.all([pre, fresh]));
      assert.equal(calls.length - before, 1, 'the fresh GET ran a read of its own after the held one');
    });
  }));

  check(await testAsync('case 20: GET /api/hub/widgets/git 1 s after a git-stats read runs no git', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches } = pinRepos(h, fx, 2);
      await get(h);
      const before = launches();
      t += 1000;
      const reply = await h.req('/api/hub/widgets/git');
      assert.equal(reply.status, 200, reply.raw);
      assert.equal(launches(), before);
    });
  }));

  check(await testAsync('case 21: budget — 11 pins, 30 min of tab A, tab B (+15 s) and the widget (+7 s) every 30 s, nothing changing → ≤ 0.5 launches/s', async () => {
    await withGitStats(async (h, fx) => {
      let t = 5_000_000;
      overrideGitStatsClock(() => t);
      const { launches } = pinRepos(h, fx, 11);
      // Warm the caches first, as a dashboard that has been open a while has: the cold read is a one-off, not the steady state the budget is about.
      await get(h);
      t += GIT_SHARED_MS;
      const start = t;
      const before = launches();
      const events: [number, string][] = [];
      // 30 min, so every pin's facts age out (FACTS_MAX_AGE_MS) at least once on the same clock and the full reads they cost are counted.
      const SECS = 1800;
      for (let s = 0; s < SECS; s += 30) events.push([s, '/api/git-stats'], [s + 15, '/api/git-stats'], [s + 7, '/api/hub/widgets/git']);
      events.sort((x, y) => x[0] - y[0]);
      for (const [at, url] of events) {
        t = start + at * 1000;
        assert.equal((await h.req(url)).status, 200);
      }
      const total = launches() - before;
      console.log(`    budget: ${total} git launches over ${SECS} s with 11 pins (${(total / SECS).toFixed(2)}/s)`);
      assert.ok(total <= 0.5 * SECS, `${total} > ${0.5 * SECS}`);
    });
  }));

  console.log(`\ngit stats endpoint: ${ok}/${total} passed`);
  return total - ok;
}
