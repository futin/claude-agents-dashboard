/** What *Continue on another account* offers (`client/src/lib/continueOn.ts`): when, as a continue or as a copy, and which accounts in which order. */
import assert from 'node:assert';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { test } from '../client-dom.js';
import { continueOffer } from '../../client/src/lib/continueOn.js';
import type { AccountsResponse, Session } from '../../shared/types.js';

const NOW = Date.now();
const FREE = { question: false, plan: false, message: false };
const A = account(1, { name: 'A', usage: limits(100, 40) });
const B = account(2, { name: 'B', usage: limits(1, 0) });
const C = account(3, { name: 'C', usage: limits(30, 80) });
const D = account(4, { name: 'D', usage: null, readAtMs: null });
const ALL = accountsOf([A, B, C, D]);
const limited = (over: Partial<Session> = {}): Session => ({
  id: 's', project: 'p', surface: 'dashboard', status: 'incomplete', accountUuid: A.accountUuid, permissionWait: false,
  apiError: { kind: 'rate_limit', resetsAtMs: null, text: '' }, ...over
} as unknown as Session);

export async function run(): Promise<number> {
  console.log('\n=== continue on another account ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const offer = (s: Session, accounts: AccountsResponse | null = ALL, holds = FREE, spawn: boolean | undefined = true) =>
    continueOffer(s, accounts, holds, spawn, NOW);
  const names = (s: Session, accounts: AccountsResponse = ALL) => offer(s, accounts)?.targets.map(t => t.name);

  tally(await test('the others, most room first and without a reading last; never the session\'s own account, however empty it reads', () => {
    assert.deepStrictEqual(names(limited()), ['B', 'C', 'D']);
    assert.deepStrictEqual(names(limited({ accountUuid: B.accountUuid })), ['C', 'D']);
  }));
  tally(await test('the fuller of the two limits counts: 50/50 comes before 30/80', () => {
    const even = account(5, { name: 'E', usage: limits(50, 50) });
    assert.deepStrictEqual(names(limited(), accountsOf([A, C, even])), ['E', 'C']);
  }));
  tally(await test('a tie goes to the default, then to the lowest number', () => {
    const x = account(2, { name: 'X', usage: limits(10, 20) });
    const y = account(3, { name: 'Y', usage: limits(20, 5) });
    const z = account(4, { name: 'Z', usage: limits(0, 20) });
    assert.deepStrictEqual(names(limited(), accountsOf([A, x, y, z])), ['X', 'Y', 'Z']);
    assert.deepStrictEqual(names(limited(), accountsOf([A, x, y, z], { defaultAccountUuid: z.accountUuid })), ['Z', 'X', 'Y']);
  }));
  tally(await test('an account full in either window is left out; with none left the targets are empty', () => {
    const week = account(2, { name: 'W', usage: limits(3, 100) });
    const five = account(3, { name: 'F', usage: limits(100, 3) });
    assert.deepStrictEqual(offer(limited(), accountsOf([A, week, five])), { copy: false, targets: [] });
  }));
  tally(await test('an account without a login is not offered', () => {
    assert.deepStrictEqual(names(limited(), accountsOf([A, account(2, { signedIn: false }), account(3, { usageStatus: 'signed-out' }), C])), ['C']);
  }));
  tally(await test('nothing where no other account has a login: what is missing is a sign-in, not room', () => {
    assert.strictEqual(offer(limited(), accountsOf([A, account(2, { signedIn: false }), account(3, { usageStatus: 'signed-out' })])), null);
  }));
  tally(await test('a full account whose window has reset since the reading has room again', () => {
    const back = account(1, { name: 'A', usage: limits(100, 40, { fiveHourResetMs: NOW - 1000 }) });
    assert.deepStrictEqual(names(limited({ accountUuid: C.accountUuid }), accountsOf([back, C])), ['A']);
  }));
  tally(await test('no limit stop: nothing, unless the session\'s account is unknown or has no login here', () => {
    assert.strictEqual(offer(limited({ apiError: undefined })), null);
    assert.strictEqual(offer(limited({ apiError: { kind: 'server_error', resetsAtMs: null, text: '' } })), null);
    assert.deepStrictEqual(offer(limited({ apiError: undefined, accountUuid: null }))?.targets.map(t => t.name), ['B', 'C', 'D']);
    const out = accountsOf([account(1, { name: 'A', signedIn: false, usage: null }), B]);
    assert.deepStrictEqual(offer(limited({ apiError: undefined }), out)?.targets.map(t => t.name), ['B']);
  }));
  tally(await test('a dashboard session nobody else holds is continued; a terminal, app or app-held one is copied', () => {
    for (const status of ['idle', 'incomplete'] as const) {
      assert.strictEqual(offer(limited({ status }))?.copy, false);
      assert.strictEqual(offer(limited({ status, surface: 'local' }))?.copy, true);
      assert.strictEqual(offer(limited({ status, surface: 'local', desktopOwned: true }))?.copy, true);
      assert.strictEqual(offer(limited({ status, desktopOwned: true }))?.copy, true);
    }
    assert.strictEqual(offer(limited({ surface: 'cloud' })), null, 'nothing on this machine to copy');
  }));
  tally(await test('a session that is running, asking or held gets neither', () => {
    for (const surface of ['dashboard', 'local'] as const) {
      assert.strictEqual(offer(limited({ surface, status: 'working' })), null);
      assert.strictEqual(offer(limited({ surface, status: 'question' })), null);
      assert.strictEqual(offer(limited({ surface, permissionWait: true })), null);
      assert.strictEqual(offer(limited({ surface, stopState: 'ready' })), null);
      for (const k of ['question', 'plan', 'message'] as const) assert.strictEqual(offer(limited({ surface }), ALL, { ...FREE, [k]: true }), null);
    }
  }));
  tally(await test('a live process blocks a continue but not a copy, where it is the app\'s own', () => {
    assert.strictEqual(offer(limited({ processLive: true })), null);
    assert.strictEqual(offer(limited({ processLive: true, desktopOwned: true }))?.copy, true);
  }));
  tally(await test('nothing where no account is signed in on this machine: the accounts are listed, but nothing here runs on one', () => {
    const none = accountsOf([account(1, { signedIn: false, usage: null }), account(2, { signedIn: false, usage: null })]);
    assert.strictEqual(offer(limited(), none), null);
  }));

  tally(await test('nothing with one account, before the list is read, on a row that names no account, or where nothing can be started', () => {
    assert.strictEqual(offer(limited(), accountsOf([A])), null);
    assert.strictEqual(offer(limited(), null), null);
    assert.strictEqual(offer(limited({ accountUuid: undefined })), null);
    assert.strictEqual(offer(limited(), ALL, FREE, false), null);
    assert.strictEqual(continueOffer(limited(), ALL, FREE, undefined, NOW), null);
  }));

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
