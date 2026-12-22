/**
 * Limits per account: `account-usage.ts` over two fixture logins, a fake usage endpoint that answers by token, and a token source keyed by login folder. No
 * case reads the real Keychain, starts `claude` or leaves this machine.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { clearAccountCache } from '../../server/lib/account.js';
import { keychainService, listLoginFolders, plainFolder } from '../../server/lib/account-folders.js';
import { knownAccounts, setDefaultAccount } from '../../server/lib/account-store.js';
import { accountUsage, defaultUsage, refreshAllAccounts, resetAccountUsage } from '../../server/lib/account-usage.js';
import type { AutoRenewOptions } from '../../server/lib/token-refresh.js';
import { readToken, resetUsageCache, setUsageCycleDeps, type TokenState } from '../../server/lib/usage.js';
import { resetPaceStore } from '../../server/lib/usage-pace.js';
import { testAsync, withServer, type Harness } from '../api-harness.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const ENV = 'SHOW_USAGE=true\nSKIP_PROC_SCAN=true\n';

type Answer = { fiveHour: number; sevenDay: number; resetsAt?: string | null; weekResetsAt?: string | null } | 'hang' | number;

interface Bed {
  h: Harness;
  folderB: string;
  /** What the endpoint says to `tok-a`, `tok-b` and `tok-plain`. */
  answers: Record<string, Answer>;
  /** What each folder's token source says, by account; `plain` is the source of a machine with no account. */
  tokens: Record<string, TokenState>;
  renewals: AutoRenewOptions[];
  signOut(name: string): void;
}

async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`never happened: ${what}`);
}

