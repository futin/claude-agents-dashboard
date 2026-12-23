/** The Sessions page's data hooks (`useSessions`, `useSessionDetail`, `useSessionSpend`, `usePullRequest`, `useStopSession`) mounted in a browser, with the API
 * answered by a stub: the URL each polls, what a good, a bad and a failed reply leave on screen, a session switch, and the poll stopping on unmount. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== session hooks ===\n');
  const dom: Dom = installDom();
  const { useSessions } = await import('../../client/src/hooks/useSessions.js');
  const { useSessionDetail } = await import('../../client/src/hooks/useSessionDetail.js');
  const { useSessionSpend, resetSpendStore } = await import('../../client/src/hooks/useSessionSpend.js');
  const { usePullRequest } = await import('../../client/src/hooks/usePullRequest.js');
  const { useStopSession } = await import('../../client/src/hooks/useStopSession.js');
  const { DEFAULT_SETTINGS, scanQuery } = await import('../../client/src/lib/settings.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { NETWORK_TEXT } = await import('../../client/src/lib/postWrite.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(await test('useSessions: polls the scan query; an error scan keeps the last list and flags scanFailed', async () => {
    let body: unknown = { sessions: [{ id: 'a' }] };
    dom.onFetch(() => body);
    const r = await renderHook((o: { limit?: number; projects?: string[] }) => useSessions(o), { limit: 5, projects: ['/p q'] });
    assert.strictEqual(dom.calls.at(-1)?.url, `/api/sessions${scanQuery(DEFAULT_SETTINGS, 5, ['/p q'])}`);
    assert.deepStrictEqual(r.result.current, {
      data: { sessions: [{ id: 'a' }] }, answers: scanQuery(DEFAULT_SETTINGS, 5, ['/p q']), connected: true, scanFailed: false
    });

    body = { sessions: [], error: 'scan failed', launching: [] };
    await dom.tick();
    assert.deepStrictEqual(r.result.current.data?.sessions, [{ id: 'a' }]);
    assert.strictEqual(r.result.current.scanFailed, true);
    assert.strictEqual(r.result.current.connected, true);

    dom.onFetch(() => { throw new Error('offline'); });
    await dom.tick();
    assert.strictEqual(r.result.current.connected, false);
    assert.deepStrictEqual(r.result.current.data?.sessions, [{ id: 'a' }]);
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('useSessions: a changed account polls again at once with the new one', async () => {
    dom.onFetch(() => ({ sessions: [] }));
    const r = await renderHook((o: { account?: string | null }) => useSessions(o), { account: null } as { account?: string | null });
    assert.strictEqual(dom.calls.at(-1)?.url, `/api/sessions${scanQuery(DEFAULT_SETTINGS)}`);
    const before = dom.calls.length;
    await r.rerender({ account: 'acct-2' });
    assert.strictEqual(dom.calls.length, before + 1);
    assert.strictEqual(dom.calls.at(-1)?.url, `/api/sessions${scanQuery(DEFAULT_SETTINGS)}&account=acct-2`);
    await r.unmount();
  }));

  tally(await test('useSessions: `answers` names the query the rows on screen came from: the old one until the new answer lands, and past a failed scan', async () => {
    const all = scanQuery(DEFAULT_SETTINGS), two = `${all}&account=acct-2`;
    let hold: Promise<void> = Promise.resolve(), release = () => {};
    let body: unknown = { sessions: [{ id: 'a' }] };
    dom.onFetch(async () => { await hold; return body; });
    const r = await renderHook((o: { account?: string | null }) => useSessions(o), { account: null } as { account?: string | null });
    assert.strictEqual(r.result.current.answers, all);
    hold = new Promise(done => { release = done; });
    await r.rerender({ account: 'acct-2' });
    assert.deepStrictEqual([r.result.current.answers, r.result.current.data?.sessions], [all, [{ id: 'a' }]], 'in flight');
    body = { sessions: [], error: 'scan failed', launching: [] };
    await act(async () => { release(); await new Promise(done => setTimeout(done, 0)); });
    assert.strictEqual(r.result.current.scanFailed, true);
    assert.deepStrictEqual([r.result.current.answers, r.result.current.data?.sessions], [all, [{ id: 'a' }]], 'the failed scan kept the old rows');
    body = { sessions: [{ id: 'b' }] };
    await dom.tick();
    assert.deepStrictEqual([r.result.current.answers, r.result.current.data?.sessions], [two, [{ id: 'b' }]]);
    await r.unmount();
  }));

  tally(await test('useSessions: disabled fetches nothing and reads as an empty, connected state', async () => {
    const before = dom.calls.length;
    const r = await renderHook(() => useSessions({ enabled: false }), undefined);
    assert.strictEqual(dom.calls.length, before);
    assert.deepStrictEqual(r.result.current, { data: null, answers: null, connected: true, scanFailed: false });
    assert.strictEqual(dom.intervals(), 0);
    await r.unmount();
  }));

  tally(await test('useSessions: a hidden tab polls nothing and polls at once on return; whileHidden keeps the interval running hidden', async () => {
    let visibility: 'visible' | 'hidden' = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    const flip = (v: 'visible' | 'hidden') => act(async () => {
      visibility = v;
      document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event);
    });
    try {
      dom.onFetch(() => ({ sessions: [] }));
      const r = await renderHook(() => useSessions({}), undefined);
      await flip('hidden');
      assert.strictEqual(dom.intervals(), 0, 'hidden drops the timer');
      let before = dom.calls.length;
      await dom.tick();
      assert.strictEqual(dom.calls.length, before, 'a hidden tab does not poll');
      await flip('visible');
      assert.strictEqual(dom.calls.length, before + 1, 'going visible polls at once');
      assert.strictEqual(dom.intervals(), 1);
      await r.unmount();

      const w = await renderHook(() => useSessions({ whileHidden: true }), undefined);
      await flip('hidden');
      assert.strictEqual(dom.intervals(), 1, 'whileHidden keeps the timer');
      before = dom.calls.length;
      await dom.tick();
      assert.strictEqual(dom.calls.length, before + 1, 'whileHidden polls while hidden');
      await w.unmount();
      assert.strictEqual(dom.intervals(), 0);
    } finally {
      visibility = 'visible';
    }
  }));

  tally(await test('useSessionDetail: no id fetches nothing; an id polls its encoded URL; a bad body after a good one keeps the good one', async () => {
    const before = dom.calls.length;
    const none = await renderHook(() => useSessionDetail(null), undefined);
    assert.strictEqual(dom.calls.length, before);
    assert.deepStrictEqual(none.result.current, { detail: null, failed: false });
    await none.unmount();

    let body: unknown = { agents: [] };
    let status = 200;
    dom.onFetch(() => json(body, status));
    const r = await renderHook((id: string) => useSessionDetail(id), 'a/b');
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/a%2Fb');
    assert.deepStrictEqual(r.result.current, { detail: { agents: [] }, failed: false });

    status = 500; body = { error: true };
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { detail: { agents: [] }, failed: false });

    await r.rerender('other');
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/other');
    assert.deepStrictEqual(r.result.current, { detail: null, failed: true }, 'a new session starts clean and fails on its own');

    dom.onFetch(() => { throw new Error('offline'); });
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { detail: null, failed: true });
    await r.unmount();
  }));

  tally(await test('useSessionDetail: a reply that is not JSON reads as a failure', async () => {
    dom.onFetch(() => new Response('<html>', { status: 200 }));
    const r = await renderHook(() => useSessionDetail('x'), undefined);
    assert.deepStrictEqual(r.result.current, { detail: null, failed: true });
    await r.unmount();
  }));

  tally(await test('useSessionSpend: shows the spend; a non-ok reply, an error entry, a pending entry or a throw keeps the last snapshot', async () => {
    resetSpendStore();
    const one = (extra: object) => json({ spends: [{ id: 's 1', ...extra }] });
    let reply: () => Response = () => one({ total: 1.5 });
    dom.onFetch(url => { assert.strictEqual(url, '/api/spend?ids=s%201'); return reply(); });
    const r = await renderHook(() => useSessionSpend('s 1'), undefined);
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 1.5 });

    reply = () => json({}, 404);
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 1.5 });
    reply = () => one({ total: 0, error: true });
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 1.5 });
    reply = () => one({ total: 0, pending: true });
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 1.5 });
    reply = () => { throw new Error('offline'); };
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 1.5 });
    reply = () => one({ total: 2 });
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { id: 's 1', total: 2 });
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('useSessionSpend: every mounted id rides one batched request per tick, and a pending id fills in on a later tick', async () => {
    resetSpendStore();
    let pendingB = true;
    dom.onFetch(url => {
      const ids = decodeURIComponent(url.split('ids=')[1] ?? '').split(',');
      return json({ spends: ids.map(id => (id === 'b' && pendingB ? { id, total: 0, pending: true } : { id, total: id === 'a' ? 10 : 20 })) });
    });
    const before = dom.calls.length;
    const r = await renderHook(() => [useSessionSpend('a'), useSessionSpend('b'), useSessionSpend('a')], undefined);
    const sent = dom.calls.slice(before).map(c => c.url);
    assert.deepStrictEqual(sent, ['/api/spend?ids=a,b'], 'three figures over two ids mount as one request');
    assert.deepStrictEqual(r.result.current.map(s => s?.total ?? null), [10, null, 10]);

    pendingB = false;
    await dom.tick();
    assert.strictEqual(dom.calls.length - before, 2, 'one request for the tick, not one per figure');
    assert.deepStrictEqual(r.result.current.map(s => s?.total ?? null), [10, 20, 10]);
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('usePullRequest: shows the PR for the current id; an answer for another id or an error is ignored; a switch clears it', async () => {
    let body: unknown = { id: 'a', pr: { number: 7 } };
    dom.onFetch(() => body);
    const r = await renderHook((id: string) => usePullRequest(id), 'a');
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/a/pr');
    assert.deepStrictEqual(r.result.current, { number: 7 });

    body = { id: 'a', pr: null, error: 'gh missing' };
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { number: 7 });

    body = { id: 'a', pr: null };
    await r.rerender('b');
    assert.strictEqual(r.result.current, null, 'switching sessions clears the PR, and the late answer for a is ignored');

    dom.onFetch(() => { throw new Error('offline'); });
    await dom.tick();
    assert.strictEqual(r.result.current, null);
    await r.unmount();
  }));

  tally(await test('usePullRequest: a poll still in flight is not doubled by the next tick', async () => {
    let release: (v: unknown) => void = () => {};
    dom.onFetch(() => new Promise(res => { release = res; }));
    const before = dom.calls.length;
    const r = await renderHook(() => usePullRequest('a'), undefined);
    await dom.tick();
    assert.strictEqual(dom.calls.length, before + 1);
    release(json({ id: 'a', pr: { number: 1 } }));
    await dom.tick();
    assert.deepStrictEqual(r.result.current, { number: 1 });
    await r.unmount();
  }));

  tally(await test('useStopSession: posts force with the stored token; ok stops; 403 asks for the token; read-only and failures show their text', async () => {
    answerTokenStore.set('tok');
    let reply: () => Response = () => json({ ok: true });
    dom.onFetch(() => reply());
    const r = await renderHook(() => useStopSession(), undefined);

    let stopped: boolean | undefined;
    await act(async () => { stopped = await r.result.current.stop('s/1', true); });
    const call = dom.calls.at(-1)!;
    assert.strictEqual(call.url, '/api/sessions/s%2F1/stop');
    assert.strictEqual((call.init?.headers as Record<string, string>).Authorization, 'Bearer tok');
    assert.strictEqual(call.init?.body, JSON.stringify({ force: true }));
    assert.strictEqual(stopped, true);
    assert.deepStrictEqual({ ...r.result.current, stop: undefined }, { stop: undefined, pending: false, error: null, needsToken: false });

    reply = () => json({ error: 'bad token' }, 403);
    await act(async () => { stopped = await r.result.current.stop('s'); });
    assert.strictEqual(stopped, false);
    assert.strictEqual(r.result.current.needsToken, true);
    assert.strictEqual(r.result.current.error, null);

    reply = () => json({ error: 'read-only from this network' }, 403);
    await act(async () => { await r.result.current.stop('s'); });
    assert.strictEqual(r.result.current.error, READ_ONLY_TEXT);

    reply = () => json({ error: 'no such session' }, 404);
    await act(async () => { await r.result.current.stop('s'); });
    assert.strictEqual(r.result.current.error, 'no such session');
    assert.strictEqual(r.result.current.needsToken, false);

    reply = () => { throw new Error('offline'); };
    await act(async () => { await r.result.current.stop('s'); });
    assert.strictEqual(r.result.current.error, NETWORK_TEXT);
    await r.unmount();
    answerTokenStore.set('');
  }));

  tally(await test('useStopSession: a second stop while one is pending is refused without a request', async () => {
    let release: (v: unknown) => void = () => {};
    dom.onFetch(() => new Promise(res => { release = res; }));
    const r = await renderHook(() => useStopSession(), undefined);
    let first: Promise<boolean> | undefined;
    await act(async () => { first = r.result.current.stop('s'); });
    assert.strictEqual(r.result.current.pending, true);
    const before = dom.calls.length;
    // Not awaited before the check: a stop that wrongly went out would wait on a reply this test only sends below.
    let second: Promise<boolean> | undefined;
    await act(async () => { second = r.result.current.stop('s'); await new Promise(res => setImmediate(res)); });
    assert.strictEqual(dom.calls.length, before);
    release(json({ ok: true }));
    await act(async () => { await first; });
    assert.strictEqual(await second, false);
    assert.strictEqual(r.result.current.pending, false);
    await r.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
