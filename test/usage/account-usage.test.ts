/** Limits per account: `account-usage.ts` over the two fixture logins of `account-bed.ts`. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { keychainService, listLoginFolders, plainFolder } from '../../server/lib/account-folders.js';
import { machineAccounts } from '../../server/lib/account-of.js';
import { accountStateDir, takeOverUsageFiles } from '../../server/lib/account-state.js';
import { knownAccounts, setDefaultAccount } from '../../server/lib/account-store.js';
import { accountUsage, defaultAccount, defaultProfile, defaultUsage, defaultUsageDir, refreshAllAccounts } from '../../server/lib/account-usage.js';
import { setSettings } from '../../server/lib/settings.js';
import { readToken, STALE_MAX_MS, type KeychainRead } from '../../server/lib/usage.js';
import { PROFILE_FILE } from '../../server/lib/usage-history.js';
import { A, B, bed, read, settled, until, type Bed } from '../account-bed.js';
import { testAsync } from '../api-harness.js';

export async function run(): Promise<number> {
  console.log('\n=== usage/account-usage ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { ok ? p++ : f++; };

  check(await testAsync('two accounts each have their own numbers', () => bed(async () => {
    void refreshAllAccounts();
    await settled(A, B);
    assert.deepEqual([read(A), read(B)], [[10, 42], [1, 0]]);
    assert.ok(Math.abs(accountUsage(B).readAtMs! - Date.now()) < 5000);
  })));

  check(await testAsync('asking for one account is enough to have it read', () => bed(async () => {
    assert.deepEqual(accountUsage(B), { usage: null, status: 'unavailable', readAtMs: null });
    await settled(B);
    assert.deepEqual(read(B), [1, 0]);
  })));

  check(await testAsync('one account signed out: the other keeps its numbers', () => bed(async b => {
    b.tokens[B] = { state: 'signed-out' };
    void refreshAllAccounts();
    await settled(A, B);
    assert.deepEqual(accountUsage(B), { usage: null, status: 'signed-out', readAtMs: null });
    assert.deepEqual(read(A), [10, 42]);
  })));

  check(await testAsync('an account that never answers does not hold the other back', () => bed(async b => {
    b.answers['tok-a'] = 'hang';
    void refreshAllAccounts();
    await settled(B);
    assert.deepEqual(read(B), [1, 0]);
    assert.equal(accountUsage(A).status, 'unavailable');
  })));

  check(await testAsync('an unknown account, and one without a login here, have no reading', () => bed(async b => {
    knownAccounts();
    b.signOut('.claude-b');
    for (const uuid of [B, 'cccccccc-3333-4333-8333-333333333333']) assert.deepEqual(accountUsage(uuid), { usage: null, status: 'signed-out', readAtMs: null });
  })));

  check(await testAsync('each folder reads its own Keychain entry, then its own file; the container variable is the main account\'s', () => bed(async b => {
    const [main, other] = listLoginFolders();
    const asked: string[] = [];
    const nothing = async (service: string): Promise<KeychainRead> => { asked.push(service); return { state: 'no-item' }; };
    const blob = (token: string): string => JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 60_000 } });
    fs.writeFileSync(path.join(plainFolder(), '.credentials.json'), blob('file-a'));
    fs.writeFileSync(path.join(b.folderB, '.credentials.json'), blob('file-b'));
    assert.deepEqual(await readToken(main, nothing), { state: 'ok', token: 'file-a' });
    assert.deepEqual(await readToken(other, nothing), { state: 'ok', token: 'file-b' });
    assert.deepEqual(await readToken(null, nothing), { state: 'ok', token: 'file-a' });
    assert.deepEqual(asked, ['Claude Code-credentials', keychainService(b.folderB), 'Claude Code-credentials']);
    assert.match(asked[1]!, /^Claude Code-credentials-[0-9a-f]{8}$/);
    assert.deepEqual(await readToken(other, async () => ({ state: 'item', text: blob('chain-b') })), { state: 'ok', token: 'chain-b' });
    const prev = process.env.CLAUDE_CREDENTIALS_JSON;
    process.env.CLAUDE_CREDENTIALS_JSON = blob('container');
    try {
      assert.deepEqual(await readToken(main, nothing), { state: 'ok', token: 'container' });
      assert.deepEqual(await readToken(null, nothing), { state: 'ok', token: 'container' });
      assert.deepEqual(await readToken(other, nothing), { state: 'ok', token: 'file-b' });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CREDENTIALS_JSON; else process.env.CLAUDE_CREDENTIALS_JSON = prev;
    }
  })));

  check(await testAsync('a Keychain that could not be read: a good file still answers, anything else is unread, with what the file said', () => bed(async b => {
    const other = listLoginFolders()[1]!;
    const file = path.join(b.folderB, '.credentials.json');
    const store = (token: string, expiresAt: number): void => fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } }));
    const unreadable = async (): Promise<KeychainRead> => ({ state: 'unreadable' });
    store('file-b', Date.now() + 60_000);
    assert.deepEqual(await readToken(other, unreadable), { state: 'ok', token: 'file-b' });
    store('file-b', 1);
    assert.deepEqual(await readToken(other, unreadable), { state: 'unread', otherwise: { state: 'expired' } });
    store('', 0);
    assert.deepEqual(await readToken(other, unreadable), { state: 'unread', otherwise: { state: 'signed-out' } });
    fs.rmSync(file);
    assert.deepEqual(await readToken(other, unreadable), { state: 'unread', otherwise: { state: 'missing' } });
    assert.deepEqual(await readToken(other, async () => ({ state: 'no-item' })), { state: 'missing' });
  })));

  check(await testAsync('an expired login is renewed on its own folder, and probed there', () => bed(async b => {
    b.tokens[B] = { state: 'expired' };
    void refreshAllAccounts();
    await settled(A, B);
    assert.deepEqual(b.renewals.map(r => r.folder?.accountUuid), [B]);
    assert.equal(await b.renewals[0]!.probe(), false, 'A being fine must not count as B renewed');
    b.tokens[B] = { state: 'ok', token: 'tok-b' };
    assert.equal(await b.renewals[0]!.probe(), true);
    b.renewals[0]!.onRenewed!();
    await until('the renewed account is read at the next look', () => read(B)[0] === 1);
  })));

  check(await testAsync('pace: the samples of two accounts do not mix', () => bed(async b => {
    const realNow = Date.now;
    const start = realNow();
    const resetsAt = new Date(start + 3 * 3_600_000).toISOString();
    try {
      b.answers['tok-a'] = { fiveHour: 10, sevenDay: 5, resetsAt };
      b.answers['tok-b'] = { fiveHour: 1, sevenDay: 5, resetsAt };
      void refreshAllAccounts(true);
      await settled(A, B);
      Date.now = () => start + 15 * 60_000;
      b.answers['tok-a'] = { fiveHour: 20, sevenDay: 5, resetsAt };
      void refreshAllAccounts(true);
      await until('second readings', () => read(A)[0] === 20 && accountUsage(B).readAtMs! >= start + 15 * 60_000);
      const [a, other] = [accountUsage(A).usage!.fiveHour, accountUsage(B).usage!.fiveHour];
      assert.ok(Math.abs(a.ratePerHour! - 40) < 1, `A at ${a.ratePerHour}`);
      assert.ok(a.projectedExhaustAt);
      assert.equal(other.ratePerHour, 0);
      assert.equal(other.projectedExhaustAt, null);
    } finally {
      Date.now = realNow;
    }
  })));

  check(await testAsync('a window past its reset reads 0%, the other stays, and the reading keeps its age', () => bed(async b => {
    const realNow = Date.now;
    const start = realNow();
    const at = (ms: number): string => new Date(start + ms).toISOString();
    b.answers['tok-b'] = { fiveHour: 100, sevenDay: 40, resetsAt: at(60_000), weekResetsAt: at(86_400_000) };
    void refreshAllAccounts();
    await settled(B);
    assert.deepEqual(read(B), [100, 40]);
    const readAt = accountUsage(B).readAtMs;
    b.answers['tok-b'] = 500; // the look below also starts a new read; it must not be what turns the figure
    try {
      Date.now = () => start + 61_000;
      assert.deepEqual(read(B), [0, 40]);
      assert.equal(accountUsage(B).readAtMs, readAt);
      assert.equal(accountUsage(B).usage!.fiveHour.resetsAt, null, 'the next window has not started');
    } finally {
      Date.now = realNow;
    }
  })));

  check(await testAsync('a named account whose last reading is past STALE_MAX_MS gives no figure', () => bed(async b => {
    const realNow = Date.now;
    void refreshAllAccounts();
    await settled(B);
    const readAt = accountUsage(B).readAtMs!;
    b.answers['tok-b'] = 'hang'; // the look below also starts a new read; it must not be what blanks the figure
    try {
      Date.now = () => readAt + STALE_MAX_MS + 1;
      assert.deepEqual(accountUsage(B), { usage: null, status: 'unavailable', readAtMs: null });
    } finally {
      Date.now = realNow;
    }
  })));

  /* -------------------------------------------------------- the default account */

  /** The four places other programs and the header read. */
  const outside = async (b: Bed): Promise<unknown[]> => {
    const [account, sessions, profile, hub] = await Promise.all(
      ['/api/account', '/api/sessions', '/api/usage/profile', '/api/hub/widgets/usage'].map(u => b.h.req(u)));
    return [account.json, sessions.json, profile.json, hub.json];
  };

  check(await testAsync('default B: every outside reader describes B, and A at 100% shows nowhere', () => bed(async b => {
    b.answers['tok-a'] = { fiveHour: 100, sevenDay: 100 };
    b.answers['tok-b'] = { fiveHour: 3, sevenDay: 4, weekResetsAt: new Date(Date.now() + 86_400_000).toISOString() };
    assert.deepEqual(setDefaultAccount(B), { ok: true });
    void refreshAllAccounts();
    await settled(A, B);
    const [account, sessions, profile, hub] = await outside(b) as any[];
    assert.equal(account.profile.name, 'Ben');
    assert.equal(account.usage.fiveHour.utilization, 3);
    assert.equal(account.usageStatus, 'ok');
    assert.equal(sessions.usage.fiveHour.utilization, 3);
    assert.equal(sessions.usage.sevenDay.utilization, 4);
    assert.deepEqual(hub.bars.map((x: any) => x.percent), [3, 4]);
    assert.ok(JSON.stringify(profile).includes('"utilizationPct":4'), JSON.stringify(profile).slice(0, 400));
    for (const body of [account, sessions, profile, hub]) assert.ok(!/"(utilization|utilizationPct|percent)":100/.test(JSON.stringify(body)));
    assert.equal(defaultUsage().usage?.fiveHour.utilization, 3);
  })));

  check(await testAsync('default B without a login: signed out, never A\'s numbers', () => bed(async b => {
    setDefaultAccount(B);
    b.signOut('.claude-b');
    void refreshAllAccounts();
    await settled(A);
    const [account, sessions] = await outside(b) as any[];
    assert.deepEqual(account, { profile: null, usage: null, usageStatus: 'signed-out' });
    assert.deepEqual([sessions.usage, sessions.usageStatus], [null, 'signed-out']);
  })));

  check(await testAsync('main account as default: its own profile and numbers, with a second account beside it', () => bed(async b => {
    void refreshAllAccounts();
    await settled(A, B);
    const [account] = await outside(b) as any[];
    assert.equal(account.profile.name, 'Ann');
    assert.equal(account.usage.fiveHour.utilization, 10);
  })));

  check(await testAsync('no account known: one reading, from where it always came', () => bed(async b => {
    void refreshAllAccounts();
    await until('a reading', () => defaultUsage().status === 'ok');
    const [account] = await outside(b) as any[];
    assert.equal(account.profile, null);
    assert.equal(account.usage.fiveHour.utilization, 7);
    assert.ok(!('readAtMs' in account));
  }, { accounts: 0 })));

  check(await testAsync('accounts listed but nobody signed in here, as in a container over the host\'s folder: as with no account known', () => bed(async b => {
    const dir = path.join(b.h.home, '.claude', 'dashboard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
      version: 1, defaultAccountUuid: A, accounts: [A, B].map((accountUuid, i) => ({ accountUuid, number: i + 1, addedAtMs: 1 }))
    }));
    assert.equal(machineAccounts().defaultUuid, A, 'the file is read');
    setSettings({ recordUsageHistory: true });
    await refreshAllAccounts(true);
    assert.deepEqual([defaultUsage().status, defaultUsage().usage?.fiveHour.utilization], ['ok', 7]);
    assert.equal(defaultUsageDir(), undefined);
    assert.equal(defaultAccount(), null);
    assert.ok(!fs.existsSync(accountStateDir(A)), 'the ledger stays the one-account file');
  }, { accounts: 0 })));

  check(await testAsync('every login gone from a machine that had some: the default account keeps its place', () => bed(async b => {
    knownAccounts();
    assert.deepEqual(setDefaultAccount(A), { ok: true });
    takeOverUsageFiles(A);
    b.signOut('.claude');
    b.signOut('.claude-b');
    assert.equal(defaultAccount()?.accountUuid, A);
    assert.equal(defaultUsageDir(), accountStateDir(A));
  })));

  check(await testAsync('the main login gone and no default ever chosen: the recorded past still shows, and no other account\'s', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    await refreshAllAccounts(true);
    b.signOut('.claude');
    const file = path.join(accountStateDir(A), PROFILE_FILE);
    const learned = JSON.parse(fs.readFileSync(file, 'utf8'));
    learned.buckets[33].lifetimeObservedMin = 1234;
    fs.writeFileSync(file, JSON.stringify(learned));
    assert.equal(defaultAccount(), null);
    assert.equal(defaultUsageDir(), accountStateDir(A));
    assert.equal(defaultProfile().buckets[33]!.lifetimeObservedMin, 1234);
    const history = (await b.h.req('/api/usage/history')).json as any;
    assert.equal(history.fiveHour[0]?.peakPct, 10, JSON.stringify(history).slice(0, 300));
  })));

  check(await testAsync('one login, in a ~/.claude-* folder: its past is the past, with nobody chosen', () => bed(async () => {
    assert.equal(defaultAccount(), null);
    assert.equal(defaultUsageDir(), accountStateDir(B));
  }, { accounts: 'b' })));

  check(await testAsync('a damaged accounts.json with two logins: no numbers at all, because nothing says whose are meant', () => bed(async b => {
    setDefaultAccount(B);
    await refreshAllAccounts(true);
    fs.writeFileSync(path.join(b.h.home, '.claude', 'dashboard', 'accounts.json'), '{nope');
    await outside(b);
    await new Promise(r => setTimeout(r, 50)); // time for a read of the plain login, which would be a guess as well
    const [account, sessions] = await outside(b) as any[];
    assert.deepEqual(account, { profile: null, usage: null, usageStatus: 'unavailable' });
    assert.deepEqual([sessions.usage, sessions.usageStatus], [null, 'unavailable']);
    b.signOut('.claude-b');
    assert.equal(defaultUsage().usage?.fiveHour.utilization, 10, 'one login left can only mean that one');
  })));

  check(await testAsync('SHOW_USAGE=false: the usage profile reads no token either', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    let asked = 0;
    for (const uuid of [A, B]) Object.defineProperty(b.tokens, uuid, { get: () => { asked++; return { state: 'ok', token: 'tok-a' }; }, configurable: true });
    assert.equal((await b.h.req('/api/usage/profile')).status, 200);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(asked, 0);
  }, { env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n' })));

  check(await testAsync('a login that leaves its folder and comes back starts from the files, not from what it held in memory', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    await refreshAllAccounts(true);
    const signIn = (uuid: string): void => fs.writeFileSync(path.join(b.h.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
    const file = path.join(accountStateDir(B), PROFILE_FILE);
    signIn(B); // B is read through ~/.claude from here on
    await refreshAllAccounts(true);
    const learned = JSON.parse(fs.readFileSync(file, 'utf8'));
    learned.buckets[33].lifetimeObservedMin = 4321;
    fs.writeFileSync(file, JSON.stringify(learned));
    signIn(A);
    assert.equal(accountUsage(B).readAtMs, null, 'the reading of the first time is gone');
    setDefaultAccount(B);
    assert.equal(defaultProfile().buckets[33]!.lifetimeObservedMin, 4321);
  })));

  check(await testAsync('the same between two ticks, when only a page asked for it', () => bed(async b => {
    await refreshAllAccounts(true);
    const signIn = (uuid: string): void => fs.writeFileSync(path.join(b.h.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
    signIn(B);
    accountUsage(B);
    signIn(A);
    assert.equal(accountUsage(B).readAtMs, null);
  })));

  check(await testAsync('a login that was gone for a while does not come back with its old reading', () => bed(async b => {
    await refreshAllAccounts(true);
    const file = path.join(b.folderB, '.claude.json');
    const identity = fs.readFileSync(file);
    fs.rmSync(file);
    await refreshAllAccounts(true);
    fs.writeFileSync(file, identity);
    assert.deepEqual(accountUsage(B), { usage: null, status: 'unavailable', readAtMs: null });
  })));

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
