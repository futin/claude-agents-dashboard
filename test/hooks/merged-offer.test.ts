/**
 * `merged-offer-hook.sh` offers to clean up once per merged PR, and stays silent whenever the cleanup could lose work or nobody could answer.
 *
 * Each case runs the real script with one payload on stdin against a stub dashboard, a real repo with a linked worktree and a temp Claude root. Every silent
 * case differs from the printing base case in one thing only, which is what makes the silence mean something. The base case runs as `claude-desktop`: a test
 * has no TTY, so without it `no_dialog` alone would keep the hook silent. Async `spawn`, never `spawnSync`: the stub answers from this process's event loop.
 */

import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GitFixture } from '../git-fixture.js';
import { failMissingTools, missingTools } from '../hook-tools.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(REPO, 'scripts', 'merged-offer-hook.sh');
const GIT_SYNC = path.join(fs.realpathSync(REPO), 'plugin', 'skills', 'git-sync', 'tools', 'git-sync.mjs');

const SID = 'sess-1';
const BRANCH = 'feat/thing';
const URL_1 = 'https://github.com/o/r/pull/7';
/** A summer instant: a reading that takes the local zone's daylight saving into account would be an hour off and fail the same-second pair. */
const MERGED_SEC = Date.parse('2026-07-01T12:00:00Z') / 1000;
const MERGED_AT = '2026-07-01T12:00:00Z';

interface RunOpts {
  /** `undefined` removes the variable. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  sid?: string;
  script?: string;
  /** Start the hook under a non-shell parent whose cwd is this folder, as the CLI would be. */
  parentCwd?: string;
  /** Put a `sh` with this cwd between that parent and the hook. */
  shellCwd?: string;
  /** Arguments on that parent's command line, as `claude` would have them. */
  parentArgs?: string[];
  /** The case ends the hook with a signal, so there is no exit code to check. */
  killed?: boolean;
}

interface Rig {
  fx: GitFixture;
  main: string;
  wt: string;
  claude: string;
  marker: string;
  /** What the stub answers; a string is sent as it is. */
  reply: unknown;
  delayMs: number;
  requests: string[];
  run: (opts?: RunOpts) => Promise<string>;
  close: () => Promise<void>;
}

const prReply = (over: { url?: string; number?: number; state?: string; head?: string; endedAt?: string | null } = {}) => ({
  id: SID,
  pr: {
    url: over.url ?? URL_1, number: over.number ?? 7, repo: 'o/r', title: 't', unavailable: null,
    live: { state: over.state ?? 'merged', title: 't', head: over.head ?? BRANCH, base: 'main', endedAt: over.endedAt === undefined ? MERGED_AT : over.endedAt }
  }
});

/** Runs the hook as a child of this node process, which has the cwd the case asks for. */
const PARENT = `const { spawnSync } = require('node:child_process');
const [script, shellCwd] = process.argv.slice(1);
const r = shellCwd
  ? spawnSync('sh', ['-c', 'bash "$0"; exit $?', script], { cwd: shellCwd, stdio: 'inherit' })
  : spawnSync('bash', [script], { stdio: 'inherit' });
process.exit(r.status ?? 1);`;

