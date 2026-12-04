/** Management › CodeGraph's two hooks mounted in a browser, with the API answered by a stub: the status poll (`useCodegraph`) — its schedule, the
 * `fresh=1` re-read, the one queued poll behind a poll in flight, and the single fast re-poll a live run arms — and the Sync / Reindex keys
 * (`useCodegraphRun`): what a start sends, each answer's note, the walk Sync all behind takes, and the presses it refuses. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const repo = (name: string, run: unknown = null) => ({ name, dirName: `-r-${name}`, run }) as never;
const payload = (...repos: unknown[]) => ({ repos, generatedAt: 0 });

export async function run(): Promise<number> {
  console.log('\n=== codegraph hooks ===\n');
  const dom: Dom = installDom();
  const { useCodegraph } = await import('../../client/src/hooks/useCodegraph.js');
  const { useCodegraphRun, codegraphRunKey } = await import('../../client/src/hooks/useCodegraphRun.js');
  const { CODEGRAPH_FAST_POLL_MS } = await import('../../client/src/lib/codegraphPoll.js');
  const { CODEGRAPH_NEEDS_TOKEN, codegraphRunConflictText, codegraphRunMissingText, codegraphRunFailedText } = await import('../../client/src/lib/codegraphText.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const flush = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); });
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const statusCalls = (from: number) => dom.calls.slice(from).map(c => c.url).filter(u => u.startsWith('/api/codegraph') && !u.endsWith('/run'));
  const runCalls = (from: number) => dom.calls.slice(from).filter(c => c.url === '/api/codegraph/run');

  // The fast re-poll is a `window.setTimeout`: swap the window's pair for a recorder for one case, so the test fires it instead of waiting 3s.
  const w = dom.window as unknown as Record<string, unknown>;
  const fakeTimeouts = () => {
    const saved = { setTimeout: w.setTimeout, clearTimeout: w.clearTimeout };
    const live = new Map<number, { fn: () => void; ms: number }>();
    let next = 1;
    w.setTimeout = (fn: () => void, ms: number) => { const id = next++; live.set(id, { fn, ms }); return id; };
    w.clearTimeout = (id: number) => { live.delete(id); };
    return {
      live,
      async fire() {
        const due = [...live.entries()];
        live.clear();
        await act(async () => { for (const [, t] of due) t.fn(); });
        await flush();
      },
      restore() { w.setTimeout = saved.setTimeout; w.clearTimeout = saved.clearTimeout; }
    };
  };

  // ── useCodegraph ────────────────────────────────────────────────────────

  tally(await test('useCodegraph: mount polls once from the cache, keeps the payload, stamps updatedAt and arms the 30s timer; unmount drops it', async () => {
    visibility = 'visible';
    dom.onFetch(() => json(payload(repo('a'))));
    const before = dom.calls.length;
    const r = await renderHook(() => useCodegraph(), undefined);
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph']);
    const s = r.result.current;
    assert.deepStrictEqual(s.data, payload(repo('a')));
    assert.strictEqual(s.error, false);
    assert.strictEqual(s.polling, false);
    assert.ok(s.updatedAt !== null && s.updatedAt <= Date.now());
    assert.ok(s.nextPollAtMs !== null && s.nextPollAtMs > Date.now());
    assert.strictEqual(dom.intervals(), 1);
    await dom.tick();
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph', '/api/codegraph'], 'the timer polls from the cache too');
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0, 'unmount drops the timer');
    const after = dom.calls.length;
    r.result.current.poll();
    r.result.current.refresh();
    await flush();
    assert.strictEqual(dom.calls.length, after, 'poll and refresh after unmount send nothing');
  }));

  tally(await test('useCodegraph: a 500, a body without repos, a null body or a throw is an error that keeps the last payload; the next good answer clears it', async () => {
    let reply: () => Response = () => json(payload(repo('a')));
    dom.onFetch(() => reply());
    const r = await renderHook(() => useCodegraph(), undefined);
    const stamp = r.result.current.updatedAt;
    for (const bad of [() => json({}, 500), () => json({ repos: 'x' }), () => json(null), (): Response => { throw new Error('offline'); }]) {
      reply = bad;
      await act(async () => { r.result.current.poll(); });
      await flush();
      assert.strictEqual(r.result.current.error, true);
      assert.deepStrictEqual(r.result.current.data, payload(repo('a')), 'the last good payload stays');
      assert.strictEqual(r.result.current.updatedAt, stamp, 'a failure does not stamp');
      assert.strictEqual(r.result.current.polling, false);
    }
    reply = () => json(payload(repo('b')));
    await act(async () => { r.result.current.poll(); });
    await flush();
    assert.strictEqual(r.result.current.error, false);
    assert.deepStrictEqual(r.result.current.data, payload(repo('b')));
    await r.unmount();
  }));

  tally(await test('useCodegraph: refresh sends fresh=1 once; asked mid-poll it rides the one queued poll, and two polls mid-poll queue exactly one', async () => {
    let release: (r: Response) => void = () => {};
    let hold = false;
    dom.onFetch(() => (hold ? new Promise<Response>(res => { release = res; }) : json(payload())));
    const r = await renderHook(() => useCodegraph(), undefined);
    let before = dom.calls.length;
    await act(async () => { r.result.current.refresh(); });
    await flush();
    await act(async () => { r.result.current.poll(); });
    await flush();
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph?fresh=1', '/api/codegraph'], 'only refresh asks the CLI');

    hold = true;
    before = dom.calls.length;
    await act(async () => { r.result.current.poll(); });
    assert.strictEqual(r.result.current.polling, true);
    await act(async () => { r.result.current.refresh(); r.result.current.poll(); });
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph'], 'nothing more goes out while one is in flight');
    hold = false;
    release(json(payload()));
    await flush();
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph', '/api/codegraph?fresh=1'], 'the queued poll is the fresh one, sent once');
    assert.strictEqual(r.result.current.polling, false);

    hold = true;
    before = dom.calls.length;
    await act(async () => { r.result.current.poll(); });
    await act(async () => { r.result.current.poll(); r.result.current.poll(); });
    hold = false;
    release(json(payload()));
    await flush();
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph', '/api/codegraph'], 'two asks mid-poll queue one, not two');
    await r.unmount();
  }));

  tally(await test('useCodegraph: a payload with a run arms one fast re-poll, replaced by each payload and cleared by a quiet one and by unmount', async () => {
    const t = fakeTimeouts();
    try {
      let body = payload(repo('a', { kind: 'sync' }), repo('b'));
      dom.onFetch(() => json(body));
      const before = dom.calls.length;
      const r = await renderHook(() => useCodegraph(), undefined);
      assert.strictEqual(t.live.size, 1, 'a live run arms the fast slot');
      assert.strictEqual([...t.live.values()][0]!.ms, CODEGRAPH_FAST_POLL_MS);
      await act(async () => { r.result.current.poll(); });
      await flush();
      assert.strictEqual(t.live.size, 1, 'a second payload with a run replaces the slot, never stacks it');
      await t.fire();
      assert.deepStrictEqual(statusCalls(before), ['/api/codegraph', '/api/codegraph', '/api/codegraph'], 'the fast re-poll reads from the cache');
      assert.strictEqual(t.live.size, 1, 'the run is still there, so the slot is armed again');
      body = payload(repo('a'), repo('b'));
      await act(async () => { r.result.current.poll(); });
      await flush();
      assert.strictEqual(t.live.size, 0, 'a payload with no run clears the slot');
      body = payload(repo('a', { kind: 'reindex' }));
      await act(async () => { r.result.current.poll(); });
      await flush();
      assert.strictEqual(t.live.size, 1);
      await r.unmount();
      assert.strictEqual(t.live.size, 0, 'unmount clears the slot');
    } finally {
      t.restore();
    }
  }));

  tally(await test('useCodegraph: going hidden drops the timer and the schedule; going visible polls at once and re-arms it', async () => {
    visibility = 'visible';
    dom.onFetch(() => json(payload()));
    const r = await renderHook(() => useCodegraph(), undefined);
    const before = dom.calls.length;
    visibility = 'hidden';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    assert.strictEqual(r.result.current.nextPollAtMs, null);
    assert.strictEqual(dom.intervals(), 0);
    assert.deepStrictEqual(statusCalls(before), [], 'going hidden does not poll');
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph']);
    assert.ok(r.result.current.nextPollAtMs !== null);
    assert.strictEqual(dom.intervals(), 1);
    await r.unmount();
  }));

  tally(await test('useCodegraph: mounted while hidden it still polls once, and arms no timer until the page shows', async () => {
    visibility = 'hidden';
    dom.onFetch(() => json(payload()));
    const before = dom.calls.length;
    const r = await renderHook(() => useCodegraph(), undefined);
    assert.deepStrictEqual(statusCalls(before), ['/api/codegraph']);
    assert.strictEqual(r.result.current.nextPollAtMs, null);
    assert.strictEqual(dom.intervals(), 0);
    await r.unmount();
    visibility = 'visible';
  }));

  // ── useCodegraphRun ─────────────────────────────────────────────────────

  const health = { ok: true, remoteAnswer: false, available: false, enabled: false, tokenRequired: true, writeAccess: 'token' };

  tally(await test('useCodegraphRun: a start posts dirName + kind with the token, marks only its key pending, refuses a second press, and calls onChange', async () => {
    answerTokenStore.set('tok');
    let release: (r: Response) => void = () => {};
    dom.onFetch(url => (url === '/api/health' ? json(health) : new Promise<Response>(res => { release = res; })));
    let changes = 0;
    const r = await renderHook(() => useCodegraphRun(() => { changes++; }), undefined);
    assert.strictEqual(r.result.current.tokenRequired, true);
    assert.strictEqual(r.result.current.writeAccess, 'token');
    assert.strictEqual(r.result.current.pendingKey, null);
    const before = dom.calls.length;
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = r.result.current.run('-r-alpha', 'alpha', 'reindex');
      void r.result.current.run('-r-alpha', 'alpha', 'reindex');
      void r.result.current.runAll([{ dirName: '-r-beta', name: 'beta' }]);
    });
    const posts = runCalls(before);
    assert.strictEqual(posts.length, 1, 'a second press and a Sync all while one start is out send nothing');
    assert.strictEqual(posts[0]!.init?.method, 'POST');
    assert.deepStrictEqual(JSON.parse(String(posts[0]!.init?.body)), { dirName: '-r-alpha', kind: 'reindex' });
    assert.strictEqual((posts[0]!.init?.headers as Record<string, string>).Authorization, 'Bearer tok');
    assert.strictEqual(r.result.current.pendingKey, codegraphRunKey('-r-alpha', 'reindex'));
    assert.strictEqual(codegraphRunKey('-r-alpha', 'reindex'), '-r-alpha:reindex');
    release(json({ started: true }));
    await act(async () => { await first; });
    await flush();
    assert.strictEqual(r.result.current.pendingKey, null);
    assert.strictEqual(r.result.current.note, null);
    assert.strictEqual(changes, 1);
    await r.unmount();
  }));

  tally(await test('useCodegraphRun: each refused or failed start leaves its note and still calls onChange; a start that goes through clears it', async () => {
    answerTokenStore.set('tok');
    let reply: () => Response = () => json({});
    dom.onFetch(url => (url === '/api/health' ? json(health) : reply()));
    let changes = 0;
    const r = await renderHook(() => useCodegraphRun(() => { changes++; }), undefined);
    const cases: [() => Response, string][] = [
      [() => json({ error: 'busy' }, 409), codegraphRunConflictText('gamma')],
      [() => json({ error: 'gone' }, 404), codegraphRunMissingText('gamma')],
      [() => json({ error: 'bad token' }, 403), CODEGRAPH_NEEDS_TOKEN],
      [() => json({ error: 'read-only from this network' }, 403), READ_ONLY_TEXT],
      [() => json({ error: 'not a pinned project' }, 403), codegraphRunFailedText('gamma', 'sync')],
      [() => json({}, 500), codegraphRunFailedText('gamma', 'sync')],
      [() => { throw new Error('offline'); }, codegraphRunFailedText('gamma', 'sync')]
    ];
    for (const [answer, text] of cases) {
      reply = answer;
      await act(async () => { await r.result.current.run('-r-gamma', 'gamma', 'sync'); });
      assert.strictEqual(r.result.current.note, text);
      assert.strictEqual(r.result.current.pendingKey, null);
    }
    assert.strictEqual(changes, cases.length, 'onChange runs after every answer, refusals included');
    reply = () => json({ started: true });
    await act(async () => { await r.result.current.run('-r-gamma', 'gamma', 'sync'); });
    assert.strictEqual(r.result.current.note, null);
    await r.unmount();
  }));

  tally(await test('useCodegraphRun: Sync all behind posts one sync at a time in order and stops at the first start that does not go through', async () => {
    answerTokenStore.set('tok');
    const refuse = new Set<string>();
    dom.onFetch((url, init) => {
      if (url === '/api/health') return json(health);
      const { dirName } = JSON.parse(String(init?.body)) as { dirName: string };
      return refuse.has(dirName) ? json({ error: 'busy' }, 409) : json({ started: true });
    });
    let changes = 0;
    const r = await renderHook(() => useCodegraphRun(() => { changes++; }), undefined);
    const targets = [{ dirName: '-r-a', name: 'a' }, { dirName: '-r-b', name: 'b' }, { dirName: '-r-c', name: 'c' }];
    let before = dom.calls.length;
    await act(async () => { await r.result.current.runAll(targets); });
    assert.deepStrictEqual(runCalls(before).map(c => JSON.parse(String(c.init?.body))),
      targets.map(t => ({ dirName: t.dirName, kind: 'sync' })), 'every target, in order, each a sync');
    assert.strictEqual(r.result.current.note, null);
    assert.strictEqual(changes, 3);

    refuse.add('-r-b');
    before = dom.calls.length;
    await act(async () => { await r.result.current.runAll(targets); });
    assert.deepStrictEqual(runCalls(before).map(c => (JSON.parse(String(c.init?.body)) as { dirName: string }).dirName), ['-r-a', '-r-b'],
      'the refusal stops the walk before c');
    assert.strictEqual(r.result.current.note, codegraphRunConflictText('b'), 'the note is said once, for the target that was refused');
    assert.strictEqual(r.result.current.pendingKey, null);

    before = dom.calls.length;
    await act(async () => { await r.result.current.run('-r-c', 'c', 'sync'); });
    assert.strictEqual(runCalls(before).length, 1, 'the walk released the busy flag');
    await r.unmount();
  }));

  tally(await test('useCodegraphRun: an answer that lands after unmount still calls onChange, so the status poll picks the run up', async () => {
    answerTokenStore.set('tok');
    let release: (r: Response) => void = () => {};
    dom.onFetch(url => (url === '/api/health' ? json(health) : new Promise<Response>(res => { release = res; })));
    let changes = 0;
    const r = await renderHook(() => useCodegraphRun(() => { changes++; }), undefined);
    let out: Promise<void> = Promise.resolve();
    await act(async () => { out = r.result.current.run('-r-d', 'd', 'sync'); });
    const shown = r.result.current;
    await r.unmount();
    release(json({}, 500));
    await out;
    assert.strictEqual(shown.pendingKey, '-r-d:sync');
    assert.strictEqual(changes, 1);
  }));

  await dom.restore();
  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
