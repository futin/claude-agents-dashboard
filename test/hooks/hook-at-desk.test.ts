/**
 * The at-desk gate in `scripts/hook-common.sh`: `hook_idle_secs`, `hook_answer_secs` and `at_desk`, which ask-remote, plan-remote and stop-notify share.
 *
 * Each function is sourced from the real file in `bash -c`, with a stub `ioreg` first on PATH that prints a fixture. The resolvers' fallbacks are pinned to
 * the server's `DEFAULT_IDLE_SECS` / `DEFAULT_ANSWER_SECS`, so an unreachable dashboard and a running one agree. A source guard keeps the gate in one place:
 * no hook reads the idle time or resolves the answer window itself. The suites that run each hook end to end (hook-decisions, stop-notify-hook, …) stay the behaviour proof.
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_ANSWER_SECS, DEFAULT_IDLE_SECS } from '../../server/lib/settings.js';
import { failMissingTools, missingTools } from '../hook-tools.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = path.join(REPO, 'scripts');
const COMMON = path.join(SCRIPTS, 'hook-common.sh');
const GATED_HOOKS = ['ask-remote-hook.sh', 'plan-remote-hook.sh', 'stop-notify-hook.sh'];

async function ok(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** The caller's env without the two overrides, so a developer shell that exports one cannot change a case; `extra` puts back what a case sets. */
function env(stubDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ''}`, ...extra };
  for (const k of ['CLAUDE_DASHBOARD_IDLE_SECS', 'CLAUDE_DASHBOARD_ANSWER_TIMEOUT']) if (!(k in extra)) delete e[k];
  return e;
}

/** Sources hook-common.sh and runs `call "$@"`; stdout trimmed, plus the exit status. */
function sourced(stubDir: string, call: string, args: string[], extra: Record<string, string> = {}): { out: string; code: number | null } {
  const r = spawnSync('bash', ['-c', `. ${JSON.stringify(COMMON)}; ${call} "$@"`, 'bash', ...args], { env: env(stubDir, extra), encoding: 'utf8' });
  return { out: r.stdout.trim(), code: r.status };
}

/** Points the stub `ioreg` at a fixture: what it prints and the status it exits with. */
function setStub(stubDir: string, output: string, code = 0): void {
  fs.writeFileSync(path.join(stubDir, 'ioreg.out'), output);
  fs.writeFileSync(path.join(stubDir, 'ioreg'), `#!/bin/sh\ncat "${path.join(stubDir, 'ioreg.out')}"\nexit ${code}\n`, { mode: 0o755 });
}

/** A line in the shape real `ioreg -c IOHIDSystem` prints, with `ns` nanoseconds of idle. */
const ioregLine = (ns: string): string => `    | |   "HIDIdleTime" = ${ns}\n`;

