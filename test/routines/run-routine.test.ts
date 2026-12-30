/**
 * The routine wrapper, `plugin/lib/run-routine.mjs`, driven as launchd and cron drive it: a child process with an explicit environment (the keys
 * reconcile bakes, plus `FAKE_*` for the fake `claude`), `HOME` a tmpdir, and the run log read back from `~/.claude/routines/runs/<machine>.jsonl`.
 * Spec: docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md §The wrapper, §The run log.
 */
import assert from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NAME_RE } from '../../shared/routine-file.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const WRAPPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin', 'lib', 'run-routine.mjs');
const UUID_RE = /^[0-9a-f-]{36}$/;

// Records its argv (one per line), stdin and env, then prints FAKE_RESULT — the CLI's `--output-format json` result.
const FAKE_CLAUDE = [
  '#!/bin/bash',
  'printf "%s\\n" "$@" > "$FAKE_REC/argv"',
  'cat > "$FAKE_REC/stdin"',
  'env > "$FAKE_REC/env"',
  'printf "%s" "$FAKE_RESULT"',
  'exit "${FAKE_EXIT:-0}"',
  '',
].join('\n');

const OK_RESULT = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, num_turns: 4, result: 'done', session_id: 'x', total_cost_usd: 0.25,
  usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 50 },
  modelUsage: { 'claude-opus-4-5': { costUSD: 0.25 } },
});

interface Fx { home: string; dir: string; state: string; rec: string; claude: string }
const fixtures: string[] = [];

function setup(): Fx {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'run-routine-'));
  fixtures.push(home);
  const dir = path.join(home, 'claude-global', 'routines');
  const state = path.join(home, '.claude', 'routines');
  const rec = path.join(home, 'rec');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(rec);
  const claude = path.join(home, 'fake-claude');
  fs.writeFileSync(claude, FAKE_CLAUDE, { mode: 0o755 });
  return { home, dir, state, rec, claude };
}

function envFor(fx: Fx, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH, HOME: fx.home, CLAUDE_BIN: fx.claude, SPAWN_MAX_PERMISSION: 'auto', SYNC_PERMISSION_MODE: 'auto',
    ROUTINE_MACHINE: 'mac', ROUTINES_DIR: fx.dir, FAKE_REC: fx.rec, FAKE_RESULT: OK_RESULT, ...extra,
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env as NodeJS.ProcessEnv;
}

function writeJob(fx: Fx, name: string, fm: string[], body: string): void {
  fs.writeFileSync(path.join(fx.dir, `${name}.md`), ['---', ...fm, '---', body, ''].join('\n'));
}

function shellJob(fx: Fx, name: string, script: string, fm: string[] = []): void {
  writeJob(fx, name, ['cron: "0 22 * * *"', 'run: shell', ...fm], ['```bash', script, '```'].join('\n'));
}

function claudeJob(fx: Fx, name: string, fm: string[] = [], body = 'Do the thing.\nThen stop.'): void {
  writeJob(fx, name, ['cron: "0 22 * * *"', 'run: claude', ...fm], body);
}

function writePins(fx: Fx, pins: Array<{ dirName: string; name: string; path: string | null; listed: boolean }>): void {
  fs.mkdirSync(fx.state, { recursive: true });
  fs.writeFileSync(path.join(fx.state, 'pins.json'), JSON.stringify(pins));
}

function repo(fx: Fx, name: string): string {
  const p = path.join(fx.home, 'repos', name);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function wrap(fx: Fx, args: string[], extra: Record<string, string | undefined> = {}): { code: number | null; stderr: string; pid: number } {
  const r = spawnSync(process.execPath, [WRAPPER, ...args], { env: envFor(fx, extra), encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, stderr: r.stderr, pid: r.pid };
}

function log(fx: Fx, machine = 'mac'): any[] {
  const p = path.join(fx.state, 'runs', `${machine}.jsonl`);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

const kinds = (recs: any[]): string[] => recs.map((r) => r.kind);
const ofKind = (recs: any[], kind: string): any[] => recs.filter((r) => r.kind === kind);
const argvOf = (fx: Fx): string[] => fs.readFileSync(path.join(fx.rec, 'argv'), 'utf8').split('\n').filter((l) => l !== '');
const after = (argv: string[], flag: string): string | undefined => { const i = argv.indexOf(flag); return i === -1 ? undefined : argv[i + 1]; };

function bootId(): string | null {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim();
    }
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch { return null; }
}

function writeLock(fx: Fx, job: string, lock: Record<string, unknown>): void {
  fs.mkdirSync(path.join(fx.state, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(fx.state, 'locks', `${job}.lock`), JSON.stringify(lock));
}

/** A long-lived process whose command line reads `node -e … /x/run-routine.mjs <job>`, so the wrapper's command-line check sees a wrapper. */
function fakeWrapper(job: string): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)', '/x/run-routine.mjs', job], { stdio: 'ignore' });
}

/** Text of `n` characters that differ along the line, so a cut at the wrong place or end shows. */
const longLine = (n: number): string => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
/** What the log keeps of a one-line reason: 300 characters whole, a longer one as its first 299 and `…`. */
const LONG_REASONS: Array<[string, string]> = [[longLine(300), longLine(300)], [longLine(301), longLine(299) + '…']];

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A zombie answers kill(0) until reaped, so "gone" is polled briefly. */
async function gone(pid: number, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    const st = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    if (st === '' || st.startsWith('Z')) return true;
    await sleepMs(50);
  }
  return false;
}

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleepMs(25);
  }
}

/** Whether the pid in `file` is gone within 1 s; one still there is killed, so a failing case leaves no process behind. */
async function gonePid(file: string): Promise<boolean> {
  const pid = readPid(file);
  const dead = await gone(pid, 1000);
  if (!dead) try { process.kill(pid, 'SIGKILL'); } catch { /* went meanwhile */ }
  return dead;
}

function readPid(p: string): number { return Number(fs.readFileSync(p, 'utf8').trim()); }

