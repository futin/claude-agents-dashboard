/**
 * What is written per account: the takeover of the one-account files, the token ledger split by session, and each login's own history and profile. The logins,
 * the endpoint and the token source are `account-bed.ts`'s; the transcripts are planted under the fixture home.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordLaunch } from '../../server/lib/account-launches.js';
import { knownAccounts, setDefaultAccount } from '../../server/lib/account-store.js';
import { accountStateDir, takeOverUsageFiles } from '../../server/lib/account-state.js';
import { accountUsage, refreshAllAccounts, startAccountRecording } from '../../server/lib/account-usage.js';
import { setSettings } from '../../server/lib/settings.js';
import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { emptyState, HISTORY_FILE, PROFILE_FILE, readRecentSamples, stopUsageRecording } from '../../server/lib/usage-history.js';
import { LEDGER_FILE, ledgerCursorOffsets, readLedgerSince } from '../../server/lib/usage-ledger.js';
import { A, B, bed, settled, type Bed } from '../account-bed.js';
import { PROJECT_DIR, testAsync } from '../api-harness.js';

const FILES = [HISTORY_FILE, PROFILE_FILE, LEDGER_FILE];
const C = 'cccccccc-3333-4333-8333-333333333333';
const pause = (ms = 5): Promise<void> => new Promise(r => setTimeout(r, ms));

/** A state folder of its own for the takeover cases, which need no server. */
async function stateDir(fn: (dir: string) => void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-state-'));
  const prev = process.env.DASHBOARD_STATE_DIR;
  process.env.DASHBOARD_STATE_DIR = dir;
  try { fn(dir); } finally {
    if (prev === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const plant = (dir: string, text: string, files = FILES): void => { for (const f of files) fs.writeFileSync(path.join(dir, f), `${text} ${f}\n`); };
const readIn = (dir: string, file: string): string | null => {
  try { return fs.readFileSync(path.join(dir, file), 'utf8').trim(); } catch { return null; }
};

/** One assistant record of `tokens` input tokens, stamped now unless told otherwise. */
const spent = (id: string, tokens: number, at = Date.now(), extra: object = {}): object => ({
  type: 'assistant', timestamp: new Date(at).toISOString(), ...extra,
  message: { role: 'assistant', id, model: 'claude-opus-5', usage: { input_tokens: tokens, output_tokens: 0 } }
});
const ownedBy = (accountUuid: string): object => ({ type: 'session-owner', accountUuid });

/** Appends to a session's transcript, or to one of its subagents'. */
function write(b: Bed, session: string, records: object[], agent?: string): void {
  const project = path.join(b.h.home, '.claude', 'projects', PROJECT_DIR);
  const file = agent ? path.join(project, session, 'subagents', `agent-${agent}.jsonl`) : path.join(project, `${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''));
}

/** Input tokens of every ledger line of one account, in order. */
const ledger = (uuid: string | null): number[] => readLedgerSince(0, accountStateDir(uuid)).map(l => l.tok['claude-opus-5']?.in ?? 0);

/** Recording on, two old sessions on disk, and the seeding tick done: whatever a case writes next falls in the first window. */
async function recording(fn: (b: Bed) => Promise<void>, opts: Parameters<typeof bed>[1] = {}): Promise<void> {
  await bed(async b => {
    setSettings({ recordUsageHistory: true });
    write(b, 'on-a', [ownedBy(A), spent('a0', 1000)]);
    write(b, 'on-b', [ownedBy(B), spent('b0', 2000)]);
    await refreshAllAccounts(true);
    await pause();
    await fn(b);
  }, opts);
}
const tick = async (): Promise<void> => { await pause(); await refreshAllAccounts(true); await pause(); };

export async function run(): Promise<number> {
  console.log('\n=== usage/account-recording ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { ok ? p++ : f++; };

  /* ------------------------------------------------------------- the takeover */

  check(await testAsync('the state folder of an account; anything that is no account id is the unknown one', () => stateDir(dir => {
    assert.equal(accountStateDir(A), path.join(dir, 'accounts', A));
    assert.equal(accountStateDir(null), path.join(dir, 'accounts', 'unknown'));
    assert.equal(accountStateDir('../../etc'), path.join(dir, 'accounts', 'unknown'));
  })));

  check(await testAsync('takeover: the three files move to the main account', () => stateDir(dir => {
    plant(dir, 'old');
    takeOverUsageFiles(A);
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [`old ${f}`, null]);
  })));

  check(await testAsync('takeover: happens once, whoever is the main account later and even if an older server wrote the files again', () => stateDir(dir => {
    plant(dir, 'old');
    takeOverUsageFiles(A);
    plant(dir, 'again');
    takeOverUsageFiles(B);
    takeOverUsageFiles(A);
    for (const f of FILES) {
      assert.deepEqual([readIn(accountStateDir(A), f), readIn(accountStateDir(B), f), readIn(dir, f)], [`old ${f}`, null, `again ${f}`]);
    }
  })));

  check(await testAsync('takeover: missing files are fine, and it still counts as done', () => stateDir(dir => {
    plant(dir, 'old', [LEDGER_FILE]);
    takeOverUsageFiles(A);
    assert.deepEqual(FILES.map(f => readIn(accountStateDir(A), f)), [null, null, `old ${LEDGER_FILE}`]);
    plant(dir, 'again');
    takeOverUsageFiles(A);
    assert.equal(readIn(accountStateDir(A), HISTORY_FILE), null);
  })));

  check(await testAsync('takeover: one cut short between two moves is finished at the next start, for the account that began it', () => stateDir(dir => {
    plant(dir, 'old');
    // The marker is written before the first move and once more after the last: failing that second write leaves what a crash leaves.
    let writes = 0;
    overrideAtomicRename((from, to) => { if (++writes > 1) throw new Error('crash'); fs.renameSync(from, to); });
    try { takeOverUsageFiles(A); } finally { overrideAtomicRename(null); }
    fs.renameSync(path.join(accountStateDir(A), LEDGER_FILE), path.join(dir, LEDGER_FILE)); // as if the crash had come before the last move
    takeOverUsageFiles(B);
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [`old ${f}`, null]);
    assert.ok(!fs.existsSync(accountStateDir(B)));
  })));

  check(await testAsync('starting the server moves the files; with no account known they stay and keep being used', async () => {
    const start = (b: Bed): void => {
      setSettings({ recordUsageHistory: true });
      plant(b.h.home, 'old');
      try { startAccountRecording(); } finally { stopUsageRecording(); }
    };
    await bed(async b => {
      start(b);
      assert.equal(readIn(accountStateDir(A), LEDGER_FILE), `old ${LEDGER_FILE}`);
    });
    await bed(async b => {
      start(b);
      await refreshAllAccounts(true);
      write(b, 's', [spent('m1', 5)]);
      await tick();
      assert.ok(!fs.existsSync(path.join(b.h.home, 'accounts')));
      assert.equal(readLedgerSince(0, b.h.home).length, 1);
      assert.equal(readRecentSamples(b.h.home)[0]?.utilization, 7);
    }, { accounts: 0 });
  }));

  /* ----------------------------------------------------------- the ledger split */

  check(await testAsync('each session\'s tokens go to its account, and a subagent\'s to the session that started it', () => recording(async b => {
    write(b, 'on-a', [spent('a1', 10)]);
    write(b, 'on-b', [spent('b1', 200)]);
    write(b, 'on-b', [spent('sub1', 3000)], 'x');
    await tick();
    assert.deepEqual([ledger(A), ledger(B), ledger(null)], [[10], [3200], []]);
  })));

  check(await testAsync('every known account gets a line each tick, the unknown one only when it has tokens', () => recording(async b => {
    await tick();
    assert.deepEqual([ledger(A), ledger(B), ledger(null)], [[0], [0], []]);
    write(b, 'nobody', [spent('n1', 7)]);
    write(b, 'foreign', [ownedBy(C), spent('c1', 8)]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B), ledger(null)], [[0, 0], [0, 0], [15]]);
    assert.ok(!fs.existsSync(accountStateDir(C)));
    assert.ok(!fs.existsSync(path.join(b.h.home, LEDGER_FILE)), 'nothing goes to the one-account file any more');
  })));

  check(await testAsync('a session that moved inside the tick is split at its launch', () => recording(async b => {
    const at = Date.now();
    write(b, 'on-a', [spent('a1', 10, at - 1)]);
    recordLaunch({ sessionId: 'on-a', accountUuid: B, atMs: at });
    write(b, 'on-a', [spent('a2', 200, at + 1)]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B)], [[10], [200]]);
  })));

  check(await testAsync('a copy made inside the tick brings the original\'s records along without spending them again', () => recording(async b => {
    const at = Date.now();
    const old = [ownedBy(A), spent('a1', 10, at - 1)];
    write(b, 'on-a', [old[1]!]);
    recordLaunch({ sessionId: 'copy', accountUuid: B, atMs: at, copyOf: 'on-a' });
    write(b, 'copy', [...old, spent('k1', 200, at + 1)]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B), ledger(null)], [[10], [200], []]);
  })));

  check(await testAsync('a copy made in a terminal, which no launch records: a turn both transcripts hold is the original\'s, and spent once', () => recording(async b => {
    const turn = spent('a1', 10);
    write(b, 'on-a', [turn]);
    write(b, 'a-fork', [turn, ownedBy(B), spent('k1', 200)]); // listed before the original, and naming B alone
    await tick();
    assert.deepEqual([ledger(A), ledger(B), ledger(null)], [[10], [200], []]);
  })));

  check(await testAsync('the owner a session names after the start of recording is taken as it passes', () => recording(async b => {
    write(b, 'late', [spent('l1', 5)]);
    await tick();
    write(b, 'late', [ownedBy(B), spent('l2', 6)]);
    await tick();
    assert.deepEqual([ledger(B), ledger(null)], [[0, 6], [5]]);
  })));

  /* --------------------------------------------------------------- the cadence */

  check(await testAsync('one tick for all logins: each ledger has one line a minute, over the same stretch', () => recording(async () => {
    await tick();
    const [a, other] = [A, B].map(u => readLedgerSince(0, accountStateDir(u)));
    assert.deepEqual([a!.length, other!.length], [1, 1]);
    assert.deepEqual([a![0]!.prevT, a![0]!.t], [other![0]!.prevT, other![0]!.t]);
  })));

  check(await testAsync('the ledger is written while one login is signed out, and while the endpoint fails', () => recording(async b => {
    b.tokens[A] = { state: 'signed-out' };
    write(b, 'on-a', [spent('a1', 10)]);
    await tick();
    b.answers['tok-b'] = 503;
    write(b, 'on-b', [spent('b1', 20)]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B)], [[10, 0], [0, 20]]);
  })));

  check(await testAsync('the ledger line reaches past the samples fetched in the same round', () => recording(async b => {
    b.answers['tok-a'] = { fiveHour: 12, sevenDay: 42 };
    b.tokens[A] = new Promise(resolve => setTimeout(resolve, 40, { state: 'ok', token: 'tok-a' })) as never;
    await tick();
    const sample = readRecentSamples(accountStateDir(A)).at(-1)!;
    assert.equal(sample.utilization, 12);
    assert.ok(readLedgerSince(0, accountStateDir(A)).at(-1)!.t >= sample.t);
  })));

  check(await testAsync('a login whose token source hangs does not hold the ledger back', () => recording(async b => {
    b.tokens[B] = new Promise(() => {}) as never;
    write(b, 'on-a', [spent('a1', 10)]);
    await refreshAllAccounts(true, 50);
    assert.deepEqual([ledger(A), ledger(B)], [[10], [0]]);
  })));

  check(await testAsync('recording switched off: nothing is written, and every recorder starts afresh when it comes back', () => recording(async b => {
    setSettings({ recordUsageHistory: false });
    write(b, 'on-a', [spent('a1', 10)]);
    await tick();
    assert.equal(ledgerCursorOffsets().size, 0);
    setSettings({ recordUsageHistory: true });
    await tick();
    assert.deepEqual([ledger(A), ledger(B)], [[], []], 'the first tick back seeds');
    write(b, 'on-b', [spent('b1', 20)]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B)], [[0], [20]]);
  })));

  /* --------------------------------------------------------------- the history */

  check(await testAsync('each login\'s samples and profile are its own', () => recording(async b => {
    assert.deepEqual([A, B].map(u => readRecentSamples(accountStateDir(u)).map(s => s.utilization)), [[10], [1]]);
    assert.deepEqual([A, B].map(u => fs.existsSync(path.join(accountStateDir(u), PROFILE_FILE))), [true, true]);
    assert.ok(!fs.existsSync(path.join(b.h.home, HISTORY_FILE)));
  })));

  check(await testAsync('the usage profile and history the dashboard serves are the default account\'s', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    knownAccounts();
    for (const [uuid, minutes, utilization] of [[A, 600, 11], [B, 900, 22]] as const) {
      const state = emptyState();
      state.buckets[33]!.lifetimeObservedMin = minutes;
      fs.mkdirSync(accountStateDir(uuid), { recursive: true });
      fs.writeFileSync(path.join(accountStateDir(uuid), PROFILE_FILE), JSON.stringify(state));
      fs.writeFileSync(path.join(accountStateDir(uuid), HISTORY_FILE), JSON.stringify({ t: Date.now() - 60_000, utilization, resetsAt: null }) + '\n');
    }
    const served = async (): Promise<unknown[]> => {
      const [profile, history] = (await Promise.all(['/api/usage/profile', '/api/usage/history'].map(u => b.h.req(u)))).map(r => r.json as any);
      return [profile.cells[33].observedMin, history.fiveHour[0]?.peakPct];
    };
    assert.deepEqual(await served(), [600, 11]);
    setDefaultAccount(B);
    assert.deepEqual(await served(), [900, 22]);
  })));

  check(await testAsync('with usage reading off, the first request for the past finds the files of a one-account past', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    fs.writeFileSync(path.join(b.h.home, HISTORY_FILE), JSON.stringify({ t: Date.now() - 60_000, utilization: 33, resetsAt: null }) + '\n');
    const history = (await b.h.req('/api/usage/history')).json as any;
    assert.equal(history.fiveHour[0]?.peakPct, 33);
  }, { env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n' })));

  check(await testAsync('the same when the rates are asked for first', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    plant(b.h.home, 'old');
    assert.equal((await b.h.req('/api/usage/rates')).status, 200);
    assert.deepEqual(FILES.map(f => [readIn(accountStateDir(A), f), readIn(b.h.home, f)]), FILES.map(f => [`old ${f}`, null]));
  }, { env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n' })));

  const readings: (string | undefined)[] = [];
  check(await testAsync('the limit alerts watch the main account only, also when another one is the default', () => recording(async b => {
    setDefaultAccount(B);
    b.answers['tok-b'] = { fiveHour: 100, sevenDay: 100 };
    await tick();
    await settled(A, B);
    assert.equal(accountUsage(B).usage?.fiveHour.utilization, 100);
    assert.deepEqual([...new Set(readings)], [A]);
  }, { deps: { onUsageReading: (_l, _now, folder) => { readings.push(folder?.accountUuid); } } })));

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
