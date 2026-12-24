/** The Git view's Fetch all key (`useGitFetch`) mounted in a browser, with `POST /api/git-fetch` answered by a stub: what a press sends, each failure it
 * reads back, the presses it refuses, `onDone` after every answer, and a refusal or a read-only answer clearing once the token or the
 * write access changes. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== useGitFetch ===\n');
  const dom: Dom = installDom();
  const { useGitFetch } = await import('../../client/src/hooks/useGitFetch.js');
  const { fetchKeyStateOf } = await import('../../client/src/lib/gitClock.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const settleAll = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); });
  type Args = { tokenRequired?: boolean; writeAccess?: 'open' | 'token' | 'none' };

  tally(await test('a press posts with the token and calls onDone; a 500 is "failed" and may retry', async () => {
    answerTokenStore.set('tok');
    let done = 0;
    let reply: () => Response = () => json({ ok: true });
    dom.onFetch(() => reply());
    const r = await renderHook((a: Args) => useGitFetch(a.tokenRequired, a.writeAccess, () => { done++; }), { tokenRequired: true, writeAccess: 'token' });
    assert.strictEqual(r.result.current.tokenStored, true);
    await act(async () => { r.result.current.start(); });
    await settleAll();
    const call = dom.calls.at(-1)!;
    assert.strictEqual(call.url, '/api/git-fetch');
    assert.strictEqual(call.init?.method, 'POST');
    assert.strictEqual((call.init?.headers as Record<string, string>).Authorization, 'Bearer tok');
    assert.deepStrictEqual({ pending: r.result.current.pending, failure: r.result.current.failure, done }, { pending: false, failure: null, done: 1 });

    reply = () => json({}, 500);
    await act(async () => { r.result.current.start(); });
    await settleAll();
    assert.strictEqual(r.result.current.failure, 'failed');
    const before = dom.calls.length;
    reply = () => { throw new Error('offline'); };
    await act(async () => { r.result.current.start(); });
    await settleAll();
    assert.strictEqual(dom.calls.length, before + 1, 'a plain failure may retry');
    assert.strictEqual(r.result.current.failure, 'failed');
    assert.strictEqual(done, 3);
    await r.unmount();
  }));

  tally(await test('a token refusal blocks the key until the token changes, with the same token and access nothing is sent', async () => {
    answerTokenStore.set('bad');
    let reply: () => Response = () => json({ error: 'bad token' }, 403);
    dom.onFetch(() => reply());
    const r = await renderHook(() => useGitFetch(true, 'token', () => {}), undefined);
    await act(async () => { r.result.current.start(); });
    await settleAll();
    assert.strictEqual(r.result.current.failure, 'refused');
    const before = dom.calls.length;
    await act(async () => { r.result.current.start(); });
    assert.strictEqual(dom.calls.length, before, 'a refused key sends nothing');

    await act(async () => { answerTokenStore.set('good'); });
    assert.strictEqual(r.result.current.failure, null, 'a new token clears the refusal');
    await r.unmount();
  }));

  tally(await test('a press after a read-only answer sends a request, with writeAccess open all the time: the text shows and the key stays enabled', async () => {
    answerTokenStore.set('');
    let reply: () => Response = () => json({ error: 'read-only from this network' }, 403);
    dom.onFetch(() => reply());
    const r = await renderHook(() => useGitFetch(false, 'open', () => {}), undefined);
    await act(async () => { r.result.current.start(); });
    await settleAll();
    assert.strictEqual(r.result.current.failure, 'read-only');
    const key = fetchKeyStateOf(r.result.current, false, 'open', undefined);
    assert.deepStrictEqual([key.disabled, key.sub], [false, READ_ONLY_TEXT]);
    const before = dom.calls.length;
    reply = () => json({ ok: true });
    await act(async () => { r.result.current.start(); });
    await settleAll();
    assert.strictEqual(dom.calls.length, before + 1);
    assert.strictEqual(r.result.current.failure, null);
    await r.unmount();
  }));

  tally(await test('a change of token or of writeAccess clears a refusal and a read-only answer; a plain failure stays', async () => {
    const cases: Array<[() => Response, string | null]> = [
      [() => json({ error: 'read-only from this network' }, 403), null],
      [() => json({ error: 'bad token' }, 403), null],
      [() => json({}, 500), 'failed'],
    ];
    for (const [answer, after] of cases) {
      for (const change of ['token', 'access'] as const) {
        answerTokenStore.set('t1');
        dom.onFetch(answer);
        const r = await renderHook((a: Args) => useGitFetch(a.tokenRequired, a.writeAccess, () => {}), { tokenRequired: false, writeAccess: 'token' });
        await act(async () => { r.result.current.start(); });
        await settleAll();
        assert.notStrictEqual(r.result.current.failure, null);
        if (change === 'token') await act(async () => { answerTokenStore.set('t2'); });
        else await r.rerender({ tokenRequired: false, writeAccess: 'open' });
        assert.strictEqual(r.result.current.failure, after, change);
        await r.unmount();
      }
    }
  }));

  tally(await test('a refusal that lands after the token or the write access changed is dropped; a plain failure still shows, and so does a refusal when health only answered meanwhile', async () => {
    const REFUSED = () => json({ error: 'bad token' }, 403), READ_ONLY = () => json({ error: 'read-only from this network' }, 403), DOWN = () => json({}, 500);
    const cases: Array<[string, () => Response, 'token' | 'access' | 'health', string | null]> = [
      ['refused, new token', REFUSED, 'token', null], ['refused, new access', REFUSED, 'access', null],
      ['read-only, new token', READ_ONLY, 'token', null], ['read-only, new access', READ_ONLY, 'access', null],
      ['500, new token', DOWN, 'token', 'failed'], ['500, new access', DOWN, 'access', 'failed'],
      ['refused, first health answer', REFUSED, 'health', 'refused'], ['read-only, first health answer', READ_ONLY, 'health', 'read-only'],
    ];
    for (const [what, answer, change, after] of cases) {
      answerTokenStore.set('t1');
      let release: (v: unknown) => void = () => {};
      dom.onFetch(() => new Promise(res => { release = res; }));
      const r = await renderHook((a: Args) => useGitFetch(a.tokenRequired, a.writeAccess, () => {}),
        { tokenRequired: false, writeAccess: change === 'health' ? undefined : 'token' } as Args);
      await act(async () => { r.result.current.start(); });
      if (change === 'token') await act(async () => { answerTokenStore.set('t2'); });
      else await r.rerender({ tokenRequired: false, writeAccess: change === 'health' ? 'token' : 'open' });
      release(answer());
      await settleAll();
      assert.deepStrictEqual([r.result.current.pending, r.result.current.failure], [false, after], what);
      const before = dom.calls.length;
      await act(async () => { r.result.current.start(); });
      assert.strictEqual(dom.calls.length, before + (after === 'refused' ? 0 : 1), `${what}: the next press`);
      release(json({ ok: true }));
      await settleAll();
      await r.unmount();
    }
  }));

  tally(await test('nothing is sent on a read-only network, with no token where one is required, or while a press is out', async () => {
    answerTokenStore.set('');
    let release: (v: unknown) => void = () => {};
    dom.onFetch(() => new Promise(res => { release = res; }));
    const before = dom.calls.length;
    const ro = await renderHook(() => useGitFetch(false, 'none', () => {}), undefined);
    await act(async () => { ro.result.current.start(); });
    const noTok = await renderHook(() => useGitFetch(true, 'token', () => {}), undefined);
    assert.strictEqual(noTok.result.current.tokenStored, false);
    await act(async () => { noTok.result.current.start(); });
    assert.strictEqual(dom.calls.length, before);

    const open = await renderHook(() => useGitFetch(undefined, 'open', () => {}), undefined);
    await act(async () => { open.result.current.start(); });
    assert.strictEqual(open.result.current.pending, true);
    await act(async () => { open.result.current.start(); });
    assert.strictEqual(dom.calls.length, before + 1);
    release(json({ ok: true }));
    await settleAll();
    assert.strictEqual(open.result.current.pending, false);
    await ro.unmount();
    await noTok.unmount();
    await open.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
