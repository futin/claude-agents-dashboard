import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { plainFolder } from '../../server/lib/account-folders.js';
import * as tr from '../../server/lib/token-refresh.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function tmpCwd(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-refresh-')), 'dashboard-refresh');
}

/** A probe that reports `false` until the Nth spawn has happened. */
function probeAfter(calls: { length: number }, n: number): () => boolean {
  return () => calls.length >= n;
}

const ok0: tr.Spawner = () => Promise.resolve({ code: 0 });

export async function run(): Promise<number> {
  console.log('\n=== token-refresh.ts ===\n');
  let p = 0, f = 0;

  // ---- pure gate ----

  if (await test('backoffMs doubles per consecutive failure and caps at an hour', () => {
    assert.strictEqual(tr.backoffMs(0), 0);
    assert.strictEqual(tr.backoffMs(1), 5 * 60_000);
    assert.strictEqual(tr.backoffMs(2), 10 * 60_000);
    assert.strictEqual(tr.backoffMs(3), 20 * 60_000);
    assert.strictEqual(tr.backoffMs(4), 40 * 60_000);
    assert.strictEqual(tr.backoffMs(5), 60 * 60_000);
    assert.strictEqual(tr.backoffMs(50), 60 * 60_000);
  })) p++; else f++;

  if (await test('shouldAutoRefresh: never attempted → true', () => {
    assert.strictEqual(
      tr.shouldAutoRefresh({ inFlight: false, lastAttempt: 0, failures: 0, disabled: false }, 1_000),
      true
    );
  })) p++; else f++;

  if (await test('shouldAutoRefresh: in-flight → false', () => {
    assert.strictEqual(
      tr.shouldAutoRefresh({ inFlight: true, lastAttempt: 0, failures: 0, disabled: false }, 1_000),
      false
    );
  })) p++; else f++;

  if (await test('shouldAutoRefresh: disabled (no CLI on this host) → false forever', () => {
    assert.strictEqual(
      tr.shouldAutoRefresh({ inFlight: false, lastAttempt: 0, failures: 0, disabled: true }, 9e12),
      false
    );
  })) p++; else f++;

  if (await test('shouldAutoRefresh: one failure holds for 5 min, then releases', () => {
    const g = { inFlight: false, lastAttempt: 1_000_000, failures: 1, disabled: false };
    assert.strictEqual(tr.shouldAutoRefresh(g, 1_000_000 + 4 * 60_000), false);
    assert.strictEqual(tr.shouldAutoRefresh(g, 1_000_000 + 5 * 60_000), true);
  })) p++; else f++;

  if (await test('shouldAutoRefresh: three failures hold for 20 min', () => {
    const g = { inFlight: false, lastAttempt: 1_000_000, failures: 3, disabled: false };
    assert.strictEqual(tr.shouldAutoRefresh(g, 1_000_000 + 19 * 60_000), false);
    assert.strictEqual(tr.shouldAutoRefresh(g, 1_000_000 + 20 * 60_000), true);
  })) p++; else f++;

  // ---- runner: the zero-token path ----

  if (await test('token already usable → no spawn at all', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => { calls.push(args); return Promise.resolve({ code: 0 }); };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => true });
    assert.deepStrictEqual(out, { ok: true, step: 'already-ok' });
    assert.strictEqual(calls.length, 0);
  })) p++; else f++;

  if (await test('`claude auth status` alone renews it → one spawn, no turn burned', async () => {
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const spawner: tr.Spawner = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      return Promise.resolve({ code: 0 });
    };
    const cwd = tmpCwd();
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd, probe: probeAfter(calls, 1) });
    assert.deepStrictEqual(out, { ok: true, step: 'auth-status' });
    assert.strictEqual(calls.length, 1, 'must not burn a turn once the free path worked');
    assert.strictEqual(calls[0].cmd, 'claude');
    assert.deepStrictEqual(calls[0].args, ['auth', 'status']);
    assert.ok(fs.existsSync(cwd), 'refresh cwd created before the first spawn');
  })) p++; else f++;

  // ---- runner: the fallback path ----

  if (await test('auth status does not renew → falls back to one haiku turn', async () => {
    const calls: { args: string[]; cwd: string }[] = [];
    const spawner: tr.Spawner = (_cmd, args, opts) => {
      calls.push({ args, cwd: opts.cwd });
      return Promise.resolve({ code: 0 });
    };
    const cwd = tmpCwd();
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd, probe: probeAfter(calls, 2) });
    assert.deepStrictEqual(out, { ok: true, step: 'spawn-turn' });
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[0].args, ['auth', 'status']);
    assert.deepStrictEqual(calls[1].args, ['-p', 'ok', '--model', 'haiku']);
    assert.strictEqual(calls[1].cwd, cwd, 'the turn runs in the filtered cwd');
  })) p++; else f++;

  if (await test('both steps start the command they were given, and autoRenew hands its own on', async () => {
    const cmds: string[] = [];
    const spawner: tr.Spawner = (cmd) => { cmds.push(cmd); return Promise.resolve({ code: 0 }); };
    await tr.runTokenRefresh({ command: '/opt/claude', spawner, cwd: tmpCwd(), probe: () => false });
    assert.deepStrictEqual(cmds, ['/opt/claude', '/opt/claude']);
    tr.resetAutoRenew();
    await tr.autoRenew({ command: '/opt/other', spawner, cwd: tmpCwd(), probe: () => false });
    assert.deepStrictEqual(cmds.slice(2), ['/opt/other', '/opt/other']);
  })) p++; else f++;

  if (await test('auth status exits non-zero → still tries the turn', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => {
      calls.push(args);
      return Promise.resolve(args[0] === 'auth' ? { code: 1, error: 'nope' } : { code: 0 });
    };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: probeAfter(calls, 2) });
    assert.deepStrictEqual(out, { ok: true, step: 'spawn-turn' });
    assert.strictEqual(calls.length, 2);
  })) p++; else f++;

  if (await test('a spawn that renews then hangs is caught by the probe poll, not the timeout', async () => {
    // Measured on macOS 2026-08-27: `claude -p` finishes its turn and renews the
    // token, then does not exit for 90s+ (unchanged by --strict-mcp-config or
    // --no-session-persistence). Waiting for the process would serve
    // `token-expired` for a minute after the token was already good.
    let renewed = false;
    const never = new Promise<tr.SpawnResult>(() => { /* never settles */ });
    const spawner: tr.Spawner = () => {
      // the CLI renews out-of-band, then the process hangs instead of exiting
      setTimeout(() => { renewed = true; }, 20);
      return never;
    };
    const t0 = Date.now();
    const out = await tr.runTokenRefresh({
      command: 'claude',
      spawner,
      cwd: tmpCwd(),
      probe: () => renewed,
      probePollMs: 5
    });
    assert.deepStrictEqual(out, { ok: true, step: 'auth-status' });
    assert.ok(Date.now() - t0 < 2_000, 'must not wait on a process that never exits');
  })) p++; else f++;

  // ---- runner: failure modes ----

  // ---- runner: an async probe (the real one reads the keychain with async `execFile`, spec 2026-11-14-poll-path-probes A2) ----

  if (await test('async probe resolving true → already-ok, no spawn', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => { calls.push(args); return Promise.resolve({ code: 0 }); };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: async () => true });
    assert.deepStrictEqual(out, { ok: true, step: 'already-ok' });
    assert.strictEqual(calls.length, 0);
  })) p++; else f++;

  if (await test('async probe turning true after the first spawn → auth-status', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => { calls.push(args); return Promise.resolve({ code: 0 }); };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: async () => calls.length >= 1 });
    assert.deepStrictEqual(out, { ok: true, step: 'auth-status' });
    assert.strictEqual(calls.length, 1);
  })) p++; else f++;

  if (await test('async probe turning true only after the second spawn → spawn-turn', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => { calls.push(args); return Promise.resolve({ code: 0 }); };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: async () => calls.length >= 2 });
    assert.deepStrictEqual(out, { ok: true, step: 'spawn-turn' });
    assert.strictEqual(calls.length, 2);
  })) p++; else f++;

  // The case a missed `await` fails: an un-awaited promise is truthy and would report a renewal.
  if (await test('async probe always resolving false → not ok, and both steps spawned', async () => {
    const calls: string[][] = [];
    const spawner: tr.Spawner = (_c, args) => { calls.push(args); return Promise.resolve({ code: 0 }); };
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: async () => false });
    assert.strictEqual(out.ok, false);
    assert.deepStrictEqual(calls, [['auth', 'status'], ['-p', 'ok', '--model', 'haiku']]);
  })) p++; else f++;

  if (await test('exit 0 but the token is STILL expired → 502, not a false success', async () => {
    const out = await tr.runTokenRefresh({ command: 'claude', spawner: ok0, cwd: tmpCwd(), probe: () => false });
    assert.strictEqual(out.ok, false);
    if (!out.ok) {
      assert.strictEqual(out.httpStatus, 502);
      assert.match(out.error, /still/i);
      assert.notStrictEqual(out.cliMissing, true);
    }
  })) p++; else f++;

  if (await test('ENOENT on both steps → 502 and cliMissing (Docker / no CLI)', async () => {
    const spawner: tr.Spawner = () => Promise.resolve({ code: null, error: 'claude CLI not found', notFound: true });
    const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => false });
    assert.strictEqual(out.ok, false);
    if (!out.ok) {
      assert.strictEqual(out.httpStatus, 502);
      assert.strictEqual(out.cliMissing, true);
      assert.match(out.error, /not found/);
    }
  })) p++; else f++;

  for (const [step, isMissing] of [
    ['auth status', (args: string[]) => args[0] === 'auth'],
    ['the -p turn', (args: string[]) => args[0] === '-p']
  ] as const) {
    if (await test(`ENOENT on ${step} only → 502 without cliMissing, and autoRenew backs off instead of switching off`, async () => {
      const spawner: tr.Spawner = (_c, args) =>
        Promise.resolve(isMissing(args) ? { code: null, error: 'claude CLI not found', notFound: true } : { code: 1, error: 'nope' });
      const out = await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => false });
      assert.strictEqual(out.ok, false);
      if (!out.ok) assert.strictEqual(out.httpStatus, 502);
      assert.ok(!('cliMissing' in out), 'the other step found the CLI');
      tr.resetAutoRenew();
      try {
        await tr.autoRenew({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => false });
        const { disabled, failures } = tr.autoRenewGate();
        assert.deepStrictEqual({ disabled, failures }, { disabled: false, failures: 1 });
      } finally { tr.resetAutoRenew(); }
    })) p++; else f++;
  }

  if (await test('spawner rejection → 502, in-flight flag released', async () => {
    const boom: tr.Spawner = () => Promise.reject(new Error('boom'));
    const out = await tr.runTokenRefresh({ command: 'claude', spawner: boom, cwd: tmpCwd(), probe: () => false });
    assert.strictEqual(out.ok, false);
    if (!out.ok) assert.strictEqual(out.httpStatus, 502);
    const again = await tr.runTokenRefresh({ command: 'claude', spawner: ok0, cwd: tmpCwd(), probe: () => true });
    assert.deepStrictEqual(again, { ok: true, step: 'already-ok' });
  })) p++; else f++;

  if (await test('concurrent call while one runs → 409; first still succeeds', async () => {
    let release!: () => void;
    let renewed = false;
    const gate = new Promise<tr.SpawnResult>((resolve) => { release = () => resolve({ code: 0 }); });
    // Must stay genuinely in flight: neither `already-ok` nor a probe that goes
    // true would hold the flight long enough for the second call to contend.
    const slow: tr.Spawner = () => gate;
    const first = tr.runTokenRefresh({ command: 'claude', spawner: slow, cwd: tmpCwd(), probe: () => renewed, probePollMs: 5 });
    // give the first call a tick to claim the flight
    await new Promise((r) => setImmediate(r));
    const second = await tr.runTokenRefresh({ command: 'claude', spawner: ok0, cwd: tmpCwd(), probe: () => false });
    assert.strictEqual(second.ok, false);
    if (!second.ok) assert.strictEqual(second.httpStatus, 409);
    renewed = true;
    release();
    const out = await first;
    assert.strictEqual(out.ok, true);
  })) p++; else f++;

  // ---- cwd ----

  // ---- autoRenew: the fire-and-forget state machine usage.ts drives ----

  if (await test('autoRenew: first call runs; a failure then holds it for the backoff', async () => {
    tr.resetAutoRenew();
    let runs = 0;
    const run = async (): Promise<tr.RefreshOutcome> => {
      runs++;
      return { ok: false, httpStatus: 502, error: 'nope' };
    };
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000 });
    assert.strictEqual(runs, 1);
    assert.strictEqual(tr.autoRenewGate().failures, 1);
    // 4 min later: still held.
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000 + 4 * 60_000 });
    assert.strictEqual(runs, 1, 'must not respawn inside the backoff');
    // 5 min later: released.
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000 + 5 * 60_000 });
    assert.strictEqual(runs, 2);
    assert.strictEqual(tr.autoRenewGate().failures, 2);
  })) p++; else f++;

  if (await test('autoRenew: success resets the failure count and fires onRenewed', async () => {
    tr.resetAutoRenew();
    let renewed = 0;
    await tr.autoRenew({
      command: 'claude',
      probe: () => false,
      run: async () => ({ ok: false, httpStatus: 502, error: 'nope' }),
      now: 1_000_000
    });
    assert.strictEqual(tr.autoRenewGate().failures, 1);
    await tr.autoRenew({
      command: 'claude',
      probe: () => false,
      run: async () => ({ ok: true, step: 'auth-status' }),
      now: 1_000_000 + 10 * 60_000,
      onRenewed: () => { renewed++; }
    });
    assert.strictEqual(renewed, 1);
    assert.strictEqual(tr.autoRenewGate().failures, 0);
  })) p++; else f++;

  if (await test('autoRenew: cliMissing disables it permanently (Docker)', async () => {
    tr.resetAutoRenew();
    let runs = 0;
    const run = async (): Promise<tr.RefreshOutcome> => {
      runs++;
      return { ok: false, httpStatus: 502, error: 'claude CLI not found', cliMissing: true };
    };
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000 });
    assert.strictEqual(runs, 1);
    assert.strictEqual(tr.autoRenewGate().disabled, true);
    // A day later it still refuses — retrying a missing binary is pure waste.
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000 + 24 * 3_600_000 });
    assert.strictEqual(runs, 1);
  })) p++; else f++;

  if (await test('autoRenew: a 409 is not counted as a failure', async () => {
    tr.resetAutoRenew();
    await tr.autoRenew({
      command: 'claude',
      probe: () => false,
      run: async () => ({ ok: false, httpStatus: 409, error: 'refresh already running' }),
      now: 1_000_000
    });
    assert.strictEqual(tr.autoRenewGate().failures, 0, 'losing a race is not a failure');
    assert.strictEqual(tr.autoRenewGate().disabled, false);
  })) p++; else f++;

  if (await test('autoRenew: a throwing runner counts as a failure, never escapes', async () => {
    tr.resetAutoRenew();
    await tr.autoRenew({
      command: 'claude',
      probe: () => false,
      run: async () => { throw new Error('boom'); },
      now: 1_000_000
    });
    assert.strictEqual(tr.autoRenewGate().failures, 1);
    assert.strictEqual(tr.autoRenewGate().inFlight, false, 'flight released after a throw');
  })) p++; else f++;

  // ---- one renewal per login folder ----

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'renew-folders-'));
  const folderA = { dir: plainFolder(), main: true, accountUuid: 'a' };
  const folderB = { dir: path.join(home, '.claude-b'), main: false, accountUuid: 'b' };

  if (await test('runTokenRefresh runs claude on the folder it was given; the main one has no CLAUDE_CONFIG_DIR key', async () => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/elsewhere';
    try {
      const envs: NodeJS.ProcessEnv[] = [];
      const spawner: tr.Spawner = async (_c, _a, o) => { envs.push(o.env); return { code: 1 }; };
      await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => false, folder: folderB });
      await tr.runTokenRefresh({ command: 'claude', spawner, cwd: tmpCwd(), probe: () => false, folder: folderA });
      assert.deepStrictEqual(envs.map(e => e.CLAUDE_CONFIG_DIR), [folderB.dir, folderB.dir, undefined, undefined]);
      assert.ok(!('CLAUDE_CONFIG_DIR' in envs[2]!), 'a key set to undefined would still reach some readers');
      assert.ok(envs.every(e => e[tr.REFRESH_MARKER_ENV] === '1'));
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  })) p++; else f++;

  if (await test('one folder backing off does not hold another back', async () => {
    tr.resetAutoRenew();
    const ran: string[] = [];
    const run = async (o: tr.RefreshOptions): Promise<tr.RefreshOutcome> => { ran.push(o.folder!.accountUuid); return { ok: false, httpStatus: 502, error: 'nope' }; };
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_000, folder: folderA });
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_001, folder: folderA });
    await tr.autoRenew({ command: 'claude', probe: () => false, run, now: 1_000_001, folder: folderB });
    assert.deepStrictEqual(ran, ['a', 'b']);
    assert.strictEqual(tr.autoRenewGate(folderA).failures, 1);
    assert.strictEqual(tr.autoRenewGate().failures, 0, 'nor the source of a machine without accounts');
  })) p++; else f++;

  if (await test('a second folder renews while the first is still running', async () => {
    tr.resetAutoRenew();
    let release: (r: tr.SpawnResult) => void = () => {};
    const slow: tr.Spawner = () => new Promise(r => { release = r; });
    let renewedA = false;
    const first = tr.runTokenRefresh({ command: 'claude', spawner: slow, cwd: tmpCwd(), probe: () => renewedA, probePollMs: 5, folder: folderA });
    const second = await tr.runTokenRefresh({ command: 'claude', spawner: async () => ({ code: 0 }), cwd: tmpCwd(), probe: () => true, folder: folderB });
    const again = await tr.runTokenRefresh({ command: 'claude', spawner: slow, cwd: tmpCwd(), probe: () => false, folder: folderA });
    renewedA = true;
    release({ code: 0 });
    await first;
    assert.strictEqual(second.ok, true);
    assert.deepStrictEqual(again, { ok: false, httpStatus: 409, error: 'refresh already running' });
  })) p++; else f++;

  if (await test('while renewals are held none starts in any folder and the gate stands still; the next one after it runs', async () => {
    tr.resetAutoRenew();
    const ran: string[] = [];
    let probes = 0;
    const spawner: tr.Spawner = async (_c, args) => { ran.push(args[0]!); return { code: 0 }; };
    const opts = { command: 'claude', spawner, cwd: tmpCwd(), probe: () => { probes++; return ran.length > 0; } };
    const release = tr.holdRenewals();
    for (const folder of [folderA, folderB, null]) {
      const before = tr.autoRenewGate(folder);
      await tr.autoRenew({ ...opts, now: 1_000, folder });
      assert.deepStrictEqual(tr.autoRenewGate(folder), before);
      assert.deepStrictEqual(await tr.runTokenRefresh({ ...opts, folder }), { ok: false, httpStatus: 409, error: 'an account is being removed' });
    }
    assert.deepStrictEqual([ran, probes], [[], 0]);
    release();
    const second = tr.holdRenewals();
    release();
    await tr.autoRenew({ ...opts, now: 1_001, folder: folderB });
    assert.deepStrictEqual(ran, [], 'a hold ends only its own');
    second();
    await tr.autoRenew({ ...opts, now: 1_002, folder: folderB });
    assert.deepStrictEqual(ran, ['auth']);
    assert.strictEqual(tr.autoRenewGate(folderB).lastAttempt, 1_002);
  })) p++; else f++;

  // #862: real children through the real spawner. `spawnWatching` probes for as long as the spawn runs, so one that never settled re-read the keychain every two
  // seconds for ever, and its folder's flight was never released.
  if (await test('a claude that ignores SIGTERM: both steps time out, probing stops and the flight is released', async () => {
    const folder = { dir: plainFolder('/tmp/cad-stubborn'), main: true, accountUuid: 'stubborn' };
    let probes = 0;
    const stubborn: tr.Spawner = (_cmd, _args, o) =>
      tr.defaultSpawner('sh', ['-c', 'trap "" TERM; while :; do sleep 0.05; done'], { ...o, timeout: 100, graceMs: 100 });
    const flight = tr.runTokenRefresh({ command: 'claude', spawner: stubborn, cwd: tmpCwd(), folder, probe: () => { probes++; return false; }, probePollMs: 20 });
    const out = await Promise.race([flight, new Promise<'hung'>(resolve => setTimeout(resolve, 3000, 'hung'))]);
    assert.deepStrictEqual(out, { ok: false, httpStatus: 502, error: 'claude timed out' });
    const seen = probes;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.strictEqual(probes, seen, 'the credential store is still being probed');
    assert.deepStrictEqual(await tr.runTokenRefresh({ command: 'claude', spawner: ok0, cwd: tmpCwd(), folder, probe: () => true }), { ok: true, step: 'already-ok' },
      'a 409 here means the flight was never released');
  })) p++; else f++;

  if (await test('the real spawner: exit 0, a non-zero exit, a missing binary, and stdin closed so nothing waits on it', async () => {
    const o = { cwd: os.tmpdir(), timeout: 5000, env: process.env };
    assert.deepStrictEqual(await tr.defaultSpawner('sh', ['-c', 'cat'], o), { code: 0 });
    assert.deepStrictEqual(await tr.defaultSpawner('sh', ['-c', 'exit 3'], o), { code: 3, error: 'claude exited with code 3' });
    assert.deepStrictEqual(await tr.defaultSpawner('sh', ['-c', 'trap "exit 143" TERM; while :; do sleep 0.05; done'], { ...o, timeout: 100 }),
      { code: null, error: 'claude timed out' }, 'a claude that ends itself on SIGTERM timed out too');
    assert.deepStrictEqual(await tr.defaultSpawner('/nonexistent/cad-claude', [], o), { code: null, error: 'claude CLI not found', notFound: true });
  })) p++; else f++;

  if (await test('refreshCwd is a dedicated dir under the given home', () => {
    assert.strictEqual(tr.refreshCwd('/h'), path.join('/h', '.claude', 'dashboard-refresh'));
  })) p++; else f++;

  // ---- #178: the refresh turn must be told apart from a person's headless session ----

  if (await test('refreshEnv stamps CLAUDE_DASHBOARD_REFRESH=1 and strips the API-key/proxy vars', () => {
    const env = tr.refreshEnv({
      PATH: '/bin', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_API_BASE_URL: 'c'
    });
    assert.strictEqual(tr.REFRESH_MARKER_ENV, 'CLAUDE_DASHBOARD_REFRESH');
    assert.strictEqual(env.CLAUDE_DASHBOARD_REFRESH, '1');
    assert.strictEqual(env.PATH, '/bin');
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_API_BASE_URL']) {
      assert.ok(!(k in env), `${k} must not reach the refresh child`);
    }
  })) p++; else f++;

  if (await test('refreshEnv overrides an inherited empty marker and leaves the parent env untouched', () => {
    const parent: NodeJS.ProcessEnv = { CLAUDE_DASHBOARD_REFRESH: '' };
    assert.strictEqual(tr.refreshEnv(parent).CLAUDE_DASHBOARD_REFRESH, '1');
    assert.strictEqual(parent.CLAUDE_DASHBOARD_REFRESH, '', 'the server\'s own env is not mutated');
  })) p++; else f++;

  if (await test('isRefreshSession: true only for a transcript in the refresh cwd\'s project dir', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-refresh-home-'));
    try {
      const projects = path.join(home, '.claude', 'projects');
      const refreshDir = path.join(projects, tr.refreshCwd(home).replace(/[^A-Za-z0-9]/g, '-'));
      const otherDir = path.join(projects, '-some-project');
      fs.mkdirSync(refreshDir, { recursive: true });
      fs.mkdirSync(otherDir, { recursive: true });
      fs.writeFileSync(path.join(refreshDir, 'r1.jsonl'), '{}\n');
      fs.writeFileSync(path.join(otherDir, 'o1.jsonl'), '{}\n');
      assert.strictEqual(tr.isRefreshSession('r1', home), true);
      assert.strictEqual(tr.isRefreshSession('o1', home), false, 'a session in any other project is a real one');
      assert.strictEqual(tr.isRefreshSession('missing', home), false);
      assert.strictEqual(tr.isRefreshSession('../-some-project/o1', home), false, 'a path-shaped id never reaches the filesystem');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  })) p++; else f++;

  console.log(`\ntoken-refresh: ${p} passed, ${f} failed`);
  return f;
}
