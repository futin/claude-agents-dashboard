/** The Usage and Analytics data hooks (`useUsageRates`, `useUsageProfile`, `useUsageHistory`, `useAccount`, `useAnalytics`) mounted in a browser, with the
 * API answered by a stub: what each shows while loading, on a good body, on a bad one, on a network failure, and what it keeps from the last good read. */
import assert from 'node:assert';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== usage and analytics hooks ===\n');
  const dom: Dom = installDom();
  const { useUsageRates } = await import('../../client/src/hooks/useUsageRates.js');
  const { useUsageProfile } = await import('../../client/src/hooks/useUsageProfile.js');
  const { useUsageHistory } = await import('../../client/src/hooks/useUsageHistory.js');
  const { useAccount, ACCOUNT_POLL_MS } = await import('../../client/src/hooks/useAccount.js');
  const { useAnalytics } = await import('../../client/src/hooks/useAnalytics.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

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

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