async function bed(fn: (b: Bed) => Promise<void>, opts: { accounts?: 0 | 1 | 2; env?: string } = {}): Promise<void> {
  const prevDir = process.env.CLAUDE_CONFIG_DIR;
  const prevBase = process.env.CLAUDE_USAGE_BASE_URL;
  delete process.env.CLAUDE_CONFIG_DIR;
  const answers: Bed['answers'] = {
    'tok-a': { fiveHour: 10, sevenDay: 42 }, 'tok-b': { fiveHour: 1, sevenDay: 0 }, 'tok-plain': { fiveHour: 7, sevenDay: 8 }
  };
  const server = http.createServer((req, res) => {
    const a = answers[String(req.headers.authorization).replace('Bearer ', '')];
    if (a === 'hang') return;
    if (a === undefined || typeof a === 'number') return void res.writeHead(a ?? 500).end('{}');
    res.writeHead(200).end(JSON.stringify({
      five_hour: { utilization: a.fiveHour, resets_at: a.resetsAt ?? null }, seven_day: { utilization: a.sevenDay, resets_at: a.weekResetsAt ?? null }
    }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  process.env.CLAUDE_USAGE_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await withServer(opts.env ?? ENV, async h => {
      const signIn = (name: string, uuid: string, fullName: string): string => {
        const dir = path.join(h.home, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(name === '.claude' ? path.join(h.home, '.claude.json') : path.join(dir, '.claude.json'),
          JSON.stringify({ oauthAccount: { accountUuid: uuid, fullName, emailAddress: `${fullName}@example.com` } }));
        return dir;
      };
      const count = opts.accounts ?? 2;
      if (count > 0) signIn('.claude', A, 'Ann');
      const folderB = path.join(h.home, '.claude-b');
      if (count > 1) signIn('.claude-b', B, 'Ben');
      const tokens: Bed['tokens'] = {
        [A]: { state: 'ok', token: 'tok-a' }, [B]: { state: 'ok', token: 'tok-b' }, plain: { state: 'ok', token: 'tok-plain' }
      };
      const renewals: AutoRenewOptions[] = [];
      resetUsageCache();
      resetAccountUsage();
      resetPaceStore();
      clearAccountCache();
      setUsageCycleDeps({
        readToken: async folder => tokens[folder?.accountUuid ?? 'plain']!,
        autoRenew: async o => { renewals.push(o); }
      });
      const signOut = (name: string): void => fs.rmSync(name === '.claude' ? path.join(h.home, '.claude.json') : path.join(h.home, name, '.claude.json'));
      await fn({ h, folderB, answers, tokens, renewals, signOut });
    });
  } finally {
    setUsageCycleDeps(null);
    resetUsageCache();
    resetAccountUsage();
    resetPaceStore();
    clearAccountCache();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevDir;
    if (prevBase === undefined) delete process.env.CLAUDE_USAGE_BASE_URL; else process.env.CLAUDE_USAGE_BASE_URL = prevBase;
  }
}

const read = (uuid: string): [number | null | undefined, number | null | undefined] => {
  const u = accountUsage(uuid).usage;
  return [u?.fiveHour.utilization, u?.sevenDay.utilization];
};
const settled = (...uuids: string[]): Promise<void> => until('a first reading', () => uuids.every(u => accountUsage(u).status !== 'unavailable'));

export async function run(): Promise<number> {
  console.log('\n=== usage/account-usage ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { ok ? p++ : f++; };

  check(await testAsync('two accounts each have their own numbers', () => bed(async () => {
    refreshAllAccounts();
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
    refreshAllAccounts();
    await settled(A, B);
    assert.deepEqual(accountUsage(B), { usage: null, status: 'signed-out', readAtMs: null });
    assert.deepEqual(read(A), [10, 42]);
  })));

  check(await testAsync('an account that never answers does not hold the other back', () => bed(async b => {
    b.answers['tok-a'] = 'hang';
    refreshAllAccounts();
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
    const nothing = async (service: string): Promise<null> => { asked.push(service); return null; };
    const blob = (token: string): string => JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 60_000 } });
    fs.writeFileSync(path.join(plainFolder(), '.credentials.json'), blob('file-a'));
    fs.writeFileSync(path.join(b.folderB, '.credentials.json'), blob('file-b'));
    assert.deepEqual(await readToken(main, nothing), { state: 'ok', token: 'file-a' });
    assert.deepEqual(await readToken(other, nothing), { state: 'ok', token: 'file-b' });
    assert.deepEqual(await readToken(null, nothing), { state: 'ok', token: 'file-a' });
    assert.deepEqual(asked, ['Claude Code-credentials', keychainService(b.folderB), 'Claude Code-credentials']);
    assert.match(asked[1]!, /^Claude Code-credentials-[0-9a-f]{8}$/);
    assert.deepEqual(await readToken(other, async () => blob('chain-b')), { state: 'ok', token: 'chain-b' });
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

  check(await testAsync('an expired login is renewed on its own folder, and probed there', () => bed(async b => {
    b.tokens[B] = { state: 'expired' };
    refreshAllAccounts();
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
      refreshAllAccounts(true);
      await settled(A, B);
      Date.now = () => start + 15 * 60_000;
      b.answers['tok-a'] = { fiveHour: 20, sevenDay: 5, resetsAt };
      refreshAllAccounts(true);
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
    refreshAllAccounts();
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
    refreshAllAccounts();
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

  check(await testAsync('default B without a login: the answer of an expired login, never A\'s numbers', () => bed(async b => {
    setDefaultAccount(B);
    b.signOut('.claude-b');
    refreshAllAccounts();
    await settled(A);
    const [account, sessions] = await outside(b) as any[];
    assert.deepEqual(account, { profile: null, usage: null, usageStatus: 'token-expired' });
    assert.deepEqual([sessions.usage, sessions.usageStatus], [null, 'token-expired']);
  })));

  check(await testAsync('main account as default: its own profile and numbers, with a second account beside it', () => bed(async b => {
    refreshAllAccounts();
    await settled(A, B);
    const [account] = await outside(b) as any[];
    assert.equal(account.profile.name, 'Ann');
    assert.equal(account.usage.fiveHour.utilization, 10);
  })));

  check(await testAsync('no account known: one reading, from where it always came', () => bed(async b => {
    refreshAllAccounts();
    await until('a reading', () => defaultUsage().status === 'ok');
    const [account] = await outside(b) as any[];
    assert.equal(account.profile, null);
    assert.equal(account.usage.fiveHour.utilization, 7);
    assert.ok(!('readAtMs' in account));
  }, { accounts: 0 })));

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