async function rig(opts: { dir?: string; branch?: string; worktree?: boolean; tree?: string } = {}): Promise<Rig> {
  const fx = new GitFixture();
  const main = fx.p(opts.dir ?? 'repo');
  const branch = opts.branch ?? BRANCH;
  const wt = fx.p(opts.tree ?? 'feat');
  fx.git(fx.root, ['init', '-q', main]);
  fx.commit(main, 'first', { 'a.txt': 'a' }, MERGED_SEC - 100);
  if (opts.worktree === false) fx.git(main, ['branch', branch]);
  else fx.git(main, ['worktree', 'add', '-q', '-b', branch, wt]);

  const home = fx.p('home');
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude, { recursive: true });

  const marker = path.join(claude, 'hooks', '.merged-offer', SID);
  const r = { fx, main, wt, claude, marker, reply: prReply({ head: branch }), delayMs: 0, requests: [] } as unknown as Rig;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      r.requests.push(req.url ?? '');
      setTimeout(() => {
        res.setHeader('Content-Type', 'application/json');
        res.end(typeof r.reply === 'string' ? r.reply : JSON.stringify(r.reply));
      }, r.delayMs).unref();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  r.run = async (o = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ['CLAUDE_DASHBOARD_ROUTINE', 'CLAUDE_DASHBOARD_SCHEDULE', 'CLAUDE_DASHBOARD_HANDOVER', 'CLAUDE_CONFIG_DIR', 'BM_ORCH_RUN']) delete env[k];
    Object.assign(env, {
      CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_DASHBOARD_URL: url, HOME: home, TZ: 'Europe/Belgrade',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'
    });
    for (const [k, v] of Object.entries(o.env ?? {})) { if (v === undefined) delete env[k]; else env[k] = v; }
    const script = o.script ?? HOOK;
    const args = o.parentCwd ? [process.execPath, '-e', PARENT, '--', script, o.shellCwd ?? '', ...o.parentArgs ?? []] : ['bash', script];
    // Detached: no controlling terminal, so the no-dialog cases hold when the suite is run from a terminal too.
    const child = spawn(args[0], args.slice(1), { env, cwd: o.parentCwd ?? fx.root, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stdin.end(JSON.stringify({ session_id: o.sid ?? SID, hook_event_name: 'UserPromptSubmit', cwd: o.cwd ?? main }));
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));
    if (!o.killed) assert.strictEqual(code, 0, 'the hook always exits 0');
    return stdout;
  };
  r.close = () => new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => { fs.rmSync(fx.root, { recursive: true, force: true }); resolve(); });
  });
  return r;
}

