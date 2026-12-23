/** Which tag a session gets (`client/src/lib/accounts.ts`), and the one poll of `/api/accounts` every view shares (`client/src/hooks/useAccounts.ts`). */
import assert from 'node:assert';
import type { ReactNode } from 'react';

import { account, accountsOf } from '../accounts-fixture.js';
import { installDom, renderHook, settle, test, type Dom } from '../client-dom.js';
import { accountTagOf } from '../../client/src/lib/accounts.js';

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

  const dom: Dom = installDom();
  const { act, createElement: h } = await import('react');
  const { AccountsProvider, useAccounts } = await import('../../client/src/hooks/useAccounts.js');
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
    tally(await test('without the provider there is no data and nothing is fetched', async () => {
      dom.calls.length = 0;
      const r = await renderHook(() => useAccounts(), undefined);
      assert.strictEqual(r.result.current.data, null);
      assert.strictEqual(dom.calls.length, 0);
      await r.unmount();
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
