/** `useSessionChat` mounted in a browser, with `/api/sessions/:id/chat` answered by a stub routed on its cursor: a `reset` poll re-tails, an append over
 * the cap at the tail re-tails instead of concatenating, a re-tail clears a "load older" spinner it strands, and that stranded page, landing late, leaves
 * a newer spinner alone. A non-2xx answer is a failed request on all three cursors, whatever its JSON body holds. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

type Msg = { uuid: string };
type Page = { id: string; messages: Msg[]; cursor: number; headOffset: number; hasMore: boolean; reset?: boolean; links?: Record<string, string> };

const msgs = (prefix: string, n: number): Msg[] => Array.from({ length: n }, (_, i) => ({ uuid: `${prefix}${i}` }));
const page = (messages: Msg[], cursor: number, headOffset = 0): Page => ({ id: 's', messages, cursor, headOffset, hasMore: headOffset > 0 });
const uuids = (m: unknown[]): string[] => (m as Msg[]).map(x => x.uuid);

/** A promise and the function that resolves it, for a page a case holds back until it says so. */
function held<T>(): { promise: Promise<T>; release: (v: T) => void } {
  let release: (v: T) => void = () => {};
  const promise = new Promise<T>(res => { release = res; });
  return { promise, release };
}

export async function run(): Promise<number> {
  console.log('\n=== session chat hook ===\n');
  const dom: Dom = installDom();
  const { useSessionChat } = await import('../../client/src/hooks/useSessionChat.js');
  const { CHAT_KEEP_MAX } = await import('../../client/src/lib/chatPaging.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Tail (no cursor), poll (`after=`) and older (`before=`) answers, each swappable mid-case. */
  const routes = (r: { tail: () => unknown; poll?: () => unknown; older?: () => unknown }) => {
    dom.onFetch(url => (url.includes('after=') ? r.poll!() : url.includes('before=') ? r.older!() : r.tail()));
    return r;
  };
  const tails = () => dom.calls.filter(c => c.url.startsWith('/api/sessions/s/chat') && !c.url.includes('=')).length;

  tally(await test('useSessionChat: a poll answering reset re-tails, and the new tail replaces the messages', async () => {
    dom.calls.length = 0;
    const r = routes({ tail: () => page(msgs('a', 2), 10), poll: () => ({ ...page([], 0), reset: true }) });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['a0', 'a1']);
    assert.strictEqual(tails(), 1);

    r.tail = () => page(msgs('b', 1), 4);
    await dom.tick();
    assert.strictEqual(dom.calls.find(c => c.url.includes('after='))?.url, '/api/sessions/s/chat?after=10');
    assert.strictEqual(tails(), 2, 'the reset poll fetched the tail again');
    assert.deepStrictEqual(uuids(h.result.current.messages), ['b0']);
    await h.unmount();
  }));

  tally(await test('useSessionChat: an append that passes the cap while following the tail re-tails; scrolled up it concatenates', async () => {
    for (const following of [true, false]) {
      dom.calls.length = 0;
      const r = routes({ tail: () => page(msgs('a', CHAT_KEEP_MAX), 10), poll: () => page(msgs('n', 1), 11) });
      const h = await renderHook(() => useSessionChat('s', { followingTail: () => following }), undefined);
      assert.strictEqual(h.result.current.messages.length, CHAT_KEEP_MAX);
      r.tail = () => page(msgs('t', 3), 11);
      await dom.tick();
      if (following) {
        assert.strictEqual(tails(), 2, 'over the cap at the tail re-tails');
        assert.deepStrictEqual(uuids(h.result.current.messages), ['t0', 't1', 't2']);
      } else {
        assert.strictEqual(tails(), 1, 'a reader scrolled up is never re-tailed under');
        assert.strictEqual(h.result.current.messages.length, CHAT_KEEP_MAX + 1);
        assert.strictEqual(uuids(h.result.current.messages).at(-1), 'n0');
      }
      await h.unmount();
    }
  }));

  tally(await test('useSessionChat: a re-tail clears the spinner of a "load older" it stranded, and that page is dropped when it lands', async () => {
    const older = held<Page>();
    const r = routes({ tail: () => page(msgs('a', 2), 10, 50), poll: () => ({ ...page([], 0), reset: true }), older: () => older.promise });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    let stranded: Promise<boolean> | undefined;
    await act(async () => { stranded = h.result.current.loadOlder(); });
    assert.strictEqual(h.result.current.loadingOlder, true);

    r.tail = () => page(msgs('b', 1), 4, 0);
    await dom.tick();
    assert.deepStrictEqual(uuids(h.result.current.messages), ['b0']);
    assert.strictEqual(h.result.current.loadingOlder, false, 'the re-tail cleared the stranded spinner');

    await act(async () => { older.release(page(msgs('old', 2), 50, 0)); });
    assert.strictEqual(await stranded, false);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['b0'], 'the stranded page is not prepended');
    await h.unmount();
  }));

  tally(await test('useSessionChat: a stale older page landing during a newer "load older" leaves the newer spinner on', async () => {
    const first = held<Page>();
    const second = held<Page>();
    let olderAsks = 0;
    const r = routes({
      tail: () => page(msgs('a', 2), 10, 50), poll: () => ({ ...page([], 0), reset: true }),
      older: () => (++olderAsks === 1 ? first.promise : second.promise)
    });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    let stale: Promise<boolean> | undefined;
    await act(async () => { stale = h.result.current.loadOlder(); });

    r.tail = () => page(msgs('b', 1), 30, 30);
    await dom.tick();
    let fresh: Promise<boolean> | undefined;
    await act(async () => { fresh = h.result.current.loadOlder(); });
    assert.strictEqual(olderAsks, 2);
    assert.strictEqual(h.result.current.loadingOlder, true);

    await act(async () => { first.release(page(msgs('old', 2), 50, 0)); });
    assert.strictEqual(await stale, false);
    assert.strictEqual(h.result.current.loadingOlder, true, 'the stale page left the newer spinner alone');

    await act(async () => { second.release(page(msgs('p', 1), 30, 0)); });
    assert.strictEqual(await fresh, true);
    assert.strictEqual(h.result.current.loadingOlder, false);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['p0', 'b0']);
    await h.unmount();
  }));

  tally(await test('useSessionChat: a non-2xx tail whose JSON body has no messages is an error, and the next tick re-tails', async () => {
    dom.calls.length = 0;
    const r = routes({ tail: () => json({}, 404) });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    assert.strictEqual(h.result.current.error, true);
    assert.strictEqual(h.result.current.loading, false);
    assert.deepStrictEqual(h.result.current.messages, []);

    r.tail = () => page(msgs('a', 2), 10);
    await dom.tick();
    assert.strictEqual(tails(), 2, 'the tick retried the tail');
    assert.strictEqual(h.result.current.error, false);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['a0', 'a1']);
    await h.unmount();
  }));

  tally(await test('useSessionChat: a non-2xx poll keeps the messages and the cursor for the next tick', async () => {
    dom.calls.length = 0;
    const r = routes({ tail: () => page(msgs('a', 2), 10), poll: () => json({}, 500) });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    await dom.tick();
    assert.deepStrictEqual(uuids(h.result.current.messages), ['a0', 'a1']);

    r.poll = () => page(msgs('n', 1), 11);
    await dom.tick();
    assert.deepStrictEqual(dom.calls.filter(c => c.url.includes('after=')).map(c => c.url.split('?')[1]), ['after=10', 'after=10']);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['a0', 'a1', 'n0']);
    await h.unmount();
  }));

  tally(await test('useSessionChat: a non-2xx "load older" prepends nothing, clears its spinner and can be asked again', async () => {
    const r = routes({ tail: () => page(msgs('a', 1), 10, 50), poll: () => page([], 10), older: () => json({}, 500) });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    let landed: boolean | undefined;
    await act(async () => { landed = await h.result.current.loadOlder(); });
    assert.strictEqual(landed, false);
    assert.strictEqual(h.result.current.loadingOlder, false);
    assert.strictEqual(h.result.current.hasMore, true, 'the history above is still offered');

    r.older = () => page(msgs('old', 1), 50, 0);
    await act(async () => { landed = await h.result.current.loadOlder(); });
    assert.strictEqual(landed, true);
    assert.deepStrictEqual(uuids(h.result.current.messages), ['old0', 'a0']);
    await h.unmount();
  }));

  tally(await test('useSessionChat: the link maps of every page are kept, across a re-tail too', async () => {
    const linked = (pg: Page, key: string): Page => ({ ...pg, links: { [key]: `id-${key}` } });
    const r = routes({
      tail: () => linked(page(msgs('a', 1), 10, 50), 'tail'), poll: () => linked(page(msgs('n', 1), 11), 'poll'),
      older: () => linked(page(msgs('old', 1), 50, 0), 'older')
    });
    const h = await renderHook(() => useSessionChat('s'), undefined);
    assert.deepStrictEqual(h.result.current.links, { tail: 'id-tail' });
    await dom.tick();
    await act(async () => { await h.result.current.loadOlder(); });
    assert.deepStrictEqual(h.result.current.links, { tail: 'id-tail', poll: 'id-poll', older: 'id-older' });

    r.poll = () => ({ ...page([], 0), reset: true });
    r.tail = () => page(msgs('b', 1), 4);
    await dom.tick();
    assert.deepStrictEqual(uuids(h.result.current.messages), ['b0'], 're-tailed');
    assert.deepStrictEqual(h.result.current.links, { tail: 'id-tail', poll: 'id-poll', older: 'id-older' });
    await h.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
