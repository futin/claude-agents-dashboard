/** The Routines page's polls (`useRoutines`, `useRoutineRuns`) mounted in a browser, with the API answered by a stub: the URL each polls, a hidden tab
 * skipping its tick, `refresh()` forcing one, a bad payload or HTTP error flagging the error, and a query switch not showing the old query's runs. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== routine hooks ===\n');
  const dom: Dom = installDom();
  const { useRoutines } = await import('../../client/src/hooks/useRoutines.js');
  const { useRoutineRuns } = await import('../../client/src/hooks/useRoutineRuns.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); });

  tally(await test('useRoutines: shows the jobs; a tick while hidden sends nothing; visibilitychange polls; refresh() polls', async () => {
    let reply: () => Response = () => json({ jobs: [{ id: 'a' }] });
    dom.onFetch(url => { assert.strictEqual(url, '/api/routines'); return reply(); });
    const r = await renderHook(() => useRoutines(), undefined);
    assert.deepStrictEqual(r.result.current.data, { jobs: [{ id: 'a' }] });
    assert.strictEqual(r.result.current.error, false);

    visibility = 'hidden';
    let before = dom.calls.length;
    await dom.tick();
    assert.strictEqual(dom.calls.length, before, 'a hidden tab does not poll');

    visibility = 'visible';
    reply = () => json({ jobs: [] });
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event); });
    await flush();
    assert.deepStrictEqual(r.result.current.data, { jobs: [] });

    before = dom.calls.length;
    await act(async () => { r.result.current.refresh(); });
    await flush();
    assert.strictEqual(dom.calls.length, before + 1);
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
    r.result.current.refresh(); // after unmount refresh is a no-op
    assert.strictEqual(dom.calls.length, before + 1);
  }));

  tally(await test('useRoutines: an HTTP error, a payload without jobs, or a throw flags the error and keeps the last data', async () => {
    let reply: () => Response = () => json({ jobs: [{ id: 'a' }] });
    dom.onFetch(() => reply());
    const r = await renderHook(() => useRoutines(), undefined);
    for (const bad of [() => json({}, 500), () => json({ jobs: 'no' }), (): Response => { throw new Error('offline'); }]) {
      reply = () => json({ jobs: [{ id: 'a' }] });
      await act(async () => { r.result.current.refresh(); });
      await flush();
      assert.strictEqual(r.result.current.error, false);
      reply = bad;
      await act(async () => { r.result.current.refresh(); });
      await flush();
      assert.strictEqual(r.result.current.error, true);
      assert.deepStrictEqual(r.result.current.data, { jobs: [{ id: 'a' }] });
    }
    await r.unmount();
  }));

  tally(await test('useRoutineRuns: polls the query string; runs of an older query are not shown for a new one', async () => {
    let release: ((v: unknown) => void) | null = null;
    dom.onFetch(url => {
      if (url.includes('job=slow')) return new Promise(res => { release = res; });
      if (url.includes('outcome=fail')) return json({}, 500);
      return json({ runs: [{ id: url }] });
    });
    const r = await renderHook((q: { days: number; job?: string; outcome?: 'fail' }) => useRoutineRuns({ limit: 3, ...q } as never), { days: 7 });
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/routines/runs?days=7&limit=3');
    assert.deepStrictEqual(r.result.current.data, { runs: [{ id: '/api/routines/runs?days=7&limit=3' }] });

    await r.rerender({ days: 7, job: 'slow' });
    assert.strictEqual(r.result.current.data, null, 'the old query’s runs are not shown while the new one loads');
    assert.strictEqual(r.result.current.error, false);

    await r.rerender({ days: 7, outcome: 'fail' });
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/routines/runs?days=7&limit=3&outcome=fail');
    assert.strictEqual(r.result.current.error, true);
    assert.strictEqual(r.result.current.data, null);
    release!(json({ runs: [] }));
    await flush();
    assert.strictEqual(r.result.current.data, null, 'a late answer for an abandoned query is dropped');
    await r.unmount();
  }));

  tally(await test('useRoutineRuns: a raised limit keeps the list until the longer one lands; another job blanks it at once (#1007)', async () => {
    let release: ((v: unknown) => void) | null = null;
    dom.onFetch(url => (url.includes('limit=100') ? json({ runs: [{ id: 'short' }] }) : new Promise(res => { release = res; })));
    const r = await renderHook((q: { limit: number; job?: string }) => useRoutineRuns({ days: 7, ...q } as never), { limit: 100 });
    assert.deepStrictEqual(r.result.current.data, { runs: [{ id: 'short' }] });
    await r.rerender({ limit: 200 });
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/routines/runs?days=7&limit=200', 'asked for at once');
    assert.deepStrictEqual(r.result.current.data, { runs: [{ id: 'short' }] }, 'the shorter list stays meanwhile');
    release!(json({ runs: [{ id: 'long' }] }));
    await flush();
    assert.deepStrictEqual(r.result.current.data, { runs: [{ id: 'long' }] });
    await r.rerender({ limit: 200, job: 'x' });
    assert.strictEqual(r.result.current.data, null);
    await r.unmount();
  }));

  tally(await test('useRoutineRuns: disabled fetches nothing and shows nothing; a payload without runs is an error', async () => {
    const before = dom.calls.length;
    const off = await renderHook(() => useRoutineRuns({ days: 1 } as never, false), undefined);
    assert.strictEqual(dom.calls.length, before);
    assert.deepStrictEqual({ data: off.result.current.data, error: off.result.current.error }, { data: null, error: false });
    await off.unmount();

    dom.onFetch(() => json({ runs: null }));
    const bad = await renderHook(() => useRoutineRuns({ days: 1 } as never), undefined);
    assert.strictEqual(bad.result.current.error, true);
    visibility = 'hidden';
    const n = dom.calls.length;
    await dom.tick();
    assert.strictEqual(dom.calls.length, n);
    visibility = 'visible';
    await dom.tick();
    assert.strictEqual(dom.calls.length, n + 1);
    await act(async () => { bad.result.current.refresh(); });
    await flush();
    assert.strictEqual(dom.calls.length, n + 2);
    await bad.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
