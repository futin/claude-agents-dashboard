import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  FAIL_TTL_MS, LAUNCH_TTL_MS, NAME_CAP, PERMISSION_MODES, PROMPT_CAP, PROMPT_PREVIEW_CAP,
  DESKTOP_KICKOFF_PROMPT, MAX_LAUNCHING, RESUME_RAIL_MS, SUGGEST_MARKER_PROMPT, STDERR_TAIL_CAP, STOP_GRACE_MS, adoptLaunched, buildSpawnArgs, copyName,
  clampPermission, escalateStop, forceStopSession, hasLiveChild, launch, launchRailFull, ownsLiveChild, launchEntryState, listLaunching,
  parseSpawnRequest, probeSpawn, resetLaunches, resumePermission, stoppedSessions, resetSpawnProbe, setGroupKiller, setSpawnProbeClock,
  setSpawnProbeTimeoutMs, setSpawner, stopSession, stopStates
} from '../../server/lib/spawn.js';
import { toPermissionMode } from '../../server/lib/config.js';
import type { Config } from '../../server/lib/config.js';
import type { SpawnInput, Spawner } from '../../server/lib/spawn.js';
import type { PermissionMode, ProjectRef } from '../../shared/types.js';
import type { ChildProcess } from 'node:child_process';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A stand-in CLI that runs `body` (bash), appending a line to `counterFile` first, so a test can count its runs. */
function scriptBin(dir: string, name: string, counterFile: string, body: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/bash\necho x >> "${counterFile}"\n${body}\n`);
  fs.chmodSync(p, 0o755);
  return p;
}

/** Whether `pid` names a live process (a reaped child no longer does). */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Fixed test uuid — the exact value doesn't matter, only that it's echoed verbatim. */
const UUID = '11111111-1111-4111-8111-111111111111';

/** Shape check for a real `crypto.randomUUID()` (v4) result. */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Only the fields `probeSpawn`/`launch` read off `Config`. */
function cfg(over: Partial<Config> = {}): Config {
  return { claudeBin: '', spawnMaxPermission: 'auto', ...over } as Config;
}

/** A throwaway executable that appends one line to `counterFile` on every run, then exits 0. */
function countingBin(dir: string, name: string, counterFile: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/bash\necho x >> "${counterFile}"\nexit 0\n`);
  fs.chmodSync(p, 0o755);
  return p;
}

/** How many times `countingBin` has run, i.e. lines appended to `counterFile`. 0 if it never has. */
function countLines(file: string): number {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.length > 0).length;
}

/**
 * A recording stand-in for a child's stdin. Extends `EventEmitter` (a real
 * stream is one too) so a test can simulate its own `'error'` — e.g. an
 * EPIPE — independently of the child's own `'error'` event.
 */
class FakeStdin extends EventEmitter {
  writes: string[] = [];
  ended = false;
  write(chunk: string): boolean { this.writes.push(chunk); return true; }
  end(): void { this.ended = true; }
}

/**
 * A fake `ChildProcess`: a recording stdin, a plain emitter standing in for
 * stderr/exit/error, and a kill spy — exactly the surface `launch` touches.
 * Cast through `unknown` where a real `ChildProcess` is expected; no test
 * needs the rest of that interface.
 */
class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stderr = new EventEmitter();
  killSignals: string[] = [];
  unrefCalled = false;
  /**
   * The three fields `signalGroup`'s guard reads. A real child reports a pid
   * and keeps both codes null until it ends, so those are the defaults; a test
   * that emits `'exit'` sets `exitCode` first, the way a real child does.
   * `FAKE_PID` is deliberately > 1 — the pid guard's own tests override it.
   */
  pid: number | undefined = FAKE_PID;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(signal?: string): boolean { this.killSignals.push(signal ?? 'SIGTERM'); return true; }
  unref(): this { this.unrefCalled = true; return this; }
}

/** A plausible pid for a fake child. Never reaches a real `process.kill` — see `killerSpy`. */
const FAKE_PID = 4242;

/** One recorded group signal: the pid as `process.kill` would receive it (negated), and the signal. */
interface KillCall { pid: number; signal: string; }

/**
 * Install a recording group killer and hand back the calls it saw.
 *
 * Every stop test installs one. Without it the fake pids above would reach the
 * real `process.kill`, which on a developer's machine means signalling whatever
 * unrelated process happens to own pid 4242.
 */
function killerSpy(calls: KillCall[], onCall?: () => void): void {
  setGroupKiller((pid, signal) => {
    calls.push({ pid, signal });
    onCall?.();
  });
}

/** Launch one fake session and drive it to `running` via adoption. Returns its id and child. */
function runningSession(children: FakeChild[]): string {
  const id = launch(cfg(), REF, baseInput());
  assert.strictEqual(adoptLaunched([id]), 1);
  assert.strictEqual(children.length, 1);
  return id;
}

interface SpawnCall { command: string; args: string[]; options: Record<string, unknown>; }

/** A `Spawner` that records every call and hands back a fresh `FakeChild`. */
function fakeSpawner(calls: SpawnCall[], children: FakeChild[]): Spawner {
  return (command, args, options) => {
    calls.push({ command, args: args.slice(), options: { ...options } });
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  };
}

/** Run `fn` with `console.warn` captured, and return every line it wrote. */
function captureWarn(fn: () => void): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.warn = original; }
  return lines;
}

/**
 * Busy-wait until `Date.now()` has advanced by at least `ms`.
 *
 * `fail()` reads `Date.now()` itself and `failedAtMs` is deliberately absent
 * from the public `LaunchingSession` shape, so the only way to prove expiry is
 * measured from the *failure* rather than from the launch is to make the two
 * clocks genuinely differ — and this suite's runner is synchronous, so there is
 * nowhere to await. A few milliseconds, once.
 */
function spinMs(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* deliberate */ }
}

/** A recently-active project fixture — the shape `launch` reads off `ProjectRef`. */
const REF: ProjectRef = { dirName: 'enc-demo', name: 'demo-project', path: '/tmp/demo-project', lastActiveMs: Date.now() };

/** A minimal valid `launch` input, overridable per test. */
function baseInput(over: Partial<Omit<SpawnInput, 'sessionId'>> = {}): Omit<SpawnInput, 'sessionId'> {
  return { prompt: 'do the thing', permissionMode: 'auto', ...over };
}

