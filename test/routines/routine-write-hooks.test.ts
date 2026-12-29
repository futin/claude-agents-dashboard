/** `useRoutineWrite` mounted in a browser, with the routines API answered by a stub: what one write sends, the per-key busy set and its double-press
 * refusal, the page note a refusal leaves (or does not, inline), and the ledger re-poll every success asks for. Then the page's own Run now over it: a 202
 * without a run id leaves a note (#944). */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, render, renderHook, test, type Dom } from '../client-dom.js';
import { health } from '../visual/fixtures/health.js';
import { pins } from '../visual/fixtures/pins.js';
import { routineRuns, routines } from '../visual/fixtures/routines.js';

export async function run(): Promise<number> {
  console.log('\n=== routine write hook ===\n');
  const dom: Dom = installDom();
  const { useRoutineWrite } = await import('../../client/src/hooks/useRoutineWrite.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const headers = (i = -1) => (dom.calls.at(i)!.init?.headers ?? {}) as Record<string, string>;

  tally(await test('useRoutineWrite: a send uses the method, URL, JSON body and token, holds its key busy until it settles, and re-polls on success', async () => {
    answerTokenStore.set('tok');
    let release: (res: Response) => void = () => {};
    dom.onFetch(() => new Promise<Response>(res => { release = res; }));
    let refreshed = 0;
    const r = await renderHook(() => useRoutineWrite(() => { refreshed++; }), undefined);
    let out: Promise<unknown> = Promise.resolve();
    await act(async () => { out = r.result.current.send('Run now', 'run:nightly', 'POST', '/api/routines/nightly/run', { only: ['a'] }); });
    const call = dom.calls.at(-1)!;
    assert.deepStrictEqual([call.url, call.init?.method, call.init?.body], ['/api/routines/nightly/run', 'POST', '{"only":["a"]}']);
    assert.deepStrictEqual([headers().Authorization, headers()['Content-Type']], ['Bearer tok', 'application/json']);
    assert.deepStrictEqual([...r.result.current.busy], ['run:nightly']);

    release(json({ started: true }));
    let result: unknown;
    await act(async () => { result = await out; });
    assert.deepStrictEqual(result, { ok: true, status: 200, body: { started: true }, failure: null });
    assert.strictEqual(r.result.current.busy.size, 0);
    assert.strictEqual(refreshed, 1);
    assert.strictEqual(r.result.current.note, null);
    await r.unmount();
  }));

  tally(await test('useRoutineWrite: a second send on a key in flight is refused without a fetch; another key goes out beside it', async () => {
    const releases: ((res: Response) => void)[] = [];
    dom.onFetch(() => new Promise<Response>(res => { releases.push(res); }));
    const r = await renderHook(() => useRoutineWrite(() => {}), undefined);
    await act(async () => { r.result.current.setNote({ text: 'earlier', tone: 'ok' }); });
    const before = dom.calls.length;
    // The duplicate is raced against a macrotask, not awaited: were it to reach fetch it would wait on a reply that never comes, and hang the suite.
    let second: unknown = 'still waiting';
    await act(async () => {
      void r.result.current.send('Run now', 'run:a', 'POST', '/api/routines/a/run');
      void r.result.current.send('Run now', 'run:a', 'POST', '/api/routines/a/run').then(v => { second = v; });
      void r.result.current.send('Disable', 'toggle:a', 'PUT', '/api/routines/a/enabled');
      await new Promise(res => setImmediate(res));
    });
    assert.deepStrictEqual(second, { ok: false, status: 0, body: undefined, failure: null });
    assert.strictEqual(dom.calls.length, before + 2, 'the duplicate never reached fetch');
    assert.deepStrictEqual([...r.result.current.busy].sort(), ['run:a', 'toggle:a']);
    assert.strictEqual(r.result.current.note, null, 'a new page write clears the old note');
    assert.strictEqual(dom.calls.at(-1)!.init?.method, 'PUT');
    assert.strictEqual(headers()['Content-Type'], undefined, 'no body, no content type');

    releases[0]!(json({}));
    await act(async () => { await new Promise(res => setImmediate(res)); });
    assert.deepStrictEqual([...r.result.current.busy], ['toggle:a'], 'each key clears on its own settle');
    releases[1]!(json({}));
    await act(async () => { await new Promise(res => setImmediate(res)); });
    assert.strictEqual(r.result.current.busy.size, 0);
    await r.unmount();
  }));

  tally(await test('useRoutineWrite: a refusal lands in the note as a warning and skips the re-poll; inline returns it and leaves the note alone', async () => {
    let reply: () => unknown = () => json({});
    dom.onFetch(() => reply());
    let refreshed = 0;
    const r = await renderHook(() => useRoutineWrite(() => { refreshed++; }), undefined);
    const send = async (inline = false) => {
      let out: { failure: string | null; status: number } | undefined;
      await act(async () => { out = await r.result.current.send('Save', 'save:a', 'PUT', '/api/routines/a', { x: 1 }, inline); });
      return out!;
    };

    reply = () => json({ error: 'exists' }, 409);
    assert.strictEqual((await send()).failure, 'Save: a job with that name already exists.');
    assert.deepStrictEqual(r.result.current.note, { text: 'Save: a job with that name already exists.', tone: 'warn' });

    reply = () => json({ error: 'read-only from this network' }, 403);
    assert.strictEqual((await send()).failure, READ_ONLY_TEXT);

    reply = () => { throw new Error('offline'); };
    const offline = await send();
    assert.deepStrictEqual([offline.status, offline.failure], [0, 'Save failed: the server did not answer.']);

    reply = () => json({}, 404);
    const inline = await send(true);
    assert.strictEqual(inline.failure, 'Save: no such job.');
    assert.strictEqual(r.result.current.note?.text, 'Save failed: the server did not answer.', 'an inline refusal leaves the page note as it was');
    assert.strictEqual(refreshed, 0, 'no refusal re-polls the ledger');

    reply = () => json({ ok: true });
    await send(true);
    assert.strictEqual(refreshed, 1);
    assert.strictEqual(r.result.current.note?.text, 'Save failed: the server did not answer.', 'an inline success does not clear the page note');
    await r.unmount();
  }));

  tally(await test('Run now: a 202 with `run: null` notes that no start was reported yet; one with a run id notes nothing (#944)', async () => {
    const { default: RoutinesView } = await import('../../client/src/components/routines/RoutinesView.js');
    let run: string | null = null;
    dom.onFetch((url, init) => {
      if (url === '/api/routines') return routines;
      if (url === '/api/routines/pr-triage/run' && init?.method === 'POST') return json({ run }, 202);
      if (url.startsWith('/api/routines/runs')) return routineRuns;
      if (url === '/api/health') return health;
      if (url === '/api/pins') return pins;
      return json({}, 404);
    });
    const m = await render(h(RoutinesView));
    assert.deepStrictEqual(dom.calls.filter(c => c.url.startsWith('/api/routines/runs')).map(c => c.url), ['/api/routines/runs?days=30&limit=0'],
      'the band reads the stats alone (#1007)');
    const press = async (): Promise<Element | null> => {
      await click($(m.container, '[aria-label="More for pr-triage"]'));
      const item = [...m.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === 'Run now');
      if (!item) throw new Error('no Run now menu item');
      const before = dom.calls.length;
      await click(item);
      assert.ok(dom.calls.slice(before).some(c => c.url === '/api/routines/pr-triage/run'), 'the run was asked for');
      return m.container.querySelector('[role="status"]');
    };
    const note = await press();
    assert.strictEqual(note?.className, 'git-sync-note', 'the warn tone');
    assert.strictEqual(note?.textContent, 'Run now was sent, but the job has not reported a start yet. The Runs page will show it.');
    run = 'r-1';
    // Its text, never the element: a failing assert prints both sides, and printing a mounted element walks all of jsdom until memory runs out.
    assert.strictEqual((await press())?.textContent ?? null, null);
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
