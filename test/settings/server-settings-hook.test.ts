/**
 * `useServerSettings` mounted in a browser with `GET /api/settings` and `POST /api/settings` answered by a stub. The GET: what the hook reports when the
 * read fails, and that a snapshot clears it — the Settings page reads `loadFailed` to say why its server-backed rows have no control (#750) — and the same
 * read sent again through `load` (#952). The saves: a slow GET or an older save landing last never overwrites a newer snapshot (#679), a failed save leaves
 * the GET to fill the page, each row's `saving…` and refusal follow its own key's requests, and the body and token `saveNotify` sends.
 */
import assert from 'node:assert';

import { act, createElement, StrictMode } from 'react';

import { installDom, json, renderHook, settle, test, type Dom } from '../client-dom.js';
import { settings as snapshot } from '../visual/fixtures/settings.js';

export async function run(): Promise<number> {
  console.log('\n=== server settings hook ===\n');
  const dom: Dom = installDom();
  const { useServerSettings } = await import('../../client/src/hooks/useServerSettings.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** A response the case hands over when it chooses, so it decides which of two requests in flight lands first. */
  const held = () => {
    let answer: (res: Response) => void = () => {};
    const promise = new Promise<Response>(res => { answer = res; });
    return { promise, answer };
  };
  /** Route the GET to `get()` and every POST to `post()`, both swappable mid-case. */
  const routes = (get: () => unknown, post: () => unknown = () => json(snapshot)) => {
    const r = { get, post };
    dom.onFetch((_url, init) => (init?.method === 'POST' ? r.post() : r.get()));
    return r;
  };
  const withIdle = (idleSecs: number) => json({ ...snapshot, idleSecs });

  tally(await test('a GET that throws leaves state null and sets loadFailed', async () => {
    dom.onFetch(() => { throw new Error('offline'); });
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, true);
    await r.unmount();
  }));

  tally(await test('a 500 answering {error} has no snapshot: state null, loadFailed true', async () => {
    dom.onFetch(() => json({ error: 'x' }, 500));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, true);
    await r.unmount();
  }));

  tally(await test('a snapshot sets state and leaves loadFailed false', async () => {
    dom.onFetch(() => json(snapshot));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.deepStrictEqual(r.result.current.state, snapshot);
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  tally(await test('loadFailed stays false while the GET is in flight', async () => {
    dom.onFetch(() => new Promise<never>(() => {}));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state, null);
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  // ── Saves: ordering against the mount GET and each other ──────────────

  tally(await test('#679: a save answering 777 while the mount GET is out, then the GET answering 1: 777 stays and loadFailed is false', async () => {
    const get = held();
    routes(() => get.promise, () => withIdle(777));
    const r = await renderHook(() => useServerSettings(), undefined);
    await act(async () => { await r.result.current.save({ idleSecs: 777 }); });
    assert.strictEqual(r.result.current.state?.idleSecs, 777);
    get.answer(withIdle(1));
    await settle();
    assert.strictEqual(r.result.current.state?.idleSecs, 777, 'the GET was sent before the save, so its older snapshot must not overwrite the save');
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  tally(await test('mirror: the mount GET answering first shows its snapshot, and a save after it still applies 777', async () => {
    routes(() => json(snapshot), () => withIdle(777));
    const r = await renderHook(() => useServerSettings(), undefined);
    assert.strictEqual(r.result.current.state?.idleSecs, snapshot.idleSecs);
    await act(async () => { await r.result.current.save({ idleSecs: 777 }); });
    assert.strictEqual(r.result.current.state?.idleSecs, 777);
    await r.unmount();
  }));

  tally(await test("a save failing with 500 while the GET is out leaves the GET to fill the page, and keeps the save's failure line", async () => {
    const get = held();
    routes(() => get.promise, () => json({ error: 'boom' }, 500));
    const r = await renderHook(() => useServerSettings(), undefined);
    await act(async () => { await r.result.current.save({ idleSecs: 777 }); });
    assert.strictEqual(r.result.current.state, null);
    get.answer(json(snapshot));
    await settle();
    assert.deepStrictEqual(r.result.current.state, snapshot);
    assert.deepStrictEqual(r.result.current.refusalOf('idleSecs'), { kind: 'failed', text: "Couldn't save the setting (HTTP 500)." });
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  tally(await test('two saves out, the newer answered first and the older last: the newer value stays', async () => {
    const out: ReturnType<typeof held>[] = [];
    routes(() => json(snapshot), () => { const h = held(); out.push(h); return h.promise; });
    const r = await renderHook(() => useServerSettings(), undefined);
    let older: Promise<void> = Promise.resolve(), newer: Promise<void> = Promise.resolve();
    await act(async () => { older = r.result.current.save({ idleSecs: 300 }); });
    await act(async () => { newer = r.result.current.save({ idleSecs: 400 }); });
    assert.strictEqual(out.length, 2);
    out[1]!.answer(withIdle(400));
    await act(async () => { await newer; });
    assert.strictEqual(r.result.current.state?.idleSecs, 400);
    out[0]!.answer(withIdle(300));
    await act(async () => { await older; });
    assert.strictEqual(r.result.current.state?.idleSecs, 400, 'the older save landing last must not put its value back');
    await r.unmount();
  }));

  // ── The read sent again ─────────────────────────────────────────────

  const gets = () => dom.calls.filter(c => c.init?.method !== 'POST').length;

  tally(await test('load after a failed read reads again: a snapshot fills state and clears loadFailed, and another failure leaves it set', async () => {
    const rt = routes(() => json({ error: 'x' }, 500));
    dom.calls.length = 0;
    const r = await renderHook(() => useServerSettings(), undefined);
    await act(async () => { await r.result.current.load(); });
    assert.deepStrictEqual([gets(), r.result.current.state, r.result.current.loadFailed], [2, null, true]);
    rt.get = () => json(snapshot);
    await act(async () => { await r.result.current.load(); });
    assert.deepStrictEqual([gets(), r.result.current.state, r.result.current.loadFailed], [3, snapshot, false]);
    await r.unmount();
  }));

  tally(await test('a repeated read that answers after a later save does not replace that save’s values', async () => {
    const rt = routes(() => json({ error: 'x' }, 500), () => withIdle(777));
    const r = await renderHook(() => useServerSettings(), undefined);
    const get = held();
    rt.get = () => get.promise;
    let again: Promise<void> = Promise.resolve();
    await act(async () => { again = r.result.current.load(); });
    await act(async () => { await r.result.current.save({ idleSecs: 777 }); });
    get.answer(withIdle(1));
    await act(async () => { await again; });
    assert.strictEqual(r.result.current.state?.idleSecs, 777);
    assert.strictEqual(r.result.current.loadFailed, false);
    await r.unmount();
  }));

  tally(await test('load while a read is out sends no second one', async () => {
    const get = held();
    routes(() => get.promise);
    dom.calls.length = 0;
    const r = await renderHook(() => useServerSettings(), undefined);
    // Not awaited: a second read would wait on the held answer, and the case would hang instead of failing.
    await act(async () => { void r.result.current.load(); });
    assert.strictEqual(gets(), 1);
    get.answer(json(snapshot));
    await settle();
    assert.deepStrictEqual(r.result.current.state, snapshot);
    await r.unmount();
  }));

  tally(await test('under StrictMode, as the app mounts it, the one read sent by the first of the two effect runs still fills the page', async () => {
    routes(() => json(snapshot));
    dom.calls.length = 0;
    const r = await renderHook(() => useServerSettings(), undefined, children => createElement(StrictMode, null, children));
    assert.strictEqual(gets(), 1);
    assert.deepStrictEqual(r.result.current.state, snapshot);
    await r.unmount();
  }));

  // ── Saves: what each row and the page read ──────────────────────────

  tally(await test("isSaving follows only its own key's requests, and stays true until the last of two saves of that key has answered", async () => {
    const out: ReturnType<typeof held>[] = [];
    routes(() => json(snapshot), () => { const h = held(); out.push(h); return h.promise; });
    const r = await renderHook(() => useServerSettings(), undefined);
    const saving = () => [r.result.current.isSaving('idleSecs'), r.result.current.isSaving('answerSecs')];
    assert.deepStrictEqual(saving(), [false, false]);

    let first: Promise<void> = Promise.resolve(), second: Promise<void> = Promise.resolve();
    await act(async () => { first = r.result.current.save({ idleSecs: 300 }); });
    assert.deepStrictEqual(saving(), [true, false], 'a save of idleSecs lights only its own row');
    out[0]!.answer(withIdle(300));
    await act(async () => { await first; });
    assert.deepStrictEqual(saving(), [false, false]);

    await act(async () => { first = r.result.current.save({ idleSecs: 310 }); });
    await act(async () => { second = r.result.current.save({ idleSecs: 320 }); });
    out[1]!.answer(withIdle(310));
    await act(async () => { await first; });
    assert.deepStrictEqual(saving(), [true, false], 'the first answer must not clear the second save still out');
    out[2]!.answer(withIdle(320));
    await act(async () => { await second; });
    assert.deepStrictEqual(saving(), [false, false]);
    await r.unmount();
  }));

  tally(await test('a refusal is held under the key of its own save; the next one of that key replaces it, and a later 2xx clears it', async () => {
    const rt = routes(() => json(snapshot));
    const r = await renderHook(() => useServerSettings(), undefined);
    const seen = () => [r.result.current.refusalOf('idleSecs'), r.result.current.refusalOf('gitFetchSecs')];
    assert.deepStrictEqual(seen(), [null, null]);
    rt.post = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.save({ idleSecs: 300 }); });
    assert.deepStrictEqual(seen(), [{ kind: 'token' }, null]);
    rt.post = () => json({ error: 'read-only from this network' }, 403);
    await act(async () => { await r.result.current.save({ idleSecs: 300 }); });
    assert.deepStrictEqual(seen(), [{ kind: 'read-only' }, null]);
    rt.post = () => withIdle(300);
    await act(async () => { await r.result.current.save({ gitFetchSecs: 60 }); });
    assert.deepStrictEqual(seen(), [null, null], 'a 403 is the whole page’s, so any save that lands clears it');
    await r.unmount();
  }));

  tally(await test('saveNotify(patch) posts exactly { notify: patch }, with the stored Answer token as the Bearer header', async () => {
    try {
      routes(() => json(snapshot));
      answerTokenStore.set('tok');
      const r = await renderHook(() => useServerSettings(), undefined);
      dom.calls.length = 0;
      await act(async () => { await r.result.current.saveNotify({ enabled: false }); });
      assert.strictEqual(dom.calls.length, 1);
      const call = dom.calls[0]!;
      assert.deepStrictEqual([call.url, call.init?.method], ['/api/settings', 'POST']);
      assert.deepStrictEqual(JSON.parse(String(call.init?.body)), { notify: { enabled: false } });
      assert.strictEqual((call.init?.headers as Record<string, string>).Authorization, 'Bearer tok');

      await act(async () => { answerTokenStore.set(''); });
      await act(async () => { await r.result.current.saveNotify({ requireAfk: true }); });
      assert.strictEqual((dom.calls.at(-1)!.init?.headers as Record<string, string>).Authorization, undefined, 'no stored token, no header');
      await r.unmount();
    } finally {
      answerTokenStore.set('');
    }
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
