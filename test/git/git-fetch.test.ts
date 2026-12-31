/**
 * `server/lib/git-fetch.ts`: the classifier, the detached runner and `fetchAll` (spec `docs/superpowers/specs/2026-10-02-git-fetch-design.md` §1, §5).
 * Every repo is real and built by `test/git-fixture.ts`; a fetch runs against a local bare repo through the real runner, wrapped in a spy that records
 * `(cwd, args, env)` and answers a canned result where a case needs one.
 *
 * `fetchAll` reads its pins from `getPinnedProjects()` through `listPinRows`, so `withGitFetch` gives each case a tmp cwd (the settings store is
 * cwd-relative) and a tmp `$HOME` (the transcripts hang off it), turns the Claude-root filter off, and restores the runner, the clock override, the
 * settings and the module's own state either side. A case plants one transcript per repo and pins it with `setPinned`.
 *
 * The schedule cases drive `tickGitFetch` by hand with `overrideFetchClock(() => t)` and a `let t` the case advances. The timer's own case replaces the global
 * `setInterval` and calls the tick it was given, so no case waits for a real second.
 */
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig } from '../../server/lib/config.js';
import type { Config } from '../../server/lib/config.js';
import {
  FETCH_ARGS, classifyFetchError, fetchAll, fetchInFlight, getFetchClock, isGitWatched, lastFetchFor, makeFetchRunner, markGitWatched, overrideFetchClock,
  overrideFetchRunner, resetGitFetch, startGitFetchTimer, stopGitFetchTimer, tickGitFetch,
} from '../../server/lib/git-fetch.js';
import { gitBin } from '../../server/lib/git-bin.js';
import { repoIdentity } from '../../server/lib/git-identity.js';
import { anyRepoLockHeld, heldRepoLocks, tryLockRepo } from '../../server/lib/git-locks.js';
import type { FetchRunner } from '../../server/lib/git-fetch.js';
import { gitStatsMemoKeys, readGitStats } from '../../server/lib/git-stats.js';
import { encodeProjectDir } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { resetSettings, setPinned, setSettings } from '../../server/lib/settings.js';
import type { FetchError, GitStatsResponse } from '../../shared/types.js';
import { GitFixture, withGitFixture } from '../git-fixture.js';
import { holdTimeout, pidGone, pidIn } from '../hold-timeout.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

interface Call { cwd: string; args: string[]; env: Record<string, string> }
type Answer = Awaited<ReturnType<FetchRunner>>;

interface Spy {
  run: FetchRunner;
  calls: Call[];
  /** The `git fetch` calls only. */
  fetches(): Call[];
}

const isFetch = (c: Call): boolean => c.args.includes('fetch');
const answer = (code: number, stderr = '', stdout = ''): Promise<Answer> => Promise.resolve({ code, stdout, stderr, timedOut: false });

const sleep = (ms: number): Promise<void> => new Promise(res => setTimeout(res, ms));

/** Records every signal sent to a process group (a negative pid) while `fn` runs; each one is still delivered. */
async function withGroupSignals(fn: (sent: Array<[number, string | number | undefined]>) => Promise<void>): Promise<void> {
  const real = process.kill;
  const sent: Array<[number, string | number | undefined]> = [];
  process.kill = (pid, signal) => { if (pid < 0) sent.push([pid, signal]); return real.call(process, pid, signal); };
  try { await fn(sent); } finally { process.kill = real; }
}

/** Wraps the real runner and records every call. `canned` may answer a call itself; returning `undefined` delegates to git. */
function spy(canned?: (c: Call) => Promise<Answer> | undefined): Spy {
  const inner = makeFetchRunner();
  const calls: Call[] = [];
  const run: FetchRunner = (cwd, args, env) => {
    const c = { cwd, args, env };
    calls.push(c);
    return canned?.(c) ?? inner(cwd, args, env);
  };
  return { run, calls, fetches: () => calls.filter(isFetch) };
}

/** A spy whose `git fetch` waits on a gate the case opens; `seen` settles once the fetch argv has reached the runner. */
function heldFetch(): Spy & { seen: Promise<void>; release(): void } {
  let release!: () => void;
  let seeing!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const seen = new Promise<void>(r => { seeing = r; });
  const s = spy(c => (isFetch(c) ? (seeing(), gate.then(() => answer(0))) : undefined));
  return { ...s, seen, release };
}

/** Polls a condition and fails with its description at the deadline, so a regression fails the case instead of hanging the suite. */
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out after ${ms}ms waiting for ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

const setSecs = (n: number): void => { assert.ok(setSettings({ gitFetchSecs: n }), `gitFetchSecs ${n} refused`); };

interface Ctx {
  fx: GitFixture;
  home: string;
  cfg: Config;
  /** Plants a transcript whose records carry `cwd`, and pins its project. */
  pin(cwd: string): void;
  unpin(cwd: string): void;
}