export async function run(): Promise<number> {
  console.log('\n=== spawn.ts ===\n');
  let p = 0, f = 0;

  /* -------------------------------------------------------------- constants */

  if (test('caps match the spec verbatim', () => {
    assert.strictEqual(PROMPT_CAP, 4000);
    assert.strictEqual(NAME_CAP, 60);
  })) p++; else f++;

  /* ------------------------------------------------------------ clampPermission */

  const LADDER: Array<{ requested: unknown; ceiling: unknown; expected: PermissionMode; why: string }> = [
    { requested: 'bypassPermissions', ceiling: 'auto', expected: 'auto',
      why: 'the browser cannot escalate past the host' },
    { requested: 'plan', ceiling: 'auto', expected: 'plan',
      why: 'asking for less than the ceiling is always allowed' },
    { requested: 'auto', ceiling: 'plan', expected: 'plan',
      why: 'a lowered ceiling lowers everything' },
    { requested: 'auto', ceiling: 'auto', expected: 'auto', why: 'equal is a no-op' },
    { requested: 'bypassPermissions', ceiling: 'bypassPermissions', expected: 'bypassPermissions',
      why: 'an opted-in host can reach the top' },
    { requested: 'nonsense', ceiling: 'auto', expected: 'auto',
      why: 'unknown request falls to the default, never to the top' },
    { requested: 'auto', ceiling: 'nonsense', expected: 'auto',
      why: 'unknown ceiling falls to the default, never to the top' },
    { requested: undefined, ceiling: 'plan', expected: 'plan',
      why: 'absent request defaults to auto, then clamps' }
  ];
  for (const { requested, ceiling, expected, why } of LADDER) {
    if (test(`clampPermission(${JSON.stringify(requested)}, ${JSON.stringify(ceiling)}) -> ${expected} (${why})`, () => {
      assert.strictEqual(clampPermission(requested, ceiling), expected);
    })) p++; else f++;
  }

  /* ----------------------------------------------------------- resumePermission */

  // #764: a resume with no mode named takes the recorded one; `default`/`dontAsk` resume at the ladder's floor, never at parse's `auto`.
  const RESUMES: Array<{ recorded: string | null; ceiling: unknown; fallback: PermissionMode; expected: PermissionMode }> = [
    { recorded: 'plan', ceiling: 'auto', fallback: 'auto', expected: 'plan' },
    { recorded: 'bypassPermissions', ceiling: 'auto', fallback: 'auto', expected: 'auto' },
    { recorded: 'default', ceiling: 'bypassPermissions', fallback: 'auto', expected: 'plan' },
    { recorded: 'dontAsk', ceiling: 'auto', fallback: 'auto', expected: 'plan' },
    { recorded: 'turbo', ceiling: 'auto', fallback: 'auto', expected: 'auto' },
    { recorded: null, ceiling: 'auto', fallback: 'acceptEdits', expected: 'acceptEdits' }
  ];
  for (const { recorded, ceiling, fallback, expected } of RESUMES) {
    if (test(`resumePermission(${JSON.stringify(recorded)}, ${JSON.stringify(ceiling)}, ${JSON.stringify(fallback)}) -> ${expected}`, () => {
      assert.strictEqual(resumePermission(recorded, ceiling, fallback), expected);
    })) p++; else f++;
  }

  /* ------------------------------------------------ toPermissionMode (config.ts)

     One layer above clampPermission: the ceiling knob itself, validated at
     config load. It bounds the whole feature's blast radius, and it was added
     *because* a bare cast let `SPAWN_MAX_PERMISSION=Plan` silently raise an
     intended `plan` ceiling two rungs to `auto`. `isPermissionMode` is private
     to config.ts and hand-writes a second literal copy of the mode set, so the
     first case below is what catches it drifting from `PERMISSION_MODES`. */

  if (test('toPermissionMode keeps every PERMISSION_MODES value verbatim, silently (drift guard)', () => {
    for (const mode of PERMISSION_MODES) {
      const warnings = captureWarn(() => {
        assert.strictEqual(toPermissionMode(mode, 'plan'), mode, `${mode} should survive unchanged`);
      });
      assert.deepStrictEqual(warnings, [], `${mode} is valid — nothing to warn about`);
    }
  })) p++; else f++;

  if (test('toPermissionMode: absent, empty, blank and non-string all mean "unset" — fallback, no warning', () => {
    for (const value of [undefined, null, '', '   ', 42, {}]) {
      const warnings = captureWarn(() => {
        assert.strictEqual(toPermissionMode(value, 'acceptEdits'), 'acceptEdits');
      });
      assert.deepStrictEqual(warnings, [], `${JSON.stringify(value)} is the ordinary unset case`);
    }
  })) p++; else f++;

  if (test('toPermissionMode: "Plan" (the capitalization typo) falls back AND warns, naming value and fallback', () => {
    const warnings = captureWarn(() => {
      // The regression: this used to reach a bare cast, so the ceiling rose
      // from the intended `plan` to `auto` — two rungs, permissive direction,
      // nothing printed anywhere.
      assert.strictEqual(toPermissionMode('Plan', 'auto'), 'auto');
    });
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /Plan/);
    assert.match(warnings[0], /auto/);
  })) p++; else f++;

  if (test('toPermissionMode: an unrecognized value warns and never reaches the top of the ladder', () => {
    const warnings = captureWarn(() => {
      assert.strictEqual(toPermissionMode('nonsense', 'plan'), 'plan');
    });
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /nonsense/);
  })) p++; else f++;

  /* ------------------------------------------------------------ parseSpawnRequest */

  if (test('prompt is trimmed; permissionMode defaults to auto', () => {
    const r = parseSpawnRequest({ prompt: '  do it  ' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) {
      assert.strictEqual(r.input.prompt, 'do it');
      assert.strictEqual(r.input.permissionMode, 'auto');
    }
  })) p++; else f++;

  if (test('an empty or blank prompt is refused, naming the prompt', () => {
    for (const body of [{ prompt: '' }, { prompt: '   ' }]) {
      const r = parseSpawnRequest(body, 'auto');
      assert.strictEqual(r.ok, false);
      if (!r.ok) assert.match(r.error, /prompt/i);
    }
  })) p++; else f++;

  if (test('a 4000-char prompt is accepted — the cap is inclusive', () => {
    const r = parseSpawnRequest({ prompt: 'a'.repeat(4000) }, 'auto');
    assert.strictEqual(r.ok, true);
  })) p++; else f++;

  if (test('a 4001-char prompt is refused', () => {
    const r = parseSpawnRequest({ prompt: 'a'.repeat(4001) }, 'auto');
    assert.strictEqual(r.ok, false);
  })) p++; else f++;

  if (test('a non-object body (null, string, number) is refused', () => {
    for (const body of [null, 'a string', 42]) {
      assert.strictEqual(parseSpawnRequest(body, 'auto').ok, false);
    }
  })) p++; else f++;

  if (test('an unrecognized model is dropped, not fatal', () => {
    const r = parseSpawnRequest({ prompt: 'x', model: 'gpt-4' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.model, undefined);
  })) p++; else f++;

  if (test('a recognized model is kept', () => {
    const r = parseSpawnRequest({ prompt: 'x', model: 'opus' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.model, 'opus');
  })) p++; else f++;

  if (test('an unrecognized effort is dropped, not fatal', () => {
    const r = parseSpawnRequest({ prompt: 'x', effort: 'ludicrous' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.effort, undefined);
  })) p++; else f++;

  if (test('a name in the allowed charset is kept', () => {
    const r = parseSpawnRequest({ prompt: 'x', name: 'nightly build-2' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.name, 'nightly build-2');
  })) p++; else f++;

  if (test('a name outside the allowed charset is dropped', () => {
    const r = parseSpawnRequest({ prompt: 'x', name: 'x"; rm -rf /; echo "' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.name, undefined);
  })) p++; else f++;

  if (test('a name may not start with a hyphen — "-p" must never become the value of -n', () => {
    for (const name of ['-p', '--model', '-', '_x', ' leading space']) {
      const r = parseSpawnRequest({ prompt: 'x', name }, 'auto');
      assert.ok(r.ok);
      if (r.ok) assert.strictEqual(r.input.name, undefined, `${JSON.stringify(name)} should be dropped`);
    }
  })) p++; else f++;

  if (test('a dotted version-style name is kept (it used to be silently dropped)', () => {
    const r = parseSpawnRequest({ prompt: 'x', name: 'v1.2 release' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.name, 'v1.2 release');
  })) p++; else f++;

  if (test('a name over NAME_CAP is dropped; exactly NAME_CAP is kept', () => {
    const over = parseSpawnRequest({ prompt: 'x', name: 'a'.repeat(61) }, 'auto');
    assert.ok(over.ok);
    if (over.ok) assert.strictEqual(over.input.name, undefined);

    const exact = parseSpawnRequest({ prompt: 'x', name: 'a'.repeat(60) }, 'auto');
    assert.ok(exact.ok);
    if (exact.ok) assert.strictEqual(exact.input.name, 'a'.repeat(60));
  })) p++; else f++;

  if (test('the ceiling clamps a requested permissionMode', () => {
    const r = parseSpawnRequest({ prompt: 'x', permissionMode: 'bypassPermissions' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.permissionMode, 'auto');
  })) p++; else f++;

  if (test('an unrecognized permissionMode clamps to the default', () => {
    const r = parseSpawnRequest({ prompt: 'x', permissionMode: 'manual' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.permissionMode, 'auto');
  })) p++; else f++;

  if (test('account and copy: kept when well formed, 400 texts otherwise', () => {
    const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';
    const err = (body: unknown): string | null => { const r = parseSpawnRequest(body, 'auto'); return r.ok ? null : r.error; };
    const fresh = parseSpawnRequest({ prompt: 'x', account: ACC }, 'auto');
    assert.ok(fresh.ok && fresh.account === ACC && !('copy' in fresh));
    const plain = parseSpawnRequest({ prompt: 'x' }, 'auto');
    assert.ok(plain.ok && !('account' in plain) && !('copy' in plain));
    const copy = parseSpawnRequest({ prompt: 'x', resume: UUID, account: ACC, copy: true }, 'auto');
    assert.ok(copy.ok && copy.copy === true && copy.account === ACC && copy.resumeId === UUID);
    for (const account of [7, '', {}, null]) assert.strictEqual(err({ prompt: 'x', account }), 'bad account', JSON.stringify(account));
    assert.strictEqual(err({ resume: UUID, surface: 'desktop', account: ACC }), 'account cannot be set on a hand-over');
    for (const copy of ['true', 1, null, {}]) assert.strictEqual(err({ prompt: 'x', resume: UUID, account: ACC, copy }), 'bad copy', String(copy));
    assert.strictEqual(err({ prompt: 'x', copy: true, account: ACC }), 'copy needs resume and account');
    assert.strictEqual(err({ prompt: 'x', copy: true, resume: UUID }), 'copy needs resume and account');
  })) p++; else f++;

  if (test('remoteControl: true is kept', () => {
    const r = parseSpawnRequest({ prompt: 'x', remoteControl: true }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.remoteControl, true);
  })) p++; else f++;

  if (test('an absent or non-boolean remoteControl normalizes to false (fail-soft)', () => {
    for (const body of [{ prompt: 'x' }, { prompt: 'x', remoteControl: 'yes' }, { prompt: 'x', remoteControl: 1 }]) {
      const r = parseSpawnRequest(body, 'auto');
      assert.ok(r.ok);
      if (r.ok) assert.strictEqual(r.input.remoteControl, false, `${JSON.stringify(body)} should normalize to false`);
    }
  })) p++; else f++;

  if (test('oneShot: true is kept', () => {
    const r = parseSpawnRequest({ prompt: 'x', oneShot: true }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.oneShot, true);
  })) p++; else f++;

  if (test('an absent or non-boolean oneShot normalizes to false (fail-soft)', () => {
    for (const body of [{ prompt: 'x' }, { prompt: 'x', oneShot: 'yes' }, { prompt: 'x', oneShot: 1 }]) {
      const r = parseSpawnRequest(body, 'auto');
      assert.ok(r.ok);
      if (r.ok) assert.strictEqual(r.input.oneShot, false, `${JSON.stringify(body)} should normalize to false`);
    }
  })) p++; else f++;

  /* ------------------------------------------------------------ buildSpawnArgs */

  /** The question tool: `claude -p` leaves AskUserQuestion out unless something can answer a prompt. The flag also brings the plan tools, whose card no phone can approve. */
  const ASK_TOOL = ['--permission-prompt-tool', 'stdio', '--disallowedTools', 'EnterPlanMode,ExitPlanMode'];

  if (test('minimal input builds exactly the fixed elements', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto' });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL]);
  })) p++; else f++;

  if (test('no argv element carries the prompt text (stdin regression guard)', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto' });
    assert.ok(args.every(a => !a.includes('hi')));
  })) p++; else f++;

  if (test('a model appends --model as its own pair', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', model: 'opus' });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '--model', 'opus']);
  })) p++; else f++;

  if (test('an effort appends --effort as its own pair', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', effort: 'high' });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '--effort', 'high']);
  })) p++; else f++;

  if (test('a name appends -n as one array element, not split on its space', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', name: 'nightly build' });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '-n', 'nightly build']);
    assert.strictEqual(args[args.length - 1], 'nightly build');
  })) p++; else f++;

  if (test('remoteControl with a name passes the name as the flag value, so the account registration is not auto-named', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', name: 'nightly build', remoteControl: true });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '-n', 'nightly build', '--remote-control', 'nightly build']);
  })) p++; else f++;

  if (test('remoteControl without a name appends the bare flag last', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', remoteControl: true });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '--remote-control']);
  })) p++; else f++;

  if (test('remoteControl: false emits no flag — argv identical to the minimal build', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', remoteControl: false });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL]);
  })) p++; else f++;

  if (test('kickoff appends the desktop system prompt and switches the snapshot off, last', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const, model: 'opus' };
    const args = buildSpawnArgs({ ...base, kickoff: true });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', '--model', 'opus', '--append-system-prompt', DESKTOP_KICKOFF_PROMPT, '--system-prompt-snapshot', 'off']);
  })) p++; else f++;

  if (test('no kickoff emits neither flag', () => {
    const args = buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', kickoff: false });
    assert.ok(!args.includes('--append-system-prompt') && !args.includes('--system-prompt-snapshot'));
  })) p++; else f++;

  if (test('the kickoff text cannot be read as a session id by the ps scan', () => {
    assert.ok(!/--(?:session-id|resume)/.test(DESKTOP_KICKOFF_PROMPT));
  })) p++; else f++;

  if (test('parseSpawnRequest drops a client-sent kickoff: only the desktop route sets it', () => {
    const r = parseSpawnRequest({ project: 'p', prompt: 'hi', kickoff: true }, 'auto');
    assert.ok(r.ok && !('kickoff' in r.input));
  })) p++; else f++;

  if (test('settingsFile appends exactly one --settings pair, last — after the kickoff pair', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const, model: 'opus', name: 'n', remoteControl: true };
    const args = buildSpawnArgs({ ...base, settingsFile: '/s/.plugin-trim/x.json' });
    assert.deepStrictEqual(args, [...buildSpawnArgs(base), '--settings', '/s/.plugin-trim/x.json']);
    assert.strictEqual(args.filter(a => a === '--settings').length, 1);
    const withKickoff = buildSpawnArgs({ ...base, kickoff: true, settingsFile: '/s/x.json' });
    assert.deepStrictEqual(withKickoff, [...buildSpawnArgs({ ...base, kickoff: true }), '--settings', '/s/x.json']);
    const resumed = buildSpawnArgs({ ...base, resume: true, settingsFile: '/s/x.json' });
    assert.deepStrictEqual(resumed.slice(-2), ['--settings', '/s/x.json']);
  })) p++; else f++;

  if (test('suggestMarker appends the marker prompt pair, fresh and resume; settingsFile stays last; kickoff wins', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const, model: 'opus', name: 'n', remoteControl: true };
    const pair = ['--append-system-prompt', SUGGEST_MARKER_PROMPT, '--system-prompt-snapshot', 'off'];
    assert.deepStrictEqual(buildSpawnArgs({ ...base, suggestMarker: true }), [...buildSpawnArgs(base), ...pair]);
    assert.deepStrictEqual(buildSpawnArgs({ ...base, resume: true, suggestMarker: true }), [...buildSpawnArgs({ ...base, resume: true }), ...pair]);
    assert.deepStrictEqual(buildSpawnArgs({ ...base, suggestMarker: true, settingsFile: '/s/x.json' }), [...buildSpawnArgs(base), ...pair, '--settings', '/s/x.json']);
    const kick = buildSpawnArgs({ ...base, suggestMarker: true, kickoff: true });
    assert.deepStrictEqual(kick, buildSpawnArgs({ ...base, kickoff: true }));
    assert.strictEqual(kick.filter(a => a === '--append-system-prompt').length, 1);
    assert.strictEqual(kick[kick.indexOf('--append-system-prompt') + 1], DESKTOP_KICKOFF_PROMPT);
    assert.ok(!buildSpawnArgs(base).includes('--append-system-prompt'));
    assert.ok(SUGGEST_MARKER_PROMPT.includes('<!-- suggest:') && SUGGEST_MARKER_PROMPT.split(/\s+/).length <= 70);
  })) p++; else f++;

  if (test('no settingsFile: argv carries no --settings, for every flag combination', () => {
    const shapes = [{}, { model: 'opus' }, { effort: 'high', name: 'n' }, { remoteControl: true }, { kickoff: true }, { resume: true }, { settingsFile: '' }];
    for (const extra of shapes) {
      assert.ok(!buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'auto', ...extra }).includes('--settings'), JSON.stringify(extra));
    }
  })) p++; else f++;

  if (test('the question tool: on a fresh launch, a resume, a copy and a one-shot; never on a desktop kickoff', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const };
    const has = (args: string[]) => ASK_TOOL.every((a, i) => args[args.indexOf(ASK_TOOL[0]) + i] === a);
    for (const extra of [{}, { resume: true }, { copyFrom: '99999999-9999-4999-8999-999999999999' }, { oneShot: true }]) {
      assert.ok(has(buildSpawnArgs({ ...base, ...extra })), JSON.stringify(extra));
    }
    const kick = buildSpawnArgs({ ...base, kickoff: true });
    assert.ok(!kick.includes('--permission-prompt-tool') && !kick.includes('--disallowedTools'), kick.join(' '));
  })) p++; else f++;

  if (test('parseSpawnRequest carries trimPlugins: true and a valid keepPlugins as trim', () => {
    const r = parseSpawnRequest({ prompt: 'x', trimPlugins: true, keepPlugins: ['timify-jira', 'timify-jira'] }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.deepStrictEqual(r.trim, { keep: ['timify-jira'] });
    const bare = parseSpawnRequest({ prompt: 'x', trimPlugins: true }, 'auto');
    assert.ok(bare.ok && bare.trim && bare.trim.keep.length === 0, 'no keepPlugins is an empty keep list');
  })) p++; else f++;

  if (test('parseSpawnRequest: trimPlugins other than literal true is off', () => {
    for (const trimPlugins of ['true', 1, false, undefined]) {
      const r = parseSpawnRequest({ prompt: 'x', trimPlugins, keepPlugins: ['a'] }, 'auto');
      assert.ok(r.ok && !('trim' in r), JSON.stringify(trimPlugins));
    }
  })) p++; else f++;

  if (test('parseSpawnRequest: a malformed keepPlugins turns the trim off and warns, the request still ok', () => {
    const prevWarn = console.warn;
    const warns: string[] = [];
    console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
    try {
      for (const keepPlugins of ['x', Array.from({ length: 33 }, (_, i) => `p${i}`), ['a b']]) {
        warns.length = 0;
        const r = parseSpawnRequest({ prompt: 'x', trimPlugins: true, keepPlugins }, 'auto');
        assert.ok(r.ok, 'never a 400');
        assert.ok(!('trim' in r), `trim off for ${JSON.stringify(keepPlugins).slice(0, 40)}`);
        assert.strictEqual(warns.length, 1, 'one warn');
      }
    } finally {
      console.warn = prevWarn;
    }
  })) p++; else f++;

  if (test('parseSpawnRequest: desktop and resume carry no trim; a client-sent settingsFile is dropped', () => {
    const desk = parseSpawnRequest({ prompt: 'x', surface: 'desktop', trimPlugins: true, keepPlugins: ['a'] }, 'auto');
    assert.ok(desk.ok && !('trim' in desk));
    const over = parseSpawnRequest({ resume: UUID, surface: 'desktop', trimPlugins: true }, 'auto');
    assert.ok(over.ok && !('trim' in over));
    const resumed = parseSpawnRequest({ prompt: 'x', resume: UUID, trimPlugins: true }, 'auto');
    assert.ok(resumed.ok && !('trim' in resumed), 'a resume keeps its first launch’s plugin set');
    const smuggled = parseSpawnRequest({ prompt: 'x', settingsFile: '/etc/evil.json' }, 'auto');
    assert.ok(smuggled.ok && !('settingsFile' in smuggled.input));
  })) p++; else f++;

  if (test('worktree appends --worktree last, after the settings pair; without one the argv is as it was', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const, name: 'Build invoice export', remoteControl: true };
    const plain = ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '-n', 'Build invoice export', '--remote-control', 'Build invoice export'];
    assert.deepStrictEqual(buildSpawnArgs(base), plain);
    assert.deepStrictEqual(buildSpawnArgs({ ...base, worktree: 'build-invoice-export-ab12' }), [...plain, '--worktree', 'build-invoice-export-ab12']);
    assert.deepStrictEqual(
      buildSpawnArgs({ ...base, settingsFile: '/s/x.json', worktree: 'w-ab12' }), [...plain, '--settings', '/s/x.json', '--worktree', 'w-ab12']);
  })) p++; else f++;

  if (test('parseSpawnRequest drops a client-sent worktree: only a proposed task sets it', () => {
    const r = parseSpawnRequest({ prompt: 'x', worktree: 'w-ab12' }, 'auto');
    assert.ok(r.ok && !('worktree' in r.input));
  })) p++; else f++;

  if (test('copyFrom forks the original into an id of its own, everything else as for a new session', () => {
    const O = '99999999-9999-4999-8999-999999999999';
    assert.deepStrictEqual(
      buildSpawnArgs({ sessionId: UUID, prompt: 'hi', permissionMode: 'plan', copyFrom: O, name: 'Copy of "Grün" x' }),
      ['-p', '--resume', O, '--fork-session', '--session-id', UUID, '--permission-mode', 'plan', ...ASK_TOOL, '-n', 'Copy of "Grün" x']);
  })) p++; else f++;

  if (test('copyName: the session name else the project, control characters as spaces, NAME_CAP in total', () => {
    assert.strictEqual(copyName('Grün "a"/b', 'proj'), 'Copy of Grün "a"/b');
    assert.strictEqual(copyName(null, 'proj'), 'Copy of proj');
    assert.strictEqual(copyName(' \n ', 'proj'), 'Copy of proj');
    assert.strictEqual(copyName('a\nb\tc\u0007d\u2028e', 'proj'), 'Copy of a b c d e');
    const cut = copyName('x'.repeat(100), 'proj');
    assert.strictEqual(cut, `Copy of ${'x'.repeat(52)}`);
    assert.strictEqual(copyName(`${'x'.repeat(51)}😀tail`, 'proj'), `Copy of ${'x'.repeat(51)}`, 'never half an emoji');
  })) p++; else f++;

  if (test('oneShot adds nothing to argv — it travels as an env var, not a CLI flag', () => {
    const base = { sessionId: UUID, prompt: 'hi', permissionMode: 'auto' as const, model: 'opus', name: 'n' };
    assert.deepStrictEqual(buildSpawnArgs({ ...base, oneShot: true }), buildSpawnArgs(base));
  })) p++; else f++;

  // NOTE ON THE COUNT: the brief's Step 1 table claims length 13 for "all
  // three optional knobs at once." SpawnInput has exactly three optional
  // fields — name, model, effort — each contributing one 2-element flag pair
  // on top of the always-present 5-element base (`-p`, the `--session-id`
  // pair, the `--permission-mode` pair). That arithmetic is 5 + 2*3 = 11, not
  // 13; reaching 13 would need a fourth optional flag pair that doesn't exist
  // anywhere in SpawnInput or in this module. This looks like the brief
  // double-counting `--permission-mode`'s pair (once as part of the 5-element
  // base, again as one of "four knobs"). Asserting the internally-consistent
  // value (11) here — see the task report for the full disagreement.
  if (test('all three optional knobs together: fixed order, 15 elements total', () => {
    const args = buildSpawnArgs({
      sessionId: UUID, prompt: 'hi', permissionMode: 'auto',
      model: 'opus', effort: 'high', name: 'nightly build'
    });
    assert.deepStrictEqual(args, [
      '-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL,
      '--model', 'opus', '--effort', 'high', '-n', 'nightly build'
    ]);
    assert.strictEqual(args.length, 15);

    // flag order is stable across repeated calls with the same input
    const again = buildSpawnArgs({
      sessionId: UUID, prompt: 'hi', permissionMode: 'auto',
      model: 'opus', effort: 'high', name: 'nightly build'
    });
    assert.deepStrictEqual(again, args);
  })) p++; else f++;

  if (test('empty-string knobs are absent, not empty flag values', () => {
    const args = buildSpawnArgs({
      sessionId: UUID, prompt: 'hi', permissionMode: 'auto', model: '', effort: '', name: ''
    });
    assert.deepStrictEqual(args, ['-p', '--session-id', UUID, '--permission-mode', 'auto', ...ASK_TOOL]);
    assert.strictEqual(args.length, 9);
  })) p++; else f++;

  /* ---------------------------------------------------------------- probeSpawn */

  resetSpawnProbe();

  if (await testAsync('probeSpawn: /bin/echo stands in for a working CLI', async () => {
    resetSpawnProbe();
    assert.strictEqual(await probeSpawn(cfg({ claudeBin: '/bin/echo' })), true);
  })) p++; else f++;

  if (await testAsync('probeSpawn: a nonexistent binary is false', async () => {
    resetSpawnProbe();
    assert.strictEqual(await probeSpawn(cfg({ claudeBin: '/nonexistent/claude' })), false);
  })) p++; else f++;

  if (await testAsync('probeSpawn: empty claudeBin never runs a process; the cache holds across configs; reset re-invokes', async () => {
    resetSpawnProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-probe-'));
    try {
      const counter = path.join(dir, 'count');
      const bin = countingBin(dir, 'claude-stub', counter);

      // An unconfigured server must not shell out at all.
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: '' })), false);
      assert.strictEqual(countLines(counter), 0);

      // First real probe of a working binary: true, exactly one invocation.
      resetSpawnProbe();
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), true);
      assert.strictEqual(countLines(counter), 1);

      // A different config on a later call: the cached true wins, no re-invoke.
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: '/nonexistent/other-claude' })), true);
      assert.strictEqual(countLines(counter), 1);

      // resetSpawnProbe drops the cache: the next call re-invokes.
      resetSpawnProbe();
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), true);
      assert.strictEqual(countLines(counter), 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      resetSpawnProbe();
    }
  })) p++; else f++;

  // #721: the probe is an async child — the request waits on it, the event loop does not.
  if (await testAsync('probeSpawn: a CLI that takes 1 s to answer never holds the event loop, and two callers share one run', async () => {
    resetSpawnProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-probe-'));
    try {
      const counter = path.join(dir, 'count');
      const bin = scriptBin(dir, 'slow-claude', counter, 'sleep 1\nexit 0');
      const order: string[] = [];
      const probe = probeSpawn(cfg({ claudeBin: bin })).then(v => { order.push('probe'); return v; });
      const second = probeSpawn(cfg({ claudeBin: bin }));
      setImmediate(() => order.push('immediate'));
      assert.strictEqual(await probe, true);
      assert.strictEqual(await second, true);
      assert.deepStrictEqual(order, ['immediate', 'probe']);
      assert.strictEqual(countLines(counter), 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      resetSpawnProbe();
    }
  })) p++; else f++;

  // #764: a failure is retried after PROBE_RETRY_MS (60 s), as `probeTranscribe` does, so a slow cold start at boot cannot disable spawn until restart.
  if (await testAsync('probeSpawn: a CLI exiting 1 is false; within 60 s no re-run; at +60 001 ms it re-runs', async () => {
    resetSpawnProbe();
    let clock = 1_000_000;
    setSpawnProbeClock(() => clock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-probe-'));
    try {
      const counter = path.join(dir, 'count');
      const bin = scriptBin(dir, 'bad-claude', counter, 'exit 1');
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), false);
      clock += 59_999;
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), false);
      assert.strictEqual(countLines(counter), 1, 'a failure inside the retry window must not re-run the probe');
      clock += 2;
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), false);
      assert.strictEqual(countLines(counter), 2, 'past the retry window the probe runs again');
    } finally {
      setSpawnProbeClock(null);
      fs.rmSync(dir, { recursive: true, force: true });
      resetSpawnProbe();
    }
  })) p++; else f++;

  if (await testAsync('probeSpawn: a nonexistent binary, then created, is true once the retry window passes', async () => {
    resetSpawnProbe();
    let clock = 1_000_000;
    setSpawnProbeClock(() => clock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-probe-'));
    try {
      const counter = path.join(dir, 'count');
      const bin = path.join(dir, 'late-claude');
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), false);
      countingBin(dir, 'late-claude', counter);
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), false, 'still inside the retry window');
      clock += 60_001;
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), true);
      assert.strictEqual(countLines(counter), 1);
    } finally {
      setSpawnProbeClock(null);
      fs.rmSync(dir, { recursive: true, force: true });
      resetSpawnProbe();
    }
  })) p++; else f++;

  if (await testAsync('probeSpawn: a CLI that hangs past the probe ceiling counts as present, its process is killed, and it is not re-run', async () => {
    resetSpawnProbe();
    // 800 ms, not less: a cold bash start alone took over 200 ms on macOS (2026-12-03), and the pid file must be written before the kill.
    setSpawnProbeTimeoutMs(800);
    let clock = 1_000_000;
    setSpawnProbeClock(() => clock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-probe-'));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); };
    try {
      const counter = path.join(dir, 'count');
      const pidFile = path.join(dir, 'pid');
      // `exec`, so the pid written is the process the probe holds, not a shell parent of it.
      const bin = scriptBin(dir, 'hung-claude', counter, `echo $$ > "${pidFile}"\nexec sleep 5`);
      const t0 = Date.now();
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), true);
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(pid > 0);
      const deadline = Date.now() + 1000;
      while (alive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(alive(pid), false, `pid ${pid} still running`);
      assert.ok(warnings.some(w => w.includes('claude probe timed out')), JSON.stringify(warnings));
      clock += 60_001;
      assert.strictEqual(await probeSpawn(cfg({ claudeBin: bin })), true);
      assert.strictEqual(countLines(counter), 1, 'a timeout is final, like a success');
    } finally {
      console.warn = warn;
      setSpawnProbeClock(null);
      setSpawnProbeTimeoutMs(null);
      fs.rmSync(dir, { recursive: true, force: true });
      resetSpawnProbe();
    }
  })) p++; else f++;

  /* ------------------------------------------------------------ launch store */

  resetLaunches();

  if (test('launch mints a v4-uuid session id and registers a launching entry', () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.match(id, UUID_V4_RE);
      const list = listLaunching();
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0].sessionId, id);
      assert.strictEqual(list[0].state, 'launching');
      assert.strictEqual(list[0].projectName, REF.name);
      assert.strictEqual(list[0].projectPath, REF.path);
      assert.ok(Number.isFinite(list[0].startedAtMs) && list[0].startedAtMs > 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a 300-character prompt is stored truncated to PROMPT_PREVIEW_CAP characters', () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      const longPrompt = 'x'.repeat(300);
      const id = launch(cfg(), REF, baseInput({ prompt: longPrompt }));
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.prompt.length, PROMPT_PREVIEW_CAP);
      assert.strictEqual(entry.prompt, longPrompt.slice(0, PROMPT_PREVIEW_CAP));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('adoptLaunched removes the entry and reports 1; an unknown id reports 0 and leaves it', () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(adoptLaunched(['some-other-id']), 0);
      assert.strictEqual(listLaunching().length, 1);
      assert.strictEqual(adoptLaunched([id]), 1);
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a nonzero exit with stderr marks the entry failed, with the exit code and message', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].stderr.emit('data', Buffer.from('boom'));
      children[0].emit('exit', 2, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.strictEqual(entry.exitCode, 2);
      assert.ok(entry.error!.includes('boom'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a secret in stderr is redacted in the error, at exit and after a later close (#1009)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const error = () => listLaunching().find(e => e.sessionId === id)!.error!;
      children[0].stderr.emit('data', Buffer.from('API_TOKEN=abc123 rejected'));
      children[0].emit('exit', 1, null);
      assert.strictEqual(error(), 'API_TOKEN=[redacted] rejected');
      children[0].stderr.emit('data', Buffer.from('\nPASSWORD=abc123'));
      children[0].emit('close', 1, null);
      assert.strictEqual(error(), 'API_TOKEN=[redacted] rejected\nPASSWORD=[redacted]');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a secret that the stderr cap cuts in two shows none of its value (#1009)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const after = ' ' + '.'.repeat(STDERR_TAIL_CAP - 4);
      children[0].stderr.emit('data', Buffer.from('API_TOKEN=abc123' + after));
      children[0].emit('exit', 1, null);
      const error = listLaunching().find(e => e.sessionId === id)!.error!;
      assert.ok(!/123/.test(error), error.slice(0, 40));
      assert.strictEqual(error.length, STDERR_TAIL_CAP);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a character split across two reads of stderr is whole in the error (#1008)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].stderr.emit('data', Buffer.from([0xe2, 0x9c]));
      children[0].stderr.emit('data', Buffer.from([0x93]));
      children[0].emit('exit', 1, null);
      assert.strictEqual(listLaunching().find(e => e.sessionId === id)!.error, '✓');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('an exit that arrives after adoption does not resurrect the entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(adoptLaunched([id]), 1);
      children[0].stderr.emit('data', Buffer.from('boom'));
      children[0].emit('exit', 2, null);
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  // #521: a child that exited 0 while `launching` has nothing to adopt — promoting it leaked a `running` entry for the process's life.
  if (test('adoptLaunched drops a launch whose child already exited cleanly, and counts 0', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      assert.strictEqual(launchEntryState(id), 'launching');
      assert.strictEqual(adoptLaunched([id]), 0);
      assert.strictEqual(launchEntryState(id), null);
      assert.strictEqual(hasLiveChild(id), false);
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('adoptLaunched still promotes a launch whose child is alive', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(adoptLaunched([id]), 1);
      assert.strictEqual(launchEntryState(id), 'running');
      assert.strictEqual(hasLiveChild(id), true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* ------------------------------------- #781: ownsLiveChild, the Stop hook's headless-hold gate */

  if (test('ownsLiveChild: true for a live launch before and after adoption, false once the child exits', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(launchEntryState(id), 'launching');
      assert.strictEqual(ownsLiveChild(id), true, 'a fresh launch not yet adopted is still this server\'s child');
      assert.strictEqual(adoptLaunched([id]), 1);
      assert.strictEqual(ownsLiveChild(id), true);
      children[0].exitCode = 0;
      assert.strictEqual(ownsLiveChild(id), false, 'a dead child is not owned');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('ownsLiveChild: a resume inside LAUNCH_TTL_MS is owned, where hasLiveChild says no', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(launchEntryState(UUID), 'launching');
      assert.strictEqual(hasLiveChild(UUID), false, 'the running-only predicate cannot see it yet');
      assert.strictEqual(ownsLiveChild(UUID), true, 'a short resumed turn must still hold at its first Stop');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('ownsLiveChild: false for an unknown id, a failed launch, and after resetLaunches', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      assert.strictEqual(ownsLiveChild(UUID), false, 'never launched');
      const failed = launch(cfg(), REF, baseInput());
      children[0].emit('error', new Error('spawn claude-nope ENOENT'));
      assert.strictEqual(launchEntryState(failed), 'failed');
      assert.strictEqual(ownsLiveChild(failed), false, 'a failed entry is not owned');
      const live = launch(cfg(), REF, baseInput());
      assert.strictEqual(ownsLiveChild(live), true);
      resetLaunches();
      assert.strictEqual(ownsLiveChild(live), false, 'a restart drops the handle');
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* --------------------------------------------------- failure paths: streams, error, close */

  if (test('a child "error" event (e.g. a typo in CLAUDE_BIN) marks the entry failed with no exit code', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].emit('error', new Error('spawn claude-nope ENOENT'));
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.strictEqual(entry.exitCode, undefined);
      assert.ok(entry.error!.includes('ENOENT'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  // Regression guard for an unhandled-stream-error crash (a real EPIPE took a
  // Node 22 process down with no listener here): a stream is its own
  // EventEmitter, so the child's own 'error' handler above does not cover it.
  // Without a listener, `.emit('error', ...)` throws; with one, it's just
  // handled — this proves the listener is attached and wired to the store.
  if (test('an error on the child stdin (e.g. EPIPE) marks the entry failed', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].stdin.emit('error', new Error('write EPIPE'));
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.ok(entry.error!.includes('EPIPE'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('an error on the child stderr stream marks the entry failed', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].stderr.emit('error', new Error('read EPIPE'));
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.ok(entry.error!.includes('EPIPE'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('stderr that keeps arriving after exit is captured by a later close event', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const child = children[0];
      // Node documents 'exit' as able to fire before stdio has finished
      // draining — transcribe.ts's own child runner reads on 'close' for
      // exactly this reason. Simulate more stderr landing in that gap.
      child.stderr.emit('data', Buffer.from('partial'));
      child.emit('exit', 1, null);
      child.stderr.emit('data', Buffer.from('-rest'));
      child.emit('close', 1, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.strictEqual(entry.exitCode, 1);
      assert.strictEqual(entry.error, 'partial-rest');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a spawn-failure close (negative code, no prior exit) does not clobber the error-event message', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg({ claudeBin: '/nonexistent/claude' }), REF, baseInput());
      const child = children[0];
      // A spawn that never started fires no 'exit' at all: only 'error',
      // then 'close' with a synthetic negative libuv code (e.g. -2 ENOENT).
      child.emit('error', new Error('spawn /nonexistent/claude ENOENT'));
      child.emit('close', -2, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.strictEqual(entry.exitCode, undefined);
      assert.ok(entry.error!.includes('ENOENT'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a close with code 0 does not re-fail an already-clean exit', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const child = children[0];
      // Stray, non-fatal stderr output alongside a code-0 exit must not flip
      // the entry to failed at 'close' either — same rule 'exit' applies.
      child.stderr.emit('data', Buffer.from('a stray warning, not a failure'));
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'launching');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('5000 characters of stderr is capped to STDERR_TAIL_CAP, keeping the tail', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const marker = '[[END]]';
      const long = 'a'.repeat(5000 - marker.length) + marker;
      children[0].stderr.emit('data', Buffer.from(long));
      children[0].emit('exit', 1, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.error!.length, STDERR_TAIL_CAP);
      assert.ok(entry.error!.endsWith(marker));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a clean exit (code 0) before adoption leaves the entry launching', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].emit('exit', 0, null);
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'launching');
    } finally { setSpawner(null); }
  })) p++; else f++;

  // #764: a resume holds a rail slot for its first RESUME_RAIL_MS only — `adoptLaunched` never settles it, so counting it until the TTL meant 60 s.
  if (test(`launchRailFull: ${MAX_LAUNCHING} live resumes fill the rail at once, and free it past RESUME_RAIL_MS while still listed`, () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      const ids = Array.from({ length: MAX_LAUNCHING }, (_, i) => `2222222${i}-2222-4222-8222-222222222222`);
      for (const id of ids) launch(cfg(), REF, baseInput({ resume: true }), id);
      const first = Math.min(...listLaunching().map(e => e.startedAtMs));
      const start = Math.max(...listLaunching().map(e => e.startedAtMs));
      assert.strictEqual(launchRailFull(start), true);
      assert.strictEqual(launchRailFull(first + RESUME_RAIL_MS - 1), true, 'the oldest resume still counts 1 ms before its window closes');
      assert.strictEqual(launchRailFull(start + RESUME_RAIL_MS + 1), false);
      const later = listLaunching(start + RESUME_RAIL_MS + 1);
      assert.deepStrictEqual(later.map(e => e.state), ids.map(() => 'launching'), 'the entries live on for the per-id 409 and the TTL');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test(`launchRailFull: ${MAX_LAUNCHING} unadopted fresh launches still fill the rail past RESUME_RAIL_MS`, () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      for (let i = 0; i < MAX_LAUNCHING; i++) launch(cfg(), REF, baseInput());
      const start = Math.max(...listLaunching().map(e => e.startedAtMs));
      assert.strictEqual(launchRailFull(start + RESUME_RAIL_MS + 1), true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a launching entry older than LAUNCH_TTL_MS is not returned by listLaunching(now)', () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      const id = launch(cfg(), REF, baseInput());
      const startedAtMs = listLaunching().find(e => e.sessionId === id)!.startedAtMs;
      assert.strictEqual(listLaunching(startedAtMs + LAUNCH_TTL_MS - 1000).length, 1);
      assert.strictEqual(listLaunching(startedAtMs + LAUNCH_TTL_MS + 1000).length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a failed entry older than FAIL_TTL_MS is dropped by listLaunching(now)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].emit('exit', 1, null);
      const startedAtMs = listLaunching().find(e => e.sessionId === id)!.startedAtMs;
      assert.strictEqual(listLaunching(startedAtMs + FAIL_TTL_MS - 1000).length, 1);
      assert.strictEqual(listLaunching(startedAtMs + FAIL_TTL_MS + 1000).length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  // The case above passes identically whether `failedAtMs` exists or not: a
  // fake child fails in the same millisecond it launched, so the two clocks are
  // indistinguishable. This one separates them — the failure lands measurably
  // later than the launch, and the entry must then outlive
  // `startedAtMs + FAIL_TTL_MS`, because the window is time-since-failure.
  if (test('FAIL_TTL_MS runs from the failure, not from the launch (failedAtMs)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      const startedAtMs = listLaunching().find(e => e.sessionId === id)!.startedAtMs;
      const GAP_MS = 25;
      spinMs(GAP_MS);
      children[0].emit('exit', 1, null);

      // Strictly past the launch-based deadline, but inside the failure-based
      // one: only a separate failedAtMs keeps the entry alive here.
      assert.strictEqual(listLaunching(startedAtMs + FAIL_TTL_MS + 5).length, 1);
      // And it still expires — measured from the failure, so a whole gap later.
      assert.strictEqual(listLaunching(startedAtMs + FAIL_TTL_MS + GAP_MS + 1000).length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('stopSession: an unknown id is not-found', () => {
    resetLaunches();
    assert.strictEqual(stopSession('unknown-id'), 'not-found');
  })) p++; else f++;

  if (test('stopSession: a launching entry is stopped, SIGTERMs the fake child, and is removed', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(stopSession(id), 'stopped');
      assert.deepStrictEqual(children[0].killSignals, ['SIGTERM']);
      // The *handle*, not the group: a launch this young has no grandchildren
      // worth the negated-pgid machinery, and this path predates it.
      assert.strictEqual(calls.length, 0);
      // A launch the user asked to stop vanishes immediately — it must not
      // linger as a `failed` row for FAIL_TTL_MS once the real exit arrives.
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('an exit that arrives after stopSession does not resurrect the entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.strictEqual(stopSession(id), 'stopped');
      // The real SIGTERM'd process eventually reports in: code null, signal
      // SIGTERM. fail()'s presence guard must no-op, same as post-adoption.
      children[0].signalCode = 'SIGTERM';
      children[0].emit('exit', null, 'SIGTERM');
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* --------------------------------------------- the entry survives adoption */

  if (test('adoption transitions rather than deletes: the entry becomes stoppable', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = runningSession(children);
      // No phantom "launching" row for a session the scan is already showing.
      assert.strictEqual(listLaunching().length, 0);
      assert.strictEqual(stopStates().get(id), 'ready');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('adoption happens once: a second call counts 0 and changes nothing', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = runningSession(children);
      // The dashboard re-scans the same id every 3s thereafter; only the first
      // one is an adoption.
      assert.strictEqual(adoptLaunched([id]), 0);
      assert.strictEqual(stopStates().get(id), 'ready');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a resume entry is still skipped by adoption, so a launch failure can still render', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      // Its id names a transcript that already existed, so the scan seeing it
      // proves nothing about the child.
      assert.strictEqual(adoptLaunched([UUID]), 0);
      const rows = listLaunching();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].state, 'launching');
      // The documented consequence: not stoppable yet.
      assert.strictEqual(stopStates().size, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a resume failure still renders after that skipped adoption', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(adoptLaunched([UUID]), 0);
      children[0].exitCode = 2;
      children[0].emit('exit', 2, null);
      const rows = listLaunching();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].state, 'failed');
      assert.strictEqual(rows[0].resume, true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the launch TTL promotes a still-live child instead of dropping its handle', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      // The only route to `running` a resume has — and the reason a resumed
      // session becomes stoppable exactly one LAUNCH_TTL_MS in.
      assert.strictEqual(listLaunching(Date.now() + LAUNCH_TTL_MS + 1).length, 0);
      assert.strictEqual(stopStates().get(UUID), 'ready');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the launch TTL still deletes an entry whose child is gone', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      // A fresh launch's clean exit is left `launching` (a fast run can beat the
      // scan); with no scan ever adopting it, only the TTL removes it.
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      assert.strictEqual(launchEntryState(id), 'launching');
      assert.strictEqual(listLaunching(Date.now() + LAUNCH_TTL_MS + 1).length, 0);
      assert.strictEqual(launchEntryState(id), null);
      assert.strictEqual(stopStates().size, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  // #675: a resume's transcript already existed, so a clean exit leaves nothing to adopt — waiting out the TTL only 409'd the next resume and held a cap slot.
  if (test('a resume whose child exits 0 leaves the store at once', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      assert.deepStrictEqual(listLaunching(), []);
      assert.strictEqual(launchEntryState(UUID), null);
      assert.strictEqual(stopStates().size, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a fresh launch whose child exits 0 is still left for adoption', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = launch(cfg(), REF, baseInput());
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      const rows = listLaunching();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].state, 'launching');
      assert.strictEqual(adoptLaunched([id]), 0);
      assert.deepStrictEqual(listLaunching(), []);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('an older child\'s clean exit does not delete the newer resume for the same id', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);   // C1
      launch(cfg(), REF, baseInput({ resume: true }), UUID);   // C2 replaces C1's entry
      assert.strictEqual(children.length, 2);
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      const rows = listLaunching();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].state, 'launching');
      // Still C2's: its own clean exit is what removes it.
      children[1].exitCode = 0;
      children[1].emit('exit', 0, null);
      assert.deepStrictEqual(listLaunching(), []);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a running entry that exits is deleted, not resurrected as a failed phantom', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      runningSession(children);
      // An hour-old session that ends nonzero is over, not a failed *launch*.
      children[0].exitCode = 1;
      children[0].emit('exit', 1, null);
      assert.strictEqual(listLaunching().length, 0);
      assert.strictEqual(stopStates().size, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* ------------------------------- id reuse: a stale handler owns nothing (review loop 1) */

  if (test('a dead child\'s exit does not delete the newer running entry for the same id', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      // C1: an ordinary spawn, adopted, holding a live handle.
      const id = runningSession(children);
      // C2: a resume reuses that id deliberately, so the store — keyed by id —
      // now holds an entry for C2 while C1 is still alive. Both handler sets
      // close over the same id.
      launch(cfg(), REF, baseInput({ resume: true }), id);
      assert.strictEqual(children.length, 2);
      // Promote C2's entry: a resume reaches `running` via the TTL, never adoption.
      listLaunching(Date.now() + LAUNCH_TTL_MS + 1);
      assert.strictEqual(stopStates().get(id), 'ready');

      // C1 finally dies. Its handler closes over the id, not the entry — and the
      // entry that id now names belongs to C2, which is alive and working.
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);

      // C2 must still be there and still be stoppable. Losing its handle here is
      // exactly the charter promise ("hold the live handle for as long as the
      // child lives") being broken by an unrelated, older process.
      assert.strictEqual(stopStates().get(id), 'ready', 'the live session must keep its handle');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a dead child\'s nonzero exit does not mark the newer entry failed', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const id = runningSession(children);
      launch(cfg(), REF, baseInput({ resume: true }), id);   // C2, still `launching`
      // C1 crashes. Without the identity guard this reaches C2's entry and paints
      // a red "launch failed" row for a launch that is running perfectly well.
      children[0].exitCode = 3;
      children[0].emit('exit', 3, null);
      const rows = listLaunching();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].state, 'launching', 'the newer launch must not be failed by an older child');
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* -------------------------------------------------- stopping a live session */

  if (test('stopSession on a running entry signals the group and keeps the entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      assert.strictEqual(stopSession(id), 'stopping');
      assert.deepStrictEqual(calls, [{ pid: -FAKE_PID, signal: 'SIGTERM' }]);
      assert.strictEqual(stopStates().get(id), 'stopping');
      // The entry survives: the escalation still needs its handle.
      assert.strictEqual(stopStates().size, 1);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('stopSession is idempotent: a double-tap does not re-signal', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      assert.strictEqual(stopSession(id), 'stopping');
      assert.strictEqual(stopSession(id), 'stopping');
      assert.strictEqual(calls.length, 1);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('stopSession is not-found for an unknown id and for a failed entry, and signals neither', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      assert.strictEqual(stopSession('unknown-id'), 'not-found');
      const id = launch(cfg(), REF, baseInput());
      children[0].exitCode = 7;
      children[0].emit('exit', 7, null);
      assert.strictEqual(listLaunching()[0].state, 'failed');
      assert.strictEqual(stopSession(id), 'not-found');
      assert.strictEqual(calls.length, 0);
      assert.deepStrictEqual(children[0].killSignals, []);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('escalateStop does nothing one millisecond before the grace elapses', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      const at = 1_000_000;
      assert.strictEqual(stopSession(id, at), 'stopping');
      assert.strictEqual(escalateStop(id, at + STOP_GRACE_MS - 1), false);
      assert.strictEqual(calls.length, 1);   // still only the SIGTERM
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('escalateStop SIGKILLs the group exactly on the grace boundary', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      const at = 1_000_000;
      stopSession(id, at);
      assert.strictEqual(escalateStop(id, at + STOP_GRACE_MS), true);
      assert.deepStrictEqual(calls[1], { pid: -FAKE_PID, signal: 'SIGKILL' });
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('escalateStop does not fire after the exit handler has dropped the entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      const at = 1_000_000;
      stopSession(id, at);
      // The child honoured the SIGTERM, as the real CLI does (measured: the
      // whole group went in ~1.1s). Its `'exit'` deletes the entry, so the
      // armed timer finds nothing left to escalate.
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      assert.strictEqual(escalateStop(id, at + STOP_GRACE_MS), false);
      assert.strictEqual(calls.length, 1);   // the SIGTERM, and nothing after it
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('a reaped-but-not-yet-dispatched child is never signalled — the liveness clause', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      // Node sets `exitCode` when it reaps the child and dispatches `'exit'`
      // afterwards, so there is a window where the entry is still `running`
      // while the process behind it is already gone. That window is the ONLY
      // way to reach the liveness clause — once `'exit'` has run, the entry is
      // deleted and every caller stops at the presence check instead. Deliberately
      // no `emit('exit')` here: this is the pre-dispatch state, not a fake one.
      children[0].exitCode = 0;
      // Nothing may be offered, claimed, or signalled for a dead pgid — by then
      // that group number may belong to an unrelated process.
      assert.strictEqual(stopStates().size, 0, 'a reaped child is not stoppable');
      assert.strictEqual(stopSession(id), 'not-found');
      assert.strictEqual(forceStopSession(id), 'not-found');
      assert.strictEqual(escalateStop(id, Date.now() + STOP_GRACE_MS), false);
      assert.strictEqual(calls.length, 0, 'no signal may reach a reaped pgid');
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  for (const badPid of [0, 1, undefined]) {
    if (test(`the pid guard refuses to signal a child whose pid is ${String(badPid)}`, () => {
      resetLaunches();
      const children: FakeChild[] = [];
      const calls: KillCall[] = [];
      setSpawner(fakeSpawner([], children));
      killerSpy(calls);
      try {
        const id = launch(cfg(), REF, baseInput());
        children[0].pid = badPid;
        assert.strictEqual(adoptLaunched([id]), 1);
        const verdict = stopSession(id);
        // Asserted before the verdict so a regression's failure output names the
        // pid that would have been signalled. For pid 0 that is `-0`, and
        // `kill(0, sig)` signals every process in the CALLER's own group — i.e.
        // this dashboard and the terminal that started it.
        assert.deepStrictEqual(calls, [], 'nothing may be signalled for an unusable pid');
        // `not-found`, because a child with no usable pid is exactly as
        // unstoppable as one this server never held: `stopStates` omits it too.
        assert.strictEqual(verdict, 'not-found');
        assert.strictEqual(stopStates().size, 0);
      } finally { setSpawner(null); setGroupKiller(null); }
    })) p++; else f++;
  }

  if (test('a killer that throws ESRCH does not propagate — the process is gone, which is the goal', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls, () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); });
    try {
      const id = runningSession(children);
      assert.strictEqual(stopSession(id), 'stopping');
      assert.strictEqual(calls.length, 1);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('forceStopSession SIGKILLs a running group, and refuses a launching entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    const calls: KillCall[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy(calls);
    try {
      const id = runningSession(children);
      assert.strictEqual(forceStopSession(id), 'stopped');
      assert.deepStrictEqual(calls, [{ pid: -FAKE_PID, signal: 'SIGKILL' }]);

      // A launching entry is already an immediate kill; there is nothing to
      // escalate past, so force has no meaning for it.
      const other = launch(cfg(), REF, baseInput());
      assert.strictEqual(forceStopSession(other), 'not-found');
      assert.strictEqual(calls.length, 1);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  /* -------------------------------------------------------------- the spawn call */

  if (test('the spawner is called with config.claudeBin as the command', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      launch(cfg({ claudeBin: '/opt/bin/claude' }), REF, baseInput());
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].command, '/opt/bin/claude');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the argv contains the same uuid launch returned', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      const id = launch(cfg(), REF, baseInput());
      assert.ok(calls[0].args.includes(id));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the options are exactly cwd/env/detached/stdio, stdin piped, stdout ignored, stderr piped', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      launch(cfg(), REF, baseInput());
      const { options } = calls[0];
      assert.deepStrictEqual(Object.keys(options).sort(), ['cwd', 'detached', 'env', 'stdio']);
      assert.strictEqual(options.cwd, REF.path);
      assert.strictEqual(options.detached, true);
      const stdio = options.stdio as unknown[];
      assert.strictEqual(stdio[0], 'pipe');
      assert.strictEqual(stdio[1], 'ignore');
      // stderr must stay piped for as long as the parent lives: the whole
      // failure-reporting story (the stderr tail on a `failed` row) rests on it.
      assert.strictEqual(stdio[2], 'pipe');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the prompt is written to the child stdin and the stream is ended', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const prompt = 'a prompt that must reach stdin, never argv';
      launch(cfg(), REF, baseInput({ prompt }));
      assert.strictEqual(children[0].stdin.writes.join(''), prompt);
      assert.strictEqual(children[0].stdin.ended, true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('unref is called on the child', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput());
      assert.strictEqual(children[0].unrefCalled, true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('the full prompt reaches stdin even though the stored preview is truncated', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      const prompt = 'y'.repeat(300);
      const id = launch(cfg(), REF, baseInput({ prompt }));
      assert.strictEqual(children[0].stdin.writes.join(''), prompt);
      assert.strictEqual(listLaunching().find(e => e.sessionId === id)!.prompt.length, PROMPT_PREVIEW_CAP);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a spawner that throws synchronously still leaves a failed entry (registered before spawning)', () => {
    resetLaunches();
    setSpawner(() => { throw new Error('boom-sync'); });
    try {
      const id = launch(cfg(), REF, baseInput());
      const entry = listLaunching().find(e => e.sessionId === id)!;
      assert.strictEqual(entry.state, 'failed');
      assert.ok(entry.error!.includes('boom-sync'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* ----------------------------------------------------------------- resume */

  if (test('buildSpawnArgs: resume swaps --session-id for --resume, everything after unchanged', () => {
    const args = buildSpawnArgs({
      sessionId: UUID, prompt: 'p', permissionMode: 'auto', model: 'haiku', effort: 'low', resume: true
    });
    assert.deepStrictEqual(args, [
      '-p', '--resume', UUID, '--permission-mode', 'auto', ...ASK_TOOL, '--model', 'haiku', '--effort', 'low'
    ]);
    assert.ok(!args.includes('--session-id'), 'CLI refuses --session-id with --resume sans --fork-session');
  })) p++; else f++;

  if (test('parseSpawnRequest: a valid resume id comes back as resumeId, identity fields forced off', () => {
    const r = parseSpawnRequest(
      { prompt: 'go on', resume: UUID, name: 'My Run', remoteControl: true }, 'auto'
    );
    assert.ok(r.ok);
    if (r.ok) {
      assert.strictEqual(r.resumeId, UUID);
      // -n renames and --remote-control registration on a resumed session are
      // unverified CLI combos — dropped, never sent.
      assert.strictEqual(r.input.name, undefined);
      assert.strictEqual(r.input.remoteControl, false);
    }
  })) p++; else f++;

  if (test('parseSpawnRequest: a resume forces oneShot off — resuming is wanting a conversation', () => {
    const r = parseSpawnRequest({ prompt: 'go on', resume: UUID, oneShot: true }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.oneShot, false);
  })) p++; else f++;

  if (test('parseSpawnRequest: a present-but-malformed resume REJECTS (load-bearing, unlike cosmetic fields)', () => {
    for (const bad of [42, '', '../evil', 'a b', {}]) {
      const r = parseSpawnRequest({ prompt: 'p', resume: bad }, 'auto');
      assert.strictEqual(r.ok, false, `resume=${JSON.stringify(bad)} must reject, not silently launch fresh`);
    }
  })) p++; else f++;

  if (test('parseSpawnRequest: absent resume yields no resumeId (fresh-launch path unchanged)', () => {
    const r = parseSpawnRequest({ prompt: 'p' }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.resumeId, undefined);
  })) p++; else f++;

  /* ---------------------------------------------------------------- surface */

  const parseErr = (body: unknown): string | null => {
    const r = parseSpawnRequest(body, 'auto');
    return r.ok ? null : r.error;
  };

  if (test('parseSpawnRequest: {resume, surface:"desktop"} with no prompt is the hand-over — ok', () => {
    const r = parseSpawnRequest({ resume: 'abc', surface: 'desktop' }, 'auto');
    assert.ok(r.ok, 'the claude://resume link carries no prompt, so the body has none');
    if (r.ok) {
      assert.strictEqual(r.surface, 'desktop');
      assert.strictEqual(r.resumeId, 'abc');
      assert.strictEqual(r.input.prompt, '');
    }
  })) p++; else f++;

  if (test('parseSpawnRequest: the prompt relaxation is that exact shape only — resume alone or dashboard still needs one', () => {
    assert.strictEqual(parseErr({ resume: 'abc' }), 'prompt is required');
    assert.strictEqual(parseErr({ resume: 'abc', surface: 'dashboard' }), 'prompt is required');
  })) p++; else f++;

  if (test('parseSpawnRequest: surface defaults to dashboard and passes desktop through', () => {
    const fresh = parseSpawnRequest({ prompt: 'x' }, 'auto');
    assert.ok(fresh.ok);
    if (fresh.ok) assert.strictEqual(fresh.surface, 'dashboard');
    const desk = parseSpawnRequest({ prompt: 'x', surface: 'desktop' }, 'auto');
    assert.ok(desk.ok);
    if (desk.ok) assert.strictEqual(desk.surface, 'desktop');
  })) p++; else f++;

  if (test('parseSpawnRequest: a present-but-unknown surface REJECTS — never a silent headless launch', () => {
    assert.strictEqual(parseErr({ prompt: 'x', surface: 'Desktop' }), 'bad surface');
    assert.strictEqual(parseErr({ surface: 'Desktop' }), 'bad surface', 'surface is checked before the prompt');
  })) p++; else f++;

  if (test('parseSpawnRequest: a fresh desktop launch keeps the prompt cap — refused, never cut', () => {
    assert.strictEqual(parseErr({ prompt: 'x'.repeat(4001), surface: 'desktop' }), 'prompt must be at most 4000 characters');
  })) p++; else f++;

  if (test('parseSpawnRequest: a hand-over ignores the prompt entirely, and keeps the resume rule', () => {
    const r = parseSpawnRequest({ resume: 'abc', surface: 'desktop', prompt: 42 }, 'auto');
    assert.ok(r.ok);
    if (r.ok) assert.strictEqual(r.input.prompt, '');
    assert.strictEqual(parseErr({ resume: 'a b', surface: 'desktop' }), 'bad resume id');
  })) p++; else f++;

  if (test('launch with a resume id: reuses that id, spawns --resume, and flags the entry', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      const id = launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(id, UUID, 'resume must not mint a new id — the transcript already owns this one');
      assert.deepStrictEqual(calls[0].args.slice(0, 3), ['-p', '--resume', UUID]);
      const entry = listLaunching().find(e => e.sessionId === UUID)!;
      assert.strictEqual(entry.resume, true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('adoptLaunched skips resume entries — the id pre-exists on disk, so adoption means nothing', () => {
    resetLaunches();
    setSpawner(fakeSpawner([], []));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(adoptLaunched([UUID]), 0);
      assert.strictEqual(listLaunching().length, 1, 'entry must survive the poll that would adopt a fresh launch');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a failed resume stays visible as a failed entry (the one signal the user gets)', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      children[0].stderr.emit('data', 'resume exploded');
      children[0].emit('exit', 1, null);
      const entry = listLaunching().find(e => e.sessionId === UUID)!;
      assert.strictEqual(entry.state, 'failed');
      assert.strictEqual(entry.resume, true);
      assert.ok(entry.error!.includes('resume exploded'));
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('launch strips CLAUDE_CODE_ENTRYPOINT from the child env (child must stamp sdk-cli)', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    const prev = process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
    try {
      launch(cfg(), REF, baseInput());
      const env = calls[0].options.env as Record<string, string> | undefined;
      assert.ok(env, 'launch must pass an explicit env to the spawner');
      assert.ok(!('CLAUDE_CODE_ENTRYPOINT' in env), 'the inherited entrypoint marker must not reach the child');
      assert.strictEqual(env.PATH, process.env.PATH, 'everything else passes through untouched');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = prev;
      setSpawner(null);
    }
  })) p++; else f++;

  if (test('launch under spawnOwnEntrypoint stamps claude-agents-dashboard over an inherited entrypoint', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    const prev = process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
    try {
      launch(cfg({ spawnOwnEntrypoint: true }), REF, baseInput());
      const env = calls[0].options.env as Record<string, string>;
      assert.strictEqual(env.CLAUDE_CODE_ENTRYPOINT, 'claude-agents-dashboard');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = prev;
      setSpawner(null);
    }
  })) p++; else f++;

  if (test('launch with oneShot sets CLAUDE_DASHBOARD_ONESHOT=1 in the child env', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      launch(cfg(), REF, baseInput({ oneShot: true }));
      const env = calls[0].options.env as Record<string, string>;
      assert.strictEqual(env.CLAUDE_DASHBOARD_ONESHOT, '1');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('launch without oneShot strips an inherited CLAUDE_DASHBOARD_ONESHOT (server started inside a one-shot shell)', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    const prev = process.env.CLAUDE_DASHBOARD_ONESHOT;
    process.env.CLAUDE_DASHBOARD_ONESHOT = '1';
    try {
      launch(cfg(), REF, baseInput());
      const env = calls[0].options.env as Record<string, string>;
      assert.ok(!('CLAUDE_DASHBOARD_ONESHOT' in env), 'an un-flagged launch must hold for a reply, whatever the server inherited');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_DASHBOARD_ONESHOT;
      else process.env.CLAUDE_DASHBOARD_ONESHOT = prev;
      setSpawner(null);
    }
  })) p++; else f++;

  if (test('a kickoff launch sets CLAUDE_DASHBOARD_HANDOVER to its own session id, so its first turn can hold for a phone reply', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    try {
      const id = launch(cfg(), REF, baseInput({ oneShot: true, kickoff: true }));
      const env = calls[0].options.env as Record<string, string>;
      assert.strictEqual(env.CLAUDE_DASHBOARD_HANDOVER, id);
      assert.strictEqual(env.CLAUDE_DASHBOARD_ONESHOT, '1');
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('a launch without kickoff strips an inherited CLAUDE_DASHBOARD_HANDOVER (server started inside a hand-over child)', () => {
    resetLaunches();
    const calls: SpawnCall[] = [];
    setSpawner(fakeSpawner(calls, []));
    const prev = process.env.CLAUDE_DASHBOARD_HANDOVER;
    process.env.CLAUDE_DASHBOARD_HANDOVER = '1';
    try {
      launch(cfg(), REF, baseInput({ oneShot: true }));
      const env = calls[0].options.env as Record<string, string>;
      assert.ok(!('CLAUDE_DASHBOARD_HANDOVER' in env), 'a plain one-shot launch must not hold, whatever the server inherited');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_DASHBOARD_HANDOVER;
      else process.env.CLAUDE_DASHBOARD_HANDOVER = prev;
      setSpawner(null);
    }
  })) p++; else f++;

  if (test('stopSession still SIGTERMs a launching resume entry', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(stopSession(UUID), 'stopped');
      assert.deepStrictEqual(children[0].killSignals, ['SIGTERM']);
      assert.strictEqual(listLaunching().length, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  /* -------------------------------------------------- stopped-session marks */

  const TTL = 5 * 60 * 1000;

  if (test('stoppedSessions: a graceful stop marks the id once the child exits, stamped no earlier than the exit', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy([]);
    try {
      const id = runningSession(children);
      assert.strictEqual(stopSession(id), 'stopping');
      // Still alive: the row carries `stopState`, so no mark yet.
      assert.strictEqual(stoppedSessions(Date.now(), TTL).has(id), false);
      const before = Date.now();
      children[0].signalCode = 'SIGTERM';
      children[0].emit('exit', null, 'SIGTERM');
      const at = stoppedSessions(Date.now(), TTL).get(id);
      assert.ok(at !== undefined && at >= before, `expected a mark at or after ${before}, got ${String(at)}`);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('stoppedSessions: a force stop marks the id once the child exits', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy([]);
    try {
      const id = runningSession(children);
      assert.strictEqual(forceStopSession(id), 'stopped');
      children[0].signalCode = 'SIGKILL';
      children[0].emit('exit', null, 'SIGKILL');
      assert.strictEqual(stoppedSessions(Date.now(), TTL).has(id), true);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('stoppedSessions: a running session that exits on its own is not marked', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    killerSpy([]);
    try {
      const id = runningSession(children);
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      assert.strictEqual(stoppedSessions(Date.now(), TTL).has(id), false);
    } finally { setSpawner(null); setGroupKiller(null); }
  })) p++; else f++;

  if (test('stoppedSessions: stopping a launch still inside its launching window marks it', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(stopSession(UUID), 'stopped');
      assert.strictEqual(stoppedSessions(Date.now(), TTL).has(UUID), true);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('stoppedSessions: a mark older than the TTL is pruned, one inside it is kept', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      stopSession(UUID);
      const at = stoppedSessions(Date.now(), TTL).get(UUID)!;
      assert.strictEqual(stoppedSessions(at + TTL, TTL).has(UUID), true);
      assert.strictEqual(stoppedSessions(at + TTL + 1, TTL).has(UUID), false);
      // Pruned for good, not just filtered out of one answer.
      assert.strictEqual(stoppedSessions(at, TTL).has(UUID), false);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('stoppedSessions: resuming a stopped session clears its mark', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      stopSession(UUID);
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      assert.strictEqual(stoppedSessions(Date.now(), TTL).has(UUID), false);
    } finally { setSpawner(null); }
  })) p++; else f++;

  if (test('stoppedSessions: resetLaunches clears every mark', () => {
    resetLaunches();
    const children: FakeChild[] = [];
    setSpawner(fakeSpawner([], children));
    try {
      launch(cfg(), REF, baseInput({ resume: true }), UUID);
      stopSession(UUID);
      resetLaunches();
      assert.strictEqual(stoppedSessions(Date.now(), TTL).size, 0);
    } finally { setSpawner(null); }
  })) p++; else f++;

  resetLaunches();
  resetSpawnProbe();
  setGroupKiller(null);

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