export async function run(): Promise<number> {
  console.log('\n=== hook-common.sh: at-desk gate ===\n');
  let p = 0, f = 0;

  const missing = missingTools(['jq']);
  if (missing.length > 0) return failMissingTools(missing, 'the resolvers read the health probe with it');

  const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-at-desk-'));
  try {
    setStub(stub, '');

    if (await ok(`hook_idle_secs '{}' with no env var prints ${DEFAULT_IDLE_SECS}, the server's DEFAULT_IDLE_SECS`, () => {
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{}']).out, String(DEFAULT_IDLE_SECS));
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{}']).out, '60');
    })) p++; else f++;

    if (await ok(`hook_answer_secs '{}' with no env var prints ${DEFAULT_ANSWER_SECS}, the server's DEFAULT_ANSWER_SECS`, () => {
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['{}']).out, String(DEFAULT_ANSWER_SECS));
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['{}']).out, '600');
    })) p++; else f++;

    if (await ok('an empty probe falls back the same as {}', () => {
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['']).out, '60');
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['']).out, '600');
    })) p++; else f++;

    if (await ok('hook_idle_secs reads .idleSecs, and CLAUDE_DASHBOARD_IDLE_SECS wins over it', () => {
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{"idleSecs":120}']).out, '120');
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{"idleSecs":120}'], { CLAUDE_DASHBOARD_IDLE_SECS: '30' }).out, '30');
    })) p++; else f++;

    if (await ok('hook_idle_secs turns a non-numeric probe or env value into 60', () => {
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{"idleSecs":"abc"}']).out, '60');
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{"idleSecs":120}'], { CLAUDE_DASHBOARD_IDLE_SECS: 'x9' }).out, '60');
    })) p++; else f++;

    if (await ok('hook_answer_secs reads .answerSecs, and CLAUDE_DASHBOARD_ANSWER_TIMEOUT wins over it', () => {
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['{"answerSecs":900}']).out, '900');
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['{"answerSecs":900}'], { CLAUDE_DASHBOARD_ANSWER_TIMEOUT: '45' }).out, '45');
    })) p++; else f++;

    // The hooks put the value through `$(( ))`, which reads a leading zero as octal: 0600 was a 384 s wait, and 08 killed the hook (#805).
    if (await ok('leading zeros are read as decimal, and an all-zero value is 0', () => {
      const answer = (v: string) => sourced(stub, 'hook_answer_secs', ['{}'], { CLAUDE_DASHBOARD_ANSWER_TIMEOUT: v }).out;
      assert.strictEqual(answer('0600'), '600');
      assert.strictEqual(answer('08'), '8');
      assert.strictEqual(answer('000'), '0');
      assert.strictEqual(answer('0'), '0');
      assert.strictEqual(answer('600'), '600', 'trailing zeros stay');
      assert.strictEqual(sourced(stub, 'hook_answer_secs', ['{"answerSecs":"0900"}']).out, '900');
      assert.strictEqual(sourced(stub, 'hook_idle_secs', ['{}'], { CLAUDE_DASHBOARD_IDLE_SECS: '00' }).out, '0', 'at_desk disables the gate on exactly "0"');
    })) p++; else f++;

    if (await ok('at_desk 0 returns 1 (gate disabled) even at 0 s idle', () => {
      setStub(stub, ioregLine('0'));
      assert.strictEqual(sourced(stub, 'at_desk', ['0']).code, 1);
    })) p++; else f++;

    if (await ok('at_desk 60 at 10 s idle returns 0 (at the desk)', () => {
      setStub(stub, ioregLine('10000000000'));
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 0);
    })) p++; else f++;

    if (await ok('at_desk 60 at exactly 60 s returns 1, and at 61.9 s (floored to 61) returns 1', () => {
      setStub(stub, ioregLine('60000000000'));
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 1);
      setStub(stub, ioregLine('61900000000'));
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 1);
    })) p++; else f++;

    if (await ok('at_desk 60 floors 59.9 s to 59 and returns 0', () => {
      setStub(stub, ioregLine('59900000000'));
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 0);
    })) p++; else f++;

    if (await ok('at_desk 60 with no HIDIdleTime line, or a failing reader with no output, returns 0 (unreadable counts as at the desk)', () => {
      setStub(stub, '+-o IOHIDSystem  <class IOHIDSystem>\n');
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 0);
      setStub(stub, '', 1);
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 0);
    })) p++; else f++;

    if (await ok('at_desk 60 ignores a "HIDIdleTimeFoo" line (only the exact key counts) and returns 0', () => {
      setStub(stub, '    | |   "HIDIdleTimeFoo" = 999999999999999\n');
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 0);
    })) p++; else f++;

    if (await ok('at_desk 60 reads the first exact line after a decoy, and returns 1 when it says away', () => {
      setStub(stub, '    | |   "HIDIdleTimeFoo" = 1\n' + ioregLine('120000000000') + ioregLine('1000000000'));
      assert.strictEqual(sourced(stub, 'at_desk', ['60']).code, 1);
    })) p++; else f++;
  } finally {
    fs.rmSync(stub, { recursive: true, force: true });
  }

  if (await ok('no gated hook reads the idle time itself; hook-common.sh runs ioreg exactly once', () => {
    for (const hook of GATED_HOOKS) {
      const src = fs.readFileSync(path.join(SCRIPTS, hook), 'utf8');
      assert.ok(!/ioreg|HIDIdleTime/.test(src), `${hook} reads the idle time itself`);
      assert.match(src, /\bat_desk "\$IDLE_MIN_S"/, `${hook} does not call at_desk`);
    }
    const common = fs.readFileSync(COMMON, 'utf8');
    assert.strictEqual(common.split('\n').filter(l => l.includes('ioreg')).length, 1);
  })) p++; else f++;

  if (await ok('every gated hook takes its answer window from hook_answer_secs, and none resolves it itself', () => {
    for (const hook of GATED_HOOKS) {
      const src = fs.readFileSync(path.join(SCRIPTS, hook), 'utf8');
      assert.match(src, /^TIMEOUT_S=\$\(hook_answer_secs "\$HEALTH"\)$/m, `${hook} does not call hook_answer_secs`);
      assert.ok(!/\.answerSecs|CLAUDE_DASHBOARD_ANSWER_TIMEOUT/.test(src), `${hook} resolves the answer window itself`);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
