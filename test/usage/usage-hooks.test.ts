/** The Usage and Analytics data hooks (`useUsageRates`, `useUsageProfile`, `useUsageHistory`, `useAccount`, `useAnalytics`) mounted in a browser, with the
 * API answered by a stub: what each shows while loading, on a good body, on a bad one, on a network failure, and what it keeps from the last good read. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, settle, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== usage and analytics hooks ===\n');
  const dom: Dom = installDom();
  const { useUsageRates } = await import('../../client/src/hooks/useUsageRates.js');
  const { useUsageProfile } = await import('../../client/src/hooks/useUsageProfile.js');
  const { useUsageHistory } = await import('../../client/src/hooks/useUsageHistory.js');
  const { useAccount, ACCOUNT_POLL_MS, ACCOUNT_REREAD_MS } = await import('../../client/src/hooks/useAccount.js');
  const { useAnalytics } = await import('../../client/src/hooks/useAnalytics.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const show = async (to: 'visible' | 'hidden') => {
    visibility = to;
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event); });
    await settle();
  };

  tally(await test('useUsageRates: a body with models is shown; a fetch that throws keeps nothing and flags the error', async () => {
    dom.onFetch(url => { assert.strictEqual(url, '/api/usage/rates'); return { models: [{ model: 'opus' }] }; });
    const ok = await renderHook(() => useUsageRates(), undefined);
    assert.deepStrictEqual(ok.result.current, { rates: { models: [{ model: 'opus' }] }, loading: false, error: false });
    await ok.unmount();

    dom.onFetch(() => { throw new Error('offline'); });
    const down = await renderHook(() => useUsageRates(), undefined);
    assert.deepStrictEqual(down.result.current, { rates: null, loading: false, error: true });
    await down.unmount();
  }));

  tally(await test('useUsageRates: an error body or one without models reads as an error, not as rates', async () => {
    dom.onFetch(() => ({ models: [], error: 'no ledger' }));
    const r = await renderHook(() => useUsageRates(), undefined);
    assert.deepStrictEqual(r.result.current, { rates: null, loading: false, error: true });
    await r.unmount();
  }));

  tally(await test('useUsageRates: starts as loading, and a reply after unmount sets nothing', async () => {
    let release: (v: unknown) => void = () => {};
    dom.onFetch(() => new Promise(r => { release = r; }));
    const r = await renderHook(() => useUsageRates(), undefined);
    assert.deepStrictEqual(r.result.current, { rates: null, loading: true, error: false });
    const before = r.renders();
    await r.unmount();
    release(json({ models: [] }));
    await new Promise(res => setImmediate(res));
    assert.strictEqual(r.renders(), before);
  }));

  tally(await test('useUsageProfile: 168 cells is a profile; any other count, or a throw, is an error', async () => {
    const cells = Array.from({ length: 168 }, () => ({ requests: 0 }));
    dom.onFetch(url => { assert.strictEqual(url, '/api/usage/profile'); return { cells }; });
    const ok = await renderHook(() => useUsageProfile(), undefined);
    assert.strictEqual(ok.result.current.profile?.cells.length, 168);
    assert.strictEqual(ok.result.current.error, false);
    await ok.unmount();

    dom.onFetch(() => ({ cells: cells.slice(1) }));
    const short = await renderHook(() => useUsageProfile(), undefined);
    assert.deepStrictEqual(short.result.current, { profile: null, loading: false, error: true });
    await short.unmount();

    dom.onFetch(() => { throw new Error('offline'); });
    const down = await renderHook(() => useUsageProfile(), undefined);
    assert.deepStrictEqual(down.result.current, { profile: null, loading: false, error: true });
    await down.unmount();
  }));

  tally(await test('useUsageHistory: asks for the days given; the same days do not refetch; a failure for new days drops the old chart', async () => {
    const good = { fiveHour: [{ t: 1 }], weekly: [], gaps: [] };
    let mode: 'good' | 'throw' = 'good';
    dom.onFetch(url => {
      if (mode === 'throw') throw new Error('offline');
      return { ...good, days: Number(new URL(url, 'http://x').searchParams.get('days')) };
    });
    const r = await renderHook((days: number) => useUsageHistory(days), 7);
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/usage/history?days=7');
    assert.deepStrictEqual(r.result.current, { history: { ...good, days: 7 }, loading: false, error: false });

    mode = 'throw';
    const sent = dom.calls.length;
    await r.rerender(7);
    assert.strictEqual(dom.calls.length, sent, 'the same days do not refetch');
    assert.strictEqual(r.result.current.history !== null, true);

    await r.rerender(30);
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/usage/history?days=30');
    assert.deepStrictEqual(r.result.current, { history: null, loading: false, error: true });
    await r.unmount();
  }));

  tally(await test('useUsageHistory: a body missing a series is an error with no chart', async () => {
    dom.onFetch(() => ({ fiveHour: [], weekly: [] }));
    const r = await renderHook(() => useUsageHistory(7), undefined);
    assert.deepStrictEqual(r.result.current, { history: null, loading: false, error: true });
    await r.unmount();
  }));

  tally(await test('a late answer for the account before is dropped, and a failed read for the new one keeps nothing of it', async () => {
    const cells = (n: number) => Array.from({ length: 168 }, () => ({ requests: n }));
    const hooks: [string, (account: string) => { loading: boolean; error: boolean }, (n: number) => object][] = [
      ['/api/usage/profile?account=', a => useUsageProfile(a), n => ({ cells: cells(n) })],
      ['/api/usage/rates?account=', a => useUsageRates(a), n => ({ models: [{ model: `m${n}` }] })],
      ['/api/usage/history?days=7&account=', a => useUsageHistory(7, a), n => ({ fiveHour: [{ t: n }], weekly: [], gaps: [] })]
    ];
    for (const [url, hook, body] of hooks) {
      const answers = new Map<string, (v: unknown) => void>();
      dom.onFetch(u => new Promise(r => answers.set(u, r)));
      const r = await renderHook(hook, 'A');
      await r.rerender('B');
      answers.get(`${url}B`)!(json(body(2)));
      await r.rerender('B');
      answers.get(`${url}A`)!(json(body(1)));
      await r.rerender('B');
      const shown = JSON.stringify(r.result.current);
      assert.ok(shown.includes(JSON.stringify(body(2)).slice(1, -1)), `${url}: ${shown.slice(0, 200)}`);
      dom.onFetch(() => { throw new Error('offline'); });
      await r.rerender('C');
      const { loading, error, ...rest } = r.result.current;
      assert.deepStrictEqual([loading, error, Object.values(rest)], [false, true, [null]], url);
      await r.unmount();
    }
  }));

  tally(await test('useAccount: shows the account, polls every 30s, keeps it through a failure, and stops polling on unmount', async () => {
    assert.strictEqual(ACCOUNT_POLL_MS, 30_000);
    let n = 0;
    dom.onFetch(url => {
      assert.strictEqual(url, '/api/account');
      n++;
      if (n === 2) throw new Error('offline');
      return { email: `a${n}@x` };
    });
    const r = await renderHook(() => useAccount(), undefined);
    assert.deepStrictEqual(r.result.current, { email: 'a1@x' });
    assert.strictEqual(dom.intervals(), 1);
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { email: 'a1@x' }, 'a failed poll keeps what is on screen');
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { email: 'a3@x' });
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('useAccount: mounted visible sends one request on one interval; a hidden tab has no interval and sends nothing; coming back asks at once', async () => {
    dom.onFetch(url => { assert.strictEqual(url, '/api/account'); return { email: 'a@x' }; });
    const start = dom.calls.length;
    const r = await renderHook(() => useAccount(), undefined);
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 1], 'mounted visible');
    await show('hidden');
    await dom.tick();
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 0], 'hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 1], 'back');
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0, 'unmounted');
    await show('hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 0], 'a visibility change after unmount sends nothing');
  }));

  tally(await test('useAccount: mounted in a hidden tab sends one request and sets no interval until the tab is shown', async () => {
    dom.onFetch(() => ({ email: 'a@x' }));
    await show('hidden');
    const start = dom.calls.length;
    const r = await renderHook(() => useAccount(), undefined);
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 0], 'mounted hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 1], 'shown');
    await r.unmount();
  }));

  tally(await test('useAccount: a return reads once more a few seconds later, for the limits the first read made the server refresh; hiding or unmounting drops it', async () => {
    // Only the hook's own one-shot is held back, told apart by its delay; every other timeout runs as usual.
    const due = new Map<number, () => void>();
    const real = { set: window.setTimeout, clear: window.clearTimeout };
    let id = -1;
    window.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms !== ACCOUNT_REREAD_MS) return real.set.call(window, fn, ms);
      due.set(--id, fn);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((t?: number) => { if (t === undefined || !due.delete(t)) real.clear.call(window, t); }) as typeof window.clearTimeout;
    try {
      let n = 0;
      dom.onFetch(() => ({ email: `a${++n}@x` }));
      const r = await renderHook(() => useAccount(), undefined);
      assert.strictEqual(due.size, 0, 'a mount in a visible tab sets none');
      await show('hidden');
      await show('visible');
      assert.deepStrictEqual([r.result.current, due.size, dom.intervals()], [{ email: 'a2@x' }, 1, 1], 'back');
      const [[key, fire]] = [...due];
      due.delete(key);
      await act(async () => { fire(); });
      await settle();
      assert.deepStrictEqual([r.result.current, due.size], [{ email: 'a3@x' }, 0], 'the second read lands, and there is only one');
      await show('hidden');
      await show('visible');
      assert.strictEqual(due.size, 1);
      await show('hidden');
      assert.strictEqual(due.size, 0, 'hiding drops it');
      await show('visible');
      assert.strictEqual(due.size, 1);
      await r.unmount();
      assert.strictEqual(due.size, 0, 'unmounting drops it');
    } finally {
      window.setTimeout = real.set;
      window.clearTimeout = real.clear;
    }
  }));

  tally(await test('useAccount: a non-object body is ignored', async () => {
    dom.onFetch(() => null);
    const r = await renderHook(() => useAccount(), undefined);
    assert.strictEqual(r.result.current, null);
    await r.unmount();
  }));

  tally(await test('useAnalytics: loads, refresh() refetches, and an error body keeps the last good data under error', async () => {
    let body: unknown = { sessions: 3 };
    dom.onFetch(url => { assert.strictEqual(url, '/api/analytics'); return body; });
    const r = await renderHook(() => useAnalytics(), undefined);
    assert.strictEqual(r.result.current.loading, false);
    assert.deepStrictEqual(r.result.current.data, { sessions: 3 });
    assert.strictEqual(r.result.current.error, false);

    body = { sessions: 0, error: true };
    const before = dom.calls.length;
    await r.rerender(undefined);
    assert.strictEqual(dom.calls.length, before, 'a re-render alone does not refetch');
    const { refresh } = r.result.current;
    await (await import('react')).act(async () => { refresh(); });
    await r.rerender(undefined);
    assert.strictEqual(dom.calls.length, before + 1);
    assert.deepStrictEqual(r.result.current.data, { sessions: 3 });
    assert.strictEqual(r.result.current.error, true);

    dom.onFetch(() => { throw new Error('offline'); });
    await (await import('react')).act(async () => { r.result.current.refresh(); });
    await r.rerender(undefined);
    assert.deepStrictEqual(r.result.current.data, { sessions: 3 });
    assert.strictEqual(r.result.current.error, true);
    await r.unmount();
  }));

  tally(await test('useAnalytics: an error body on the first read is shown, flagged as an error', async () => {
    dom.onFetch(() => ({ sessions: 0, error: true }));
    const r = await renderHook(() => useAnalytics(), undefined);
    assert.deepStrictEqual(r.result.current.data, { sessions: 0, error: true });
    assert.strictEqual(r.result.current.error, true);
    await r.unmount();
  }));

  delete (document as unknown as Record<string, unknown>).visibilityState;
  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
