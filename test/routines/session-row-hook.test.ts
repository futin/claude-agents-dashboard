/** `useSessionRow` (the Routines `session →` link's drawer row) mounted in a browser, with `/api/sessions/:id/row` answered by a stub: the one-line text
 * each failed `open` resolves to, a superseded `open` resolving null without setting the row (at both of its awaits), and `useLiveSessionRow` keeping
 * the opened row live. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const sess = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });

/** A JSON `Response` whose body read waits until `release` — the gap between `open`'s fetch and its `res.json()`. */
function slowJson(body: unknown): { res: Response; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>(r => { release = r; });
  class Slow extends Response {
    override async json(): Promise<unknown> { await gate; return body; }
  }
  return { res: new Slow('{}', { status: 200 }), release };
}

export async function run(): Promise<number> {
  console.log('\n=== session row hook ===\n');
  const dom: Dom = installDom();
  const { useSessionRow } = await import('../../client/src/hooks/useSessionRow.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(await test('useSessionRow: a 404 opens as "session transcript not found"; any other failure as "could not open the session"; the row stays null', async () => {
    const h = await renderHook(() => useSessionRow(), undefined);
    const cases: [() => unknown, string][] = [
      [() => json({}, 404), 'session transcript not found'],
      [() => json({ error: 'boom' }, 500), 'could not open the session'],
      [() => { throw new Error('offline'); }, 'could not open the session']
    ];
    for (const [reply, text] of cases) {
      dom.onFetch(() => reply());
      let out: string | null | undefined;
      await act(async () => { out = await h.result.current.open('a b'); });
      assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/a%20b/row');
      assert.strictEqual(out, text);
      assert.strictEqual(h.result.current.row, null);
    }
    dom.onFetch(() => sess('a b'));
    let out: string | null | undefined = 'unset';
    await act(async () => { out = await h.result.current.open('a b'); });
    assert.strictEqual(out, null);
    assert.deepStrictEqual(h.result.current.row, sess('a b'));
    await h.unmount();
  }));

  tally(await test('useSessionRow: an open superseded before its reply resolves null — a 404 shows no text — and the newer open keeps the row', async () => {
    let release: (v: Response) => void = () => {};
    dom.onFetch(url => (url.includes('/old/') ? new Promise<Response>(r => { release = r; }) : sess('new')));
    const h = await renderHook(() => useSessionRow(), undefined);
    let first: Promise<string | null> | undefined;
    await act(async () => { first = h.result.current.open('old'); });
    await act(async () => { await h.result.current.open('new'); });
    assert.deepStrictEqual(h.result.current.row, sess('new'));
    await act(async () => { release(json({}, 404)); });
    assert.strictEqual(await first, null, 'the superseded link shows no failure text');
    assert.deepStrictEqual(h.result.current.row, sess('new'));
    await h.unmount();
  }));

  tally(await test('useSessionRow: an open superseded while its body is read resolves null and never sets the row', async () => {
    const slow = slowJson(sess('old'));
    dom.onFetch(url => (url.includes('/old/') ? slow.res : sess('new')));
    const h = await renderHook(() => useSessionRow(), undefined);
    let first: Promise<string | null> | undefined;
    await act(async () => { first = h.result.current.open('old'); await new Promise(r => setImmediate(r)); });
    await act(async () => { await h.result.current.open('new'); });
    await act(async () => { slow.release(); assert.strictEqual(await first, null); });
    assert.deepStrictEqual(h.result.current.row, sess('new'), 'the late body did not replace the newer row');
    await h.unmount();
  }));

  tally(await test('useSessionRow: useLiveSessionRow re-reads the opened row each tick; a failed tick keeps it; close stops the poll', async () => {
    let reply: () => unknown = () => sess('s', { state: 'busy' });
    dom.onFetch(() => reply());
    const h = await renderHook(() => useSessionRow(), undefined);
    assert.strictEqual(dom.intervals(), 0, 'no row, no poll');
    await act(async () => { await h.result.current.open('s'); });
    assert.strictEqual(dom.intervals(), 1);
    reply = () => sess('s', { state: 'idle' });
    await dom.tick();
    assert.deepStrictEqual(h.result.current.row, sess('s', { state: 'idle' }));
    reply = () => json({}, 500);
    await dom.tick();
    assert.deepStrictEqual(h.result.current.row, sess('s', { state: 'idle' }));
    await act(async () => { h.result.current.close(); });
    assert.strictEqual(h.result.current.row, null);
    assert.strictEqual(dom.intervals(), 0);
    await h.unmount();
  }));

  tally(await test('useSessionRow: a hidden tab drops the row poll; going visible polls the row at once and re-arms the timer', async () => {
    let visibility: 'visible' | 'hidden' = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    const flip = (v: 'visible' | 'hidden') => act(async () => {
      visibility = v;
      document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event);
    });
    try {
      dom.onFetch(() => sess('s'));
      const h = await renderHook(() => useSessionRow(), undefined);
      await act(async () => { await h.result.current.open('s'); });
      assert.strictEqual(dom.intervals(), 1);
      await flip('hidden');
      assert.strictEqual(dom.intervals(), 0, 'hidden drops the timer');
      const before = dom.calls.length;
      await dom.tick();
      assert.strictEqual(dom.calls.length, before, 'a hidden tab does not poll the row');
      await flip('visible');
      assert.deepStrictEqual(dom.calls.slice(before).map(c => c.url), ['/api/sessions/s/row'], 'going visible polls the row once at once');
      assert.strictEqual(dom.intervals(), 1);
      await h.unmount();
      assert.strictEqual(dom.intervals(), 0);
    } finally {
      visibility = 'visible';
    }
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
