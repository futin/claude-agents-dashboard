/** Management › Git's hooks mounted in a browser, with the API answered by a stub: the stats poll (`useGitStats`), the Sync menu's quick Pull and Push
 * (`useGitQuick`), the Sync button (`useGitSync`), and the two hooks it stands on, `useSpawn` and the health poll `useRemoteAnswer`. What each sends, each
 * answer and refusal it reads back, the presses it refuses, and what a later sessions payload does to a remembered sync run. */
import assert from 'node:assert';

import { act, createElement, type ReactNode } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const okRepo = (name: string, extra: Record<string, unknown> = {}) =>
  ({ state: 'ok', name, dirName: `-r-${name}`, toplevel: `/r/${name}`, hasOrigin: true, ...extra }) as never;

const sessions = (rows: Record<string, unknown>[], launching: Record<string, unknown>[] = []) => ({ sessions: rows, launching }) as never;

export async function run(): Promise<number> {
  console.log('\n=== git hooks ===\n');
  const dom: Dom = installDom();
  const { useGitQuick } = await import('../../client/src/hooks/useGitQuick.js');
  const { useGitStats } = await import('../../client/src/hooks/useGitStats.js');
  const { useGitSync } = await import('../../client/src/hooks/useGitSync.js');
  const { useSpawn } = await import('../../client/src/hooks/useSpawn.js');
  const { useRemoteAnswer } = await import('../../client/src/hooks/useRemoteAnswer.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  const { NETWORK_TEXT } = await import('../../client/src/lib/postWrite.js');
  const { UNREADABLE_LAUNCH_REPLY } = await import('../../client/src/lib/spawnResponse.js');
  const { SYNC_NEEDS_TOKEN, GIT_SYNC_PROMPT, syncPhase } = await import('../../client/src/lib/gitSync.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const flush = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); });
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const show = async (to: 'visible' | 'hidden') => {
    visibility = to;
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event); });
    await flush();
  };
  const bodyOf = (i = -1) => JSON.parse(String(dom.calls.at(i)!.init?.body)) as Record<string, unknown>;
  const auth = (i = -1) => (dom.calls.at(i)!.init?.headers as Record<string, string>).Authorization;
  const readOnly403 = () => json({ error: 'read-only from this network' }, 403);

  // ── useGitQuick ─────────────────────────────────────────────────────────

  tally(await test('useGitQuick: a press posts dirName + op with the token, shows the op while out, refuses a second press, then notes the result and calls onDone', async () => {
    answerTokenStore.set('tok');
    let release: (r: Response) => void = () => {};
    dom.onFetch(() => new Promise<Response>(res => { release = res; }));
    let done = 0;
    const r = await renderHook(() => useGitQuick(true, 'token', () => { done++; }), undefined);
    assert.strictEqual(r.result.current.tokenStored, true);
    const repo = okRepo('alpha');
    const before = dom.calls.length;
    await act(async () => { r.result.current.run(repo, 'pull'); r.result.current.run(repo, 'pull'); });
    assert.strictEqual(dom.calls.length, before + 1, 'a double press sends once');
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/git-quick');
    assert.deepStrictEqual(bodyOf(), { dirName: '-r-alpha', op: 'pull' });
    assert.strictEqual(auth(), 'Bearer tok');
    assert.strictEqual(r.result.current.runningFor(repo), 'pull');
    assert.strictEqual(r.result.current.runningFor({ state: 'error', toplevel: '/r/alpha' } as never), null, 'a repo that is not ok never reads as running');

    release(json({ op: 'pull', repo: 'alpha', parts: [], refusal: 'nothing', detail: null, timedOut: false }));
    await flush();
    assert.strictEqual(r.result.current.runningFor(repo), null);
    assert.deepStrictEqual({ text: r.result.current.note?.text, tone: r.result.current.note?.tone }, { text: 'alpha: nothing to pull.', tone: 'warn' });
    assert.strictEqual(typeof r.result.current.note?.atMs, 'number');
    assert.strictEqual(done, 1);
    await act(async () => { r.result.current.clearNote(); });
    assert.strictEqual(r.result.current.note, null);
    await r.unmount();
  }));

  tally(await test('useGitQuick: a 409 carrying parts is a result line; a token 403, a read-only 403, a 500 and a network failure each read as their failure line', async () => {
    answerTokenStore.set('tok');
    let reply: () => Response = () => json({});
    dom.onFetch(() => reply());
    let done = 0;
    const r = await renderHook(() => useGitQuick(false, 'open', () => { done++; }), undefined);
    const repo = okRepo('beta');
    const cases: [() => Response, string][] = [
      [() => json({ op: 'push', repo: 'beta', parts: [], refusal: 'busy', detail: null, timedOut: false }, 409),
        'beta: another pull or push is running on this repo — try again in a moment.'],
      [() => json({ error: 'bad token' }, 403), 'beta: the server refused the Answer token — set it under Settings › Local › Connection.'],
      [readOnly403, `beta: ${READ_ONLY_TEXT}`],
      [() => json({ parts: 'no' }, 200), 'beta: the request failed.'],
      [() => json({}, 500), 'beta: the request failed.'],
      [() => { throw new Error('offline'); }, 'beta: the request failed.']
    ];
    for (const [answer, text] of cases) {
      reply = answer;
      await act(async () => { r.result.current.run(repo, 'push'); });
      await flush();
      assert.strictEqual(r.result.current.note?.text, text);
    }
    assert.strictEqual(done, cases.length, 'onDone runs after every answer, failures included');
    await r.unmount();
  }));

  tally(await test('useGitQuick: refuses on a read-only network and while a token the server wants is not stored', async () => {
    answerTokenStore.set('');
    dom.onFetch(() => json({}));
    const before = dom.calls.length;
    const none = await renderHook(() => useGitQuick(false, 'none', () => {}), undefined);
    await act(async () => { none.result.current.run(okRepo('c'), 'pull'); });
    const missing = await renderHook(() => useGitQuick(true, 'token', () => {}), undefined);
    assert.strictEqual(missing.result.current.tokenStored, false);
    await act(async () => { missing.result.current.run(okRepo('c'), 'pull'); });
    assert.strictEqual(dom.calls.length, before);
    await none.unmount();
    await missing.unmount();
  }));

  // ── useGitStats ─────────────────────────────────────────────────────────

  tally(await test('useGitStats: the first poll takes the stale read, then polls fresh at once; the fresh answer stamps the clocks and arms the timer', async () => {
    const generatedAt = Date.now() - 1000;
    dom.onFetch(url => (url === '/api/git-stats?stale=ok' ? json({ repos: [{ n: 1 }], stale: true, generatedAt: 0 }) : json({ repos: [{ n: 2 }], stale: false, generatedAt })));
    const before = dom.calls.length;
    const r = await renderHook(() => useGitStats(), undefined);
    assert.deepStrictEqual(dom.calls.slice(before).map(c => c.url), ['/api/git-stats?stale=ok', '/api/git-stats']);
    const s = r.result.current;
    assert.deepStrictEqual(s.data, { repos: [{ n: 2 }], stale: false, generatedAt });
    assert.strictEqual(s.error, false);
    assert.strictEqual(s.polling, false);
    assert.ok(s.updatedAt !== null && s.updatedAt >= generatedAt + 1000, 'the arrival time, not the read\'s');
    assert.ok(!('skewMs' in s));
    assert.ok(s.nextPollAtMs !== null && s.nextPollAtMs > Date.now());
    assert.strictEqual(dom.intervals(), 1);
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0, 'unmount drops the timer');
  }));

  tally(await test('useGitStats: a 500, a body without repos, or a throw is an error that keeps the last data; refresh mid-poll queues one more; hidden drops the timer', async () => {
    let reply: () => Response | Promise<Response> = () => json({ repos: [], stale: false, generatedAt: Date.now() });
    dom.onFetch(() => reply());
    const r = await renderHook(() => useGitStats(), undefined);
    assert.deepStrictEqual(r.result.current.data?.repos, []);
    for (const bad of [() => json({}, 500), () => json({ repos: 'x' }), (): Response => { throw new Error('offline'); }]) {
      reply = bad;
      await act(async () => { r.result.current.refresh(); });
      await flush();
      assert.strictEqual(r.result.current.error, true);
      assert.deepStrictEqual(r.result.current.data?.repos, [], 'the last good payload stays');
    }

    let release: (r: Response) => void = () => {};
    reply = () => new Promise<Response>(res => { release = res; });
    const before = dom.calls.length;
    await act(async () => { r.result.current.refresh(); });
    assert.strictEqual(r.result.current.polling, true);
    await act(async () => { r.result.current.refresh(); r.result.current.refresh(); });
    assert.strictEqual(dom.calls.length, before + 1, 'asked mid-poll, nothing goes out yet');
    reply = () => json({ repos: [{ n: 3 }], stale: false, generatedAt: Date.now() });
    release(json({ repos: [{ n: 2 }], stale: false, generatedAt: Date.now() }));
    await flush();
    assert.strictEqual(dom.calls.length, before + 2, 'exactly one queued poll runs after it');
    assert.deepStrictEqual(dom.calls.slice(before).map(c => c.url), ['/api/git-stats?fresh=1', '/api/git-stats?fresh=1'], 'case 23: refresh() and the poll it queued ask fresh');
    assert.deepStrictEqual(r.result.current.data?.repos, [{ n: 3 }]);
    assert.strictEqual(r.result.current.error, false);
    assert.strictEqual(r.result.current.polling, false);

    visibility = 'hidden';
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event); });
    assert.strictEqual(r.result.current.nextPollAtMs, null);
    assert.strictEqual(dom.intervals(), 0);
    visibility = 'visible';
    const n = dom.calls.length;
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange') as unknown as Event); });
    await flush();
    assert.strictEqual(dom.calls.length, n + 1, 'going visible polls at once');
    assert.strictEqual(dom.intervals(), 1);
    await dom.tick();
    assert.strictEqual(dom.calls.length, n + 2, 'the timer polls');
    assert.deepStrictEqual(dom.calls.slice(n).map(c => c.url), ['/api/git-stats', '/api/git-stats'], 'case 23: the visibility and timer polls do not ask fresh');
    await r.unmount();
  }));

  // ── useSpawn ────────────────────────────────────────────────────────────

  tally(await test('useGitStats: a refresh while the queued poll is out waits for it — never two requests at once, and polling holds until the last answer', async () => {
    const waiting: ((r: Response) => void)[] = [];
    let held = false;
    let most = 0;
    dom.onFetch(() => (held ? new Promise<Response>(res => { waiting.push(res); most = Math.max(most, waiting.length); }) : json({ repos: [], generatedAt: 1 })));
    const r = await renderHook(() => useGitStats(), undefined);
    held = true;
    const before = dom.calls.length;
    const refresh = () => act(async () => { r.result.current.refresh(); });
    const answer = async () => { waiting.shift()!(json({ repos: [], generatedAt: 1 })); await flush(); };
    await refresh();
    await refresh();
    await answer();
    assert.strictEqual(dom.calls.length, before + 2, 'the queued poll went out');
    await refresh();
    assert.strictEqual(waiting.length, 1);
    assert.strictEqual(r.result.current.polling, true);
    await answer();
    assert.strictEqual(r.result.current.polling, true, 'the third poll is out');
    await answer();
    assert.strictEqual(r.result.current.polling, false);
    assert.strictEqual(most, 1, 'never two requests out');
    assert.deepStrictEqual(dom.calls.slice(before).map(c => c.url), Array(3).fill('/api/git-stats?fresh=1'));
    await r.unmount();
  }));

  tally(await test('useSpawn: a 200 resolves the parsed answer; an unreadable 200, a 400, a network failure, a token and a read-only 403 each set their flag or text', async () => {
    answerTokenStore.set('tok');
    let reply: () => Response = () => json({ surface: 'dashboard', sessionId: 's1' });
    dom.onFetch(() => reply());
    const r = await renderHook(() => useSpawn(), undefined);
    const req = { project: '-r-a', prompt: 'hi' } as never;
    let out: unknown;
    await act(async () => { out = await r.result.current.launch(req); });
    assert.deepStrictEqual(out, { surface: 'dashboard', sessionId: 's1' });
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/spawn');
    assert.deepStrictEqual(bodyOf(), { project: '-r-a', prompt: 'hi' });
    assert.strictEqual(auth(), 'Bearer tok');
    assert.deepStrictEqual({ e: r.result.current.error, t: r.result.current.needsToken, ro: r.result.current.readOnly, p: r.result.current.pending },
      { e: null, t: false, ro: false, p: false });

    const cases: [() => Response, { e: string | null; t: boolean; ro: boolean }][] = [
      [() => json({ surface: 'nope' }), { e: UNREADABLE_LAUNCH_REPLY, t: false, ro: false }],
      [() => json({ error: 'unknown project' }, 400), { e: 'unknown project', t: false, ro: false }],
      [() => json({}, 502), { e: 'Launch failed (502).', t: false, ro: false }],
      [() => json({ error: 'bad token' }, 403), { e: null, t: true, ro: false }],
      [readOnly403, { e: READ_ONLY_TEXT, t: false, ro: true }],
      [() => { throw new Error('offline'); }, { e: NETWORK_TEXT, t: false, ro: true }]
    ];
    for (const [answer, want] of cases) {
      reply = answer;
      await act(async () => { out = await r.result.current.launch(req); });
      assert.strictEqual(out, null);
      assert.deepStrictEqual({ e: r.result.current.error, t: r.result.current.needsToken, ro: r.result.current.readOnly }, want);
    }
    await act(async () => { r.result.current.clearError(); });
    assert.strictEqual(r.result.current.error, null);
    await act(async () => { r.result.current.setToken('new'); });
    assert.strictEqual(answerTokenStore.get(), 'new');
    await r.unmount();
  }));

  tally(await test('useSpawn: a launch while one is out resolves null and sends nothing', async () => {
    let release: (r: Response) => void = () => {};
    dom.onFetch(() => new Promise<Response>(res => { release = res; }));
    const r = await renderHook(() => useSpawn(), undefined);
    let first: Promise<unknown> = Promise.resolve();
    await act(async () => { first = r.result.current.launch({} as never); });
    assert.strictEqual(r.result.current.pending, true);
    const before = dom.calls.length;
    let second: Promise<unknown> = Promise.resolve('unset');
    await act(async () => { second = r.result.current.launch({} as never); });
    // Raced against a macrotask, so a launch that wrongly went out (and so never answers) fails here instead of hanging the suite.
    assert.strictEqual(await Promise.race([second, new Promise(res => setImmediate(() => res('still out')))]), null);
    assert.strictEqual(dom.calls.length, before);
    release(json({ surface: 'desktop' }));
    await act(async () => { await first; });
    assert.strictEqual(r.result.current.pending, false);
    await r.unmount();
  }));

  // ── useRemoteAnswer ─────────────────────────────────────────────────────

  tally(await test('useRemoteAnswer: polls health, ignores a body without remoteAnswer, keeps the last state through a failure', async () => {
    let reply: () => Response = () => json({ ok: true, available: true, enabled: false, remoteAnswer: false, origin: 'local' });
    dom.onFetch(url => { assert.strictEqual(url, '/api/health'); return reply(); });
    const r = await renderHook(() => useRemoteAnswer(), undefined);
    assert.strictEqual(r.result.current.state?.enabled, false);
    reply = () => json({ ok: true });
    await dom.tick();
    assert.strictEqual(r.result.current.state?.origin, 'local', 'a body without remoteAnswer is not taken');
    reply = () => { throw new Error('offline'); };
    await dom.tick();
    assert.strictEqual(r.result.current.state?.origin, 'local');
    reply = () => json({ ok: true, available: true, enabled: true, remoteAnswer: true });
    await dom.tick();
    assert.strictEqual(r.result.current.state?.enabled, true);
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('useRemoteAnswer: mounted visible sends one request on one interval; a hidden tab has no interval and sends nothing; coming back asks at once', async () => {
    dom.onFetch(url => { assert.strictEqual(url, '/api/health'); return { ok: true, available: true, enabled: false, remoteAnswer: false }; });
    const start = dom.calls.length;
    const r = await renderHook(() => useRemoteAnswer(), undefined);
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 1], 'mounted visible');
    await show('hidden');
    await dom.tick();
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 0], 'hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 1], 'back');
    await r.unmount();
    assert.strictEqual(dom.intervals(), 0, 'unmounted');
    await show('hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 0], 'a visibility change after unmount sends nothing');
  }));

  tally(await test('useRemoteAnswer: mounted in a hidden tab sends one request and sets no interval until the tab is shown', async () => {
    dom.onFetch(() => ({ ok: true, available: true, enabled: false, remoteAnswer: false }));
    await show('hidden');
    const start = dom.calls.length;
    const r = await renderHook(() => useRemoteAnswer(), undefined);
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [1, 0], 'mounted hidden');
    await show('visible');
    assert.deepStrictEqual([dom.calls.length - start, dom.intervals()], [2, 1], 'shown');
    await r.unmount();
  }));

  tally(await test('useRemoteAnswer: toggle posts the flipped switch, merges the answer over health, then re-reads; a refusal sets its flag; unavailable sends nothing', async () => {
    answerTokenStore.set('tok');
    let health = { ok: true, available: true, enabled: false, remoteAnswer: false, origin: 'tailnet' };
    let post: () => Response = () => json({ available: true, enabled: true, remoteAnswer: true });
    dom.onFetch((url, init) => (init?.method === 'POST' ? post() : json(health)));
    const r = await renderHook(() => useRemoteAnswer(), undefined);
    health = { ...health, enabled: true, remoteAnswer: true };
    const before = dom.calls.length;
    await act(async () => { await r.result.current.toggle(); });
    await flush();
    assert.strictEqual(dom.calls[before].url, '/api/remote-answer');
    assert.deepStrictEqual(JSON.parse(String(dom.calls[before].init?.body)), { enabled: true });
    assert.strictEqual(dom.calls[before + 1].url, '/api/health', 'a successful toggle forces a health read');
    assert.deepStrictEqual({ en: r.result.current.state?.enabled, origin: r.result.current.state?.origin, busy: r.result.current.busy },
      { en: true, origin: 'tailnet', busy: false });

    post = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.toggle(); });
    assert.deepStrictEqual({ t: r.result.current.needsToken, ro: r.result.current.readOnly }, { t: true, ro: false });
    post = readOnly403;
    await act(async () => { await r.result.current.toggle(); });
    assert.deepStrictEqual({ t: r.result.current.needsToken, ro: r.result.current.readOnly }, { t: false, ro: true });
    post = () => json({ available: true, enabled: false, remoteAnswer: false });
    await act(async () => { await r.result.current.toggle(); });
    await flush();
    assert.deepStrictEqual({ t: r.result.current.needsToken, ro: r.result.current.readOnly }, { t: false, ro: false }, 'a success clears both flags');
    await r.unmount();

    health = { ok: true, available: false, enabled: false, remoteAnswer: false, origin: 'local' };
    const off = await renderHook(() => useRemoteAnswer(), undefined);
    const n = dom.calls.length;
    await act(async () => { await off.result.current.toggle(); });
    assert.strictEqual(dom.calls.length, n, 'unavailable: toggle sends nothing');
    await off.unmount();
  }));

  tally(await test('useRemoteAnswer: a guard 403, a 409, a 500 and a network failure each set error and leave the switch and flags; a poll keeps the text, a success clears it', async () => {
    const health = { ok: true, available: true, enabled: false, remoteAnswer: false };
    const guard = 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)';
    const failures: Array<[() => Response, string]> = [
      [() => json({ error: guard }, 403), guard],
      [() => json({ error: 'remote answers are disabled' }, 409), 'remote answers are disabled'],
      [() => new Response(null, { status: 500 }), 'Failed (500).'],
      [() => { throw new Error('offline'); }, NETWORK_TEXT],
    ];
    let post: () => Response = () => json({});
    dom.onFetch((_url, init) => (init?.method === 'POST' ? post() : json(health)));
    const r = await renderHook(() => useRemoteAnswer(), undefined);
    const seen = () => { const c = r.result.current; return { error: c.error, on: c.state?.enabled, t: c.needsToken, ro: c.readOnly, busy: c.busy }; };
    assert.strictEqual(r.result.current.error, null);
    for (const [answer, text] of failures) {
      post = answer;
      await act(async () => { await r.result.current.toggle(); });
      assert.deepStrictEqual(seen(), { error: text, on: false, t: false, ro: false, busy: false });
    }
    await dom.tick();
    assert.strictEqual(r.result.current.error, NETWORK_TEXT, 'a poll does not clear it');

    post = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.toggle(); });
    assert.deepStrictEqual(seen(), { error: null, on: false, t: true, ro: false, busy: false }, 'a token refusal is a flag, not an error');
    post = () => new Response(null, { status: 500 });
    await act(async () => { await r.result.current.toggle(); });
    assert.deepStrictEqual(seen(), { error: 'Failed (500).', on: false, t: true, ro: false, busy: false }, 'a failure leaves the flags as they were');
    post = () => json({ available: true, enabled: true, remoteAnswer: true });
    await act(async () => { await r.result.current.toggle(); });
    assert.deepStrictEqual([r.result.current.error, r.result.current.needsToken], [null, false], 'a success clears it');
    await r.unmount();
  }));

  // ── useGitSync ──────────────────────────────────────────────────────────

  const wrap = (children: ReactNode) => createElement(SettingsProvider, null, children);
  type SyncProps = { data: unknown };
  const runsStored = () => JSON.parse(localStorage.getItem('management.syncRuns') ?? '{}') as Record<string, Record<string, unknown>>;

  tally(await test('useGitSync: no button until health says spawn is available; start posts the git-sync launch and remembers the run under its toplevel', async () => {
    localStorage.removeItem('management.syncRuns');
    localStorage.setItem('dashboard.settings', JSON.stringify({ syncModel: 'opus' }));
    answerTokenStore.set('tok');
    let health: Record<string, unknown> = { ok: true, available: true, enabled: false, remoteAnswer: false };
    let spawn: () => Response | Promise<Response> = () => json({ surface: 'dashboard', sessionId: 'sync-1' });
    dom.onFetch(url => (url === '/api/spawn' ? spawn() : json(health)));
    let ended = 0;
    const r = await renderHook((p: SyncProps) => useGitSync(() => { ended++; }, p.data as never), { data: null }, wrap);
    const repo = okRepo('gamma');
    assert.strictEqual(r.result.current.available, false);
    let before = dom.calls.length;
    await act(async () => { r.result.current.start(repo); });
    assert.strictEqual(dom.calls.length, before, 'unavailable: start sends nothing');

    health = { ...health, spawnAvailable: true, desktopAvailable: true, syncPermissionMode: 'acceptEdits', remoteAnswer: true, tokenRequired: true,
      writeAccess: 'token', suggestionSource: 'haiku' };
    await dom.tick();
    const s = r.result.current;
    assert.deepStrictEqual({ a: s.available, d: s.desktopAvailable, t: s.tokenRequired, w: s.writeAccess, src: s.suggestionSource },
      { a: true, d: true, t: true, w: 'token', src: 'haiku' });
    assert.strictEqual(s.phaseFor(repo), null);

    let release: (r: Response) => void = () => {};
    spawn = () => new Promise<Response>(res => { release = res; });
    before = dom.calls.length;
    await act(async () => { r.result.current.start(repo); });
    assert.strictEqual(r.result.current.pending, true);
    assert.strictEqual(r.result.current.starting, '/r/gamma');
    assert.deepStrictEqual(bodyOf(), { project: '-r-gamma', prompt: GIT_SYNC_PROMPT, name: 'git-sync gamma', remoteControl: true, oneShot: true,
      permissionMode: 'acceptEdits', model: 'opus' });
    await act(async () => { r.result.current.start(okRepo('other')); });
    assert.strictEqual(dom.calls.length, before + 1, 'one launch at a time');
    release(json({ surface: 'dashboard', sessionId: 'sync-1' }));
    await flush();
    assert.strictEqual(r.result.current.pending, false);
    assert.strictEqual(r.result.current.starting, null);
    assert.strictEqual(r.result.current.note, null);
    const stored = runsStored()['/r/gamma'];
    assert.deepStrictEqual({ id: stored.sessionId, dir: stored.dirName, name: stored.name, seen: stored.seen },
      { id: 'sync-1', dir: '-r-gamma', name: 'gamma', seen: false });
    assert.deepStrictEqual(r.result.current.phaseFor(repo), { kind: 'unseen' });

    before = dom.calls.length;
    await act(async () => { r.result.current.start(repo); });
    assert.strictEqual(dom.calls.length, before, 'a repo with a remembered run is not launched again');
    assert.strictEqual(r.result.current.start(okRepo('noorigin', { hasOrigin: false })), undefined);
    assert.strictEqual(dom.calls.length, before, 'a repo with no origin is not launched');

    // The payload carries the launch, then the live row (marked seen), then no longer a live one: the run ends and stats re-poll once.
    await r.rerender({ data: sessions([], [{ sessionId: 'sync-1', state: 'launching' }]) });
    assert.deepStrictEqual(r.result.current.phaseFor(repo), { kind: 'launching' });
    const row = { id: 'sync-1', status: 'working', name: 'git-sync gamma' };
    await r.rerender({ data: sessions([row]) });
    assert.strictEqual(r.result.current.phaseFor(repo)?.kind, 'running');
    assert.strictEqual(runsStored()['/r/gamma'].seen, true);
    assert.strictEqual(ended, 0);

    await act(async () => { r.result.current.openChat('sync-1'); });
    assert.strictEqual(r.result.current.chat?.id, 'sync-1');
    await r.rerender({ data: sessions([{ ...row, status: 'idle' }]) });
    assert.strictEqual(ended, 1);
    assert.deepStrictEqual(runsStored(), {}, 'an ended run is forgotten');
    assert.strictEqual(r.result.current.phaseFor(repo), null);
    await r.rerender({ data: sessions([]) });
    assert.strictEqual(r.result.current.chat?.status, 'idle', 'the drawer keeps the last row seen once the payload drops it');
    assert.strictEqual(ended, 1, 'nothing left to end');
    await act(async () => { r.result.current.closeChat(); });
    assert.strictEqual(r.result.current.chat, null);
    await r.unmount();
    localStorage.removeItem('dashboard.settings');
  }));

  tally(await test('useGitSync: start on a blocked repo sends no request and starts nothing, where the same repo unblocked launches', async () => {
    localStorage.removeItem('management.syncRuns');
    answerTokenStore.set('tok');
    dom.onFetch(url => json(url === '/api/spawn' ? { surface: 'dashboard', sessionId: 'sync-b' } : { ok: true, available: true, enabled: false, remoteAnswer: false, spawnAvailable: true }));
    const r = await renderHook((p: SyncProps) => useGitSync(() => {}, p.data as never), { data: null });
    await flush();
    assert.strictEqual(r.result.current.available, true);
    const launches = () => dom.calls.filter(c => c.url === '/api/spawn').length;
    const before = launches();
    for (const syncBlocked of ['worktree', 'unlisted']) {
      await act(async () => { r.result.current.start(okRepo('blocked', { syncBlocked })); });
      assert.strictEqual(r.result.current.starting, null, syncBlocked);
      await flush();
      assert.strictEqual(launches(), before, syncBlocked);
      assert.deepStrictEqual(runsStored(), {}, syncBlocked);
    }
    await act(async () => { r.result.current.start(okRepo('blocked', { syncBlocked: null })); });
    await flush();
    assert.strictEqual(launches(), before + 1);
    await r.unmount();
    localStorage.removeItem('management.syncRuns');
  }));

  tally(await test('useGitSync: a failed launch notes its error and re-polls; a token 403, a read-only 403 and a 500 each leave their note', async () => {
    localStorage.setItem('management.syncRuns', JSON.stringify({ '/r/delta': { sessionId: 'sync-d', dirName: '-r-delta', name: 'delta', launchedAtMs: Date.now(), seen: false } }));
    let spawn: () => Response = () => json({});
    dom.onFetch(url => (url === '/api/spawn' ? spawn() : json({ ok: true, available: true, enabled: false, remoteAnswer: false, spawnAvailable: true })));
    let ended = 0;
    const r = await renderHook((p: SyncProps) => useGitSync(() => { ended++; }, p.data as never), { data: null });
    await r.rerender({ data: sessions([], [{ sessionId: 'sync-d', state: 'failed', error: 'exit 1' }]) });
    assert.strictEqual(ended, 1);
    assert.match(r.result.current.note ?? '', /delta/);
    assert.match(r.result.current.note ?? '', /exit 1/);
    assert.deepStrictEqual(runsStored(), {});

    const repo = okRepo('epsilon');
    for (const [answer, check] of [
      [() => json({ error: 'bad token' }, 403), (n: string | null) => assert.strictEqual(n, SYNC_NEEDS_TOKEN)],
      [readOnly403, (n: string | null) => assert.strictEqual(n, READ_ONLY_TEXT)],
      [() => json({ error: 'spawn unavailable' }, 500), (n: string | null) => { assert.match(n ?? '', /epsilon/); assert.match(n ?? '', /spawn unavailable/); }]
    ] as [() => Response, (n: string | null) => void][]) {
      spawn = answer;
      await act(async () => { r.result.current.start(repo); });
      await flush();
      check(r.result.current.note);
      assert.deepStrictEqual(runsStored(), {}, 'a refused launch remembers no run');
    }

    spawn = () => json({ surface: 'desktop' });
    await act(async () => { r.result.current.start(repo); });
    await flush();
    assert.strictEqual(r.result.current.note, null, 'a new attempt clears the note');
    assert.deepStrictEqual(runsStored(), {}, 'only a headless answer carries an id to track');
    await r.unmount();
  }));

  /** The Git page's Sync hook against a health that can spawn, with the spawn answer held until `answer` is called. */
  const heldSync = async () => {
    localStorage.removeItem('management.syncRuns');
    let answer: (r: Response) => void = () => {};
    dom.onFetch(url => (url === '/api/spawn'
      ? new Promise<Response>(res => { answer = res; })
      : json({ ok: true, available: true, enabled: false, remoteAnswer: false, spawnAvailable: true })));
    const open = async () => {
      const r = await renderHook((p: SyncProps) => useGitSync(() => {}, p.data as never), { data: null });
      await flush();
      return r;
    };
    return { open, reply: async (r: Response) => { answer(r); await flush(); }, spawns: () => dom.calls.filter(c => c.url === '/api/spawn').length };
  };
  const launched = (id: string) => json({ surface: 'dashboard', sessionId: id });

  tally(await test('useGitSync: the page is left before the answer: the run is stored, and the page opened again offers no second sync', async () => {
    const { open, reply, spawns } = await heldSync();
    const other = { sessionId: 'sync-o', dirName: '-r-other', name: 'other', launchedAtMs: Date.now(), seen: false };
    localStorage.setItem('management.syncRuns', JSON.stringify({ '/r/other': other }));
    const repo = okRepo('zeta');
    const first = await open();
    await act(async () => { first.result.current.start(repo); });
    const sent = spawns();
    await first.unmount();
    await reply(launched('sync-z'));
    assert.strictEqual(runsStored()['/r/zeta']?.sessionId, 'sync-z');
    assert.deepStrictEqual(runsStored()['/r/other'], other, 'a run of another repo is kept');

    const again = await open();
    assert.deepStrictEqual(again.result.current.phaseFor(repo), { kind: 'unseen' });
    await act(async () => { again.result.current.start(repo); });
    assert.strictEqual(spawns(), sent, 'no second launch');
    await again.unmount();
  }));

  tally(await test('useGitSync: the page is left and opened again before the answer: it reads Starting, sends no second launch, then takes the run', async () => {
    const { open, reply, spawns } = await heldSync();
    const repo = okRepo('eta');
    const first = await open();
    await act(async () => { first.result.current.start(repo); });
    const sent = spawns();
    await first.unmount();

    const again = await open();
    assert.strictEqual(again.result.current.starting, '/r/eta');
    assert.strictEqual(again.result.current.pending, true);
    await act(async () => { again.result.current.start(repo); });
    assert.strictEqual(spawns(), sent, 'no second launch');
    await reply(launched('sync-e'));
    assert.strictEqual(again.result.current.starting, null);
    assert.strictEqual(again.result.current.pending, false);
    assert.deepStrictEqual(again.result.current.phaseFor(repo), { kind: 'unseen' });
    assert.strictEqual(runsStored()['/r/eta']?.sessionId, 'sync-e');
    await again.unmount();
  }));

  tally(await test('useGitSync: the page is left and the launch is refused: nothing is stored and the key works again', async () => {
    const { open, reply, spawns } = await heldSync();
    const repo = okRepo('theta');
    const first = await open();
    await act(async () => { first.result.current.start(repo); });
    const sent = spawns();
    await first.unmount();
    await reply(json({ error: 'unknown project' }, 400));
    assert.deepStrictEqual(runsStored(), {});

    const again = await open();
    assert.strictEqual(again.result.current.starting, null);
    await act(async () => { again.result.current.start(repo); });
    assert.strictEqual(spawns(), sent + 1, 'a new launch goes out');
    await reply(launched('sync-t'));
    assert.strictEqual(runsStored()['/r/theta']?.sessionId, 'sync-t');
    await again.unmount();
    localStorage.removeItem('management.syncRuns');
  }));

  tally(await test('useGitSync: refused after the page was left and opened again: the page says why, once, and a new launch clears it', async () => {
    const { open, reply } = await heldSync();
    const repo = okRepo('iota');
    for (const [answer, want] of [
      [() => json({ error: 'unknown project' }, 400), /^Sync in iota couldn't start: unknown project$/],
      [() => json({ error: 'bad token' }, 403), /Answer token/],
      [readOnly403, /^Read-only from this network/]
    ] as [() => Response, RegExp][]) {
      const first = await open();
      await act(async () => { first.result.current.start(repo); });
      await first.unmount();
      const again = await open();
      assert.strictEqual(again.result.current.note, null);
      await reply(answer());
      assert.match(again.result.current.note ?? '', want);
      assert.strictEqual(again.result.current.starting, null);
      assert.strictEqual(again.result.current.phaseFor(repo), null);
      await act(async () => { again.result.current.start(okRepo('kappa')); });
      assert.strictEqual(again.result.current.note, null, 'a new launch clears it');
      await reply(json({ surface: 'desktop' }));
      assert.strictEqual(again.result.current.note, null);
      await again.unmount();
      const third = await open();
      assert.strictEqual(third.result.current.note, null, 'shown once');
      await third.unmount();
    }
  }));

  tally(await test('useGitSync: refused while no page is open: the next page says why, and the one after it does not', async () => {
    const { open, reply } = await heldSync();
    const first = await open();
    await act(async () => { first.result.current.start(okRepo('lambda')); });
    await first.unmount();
    await reply(json({ error: 'unknown project' }, 400));
    const again = await open();
    assert.strictEqual(again.result.current.note, "Sync in lambda couldn't start: unknown project");
    await again.unmount();
    const third = await open();
    assert.strictEqual(third.result.current.note, null);
    await third.unmount();
  }));

  tally(await test("useGitSync: another repo's failure reported while a launch is out stays when that launch starts; a refusal still replaces it, a new launch clears it", async () => {
    const { open, reply } = await heldSync();
    const failedNote = 'git-sync in ypsilon failed to start: exit 1';
    const failed = sessions([], [{ sessionId: 'sync-y', state: 'failed', error: 'exit 1' }]);
    const remember = () => localStorage.setItem('management.syncRuns',
      JSON.stringify({ '/r/ypsilon': { sessionId: 'sync-y', dirName: '-r-ypsilon', name: 'ypsilon', launchedAtMs: Date.now(), seen: false } }));

    remember();
    const r = await open();
    await act(async () => { r.result.current.start(okRepo('xi')); });
    await r.rerender({ data: failed });
    assert.strictEqual(r.result.current.note, failedNote);
    await reply(launched('sync-x'));
    assert.strictEqual(r.result.current.starting, null);
    assert.strictEqual(runsStored()['/r/xi']?.sessionId, 'sync-x');
    assert.strictEqual(r.result.current.note, failedNote, 'the launch that started says nothing, so the line stays');

    await act(async () => { r.result.current.start(okRepo('pi')); });
    assert.strictEqual(r.result.current.note, null, 'a new launch clears it as it starts');
    await reply(json({ error: 'unknown project' }, 400));
    assert.strictEqual(r.result.current.note, "Sync in pi couldn't start: unknown project");
    await r.unmount();

    // The other order: the launch has started before the failure is reported.
    localStorage.removeItem('management.syncRuns');
    remember();
    const later = await open();
    await act(async () => { later.result.current.start(okRepo('xi')); });
    await reply(launched('sync-x'));
    assert.strictEqual(later.result.current.note, null);
    await later.rerender({ data: failed });
    assert.strictEqual(later.result.current.note, failedNote);
    await later.unmount();
    localStorage.removeItem('management.syncRuns');
  }));

  tally(await test('useGitSync: the launch is in storage before the POST answers, so a reloaded page or another tab offers no second sync', async () => {
    const { open, reply } = await heldSync();
    const repo = okRepo('mu');
    const r = await open();
    await act(async () => { r.result.current.start(repo); });
    const held = runsStored()['/r/mu'];
    assert.strictEqual(held?.sessionId, '', 'no session is known yet');
    assert.deepStrictEqual(syncPhase(held as never, sessions([]), Date.now()), { kind: 'unseen' }, 'what a reloaded page reads: Syncing…, disabled');
    await reply(launched('sync-m'));
    assert.strictEqual(runsStored()['/r/mu'].sessionId, 'sync-m');
    await r.unmount();
    localStorage.removeItem('management.syncRuns');
  }));

  tally(await test('useGitSync: a lost or unreadable answer keeps the launch, so no second sync starts, until it expires after 10 min', async () => {
    for (const [answer, want] of [
      [() => json({ surface: 'nope' }), UNREADABLE_LAUNCH_REPLY],
      [() => new Response('bad gateway', { status: 502 }), 'Launch failed (502).'],
      [() => Promise.reject(new Error('reset')) as never, NETWORK_TEXT]
    ] as [() => Response, string][]) {
      const { open, reply, spawns } = await heldSync();
      const repo = okRepo('nu');
      const r = await open();
      await act(async () => { r.result.current.start(repo); });
      const sent = spawns();
      await reply(answer());
      assert.strictEqual(r.result.current.starting, null);
      const note = r.result.current.note ?? '';
      assert.ok(note.includes(want), note);
      assert.ok(!note.includes("couldn't start"), 'it may be running');
      assert.match(note, /check Sessions/);
      assert.deepStrictEqual(r.result.current.phaseFor(repo), { kind: 'unseen' });
      await act(async () => { r.result.current.start(repo); });
      assert.strictEqual(spawns(), sent, 'no second launch');

      await r.rerender({ data: sessions([]) });
      assert.deepStrictEqual(r.result.current.phaseFor(repo), { kind: 'unseen' }, 'a payload without it is no end yet');
      await r.unmount();
      const held = runsStored()['/r/nu'];
      localStorage.setItem('management.syncRuns', JSON.stringify({ '/r/nu': { ...held, launchedAtMs: Date.now() - 10 * 60_000 } }));
      const late = await open();
      await late.rerender({ data: sessions([]) });
      assert.strictEqual(late.result.current.phaseFor(repo), null, 'expired: the key works again');
      assert.deepStrictEqual(runsStored(), {});
      await late.unmount();
    }
    localStorage.removeItem('management.syncRuns');
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
