/**
 * `runChild` (`server/lib/child-run.ts`) against real children. The defect it exists for (#862): a runner that waits for the child's `close` never settles when
 * the child ignores the signal, or when a grandchild keeps the pipes open. Every case that could hang is raced against {@link within}, so a hang is a failed
 * case and not a stuck suite.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { testAsync } from '../api-harness.js';
import { ChildTimeoutError, runChild, runChildOk, type ChildRunResult } from '../../server/lib/child-run.js';

/** Rejects when `p` has not settled within `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no result within ${ms} ms`)), ms); });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
}

const node = (script: string): [string, string[]] => [process.execPath, ['-e', script]];

/** Blocks the event loop, as a long synchronous scan does. */
const stall = (ms: number): void => { const end = Date.now() + ms; while (Date.now() < end) { /* busy-wait */ } };

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** True once `pid` is gone; false when it still runs after `ms`. */
async function gone(pid: number, ms = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (!alive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return !alive(pid);
}

/** Prints its pid, then runs on whatever SIGTERM says. A shell, not node: it is up and has printed long before the shortest limit used here. */
const STUBBORN = 'trap "" TERM; echo $$; while :; do sleep 0.05; done';

export async function run(): Promise<number> {
  console.log('\n=== child-run.ts ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-child-run-'));

  check(await testAsync('a child that exits 0 in time returns its output, both streams', async () => {
    const r = await within(runChild('sh', ['-c', 'printf héllo; printf oops >&2'], { timeoutMs: 5000 }), 5000);
    assert.deepStrictEqual(r, { code: 0, signal: null, stdout: 'héllo', stderr: 'oops', timedOut: false, error: null });
  }));

  check(await testAsync('a non-zero exit is a result, not an error', async () => {
    const r = await within(runChild('sh', ['-c', 'echo partial; exit 3'], { timeoutMs: 5000 }), 5000);
    assert.deepStrictEqual({ code: r.code, stdout: r.stdout, timedOut: r.timedOut, error: r.error }, { code: 3, stdout: 'partial\n', timedOut: false, error: null });
  }));

  check(await testAsync('cwd, env and input reach the child', async () => {
    const r = await within(runChild('sh', ['-c', 'pwd; echo "$CAD_X"; cat'], { timeoutMs: 5000, cwd: dir, env: { ...process.env, CAD_X: 'y' }, input: 'from stdin' }), 5000);
    assert.strictEqual(r.stdout, `${fs.realpathSync(dir)}\ny\nfrom stdin`);
  }));

  check(await testAsync('a missing binary gives an error at once, and never rejects', async () => {
    const started = Date.now();
    const r = await within(runChild('/nonexistent/cad-bin', [], { timeoutMs: 5000 }), 1000);
    assert.strictEqual((r.error as NodeJS.ErrnoException).code, 'ENOENT');
    assert.strictEqual(r.code, null);
    assert.strictEqual(r.timedOut, false);
    assert.ok(Date.now() - started < 1000);
  }));

  check(await testAsync('an argument spawn itself refuses (a NUL byte) is an error, not a throw', async () => {
    const r = await within(runChild('echo', ['a\0b'], { timeoutMs: 1000 }), 1000);
    assert.ok(r.error instanceof Error);
  }));

  check(await testAsync('a child that ignores SIGTERM settles within timeoutMs + graceMs and is dead afterwards', async () => {
    const started = Date.now();
    const r = await within(runChild('sh', ['-c', STUBBORN], { timeoutMs: 300, graceMs: 200, signal: 'SIGTERM' }), 3000);
    const took = Date.now() - started;
    assert.strictEqual(r.timedOut, true);
    assert.strictEqual(r.code, null);
    assert.ok(took >= 480 && took < 1000, `took ${took} ms`);
    const pid = Number(r.stdout.trim());
    assert.ok(pid > 1, `the child printed its pid: ${JSON.stringify(r.stdout)}`);
    assert.ok(await gone(pid), 'the child outlived its SIGKILL');
  }));

  check(await testAsync('the default signal is SIGKILL: the same child ends at timeoutMs, without the grace', async () => {
    const started = Date.now();
    const r = await within(runChild('sh', ['-c', `exec ${process.execPath} -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"`], { timeoutMs: 300, graceMs: 2000 }), 4000);
    assert.deepStrictEqual({ timedOut: r.timedOut, code: r.code, signal: r.signal }, { timedOut: true, code: null, signal: 'SIGKILL' });
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  }));

  check(await testAsync('a grandchild holding the pipes after the child is gone does not hold the call', async () => {
    const started = Date.now();
    const r = await within(runChild('sh', ['-c', 'sleep 4 & echo started; exit 0'], { timeoutMs: 300, graceMs: 100 }), 2500);
    assert.strictEqual(r.timedOut, true);
    assert.strictEqual(r.stdout, 'started\n');
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  }));

  check(await testAsync('a child that ends by itself during the grace returns its real code and output', async () => {
    const r = await within(runChild('sh', ['-c', 'trap "echo cleaned; exit 7" TERM; while :; do sleep 0.05; done'], { timeoutMs: 300, graceMs: 2000, signal: 'SIGTERM' }), 4000);
    assert.deepStrictEqual(r, { code: 7, signal: null, stdout: 'cleaned\n', stderr: '', timedOut: false, error: null });
  }));

  check(await testAsync('output over maxBuffer ends the child and gives an error; output of exactly maxBuffer does not', async () => {
    const over = await within(runChild(...node('console.log(process.pid); setInterval(() => process.stdout.write("x".repeat(4096)), 1)'), { timeoutMs: 20_000, maxBuffer: 64 * 1024 }), 5000);
    assert.strictEqual((over.error as NodeJS.ErrnoException).code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    assert.strictEqual(over.code, null);
    assert.ok(await gone(Number(over.stdout.split('\n')[0])), 'the child outlived the limit');
    const exact = await within(runChild('sh', ['-c', 'printf 12345'], { timeoutMs: 5000, maxBuffer: 5 }), 5000);
    assert.deepStrictEqual({ code: exact.code, stdout: exact.stdout, error: exact.error }, { code: 0, stdout: '12345', error: null });
  }));

  check(await testAsync('discardStderr: a child noisier than maxBuffer on stderr is not ended for it', async () => {
    const r = await within(runChild(...node('process.stderr.write("e".repeat(50000)); process.stdout.write("text")'), { timeoutMs: 20_000, maxBuffer: 1000, discardStderr: true }), 10_000);
    assert.deepStrictEqual(r, { code: 0, signal: null, stdout: 'text', stderr: '', timedOut: false, error: null });
  }));

  check(await testAsync('an abort kills the child and settles at once; an already aborted signal starts nothing', async () => {
    const ctl = new AbortController();
    const started = Date.now();
    const pending = runChild('sh', ['-c', STUBBORN], { timeoutMs: 20_000, signal: 'SIGTERM', abort: ctl.signal });
    setTimeout(() => ctl.abort(), 200);
    const r = await within(pending, 3000);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.strictEqual(r.timedOut, false);
    assert.ok(r.error);
    assert.ok(await gone(Number(r.stdout.trim())), 'the child outlived the abort');
    const marker = path.join(dir, 'ran');
    const late = await within(runChild('touch', [marker], { timeoutMs: 1000, abort: ctl.signal }), 1000);
    assert.ok(late.error);
    assert.strictEqual(fs.existsSync(marker), false);
  }));

  // Under the 8,192 bytes that macOS buffers for a child's stdout: a child that prints more is still writing, not finished, while nobody reads.
  const PRINTS = 'process.stdout.write("y".repeat(4000)); process.stderr.write("note")';
  const whole = (r: ChildRunResult): void => {
    assert.deepStrictEqual({ code: r.code, bytes: r.stdout.length, stderr: r.stderr, timedOut: r.timedOut, error: r.error },
      { code: 0, bytes: 4000, stderr: 'note', timedOut: false, error: null });
  };

  // #168: the timer comes due before the exit of a child that finished long ago is read.
  check(await testAsync('the event loop stalled past timeoutMs: a child that exited 0 meanwhile is a success with its output', async () => {
    const pending = runChild(...node(PRINTS), { timeoutMs: 200 });
    stall(800);
    whole(await within(pending, 3000));
  }));

  // The second stall sits in a timer due in the same turn, so the grace runs out as well before the loop has read anything from the child.
  check(await testAsync('the event loop stalled past timeoutMs and again past the grace: still a success with its output', async () => {
    const pending = runChild(...node(PRINTS), { timeoutMs: 200, graceMs: 100 });
    setTimeout(() => stall(400), 200);
    stall(800);
    whole(await within(pending, 3000));
  }));

  check(await testAsync('runChildOk: stdout on exit 0, a rejection naming the command, its stderr and its code otherwise', async () => {
    assert.strictEqual(await within(runChildOk('printf', ['hi'], { timeoutMs: 5000 }), 5000), 'hi');
    await assert.rejects(within(runChildOk('sh', ['-c', 'echo why >&2; exit 4'], { timeoutMs: 5000 }), 5000),
      (e: Error & { code?: unknown }) => e.message === 'Command failed: sh -c echo why >&2; exit 4\nwhy\n' && e.code === 4);
    await assert.rejects(within(runChildOk('/nonexistent/cad-bin', [], { timeoutMs: 5000 }), 5000), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
    await assert.rejects(within(runChildOk('sleep', ['5'], { timeoutMs: 100 }), 2000),
      (e: unknown) => e instanceof ChildTimeoutError && e.message === 'sleep timed out after 100 ms');
  }));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nchild-run: ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await run() > 0 ? 1 : 0);