async function withGitFetch(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  overrideClaudeRoots([]);
  const prevCwd = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  const prevHome = process.env.HOME;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-fetch-')));
  try {
    await withGitFixture(async fx => {
      process.chdir(home);
      process.env.DASHBOARD_STATE_DIR = home;
      process.env.HOME = home;
      resetSettings();
      await resetGitFetch();
      overrideFetchRunner(null);
      fs.writeFileSync(path.join(home, '.env'), 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n');
      const cfg = loadConfig({ envPath: path.join(home, '.env') });
      const dirOf = (cwd: string): string => encodeProjectDir(cwd);
      const ctx: Ctx = {
        fx, home, cfg,
        pin(cwd) {
          const dir = path.join(home, '.claude', 'projects', dirOf(cwd));
          fs.mkdirSync(dir, { recursive: true });
          const rec = { uuid: 'u1', type: 'user', entrypoint: 'cli', cwd, timestamp: '2026-07-01T10:00:00Z', message: { role: 'user', content: 'hi' } };
          fs.writeFileSync(path.join(dir, 'sess-1.jsonl'), JSON.stringify(rec) + '\n');
          assert.ok(setPinned(dirOf(cwd), true), 'pin refused');
        },
        unpin(cwd) { setPinned(dirOf(cwd), false); },
      };
      try {
        await fn(ctx);
      } finally {
        overrideFetchRunner(null);
        overrideFetchClock(null);
        await resetGitFetch();
        resetSettings();
        process.chdir(prevCwd);
        if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
      }
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    overrideClaudeRoots(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const moduleUrl = (rel: string): string => JSON.stringify(pathToFileURL(path.join(REPO, rel)).href);

interface Stopped {
  /** The stand-in for the server: a real process with the real runner and the real signal handlers. */
  server: ChildProcess;
  /** The stand-in for git, and the process it started. */
  pids: number[];
  /** The folder the stand-in runs in. */
  dir: string;
  /** Everything the server has printed; it prints `settled` once the runner has answered. */
  out(): string;
  /** Resolves with the server's exit code. */
  exited: Promise<number | null>;
}

/**
 * Runs `makeFetchRunner(<opts>)` in a process of its own on a stand-in for git that runs `git` (shell), and hands the case that process once the stand-in has
 * written both pids. `opts` is source text, because `keepOnExit` is a function. `after` is source too: what the server does while the call runs. Whatever is
 * left of the two is killed by pid at the end.
 */
async function withServer(p: { git: string; opts?: string; after?: string }, fn: (s: Stopped) => Promise<void>): Promise<void> {
  await withGitFixture(async fx => {
    const dir = fx.plain('server');
    const files = ['self.pid', 'child.pid'].map(f => path.join(dir, f));
    const bin = path.join(dir, 'git.sh');
    fs.writeFileSync(bin, `#!/bin/sh\n${p.git}\n`);
    fs.chmodSync(bin, 0o755);
    // `.mts`: a `.ts` outside the repo would load the repo's modules under a second transform, which breaks the merged coverage.
    const script = path.join(dir, 'server.mts');
    fs.writeFileSync(script, [
      `import fs from 'node:fs';`,
      `import { makeFetchRunner } from ${moduleUrl('server/lib/git-fetch.ts')};`,
      `import { hookStopSignals } from ${moduleUrl('server/lib/stop-signals.ts')};`,
      `hookStopSignals(() => {});`,
      `setInterval(() => {}, 1000);`,
      `const started = () => fs.existsSync('child.pid') && fs.readFileSync('child.pid', 'utf8').endsWith('\\n');`,
      `void makeFetchRunner({ bin: ${JSON.stringify(bin)}, ${p.opts ?? ''} })(${JSON.stringify(dir)}, ['fetch'], {}).then(() => console.log('settled'));`,
      p.after ?? '',
    ].join('\n'));
    const loader = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const server = spawn(process.execPath, ['--import', loader, script], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    server.stdout!.on('data', d => { out += d; });
    server.stderr!.on('data', d => { err += d; });
    const exited = new Promise<number | null>(res => server.once('exit', res));
    const written = (f: string): boolean => fs.existsSync(f) && fs.readFileSync(f, 'utf8').endsWith('\n');
    let pids: number[] = [];
    try {
      await until(() => files.every(written) || server.exitCode !== null, 'the stand-in to start', 20_000);
      assert.ok(files.every(written), `the server ended before the stand-in started: ${err.slice(0, 600)}`);
      pids = files.map(f => Number(fs.readFileSync(f, 'utf8').trim()));
      assert.ok(pids.every(n => n > 1), `bad pids ${pids}`);
      await fn({ server, pids, dir, out: () => out, exited });
    } finally {
      server.kill('SIGKILL');
      for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ }
    }
  });
}

/** A stand-in for git that hangs: a grandchild that sleeps for a minute, and a wait on it. The last file written is the one the case waits for. */
const HANGS = `echo $$ > self.pid\nsleep 60 &\necho $! > child.pid\nwait`;
const bothGone = (pids: number[]): Promise<void> => until(() => pids.every(pidGone), 'git and its child to be gone');

/** A bare origin `o.git` and a clone of it at `rel`. */
function cloneOf(fx: GitFixture, rel: string, bareRel = `${rel}-origin.git`): string {
  return fx.clone(fx.bare(bareRel), rel);
}

export async function run(): Promise<number> {
  let total = 0;
  let ok_ = 0;
  const check = (r: boolean): void => { total++; if (r) ok_++; };

  check(await test('1. a fetch moves origin/main and touches no Git Stats memo entry; the next read counts the new commit', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const o = fx.bare('o.git');
      const a = fx.clone(o, 'a');
      pin(a);
      const scratch = fx.clone(o, 'scratch');
      fx.commit(scratch, 'one ahead');
      fx.git(scratch, ['push', '-q', 'origin', 'main']);

      const before = await readGitStats(cfg);
      const r0 = before.repos[0];
      assert.strictEqual(r0.state, 'ok');
      assert.strictEqual((r0 as Extract<typeof r0, { state: 'ok' }>).trunkVsOrigin?.behind, 0);
      const keys = gitStatsMemoKeys();
      assert.ok(keys.length > 0, 'the read should have filled the memo');

      await fetchAll(cfg);
      assert.deepStrictEqual(gitStatsMemoKeys(), keys);

      const after: GitStatsResponse = await readGitStats(cfg);
      const r1 = after.repos[0];
      assert.strictEqual((r1 as Extract<typeof r1, { state: 'ok' }>).trunkVsOrigin?.behind, 1);
    });
  }));

  check(await test('2. two concurrent fetchAll calls are one promise and one fetch per repo', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      const b = cloneOf(fx, 'b');
      pin(a); pin(b);
      const s = spy();
      overrideFetchRunner(s.run);
      const p1 = fetchAll(cfg);
      const p2 = fetchAll(cfg);
      assert.strictEqual(p1, p2);
      await p1;
      assert.deepStrictEqual(s.fetches().map(c => c.cwd).sort(), [a, b].sort());
      // The slot is free again once the first has ended.
      await fetchAll(cfg);
      assert.strictEqual(s.fetches().length, 4);
    });
  }));

  check(await test('3. a repo and its linked worktree, both pinned, are one fetch with one verdict', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      const wt = fx.p('a-wt');
      fx.git(a, ['worktree', 'add', '-q', '-b', 'wt', wt]);
      pin(a); pin(wt);
      const s = spy();
      overrideFetchRunner(s.run);
      await fetchAll(cfg);
      assert.strictEqual(s.fetches().length, 1);
      const la = lastFetchFor(a);
      assert.ok(la && la.error === null, JSON.stringify(la));
      assert.deepStrictEqual(lastFetchFor(wt), la);
    });
  }));

  check(await test('3b. #617: a repo pinned through a symlink and its linked worktree are one group — keyed by the realpathed common dir git-quick locks on', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      const link = fx.p('a-link');
      fs.symlinkSync(a, link);
      const wt = fx.p('a-wt');
      fx.git(a, ['worktree', 'add', '-q', '-b', 'wt', wt]);
      pin(link); pin(wt);
      // The git here realpaths both lines itself, so the probe from the link is canned the way a git that does not resolve spells it: `<link>/.git`.
      // From the worktree it is the real `<a>/.git`. Keyed raw, that was two groups and two fetches; keyed by the realpath, one.
      const s = spy(c => (c.cwd === link && c.args.includes('--git-common-dir') ? answer(0, '', `${link}\n${path.join(link, '.git')}\n${path.join(link, '.git')}\n`) : undefined));
      overrideFetchRunner(s.run);
      await fetchAll(cfg);
      assert.strictEqual(s.fetches().length, 1, `one repo, one fetch: ${JSON.stringify(s.fetches().map(c => c.cwd))}`);
      const id = await repoIdentity(link, (cwd, args) => makeFetchRunner()(cwd, args, {}));
      assert.ok(id.ok, JSON.stringify(id));
      assert.strictEqual(id.commonDir, fs.realpathSync(path.join(a, '.git')), 'the key git-quick locks on is the real common dir');
    });
  }));

  check(await test('4. no origin → no fetch and no entry; an auth failure is recorded; a vanished origin clears it again', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const solo = fx.init('solo');
      fx.commit(solo, 'root');
      const a = cloneOf(fx, 'a');
      pin(solo); pin(a);

      const s1 = spy();
      overrideFetchRunner(s1.run);
      await fetchAll(cfg);
      assert.deepStrictEqual(s1.fetches().map(c => c.cwd), [a]);
      assert.strictEqual(lastFetchFor(solo), null);
      assert.strictEqual(lastFetchFor(a)?.error, null);

      const s2 = spy(c => (isFetch(c) && c.cwd === a ? answer(128, 'git@host: Permission denied (publickey).\n') : undefined));
      overrideFetchRunner(s2.run);
      await fetchAll(cfg);
      assert.strictEqual(lastFetchFor(a)?.error, 'auth');

      const s3 = spy(c => (c.args[0] === 'remote' && c.cwd === a ? answer(0, '', '') : undefined));
      overrideFetchRunner(s3.run);
      await fetchAll(cfg);
      assert.strictEqual(s3.fetches().length, 0);
      assert.strictEqual(lastFetchFor(a), null);
    });
  }));

  check(await test('4b. a failing git remote or git config skips the group and clears its entry', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      pin(a);
      overrideFetchRunner(spy().run);
      await fetchAll(cfg);
      assert.ok(lastFetchFor(a));

      const remoteFails = spy(c => (c.args[0] === 'remote' ? answer(128, 'fatal: boom') : undefined));
      overrideFetchRunner(remoteFails.run);
      await fetchAll(cfg);
      assert.strictEqual(remoteFails.fetches().length, 0);
      assert.strictEqual(lastFetchFor(a), null);

      overrideFetchRunner(spy().run);
      await fetchAll(cfg);
      assert.ok(lastFetchFor(a));
      const configFails = spy(c => (c.args[0] === 'config' ? answer(2, 'error: invalid key') : undefined));
      overrideFetchRunner(configFails.run);
      await fetchAll(cfg);
      assert.strictEqual(configFails.fetches().length, 0);
      assert.strictEqual(lastFetchFor(a), null);

      // A rejection is a skip too, never an escape.
      overrideFetchRunner(spy().run);
      await fetchAll(cfg);
      const rejects = spy(c => (c.args[0] === 'config' ? Promise.reject(new Error('spawn git ENOENT')) : undefined));
      overrideFetchRunner(rejects.run);
      await fetchAll(cfg);
      assert.strictEqual(rejects.fetches().length, 0);
      assert.strictEqual(lastFetchFor(a), null);
    });
  }));

  check(await test('5. classifyFetchError: one assertion per pattern, case-insensitive, timeout first, anything else other', async () => {
    const table: Array<[string, FetchError]> = [
      ['PERMISSION DENIED (PUBLICKEY)', 'auth'],
      ['git@host: Permission denied (publickey,keyboard-interactive).', 'auth'],
      ['remote: Authentication failed for', 'auth'],
      ['fatal: could not read Username for \'https://x\'', 'auth'],
      ['fatal: terminal prompts disabled', 'auth'],
      ['Host key verification failed.', 'auth'],
      ['fatal: unable to access: Could not resolve host: github.com', 'offline'],
      ['ssh: connect to host x port 22: Network is unreachable', 'offline'],
      ['ssh: connect to host x port 22: Connection refused', 'offline'],
      ['ssh: connect to host x port 22: Connection timed out', 'offline'],
      ['fatal: Could not connect to server', 'offline'],
      ['fatal: Couldn\'t connect to server', 'offline'],
      ['fatal: unable to access \'http://127.0.0.1:1/r.git/\': Failed to connect to 127.0.0.1 port 1 after 1 ms: Couldn\'t connect to server', 'offline'],
      ['Failed to connect to github.com port 443', 'offline'],
      ['ssh: connect to host x port 22: No route to host', 'offline'],
      ['error: cannot lock ref \'refs/remotes/origin/main\': is at x but expected y', 'lock'],
      ['fatal: Unable to create \'/r/.git/refs/remotes/origin/main.lock\': File exists.', 'lock'],
      ['error: unable to create /r/.git/FETCH_HEAD.lock', 'lock'],
      // Only the `.lock': File exists` pattern matches this one: no "cannot lock ref", no "Unable to create".
      ['fatal: could not write \'/r/.git/refs/remotes/origin/main.lock\': File exists', 'lock'],
      ['something new', 'other'],
      ['', 'other'],
    ];
    for (const [stderr, want] of table) assert.strictEqual(classifyFetchError(stderr, false), want, stderr);
    assert.strictEqual(classifyFetchError('Permission denied (publickey).', true), 'timeout');
    assert.strictEqual(classifyFetchError('', true), 'timeout');
  }));

  check(await test('6. the fetch call carries the argv, the no-prompt overlay and the ssh rule', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      pin(a);
      const fetchEnv = async (): Promise<Record<string, string>> => {
        const s = spy();
        overrideFetchRunner(s.run);
        await fetchAll(cfg);
        const [f] = s.fetches();
        assert.ok(f, 'no fetch call');
        // Written out, not FETCH_ARGS: compared with the constant it comes from, a dropped flag would pass.
        assert.deepStrictEqual(f.args, [
          '-c', 'core.hooksPath=/dev/null', 'fetch', 'origin', '--quiet', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance',
        ]);
        return f.env;
      };
      // The real runner spreads `process.env`, so the "no core.sshCommand" answer would otherwise depend on the machine's system or global git config.
      const saved = { cmd: process.env.GIT_SSH_COMMAND, ssh: process.env.GIT_SSH, nosys: process.env.GIT_CONFIG_NOSYSTEM, global: process.env.GIT_CONFIG_GLOBAL };
      try {
        delete process.env.GIT_SSH_COMMAND;
        delete process.env.GIT_SSH;
        process.env.GIT_CONFIG_NOSYSTEM = '1';
        process.env.GIT_CONFIG_GLOBAL = '/dev/null';

        const clean = await fetchEnv();
        assert.strictEqual(clean.GIT_TERMINAL_PROMPT, '0');
        assert.strictEqual(clean.GIT_ASKPASS, '');
        assert.strictEqual(clean.SSH_ASKPASS, '');
        assert.strictEqual(clean.LC_ALL, 'C');
        assert.strictEqual(clean.GIT_OPTIONAL_LOCKS, '0');
        assert.strictEqual(clean.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');

        process.env.GIT_SSH_COMMAND = 'x';
        assert.ok(!('GIT_SSH_COMMAND' in (await fetchEnv())));
        delete process.env.GIT_SSH_COMMAND;

        process.env.GIT_SSH = 'x';
        assert.ok(!('GIT_SSH_COMMAND' in (await fetchEnv())));
        delete process.env.GIT_SSH;

        fx.git(a, ['config', 'core.sshCommand', 'ssh -v']);
        assert.ok(!('GIT_SSH_COMMAND' in (await fetchEnv())));
      } finally {
        if (saved.cmd === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = saved.cmd;
        if (saved.ssh === undefined) delete process.env.GIT_SSH; else process.env.GIT_SSH = saved.ssh;
        if (saved.nosys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.nosys;
        if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.global;
      }
    });
  }));

  check(await test('6b. a fetch moves the refs only: no prune though the repo asks for one, and no hook of the repo runs', async () => {
    if (process.platform === 'win32') { console.log('    skipped: the hook is a POSIX shell script'); return; }
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const up = fx.bare('up.git', ['main', 'gone']);
      const clone = fx.clone(up, 'clone');
      const other = fx.clone(up, 'other');
      pin(clone);
      const hooks = fx.plain('hooks');
      const marker = path.join(hooks, 'ran');
      const hook = path.join(hooks, 'reference-transaction');
      fs.writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\n`);
      fs.chmodSync(hook, 0o755);
      fx.git(clone, ['config', 'fetch.prune', 'true']);
      fx.git(clone, ['config', 'core.hooksPath', hooks]);
      fx.git(up, ['branch', '-D', 'gone']);
      fx.commit(other, 'one ahead');
      fx.git(other, ['push', '-q', 'origin', 'main']);
      const tip = fx.git(other, ['rev-parse', 'HEAD']);
      const refs = (): string[] => fx.git(clone, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/gone']).split('\n').filter(Boolean);

      overrideFetchRunner(spy().run);
      await fetchAll(cfg);
      const last = lastFetchFor(clone);
      assert.ok(last && last.error === null, JSON.stringify(last));
      assert.strictEqual(fx.git(clone, ['rev-parse', 'refs/remotes/origin/main']), tip, 'the fetch moved origin/main');
      assert.deepStrictEqual(refs(), ['refs/remotes/origin/gone'], 'the deleted branch was pruned');
      assert.strictEqual(fs.existsSync(marker), false, 'the repo\'s hook ran');

      // The mirror: without the flags the same repo does both, so the two assertions above were not empty.
      const plain = await makeFetchRunner()(clone, ['fetch', 'origin', '--quiet'], {});
      assert.strictEqual(plain.code, 0, plain.stderr);
      assert.deepStrictEqual(refs(), [], 'the fixture\'s fetch.prune does nothing');
      assert.strictEqual(fs.existsSync(marker), true, 'the fixture\'s hook never runs');
    });
  }));

  check(await test('7. the clock reads idle, shows a running fetch, then its end', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      assert.deepStrictEqual(getFetchClock(), { intervalSecs: 0, nextAtMs: null, runningSinceMs: null, lastEndedMs: null });
      const a = cloneOf(fx, 'a');
      pin(a);
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const s = spy(c => (isFetch(c) ? gate.then(() => answer(0)) : undefined));
      overrideFetchRunner(s.run);
      const started = Date.now();
      const p = fetchAll(cfg);
      // The pin is resolved and the fetch reached before the gate is the thing waited on.
      await until(() => s.fetches().length > 0, 'the held fetch to reach the runner');
      const during = getFetchClock();
      assert.strictEqual(typeof during.runningSinceMs, 'number');
      assert.ok(during.runningSinceMs! >= started);
      assert.strictEqual(during.lastEndedMs, null);
      release();
      const done = await p;
      assert.strictEqual(done.runningSinceMs, null);
      assert.strictEqual(typeof done.lastEndedMs, 'number');
      assert.ok(done.lastEndedMs! >= during.runningSinceMs!);
      assert.deepStrictEqual(getFetchClock(), done);
      assert.strictEqual(done.nextAtMs, null);
    });
  }));

  check(await test('7b. nextAtMs is lastEndedMs + interval when watched and non-zero, null at interval 0 or once the stamp has expired', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      overrideFetchRunner(spy().run);
      let t = 1_000_000;
      overrideFetchClock(() => t);

      setSecs(60);
      markGitWatched();
      const end = await fetchAll(cfg);
      assert.strictEqual(end.lastEndedMs, t);
      assert.strictEqual(end.nextAtMs, t + 60_000);

      setSecs(0);
      assert.strictEqual((await fetchAll(cfg)).nextAtMs, null);

      setSecs(60);
      markGitWatched();
      t += 121_000;
      assert.strictEqual((await fetchAll(cfg)).nextAtMs, null);
    });
  }));

  check(await test('8. tickGitFetch starts a fetch only at interval > 0, watched, due and idle, and re-plans on an interval change', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      let t = 1_000_000;
      overrideFetchClock(() => t);
      const ticks = async (n: number, s: Spy): Promise<void> => {
        for (let i = 0; i < n; i++) { t += 1000; await tickGitFetch(cfg); }
        assert.strictEqual(s.fetches().length, 0);
      };

      // Off, or on but never marked: nothing, however often it ticks.
      const idle = spy();
      overrideFetchRunner(idle.run);
      setSecs(0);
      markGitWatched();
      await ticks(10, idle);
      await resetGitFetch();
      setSecs(60);
      await ticks(10, idle);
      assert.strictEqual(getFetchClock().nextAtMs, null);

      // Off -> on with nobody watching sets nothing; the next mark does.
      await resetGitFetch();
      setSecs(0);
      await tickGitFetch(cfg);
      setSecs(60);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, null);

      // Due exactly at nextAtMs, and a second tick during the run does not start another.
      await resetGitFetch();
      overrideFetchRunner(spy().run);
      markGitWatched();
      await fetchAll(cfg);
      const n = getFetchClock().nextAtMs!;
      assert.strictEqual(n, t + 60_000);
      const held = heldFetch();
      overrideFetchRunner(held.run);
      t = n - 1;
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().runningSinceMs, null);
      t = n;
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().runningSinceMs, n);
      await held.seen;
      t = n + 500;
      await tickGitFetch(cfg);
      assert.strictEqual(held.fetches().length, 1);
      assert.strictEqual(getFetchClock().runningSinceMs, n);
      held.release();
      const ended = await fetchAll(cfg);
      assert.strictEqual(held.fetches().length, 1);
      assert.strictEqual(ended.nextAtMs, ended.lastEndedMs! + 60_000);

      // 60 -> 300 with a fetch 10s old keeps its own age.
      await resetGitFetch();
      overrideFetchRunner(spy().run);
      markGitWatched();
      await fetchAll(cfg);
      const lastEnded = t;
      t += 10_000;
      setSecs(300);
      const after = spy();
      overrideFetchRunner(after.run);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, lastEnded + 300_000);
      assert.strictEqual(after.fetches().length, 0);

      // 600 -> 30 with one 100s old is stale at once, and that same tick starts the fetch.
      await resetGitFetch();
      setSecs(600);
      overrideFetchRunner(spy().run);
      markGitWatched();
      await fetchAll(cfg);
      t += 100_000;
      markGitWatched();
      setSecs(30);
      const stale = heldFetch();
      overrideFetchRunner(stale.run);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, t);
      assert.strictEqual(getFetchClock().runningSinceMs, t);
      stale.release();
      await fetchAll(cfg);

      // 60 -> 300 before any fetch: now.
      await resetGitFetch();
      setSecs(60);
      markGitWatched();
      t += 5000;
      setSecs(300);
      const first = heldFetch();
      overrideFetchRunner(first.run);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, t);
      first.release();
      await fetchAll(cfg);

      // The watched window: 120s at 60 (a tick inside it still plans, one past it does not), 90s at 30.
      await resetGitFetch();
      setSecs(60);
      const t0 = t;
      markGitWatched();
      const window60 = heldFetch();
      overrideFetchRunner(window60.run);
      t = t0 + 119_999;
      await tickGitFetch(cfg);
      assert.notStrictEqual(getFetchClock().nextAtMs, null);
      assert.strictEqual(isGitWatched(), true);
      window60.release();
      await fetchAll(cfg);
      t = t0 + 120_001;
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, null);
      assert.strictEqual(isGitWatched(), false);

      await resetGitFetch();
      setSecs(30);
      const t1 = t;
      markGitWatched();
      t = t1 + 90_000;
      assert.strictEqual(isGitWatched(), true);
      t = t1 + 90_001;
      assert.strictEqual(isGitWatched(), false);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, null);
    });
  }));

  check(await test('9. D11: entering the schedule fetches if stale, otherwise keeps lastEndedMs + interval', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      let t = 1_000_000;
      overrideFetchClock(() => t);
      overrideFetchRunner(spy().run);

      // First watched read, no prior fetch.
      setSecs(60);
      markGitWatched();
      assert.strictEqual(getFetchClock().nextAtMs, t);

      // First watched read after a fetch 10s old.
      await resetGitFetch();
      await fetchAll(cfg);
      const ended = t;
      t += 10_000;
      markGitWatched();
      assert.strictEqual(getFetchClock().nextAtMs, ended + 60_000);

      // Off -> 60 by a tick while a watcher is there, no prior fetch (the tick starts the fetch, so hold it).
      await resetGitFetch();
      setSecs(0);
      markGitWatched();
      setSecs(60);
      const held = heldFetch();
      overrideFetchRunner(held.run);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, t);
      held.release();
      await fetchAll(cfg);

      // The same with a fetch 30s old.
      await resetGitFetch();
      overrideFetchRunner(spy().run);
      setSecs(0);
      await fetchAll(cfg);
      const old = t;
      t += 30_000;
      markGitWatched();
      setSecs(60);
      await tickGitFetch(cfg);
      assert.strictEqual(getFetchClock().nextAtMs, old + 60_000);
    });
  }));

  check(await test('10. a lock failure is recorded, the next run is the ordinary lastEndedMs + interval, and it fetches that group again', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      pin(a);
      let t = 1_000_000;
      overrideFetchClock(() => t);
      const s = spy(c => (isFetch(c) ? answer(1, 'error: cannot lock ref \'refs/remotes/origin/main\': is at x but expected y\n') : undefined));
      overrideFetchRunner(s.run);
      setSecs(60);
      markGitWatched();
      const clock = await fetchAll(cfg);
      assert.strictEqual(lastFetchFor(a)?.error, 'lock');
      assert.strictEqual(clock.nextAtMs, clock.lastEndedMs! + 60_000);
      assert.strictEqual(s.fetches().length, 1);

      t = clock.nextAtMs!;
      await tickGitFetch(cfg);
      await until(() => s.fetches().length === 2 && getFetchClock().runningSinceMs === null, 'the second fetch to run and end');
      assert.deepStrictEqual(s.fetches().map(c => c.cwd), [a, a]);
    });
  }));

  check(await test('Review Focus 3. Off set while a fetch is in flight: it ends with no next run, intervalSecs 0, and nothing more starts', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      let t = 1_000_000;
      overrideFetchClock(() => t);
      setSecs(60);
      markGitWatched();
      const held = heldFetch();
      overrideFetchRunner(held.run);
      await tickGitFetch(cfg);
      await held.seen;
      setSecs(0);
      held.release();
      const clock = await fetchAll(cfg);
      assert.strictEqual(clock.intervalSecs, 0);
      assert.strictEqual(clock.nextAtMs, null);
      assert.strictEqual(clock.runningSinceMs, null);
      for (let i = 0; i < 10; i++) { t += 1000; await tickGitFetch(cfg); }
      assert.strictEqual(held.fetches().length, 1);
      assert.strictEqual(getFetchClock().nextAtMs, null);
    });
  }));

  check(await test('11. a rejecting fetch is that group\'s "other"; the other group is untouched and the clock is cleared', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      const a = cloneOf(fx, 'a');
      const b = cloneOf(fx, 'b');
      pin(a); pin(b);
      const s = spy(c => (isFetch(c) && c.cwd === a ? Promise.reject(new Error('spawn git ENOENT')) : undefined));
      overrideFetchRunner(s.run);
      const clock = await fetchAll(cfg);
      assert.strictEqual(lastFetchFor(a)?.error, 'other');
      assert.strictEqual(lastFetchFor(b)?.error, null);
      assert.strictEqual(clock.runningSinceMs, null);
      assert.strictEqual(getFetchClock().runningSinceMs, null);
    });
  }));

  check(await test('12. a timeout stops the whole process group, the grandchild included', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withGitFixture(async fx => {
      const dir = fx.plain('kill');
      const selfPid = path.join(dir, 'self.pid');
      const childPid = path.join(dir, 'child.pid');
      const script = path.join(dir, 'hang.sh');
      fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${selfPid}'\nsleep 30 &\necho $! > '${childPid}'\nwait\n`);
      fs.chmodSync(script, 0o755);

      // A group killed before the script wrote its pids proves nothing, so the timeout waits for them, and the bound below is on the kill, not on the start.
      const timeoutMs = 600;
      const limit = holdTimeout(timeoutMs, () => pidIn(childPid) > 0);
      let r: Answer;
      try { r = await makeFetchRunner({ timeoutMs, bin: script })(dir, [], {}); } finally { limit.restore(); }
      assert.strictEqual(r.timedOut, true);
      const took = Date.now() - limit.firedAt();
      assert.ok(took < 1000, `took ${took}ms`);

      const pids = [selfPid, childPid].map(pidIn);
      assert.ok(pids.every(p => p > 0), `bad pids ${pids}`);
      for (let i = 0; i < 20 && !pids.every(pidGone); i++) await sleep(50);
      assert.deepStrictEqual(pids.map(pidGone), [true, true]);
    });
  }));

  check(await test('12b. a missing binary rejects; a normal exit resolves with its code and output', async () => {
    await withGitFixture(async fx => {
      await assert.rejects(makeFetchRunner({ bin: fx.p('no-such-bin') })(fx.root, [], {}));
      const r = await makeFetchRunner()(fx.root, ['--version'], {});
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.timedOut, false);
      assert.match(r.stdout, /^git version/);
      const bad = await makeFetchRunner()(fx.root, ['rev-parse', '--show-toplevel'], {});
      assert.notStrictEqual(bad.code, 0);
    });
  }));

  check(await test('12c. #643: with no bin, makeFetchRunner launches the binary gitBin() resolves — the one the Git-stats runner launches', async () => {
    await withGitFixture(async fx => {
      const bin = await gitBin();
      assert.ok(bin === 'git' || (path.isAbsolute(bin) && bin.endsWith('/git')), `gitBin() resolved ${bin}`);
      const r = await makeFetchRunner()(fx.root, ['--exec-path'], {});
      assert.strictEqual(r.code, 0);
      // spawn looks a bare name up on the child's PATH; an absolute bin needs none. So with PATH emptied the runner still runs only when it launched
      // gitBin()'s absolute answer — a plain 'git' default would fail ENOENT here. (Both Linux and macOS git name an executable exec-path binary.)
      if (bin !== 'git') {
        const noPath = await makeFetchRunner()(fx.root, ['--version'], { PATH: fx.p('no-such-dir') });
        assert.match(noPath.stdout, /^git version/);
      }
    });
  }));

  check(await test('12d. #824: a timeout SIGTERMs the group first; a child that outlives the grace is SIGKILLed, and the timeout does not wait for it', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withGitFixture(async fx => {
      const dir = fx.plain('stubborn');
      const pidFile = path.join(dir, 'self.pid');
      const script = path.join(dir, 'stubborn.sh');
      fs.writeFileSync(script, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\ni=0\nwhile [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n`);
      fs.chmodSync(script, 0o755);
      const graceMs = 1500;
      await withGroupSignals(async sent => {
        const limit = holdTimeout(600, () => pidIn(pidFile) > 0);
        try {
          const r = await makeFetchRunner({ timeoutMs: 600, graceMs, bin: script })(dir, [], {});
          assert.strictEqual(r.timedOut, true);
          const pid = pidIn(pidFile);
          assert.ok(pid > 1, `bad pid ${pid}`);
          assert.deepStrictEqual(sent, [[-pid, 'SIGTERM']], 'only SIGTERM by the time the timeout answers');
          assert.strictEqual(pidGone(pid), false, 'the child ignores SIGTERM and is still alive when the timeout answers');
          for (let i = 0; i < 100 && !pidGone(pid); i++) await sleep(50);
          const took = Date.now() - limit.firedAt();
          assert.strictEqual(pidGone(pid), true, 'SIGKILL ended it after the grace');
          assert.ok(took >= graceMs - 100, `it had the whole grace, not ${took} ms`);
          assert.deepStrictEqual(sent, [[-pid, 'SIGTERM'], [-pid, 'SIGKILL']]);
        } finally {
          limit.restore();
          const pid = pidIn(pidFile);
          if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ }
        }
      });
    });
  }));

  check(await test('12e. #824: a child that exits on SIGTERM never gets SIGKILL', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withGitFixture(async fx => {
      const dir = fx.plain('polite');
      const pidFile = path.join(dir, 'self.pid');
      const script = path.join(dir, 'polite.sh');
      fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`);
      fs.chmodSync(script, 0o755);
      const graceMs = 300;
      await withGroupSignals(async sent => {
        const limit = holdTimeout(600, () => pidIn(pidFile) > 0);
        let r: Answer;
        try { r = await makeFetchRunner({ timeoutMs: 600, graceMs, bin: script })(dir, [], {}); } finally { limit.restore(); }
        assert.strictEqual(r.timedOut, true);
        const pid = pidIn(pidFile);
        assert.ok(pid > 1, `bad pid ${pid}`);
        await sleep(graceMs * 3);
        assert.strictEqual(pidGone(pid), true);
        assert.deepStrictEqual(sent, [[-pid, 'SIGTERM']]);
      });
    });
  }));

  check(await test('12f. #824: a real fetch timed out while it holds a ref lock leaves no .lock behind, and the next fetch works', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withGitFixture(async fx => {
      const bare = fx.bare('up.git');
      const clone = fx.clone(bare, 'clone');
      fx.git(bare, ['tag', '-a', 'v1', '-m', 'v1', 'main']);
      // git runs this hook as `prepared` with every ref lock of the transaction held, so the hook's sleep is a fetch stopped mid-write.
      const hooks = fx.plain('hooks');
      const held = path.join(hooks, 'held');
      const hook = path.join(hooks, 'reference-transaction');
      fs.writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\nls '${clone}/.git/refs/tags' > '${held}'\nexec sleep 30\n`);
      fs.chmodSync(hook, 0o755);
      const tags = (): string[] => fs.readdirSync(path.join(clone, '.git', 'refs', 'tags'));

      const r = await makeFetchRunner({ timeoutMs: 2000 })(clone, ['-c', `core.hooksPath=${hooks}`, 'fetch', 'origin', '--quiet'], {});
      assert.strictEqual(r.timedOut, true);
      assert.strictEqual(fs.readFileSync(held, 'utf8').trim(), 'v1.lock', 'the fetch held the tag lock when it was stopped');
      for (let i = 0; i < 40 && tags().length > 0; i++) await sleep(50);
      assert.deepStrictEqual(tags(), []);
      const next = await makeFetchRunner()(clone, [...FETCH_ARGS], {});
      assert.strictEqual(next.code, 0, next.stderr);
      assert.deepStrictEqual(tags(), ['v1']);
    });
  }));

  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    check(await test(`13. #895: a server stopped by ${signal} exits ${code} and takes a running git and its child with it`, async () => {
      if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
      await withServer({ git: HANGS }, async ({ server, pids, exited }) => {
        server.kill(signal);
        assert.strictEqual(await exited, code);
        await bothGone(pids);
      });
    }));
  }

  check(await test('13b. #895: a server that dies of an uncaught exception takes a running git and its child with it', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withServer({ git: HANGS, after: `setInterval(() => { if (started()) throw new Error('boom'); }, 20);` }, async ({ pids, exited }) => {
      assert.strictEqual(await exited, 1);
      await bothGone(pids);
    });
  }));

  check(await test('13f. #895: a git inside its limit gets SIGTERM when the server stops, so it can remove its lock files', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withServer({ git: `trap 'echo term > cleaned; exit 1' TERM\n${HANGS}` }, async ({ server, pids, dir, exited }) => {
      server.kill('SIGTERM');
      assert.strictEqual(await exited, 143);
      await bothGone(pids);
      assert.strictEqual(fs.existsSync(path.join(dir, 'cleaned')), true, 'its SIGTERM handler ran');
    });
  }));

  check(await test('13c. #895: a git past its limit that ignores SIGTERM is SIGKILLed when the server stops within the grace', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withServer({ git: `trap '' TERM\n${HANGS}`, opts: 'timeoutMs: 1500, graceMs: 60_000' }, async ({ server, pids, out, exited }) => {
      await until(() => out().includes('settled'), 'the limit');
      assert.deepStrictEqual(pids.map(pidGone), [false, false], 'both ignore the SIGTERM of the limit');
      server.kill('SIGTERM');
      assert.strictEqual(await exited, 143);
      await bothGone(pids);
    });
  }));

  check(await test('13d. #895: a call keepOnExit accepts is still running after the server has stopped', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    await withServer({ git: HANGS, opts: `keepOnExit: args => args[0] === 'fetch'` }, async ({ server, pids, exited }) => {
      server.kill('SIGTERM');
      assert.strictEqual(await exited, 143);
      await sleep(500);
      assert.deepStrictEqual(pids.map(pidGone), [false, false]);
    });
  }));

  check(await test('13e. #895: a git that has exited by itself is not signalled when the server stops', async () => {
    if (process.platform === 'win32') { console.log('    skipped: detached process groups are POSIX'); return; }
    // The process git leaves behind is still in its group, so it shows whether the group was signalled.
    await withServer({ git: 'echo $$ > self.pid\nsleep 60 >/dev/null 2>&1 &\necho $! > child.pid' }, async ({ server, pids, out, exited }) => {
      await until(() => out().includes('settled'), 'git to exit');
      server.kill('SIGTERM');
      assert.strictEqual(await exited, 143);
      await sleep(500);
      assert.deepStrictEqual(pids.map(pidGone), [true, false]);
    });
  }));

  check(await test('14. #895: a kept call that leaves no process behind answers like a piped one — exit, limit, failed spawn — and leaves no file', async () => {
    if (process.platform === 'win32') { console.log('    skipped: the stand-in is a shell script'); return; }
    await withGitFixture(async fx => {
      // The second TMPDIR takes the fallback to pipes. The two differ once a process left behind holds the output: pipes wait for it, files do not.
      const dir = fx.plain('kept');
      const tmp = fx.plain('kept-tmp');
      const bin = path.join(dir, 'git.sh');
      // Exits with what is in TMPDIR while it runs, so a file that a dying server would leave behind shows as well.
      fs.writeFileSync(bin, `#!/bin/sh\nprintf 'out é €\\n'\nprintf 'fatal: ü\\nmore' >&2\n[ "$1" = hang ] && exec sleep 60\n[ -z "$(ls -A '${tmp}')" ] && exit 3\nexit 4\n`);
      fs.chmodSync(bin, 0o755);
      const prev = process.env.TMPDIR;
      try {
        for (const tmpdir of [tmp, fx.p('no-such-dir')]) {
          process.env.TMPDIR = tmpdir;
          for (const keepOnExit of [() => false, () => true]) {
            const at = `TMPDIR ${path.basename(tmpdir)}, kept ${keepOnExit()}`;
            const said = { stdout: 'out é €\n', stderr: 'fatal: ü\nmore' };
            assert.deepStrictEqual(await makeFetchRunner({ bin, keepOnExit })(dir, [], {}), { code: 3, ...said, timedOut: false }, at);
            const late = await makeFetchRunner({ bin, keepOnExit, timeoutMs: 1500 })(dir, ['hang'], {});
            assert.deepStrictEqual(late, { code: -1, ...said, timedOut: true }, at);
            await assert.rejects(makeFetchRunner({ bin: fx.p('no-such-bin'), keepOnExit })(dir, [], {}), /ENOENT/, at);
          }
        }
      } finally {
        if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev;
      }
      assert.deepStrictEqual(fs.readdirSync(tmp), []);
    });
  }));

  check(await test('Review Focus 4. an unpinned repo leaves no entry; the one still pinned keeps its own', async () => {
    await withGitFetch(async ({ fx, cfg, pin, unpin }) => {
      const a = cloneOf(fx, 'a');
      const b = cloneOf(fx, 'b');
      pin(a); pin(b);
      overrideFetchRunner(spy().run);
      await fetchAll(cfg);
      assert.ok(lastFetchFor(a) && lastFetchFor(b));
      unpin(b);
      await fetchAll(cfg);
      assert.strictEqual(lastFetchFor(b), null);
      assert.ok(lastFetchFor(a));
    });
  }));

  // Quick pull/push (spec docs/superpowers/specs/2026-10-19-quick-pull-push-design.md §Shared preconditions): a held repo lock makes fetch-all wait.
  const settle = (): Promise<void> => new Promise(r => setTimeout(r, 30));

  check(await test('L1. fetchAll awaits a held repo lock before it runs, then fetches', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      const s = spy();
      overrideFetchRunner(s.run);
      const release = tryLockRepo('/x');
      assert.ok(release);
      const p = fetchAll(cfg);
      await settle();
      assert.strictEqual(s.calls.length, 0, 'no git call while the lock is held');
      assert.strictEqual(getFetchClock().runningSinceMs, null);
      assert.strictEqual(fetchInFlight(), true);
      release();
      await p;
      assert.strictEqual(s.fetches().length, 1);
      assert.strictEqual(fetchInFlight(), false);
    });
  }));

  check(await test('L2. a second fetchAll while the first waits on a lock joins it', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      const s = spy();
      overrideFetchRunner(s.run);
      const release = tryLockRepo('/x')!;
      const p1 = fetchAll(cfg);
      const p2 = fetchAll(cfg);
      assert.strictEqual(p1, p2);
      release();
      await p1;
      assert.strictEqual(s.fetches().length, 1);
    });
  }));

  check(await test('L3. tickGitFetch starts nothing while a repo lock is held, and fetches on the tick after release', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      const s = spy();
      overrideFetchRunner(s.run);
      let t = 1_000_000;
      overrideFetchClock(() => t);
      setSecs(60);
      markGitWatched();
      const release = tryLockRepo('/x')!;
      t += 1000;
      await tickGitFetch(cfg);
      assert.strictEqual(fetchInFlight(), false);
      release();
      t += 1000;
      await tickGitFetch(cfg);
      assert.strictEqual(fetchInFlight(), true);
      await until(() => !fetchInFlight(), 'the ticked fetch to end');
      assert.strictEqual(s.fetches().length, 1);
    });
  }));

  check(await test('L4. resetGitFetch with a lock held and fetchAll waiting on it returns', async () => {
    await withGitFetch(async ({ fx, cfg, pin }) => {
      pin(cloneOf(fx, 'a'));
      overrideFetchRunner(spy(c => (isFetch(c) ? answer(0) : undefined)).run);
      tryLockRepo('/x');
      const p = fetchAll(cfg);
      const reset = resetGitFetch().then(() => 'reset');
      const winner = await Promise.race([reset, new Promise(r => setTimeout(() => r('hung'), 2000))]);
      assert.strictEqual(winner, 'reset');
      assert.strictEqual(anyRepoLockHeld(), false);
      await p;
    });
  }));

  check(await test('L5. tryLockRepo: same common dir refused, another free, release frees it, double release harmless', async () => {
    await withGitFetch(async () => {
      const a = tryLockRepo('/repo/a.git');
      assert.ok(a);
      assert.strictEqual(tryLockRepo('/repo/a.git'), null);
      const b = tryLockRepo('/repo/b.git');
      assert.ok(b);
      assert.strictEqual(heldRepoLocks().length, 2);
      let bothReleased = false;
      void Promise.all(heldRepoLocks()).then(() => { bothReleased = true; });
      a();
      a();
      const again = tryLockRepo('/repo/a.git');
      assert.ok(again, 'a released lock can be taken again');
      await settle();
      assert.strictEqual(bothReleased, false, 'b is still held');
      b();
      await settle();
      assert.strictEqual(bothReleased, true);
      again();
      assert.strictEqual(anyRepoLockHeld(), false);
    });
  }));

  check(await test('the timer: a second start replaces the first, one unref\'d second apart; a tick that throws is no unhandled rejection; stop leaves none', async () => {
    await withGitFetch(async ({ cfg }) => {
      interface Interval { tick: () => void; ms: number; unrefs: number }
      const live = new Set<Interval>();
      const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
      const escaped: unknown[] = [];
      const onRejection = (r: unknown): void => { escaped.push(r); };
      process.on('unhandledRejection', onRejection);
      globalThis.setInterval = ((tick: () => void, ms: number) => {
        const made = { tick, ms, unrefs: 0, unref() { this.unrefs++; return this; } };
        live.add(made);
        return made;
      }) as unknown as typeof setInterval;
      globalThis.clearInterval = ((made: Interval) => { live.delete(made); }) as unknown as typeof clearInterval;
      try {
        startGitFetchTimer(cfg);
        startGitFetchTimer(cfg);
        assert.deepStrictEqual([...live].map(i => [i.ms, i.unrefs]), [[1000, 1]]);
        const [{ tick }] = live;

        setSecs(60);
        let reads = 0;
        overrideFetchClock(() => { reads++; return 1_000_000; });
        markGitWatched();
        reads = 0;
        tick();
        assert.ok(reads > 0, 'the interval runs the tick, which asks the clock');
        // Nobody awaits the fetch that tick started, so it has to be over before the clock throws: its own rejection would be counted as the timer's.
        await until(() => !fetchInFlight(), 'the ticked fetch to end');

        let threw = 0;
        overrideFetchClock(() => { threw++; throw new Error('no clock'); });
        tick();
        await sleep(20);
        assert.ok(threw > 0, 'the tick met the clock that throws');
        assert.deepStrictEqual(escaped, []);

        stopGitFetchTimer();
        assert.strictEqual(live.size, 0);
      } finally {
        stopGitFetchTimer();
        globalThis.setInterval = real.set;
        globalThis.clearInterval = real.clear;
        process.off('unhandledRejection', onRejection);
      }
    });
  }));

  console.log(`\ngit-fetch: ${ok_}/${total} passed`);
  return total - ok_;
}
