/** Which tag a session gets (`client/src/lib/accounts.ts`), and the one poll of `/api/accounts` every view shares (`client/src/hooks/useAccounts.ts`). */
import assert from 'node:assert';
import type { ReactNode } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { installDom, renderHook, settle, test, type Dom } from '../client-dom.js';
import {
  accountLine, accountTagOf, chipAccounts, currentUsage, filterAccount, fullerLimit, limitsOf, limitsText, onAccount, pickedAccount, severalAccounts, signInNote, switchable
} from '../../client/src/lib/accounts.js';

export async function run(): Promise<number> {
  console.log('\n=== accounts on the client ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const two = accountsOf([account(1), account(2)]);

  tally(await test('no tag without data, with one account, or for a row that names none', () => {
    assert.strictEqual(accountTagOf(null, 'acct-1'), null);
    assert.strictEqual(accountTagOf(accountsOf([]), 'acct-1'), null);
    assert.strictEqual(accountTagOf(accountsOf([account(1)]), 'acct-1'), null);
    assert.strictEqual(accountTagOf(two, undefined), null);
  }));
  tally(await test('two accounts: badge, colour and a label that names the account', () => {
    assert.deepStrictEqual(accountTagOf(two, 'acct-2'), { badge: 'T2', color: 'a2', label: 'Account Timify 2' });
  }));
  tally(await test('null, and an account this list does not hold, read as unknown', () => {
    const unknown = { badge: '?', color: null, label: 'Unknown account' };
    assert.deepStrictEqual(accountTagOf(two, null), unknown);
    assert.deepStrictEqual(accountTagOf(two, 'acct-9'), unknown);
  }));

  tally(await test('a pick counts only while two or more accounts are listed and it is one of them', () => {
    const one = accountsOf([account(1)]);
    assert.deepStrictEqual([null, accountsOf([]), one, two].map(severalAccounts), [false, false, false, true]);
    assert.strictEqual(pickedAccount(two, 'acct-2'), two.accounts[1]);
    assert.strictEqual(pickedAccount(two, null), null);
    assert.strictEqual(pickedAccount(two, 'acct-9'), null);
    assert.strictEqual(pickedAccount(one, 'acct-1'), null);
    assert.strictEqual(pickedAccount(null, 'acct-1'), null);
  }));
  tally(await test('where no account has a login, as in a container over the host\'s ~/.claude, there is nothing to switch and no pick applies', () => {
    const none = accountsOf([account(1, { signedIn: false }), account(2, { signedIn: false })]);
    assert.deepStrictEqual([severalAccounts(none), switchable(none), switchable(two), switchable(null)], [true, false, true, false]);
    assert.strictEqual(pickedAccount(none, 'acct-1'), null);
    const emptied = accountsOf([account(1, { usageStatus: 'signed-out' }), account(2, { signedIn: false })]);
    assert.strictEqual(switchable(emptied), true);
  }));
  tally(await test('an account that cannot be read says why and what to do; one that can says nothing', () => {
    assert.strictEqual(signInNote(account(1)), null);
    assert.strictEqual(signInNote(account(1, { usageStatus: 'unavailable' })), null);
    assert.strictEqual(signInNote(account(1, { signedIn: false })), 'Timify 1 has no login here. Sign in under Settings › Shared › Accounts.');
    assert.strictEqual(signInNote(account(1, { usageStatus: 'signed-out' })), 'Timify 1 is signed out. Sign in again under Settings › Shared › Accounts.');
    assert.strictEqual(signInNote(account(1, { usageStatus: 'token-expired' })),
      'Timify 1\'s token expired. The dashboard renews it on one of the next polls.');
  }));
  tally(await test('what the poll asks for: the stored pick until the list is known, then only a pick the list holds', () => {
    assert.strictEqual(filterAccount(null, 'acct-9'), 'acct-9');
    assert.strictEqual(filterAccount(null, null), null);
    assert.strictEqual(filterAccount(null, 7 as unknown as string), null);
    assert.strictEqual(filterAccount(two, 'acct-2'), 'acct-2');
    assert.strictEqual(filterAccount(two, 'acct-9'), null);
    assert.strictEqual(filterAccount(accountsOf([account(1)]), 'acct-1'), null);
  }));

  const now = Date.parse('2026-12-23T12:00:00Z');
  const HOUR = 3_600_000;
  const reading = (five: number | null, week: number | null, fiveIn = HOUR, weekIn = 24 * HOUR) =>
    limits(five, week, { fiveHourResetMs: now + fiveIn, weekResetMs: now + weekIn });
  tally(await test('rows on the picked account: all of them without a pick, never another account\'s or an unknown one, and always one that names none', () => {
    const rows = [{ id: 'a', accountUuid: 'acct-1' }, { id: 'b', accountUuid: 'acct-2' }, { id: 'c', accountUuid: null }, { id: 'd' }];
    const ids = (uuid: string | null) => onAccount(rows, uuid).map(s => s.id);
    assert.deepStrictEqual([ids(null), ids('acct-1'), ids('acct-2')], [['a', 'b', 'c', 'd'], ['a', 'd'], ['b', 'd']]);
  }));
  tally(await test('a window past its reset stands at 0% with no reset and no pace; the other window is untouched', () => {
    const usage = reading(100, 41, -HOUR);
    Object.assign(usage.fiveHour, { ratePerHour: 12, projectedExhaustAt: usage.fiveHour.resetsAt });
    const a = account(1, { usage });
    assert.deepStrictEqual(currentUsage(a, now), { fiveHour: { utilization: 0, resetsAt: null }, sevenDay: usage.sevenDay });
    assert.deepStrictEqual(limitsOf(a, now), { fiveHour: 0, week: 41 });
    const live = account(1, { usage: reading(42, 41) });
    assert.deepStrictEqual(currentUsage(live, now), live.usage);
    assert.strictEqual(currentUsage(account(1, { usage: null }), now), null);
  }));
  const at = (...r: Parameters<typeof reading>) => account(1, { usage: reading(...r) });
  tally(await test('the limits text names only the windows that were read, a 0% one included', () => {
    assert.strictEqual(limitsText(at(42, null), now), '5h 42%');
    assert.strictEqual(limitsText(at(null, 41), now), 'week 41%');
    assert.strictEqual(limitsText(at(42, 41), now), '5h 42% · week 41%');
    assert.strictEqual(limitsText(at(1, 0), now), '5h 1% · week 0%');
  }));
  tally(await test('the limits text says unknown when neither window was read, and when the account never was', () => {
    assert.strictEqual(limitsText(at(null, null), now), 'limits unknown');
    assert.strictEqual(limitsText(account(1, { usage: null }), now), 'limits unknown');
  }));
  tally(await test('one unread window stays null beside the other; two unread ones are no limits at all', () => {
    assert.deepStrictEqual(limitsOf(at(42, null), now), { fiveHour: 42, week: null });
    assert.deepStrictEqual(limitsOf(at(null, 41), now), { fiveHour: null, week: 41 });
    assert.strictEqual(limitsOf(at(null, null), now), null);
  }));
  tally(await test('an unread window past its reset is still unread, not 0%', () => {
    assert.deepStrictEqual(limitsOf(at(null, 41, -HOUR), now), { fiveHour: null, week: 41 });
  }));
  tally(await test('an account\'s fuller limit: the higher window, the week on a tie, the only one read, and null when none was', () => {
    assert.deepStrictEqual(fullerLimit(at(42, 3), now), { window: 'fiveHour', pct: 42 });
    assert.deepStrictEqual(fullerLimit(at(6, 99), now), { window: 'week', pct: 99 });
    assert.deepStrictEqual(fullerLimit(at(50, 50), now), { window: 'week', pct: 50 });
    assert.deepStrictEqual(fullerLimit(at(0, 0), now), { window: 'week', pct: 0 });
    assert.deepStrictEqual(fullerLimit(at(0, null), now), { window: 'fiveHour', pct: 0 });
    assert.deepStrictEqual(fullerLimit(at(null, 41), now), { window: 'week', pct: 41 });
    assert.deepStrictEqual(fullerLimit(at(100, 3, -HOUR), now), { window: 'week', pct: 3 }, 'a 5-hour window past its reset is empty again');
    assert.strictEqual(fullerLimit(at(null, null), now), null);
    assert.strictEqual(fullerLimit(account(1, { usage: null }), now), null);
  }));
  // Each pair is one account's 5-hour and weekly reading; the answer names accounts by number.
  const chip = (narrow: boolean, ...pairs: [number | null, number | null][]) => {
    const { shown, more } = chipAccounts(pairs.map(([five, week], i) => account(i + 1, { usage: reading(five, week) })), narrow, now);
    return { shown: shown.map(s => [s.account.number, s.limit?.pct ?? null]), more };
  };
  tally(await test('the chip for all accounts: every account in list order with its own fuller limit, an unread one included', () => {
    assert.deepStrictEqual(chip(false, [6, 99], [16, 32]), { shown: [[1, 99], [2, 32]], more: 0 });
    assert.deepStrictEqual(chip(false, [16, 32], [null, null], [6, 99]), { shown: [[1, 32], [2, null], [3, 99]], more: 0 });
    assert.deepStrictEqual(chip(false, [null, null], [null, null]), { shown: [], more: 0 }, 'nothing read, nothing to meter');
    assert.deepStrictEqual(chipAccounts([], false, now), { shown: [], more: 0 });
  }));
  tally(await test('the chip on a phone: two accounts as they are, from three on the fullest and the one with most room, and how many are left out', () => {
    assert.deepStrictEqual(chip(true, [16, 32], [6, 99]), { shown: [[1, 32], [2, 99]], more: 0 });
    assert.deepStrictEqual(chip(true, [71, 44], [16, 32], [6, 99]), { shown: [[3, 99], [2, 32]], more: 1 });
    assert.deepStrictEqual(chip(true, [null, null], [16, 32], [6, 99], [5, 50]), { shown: [[3, 99], [2, 32]], more: 2 }, 'an unread account is not the one with room');
    assert.deepStrictEqual(chip(true, [null, null], [16, 32], [null, null]), { shown: [[2, 32], [1, null]], more: 1 });
    assert.deepStrictEqual(chip(true, [10, 50], [20, 50], [30, 50]), { shown: [[1, 50], [3, 50]], more: 1 });
    assert.deepStrictEqual(chip(true, [null, null], [null, null], [null, null]), { shown: [], more: 0 });
  }));
  tally(await test('the line under an account\'s name: its sign-in when that is the news, else plan and reading', () => {
    const readAtMs = now - 240_000;
    const line = (over: Parameters<typeof account>[1], shown = true) => accountLine(account(1, { readAtMs, ...over }), shown, now);
    assert.strictEqual(line({}), 'Team · read 4m ago');
    assert.strictEqual(line({ readAtMs: null }), 'Team · limits not read yet');
    assert.strictEqual(line({ plan: null }), 'read 4m ago');
    assert.strictEqual(line({}, false), 'Team');
    assert.strictEqual(line({ signedIn: false }), 'Not signed in here');
    assert.strictEqual(line({ usageStatus: 'signed-out' }), 'Signed out');
    assert.strictEqual(line({ usageStatus: 'token-expired' }), 'Token expired');
  }));

  const dom: Dom = installDom();
  const { act, createElement: h } = await import('react');
  const { AccountsProvider, useAccounts } = await import('../../client/src/hooks/useAccounts.js');
  const { OWNED_KEYS } = await import('../../client/src/hooks/useSettings.js');
  const { resetPersisted } = await import('../../client/src/lib/persistedReset.js');
  const wrap = (children: ReactNode) => h(AccountsProvider, null, children);
  const setVisible = async (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
  };
  try {
    tally(await test('one bounded poll at start, then on a 30 s timer that stops while the tab is hidden', async () => {
      const waits: number[] = [];
      const real = window.setInterval;
      window.setInterval = ((fn: () => void, ms: number) => { waits.push(ms); return real(fn, ms); }) as typeof window.setInterval;
      dom.onFetch(() => two);
      dom.calls.length = 0;
      const r = await renderHook(() => useAccounts(), undefined, wrap);
      window.setInterval = real;
      assert.deepStrictEqual(dom.calls.map(c => c.url), ['/api/accounts']);
      assert.ok(dom.calls[0].init?.signal, 'carries the poll bound');
      assert.deepStrictEqual(waits, [30_000]);
      assert.deepStrictEqual(r.result.current.data, two);
      await dom.tick();
      assert.strictEqual(dom.calls.length, 2);
      await setVisible('hidden');
      assert.strictEqual(dom.intervals(), 0);
      await setVisible('visible');
      assert.strictEqual(dom.calls.length, 3, 'a returning reader sees fresh limits');
      await r.unmount();
      assert.strictEqual(dom.intervals(), 0);
    }));
    tally(await test('a failed or refused poll keeps the last answer; reload reads at once and apply takes a POST answer', async () => {
      dom.onFetch(() => two);
      const r = await renderHook(() => useAccounts(), undefined, wrap);
      dom.onFetch(() => { throw new Error('down'); });
      await dom.tick();
      assert.deepStrictEqual(r.result.current.data, two);
      dom.onFetch(() => new Response('{"error":"no"}', { status: 403 }));
      await dom.tick();
      assert.deepStrictEqual(r.result.current.data, two);
      const renamed = accountsOf([account(1, { name: 'Work' }), account(2)]);
      dom.onFetch(() => renamed);
      await act(async () => { r.result.current.reload(); });
      await settle();
      assert.strictEqual(r.result.current.data?.accounts[0].name, 'Work');
      await act(async () => { r.result.current.apply(two); });
      assert.strictEqual(r.result.current.data?.accounts[0].name, 'Timify 1');
      await r.unmount();
    }));
    tally(await test('a poll already out when a POST answer is applied cannot put the old list back', async () => {
      dom.onFetch(() => two);
      const r = await renderHook(() => useAccounts(), undefined, wrap);
      let land: (v: unknown) => void = () => {};
      dom.onFetch(() => new Promise(res => { land = res; }));
      await act(async () => { r.result.current.reload(); });
      await act(async () => { r.result.current.apply(accountsOf([account(1, { name: 'Work' }), account(2)])); });
      land(two);
      await settle();
      assert.strictEqual(r.result.current.data?.accounts[0].name, 'Work');
      dom.onFetch(() => two);
      await dom.tick();
      assert.strictEqual(r.result.current.data?.accounts[0].name, 'Timify 1', 'the next poll counts again');
      await r.unmount();
    }));
    tally(await test('a pick is stored in this browser, read back on the next load, and cleared by Settings › Reset', async () => {
      dom.onFetch(() => two);
      const r = await renderHook(() => useAccounts(), undefined, wrap);
      assert.strictEqual(r.result.current.picked, null);
      await act(async () => { r.result.current.pick('acct-2'); });
      assert.strictEqual(r.result.current.picked, 'acct-2');
      assert.strictEqual(localStorage.getItem('dashboard.account'), '"acct-2"');
      await r.unmount();
      const again = await renderHook(() => useAccounts(), undefined, wrap);
      assert.strictEqual(again.result.current.picked, 'acct-2');
      await act(async () => { resetPersisted(OWNED_KEYS); });
      assert.strictEqual(again.result.current.picked, null);
      await again.unmount();
    }));
    tally(await test('without the provider there is no data and nothing is fetched', async () => {
      dom.calls.length = 0;
      const r = await renderHook(() => useAccounts(), undefined);
      assert.strictEqual(r.result.current.data, null);
      r.result.current.pick('acct-1');
      assert.strictEqual(r.result.current.picked, null);
      assert.strictEqual(dom.calls.length, 0);
      await r.unmount();
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
