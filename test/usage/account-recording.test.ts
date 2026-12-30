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
import { accountStateDir, takenOverBy, takeOverUsageFiles } from '../../server/lib/account-state.js';
import { accountProfile, accountUsage, refreshAllAccounts, servedUsageDir, startAccountRecording } from '../../server/lib/account-usage.js';
import { setSettings } from '../../server/lib/settings.js';
import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { emptyState, HISTORY_FILE, PROFILE_FILE, readRecentSamples, stopUsageRecording } from '../../server/lib/usage-history.js';
import { LEDGER_FILE, ledgerCursorOffsets, readLedgerSince } from '../../server/lib/usage-ledger.js';
import { A, B, bed, settled, type Bed } from '../account-bed.js';
import { PROJECT_DIR, testAsync } from '../api-harness.js';
import { failListings, failReads } from '../fs-bytes.js';

const FILES = [HISTORY_FILE, PROFILE_FILE, LEDGER_FILE];
const C = 'cccccccc-3333-4333-8333-333333333333';
const pause = (ms = 5): Promise<void> => new Promise(r => setTimeout(r, ms));

/** A state folder of its own, which is also the home, for the takeover cases, which need no server. */
async function stateDir(fn: (dir: string) => void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-state-'));
  const names = ['DASHBOARD_STATE_DIR', 'HOME'] as const;
  const before = names.map(n => process.env[n]);
  for (const n of names) process.env[n] = dir;
  try { fn(dir); } finally {
    names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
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

  check(await testAsync('takeover: nothing moves while the main login or the marker cannot be read, and the next call does it (#949)', () => stateDir(dir => {
    const identity = path.join(dir, '.claude.json');
    fs.writeFileSync(identity, JSON.stringify({ oauthAccount: { accountUuid: A } }));
    plant(dir, 'old');
    // The main login was not read, so another one passes for it. There is no marker yet, and out of descriptors opening one that is not there fails too.
    let broken = failReads(q => q === identity || q.endsWith('taken-over.json'));
    try { assert.deepEqual([takeOverUsageFiles(B), takeOverUsageFiles(null)], [false, false]); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    assert.equal(takeOverUsageFiles(B), false, 'read now, and B is not the main one: whoever asked had read it badly');
    assert.deepEqual([fs.existsSync(path.join(dir, 'accounts')), readIn(dir, LEDGER_FILE)], [false, `old ${LEDGER_FILE}`]);
    assert.equal(takeOverUsageFiles(A), true);
    assert.equal(readIn(accountStateDir(A), LEDGER_FILE), `old ${LEDGER_FILE}`);

    plant(dir, 'again');
    broken = failReads(q => q.endsWith('taken-over.json'));
    try { assert.equal(takeOverUsageFiles(B), true, 'the marker is there, so the files have gone'); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    assert.deepEqual([fs.existsSync(accountStateDir(B)), readIn(dir, LEDGER_FILE), takenOverBy()], [false, `again ${LEDGER_FILE}`, A]);
  })));

  check(await testAsync('takeover: waits while the identity of the main login is half-written, also beside another login in CLAUDE_CONFIG_DIR (#949)', () => stateDir(dir => {
    const identity = path.join(dir, '.claude.json');
    const own = path.join(dir, 'elsewhere');
    const whole = JSON.stringify({ oauthAccount: { accountUuid: A } });
    fs.writeFileSync(identity, whole.slice(0, 20));
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: B } }));
    plant(dir, 'old');
    assert.equal(takeOverUsageFiles(null), false, 'nobody is signed in, or so it looks');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = own;
    try {
      assert.equal(knownAccounts().mainUuid, B, 'the other login passes for the main one');
      assert.equal(takeOverUsageFiles(B), false);
      assert.deepEqual([fs.existsSync(path.join(dir, 'accounts')), readIn(dir, LEDGER_FILE)], [false, `old ${LEDGER_FILE}`]);
      fs.writeFileSync(identity, whole);
      assert.equal(takeOverUsageFiles(A), true);
      assert.equal(readIn(accountStateDir(A), LEDGER_FILE), `old ${LEDGER_FILE}`);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  })));

  check(await testAsync('takeover: a login folder that is not the main one holds nothing up, and with nothing to move nothing waits (#949)', () => stateDir(dir => {
    const identity = path.join(dir, '.claude.json');
    const other = path.join(dir, '.claude-x', '.claude.json');
    fs.mkdirSync(path.dirname(other));
    for (const [file, accountUuid] of [[identity, A], [other, B]] as const) fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid } }));
    let broken = failReads(q => q === identity);
    try { assert.equal(takeOverUsageFiles(null), true); } finally { broken.restore(); }
    assert.equal(fs.existsSync(path.join(dir, 'accounts')), false);
    plant(dir, 'old');
    fs.appendFileSync(other, '\n'); // changed, so the identity held for it no longer answers
    broken = failReads(q => q === other);
    try { assert.equal(takeOverUsageFiles(A), true); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    assert.equal(readIn(accountStateDir(A), LEDGER_FILE), `old ${LEDGER_FILE}`);
  })));

  // The server was started inside B's login, so B passes for the main one while A's folder cannot be read.
  for (const then of ['it is read and is the main one', 'it is gone, so B is the main one']) {
    check(await testAsync(`a tick while the main login cannot be read records in the old files, and they all move once ${then} (#949)`, () => bed(async b => {
      const profile = emptyState();
      profile.buckets[33]!.lifetimeObservedMin = 1234;
      fs.writeFileSync(path.join(b.h.home, PROFILE_FILE), JSON.stringify(profile));
      fs.writeFileSync(path.join(b.h.home, HISTORY_FILE), '');
      setSettings({ recordUsageHistory: true });
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = b.folderB;
      fs.mkdirSync(path.join(b.h.home, '.claude', 'projects'), { recursive: true });
      fs.symlinkSync(path.join(b.h.home, '.claude', 'projects'), path.join(b.folderB, 'projects'));
      const identity = path.join(b.h.home, '.claude.json');
      fs.appendFileSync(identity, '\n'); // changed, so the identity held for it no longer answers
      const broken = failReads(q => q === identity);
      try {
        await tick(); // seeds the ledger
        write(b, 's', [spent('m1', 5)]);
        await tick();
        assert.ok(broken.failures() > 0);
        assert.equal(fs.existsSync(path.join(b.h.home, 'accounts')), false, 'nothing begun that would keep the old files out');
        assert.deepEqual([servedUsageDir(B), servedUsageDir()], [undefined, undefined], 'read where it is');
        assert.equal(readLedgerSince(0, b.h.home).at(-1)?.tok['claude-opus-5']?.in, 5);
        assert.equal(accountProfile(B).buckets[33]!.lifetimeObservedMin, 1234);
        broken.restore();
        const main = then.startsWith('it is read') ? A : B;
        if (main === B) b.signOut('.claude');
        await tick();
        b.answers['tok-a'] = b.answers['tok-b'] = { fiveHour: 3, sevenDay: 50 }; // a new reading, so there is one to write
        await tick();
        assert.equal(takenOverBy(), main);
        assert.ok(ledger(main).includes(5));
        assert.deepEqual(FILES.filter(name => fs.existsSync(path.join(b.h.home, name))), [], 'nothing goes on in the old place');
        assert.equal(readRecentSamples(accountStateDir(main)).at(-1)?.utilization, 3, 'recorded in its own folder from there on');
        assert.equal(JSON.parse(readIn(accountStateDir(main), PROFILE_FILE)!).buckets[33].lifetimeObservedMin, 1234, 'and not saved over');
        assert.equal(accountProfile(main).buckets[33]!.lifetimeObservedMin, 1234);
        assert.equal(servedUsageDir(main), accountStateDir(main));
      } finally {
        broken.restore();
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    })));
  }

  check(await testAsync('takeover: one that cannot write its marker leaves every file where it was and says so, and the next call does it (#949)', () => stateDir(dir => {
    plant(dir, 'old');
    overrideAtomicRename(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
    try { assert.equal(takeOverUsageFiles(A), false); } finally { overrideAtomicRename(null); }
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [null, `old ${f}`]);
    assert.equal(takeOverUsageFiles(A), true);
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [`old ${f}`, null]);
  })));

  check(await testAsync('takeover: one that fails between two files puts the moved one back, so nobody records half in each place (#949)', () => stateDir(dir => {
    plant(dir, 'old');
    const real = fs.renameSync;
    (fs as any).renameSync = (from: string, to: string) => {
      if (from === path.join(dir, PROFILE_FILE)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real(from, to);
    };
    try { assert.equal(takeOverUsageFiles(A), false); } finally { (fs as any).renameSync = real; }
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [null, `old ${f}`]);

    const broken = failReads(q => q.endsWith('taken-over.json'));
    try {
      assert.equal(takeOverUsageFiles(A), false, 'a marker that cannot be read, and files no account has yet: still waiting');
      // No descriptor left fails the listing too.
      const unlisted = failListings(q => q === path.join(dir, 'accounts'));
      try { assert.equal(takeOverUsageFiles(A), false, 'nor can the accounts be listed: nothing says that the files moved'); } finally { unlisted.restore(); }
      assert.ok(unlisted.failures() > 0);
    } finally {
      broken.restore();
    }
    assert.ok(broken.failures() > 0);
    assert.equal(takeOverUsageFiles(A), true);
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(dir, f)], [`old ${f}`, null]);
  })));

  check(await testAsync('takeover: with an unread marker, files of the same names in another account’s folder do not count as the moved ones (#949)', () => stateDir(dir => {
    plant(dir, 'old');
    const real = fs.renameSync;
    (fs as any).renameSync = (from: string, to: string) => {
      if (from === path.join(dir, PROFILE_FILE)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real(from, to);
    };
    try { assert.equal(takeOverUsageFiles(A), false); } finally { (fs as any).renameSync = real; }
    for (const id of [B, null]) { fs.mkdirSync(accountStateDir(id), { recursive: true }); plant(accountStateDir(id), 'own'); }

    const unread = (main: string): boolean => {
      const broken = failReads(q => q.endsWith('taken-over.json'));
      try { return takeOverUsageFiles(main); } finally { broken.restore(); assert.ok(broken.failures() > 0); }
    };
    assert.deepEqual([unread(A), unread(B)], [false, false], 'the folder of A has none of them');
    fs.rmdirSync(accountStateDir(A));
    fs.renameSync(accountStateDir(B), path.join(dir, 'aside'));
    assert.equal(unread(A), false, 'no account at all, and `unknown` is none');
    fs.renameSync(path.join(dir, 'aside'), accountStateDir(B));

    assert.equal(takeOverUsageFiles(A), true);
    for (const f of FILES) assert.deepEqual([readIn(accountStateDir(A), f), readIn(accountStateDir(B), f), readIn(dir, f)], [`old ${f}`, `own ${f}`, null]);
    plant(dir, 'again');
    assert.equal(unread(A), true, 'every account has them, so the one that took them over does');
  })));

  check(await testAsync('takeover: waits too while the folder in CLAUDE_CONFIG_DIR cannot be read and may be the main one, but not beside a login in ~/.claude (#949)', () => stateDir(dir => {
    const own = path.join(dir, 'elsewhere');
    const identity = path.join(own, '.claude.json');
    fs.mkdirSync(path.join(own, 'projects'), { recursive: true });
    fs.writeFileSync(identity, JSON.stringify({ oauthAccount: { accountUuid: A } }));
    plant(dir, 'old');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = own;
    const unread = (main: string | null): boolean => {
      fs.appendFileSync(identity, '\n'); // changed, so the identity held for it no longer answers
      const broken = failReads(q => q === identity);
      try { return takeOverUsageFiles(main); } finally { broken.restore(); assert.ok(broken.failures() > 0); }
    };
    try {
      assert.equal(unread(null), false, 'it keeps its sessions apart, so it is the main one');
      fs.rmdirSync(path.join(own, 'projects'));
      assert.equal(unread(null), false, 'no login in ~/.claude, so it would be');
      fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: B } }));
      fs.mkdirSync(path.join(dir, '.claude', 'projects'), { recursive: true });
      fs.symlinkSync(path.join(dir, '.claude', 'projects'), path.join(own, 'projects'));
      assert.equal(unread(B), true, 'the login in ~/.claude is the main one, whatever the other says');
      assert.equal(readIn(accountStateDir(B), LEDGER_FILE), `old ${LEDGER_FILE}`);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  })));

  for (const when of ['fetches', 'walks the transcripts']) {
    check(await testAsync(`a move that ends while a tick ${when}: its line goes where the ledger is by then (#949)`, () => bed(async b => {
      setSettings({ recordUsageHistory: true });
      fs.writeFileSync(path.join(b.h.home, HISTORY_FILE), '');
      write(b, 's', [ownedBy(A)]);
      const identity = path.join(b.h.home, '.claude.json');
      fs.appendFileSync(identity, '\n'); // changed, so the identity held for it no longer answers
      const broken = failReads(q => q === identity);
      const real = fs.openSync;
      try {
        await tick(); // seeds the ledger
        write(b, 's', [spent('m1', 5)]);
        await pause();
        const move = (): void => { broken.restore(); assert.equal(takeOverUsageFiles(A), true); };
        if (when === 'fetches') {
          b.tokens[B] = new Promise(resolve => setTimeout(() => { move(); resolve({ state: 'ok', token: 'tok-b' }); }, 20)) as never;
        } else {
          const open = fs.openSync;
          (fs as any).openSync = (...args: Parameters<typeof fs.openSync>) => {
            if (String(args[0]).endsWith(`${path.sep}s.jsonl`)) { (fs as any).openSync = open; const fd = open(...args); move(); return fd; }
            return open(...args);
          };
        }
        await refreshAllAccounts(true);
        assert.equal(takenOverBy(), A, 'the move did end');
        assert.ok(ledger(A).includes(5));
        assert.equal(fs.existsSync(path.join(b.h.home, LEDGER_FILE)), false, 'nothing is left where nobody reads it');
      } finally {
        broken.restore();
        (fs as any).openSync = real;
      }
    })));
  }

  check(await testAsync('while the launch log cannot be read no tokens are charged by guessing: the next tick counts them (#949)', () => recording(async b => {
    recordLaunch({ sessionId: 'on-a', accountUuid: B, atMs: Date.now() - 1 });
    write(b, 'on-a', [spent('a1', 10)]);
    const broken = failReads(q => q.endsWith('account-launches.jsonl'));
    try { await tick(); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    assert.deepEqual([ledger(A), ledger(B)], [[], []]);
    await tick();
    assert.deepEqual([ledger(A), ledger(B)], [[0], [10]]);
  })));

  check(await testAsync('a launch log this server may not read does not stop the recording: the other sources say whose the tokens are (#949)', () => recording(async b => {
    recordLaunch({ sessionId: 'elsewhere', accountUuid: B, atMs: Date.now() - 1 });
    const log = path.join(b.h.home, '.claude', 'dashboard', 'account-launches.jsonl');
    fs.chmodSync(log, 0);
    try {
      write(b, 'on-a', [spent('a1', 10)]);
      write(b, 'on-b', [spent('b1', 200)]);
      await tick();
      assert.deepEqual([ledger(A), ledger(B)], [[10], [200]]);
    } finally {
      fs.chmodSync(log, 0o644);
    }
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

  /** A week cell and a sample of its own for each account, and the three usage pages as served for `account` (the whole query, so '' asks for none). */
  const plantPast = (): void => {
    setSettings({ recordUsageHistory: true });
    knownAccounts();
    for (const [uuid, minutes, utilization] of [[A, 600, 11], [B, 900, 22]] as const) {
      const state = emptyState();
      state.buckets[33]!.lifetimeObservedMin = minutes;
      fs.mkdirSync(accountStateDir(uuid), { recursive: true });
      fs.writeFileSync(path.join(accountStateDir(uuid), PROFILE_FILE), JSON.stringify(state));
      fs.writeFileSync(path.join(accountStateDir(uuid), HISTORY_FILE), JSON.stringify({ t: Date.now() - 60_000, utilization, resetsAt: null }) + '\n');
    }
  };
  const pages = async (b: Bed, query: string): Promise<{ minutes: unknown; week: unknown; peak: unknown }> => {
    const [profile, history] = (await Promise.all(['profile', 'history'].map(u => b.h.req(`/api/usage/${u}${query}`)))).map(r => r.json as any);
    return { minutes: profile.cells[33].observedMin, week: profile.utilizationPct, peak: history.fiveHour[0]?.peakPct };
  };

  check(await testAsync('the usage pages of one account: its week, its limit and its history, whichever account is the default', () => bed(async b => {
    plantPast();
    b.answers['tok-b'] = { fiveHour: 1, sevenDay: 77 };
    void refreshAllAccounts();
    await settled(A, B);
    const a = { minutes: 600, week: 42, peak: 11 };
    const other = { minutes: 900, week: 77, peak: 22 };
    assert.deepEqual([await pages(b, `?account=${B}`), await pages(b, `?account=${A}`), await pages(b, ''), await pages(b, '?account=')], [other, a, a, a]);
    setDefaultAccount(B);
    assert.deepEqual([await pages(b, `?account=${A}`), await pages(b, '')], [a, other]);
  })));

  check(await testAsync('the token rates of one account come from its own ledger', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    knownAccounts();
    const now = Date.now();
    for (const [uuid, model] of [[A, 'claude-opus-5'], [B, 'claude-haiku-5']] as const) {
      fs.mkdirSync(accountStateDir(uuid), { recursive: true });
      const lines = [3, 2, 1].map(h => ({ v: 1, t: now - h * 3_600_000, prevT: now - (h + 1) * 3_600_000, tok: { [model]: { in: 5_000_000, out: 9, cc: 0, cr: 0 } } }));
      fs.writeFileSync(path.join(accountStateDir(uuid), LEDGER_FILE), lines.map(l => JSON.stringify(l) + '\n').join(''));
      fs.writeFileSync(path.join(accountStateDir(uuid), HISTORY_FILE), [4, 3, 2, 1].map(h =>
        JSON.stringify({ t: now - h * 3_600_000, utilization: 50 - h * 10, resetsAt: new Date(now + 3_600_000).toISOString() }) + '\n').join(''));
    }
    const models = async (query: string): Promise<string[]> => ((await b.h.req(`/api/usage/rates${query}`)).json as any).models.map((m: { model: string }) => m.model);
    assert.deepEqual([await models(`?account=${B}`), await models('')], [['claude-haiku-5'], ['claude-opus-5']]);
  })));

  check(await testAsync('an account this machine does not list has no usage pages, rather than the default account\'s', () => bed(async b => {
    plantPast();
    for (const page of ['profile', 'rates', 'history']) {
      for (const id of [C, '..%2F..%2Fetc']) {
        const r = await b.h.req(`/api/usage/${page}?account=${id}`);
        assert.deepEqual([r.status, r.json], [404, { error: 'unknown account' }], `${page} ${id}`);
      }
    }
  })));

  check(await testAsync('an account whose login is gone still shows what was recorded for it, without a limit', () => bed(async b => {
    plantPast();
    b.signOut('.claude-b');
    assert.deepEqual(await pages(b, `?account=${B}`), { minutes: 900, week: null, peak: 22 });
  })));

  const asked: string[] = [];
  check(await testAsync('with usage reading off, one account\'s pages read no login', () => bed(async b => {
    plantPast();
    assert.deepEqual(await pages(b, `?account=${B}`), { minutes: 900, week: null, peak: 22 });
    await pause(30);
    assert.deepEqual(asked, []);
  }, {
    env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n',
    deps: { readToken: async folder => { asked.push(folder?.accountUuid ?? 'plain'); return { state: 'ok', token: 'tok-b' }; } }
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

  const readings: [string | undefined, number | undefined][] = [];
  check(await testAsync('the limit alerts hear of every account\'s reading, and whose it is', () => recording(async b => {
    b.answers['tok-b'] = { fiveHour: 100, sevenDay: 100 };
    await tick();
    await settled(A, B);
    assert.deepEqual(new Map(readings), new Map([[A, 10], [B, 100]]));
  }, { deps: { onUsageReading: (l, _now, folder) => { readings.push([folder?.accountUuid, l?.fiveHour.utilization ?? undefined]); } } })));

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