async function ok(name: string, fn: (r: Rig) => Promise<void>, opts: Parameters<typeof rig>[0] = {}): Promise<boolean> {
  const r = await rig(opts);
  try { await fn(r); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
  finally { await r.close(); }
}

const has = (out: string, part: string) => assert.ok(out.includes(part), `missing ${JSON.stringify(part)} in:\n${out}`);
const lacks = (out: string, part: string) => assert.ok(!out.includes(part), `unexpected ${JSON.stringify(part)} in:\n${out}`);

const ASKED = 'MERGED PR: CLEANUP OFFER';
const INSIDE = 'MERGED PR: THIS SESSION IS IN THE WORKTREE';
const printsAsked = (out: string) => assert.ok(out.startsWith(ASKED), `expected the question, got:\n${out}`);

async function silent(r: Rig, opts: RunOpts = {}): Promise<void> {
  assert.strictEqual(await r.run(opts), '');
  assert.ok(!fs.existsSync(r.marker), 'a silent run must leave no marker, so the offer can still come');
}

/** The command line of the text: the one that starts with `cd `. */
const command = (out: string): string => out.split('\n').find(l => l.startsWith('cd ')) ?? assert.fail(`no command in:\n${out}`);

/** The text with this run's paths, which depend on where the checkout and the tmpdir are, swapped for paths of an ordinary length. */
const atOrdinaryPaths = (r: Rig, out: string): string => {
  const main = '/Users/someone/Documents/projects/claude-agents-dashboard';
  return out.split(GIT_SYNC).join(`${main}/plugin/skills/git-sync/tools/git-sync.mjs`)
    .split(r.wt).join(`${main}/.worktrees/some-feature-name`).split(r.main).join(main);
};

/** What both texts must say. */
const BOTH = ['First do what the user asked', 'Do not ask if this message carries on work on that branch', 'silence means keep', 'Never archive'];

function autopilot(r: Rig, status: string): void {
  const dir = path.join(path.dirname(r.claude), '.claude', 'autopilot');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SID}.json`), JSON.stringify({ status }));
}

/** Silent cases: one change each against the printing base case. */
const SILENT: [string, (r: Rig) => RunOpts | void][] = [
  ['the routine marker is set', () => ({ env: { CLAUDE_DASHBOARD_ROUTINE: 'x' } })],
  ['an orchestrator run started the session', () => ({ env: { BM_ORCH_RUN: 'x' } })],
  ['the routine marker of an older wrapper is set', () => ({ env: { CLAUDE_DASHBOARD_SCHEDULE: 'x' } })],
  ['the hook runs outside Claude Code', () => ({ env: { CLAUDECODE: undefined } })],
  ['an autopilot run is in progress', r => autopilot(r, 'running')],
  ['the entrypoint is sdk-cli, even for a handed-over session', () => ({ env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', CLAUDE_DASHBOARD_HANDOVER: SID } })],
  ['there is no place to type', () => ({ env: { CLAUDE_CODE_ENTRYPOINT: undefined } })],
  ['the PR is open', r => { r.reply = prReply({ state: 'open', endedAt: null }); }],
  ['the PR was closed without a merge', r => { r.reply = prReply({ state: 'closed' }); }],
  ['the session has no PR', r => { r.reply = { id: SID, pr: null }; }],
  ['gh could not be read', r => { r.reply = { id: SID, pr: { url: URL_1, number: 7, live: null, unavailable: 'gh' } }; }],
  ['the server is down', () => ({ env: { CLAUDE_DASHBOARD_URL: 'http://127.0.0.1:1' } })],
  ['the answer takes more than 3 s', r => { r.delayMs = 4500; }],
  ['the answer is no JSON', r => { r.reply = '{ nope'; }],
  ['the merge time does not parse', r => { r.reply = prReply({ endedAt: 'yesterday' }); }],
  ['the branch is gone', r => { r.reply = prReply({ head: 'feat/other' }); }],
  ['the last commit is one second newer than the merge', r => { r.fx.commit(r.wt, 'late', { 'b.txt': 'b' }, MERGED_SEC + 1); }],
  ['the worktree has an uncommitted change', r => { fs.writeFileSync(path.join(r.wt, 'a.txt'), 'changed'); }],
  ['the worktree has an untracked file, with status.showUntrackedFiles=no', r => {
    r.fx.git(r.main, ['config', 'status.showUntrackedFiles', 'no']);
    fs.writeFileSync(path.join(r.wt, 'new.txt'), 'x');
  }],
  ['the branch is checked out in the main checkout', r => {
    r.fx.git(r.main, ['worktree', 'remove', r.wt]);
    r.fx.git(r.main, ['checkout', '-q', BRANCH]);
  }],
  ['the cwd is no git repo', r => ({ cwd: path.join(r.fx.root, 'home') })],
  ['the session id is no plain token', () => ({ sid: '../x' })]
];

export async function run(): Promise<number> {
  console.log('\n=== merged-offer-hook.sh ===\n');
  let p = 0, f = 0;
  const count = (passed: boolean) => { if (passed) p++; else f++; };

  const missing = missingTools(['jq', 'curl', 'git']);
  if (missing.length > 0) return failMissingTools(missing, 'the hook exits before deciding without them');

  count(await ok('all conditions hold: the question names the PR, branch, worktree, both options and the command, and the marker holds the URL', async r => {
    const out = await r.run();
    printsAsked(out);
    for (const part of [...BOTH, URL_1, '#7', BRANCH, r.wt, '"Remove them"', '"Keep them"', 'AskUserQuestion', 'kept.detail', 'recovery', 'leave it', 'git branch -D']) has(out, part);
    assert.strictEqual(command(out), `cd '${r.main}' && node '${GIT_SYNC}' finish '${BRANCH}'`);
    assert.ok(atOrdinaryPaths(r, out).length < 1200, `too long: ${atOrdinaryPaths(r, out).length} characters`);
    assert.strictEqual(fs.readFileSync(r.marker, 'utf8'), `${URL_1}\n`);
    assert.deepStrictEqual(r.requests, [`/api/sessions/${SID}/pr`]);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(r.marker)), [SID], 'no temporary file left behind');
  }));

  for (const [why, arrange] of SILENT) {
    count(await ok(`silent, and no marker: ${why}`, async r => { await silent(r, arrange(r) ?? {}); }));
  }

  // The parent stands for the session's own process. Its entrypoint stays `claude-desktop`, as a `claude -p` started from a desktop session inherits it.
  for (const flag of ['-p', '--print']) {
    count(await ok(`silent, and no marker: the session's process was started with ${flag}`, async r => {
      await silent(r, { parentCwd: r.main, parentArgs: [flag, 'do the thing'] });
    }));
  }

  count(await ok('prints for the desktop app\'s process, and for arguments that only contain the letters of those flags', async r => {
    printsAsked(await r.run({ parentCwd: r.main, parentArgs: ['--args-from-env', '--permission-mode', 'a-p', '--print-width'] }));
  }));

  count(await ok('arguments that cannot be read do not make the session headless', async r => {
    // A `ps` that fails for the arguments only, so the walk up the processes still works.
    const bin = path.join(r.fx.root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\ncase "$*" in *args=*) exit 1 ;; esac\nexec /bin/ps "$@"\n', { mode: 0o755 });
    printsAsked(await r.run({ parentCwd: r.main, parentArgs: ['-p'], env: { PATH: `${bin}:${process.env.PATH}` } }));
  }));

  count(await ok('a kill during the pruning comes after the text is out, so the marker is never spent on nothing', async r => {
    // A `find` that ends the hook, its parent, while the hook waits for it.
    const bin = path.join(r.fx.root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'find'), '#!/bin/sh\nsleep 0.2\nkill -TERM "$PPID"\n', { mode: 0o755 });
    printsAsked(await r.run({ env: { PATH: `${bin}:${process.env.PATH}` }, killed: true }));
    assert.strictEqual(fs.readFileSync(r.marker, 'utf8'), `${URL_1}\n`);
  }));

  count(await ok('prints after an autopilot run that is done', async r => { autopilot(r, 'done'); printsAsked(await r.run()); }));

  count(await ok('prints for a commit made in the second of the merge', async r => {
    r.fx.commit(r.wt, 'same', { 'b.txt': 'b' }, MERGED_SEC);
    printsAsked(await r.run());
  }));

  count(await ok('prints for a merge time with milliseconds', async r => {
    r.reply = prReply({ endedAt: '2026-07-01T12:00:00.500Z' });
    printsAsked(await r.run());
  }));

  count(await ok('prints from a cwd inside the worktree of another process, naming the main checkout in the command', async r => {
    const out = await r.run({ cwd: r.wt, parentCwd: r.main });
    printsAsked(out);
    has(command(out), `cd '${r.main}' && `);
  }));

  count(await ok('a branch without a worktree is offered alone', async r => {
    const out = await r.run();
    printsAsked(out);
    has(out, BRANCH);
    lacks(out, r.wt);
    lacks(out, 'Worktree:');
  }, { worktree: false }));

  count(await ok('prints when reached through a symlink', async r => {
    const link = path.join(r.claude, 'merged-offer.sh');
    fs.symlinkSync(HOOK, link);
    const out = await r.run({ script: link });
    printsAsked(out);
    has(command(out), `node '${GIT_SYNC}' `);
  }));

  count(await ok('silent without git-sync.mjs beside its real path, printed once it is there', async r => {
    const scripts = path.join(r.fx.root, 'copy', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    for (const name of ['merged-offer-hook.sh', 'hook-common.sh']) fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(scripts, name));
    const script = path.join(scripts, 'merged-offer-hook.sh');
    await silent(r, { script });
    const tool = path.join(r.fx.root, 'copy', 'plugin', 'skills', 'git-sync', 'tools', 'git-sync.mjs');
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.writeFileSync(tool, '');
    printsAsked(await r.run({ script }));
  }));

  count(await ok('the same PR is offered once: the next prompt is silent and renews the marker; a new PR is offered again', async r => {
    printsAsked(await r.run());
    const old = new Date(Date.now() - 50 * 86_400_000);
    fs.utimesSync(r.marker, old, old);
    assert.strictEqual(await r.run(), '');
    assert.ok(Date.now() - fs.statSync(r.marker).mtimeMs < 86_400_000, 'the marker was not touched');
    r.reply = prReply({ url: 'https://github.com/o/r/pull/8', number: 8 });
    has(await r.run(), 'https://github.com/o/r/pull/8');
    assert.strictEqual(fs.readFileSync(r.marker, 'utf8'), 'https://github.com/o/r/pull/8\n');
  }));

  count(await ok('a marker that cannot be written means nothing is printed', async r => {
    // A plain file where the folder should be, which stops root too, unlike chmod.
    fs.mkdirSync(path.join(r.claude, 'hooks'), { recursive: true });
    fs.writeFileSync(path.dirname(r.marker), '');
    assert.strictEqual(await r.run(), '');
  }));

  count(await ok('writing a marker prunes another session\'s 91-day-old one and keeps an 89-day-old one', async r => {
    const dir = path.dirname(r.marker);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, days] of [['gone', 91], ['stays', 89]] as const) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'u\n');
      const then = new Date(Date.now() - days * 86_400_000);
      fs.utimesSync(file, then, then);
    }
    printsAsked(await r.run());
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), [SID, 'stays']);
  }));

  count(await ok('with CLAUDE_CONFIG_DIR set the marker lands under it', async r => {
    const cfg = path.join(r.fx.root, 'cfg');
    printsAsked(await r.run({ env: { CLAUDE_CONFIG_DIR: cfg } }));
    assert.ok(fs.existsSync(path.join(cfg, 'hooks', '.merged-offer', SID)));
    assert.ok(!fs.existsSync(r.marker));
  }));

  count(await ok('a dirty worktree is asked about on the first prompt after it is clean', async r => {
    const file = path.join(r.wt, 'new.txt');
    fs.writeFileSync(file, 'x');
    await silent(r);
    fs.rmSync(file);
    printsAsked(await r.run());
  }));

  count(await ok('a process above the hook in the worktree: the folder stays, and ExitWorktree is named', async r => {
    const out = await r.run({ cwd: r.wt, parentCwd: r.wt });
    assert.ok(out.startsWith(INSIDE), `expected the inside text, got:\n${out}`);
    for (const part of [...BOTH, URL_1, BRANCH, r.wt, 'ExitWorktree', '"keep"', 'ask nothing', 'folder stays']) has(out, part);
    assert.strictEqual(command(out), `cd '${r.main}' && node '${GIT_SYNC}' finish '${BRANCH}'`);
    assert.ok(atOrdinaryPaths(r, out).length < 1200, `too long: ${atOrdinaryPaths(r, out).length} characters`);
    assert.strictEqual(fs.readFileSync(r.marker, 'utf8'), `${URL_1}\n`);
  }));

  count(await ok('a process in a folder below the worktree counts, found without /usr/sbin on PATH', async r => {
    const sub = path.join(r.wt, 'sub');
    fs.mkdirSync(sub);
    const dirs = (process.env.PATH ?? '').split(':').filter(d => !d.endsWith('/sbin'));
    const out = await r.run({ parentCwd: sub, env: { PATH: dirs.join(':') } });
    assert.ok(out.startsWith(INSIDE), `expected the inside text, got:\n${out}`);
  }));

  count(await ok('a worktree path outside ASCII is matched when the hook has no locale', async r => {
    const out = await r.run({ parentCwd: r.wt, env: { LANG: undefined, LC_ALL: undefined, LC_CTYPE: undefined } });
    assert.ok(out.startsWith(INSIDE), `expected the inside text, got:\n${out}`);
  }, { tree: 'feat č' }));

  count(await ok('a process in a sibling folder whose name starts the same does not count', async r => {
    const sibling = `${r.wt}-2`;
    fs.mkdirSync(sibling);
    printsAsked(await r.run({ parentCwd: sibling }));
  }));

  count(await ok('a shell in the worktree does not count when the process above it is in the main checkout', async r => {
    printsAsked(await r.run({ cwd: r.wt, parentCwd: r.main, shellCwd: r.wt }));
  }));

  count(await ok('working directories that cannot be read: the session cwd decides', async r => {
    // A `ps` that fails, first on PATH, leaves no ancestor to read.
    const bin = path.join(r.fx.root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const inside = await r.run({ cwd: r.wt, env });
    assert.ok(inside.startsWith(INSIDE), `expected the inside text, got:\n${inside}`);
    fs.rmSync(r.marker);
    printsAsked(await r.run({ cwd: r.main, env }));
  }));

  count(await ok('a branch with a command in its name and a repo path with a space reach node whole, and run nothing', async r => {
    const branch = 'feat/$(touch${IFS}x)';
    const out = await r.run();
    const bin = path.join(r.fx.root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\npwd -P\nprintf \'%s\\n\' "$@"\n', { mode: 0o755 });
    const shell = spawnSync('sh', ['-c', command(out)], { encoding: 'utf8', cwd: r.fx.root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.deepStrictEqual(shell.stdout.split('\n'), [r.main, GIT_SYNC, 'finish', branch, '']);
    for (const dir of [r.main, r.fx.root, r.wt]) assert.ok(!fs.existsSync(path.join(dir, 'x')), `${dir}/x was created`);
  }, { dir: 'my repo\'s', branch: 'feat/$(touch${IFS}x)' }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
