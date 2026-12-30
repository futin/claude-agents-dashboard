/** `usePins` mounted in a browser, with `/api/pins` answered by a stub: the one read on mount, a pin write and each reply it can get back, and a reorder —
 * the rows taking the new order before the request, then what each reply leaves on screen: the fresh list, a rollback, a 409's re-read, a saved-but-unlisted
 * write. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const row = (dirName: string) => ({ dirName, name: dirName.slice(1), path: `/p/${dirName.slice(1)}`, lastActiveMs: null, live: true });
const list = (...dirs: string[]) => ({ pinned: dirs.map(row), recent: [], older: [], home: '/h' });
const order = (pins: { pinned: { dirName: string }[] } | null) => pins?.pinned.map(r => r.dirName) ?? null;

export async function run(): Promise<number> {
  console.log('\n=== pins hook ===\n');
  const dom: Dom = installDom();
  const { usePins } = await import('../../client/src/hooks/usePins.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { TOKEN_TEXT, SAVED_NO_LIST_TEXT, NETWORK_TEXT, NOT_ON_DISK_TEXT, RELOADED_TEXT } = await import('../../client/src/lib/pinWrite.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const bodyOf = (i = -1) => JSON.parse(String(dom.calls.at(i)!.init?.body)) as Record<string, unknown>;
  const auth = (i = -1) => (dom.calls.at(i)!.init?.headers as Record<string, string> | undefined)?.Authorization;

  /** GET answers `read()`, POST answers `write()`; both swappable mid-case. */
  const routes = (read: () => unknown, write: () => unknown = () => json({})) => {
    const r = { read, write };
    dom.onFetch((_url, init) => (init?.method === 'POST' ? r.write() : r.read()));
    return r;
  };

  tally(await test('usePins: reads /api/pins once on mount; a list sets pins, a reply without one or a failed read leaves null', async () => {
    dom.calls.length = 0;
    routes(() => list('-a', '-b'));
    const r = await renderHook(() => usePins(), undefined);
    assert.deepStrictEqual(dom.calls.map(c => c.url), ['/api/pins']);
    assert.ok(dom.calls[0]!.init?.signal, 'the read is bounded');
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b']);
    assert.strictEqual(r.result.current.busy, null);
    await r.unmount();

    for (const read of [() => ({ pinned: 'no' }), () => { throw new Error('offline'); }, () => new Response('<html>', { status: 200 })]) {
      routes(read);
      const q = await renderHook(() => usePins(), undefined);
      assert.strictEqual(q.result.current.pins, null);
      await q.unmount();
    }
  }));

  tally(await test('usePins: setPin posts dirName + pinned with the token, is busy on that dirName while out, and takes the reply as the new list', async () => {
    answerTokenStore.set('tok');
    const rt = routes(() => list('-a'));
    const r = await renderHook(() => usePins(), undefined);
    let release: (res: Response) => void = () => {};
    rt.write = () => new Promise<Response>(res => { release = res; });
    let out: Promise<unknown> = Promise.resolve(null);
    await act(async () => { out = r.result.current.setPin('-b', true); });
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/pins');
    assert.deepStrictEqual(bodyOf(), { dirName: '-b', pinned: true });
    assert.strictEqual(auth(), 'Bearer tok');
    assert.strictEqual(r.result.current.busy, '-b');
    release(json(list('-a', '-b')));
    let change: unknown;
    await act(async () => { change = await out; });
    assert.deepStrictEqual(change, { stands: true, text: null });
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b']);
    assert.strictEqual(r.result.current.busy, null);
    await r.unmount();
  }));

  tally(await test('usePins: each refused or unlisted setPin returns its text and whether the change stands, keeps the rows and clears busy', async () => {
    const rt = routes(() => list('-a'));
    const r = await renderHook(() => usePins(), undefined);
    const cases: [() => unknown, string, boolean][] = [
      [() => json({ ok: true }), SAVED_NO_LIST_TEXT, true],
      [() => { throw new Error('offline'); }, NETWORK_TEXT, false],
      [() => json({ error: 'bad token' }, 403), TOKEN_TEXT, false],
      [() => json({ error: 'read-only from this network' }, 403), READ_ONLY_TEXT, false],
      [() => json({ error: 'pins file unreadable' }, 500), 'pins file unreadable', false],
      [() => json({ error: 'list failed', saved: true }, 500), 'list failed', true],
      [() => json(null, 500), 'Failed (500).', false]
    ];
    for (const [write, want, stands] of cases) {
      rt.write = write;
      let change: unknown;
      await act(async () => { change = await r.result.current.setPin('-a', false); });
      assert.deepStrictEqual(change, { stands, text: want });
      assert.deepStrictEqual(order(r.result.current.pins), ['-a'], `${want}: the rows stay`);
      assert.strictEqual(r.result.current.busy, null);
    }
    await r.unmount();
  }));

  tally(await test('usePins: a pin and a reorder answered persisted: false take the reply\'s rows and return the not-on-disk text (#1012)', async () => {
    const rt = routes(() => list('-a'));
    const r = await renderHook(() => usePins(), undefined);
    rt.write = () => json({ ...list('-a', '-b'), persisted: false });
    let out: unknown;
    await act(async () => { out = await r.result.current.setPin('-b', true); });
    assert.deepStrictEqual(out, { stands: true, text: NOT_ON_DISK_TEXT });
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b']);
    rt.write = () => json({ ...list('-b', '-a'), persisted: false });
    await act(async () => { out = await r.result.current.reorder(['-b', '-a']); });
    assert.strictEqual(out, NOT_ON_DISK_TEXT);
    assert.deepStrictEqual(order(r.result.current.pins), ['-b', '-a']);
    await r.unmount();
  }));

  tally(await test('usePins: reorder shows the new order before the request answers, is busy as order, and takes the fresh reply', async () => {
    const rt = routes(() => list('-a', '-b', '-c'));
    const r = await renderHook(() => usePins(), undefined);
    let release: (res: Response) => void = () => {};
    rt.write = () => new Promise<Response>(res => { release = res; });
    let out: Promise<string | null> = Promise.resolve(null);
    await act(async () => { out = r.result.current.reorder(['-c', '-a', '-b']); });
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/pins/order');
    assert.deepStrictEqual(bodyOf(), { order: ['-c', '-a', '-b'] });
    assert.deepStrictEqual(order(r.result.current.pins), ['-c', '-a', '-b'], 'the rows move before the reply');
    assert.strictEqual(r.result.current.busy, 'order');
    release(json(list('-c', '-b', '-a')));
    let text: string | null = 'unset';
    await act(async () => { text = await out; });
    assert.strictEqual(text, null);
    assert.deepStrictEqual(order(r.result.current.pins), ['-c', '-b', '-a'], 'the stored order wins');
    assert.strictEqual(r.result.current.busy, null);
    await r.unmount();
  }));

  tally(await test('usePins: a refused reorder rolls back; a saved-but-unlisted one keeps the new order; a 409 re-reads, and rolls back when that fails', async () => {
    const rt = routes(() => list('-a', '-b'));
    const r = await renderHook(() => usePins(), undefined);
    const reorder = async (o: string[]) => {
      let text: string | null = null;
      await act(async () => { text = await r.result.current.reorder(o); });
      return text;
    };

    rt.write = () => json({ error: 'bad token' }, 403);
    assert.strictEqual(await reorder(['-b', '-a']), TOKEN_TEXT);
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b'], 'a refusal puts the rows back');

    rt.write = () => json({ ok: true });
    assert.strictEqual(await reorder(['-b', '-a']), SAVED_NO_LIST_TEXT);
    assert.deepStrictEqual(order(r.result.current.pins), ['-b', '-a'], 'a stored write keeps the moved rows');

    rt.write = () => json({ error: 'stale' }, 409);
    rt.read = () => list('-a', '-b', '-z');
    const reads = dom.calls.filter(c => c.url === '/api/pins' && !c.init?.method).length;
    assert.strictEqual(await reorder(['-a', '-b']), RELOADED_TEXT);
    assert.strictEqual(dom.calls.filter(c => c.url === '/api/pins' && !c.init?.method).length, reads + 1, 'a 409 re-reads the list once');
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b', '-z']);

    rt.read = () => json({}, 500);
    assert.strictEqual(await reorder(['-z', '-a', '-b']), NETWORK_TEXT);
    assert.deepStrictEqual(order(r.result.current.pins), ['-a', '-b', '-z'], 'a failed re-read rolls back to the rows before the drag');
    assert.strictEqual(r.result.current.busy, null);
    await r.unmount();
  }));

  tally(await test('usePins: a reorder before the list loaded posts the order and leaves pins null until a reply carries one', async () => {
    const rt = routes(() => { throw new Error('offline'); });
    const r = await renderHook(() => usePins(), undefined);
    rt.write = () => json({ error: 'nope' }, 500);
    let text: string | null = null;
    await act(async () => { text = await r.result.current.reorder(['-a']); });
    assert.strictEqual(text, 'nope');
    assert.strictEqual(r.result.current.pins, null);
    await r.unmount();
  }));

  tally(await test('usePins: a 500, a body without pinned and a throw each give pins null and failed; reload clears failed at once and a good answer brings the list', async () => {
    const bad: Array<[string, () => unknown]> = [
      ['500', () => json({ error: 'pins read failed' }, 500)], ['a 500 carrying a list', () => json(list('-x'), 500)],
      ['no pinned', () => json({})], ['throw', () => { throw new Error('offline'); }],
    ];
    for (const [what, read] of bad) {
      const rt = routes(read);
      const r = await renderHook(() => usePins(), undefined);
      assert.deepStrictEqual([r.result.current.pins, r.result.current.failed], [null, true], what);
      let release: (v: unknown) => void = () => {};
      rt.read = () => new Promise(res => { release = res; });
      await act(async () => { r.result.current.reload(); });
      assert.strictEqual(r.result.current.failed, false, `${what}: loading again`);
      await act(async () => { release(list('-a')); await new Promise(res => setImmediate(res)); });
      assert.deepStrictEqual([order(r.result.current.pins), r.result.current.failed], [['-a'], false], what);
      await r.unmount();
    }
  }));

  tally(await test('usePins: a list that arrives from a write clears failed; a refused write does not', async () => {
    const rt = routes(() => { throw new Error('offline'); }, () => json({ error: 'nope' }, 500));
    const r = await renderHook(() => usePins(), undefined);
    await act(async () => { await r.result.current.setPin('-a', true); });
    await act(async () => { await r.result.current.reorder(['-a']); });
    assert.strictEqual(r.result.current.failed, true);
    rt.write = () => json(list('-a'));
    await act(async () => { await r.result.current.setPin('-a', true); });
    assert.deepStrictEqual([order(r.result.current.pins), r.result.current.failed], [['-a'], false]);
    await r.unmount();

    const q = await renderHook(() => usePins(), undefined);
    assert.strictEqual(q.result.current.failed, true);
    await act(async () => { await q.result.current.reorder(['-a']); });
    assert.deepStrictEqual([order(q.result.current.pins), q.result.current.failed], [['-a'], false], 'a reorder answered with a list too');
    await q.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