export async function run(): Promise<number> {
  console.log('\n=== run-routine wrapper ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const kids: ChildProcess[] = [];

  tally(await test('shell `echo hi` → start (steps 1), step-start, step-end exit 0 ok tail "hi", end ok 1; exit 0', () => {
    const fx = setup();
    shellJob(fx, 'hello', 'echo hi');
    const r = wrap(fx, ['hello', '--trigger', 'manual']);
    assert.strictEqual(r.code, 0, r.stderr);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
    const [start, ss, se, end] = recs;
    assert.strictEqual(start.steps, 1);
    assert.strictEqual(start.job, 'hello');
    assert.strictEqual(start.machine, 'mac');
    assert.strictEqual(start.trigger, 'manual');
    assert.strictEqual(start.late, false);
    assert.ok(!('slot' in start), 'manual has no slot');
    assert.match(start.run, UUID_RE);
    assert.strictEqual(typeof start.pid, 'number');
    assert.ok(!Number.isNaN(Date.parse(start.at)));
    for (const rec of [ss, se, end]) assert.strictEqual(rec.run, start.run);
    assert.strictEqual(ss.step, 0);
    assert.strictEqual(ss.repo, null);
    assert.ok(!('session' in ss), 'shell step has no session');
    assert.strictEqual(se.exit, 0);
    assert.strictEqual(se.outcome, 'ok');
    assert.ok(se.tail.endsWith('hi'), `tail ${JSON.stringify(se.tail)}`);
    assert.strictEqual(typeof se.ms, 'number');
    assert.strictEqual(end.ok, 1);
    assert.strictEqual(end.failed, 0);
    assert.strictEqual(end.skipped, 0);
    assert.strictEqual(end.stopped, false);
    assert.ok(!('error' in end));
    assert.ok(!fs.existsSync(path.join(fx.state, 'locks', 'hello.lock')), 'lock released');
  }));

  tally(await test('shell `exit 3` → outcome failed, exit 3, end.failed 1; wrapper exits 1', () => {
    const fx = setup();
    shellJob(fx, 'boom', 'echo before\nexit 3');
    const r = wrap(fx, ['boom', '--trigger', 'manual']);
    assert.strictEqual(r.code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.strictEqual(se.exit, 3);
    assert.strictEqual(se.why, 'exit 3');
    assert.ok(se.tail.endsWith('before'));
    const end = ofKind(log(fx), 'end')[0];
    assert.strictEqual(end.failed, 1);
    assert.strictEqual(end.ok, 0);
  }));

  tally(await test('bash -e: a failing command mid-script stops the script', () => {
    const fx = setup();
    shellJob(fx, 'strict', 'echo one\nfalse\necho two');
    assert.strictEqual(wrap(fx, ['strict', '--trigger', 'manual']).code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.ok(!se.tail.includes('two'));
  }));

  tally(await test('tail keeps the last 20 lines of combined stdout+stderr', () => {
    const fx = setup();
    shellJob(fx, 'noisy', 'for i in $(seq 1 30); do echo "out $i"; done\necho "err last" >&2');
    assert.strictEqual(wrap(fx, ['noisy', '--trigger', 'manual']).code, 0);
    const lines = ofKind(log(fx), 'step-end')[0].tail.split('\n');
    assert.strictEqual(lines.length, 20);
    assert.strictEqual(lines[0], 'out 12');
    assert.strictEqual(lines[19], 'err last');
  }));

  tally(await test('no foreach: cwd defaults to $HOME; `cwd: ~/x` expands HOME', () => {
    const fx = setup();
    shellJob(fx, 'here', 'true');
    shellJob(fx, 'there', 'true', ['cwd: ~/proj']);
    fs.mkdirSync(path.join(fx.home, 'proj'));
    assert.strictEqual(wrap(fx, ['here', '--trigger', 'manual']).code, 0);
    assert.strictEqual(wrap(fx, ['there', '--trigger', 'manual']).code, 0);
    const cwds = ofKind(log(fx), 'step-start').map((r) => r.cwd);
    assert.deepStrictEqual(cwds, [fx.home, path.join(fx.home, 'proj')]);
  }));

  tally(await test('a cwd that does not exist fails the step, not the wrapper', () => {
    const fx = setup();
    shellJob(fx, 'nowhere', 'true', ['cwd: ~/missing']);
    assert.strictEqual(wrap(fx, ['nowhere', '--trigger', 'manual']).code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.match(se.why, /cwd/);
  }));

  tally(await test('foreach: pinned over 3 pins (one listed:false) → 3 step-starts with the pins\' cwds, the unlisted one skipped "pin unlisted"', () => {
    const fx = setup();
    const [a, b, c] = ['a', 'b', 'c'].map((n) => repo(fx, n));
    writePins(fx, [
      { dirName: '-r-a', name: 'a', path: a, listed: true },
      { dirName: '-r-b', name: 'b', path: b, listed: false },
      { dirName: '-r-c', name: 'c', path: c, listed: true },
    ]);
    shellJob(fx, 'fan', 'pwd', ['foreach: pinned']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 0);
    const recs = log(fx);
    assert.strictEqual(recs[0].steps, 3);
    const ss = ofKind(recs, 'step-start');
    assert.deepStrictEqual(ss.map((r) => [r.step, r.repo, r.cwd]), [[0, 'a', a], [1, 'b', b], [2, 'c', c]]);
    const se = ofKind(recs, 'step-end');
    assert.deepStrictEqual(se.map((r) => r.outcome), ['ok', 'skipped', 'ok']);
    assert.strictEqual(se[1].why, 'pin unlisted');
    assert.ok(se[0].tail.endsWith(path.basename(a)));
    const end = ofKind(recs, 'end')[0];
    assert.deepStrictEqual([end.ok, end.failed, end.skipped], [2, 0, 1]);
  }));

  tally(await test('a pin whose path is null is skipped "pin unlisted"', () => {
    const fx = setup();
    writePins(fx, [{ dirName: '-r-a', name: 'a', path: null, listed: true }]);
    shellJob(fx, 'fan', 'true', ['foreach: [a]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 0);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'skipped');
    assert.strictEqual(se.why, 'pin unlisted');
  }));

  tally(await test('foreach: [a] with no pins.json → start then end.error "no pins snapshot", no steps; exit 1', () => {
    const fx = setup();
    shellJob(fx, 'fan', 'true', ['foreach: [a]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 1);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'end']);
    assert.strictEqual(recs[0].steps, 0);
    assert.strictEqual(recs[1].error, 'no pins snapshot');
  }));

  for (const text of ['{', '', '{}', 'null', '"x"']) {
    tally(await test(`foreach: [a] with a pins.json that holds ${JSON.stringify(text)} → start then end.error "no pins snapshot", no steps; exit 1`, () => {
      const fx = setup();
      fs.mkdirSync(fx.state, { recursive: true });
      fs.writeFileSync(path.join(fx.state, 'pins.json'), text);
      shellJob(fx, 'fan', 'true', ['foreach: [a]']);
      const r = wrap(fx, ['fan', '--trigger', 'manual']);
      assert.strictEqual(r.code, 1, r.stderr);
      const recs = log(fx);
      assert.deepStrictEqual(kinds(recs), ['start', 'end']);
      assert.strictEqual(recs[0].steps, 0);
      assert.strictEqual(recs[1].error, 'no pins snapshot');
    }));
  }

  tally(await test('--only b on a 3-pin job → one step, b', () => {
    const fx = setup();
    writePins(fx, ['a', 'b', 'c'].map((n) => ({ dirName: `-r-${n}`, name: n, path: repo(fx, n), listed: true })));
    shellJob(fx, 'fan', 'true', ['foreach: pinned']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual', '--only', 'b']).code, 0);
    const recs = log(fx);
    assert.strictEqual(recs[0].steps, 1);
    assert.deepStrictEqual(ofKind(recs, 'step-start').map((r) => r.repo), ['b']);
  }));

  tally(await test('--only takes several names, and a repeated --only adds to them', () => {
    const fx = setup();
    writePins(fx, ['a', 'b', 'c'].map((n) => ({ dirName: `-r-${n}`, name: n, path: repo(fx, n), listed: true })));
    shellJob(fx, 'fan', 'true', ['foreach: [a, b, c]']);
    assert.strictEqual(wrap(fx, ['fan', '--only', 'a', 'c', '--trigger', 'manual']).code, 0);
    assert.strictEqual(wrap(fx, ['fan', '--only', 'b', '--only', 'c', '--trigger', 'manual']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => r.repo), ['a', 'c', 'b', 'c']);
  }));

  /** Two listed pins named api, plus web, in a `foreach: pinned` shell job. Returns the two api paths. */
  const twoApis = (fx: Fx, foreach = 'pinned'): { a: string; b: string } => {
    const [a, b] = [repo(fx, 'work/api'), repo(fx, 'oss/api')];
    writePins(fx, [
      { dirName: '-w-api', name: 'api', path: a, listed: true }, { dirName: '-o-api', name: 'api', path: b, listed: true },
      { dirName: '-w-web', name: 'web', path: repo(fx, 'work/web'), listed: true },
    ]);
    shellJob(fx, 'fan', 'true', [`foreach: ${foreach}`]);
    return { a, b };
  };
  const refusedOnly = (fx: Fx, job: string, only: string[], error: string): void => {
    assert.strictEqual(wrap(fx, [job, '--trigger', 'manual', '--only', ...only]).code, 1);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'end']);
    assert.strictEqual(recs[0].steps, 0);
    assert.strictEqual(recs[1].error, error);
  };

  tally(await test('--only <dirName> with two pins named api → one step, in that repo alone (#852)', () => {
    const fx = setup();
    const { b } = twoApis(fx);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual', '--only', '-o-api']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => [r.repo, r.cwd]), [['api', b]]);
  }));

  tally(await test('--only api with two pins named api → no step, end.error "ambiguous pin api", exit 1; also when the file lists both dirNames', () => {
    for (const foreach of ['pinned', '[-w-api, -o-api]']) {
      const fx = setup();
      twoApis(fx, foreach);
      refusedOnly(fx, 'fan', ['web', 'api'].slice(foreach === 'pinned' ? 0 : 1), 'ambiguous pin api');
    }
  }));

  tally(await test('--only api where the file lists the shared name beside one dirName → "ambiguous pin api"; the dirName still runs its repo (#852)', () => {
    for (const foreach of ['[api, -o-api]', '[-o-api, api]']) {
      const fx = setup();
      twoApis(fx, foreach);
      refusedOnly(fx, 'fan', ['api'], 'ambiguous pin api');
    }
    const fx = setup();
    const { b } = twoApis(fx, '[api, -o-api]');
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual', '--only', '-o-api']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => r.cwd), [b]);
  }));

  tally(await test('--only api where one candidate is named api → runs it: the file lists one dirName, or the twin is unlisted', () => {
    const fx = setup();
    const { b } = twoApis(fx, '[-o-api, web]');
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual', '--only', 'api']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => r.cwd), [b]);
    const two = setup();
    const on = repo(two, 'on/api');
    writePins(two, [{ dirName: '-x-api', name: 'api', path: repo(two, 'off/api'), listed: false }, { dirName: '-y-api', name: 'api', path: on, listed: true }]);
    shellJob(two, 'fan', 'true', ['foreach: pinned']);
    assert.strictEqual(wrap(two, ['fan', '--trigger', 'manual', '--only', 'api']).code, 0);
    assert.deepStrictEqual(ofKind(log(two), 'step-start').map((r) => r.cwd), [on]);
  }));

  tally(await test('--only ghost → no step, end.error "no pin ghost in this job", exit 1, also beside a pin that matches', () => {
    for (const only of [['ghost'], ['web', 'ghost']]) {
      const fx = setup();
      twoApis(fx);
      refusedOnly(fx, 'fan', only, 'no pin ghost in this job');
    }
  }));

  tally(await test('--only api on a job without foreach → no step, end.error "no pin api in this job", exit 1', () => {
    const fx = setup();
    twoApis(fx);
    shellJob(fx, 'single', 'true', ['cwd: ~']);
    refusedOnly(fx, 'single', ['api'], 'no pin api in this job');
  }));

  tally(await test('two listed pins named lookout, foreach: [lookout] → start then end.error "ambiguous pin lookout", no steps; exit 1', () => {
    const fx = setup();
    writePins(fx, [
      { dirName: '-Users-me-a-lookout', name: 'lookout', path: repo(fx, 'a/lookout'), listed: true },
      { dirName: '-Users-me-b-lookout', name: 'lookout', path: repo(fx, 'b/lookout'), listed: true },
    ]);
    shellJob(fx, 'fan', 'true', ['foreach: [lookout]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 1);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'end']);
    assert.strictEqual(recs[1].error, 'ambiguous pin lookout');
  }));

  tally(await test('mirror: the same two pins, foreach naming one dirName → one step in that pin\'s path', () => {
    const fx = setup();
    const b = repo(fx, 'b/lookout');
    writePins(fx, [
      { dirName: '-Users-me-a-lookout', name: 'lookout', path: repo(fx, 'a/lookout'), listed: true },
      { dirName: '-Users-me-b-lookout', name: 'lookout', path: b, listed: true },
    ]);
    shellJob(fx, 'fan', 'true', ['foreach: [-Users-me-b-lookout]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => [r.repo, r.cwd]), [['lookout', b]]);
    assert.deepStrictEqual(ofKind(log(fx), 'step-end').map((r) => r.outcome), ['ok']);
  }));

  tally(await test('a second, unlisted pin of the same name does not make it ambiguous', () => {
    const fx = setup();
    const a = repo(fx, 'a/lookout');
    writePins(fx, [
      { dirName: '-Users-me-a-lookout', name: 'lookout', path: a, listed: true },
      { dirName: '-Users-me-b-lookout', name: 'lookout', path: repo(fx, 'b/lookout'), listed: false },
    ]);
    shellJob(fx, 'fan', 'true', ['foreach: [lookout]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 0);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((r) => r.cwd), [a]);
    assert.deepStrictEqual(ofKind(log(fx), 'step-end').map((r) => r.outcome), ['ok']);
  }));

  tally(await test('foreach: [ghost] with no such pin → step-start for it, then step-end skipped "not pinned"; exit 0', () => {
    const fx = setup();
    writePins(fx, [{ dirName: '-r-a', name: 'a', path: repo(fx, 'a'), listed: true }]);
    shellJob(fx, 'fan', 'true', ['foreach: [ghost]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 0);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
    assert.strictEqual(recs[1].repo, 'ghost');
    assert.strictEqual(recs[1].cwd, null);
    assert.strictEqual(recs[2].outcome, 'skipped');
    assert.strictEqual(recs[2].why, 'not pinned');
    assert.strictEqual(recs[3].skipped, 1);
  }));

  tally(await test('a held lock with a live pid running `run-routine.mjs <job>` → refused why running heldBy, exit 75, log otherwise unchanged', async () => {
    const fx = setup();
    shellJob(fx, 'held', 'echo ran');
    const kid = fakeWrapper('held');
    kids.push(kid);
    await waitFor(() => spawnSync('ps', ['-o', 'command=', '-p', String(kid.pid)], { encoding: 'utf8' }).stdout.includes('run-routine.mjs'));
    writeLock(fx, 'held', { pid: kid.pid, bootId: bootId(), job: 'held' });
    const r = wrap(fx, ['held', '--trigger', 'schedule']);
    assert.strictEqual(r.code, 75);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['refused']);
    assert.deepStrictEqual([recs[0].why, recs[0].heldBy, recs[0].job, recs[0].trigger], ['running', kid.pid, 'held', 'schedule']);
    assert.strictEqual(recs[0].pid, r.pid, 'the refusing wrapper names itself, so Run now can tell its own child\'s refusal from another\'s');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(fx.state, 'locks', 'held.lock'), 'utf8')).pid, kid.pid, 'lock left alone');
    kid.kill('SIGKILL');
  }));

  tally(await test('a live wrapper whose lock holds the old all-digits boot id still holds it → exit 75 (#853)', async () => {
    const fx = setup();
    shellJob(fx, 'held', 'echo hi');
    const kid = fakeWrapper('held');
    kids.push(kid);
    await sleepMs(150);
    writeLock(fx, 'held', { pid: kid.pid, bootId: '1733000000', job: 'held' });
    assert.strictEqual(wrap(fx, ['held', '--trigger', 'manual']).code, 75);
    assert.strictEqual(log(fx)[0].heldBy, kid.pid);
    kid.kill('SIGKILL');
  }));

  tally(await test('a live run whose command line `ps` cannot read keeps its lock: a second wrapper exits 75, refused `running`, the lock untouched (#944)', async () => {
    const fx = setup();
    shellJob(fx, 'long', 'echo up > "$FAKE_REC/up"\nsleep 10');
    const kid = spawn(process.execPath, [WRAPPER, 'long', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    await waitFor(() => fs.existsSync(path.join(fx.rec, 'up')));
    const bin = path.join(fx.home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const lock = path.join(fx.state, 'locks', 'long.lock');
    const before = [fs.readFileSync(lock, 'utf8'), fs.statSync(lock).ino];
    const second = wrap(fx, ['long', '--trigger', 'schedule'], { PATH: `${bin}:${process.env.PATH}` });
    const now = [fs.readFileSync(lock, 'utf8'), fs.statSync(lock).ino];
    kid.kill('SIGTERM');
    assert.strictEqual(await exited, 143);
    assert.strictEqual(second.code, 75, second.stderr);
    assert.deepStrictEqual(ofKind(log(fx), 'refused').map((r) => [r.why, r.heldBy, r.pid]), [['running', kid.pid, second.pid]]);
    assert.deepStrictEqual(now, before);
  }));

  tally(await test('token match: a live `run-routine.mjs git-sync-all` does not hold the git-sync lock — taken over', async () => {
    const fx = setup();
    shellJob(fx, 'git-sync', 'echo ran');
    const kid = fakeWrapper('git-sync-all');
    kids.push(kid);
    await waitFor(() => spawnSync('ps', ['-o', 'command=', '-p', String(kid.pid)], { encoding: 'utf8' }).stdout.includes('run-routine.mjs'));
    writeLock(fx, 'git-sync', { pid: kid.pid, bootId: bootId(), job: 'git-sync' });
    assert.strictEqual(wrap(fx, ['git-sync', '--trigger', 'manual']).code, 0);
    assert.deepStrictEqual(kinds(log(fx)), ['start', 'step-start', 'step-end', 'end']);
    kid.kill('SIGKILL');
  }));

  tally(await test('a lock with a dead pid, a live non-wrapper pid, or another boot id is stale and taken over', async () => {
    const fx = setup();
    shellJob(fx, 'stale', 'true');
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    writeLock(fx, 'stale', { pid: Number(dead), bootId: bootId(), job: 'stale' });
    assert.strictEqual(wrap(fx, ['stale', '--trigger', 'manual']).code, 0);
    writeLock(fx, 'stale', { pid: process.pid, bootId: bootId(), job: 'stale' });
    assert.strictEqual(wrap(fx, ['stale', '--trigger', 'manual']).code, 0);
    const kid = fakeWrapper('stale');
    kids.push(kid);
    await waitFor(() => spawnSync('ps', ['-o', 'command=', '-p', String(kid.pid)], { encoding: 'utf8' }).stdout.includes('run-routine.mjs'));
    writeLock(fx, 'stale', { pid: kid.pid, bootId: 'another-boot', job: 'stale' });
    assert.strictEqual(wrap(fx, ['stale', '--trigger', 'manual']).code, 0);
    kid.kill('SIGKILL');
    assert.strictEqual(ofKind(log(fx), 'end').length, 3);
    assert.strictEqual(ofKind(log(fx), 'refused').length, 0);
    assert.ok(!fs.existsSync(path.join(fx.state, 'locks', 'stale.lock')));
  }));

  tally(await test('a lock file whose text is empty, cut off or `null` is stale: each run takes it over and leaves the locks folder empty', () => {
    const locks = (fx: Fx): string => path.join(fx.state, 'locks');
    for (const text of ['', '{"pid": 5', 'null']) {
      const what = `lock text ${JSON.stringify(text)}`;
      const fx = setup();
      shellJob(fx, 'torn', 'true');
      fs.mkdirSync(locks(fx), { recursive: true });
      fs.writeFileSync(path.join(locks(fx), 'torn.lock'), text);
      const r = wrap(fx, ['torn', '--trigger', 'manual']);
      assert.strictEqual(r.code, 0, `${what}: ${r.stderr}`);
      assert.deepStrictEqual(kinds(log(fx)), ['start', 'step-start', 'step-end', 'end'], what);
      assert.deepStrictEqual(fs.readdirSync(locks(fx)), [], what);
    }
  }));

  tally(await test('the lock holds { pid, bootId, job } while the step runs', async () => {
    const fx = setup();
    shellJob(fx, 'peek', 'cat "$HOME/.claude/routines/locks/peek.lock"');
    assert.strictEqual(wrap(fx, ['peek', '--trigger', 'manual']).code, 0);
    const recs = log(fx);
    const lock = JSON.parse(ofKind(recs, 'step-end')[0].tail);
    assert.deepStrictEqual(lock, { pid: recs[0].pid, bootId: bootId(), job: 'peek' });
  }));

  // A directory in the file's place, not a file without permission: root reads the latter.
  const jobIsDir = (fx: Fx): void => { fs.mkdirSync(path.join(fx.dir, 'job.md')); };
  // The refusal matrix: each a `refused` record, no `start`, exit 0.
  const refusals: Array<[string, 'schedule' | 'manual', (fx: Fx) => void, string | RegExp]> = [
    ['file deleted', 'schedule', () => {}, 'file gone'],
    ['unreadable file', 'schedule', jobIsDir, 'invalid: 0: EISDIR'],
    ['invalid file', 'schedule', (fx) => writeJob(fx, 'job', ['cron: "0 22 * * *"', 'run: bogus'], 'x'), 'invalid: 3: run must be shell or claude'],
    ['disabled', 'schedule', (fx) => shellJob(fx, 'job', 'true', ['enabled: false']), 'disabled'],
    ['file deleted', 'manual', () => {}, 'file gone'],
    ['unreadable file', 'manual', jobIsDir, 'invalid: 0: EISDIR'],
    ['invalid file', 'manual', (fx) => writeJob(fx, 'job', ['cron: "0 22 * * *"', 'run: bogus'], 'x'), 'invalid: 3: run must be shell or claude'],
  ];
  for (const [what, trigger, make, why] of refusals) {
    tally(await test(`${trigger} + ${what} → refused why "${why}", no start, exit 0`, () => {
      const fx = setup();
      make(fx);
      const r = wrap(fx, ['job', '--trigger', trigger]);
      assert.strictEqual(r.code, 0, r.stderr);
      const recs = log(fx);
      assert.deepStrictEqual(kinds(recs), ['refused']);
      assert.strictEqual(recs[0].job, 'job');
      assert.strictEqual(recs[0].trigger, trigger);
      assert.strictEqual(recs[0].why, why);
      assert.ok(!('heldBy' in recs[0]));
    }));
  }

  tally(await test('no --trigger means schedule (launchd passes only the job name): a disabled file is refused', () => {
    const fx = setup();
    shellJob(fx, 'job', 'true', ['enabled: false']);
    assert.strictEqual(wrap(fx, ['job']).code, 0);
    assert.deepStrictEqual(log(fx).map((r) => [r.kind, r.trigger, r.why]), [['refused', 'schedule', 'disabled']]);
  }));

  tally(await test('manual + disabled → runs (Run now on a paused job)', () => {
    const fx = setup();
    shellJob(fx, 'job', 'echo paused-but-ran', ['enabled: false']);
    assert.strictEqual(wrap(fx, ['job', '--trigger', 'manual']).code, 0);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
    assert.ok(recs[2].tail.endsWith('paused-but-ran'));
  }));

  tally(await test('claude job: argv, session id, env marker and stdin as specified; step-end carries the result\'s numbers', () => {
    const fx = setup();
    claudeJob(fx, 'think', ['permission-mode: acceptEdits', 'max-turns: 60']);
    const r = wrap(fx, ['think', '--trigger', 'manual']);
    assert.strictEqual(r.code, 0, r.stderr);
    const argv = argvOf(fx);
    assert.ok(argv.includes('-p'), argv.join(' '));
    assert.strictEqual(after(argv, '--output-format'), 'json');
    const session = after(argv, '--session-id')!;
    assert.match(session, UUID_RE);
    const at = new Date(ofKind(log(fx), 'start')[0].at);
    const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    assert.strictEqual(after(argv, '--name'), `think · ${hhmm}`, 'job name and the run\'s local start time');
    assert.strictEqual(after(argv, '--permission-mode'), 'acceptEdits');
    assert.strictEqual(after(argv, '--disallowed-tools'), 'AskUserQuestion');
    assert.strictEqual(after(argv, '--max-turns'), '60');
    assert.ok(!argv.includes('--model') && !argv.includes('--effort') && !argv.includes('--allowed-tools'), 'absent keys are not passed');
    const env = fs.readFileSync(path.join(fx.rec, 'env'), 'utf8').split('\n');
    assert.ok(env.includes('CLAUDE_DASHBOARD_ROUTINE=think'));
    assert.strictEqual(fs.readFileSync(path.join(fx.rec, 'stdin'), 'utf8'), 'Do the thing.\nThen stop.');
    const recs = log(fx);
    const ss = ofKind(recs, 'step-start')[0];
    assert.strictEqual(ss.session, session);
    const se = ofKind(recs, 'step-end')[0];
    assert.strictEqual(se.outcome, 'ok');
    assert.strictEqual(se.exit, 0);
    assert.deepStrictEqual([se.cost, se.tokensIn, se.tokensOut, se.turns, se.model], [0.25, 150, 50, 4, 'claude-opus-4-5']);
  }));

  tally(await test('claude job: model, effort and allowed-tools pass through', () => {
    const fx = setup();
    claudeJob(fx, 'think', ['model: opus', 'effort: medium', 'allowed-tools: [Bash, Read]']);
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, 0);
    const argv = argvOf(fx);
    assert.strictEqual(after(argv, '--model'), 'opus');
    assert.strictEqual(after(argv, '--effort'), 'medium');
    assert.strictEqual(after(argv, '--allowed-tools'), 'Bash,Read');
  }));

  tally(await test('no permission-mode + SYNC_PERMISSION_MODE=acceptEdits → --permission-mode acceptEdits', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { SYNC_PERMISSION_MODE: 'acceptEdits' }).code, 0);
    assert.strictEqual(after(argvOf(fx), '--permission-mode'), 'acceptEdits');
  }));

  tally(await test('permission-mode: auto + SPAWN_MAX_PERMISSION=plan → --permission-mode plan (clamped)', () => {
    const fx = setup();
    claudeJob(fx, 'think', ['permission-mode: auto']);
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { SPAWN_MAX_PERMISSION: 'plan' }).code, 0);
    assert.strictEqual(after(argvOf(fx), '--permission-mode'), 'plan');
  }));

  tally(await test('a baked SYNC_PERMISSION_MODE=bypassPermissions is never passed — clamped to auto at most', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { SYNC_PERMISSION_MODE: 'bypassPermissions', SPAWN_MAX_PERMISSION: 'bypassPermissions' }).code, 0);
    assert.strictEqual(after(argvOf(fx), '--permission-mode'), 'auto');
  }));

  tally(await test('fake result is_error: true → outcome failed, why from the result; exit 1', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    const bad = JSON.stringify({ ...JSON.parse(OK_RESULT), is_error: true, subtype: 'error_max_turns', result: 'ran out of turns' });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT: bad }).code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.strictEqual(se.why, 'ran out of turns');
    assert.strictEqual(ofKind(log(fx), 'end')[0].failed, 1);
  }));

  for (const [text, why] of LONG_REASONS) {
    tally(await test(`an is_error result of ${text.length} characters → why ${why === text ? 'whole' : 'its first 299 and …'}`, () => {
      const fx = setup();
      claudeJob(fx, 'think');
      const bad = JSON.stringify({ ...JSON.parse(OK_RESULT), is_error: true, result: text });
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT: bad }).code, 1);
      const se = ofKind(log(fx), 'step-end')[0];
      assert.strictEqual(se.outcome, 'failed');
      assert.strictEqual(se.why, why);
    }));
  }

  // #1008: `is_error: false` alone read ok, so a session cut off at its turn limit, or a CLI that failed after it printed its result, counted as done.
  for (const [subtype, result, exit, why] of [
    ['success', 'done', 0, undefined],
    [undefined, 'done', 0, undefined],
    ['error_max_turns', undefined, 1, 'error_max_turns'],
    ['error_max_turns', undefined, 0, 'error_max_turns'],
    ['error_during_execution', 'ran out', 1, 'ran out'],
    ['success', 'done', 3, 'exit 3'],
  ] as Array<[string | undefined, string | undefined, number, string | undefined]>) {
    const outcome = why === undefined ? 'ok' : 'failed';
    tally(await test(`is_error: false, subtype ${subtype ?? 'absent'}, result ${result ?? 'absent'}, exit ${exit} → ${outcome}${why ? `, why "${why}"` : ''}`, () => {
      const fx = setup();
      claudeJob(fx, 'think');
      // An undefined key is left out of the JSON.
      const FAKE_RESULT = JSON.stringify({ ...JSON.parse(OK_RESULT), subtype, result });
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT, FAKE_EXIT: String(exit) }).code, why === undefined ? 0 : 1);
      const recs = log(fx);
      const se = ofKind(recs, 'step-end')[0];
      assert.deepStrictEqual([se.outcome, se.why, se.exit], [outcome, why, exit]);
      assert.deepStrictEqual([se.cost, se.tokensIn, se.tokensOut, se.turns, se.model], [0.25, 150, 50, 4, 'claude-opus-4-5']);
      assert.strictEqual(ofKind(recs, 'end')[0].failed, why === undefined ? 0 : 1);
    }));
  }

  tally(await test('a success result from a CLI that then failed: why is the line in ROUTINE_INCOMPLETE_FILE, else the signal that ended it (#1008)', () => {
    for (const [line, exit, why] of [
      ['echo "main not synced" > "$ROUTINE_INCOMPLETE_FILE"; exit 1', 1, 'main not synced'],
      ['kill -KILL $$', null, 'signal SIGKILL'],
    ] as Array<[string, number | null, string]>) {
      const fx = setup();
      claudeJob(fx, 'think');
      fs.writeFileSync(fx.claude, `#!/bin/bash\ncat > /dev/null\nprintf "%s" "$FAKE_RESULT"\n${line}\n`, { mode: 0o755 });
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, 1, line);
      const se = ofKind(log(fx), 'step-end')[0];
      assert.deepStrictEqual([se.outcome, se.why, se.exit, se.cost], ['failed', why, exit, 0.25], line);
    }
  }));

  // #1008: each pipe read was decoded alone, so a character whose bytes came in two reads was logged as U+FFFD. The sleep makes them two reads.
  for (const [what, script, tail] of [
    ['stdout', 'printf "\\342\\234"; sleep 0.3; printf "\\223 done\\n"', '✓ done'],
    ['stderr', '{ printf "\\342\\234"; sleep 0.3; printf "\\223 done\\n"; } >&2', '✓ done'],
    ['stdout with stderr between its halves', 'printf "\\342\\234"; sleep 0.3; printf "x" >&2; sleep 0.3; printf "\\223 done\\n"', 'x✓ done'],
  ]) {
    tally(await test(`a character split across two reads of ${what} is whole in a shell step's tail`, () => {
      const fx = setup();
      shellJob(fx, 'split', script);
      assert.strictEqual(wrap(fx, ['split', '--trigger', 'manual']).code, 0);
      assert.strictEqual(ofKind(log(fx), 'step-end')[0].tail, tail);
    }));
  }

  tally(await test('a character split across two reads of stderr is whole in the why of a claude step that printed no JSON', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    fs.writeFileSync(fx.claude, '#!/bin/bash\ncat > /dev/null\n{ printf "\\303"; sleep 0.3; printf "\\251\\n"; } >&2\nexit 1\n', { mode: 0o755 });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, 1);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].why, 'é');
  }));

  // The CLI says is_error: false for a session that ended in words like "stopped, nothing was done", so git-sync's blocked nights all read ok.
  tally(await test('a claude step that leaves a line in ROUTINE_INCOMPLETE_FILE failed, with the line as why; an empty or missing file is ok', () => {
    const say = (line: string) => `#!/bin/bash\ncat > /dev/null\nprintf "%s" "$ROUTINE_INCOMPLETE_FILE" > "$FAKE_REC/file"\n${line}\nprintf "%s" "$FAKE_RESULT"\n`;
    const rows: Array<[string, string, string | undefined]> = [
      ['printf "main not synced\\nsecond line\\n" > "$ROUTINE_INCOMPLETE_FILE"', 'failed', 'main not synced'],
      [': > "$ROUTINE_INCOMPLETE_FILE"', 'ok', undefined],
      ['rm -f "$ROUTINE_INCOMPLETE_FILE"', 'ok', undefined],
      ['true', 'ok', undefined],
    ];
    for (const [line, outcome, why] of rows) {
      const fx = setup();
      claudeJob(fx, 'think');
      fs.writeFileSync(fx.claude, say(line), { mode: 0o755 });
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, outcome === 'ok' ? 0 : 1, line);
      const se = ofKind(log(fx), 'step-end')[0];
      assert.deepStrictEqual([se.outcome, se.why, se.exit, se.cost], [outcome, why, 0, 0.25], line);
      const file = fs.readFileSync(path.join(fx.rec, 'file'), 'utf8');
      assert.ok(path.isAbsolute(file), file);
      assert.ok(!fs.existsSync(path.dirname(file)), 'its folder is gone after the step');
    }
  }));

  tally(await test('an is_error result keeps its own why over the line in ROUTINE_INCOMPLETE_FILE', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    fs.writeFileSync(fx.claude, '#!/bin/bash\ncat > /dev/null\necho "git-sync did not finish" > "$ROUTINE_INCOMPLETE_FILE"\nprintf "%s" "$FAKE_RESULT"\n', { mode: 0o755 });
    const bad = JSON.stringify({ ...JSON.parse(OK_RESULT), is_error: true, result: 'ran out of turns' });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT: bad }).code, 1);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].why, 'ran out of turns');
  }));

  tally(await test('a CLI that prints no JSON fails the step with its stderr as why', () => {
    const fx = setup();
    claudeJob(fx, 'think', ['model: nope']);
    fs.writeFileSync(fx.claude, '#!/bin/bash\necho "error: unknown model nope" >&2\nexit 1\n', { mode: 0o755 });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.strictEqual(se.why, 'error: unknown model nope');
  }));

  tally(await test('a claude binary that cannot start (missing, or not executable) fails the step with the spawn error as why, and the run still ends', () => {
    for (const [breakIt, why] of [
      [(p: string) => fs.rmSync(p), /^spawn .* ENOENT$/],
      [(p: string) => fs.chmodSync(p, 0o644), /^spawn .* EACCES$/],
    ] as Array<[(p: string) => void, RegExp]>) {
      const fx = setup();
      claudeJob(fx, 'think');
      breakIt(fx.claude);
      const r = wrap(fx, ['think', '--trigger', 'manual']);
      assert.strictEqual(r.code, 1, r.stderr);
      const recs = log(fx);
      assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
      assert.strictEqual(recs[2].outcome, 'failed');
      assert.strictEqual(recs[2].exit, null);
      assert.match(recs[2].why, why);
      assert.strictEqual(recs[3].failed, 1);
      assert.deepStrictEqual(fs.readdirSync(path.join(fx.state, 'locks')), []);
    }
  }));

  tally(await test('a failed result with no text: why is its subtype, or "is_error" when it has none', () => {
    const { result: _result, subtype: _subtype, ...bare } = JSON.parse(OK_RESULT);
    for (const [over, why] of [
      [{ subtype: 'error_max_turns' }, 'error_max_turns'],
      [{ subtype: 'error_max_turns', result: '' }, 'error_max_turns'],
      [{}, 'is_error'],
    ] as Array<[Record<string, string>, string]>) {
      const fx = setup();
      claudeJob(fx, 'think');
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT: JSON.stringify({ ...bare, is_error: true, ...over }) }).code, 1);
      const se = ofKind(log(fx), 'step-end')[0];
      assert.strictEqual(se.outcome, 'failed');
      assert.strictEqual(se.why, why, JSON.stringify(over));
    }
  }));

  tally(await test('a run that used several models logs the one that cost most, whatever their order; a model without a cost counts as 0', () => {
    const haiku = { 'claude-haiku-4-5': { costUSD: 0.01 } }, opus = { 'claude-opus-4-5': { costUSD: 0.24 } }, sonnet = { 'claude-sonnet-4-5': {} };
    // Both orders: with one alone, taking the first (or the last) entry unsorted would pass.
    for (const modelUsage of [{ ...haiku, ...opus, ...sonnet }, { ...opus, ...haiku, ...sonnet }]) {
      const fx = setup();
      claudeJob(fx, 'think');
      assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { FAKE_RESULT: JSON.stringify({ ...JSON.parse(OK_RESULT), modelUsage }) }).code, 0);
      assert.strictEqual(ofKind(log(fx), 'step-end')[0].model, 'claude-opus-4-5', Object.keys(modelUsage).join(', '));
    }
  }));

  tally(await test('a tail of one very long line is cut to its last 8192 characters', () => {
    const fx = setup();
    shellJob(fx, 'wide', 'head -c 20000 /dev/zero | tr "\\0" "x"\necho END');
    assert.strictEqual(wrap(fx, ['wide', '--trigger', 'manual']).code, 0);
    const { tail } = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(tail.length, 8192);
    assert.ok(tail.endsWith('xEND'), `tail ends ${JSON.stringify(tail.slice(-10))}`);
  }));

  // #682: a claude step's stdout/stderr were kept whole (only shell and `when:` steps were trimmed), and `combined` doubled them. The wrapper runs under
  // a 64 MB heap here, so ~100 MB of stderr kept whole runs it out of memory before the step ends; trimmed to its tail it finishes, last line intact.
  const NOISY = 'head -c 100000000 /dev/zero | tr "\\0" "x" >&2\necho >&2';
  const SMALL_HEAP = { NODE_OPTIONS: '--max-old-space-size=64' };
  tally(await test('a claude step writing ~100 MB of stderr then a valid result ends ok under a 64 MB heap (stderr is tail-trimmed)', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    fs.writeFileSync(fx.claude, `#!/bin/bash\ncat > /dev/null\n${NOISY}\nprintf "%s" "$FAKE_RESULT"\n`, { mode: 0o755 });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], SMALL_HEAP).code, 0);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'ok');
  }));

  tally(await test('a claude step writing ~100 MB of stderr and no JSON fails with stderr\'s last line as why (the tail survives the trim)', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    fs.writeFileSync(fx.claude, `#!/bin/bash\ncat > /dev/null\n${NOISY}\necho "fatal: the distinctive last line" >&2\nexit 1\n`, { mode: 0o755 });
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], SMALL_HEAP).code, 1);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'failed');
    assert.strictEqual(se.why, 'fatal: the distinctive last line');
  }));

  tally(await test('permission-mode: bypassPermissions → refused why "invalid: <line>: …", no start, nothing launched', () => {
    const fx = setup();
    claudeJob(fx, 'think', ['permission-mode: bypassPermissions']);
    for (const trigger of ['schedule', 'manual']) assert.strictEqual(wrap(fx, ['think', '--trigger', trigger]).code, 0);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['refused', 'refused']);
    for (const rec of recs) assert.strictEqual(rec.why, 'invalid: 4: permission-mode must be plan, acceptEdits or auto');
    assert.ok(!fs.existsSync(path.join(fx.rec, 'argv')), 'claude never launched');
  }));

  tally(await test('CLAUDE_BIN unset + claude job → start then end.error "claude cli not configured"; exit 1', () => {
    const fx = setup();
    claudeJob(fx, 'think');
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual'], { CLAUDE_BIN: undefined }).code, 1);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'end']);
    assert.strictEqual(recs[1].error, 'claude cli not configured');
    assert.ok(!fs.existsSync(path.join(fx.rec, 'argv')));
  }));

  tally(await test('timeout: 1s on `sleep 30` → outcome timeout, the step\'s whole process group gone', async () => {
    const fx = setup();
    shellJob(fx, 'slow', 'sleep 30 &\necho $! > "$FAKE_REC/sleep.pid"\nwait', ['timeout: 1s']);
    const t0 = Date.now();
    assert.strictEqual(wrap(fx, ['slow', '--trigger', 'manual']).code, 1);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'timeout');
    assert.ok(await gone(readPid(path.join(fx.rec, 'sleep.pid'))), 'sleep still alive');
    assert.strictEqual(ofKind(log(fx), 'end')[0].failed, 1);
  }));

  tally(await test('SIGTERM mid-step → step-end stopped, end.stopped true, exit 143, child gone; a second wrapper meanwhile gets 75', async () => {
    const fx = setup();
    shellJob(fx, 'long', 'sleep 10 &\necho $! > "$FAKE_REC/sleep.pid"\nwait');
    const kid = spawn(process.execPath, [WRAPPER, 'long', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    const pidFile = path.join(fx.rec, 'sleep.pid');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    const second = wrap(fx, ['long', '--trigger', 'manual']);
    assert.strictEqual(second.code, 75);
    assert.strictEqual(ofKind(log(fx), 'refused')[0].heldBy, kid.pid);
    kid.kill('SIGTERM');
    assert.strictEqual(await exited, 143);
    const recs = log(fx).filter((r) => r.kind !== 'refused');
    assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
    assert.strictEqual(recs[2].outcome, 'stopped');
    assert.strictEqual(recs[3].stopped, true);
    assert.strictEqual(recs[3].failed, 1);
    assert.ok(await gone(readPid(pidFile)), 'sleep still alive');
    assert.ok(!fs.existsSync(path.join(fx.state, 'locks', 'long.lock')), 'lock released');
  }));

  // `trap "" TERM` is inherited across exec, so this sleep ignores the group's SIGTERM and only the SIGKILL after the grace ends it.
  const TRAPPED = '(trap "" TERM; exec sleep 40) &\necho $! > "$FAKE_REC/trap.pid"\nwait';

  tally(await test('timeout: a group member that traps TERM is SIGKILLed after the grace, before the wrapper exits', async () => {
    const fx = setup();
    shellJob(fx, 'stubborn', TRAPPED, ['timeout: 1s']);
    const t0 = Date.now();
    assert.strictEqual(wrap(fx, ['stubborn', '--trigger', 'manual'], { RUN_ROUTINE_GRACE_MS: '1500' }).code, 1);
    const took = Date.now() - t0;
    const pid = readPid(path.join(fx.rec, 'trap.pid'));
    const dead = await gone(pid, 1000);
    try { process.kill(pid, 'SIGKILL'); } catch { /* the expected case */ }
    assert.ok(dead, 'trapped sleep survived the wrapper');
    assert.ok(took >= 2400, `wrapper did not wait for the group (${took} ms)`);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'timeout');
  }));

  tally(await test('SIGTERM-stop: a group member that traps TERM is gone by the time the wrapper exits 143', async () => {
    const fx = setup();
    shellJob(fx, 'stubborn', TRAPPED);
    const kid = spawn(process.execPath, [WRAPPER, 'stubborn', '--trigger', 'manual'], { env: envFor(fx, { RUN_ROUTINE_GRACE_MS: '1000' }), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    const pidFile = path.join(fx.rec, 'trap.pid');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    kid.kill('SIGTERM');
    assert.strictEqual(await exited, 143);
    const pid = readPid(pidFile);
    const dead = await gone(pid, 1000);
    try { process.kill(pid, 'SIGKILL'); } catch { /* the expected case */ }
    assert.ok(dead, 'trapped sleep survived the wrapper');
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'stopped');
  }));

  tally(await test('SIGTERM after the step\'s leader exited 0 (still draining pipes) keeps outcome ok; end.stopped true, exit 143', async () => {
    const fx = setup();
    // The backgrounded sleep inherits stdout, so 'close' waits on it and the wrapper sits in its post-exit window.
    shellJob(fx, 'drain', 'sleep 20 &\necho $! > "$FAKE_REC/bg.pid"\ntouch "$FAKE_REC/done"');
    const kid = spawn(process.execPath, [WRAPPER, 'drain', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    await waitFor(() => fs.existsSync(path.join(fx.rec, 'done')));
    await sleepMs(150);
    kid.kill('SIGTERM');
    assert.strictEqual(await exited, 143);
    assert.ok(await gonePid(path.join(fx.rec, 'bg.pid')), 'the backgrounded sleep outlived the wrapper');
    const recs = log(fx);
    assert.strictEqual(ofKind(recs, 'step-end')[0].outcome, 'ok');
    assert.strictEqual(ofKind(recs, 'end')[0].stopped, true);
  }));

  for (const [what, redirect] of [['holding the step\'s pipes', ''], ['with its output redirected', ' > /dev/null 2>&1']]) {
    tally(await test(`a job that backgrounds a sleep ${what} ends ok, and the sleep is gone when the wrapper exits (#853)`, async () => {
      const fx = setup();
      shellJob(fx, 'leaves', `sleep 20${redirect} &\necho $! > "$FAKE_REC/bg.pid"\necho hi`);
      assert.strictEqual(wrap(fx, ['leaves', '--trigger', 'manual']).code, 0);
      assert.ok(await gonePid(path.join(fx.rec, 'bg.pid')), 'the sleep outlived the wrapper');
      const se = ofKind(log(fx), 'step-end')[0];
      assert.deepStrictEqual([se.outcome, se.exit, se.tail], ['ok', 0, 'hi']);
      assert.ok(!fs.existsSync(path.join(fx.state, 'locks', 'leaves.lock')), 'lock released');
    }));
  }

  const TRAPPED_LEFT = TRAPPED.replace(/\nwait$/, '');

  tally(await test('a background process gets SIGTERM first and may clean up before the wrapper exits (#853)', async () => {
    const fx = setup();
    // The leader waits for `ready`, so the trap is set before the group is signalled.
    shellJob(fx, 'leaves', '(trap \'touch "$FAKE_REC/term"; exit 0\' TERM; touch "$FAKE_REC/ready"; while :; do sleep 0.05 || :; done) &\n'
      + 'echo $! > "$FAKE_REC/bg.pid"\nuntil [ -f "$FAKE_REC/ready" ]; do sleep 0.05; done');
    assert.strictEqual(wrap(fx, ['leaves', '--trigger', 'manual'], { RUN_ROUTINE_GRACE_MS: '3000' }).code, 0);
    assert.ok(await gonePid(path.join(fx.rec, 'bg.pid')), 'the background process outlived the wrapper');
    assert.ok(fs.existsSync(path.join(fx.rec, 'term')), 'it was killed without a SIGTERM');
  }));

  tally(await test('a background process that ignores SIGTERM is SIGKILLed after the grace; the step stays ok past its timeout: (#853)', async () => {
    const fx = setup();
    shellJob(fx, 'leaves', TRAPPED_LEFT, ['timeout: 1s']);
    assert.strictEqual(wrap(fx, ['leaves', '--trigger', 'manual'], { RUN_ROUTINE_GRACE_MS: '700' }).code, 0);
    assert.ok(await gonePid(path.join(fx.rec, 'trap.pid')), 'the trapped sleep outlived the wrapper');
    const se = ofKind(log(fx), 'step-end')[0];
    assert.strictEqual(se.outcome, 'ok');
    assert.ok(se.ms >= 1600, `the step did not wait out the grace (${se.ms} ms)`);
  }));

  tally(await test('a leader killed by a signal keeps that result when timeout: passes while its background process is ended (#853)', async () => {
    const fx = setup();
    shellJob(fx, 'leaves', `${TRAPPED_LEFT}\nsleep 0.4\nkill -9 $$`, ['timeout: 1s']);
    assert.strictEqual(wrap(fx, ['leaves', '--trigger', 'manual'], { RUN_ROUTINE_GRACE_MS: '700' }).code, 1);
    assert.ok(await gonePid(path.join(fx.rec, 'trap.pid')), 'the trapped sleep outlived the wrapper');
    const se = ofKind(log(fx), 'step-end')[0];
    assert.deepStrictEqual([se.outcome, se.why], ['failed', 'signal SIGKILL']);
  }));

  tally(await test('SIGTERM while a background process is being ended: the lock is still held, the step stays ok, end.stopped true, exit 143 (#853)', async () => {
    const fx = setup();
    shellJob(fx, 'leaves', `${TRAPPED_LEFT}\ntouch "$FAKE_REC/done"`);
    const kid = spawn(process.execPath, [WRAPPER, 'leaves', '--trigger', 'manual'], { env: envFor(fx, { RUN_ROUTINE_GRACE_MS: '2000' }), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    await waitFor(() => fs.existsSync(path.join(fx.rec, 'done')));
    // Past the 1 s pipe wait, inside the 2 s grace.
    await sleepMs(1500);
    const held = fs.existsSync(path.join(fx.state, 'locks', 'leaves.lock'));
    kid.kill('SIGTERM');
    const code = await exited;
    assert.ok(await gonePid(path.join(fx.rec, 'trap.pid')), 'the trapped sleep outlived the wrapper');
    assert.ok(held, 'the lock was released with the group alive');
    assert.strictEqual(code, 143);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'ok');
    assert.strictEqual(ofKind(log(fx), 'end')[0].stopped, true);
  }));

  tally(await test('mirror: a background process in its own session survives the run (#853)', async () => {
    const fx = setup();
    const js = 'const c = require("child_process").spawn("sleep", ["20"], { detached: true, stdio: "ignore" }); '
      + 'require("fs").writeFileSync(process.env.FAKE_REC + "/own.pid", String(c.pid)); c.unref()';
    shellJob(fx, 'daemon', `"${process.execPath}" -e '${js}'`);
    assert.strictEqual(wrap(fx, ['daemon', '--trigger', 'manual']).code, 0);
    const pid = readPid(path.join(fx.rec, 'own.pid'));
    const survived = alive(pid);
    try { process.kill(pid, 'SIGKILL'); } catch { /* the failing case */ }
    assert.ok(survived, 'a process in its own session was ended');
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'ok');
  }));

  tally(await test('mirror: a job that leaves nothing behind waits for no grace (#853)', () => {
    const fx = setup();
    shellJob(fx, 'plain', 'sleep 0.1 &\nwait\necho hi');
    assert.strictEqual(wrap(fx, ['plain', '--trigger', 'manual']).code, 0);
    const { ms } = ofKind(log(fx), 'step-end')[0];
    assert.ok(ms < 1000, `took ${ms} ms`);
  }));

  /** Starts a wrapper, waits for `files` in the rec folder, SIGKILLs it and waits for its exit; the pids those files hold. */
  const killedMidStep = async (fx: Fx, job: string, extra: Record<string, string>, files: string[]): Promise<number[]> => {
    const kid = spawn(process.execPath, [WRAPPER, job, '--trigger', 'manual'], { env: envFor(fx, extra), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<void>((r) => kid.on('exit', () => r()));
    const at = files.map((name) => path.join(fx.rec, name));
    await waitFor(() => at.every((file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== ''));
    kid.kill('SIGKILL');
    await exited;
    return at.map(readPid);
  };
  /** Whether each pid is gone within `ms`; one still there is killed, so a failing case leaves nothing behind. */
  const allGone = async (pids: number[], ms: number): Promise<boolean[]> => {
    const dead = await Promise.all(pids.map((pid) => gone(pid, ms)));
    pids.forEach((pid, i) => { if (!dead[i]) try { process.kill(pid, 'SIGKILL'); } catch { /* went meanwhile */ } });
    return dead;
  };

  tally(await test('the wrapper SIGKILLed mid-step: the step gets SIGTERM and is gone with the child it put in the background, within the grace (#944)', async () => {
    const fx = setup();
    shellJob(fx, 'orphan', 'trap \'touch "$FAKE_REC/term"; exit 0\' TERM\nsleep 30 &\necho $! > "$FAKE_REC/bg.pid"\necho $$ > "$FAKE_REC/leader.pid"\nwait');
    const pids = await killedMidStep(fx, 'orphan', { RUN_ROUTINE_GRACE_MS: '8000' }, ['leader.pid', 'bg.pid']);
    assert.deepStrictEqual(await allGone(pids, 4000), [true, true], 'leader, background child');
    assert.ok(fs.existsSync(path.join(fx.rec, 'term')), 'it was killed without a SIGTERM');
  }));

  tally(await test('the wrapper SIGKILLed during a step that ignores SIGTERM: alive inside the grace, gone after it (#944)', async () => {
    const fx = setup();
    shellJob(fx, 'orphan', 'trap "" TERM\nsleep 30 &\necho $! > "$FAKE_REC/bg.pid"\necho $$ > "$FAKE_REC/leader.pid"\nwait');
    const pids = await killedMidStep(fx, 'orphan', { RUN_ROUTINE_GRACE_MS: '1500' }, ['leader.pid', 'bg.pid']);
    await sleepMs(500);
    const inGrace = pids.map(alive);
    assert.deepStrictEqual(await allGone(pids, 4000), [true, true], 'leader, background child');
    assert.deepStrictEqual(inGrace, [true, true], 'killed before the grace was over');
  }));

  tally(await test('the wrapper SIGKILLed during a `when:` gate: the gate\'s group is gone too (#944)', async () => {
    const fx = setup();
    claudeJob(fx, 'orphan', ['when: sleep 30 & echo $! > "$FAKE_REC/bg.pid"; echo $$ > "$FAKE_REC/leader.pid"; wait']);
    const pids = await killedMidStep(fx, 'orphan', {}, ['leader.pid', 'bg.pid']);
    assert.deepStrictEqual(await allGone(pids, 4000), [true, true], 'gate, background child');
  }));

  tally(await test('a normal run has one step watcher for all its steps, never read as the job\'s wrapper, and it is gone after the run (#944)', async () => {
    const fx = setup();
    writePins(fx, ['a', 'b'].map((name) => ({ dirName: `-${name}`, name, path: repo(fx, name), listed: true })));
    // $PPID is the wrapper; its other children are this script and the watcher.
    shellJob(fx, 'plain', 'ps -A -o pid=,ppid=,command= | awk -v w=$PPID \'$2 == w && /run-routine[.]mjs --/\' >> "$FAKE_REC/watchers"', ['foreach: pinned']);
    assert.strictEqual(wrap(fx, ['plain', '--trigger', 'manual']).code, 0);
    const seen = fs.readFileSync(path.join(fx.rec, 'watchers'), 'utf8').split('\n').filter((l) => l !== '');
    assert.strictEqual(seen.length, 2, `one per step: ${JSON.stringify(seen)}`);
    const ids = new Set(seen.map((l) => Number(l.trim().split(/\s+/)[0])));
    assert.strictEqual(ids.size, 1, 'both steps saw the same watcher');
    const mode = seen[0].trim().split(/\s+/).pop()!;
    assert.ok(mode.startsWith('--') && !NAME_RE.test(mode), `${mode} could be a job's name`);
    assert.deepStrictEqual(await allGone([...ids], 2000), [true]);
  }));

  tally(await test('SIGINT is handled like SIGTERM: end.stopped true, exit 130', async () => {
    const fx = setup();
    shellJob(fx, 'long', 'sleep 10 &\necho $! > "$FAKE_REC/sleep.pid"\nwait');
    const kid = spawn(process.execPath, [WRAPPER, 'long', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    const pidFile = path.join(fx.rec, 'sleep.pid');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    kid.kill('SIGINT');
    assert.strictEqual(await exited, 130);
    assert.strictEqual(ofKind(log(fx), 'end')[0].stopped, true);
    assert.ok(await gone(readPid(pidFile)));
  }));

  tally(await test('SIGHUP is handled like SIGTERM: step-end stopped, end.stopped true, exit 129, lock and child gone', async () => {
    const fx = setup();
    shellJob(fx, 'long', 'sleep 10 &\necho $! > "$FAKE_REC/sleep.pid"\nwait');
    const kid = spawn(process.execPath, [WRAPPER, 'long', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    const pidFile = path.join(fx.rec, 'sleep.pid');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    let sleepGone = false;
    try {
      kid.kill('SIGHUP');
      assert.strictEqual(await exited, 129);
      const recs = log(fx);
      assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
      assert.strictEqual(recs[2].outcome, 'stopped');
      assert.strictEqual(recs[3].stopped, true);
      assert.ok(!fs.existsSync(path.join(fx.state, 'locks', 'long.lock')), 'lock released');
    } finally {
      // Here, not after the asserts: a wrapper that dies from the signal leaves the sleep behind, and this kills it.
      sleepGone = await gonePid(pidFile);
    }
    assert.ok(sleepGone, 'sleep still alive');
  }));

  tally(await test('timeout: 600h (past setTimeout\'s 2^31-1 ms) does not fire at once', () => {
    const fx = setup();
    shellJob(fx, 'patient', 'sleep 0.3\necho hi', ['timeout: 600h']);
    assert.strictEqual(wrap(fx, ['patient', '--trigger', 'manual']).code, 0);
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'ok');
  }));

  tally(await test('two listed pins named lookout, one with a null path → still ambiguous, as checkPins reads it', () => {
    const fx = setup();
    writePins(fx, [
      { dirName: '-Users-me-a-lookout', name: 'lookout', path: repo(fx, 'a/lookout'), listed: true },
      { dirName: '-Users-me-b-lookout', name: 'lookout', path: null, listed: true },
    ]);
    shellJob(fx, 'fan', 'true', ['foreach: [lookout]']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 1);
    assert.strictEqual(ofKind(log(fx), 'end')[0].error, 'ambiguous pin lookout');
  }));

  tally(await test('no lock temp or aside file is left in locks/ after a run or a stale takeover', () => {
    const fx = setup();
    shellJob(fx, 'tidy', 'true');
    writeLock(fx, 'tidy', { pid: 1, bootId: 'another-boot', job: 'tidy' });
    assert.strictEqual(wrap(fx, ['tidy', '--trigger', 'manual']).code, 0);
    assert.deepStrictEqual(fs.readdirSync(path.join(fx.state, 'locks')), []);
  }));

  tally(await test('--trigger schedule 20 min after the slot → start.late true, start.slot the slot\'s ISO', () => {
    const fx = setup();
    const slot = new Date(Date.now() - 20 * 60_000);
    slot.setSeconds(0, 0);
    writeJob(fx, 'late', [`cron: "${slot.getMinutes()} ${slot.getHours()} * * *"`, 'run: shell'], '```bash\ntrue\n```');
    assert.strictEqual(wrap(fx, ['late', '--trigger', 'schedule']).code, 0);
    const start = log(fx)[0];
    assert.strictEqual(start.trigger, 'schedule');
    assert.strictEqual(start.slot, slot.toISOString());
    assert.strictEqual(start.late, true);
  }));

  tally(await test('--trigger schedule 59 min after an hourly slot → late true, slot the past one, not the next minute\'s (#853)', () => {
    // The cron minute is the one after the fire's, so a fire that slips into it is on time: run again then.
    for (let attempt = 0; ; attempt++) {
      const fx = setup();
      const next = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
      writeJob(fx, 'hourly', [`cron: "${next.getMinutes()} * * * *"`, 'run: shell'], '```bash\ntrue\n```');
      assert.strictEqual(wrap(fx, ['hourly', '--trigger', 'schedule']).code, 0);
      const start = log(fx)[0];
      if (Date.parse(start.at) >= next.getTime() && attempt < 3) continue;
      assert.ok(Date.parse(start.slot) <= Date.parse(start.at), `slot ${start.slot} is after the start ${start.at}`);
      assert.strictEqual(start.slot, new Date(next.getTime() - 3_600_000).toISOString());
      assert.strictEqual(start.late, true);
      return;
    }
  }));

  tally(await test('--trigger schedule on a `cron: manual` job runs and records no slot and no late flag', () => {
    const fx = setup();
    writeJob(fx, 'hand', ['cron: manual', 'run: shell'], '```bash\ntrue\n```');
    assert.strictEqual(wrap(fx, ['hand', '--trigger', 'schedule']).code, 0);
    const start = log(fx)[0];
    assert.strictEqual(start.kind, 'start');
    assert.ok(!('slot' in start), 'no slot to record');
    assert.notStrictEqual(start.late, true);
  }));

  tally(await test('mirror: --trigger schedule on time → slot set, late false', () => {
    const fx = setup();
    writeJob(fx, 'prompt', ['cron: "* * * * *"', 'run: shell'], '```bash\ntrue\n```');
    assert.strictEqual(wrap(fx, ['prompt', '--trigger', 'schedule']).code, 0);
    const start = log(fx)[0];
    assert.ok(!Number.isNaN(Date.parse(start.slot)));
    assert.strictEqual(start.late, false);
  }));

  tally(await test('machine: detected when ROUTINE_MACHINE is unset or not mac|wsl', () => {
    const fx = setup();
    const detected = process.platform === 'darwin' ? 'mac' : 'wsl';
    writeJob(fx, 'both', ['cron: "0 22 * * *"', 'run: shell'], '```bash\ntrue\n```');
    assert.strictEqual(wrap(fx, ['both', '--trigger', 'manual'], { ROUTINE_MACHINE: undefined }).code, 0);
    assert.strictEqual(wrap(fx, ['both', '--trigger', 'manual'], { ROUTINE_MACHINE: 'linux' }).code, 0);
    const recs = log(fx, detected);
    assert.deepStrictEqual(ofKind(recs, 'start').map((r) => r.machine), [detected, detected]);
  }));

  tally(await test('ROUTINES_DIR unset: the job is read from <state>/jobs and, with no cwd, runs in $HOME', () => {
    const fx = setup();
    const jobs = path.join(fx.state, 'jobs');
    fs.mkdirSync(jobs, { recursive: true });
    fs.writeFileSync(path.join(jobs, 'home.md'), ['---', 'cron: "0 22 * * *"', 'run: shell', '---', '```bash\ntrue\n```', ''].join('\n'));
    const r = wrap(fx, ['home', '--trigger', 'manual'], { ROUTINES_DIR: undefined });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(ofKind(log(fx), 'step-start').map((x) => x.cwd), [fx.home]);
  }));

  tally(await test('the env names baked before the rename still read: SCHEDULES_DIR finds the job, SCHEDULE_MACHINE picks the log', () => {
    const fx = setup();
    const old = path.join(fx.home, 'old-jobs');
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, 'both.md'), ['---', 'cron: "0 22 * * *"', 'run: shell', '---', '```bash\ntrue\n```', ''].join('\n'));
    const r = wrap(fx, ['both', '--trigger', 'manual'], { ROUTINES_DIR: undefined, ROUTINE_MACHINE: undefined, SCHEDULES_DIR: old, SCHEDULE_MACHINE: 'wsl' });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(kinds(log(fx, 'wsl')), ['start', 'step-start', 'step-end', 'end']);
  }));

  tally(await test('with only the pre-rename state folder on disk, the wrapper logs there and reads <state>/jobs', () => {
    const fx = setup();
    fs.rmSync(fx.dir, { recursive: true });
    const oldState = path.join(fx.home, '.claude', 'schedules');
    const oldJobs = path.join(oldState, 'jobs');
    fs.mkdirSync(oldJobs, { recursive: true });
    fs.writeFileSync(path.join(oldJobs, 'old.md'), ['---', 'cron: "0 22 * * *"', 'run: shell', '---', '```bash\ntrue\n```', ''].join('\n'));
    assert.strictEqual(wrap(fx, ['old', '--trigger', 'manual'], { ROUTINES_DIR: undefined }).code, 0);
    assert.deepStrictEqual(kinds(log({ ...fx, state: oldState })), ['start', 'step-start', 'step-end', 'end']);
    assert.strictEqual(fs.existsSync(fx.state), false);
    assert.strictEqual(fs.existsSync(fx.dir), false);
  }));

  tally(await test('ROUTINE_MACHINE=wsl writes runs/wsl.jsonl and nothing to mac.jsonl', () => {
    const fx = setup();
    shellJob(fx, 'anywhere', 'true');
    assert.strictEqual(wrap(fx, ['anywhere', '--trigger', 'manual'], { ROUTINE_MACHINE: 'wsl' }).code, 0);
    assert.deepStrictEqual(kinds(log(fx, 'wsl')), ['start', 'step-start', 'step-end', 'end']);
    assert.deepStrictEqual(log(fx, 'mac'), []);
  }));

  tally(await test('a file still carrying machines: is refused invalid', () => {
    const fx = setup();
    writeJob(fx, 'job', ['cron: "0 22 * * *"', 'machines: [mac]', 'run: shell'], '```bash\ntrue\n```');
    assert.strictEqual(wrap(fx, ['job', '--trigger', 'manual']).code, 0);
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['refused']);
    assert.ok(/^invalid: /.test(String(recs[0].why)) && String(recs[0].why).includes('machines'), String(recs[0].why));
  }));

  // --- when: the claude-only pre-spawn gate ---

  const launched = (fx: Fx): boolean => fs.existsSync(path.join(fx.rec, 'argv'));
  /** One-step run's step-start and step-end, after asserting the log's shape. */
  const oneStep = (fx: Fx): { ss: any; se: any; end: any } => {
    const recs = log(fx);
    assert.deepStrictEqual(kinds(recs), ['start', 'step-start', 'step-end', 'end']);
    return { ss: recs[1], se: recs[2], end: recs[3] };
  };

  tally(await test('G1 when: exit 0 → the gate ran in the step cwd with the routine env, then claude launched with the step-start session', () => {
    const fx = setup();
    const cwd = repo(fx, 'g1');
    claudeJob(fx, 'gated', [`cwd: ${cwd}`, 'when: printf \'%s %s\' "$PWD" "$CLAUDE_DASHBOARD_ROUTINE" > "$FAKE_REC/gate"']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 0);
    assert.strictEqual(fs.readFileSync(path.join(fx.rec, 'gate'), 'utf8'), `${fs.realpathSync(cwd)} gated`);
    const { ss, se } = oneStep(fx);
    assert.match(ss.session, UUID_RE);
    assert.strictEqual(after(argvOf(fx), '--session-id'), ss.session);
    assert.strictEqual(se.outcome, 'ok');
  }));

  tally(await test('G2 when: exit 10 with a JSON reason line (then blank lines) → skipped, why = reason, tail keeps the line, no session', () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: printf \'%s\\n\\n\' \'{"verdict":"idle","reason":"nothing to do: x"}\'; exit 10']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 0);
    assert.ok(!launched(fx), 'claude launched');
    const { ss, se, end } = oneStep(fx);
    assert.ok(!('session' in ss), 'session in step-start');
    assert.strictEqual(se.outcome, 'skipped');
    assert.strictEqual(se.exit, 10);
    assert.strictEqual(se.why, 'nothing to do: x');
    assert.ok(String(se.tail).includes('{"verdict":"idle","reason":"nothing to do: x"}'), se.tail);
    assert.strictEqual(end.skipped, 1);
    assert.strictEqual(end.failed, 0);
  }));

  tally(await test('G3 when: exit 10 with plain text → why is stdout\'s last line, not stderr\'s', () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: echo first; echo stack down; echo noise >&2; exit 10']);
    wrap(fx, ['gated', '--trigger', 'manual']);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.strictEqual(se.why, 'stack down');
    assert.ok(!launched(fx));
  }));

  for (const [text, why] of LONG_REASONS) {
    tally(await test(`G3 when: exit 10 with a line of ${text.length} characters → why ${why === text ? 'whole' : 'its first 299 and …'}`, () => {
      const fx = setup();
      claudeJob(fx, 'gated', [`when: echo ${text}; exit 10`]);
      assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 0);
      const { se } = oneStep(fx);
      assert.strictEqual(se.outcome, 'skipped');
      assert.strictEqual(se.why, why);
      assert.ok(!launched(fx));
    }));
  }

  tally(await test('G4 when: exit 3 → failed "when: exit 3", not launched, wrapper exit 1', () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: exit 3']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 1);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.deepStrictEqual([se.outcome, se.why, se.exit], ['failed', 'when: exit 3', 3]);
    assert.ok(!launched(fx));
  }));

  tally(await test('G5 a gate past RUN_ROUTINE_WHEN_TIMEOUT_MS → timeout "when: timeout", its process group gone, not launched', async () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: sleep 30 & echo $! > "$FAKE_REC/sleep.pid"; wait', 'timeout: 1h']);
    const t0 = Date.now();
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual'], { RUN_ROUTINE_WHEN_TIMEOUT_MS: '500' }).code, 1);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.deepStrictEqual([se.outcome, se.why, se.exit], ['timeout', 'when: timeout', null]);
    assert.ok(await gone(readPid(path.join(fx.rec, 'sleep.pid'))), 'sleep still alive');
    assert.ok(!launched(fx));
  }));

  tally(await test('a gate that backgrounds a sleep: the sleep is gone when the wrapper exits, and claude launched (#853)', async () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: sleep 20 & echo $! > "$FAKE_REC/bg.pid"']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 0);
    assert.ok(await gonePid(path.join(fx.rec, 'bg.pid')), 'the sleep outlived the wrapper');
    assert.ok(fs.existsSync(path.join(fx.rec, 'argv')), 'claude launched');
    assert.strictEqual(ofKind(log(fx), 'step-end')[0].outcome, 'ok');
  }));

  tally(await test('G6 when: exit 10 printing nothing → skipped, why "when: exit 10"', () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: exit 10']);
    wrap(fx, ['gated', '--trigger', 'manual']);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.deepStrictEqual([se.outcome, se.why], ['skipped', 'when: exit 10']);
  }));

  tally(await test('G7 SIGTERM while the gate runs → stopped, end.stopped, exit 143, the gate\'s child gone, not launched', async () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: sleep 30 & echo $! > "$FAKE_REC/sleep.pid"; wait']);
    const kid = spawn(process.execPath, [WRAPPER, 'gated', '--trigger', 'manual'], { env: envFor(fx), stdio: 'ignore' });
    kids.push(kid);
    const exited = new Promise<number | null>((r) => kid.on('exit', (code) => r(code)));
    const pidFile = path.join(fx.rec, 'sleep.pid');
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    kid.kill('SIGTERM');
    assert.strictEqual(await exited, 143);
    const { ss, se, end } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.strictEqual(se.outcome, 'stopped');
    assert.strictEqual(end.stopped, true);
    assert.ok(await gone(readPid(pidFile)), 'sleep still alive');
    assert.ok(!launched(fx));
  }));

  tally(await test('G8 a pin-skipped step never runs its gate', () => {
    const fx = setup();
    writePins(fx, [{ dirName: '-r-a', name: 'a', path: repo(fx, 'a'), listed: true }]);
    claudeJob(fx, 'gated', ['foreach: [ghost]', 'when: touch "$FAKE_REC/marker"']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 0);
    assert.ok(!fs.existsSync(path.join(fx.rec, 'marker')), 'the gate ran');
    assert.strictEqual(oneStep(fx).se.why, 'not pinned');
  }));

  tally(await test('G9 a gate killed by a signal → failed "when: signal SIGKILL", exit null, not launched', () => {
    const fx = setup();
    claudeJob(fx, 'gated', ['when: kill -KILL $$']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 1);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.deepStrictEqual([se.outcome, se.why, se.exit], ['failed', 'when: signal SIGKILL', null]);
    assert.ok(!launched(fx));
  }));

  tally(await test('G10 a missing cwd fails "no such cwd" before the gate runs, with no session', () => {
    const fx = setup();
    claudeJob(fx, 'gated', [`cwd: ${path.join(fx.home, 'nope')}`, 'when: touch "$FAKE_REC/marker"']);
    assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 1);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss));
    assert.strictEqual(se.outcome, 'failed');
    assert.ok(String(se.why).startsWith('no such cwd'), se.why);
    assert.ok(!fs.existsSync(path.join(fx.rec, 'marker')), 'the gate ran');
  }));

  tally(await test('an ungated claude step whose cwd is missing fails "no such cwd" with no session in step-start, and claude is never spawned', () => {
    const fx = setup();
    claudeJob(fx, 'think', [`cwd: ${path.join(fx.home, 'nope')}`]);
    assert.strictEqual(wrap(fx, ['think', '--trigger', 'manual']).code, 1);
    const { ss, se } = oneStep(fx);
    assert.ok(!('session' in ss), JSON.stringify(ss));
    assert.strictEqual(se.outcome, 'failed');
    assert.ok(String(se.why).startsWith('no such cwd'), se.why);
    assert.ok(!launched(fx), 'claude launched');
  }));

  tally(await test('G11 a gate that stops its wrapper and exits 0 → stopped, exit 143, not launched', () => {
    for (let k = 0; k < 3; k++) {
      const fx = setup();
      claudeJob(fx, 'gated', ['when: kill -TERM $PPID; exit 0']);
      assert.strictEqual(wrap(fx, ['gated', '--trigger', 'manual']).code, 143);
      const { ss, se } = oneStep(fx);
      assert.ok(!('session' in ss));
      assert.strictEqual(se.outcome, 'stopped');
      assert.ok(!launched(fx), 'claude launched');
    }
  }));

  tally(await test('a job name outside [a-z0-9-]+ is a usage error: exit 64, nothing logged, no path touched', () => {
    const fx = setup();
    for (const bad of ['../evil', 'Upper', '']) {
      assert.strictEqual(wrap(fx, [bad]).code, 64);
    }
    assert.strictEqual(wrap(fx, []).code, 64);
    assert.strictEqual(wrap(fx, ['ok', '--trigger', 'sometimes']).code, 64);
    assert.strictEqual(wrap(fx, ['ok', '--only']).code, 64);
    assert.strictEqual(wrap(fx, ['ok', '--only', '--trigger', 'manual']).code, 64);
    assert.ok(!fs.existsSync(path.join(fx.state, 'runs')));
  }));

  const A = 'aaaaaaaa-1111-4111-8111-111111111111';
  const B = 'bbbbbbbb-2222-4222-8222-222222222222';
  const C = 'cccccccc-3333-4333-8333-333333333333';
  const loginB = (fx: Fx): string => path.join(fx.home, '.claude-b');
  const signIn = (file: string, uuid: string): void => fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
  const choose = (fx: Fx, text: string): void => {
    fs.mkdirSync(path.join(fx.home, '.claude', 'dashboard'), { recursive: true });
    fs.writeFileSync(path.join(fx.home, '.claude', 'dashboard', 'accounts.json'), text);
  };
  const defaultIs = (fx: Fx, uuid: string | null): void => choose(fx, JSON.stringify({
    version: 1, defaultAccountUuid: uuid, accounts: [{ accountUuid: A, number: 1, addedAtMs: 1 }, { accountUuid: B, number: 2, addedAtMs: 1 }]
  }));
  /** A signed in to `~/.claude`, B to `~/.claude-b`, which shares the main transcripts. */
  const twoLogins = (): Fx => {
    const fx = setup();
    fs.mkdirSync(path.join(fx.home, '.claude', 'projects'), { recursive: true });
    fs.mkdirSync(loginB(fx));
    fs.symlinkSync(path.join(fx.home, '.claude', 'projects'), path.join(loginB(fx), 'projects'));
    signIn(path.join(fx.home, '.claude.json'), A);
    signIn(path.join(loginB(fx), '.claude.json'), B);
    return fx;
  };
  /** What a `when:` line, a script and claude itself were given; '-' when the variable is absent. */
  const givenTo = (fx: Fx, extra: Record<string, string | undefined> = {}): { when: string; script: string; claude: string } => {
    const probe = (name: string): string => `printf %s "\${CLAUDE_CONFIG_DIR--}" > "$FAKE_REC/${name}"`;
    claudeJob(fx, 'ask', [`when: ${probe('when')}`]);
    shellJob(fx, 'sh', probe('script'));
    for (const job of ['ask', 'sh']) assert.strictEqual(wrap(fx, [job, '--trigger', 'manual'], extra).code, 0, JSON.stringify(log(fx)));
    const env = fs.readFileSync(path.join(fx.rec, 'env'), 'utf8').split('\n').find((l) => l.startsWith('CLAUDE_CONFIG_DIR='));
    const read = (name: string): string => fs.readFileSync(path.join(fx.rec, name), 'utf8');
    return { when: read('when'), script: read('script'), claude: env?.slice('CLAUDE_CONFIG_DIR='.length) ?? '-' };
  };
  const all = (dir: string): { when: string; script: string; claude: string } => ({ when: dir, script: dir, claude: dir });

  tally(await test('default account B: `when:`, a script step and claude all get its folder', () => {
    const fx = twoLogins();
    defaultIs(fx, B);
    assert.deepStrictEqual(givenTo(fx), all(loginB(fx)));
  }));

  for (const [what, arrange] of [
    ['default account A', (fx: Fx) => defaultIs(fx, A)],
    ['no default chosen', (fx: Fx) => defaultIs(fx, null)],
    ['no accounts file', () => {}],
    ['a damaged accounts file with one login here', (fx: Fx) => { choose(fx, '{'); fs.rmSync(path.join(loginB(fx), '.claude.json')); }]
  ] as const) {
    tally(await test(`${what}: the main login, so the variable is absent even when the wrapper has it`, () => {
      const fx = twoLogins();
      arrange(fx);
      assert.deepStrictEqual(givenTo(fx, { CLAUDE_CONFIG_DIR: loginB(fx) }), all('-'));
    }));
  }

  for (const [what, text] of [
    ['cut short', `{"version":1,"defaultAccountUuid":"${B}"`],
    ['of another version', JSON.stringify({ version: 2, defaultAccountUuid: B, accounts: [] })],
    ['without a list', JSON.stringify({ version: 1, defaultAccountUuid: B })],
    ['with a bad entry beside a good one', JSON.stringify({
      version: 1, defaultAccountUuid: B, accounts: [{ accountUuid: A, number: 1, addedAtMs: 1 }, { accountUuid: B, number: 2, addedAtMs: 1, color: 3 }]
    })]
  ] as const) {
    tally(await test(`an accounts file ${what}, two logins here: every step fails and nothing runs on either`, () => {
      const fx = twoLogins();
      choose(fx, text);
      claudeJob(fx, 'ask', ['when: touch "$FAKE_REC/gate"']);
      shellJob(fx, 'sh', 'touch "$FAKE_REC/script"');
      for (const job of ['ask', 'sh']) assert.strictEqual(wrap(fx, [job, '--trigger', 'manual']).code, 1);
      const why = 'the default account cannot be read from accounts.json';
      assert.deepStrictEqual(ofKind(log(fx), 'step-end').map((r) => [r.outcome, r.why]), [['failed', why], ['failed', why]]);
      assert.deepStrictEqual(fs.readdirSync(fx.rec), []);
    }));
  }

  tally(await test('the only login in a ~/.claude-* folder: main through the variable the server passes on', () => {
    const fx = twoLogins();
    fs.rmSync(path.join(fx.home, '.claude.json'));
    assert.deepStrictEqual(givenTo(fx, { CLAUDE_CONFIG_DIR: loginB(fx) }), all(loginB(fx)));
  }));

  tally(await test('default account B in a folder only the server names: found through the variable the server passes on', () => {
    const fx = twoLogins();
    const work = path.join(fx.home, 'claude-work');
    fs.renameSync(loginB(fx), work);
    defaultIs(fx, B);
    assert.deepStrictEqual(givenTo(fx, { CLAUDE_CONFIG_DIR: work }), all(work));
  }));

  tally(await test('nobody signed in: the environment stays as it was', () => {
    const fx = setup();
    const dir = path.join(fx.home, 'cfg');
    assert.deepStrictEqual(givenTo(fx, { CLAUDE_CONFIG_DIR: dir }), all(dir));
  }));

  tally(await test('a default account without a login here fails every step and launches nothing; a skipped pin stays skipped', () => {
    const fx = twoLogins();
    defaultIs(fx, C);
    writePins(fx, ['a', 'b', 'c'].map((n) => ({ dirName: `-r-${n}`, name: n, path: repo(fx, n), listed: n !== 'b' })));
    claudeJob(fx, 'fan', ['foreach: pinned', 'when: touch "$FAKE_REC/gate"']);
    shellJob(fx, 'sh', 'touch "$FAKE_REC/script"');
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 1);
    assert.strictEqual(wrap(fx, ['sh', '--trigger', 'manual']).code, 1);
    const why = 'account is not signed in';
    assert.deepStrictEqual(ofKind(log(fx), 'step-end').map((r) => [r.outcome, r.why]),
      [['failed', why], ['skipped', 'pin unlisted'], ['failed', why], ['failed', why]]);
    assert.ok(ofKind(log(fx), 'step-start').every((r) => !('session' in r)), 'a step that never launched names no session');
    assert.deepStrictEqual(fs.readdirSync(fx.rec), []);
  }));

  tally(await test('a folder signed in to somebody else during the run fails the steps after it', () => {
    const fx = twoLogins();
    defaultIs(fx, B);
    writePins(fx, ['a', 'b'].map((n) => ({ dirName: `-r-${n}`, name: n, path: repo(fx, n), listed: true })));
    shellJob(fx, 'fan', `echo '{"oauthAccount":{"accountUuid":"${C}"}}' > "$CLAUDE_CONFIG_DIR/.claude.json"`, ['foreach: pinned']);
    assert.strictEqual(wrap(fx, ['fan', '--trigger', 'manual']).code, 1);
    assert.deepStrictEqual(ofKind(log(fx), 'step-end').map((r) => [r.outcome, r.why]),
      [['ok', undefined], ['failed', 'account folder holds another account']]);
  }));

  for (const [what, arrange] of [
    ['a real projects folder', (at: string) => fs.mkdirSync(at)], ['no projects folder', () => {}]
  ] as const) {
    tally(await test(`${what} in the default account's folder: refused, because its sessions would not be on the board, and no link is made`, () => {
      const fx = twoLogins();
      defaultIs(fx, B);
      const at = path.join(loginB(fx), 'projects');
      fs.unlinkSync(at);
      arrange(at);
      const before = fs.readdirSync(loginB(fx));
      claudeJob(fx, 'ask');
      assert.strictEqual(wrap(fx, ['ask', '--trigger', 'manual']).code, 1);
      assert.strictEqual(ofKind(log(fx), 'step-end')[0].why, 'account does not share its sessions');
      assert.deepStrictEqual(fs.readdirSync(loginB(fx)), before);
      assert.deepStrictEqual(fs.readdirSync(fx.rec), []);
    }));
  }

  for (const kid of kids) if (kid.exitCode === null && kid.signalCode === null) kid.kill('SIGKILL');
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
