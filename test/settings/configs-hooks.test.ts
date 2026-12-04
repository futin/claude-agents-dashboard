/** Claude Configs' data hooks mounted in a browser, with the API answered by a stub: the index read (`useConfigsIndex`) and its `active` gate, the lazy
 * project scope (`useProjectScope`) and file text (`useFileContent`) with their per-refresh caches and what each keeps on screen while a re-read is out
 * or after it fails, and the scope context the rail and the page share (`ConfigsScopeProvider`, `useConfigsScope`, `scopeLabel`). */
import assert from 'node:assert';

import { act, createElement, type ReactNode } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const emptyScope = (extra: Record<string, unknown> = {}) => ({
  scope: 'project', root: '/r', skills: [], agents: [], commands: [], rules: [], hooks: [], memory: [], settings: [], plugins: [], mcpServers: [], ...extra
});
const project = (dirName: string, pinned: boolean) => ({ dirName, name: dirName.slice(1), path: `/r/${dirName.slice(1)}`, pinned });
const index = (tag: string, projects: unknown[] = [], extra: Record<string, unknown> = {}) =>
  ({ generatedAt: tag, global: emptyScope({ scope: 'global' }), projects, ...extra });

export async function run(): Promise<number> {
  console.log('\n=== configs hooks ===\n');
  const dom: Dom = installDom();
  const { useConfigsIndex, useProjectScope, useFileContent } = await import('../../client/src/hooks/useConfigs.js');
  const { ConfigsScopeProvider, useConfigsScope, scopeLabel } = await import('../../client/src/hooks/useConfigsScope.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const flush = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); });
  const urls = (from: number) => dom.calls.slice(from).map(c => c.url);
  /** A fetch that waits for `release`, so a case can look at the state while a read is out. */
  const gate = () => {
    let open: (r: Response | Error) => void = () => {};
    const promise = () => new Promise<Response>((res, rej) => { open = v => (v instanceof Error ? rej(v) : res(v)); });
    return { promise, release: (v: Response | Error) => open(v) };
  };

  // ── useConfigsIndex ─────────────────────────────────────────────────────

  tally(await test('useConfigsIndex: inactive it fetches nothing and reads loading; active it reads /api/configs once and keeps the index', async () => {
    dom.onFetch(() => json(index('one')));
    const before = dom.calls.length;
    const r = await renderHook(({ active }: { active: boolean }) => useConfigsIndex(0, active), { active: false });
    assert.deepStrictEqual(urls(before), []);
    assert.deepStrictEqual(r.result.current, { index: null, loading: true, error: false });
    await r.rerender({ active: true });
    assert.deepStrictEqual(urls(before), ['/api/configs']);
    assert.deepStrictEqual(r.result.current, { index: index('one'), loading: false, error: false });
    await r.unmount();
  }));

  tally(await test('useConfigsIndex: a refresh reads again, keeping the index beside loading; an error-flagged scan or a failed read keeps the last good index', async () => {
    const g = gate();
    let reply: () => Response | Promise<Response> = () => json(index('one'));
    dom.onFetch(() => reply());
    const r = await renderHook(({ key }: { key: number }) => useConfigsIndex(key), { key: 0 });
    reply = g.promise;
    await r.rerender({ key: 1 });
    assert.deepStrictEqual(r.result.current, { index: index('one'), loading: true, error: false }, 'the old index stays while the read is out');
    g.release(json(index('two')));
    await flush();
    assert.deepStrictEqual(r.result.current, { index: index('two'), loading: false, error: false });

    reply = () => json(index('bad', [], { error: true }));
    await r.rerender({ key: 2 });
    assert.deepStrictEqual(r.result.current, { index: index('two'), loading: false, error: true }, 'a failed scan keeps the last good index');
    reply = () => { throw new Error('offline'); };
    await r.rerender({ key: 3 });
    assert.deepStrictEqual(r.result.current, { index: index('two'), loading: false, error: true }, 'a failed read keeps it too');
    await r.unmount();
  }));

  tally(await test('useConfigsIndex: a first read that fails has no index to keep', async () => {
    dom.onFetch(() => json(index('bad', [], { error: true })));
    const a = await renderHook(() => useConfigsIndex(0), undefined);
    assert.deepStrictEqual(a.result.current, { index: null, loading: false, error: true });
    await a.unmount();
  }));

  // ── useProjectScope ─────────────────────────────────────────────────────

  tally(await test('useProjectScope: no dir reads nothing; a dir reads its encoded scope once per refresh key and serves the cache on a revisit', async () => {
    dom.onFetch(url => json(emptyScope({ root: url })));
    const before = dom.calls.length;
    const r = await renderHook(({ dir, key }: { dir: string | null; key: number }) => useProjectScope(dir, key), { dir: null, key: 0 });
    // Read through a function: the null assert below would otherwise narrow `r.result.current` to never for the later reads.
    const root = () => r.result.current?.root;
    assert.strictEqual(r.result.current, null);
    assert.deepStrictEqual(urls(before), []);
    await r.rerender({ dir: '-r/a b', key: 0 });
    assert.deepStrictEqual(urls(before), ['/api/configs/project?dir=-r%2Fa%20b']);
    assert.strictEqual(root(), '/api/configs/project?dir=-r%2Fa%20b');
    await r.rerender({ dir: '-r-c', key: 0 });
    await r.rerender({ dir: '-r/a b', key: 0 });
    assert.strictEqual(urls(before).length, 2, 'the revisit is served from the cache');
    assert.strictEqual(root(), '/api/configs/project?dir=-r%2Fa%20b');
    await r.rerender({ dir: null, key: 0 });
    assert.strictEqual(r.result.current, null);
    await r.unmount();
  }));

  tally(await test('useProjectScope: a refresh shows the last scope until the re-read lands, then the new one', async () => {
    const g = gate();
    let reply: () => Response | Promise<Response> = () => json(emptyScope({ root: 'old' }));
    dom.onFetch(() => reply());
    const r = await renderHook(({ key }: { key: number }) => useProjectScope('-r-a', key), { key: 0 });
    assert.strictEqual(r.result.current?.root, 'old');
    reply = g.promise;
    await r.rerender({ key: 1 });
    assert.strictEqual(r.result.current?.root, 'old', 'the last scope stays while ↻ is out');
    g.release(json(emptyScope({ root: 'new' })));
    await flush();
    assert.strictEqual(r.result.current?.root, 'new');
    await r.unmount();
  }));

  tally(await test('useProjectScope: a non-2xx, an error-flagged body, an unreadable body or a failed fetch reads as an empty scope flagged error', async () => {
    const replies: (() => Response)[] = [
      () => json(emptyScope(), 404),
      () => json(emptyScope({ error: true })),
      () => new Response('not json', { status: 200 }),
      () => { throw new Error('offline'); }
    ];
    for (const [i, reply] of replies.entries()) {
      dom.onFetch(reply);
      const r = await renderHook(() => useProjectScope(`-r-e${i}`, 0), undefined);
      const s = r.result.current;
      assert.strictEqual(s?.error, true, `reply ${i}`);
      assert.deepStrictEqual(s?.skills, []);
      assert.strictEqual(s?.root, '');
      await r.unmount();
    }
  }));

  // ── useFileContent ──────────────────────────────────────────────────────

  tally(await test('useFileContent: no path is empty; a path loads with no text, then shows it; a revisit is served from the cache; back to null clears', async () => {
    const g = gate();
    dom.onFetch(g.promise);
    const before = dom.calls.length;
    const r = await renderHook(({ path }: { path: string | null }) => useFileContent(path), { path: null });
    assert.deepStrictEqual(r.result.current, { file: null, loading: false, error: false });
    await r.rerender({ path: '/c/a b.md' });
    assert.deepStrictEqual(urls(before), ['/api/configs/file?path=%2Fc%2Fa%20b.md']);
    assert.deepStrictEqual(r.result.current, { file: null, loading: true, error: false });
    g.release(json({ path: '/c/a b.md', content: 'A' }));
    await flush();
    assert.deepStrictEqual(r.result.current, { file: { path: '/c/a b.md', content: 'A' }, loading: false, error: false });

    dom.onFetch(() => json({ path: '/c/b.md', content: 'B' }));
    await r.rerender({ path: '/c/b.md' });
    await r.rerender({ path: '/c/a b.md' });
    assert.strictEqual(urls(before).length, 2, 'the revisit is served from the cache');
    assert.deepStrictEqual(r.result.current, { file: { path: '/c/a b.md', content: 'A' }, loading: false, error: false });
    await r.rerender({ path: null });
    assert.deepStrictEqual(r.result.current, { file: null, loading: false, error: false });
    await r.unmount();
  }));

  tally(await test('useFileContent: a refresh of the open path keeps its text beside loading, and a failed refresh keeps it flagged error', async () => {
    const g = gate();
    let reply: () => Response | Promise<Response> = () => json({ path: '/c/x', content: 'v1' });
    dom.onFetch(() => reply());
    const r = await renderHook(({ key }: { key: number }) => useFileContent('/c/x', key), { key: 0 });
    assert.strictEqual(r.result.current.file?.content, 'v1');
    reply = g.promise;
    await r.rerender({ key: 1 });
    assert.deepStrictEqual(r.result.current, { file: { path: '/c/x', content: 'v1' }, loading: true, error: false }, 'no flash while ↻ is out');
    g.release(json({ path: '/c/x', content: 'v2' }));
    await flush();
    assert.strictEqual(r.result.current.file?.content, 'v2');

    reply = () => json({ path: '/c/x', content: '', error: true });
    await r.rerender({ key: 2 });
    assert.deepStrictEqual(r.result.current, { file: { path: '/c/x', content: 'v2' }, loading: false, error: true }, 'an error-flagged reply keeps the text');
    reply = () => { throw new Error('offline'); };
    await r.rerender({ key: 3 });
    assert.deepStrictEqual(r.result.current, { file: { path: '/c/x', content: 'v2' }, loading: false, error: true }, 'a failed fetch keeps it too');
    await r.unmount();
  }));

  tally(await test('useFileContent: a newly opened path that fails has no text to keep, whether the reply is flagged or the fetch throws', async () => {
    dom.onFetch(() => json({ path: '/c/one', content: '1' }));
    const r = await renderHook(({ path }: { path: string }) => useFileContent(path), { path: '/c/one' });
    dom.onFetch(() => json({ path: '/c/two', content: '', error: true }));
    await r.rerender({ path: '/c/two' });
    assert.deepStrictEqual(r.result.current, { file: null, loading: false, error: true });
    dom.onFetch(() => { throw new Error('offline'); });
    await r.rerender({ path: '/c/three' });
    assert.deepStrictEqual(r.result.current, { file: null, loading: false, error: true });
    await r.unmount();
  }));

  // ── ConfigsScopeProvider / useConfigsScope / scopeLabel ─────────────────

  const provider = (active: boolean) => (children: ReactNode) => createElement(ConfigsScopeProvider, { active, children });

  tally(await test('ConfigsScopeProvider: offers the pinned projects only, resolves an unknown persisted scope to global, and sets a pinned one', async () => {
    localStorage.setItem('configs.scope', JSON.stringify('-r-gone'));
    dom.onFetch(() => json(index('one', [project('-r-pin', true), project('-r-recent', false)])));
    const r = await renderHook(() => useConfigsScope(), undefined, provider(true));
    const s = r.result.current;
    assert.deepStrictEqual(s.projects.map(x => x.dirName), ['-r-pin']);
    assert.strictEqual(s.scope, 'global', 'a persisted scope that is not pinned reads as global');
    assert.strictEqual(s.loading, false);
    assert.strictEqual(s.error, false);
    await act(async () => { s.setScope('-r-recent'); });
    assert.strictEqual(r.result.current.scope, 'global', 'a recent-only project is not a scope');
    await act(async () => { r.result.current.setScope('-r-pin'); });
    assert.strictEqual(r.result.current.scope, '-r-pin');
    assert.strictEqual(JSON.parse(localStorage.getItem('configs.scope') ?? 'null'), '-r-pin', 'the pick is persisted');
    await r.unmount();
    localStorage.removeItem('configs.scope');
  }));

  tally(await test('ConfigsScopeProvider: refresh bumps refreshKey and re-reads the index; inactive it reads nothing and offers no projects', async () => {
    dom.onFetch(() => json(index('one', [project('-r-pin', true)])));
    let before = dom.calls.length;
    const r = await renderHook(() => useConfigsScope(), undefined, provider(true));
    assert.strictEqual(r.result.current.refreshKey, 0);
    await act(async () => { r.result.current.refresh(); });
    await flush();
    assert.strictEqual(r.result.current.refreshKey, 1);
    assert.deepStrictEqual(urls(before), ['/api/configs', '/api/configs']);
    await r.unmount();

    before = dom.calls.length;
    const idle = await renderHook(() => useConfigsScope(), undefined, provider(false));
    assert.deepStrictEqual(urls(before), []);
    assert.deepStrictEqual(idle.result.current.projects, []);
    assert.strictEqual(idle.result.current.scope, 'global');
    await idle.unmount();
  }));

  tally(await test('useConfigsScope: outside its provider it throws', async () => {
    const errors: unknown[] = [];
    const onError = (e: Event) => { errors.push(e); e.preventDefault(); };
    dom.window.addEventListener('error', onError as never);
    const quiet = console.error;
    console.error = () => {};
    let thrown: unknown = null;
    try {
      await renderHook(() => useConfigsScope(), undefined);
    } catch (e) {
      thrown = e;
    } finally {
      console.error = quiet;
      dom.window.removeEventListener('error', onError as never);
    }
    assert.match(String((thrown as Error | null)?.message ?? (errors[0] as { error?: Error } | undefined)?.error?.message), /outside ConfigsScopeProvider/);
  }));

  tally(await test('scopeLabel: global is ~/.claude; a pinned dir reads its name and path; an unknown dir reads as itself', () => {
    const projects = [project('-r-pin', true)] as never;
    assert.deepStrictEqual(scopeLabel('global', projects), { name: 'Global', path: '~/.claude' });
    assert.deepStrictEqual(scopeLabel('-r-pin', projects), { name: 'r-pin', path: '/r/r-pin' });
    assert.deepStrictEqual(scopeLabel('-r-x', projects), { name: '-r-x', path: '-r-x' });
  }));

  await dom.restore();
  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
