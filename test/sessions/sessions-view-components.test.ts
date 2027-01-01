/** `SessionsView` mounted in a browser off a stubbed `/api/sessions` poll: loading, the five shapes and the phone coercion, row expand and split select,
 * the stale-project prune, the hidden-by-filter empty state, the link report, the chat drawer, the spawn panel's two launch outcomes, and the fallback
 * row a launched session outside the poll is fetched as (`lib/chatRow.ts`) — kept, cleared or dropped by what the fetch answers. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { $, click, installDom, json, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import { sessions as FIXTURE, SESSION_IDS } from '../visual/fixtures/sessions.js';
import type { AccountsResponse, PendingMessage, ProjectRef, Session, SessionsResponse, TaskProposal } from '../../shared/types.js';

const LAUNCHED = 'aaaaaaaa-1111-4222-8333-444444444444';
const SECOND = 'bbbbbbbb-1111-4222-8333-444444444444';
const PROJECTS: ProjectRef[] = [{ dirName: '-a', name: 'alpha', path: '/home/me/alpha', lastActiveMs: 1 }];

type Handler = (url: string, init: RequestInit | undefined) => unknown;
interface Serve {
  payload?: (url: string) => SessionsResponse | Promise<SessionsResponse>;
  spawn?: Handler;
  row?: Handler;
  proposals?: TaskProposal[];
  /** The open reply window of every session. */
  message?: PendingMessage;
  spawnAvailable?: boolean;
  accounts?: AccountsResponse;
}

// Elements are compared as booleans (`assert.ok(a === b)`), never handed to `strictEqual`: inspecting a happy-dom node on failure hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== sessions view component ===\n');
  const dom: Dom = installDom();
  const { act } = await import('react');
  const { AccountsProvider, useAccounts } = await import('../../client/src/hooks/useAccounts.js');
  const { SessionsView } = await import('../../client/src/components/SessionsView.js');
  const { NAMED_CHAT_MS } = await import('../../client/src/lib/chatRow.js');
  const { DESKTOP_LAUNCHED_TEXT } = await import('../../client/src/lib/launchSurface.js');
  const { DEFAULT_VIEW, availableProjects } = await import('../../client/src/lib/filterSort.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** A fresh copy per poll, as a real answer is: the drawer's fallback fetch waits for a payload newer than the one it was armed on. */
  const copy = (over: Partial<SessionsResponse> = {}): SessionsResponse => ({ ...structuredClone(FIXTURE), ...over });
  const rowFor = (id: string): Session => ({ ...structuredClone(FIXTURE.sessions[0]), id, project: 'launched-proj', sessionName: 'Launched one' });

  function serve(o: Serve = {}): void {
    dom.onFetch(async (url, init) => {
      if (url === '/api/health') return { ok: true, available: true, enabled: false, remoteAnswer: false, persisted: true, origin: 'local', spawnAvailable: o.spawnAvailable ?? true };
      if (/^\/api\/sessions\/[^/?]+\/row$/.test(url)) return o.row ? o.row(url, init) : json({}, 404);
      if (url.startsWith('/api/sessions?')) return o.payload ? o.payload(url) : copy();
      if (url === '/api/spawn') return o.spawn ? o.spawn(url, init) : { surface: 'dashboard', sessionId: LAUNCHED };
      if (url === '/api/accounts' && o.accounts) return o.accounts;
      if (url === '/api/configs') return { generatedAt: '', global: {}, projects: PROJECTS };
      if (url === '/api/pins') return { pinned: [], recent: [], older: [], home: '/home/me' };
      // What the drawer reads, answered as an empty session.
      const path = url.split('?')[0];
      const id = path.split('/')[3];
      if (path.endsWith('/chat')) return { id, messages: [], cursor: 0, headOffset: 0, hasMore: false };
      if (path.endsWith('/message') && o.message) return { id, pending: o.message };
      if (path.endsWith('/question') || path.endsWith('/plan') || path.endsWith('/message')) return { id, pending: null };
      if (path.endsWith('/proposals')) return { id, proposals: o.proposals ?? [] };
      if (path.endsWith('/pr')) return { id, pr: null };
      return json({}, 404);
    });
    dom.calls.length = 0;
  }
  /** Lazy chunks (`ChatDrawer`, `SpawnPanel`) load from disk on first use, far slower than one `settle`, so wait on what the page shows (10s cap). */
  async function until(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 500 && !cond(); i++) await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    if (!cond()) throw new Error(`timed out waiting for ${what}`);
  }
  const rowCalls = () => dom.calls.filter(c => c.url.endsWith('/row')).map(c => c.url);
  const tab = (m: Mounted, label: string) => {
    const b = [...m.container.querySelectorAll<HTMLElement>('.seg.view button')].find(x => x.textContent === label);
    if (!b) throw new Error(`no ${label} tab`);
    return b;
  };
  type Link = { connected: boolean; working: boolean; scanFailed: boolean };
  // Typed through a cast: the component's `= {}` default leaves its props type all-optional, which `createElement`'s overloads refuse.
  const View = SessionsView as (props: { onLink?: (l: Link) => void }) => ReturnType<typeof SessionsView>;
  async function mount(props: { onLink?: (l: Link) => void } = {}): Promise<Mounted> {
    const m = await render(h(View, props));
    await until(() => m.container.querySelector('.s-body') !== null, 'the body');
    return m;
  }
  /** Open the spawn panel from the aside, type a prompt and launch; the panel closes once the server answers. */
  async function launch(m: Mounted, openSel = '.newbtn'): Promise<void> {
    await click($(m.container, openSel));
    await until(() => m.container.querySelector('.spawn textarea.qp-feedback') !== null && m.container.querySelector('.spawn select option[value="-a"]') !== null, 'the spawn panel');
    await typeInto($<HTMLTextAreaElement>(m.container, '.spawn textarea.qp-feedback'), 'do the thing');
    await click($(m.container, '.spawn .qp-send'));
    await until(() => m.container.querySelector('.spawn') === null, 'the spawn panel to close');
  }
  const fresh = () => { localStorage.clear(); dom.window.happyDOM.setViewport({ width: 1600, height: 1000 }); };

  try {
    tally(await test('loading until the poll answers, then the board; the link report carries connected, working and scanFailed', async () => {
      fresh();
      let answer: (r: SessionsResponse) => void = () => {};
      serve({ payload: () => new Promise(r => { answer = r; }) });
      const links: { connected: boolean; working: boolean; scanFailed: boolean }[] = [];
      const m = await mount({ onLink: l => links.push(l) });
      assert.strictEqual($(m.container, '.s-body .s-card.empty').textContent, '◌Loading…');
      assert.ok(m.container.querySelector('aside.s-aside'), 'wide: the aside card column');
      assert.deepStrictEqual(links.at(-1), { connected: true, working: false, scanFailed: false });
      await act(async () => { answer(copy()); });
      await until(() => m.container.querySelector('.board') !== null, 'the board');
      assert.deepStrictEqual(links.at(-1), { connected: true, working: true, scanFailed: false });
      assert.strictEqual(m.container.querySelectorAll('.board .bmain').length, 4);
      assert.strictEqual(tab(m, 'Board').className, 'on');
      await m.unmount();
    }));

    tally(await test('the switcher draws each shape and stores it; split selects a row; a phone draws the board for list', async () => {
      fresh();
      serve();
      const m = await mount();
      await click(tab(m, 'List'));
      assert.ok(m.container.querySelector('.s-body .ledger'), 'list');
      assert.strictEqual(localStorage.getItem('dashboard.layout'), '"list"');
      await click(tab(m, 'Tiles'));
      assert.ok(m.container.querySelector('.s-body .tiles'), 'tiles');
      await click(tab(m, 'Triage'));
      assert.ok(m.container.querySelector('.s-body .sec-h'), 'triage');
      await click(tab(m, 'Split'));
      assert.ok(m.container.querySelector('.s-body .split'), 'split');
      const rows = () => [...m.container.querySelectorAll('.split .lrow')];
      await click(rows().find(r => r.classList.contains('idle'))!);
      assert.ok(rows().find(r => r.classList.contains('idle'))!.classList.contains('selected'), 'split selection');
      await click(tab(m, 'List'));
      await m.unmount();

      // Same stored choice (list), phone width: the board is drawn and the strip replaces the aside card.
      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      const n = await mount();
      assert.ok(n.container.querySelector('.s-body .board'), 'coerced to board');
      assert.ok(n.container.querySelector('aside.s-aside') === null, 'no aside card');
      assert.ok(n.container.querySelector('.s-strip'), 'the strip');
      assert.deepStrictEqual([...n.container.querySelectorAll('.seg.view button')].map(b => b.textContent), ['Board', 'Tiles', 'Triage']);
      assert.strictEqual(localStorage.getItem('dashboard.layout'), '"list"', 'the real choice is kept');
      await n.unmount();
    }));

    tally(await test('a board card opens on press and closes on the next', async () => {
      fresh();
      serve();
      const m = await mount();
      const main = () => m.container.querySelector('.board .bmain')!;
      assert.strictEqual(main().getAttribute('aria-expanded'), 'false');
      await click(main());
      assert.strictEqual(main().getAttribute('aria-expanded'), 'true');
      await click(main());
      assert.strictEqual(main().getAttribute('aria-expanded'), 'false');
      await m.unmount();
    }));

    tally(await test('a persisted project the server no longer offers is pruned, and the next poll asks without it', async () => {
      fresh();
      localStorage.setItem('dashboard.view', JSON.stringify({ ...DEFAULT_VIEW, projects: ['gone-proj'] }));
      serve({ payload: () => copy({ projects: ['aurora-api', 'harbor-web'] }) });
      const m = await mount();
      await until(() => m.container.querySelector('.board') !== null, 'the board');
      const polls = dom.calls.filter(c => c.url.startsWith('/api/sessions?')).map(c => c.url);
      assert.ok(polls[0].includes('project=gone-proj'), polls[0]);
      assert.ok(!polls.at(-1)!.includes('project='), polls.at(-1));
      assert.deepStrictEqual(JSON.parse(localStorage.getItem('dashboard.view')!).projects, []);
      await m.unmount();
    }));

    tally(await test('every row hidden by a filter says so, and Clear filters brings the rows back', async () => {
      fresh();
      localStorage.setItem('dashboard.view', JSON.stringify({ ...DEFAULT_VIEW, statuses: ['question'] }));
      serve({ payload: () => copy({ sessions: FIXTURE.sessions.filter(s => s.status !== 'question') }) });
      const m = await mount();
      await until(() => m.container.querySelector('.clear-filters') !== null, 'the empty state');
      assert.ok(($(m.container, '.s-card.empty').textContent ?? '').includes('hidden by the'), 'explains the filter');
      await click($(m.container, '.clear-filters'));
      assert.strictEqual(m.container.querySelectorAll('.board .bmain').length, 3);
      assert.deepStrictEqual(JSON.parse(localStorage.getItem('dashboard.view')!).statuses, []);
      await m.unmount();
    }));

    tally(await test('a row\'s chat button opens the drawer on the live row; its close button shuts it', async () => {
      fresh();
      serve();
      const m = await mount();
      await click($(m.container, '.board .cbtn'));
      await until(() => m.container.querySelector('aside.chat') !== null, 'the chat drawer');
      assert.strictEqual(rowCalls().length, 0, 'a row the poll carries is never fetched');
      await click($(m.container, 'aside.chat .chat-x'));
      assert.ok(m.container.querySelector('aside.chat') === null, 'closed');
      await m.unmount();
    }));

    tally(await test('a poll that no longer carries the open chat keeps the drawer up with the text typed in it, and the row stays live', async () => {
      fresh();
      const open: Session = { ...rowFor('mine-1'), status: 'idle', surface: 'dashboard', stopState: undefined, processLive: undefined, desktopOwned: undefined, apiError: undefined };
      let carried = true;
      let rowName = 'Launched one';
      serve({
        payload: () => copy({ sessions: carried ? [open] : [rowFor(SECOND)], launching: [] }),
        row: url => (url.includes('mine-1') ? { ...open, sessionName: rowName } : json({}, 404))
      });
      const m = await mount();
      await click($(m.container, '.board .bfoot > .cbtn'));
      await until(() => m.container.querySelector('aside.chat .qpanel.resume textarea') !== null, 'the resume box');
      const box = $<HTMLTextAreaElement>(m.container, 'aside.chat .qpanel.resume textarea');
      await typeInto(box, 'half a reply');
      carried = false;
      await dom.tick();
      const same = () => m.container.querySelector('aside.chat .qpanel.resume textarea') === box;
      assert.ok(same(), 'the drawer was not taken down between the poll and the row fetch');
      assert.strictEqual(box.value, 'half a reply');
      rowName = 'Renamed since';
      await dom.tick();
      assert.strictEqual($(m.container, '.chat-title').textContent, 'Renamed since', 'the row is re-fetched while the poll lacks it');
      carried = true;
      await dom.tick();
      assert.ok(same(), 'nor when the poll carries it again');
      assert.strictEqual(box.value, 'half a reply');
      await click($(m.container, 'aside.chat .chat-x'));
      assert.ok(m.container.querySelector('aside.chat') === null, '✕ still closes');
      await m.unmount();
    }));

    tally(await test('spawn panel: opens from the aside, its close button shuts it', async () => {
      fresh();
      serve();
      const m = await mount();
      await click($(m.container, '.newbtn'));
      await until(() => m.container.querySelector('.spawn') !== null, 'the spawn panel');
      await click($(m.container, '.spawn .chat-x'));
      assert.ok(m.container.querySelector('.spawn') === null);
      await m.unmount();
    }));

    tally(await test('a desktop launch shows the hand-over line, which the dismiss button and its own timer each clear', async () => {
      fresh();
      serve({ spawn: () => ({ surface: 'desktop' }) });
      // The 8s auto-clear is captured instead of waited on; every other timeout runs as normal.
      const realSetTimeout = globalThis.setTimeout;
      const timers: (() => void)[] = [];
      globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms === 8000) { timers.push(fn); return 0 as unknown as NodeJS.Timeout; }
        return realSetTimeout(fn, ms, ...rest);
      }) as typeof setTimeout;
      try {
        const m = await mount();
        await launch(m);
        assert.strictEqual($(m.container, '.spawn-done span').textContent, DESKTOP_LAUNCHED_TEXT);
        assert.strictEqual(rowCalls().length, 0, 'a desktop launch arms no drawer');
        await click($(m.container, '.spawn-done-x'));
        assert.ok(m.container.querySelector('.spawn-done') === null, 'dismissed');
        await launch(m);
        assert.ok(m.container.querySelector('.spawn-done'), 'shown again');
        assert.ok(timers.length >= 2, 'the timer was armed per launch');
        await act(async () => { timers.at(-1)!(); });
        assert.ok(m.container.querySelector('.spawn-done') === null, 'cleared by its timer');
        await m.unmount();
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
    }));

    tally(await test('a launch outside the poll: no fetch against the payload that predates it; the next one fetches the row and the drawer shows it', async () => {
      fresh();
      let rowReads = 0;
      serve({ row: url => { rowReads++; return url.includes(LAUNCHED) ? rowFor(LAUNCHED) : json({}, 404); } });
      const m = await mount();
      await launch(m);
      assert.deepStrictEqual(rowCalls(), [], 'not judged by the payload on screen at launch');
      await dom.tick();
      await until(() => m.container.querySelector('aside.chat') !== null, 'the drawer on the fetched row');
      assert.strictEqual($(m.container, '.chat-title').textContent, 'Launched one');
      assert.deepStrictEqual(rowCalls(), [`/api/sessions/${LAUNCHED}/row`]);
      // The drawer's fallback row is kept live by its own re-fetch.
      await dom.tick();
      assert.ok(rowReads >= 2, `re-fetched (${rowReads})`);
      await click($(m.container, 'aside.chat .chat-x'));
      assert.ok(m.container.querySelector('aside.chat') === null);
      const before = rowCalls().length;
      await dom.tick();
      assert.strictEqual(rowCalls().length, before, 'closed: nothing fetches');
      await m.unmount();
    }));

    tally(await test('the row fetch: a 404 for a launch the poll lists is kept and retried; a 404 it does not list clears the drawer', async () => {
      fresh();
      let listed = true;
      serve({
        payload: () => copy({ launching: listed ? [{ sessionId: LAUNCHED, resume: false, state: 'starting' } as unknown as NonNullable<SessionsResponse['launching']>[number]] : [] }),
        row: () => json({}, 404)
      });
      const m = await mount();
      await launch(m);
      await dom.tick();
      assert.strictEqual(rowCalls().length, 1);
      await dom.tick();
      assert.strictEqual(rowCalls().length, 2, 'kept: the next payload retries');
      listed = false;
      await dom.tick();
      assert.strictEqual(rowCalls().length, 3);
      await dom.tick();
      assert.strictEqual(rowCalls().length, 3, 'cleared: no more fetches');
      assert.ok(m.container.querySelector('aside.chat') === null);
      await m.unmount();
    }));

    const startedTask: TaskProposal = {
      taskId: 'task_0000000a', title: 'Build invoice export', brief: 'Build it.', proposedAt: '2027-01-01T10:00:00.000Z', project: 'billing-api', folder: null,
      newWorktree: false, baseNote: null, state: 'started', startedIn: 'app', sessionId: LAUNCHED, startError: null, blocked: null
    };
    const from: Session = { ...rowFor('local-1'), sessionName: 'The proposing one', surface: 'local', status: 'idle' };
    const chatTitle = (m: Mounted) => m.container.querySelector('aside.chat .chat-title')?.textContent ?? null;
    const openLink = (m: Mounted) => $(m.container, 'aside.chat .qpanel.task a.md-link');
    /** The view on the chat of {@link from}, which shows a started task's line. */
    const onStartedLine = async (o: Serve): Promise<Mounted> => {
      // Started in the app, so no launch of this server's lists it.
      serve({ payload: () => copy({ sessions: [from], launching: [] }), proposals: [startedTask], ...o });
      const m = await mount();
      const card = () => [...m.container.querySelectorAll('.board .bcard')].find(c => c.textContent!.includes('The proposing one'));
      await until(() => card() !== undefined, 'the board');
      await click($(card()!, '.bfoot > .cbtn'));
      await until(() => m.container.querySelector('aside.chat .qpanel.task a.md-link') !== null, 'the started line');
      return m;
    };
    /** Runs `fn` with the two-minute wait's timers caught instead of waited on. */
    const withWaits = async (fn: (waits: Map<number, () => void>) => Promise<void>): Promise<void> => {
      const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
      const waits = new Map<number, () => void>();
      let next = -1;
      globalThis.setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms !== NAMED_CHAT_MS) return real.set(cb, ms, ...rest);
        waits.set(next, cb);
        return next-- as unknown as NodeJS.Timeout;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((t?: NodeJS.Timeout | number) => {
        if (typeof t === 'number' && t < 0) waits.delete(t); else real.clear(t);
      }) as typeof clearTimeout;
      try { await fn(waits); } finally { Object.assign(globalThis, { setTimeout: real.set, clearTimeout: real.clear }); }
    };

    tally(await test('open chat before the transcript exists: this chat stays, the link says opening…, and the other chat takes its place once it is there', async () => {
      fresh();
      let written = false;
      const m = await onStartedLine({ row: () => (written ? rowFor(LAUNCHED) : json({}, 404)) });
      await click(openLink(m));
      assert.deepStrictEqual(rowCalls(), [`/api/sessions/${LAUNCHED}/row`], 'asked at once, not with the next poll');
      assert.deepStrictEqual([chatTitle(m), openLink(m).textContent], ['The proposing one', 'opening…']);
      await dom.tick();
      assert.strictEqual(rowCalls().length, 2, 'asked again after a 404');
      assert.strictEqual(chatTitle(m), 'The proposing one');
      written = true;
      await dom.tick();
      assert.strictEqual(chatTitle(m), 'Launched one');
      await m.unmount();
    }));

    tally(await test('open chat on a session with its transcript: one request opens it; a row the poll already carries needs none', async () => {
      fresh();
      const m = await onStartedLine({ row: () => rowFor(LAUNCHED) });
      await click(openLink(m));
      assert.strictEqual(chatTitle(m), 'Launched one');
      await m.unmount();
      const n = await onStartedLine({ payload: () => copy({ sessions: [from, rowFor(LAUNCHED)], launching: [] }) });
      await click(openLink(n));
      assert.deepStrictEqual([chatTitle(n), rowCalls()], ['Launched one', []]);
      await n.unmount();
    }));

    tally(await test('a session that never comes: after two minutes the link says so and nothing asks any more; a tap tries again', async () => {
      fresh();
      await withWaits(async waits => {
        const m = await onStartedLine({ row: () => json({}, 404) });
        await click(openLink(m));
        assert.strictEqual(waits.size, 1);
        await act(async () => { [...waits.values()][0](); });
        assert.deepStrictEqual([chatTitle(m), openLink(m).textContent], ['The proposing one', 'open chat']);
        assert.strictEqual($(m.container, 'aside.chat .qpanel.task .qp-hint.gone').textContent, 'That session has no conversation to open yet.');
        const asked = rowCalls().length;
        await dom.tick();
        assert.strictEqual(rowCalls().length, asked, 'given up');
        await click(openLink(m));
        assert.deepStrictEqual([rowCalls().length, openLink(m).textContent], [asked + 1, 'opening…']);
        await m.unmount();
      });
    }));

    tally(await test('closing the chat, or opening New session, ends the wait: the other chat does not open over what came next', async () => {
      for (const leave of ['close', 'new session'] as const) {
        fresh();
        let written = false;
        const m = await onStartedLine({ row: () => (written ? rowFor(LAUNCHED) : json({}, 404)) });
        await click(openLink(m));
        await click($(m.container, leave === 'close' ? 'aside.chat .chat-x' : '.newbtn'));
        written = true;
        const asked = rowCalls().length;
        await dom.tick();
        assert.strictEqual(rowCalls().length, asked, `${leave}: still asking`);
        assert.strictEqual(chatTitle(m), leave === 'close' ? null : 'The proposing one', leave);
        await m.unmount();
      }
    }));

    tally(await test('text typed while the other chat is waited for keeps this one: the wait ends and the text stays', async () => {
      fresh();
      let written = false;
      const window = { messageId: 'w1', askedAt: '2027-01-01T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', remainingMs: 600_000 };
      const m = await onStartedLine({ row: () => (written ? rowFor(LAUNCHED) : json({}, 404)), message: window });
      await click(openLink(m));
      const box = $<HTMLTextAreaElement>(m.container, 'aside.chat .qpanel.msg textarea');
      await typeInto(box, 'half a thought');
      written = true;
      await dom.tick();
      assert.deepStrictEqual([chatTitle(m), openLink(m).textContent, box.value], ['The proposing one', 'open chat', 'half a thought']);
      await m.unmount();
    }));

    tally(await test('the row fetch: a thrown fetch keeps the launch armed; a tick while one is out does not start a second', async () => {
      fresh();
      let mode: 'throw' | 'hold' = 'throw';
      let release: (v: unknown) => void = () => {};
      serve({
        row: () => {
          if (mode === 'throw') throw new Error('offline');
          return new Promise(r => { release = r; });
        }
      });
      const m = await mount();
      await launch(m);
      await dom.tick();
      assert.strictEqual(rowCalls().length, 1);
      mode = 'hold';
      await dom.tick();
      assert.strictEqual(rowCalls().length, 2, 'kept after the throw');
      await dom.tick();
      assert.strictEqual(rowCalls().length, 2, 'one fetch out at a time');
      await act(async () => { release(rowFor(LAUNCHED)); });
      await until(() => m.container.querySelector('aside.chat') !== null, 'the drawer');
      await m.unmount();
    }));

    tally(await test('the row fetch: an answer that lands after another launch re-armed the drawer neither opens nor disarms it', async () => {
      fresh();
      let release: (v: unknown) => void = () => {};
      let n = 0;
      serve({
        spawn: () => ({ surface: 'dashboard', sessionId: n++ === 0 ? LAUNCHED : SECOND }),
        row: url => (url.includes(LAUNCHED) ? new Promise(r => { release = r; }) : rowFor(SECOND))
      });
      const m = await mount();
      await launch(m);
      await dom.tick();
      assert.deepStrictEqual(rowCalls(), [`/api/sessions/${LAUNCHED}/row`]);
      await launch(m);
      // A 404 for the first launch would clear the drawer's id — it must not clear the second one's.
      await act(async () => { release(json({}, 404)); });
      await settle();
      assert.ok(m.container.querySelector('aside.chat') === null, 'the stale answer opens nothing');
      await dom.tick();
      await until(() => m.container.querySelector('aside.chat') !== null, 'the second launch\'s drawer');
      assert.deepStrictEqual(rowCalls(), [`/api/sessions/${LAUNCHED}/row`, `/api/sessions/${SECOND}/row`]);
      await m.unmount();
    }));

    tally(await test('a session whose folder is gone wears one grey pill in every shape, in place of "dashboard"', async () => {
      const folderGone = { path: '/home/me/alpha/.worktrees/x', worktree: true };
      const row = (over: Partial<Session>): Session => ({ ...rowFor('gone-1'), surface: 'dashboard', stopState: undefined, desktopOwned: undefined, handOverFailed: undefined, ...over });
      /** The surface pills under `sel`, as `label/class`. */
      const pills = async (s: Session, label: string, sel: string): Promise<string[]> => {
        fresh();
        serve({ payload: () => copy({ sessions: [s], launching: [] }) });
        const m = await mount();
        await click(tab(m, label));
        const at = $(m.container, sel);
        const out = [...at.querySelectorAll<HTMLElement>('.ag-pill.surface')].map(x => `${x.textContent}/${x.className}`);
        await m.unmount();
        return out;
      };
      const GONE = ['worktree gone/ag-pill surface gone'];
      const HERE = ['dashboard/ag-pill surface dashboard'];
      // `question` puts the row on a Triage need card, `idle` in its queue.
      for (const [label, sel] of [['List', '.ledger'], ['Tiles', '.tiles'], ['Board', '.board'], ['Triage', '.need'], ['Split', '.inspect']]) {
        assert.deepStrictEqual(await pills(row({ status: 'question', folderGone }), label, sel), GONE, `${label}, gone`);
        assert.deepStrictEqual(await pills(row({ status: 'question' }), label, sel), HERE, `${label}, present`);
      }
      // The two narrow rows say nothing about the surface, so only the gone pill is news there.
      for (const [label, sel] of [['Triage', '.qrow'], ['Split', '.lrow']]) {
        assert.deepStrictEqual(await pills(row({ status: 'idle', folderGone }), label, sel), GONE, `${label} row, gone`);
        assert.deepStrictEqual(await pills(row({ status: 'idle' }), label, sel), [], `${label} row, present`);
      }
    }));

    tally(await test('two accounts: every shape offers to continue, and the copy\'s chat opens from the card and from the drawer', async () => {
      fresh();
      const accounts = accountsOf([account(1, { usage: limits(100, 40) }), account(2)]);
      const stopped: Session = { ...rowFor('term-1'), status: 'incomplete', surface: 'local', accountUuid: 'acct-1', stopState: undefined,
        apiError: { kind: 'rate_limit', resetsAtMs: null, text: '' } };
      const copied: Session = { ...rowFor(LAUNCHED), sessionName: 'Second half', accountUuid: 'acct-2' };
      serve({ payload: () => copy({ sessions: [stopped, copied], launching: [] }), accounts });
      const m = await render(h(AccountsProvider, null, h(View, {})));
      await until(() => m.container.querySelector('.cont-go') !== null, 'the control on the board');
      for (const label of ['List', 'Tiles', 'Triage', 'Split', 'Board']) {
        await click(tab(m, label));
        if (label === 'Split') await click([...m.container.querySelectorAll<HTMLElement>('.split .lrow')].find(r => r.textContent!.includes('Launched one'))!);
        assert.strictEqual($(m.container, '.s-body .cont-go').textContent, 'Continue a copy on Timify 2', label);
      }
      const title = () => m.container.querySelector('aside.chat')?.textContent ?? '';
      await click($(m.container, '.s-body .cont-go'));
      await until(() => title().includes('Second half'), 'the copy\'s chat');
      await click($(m.container, 'aside.chat .chat-x'));
      await until(() => m.container.querySelector('aside.chat') === null, 'the chat to close');
      await click($([...m.container.querySelectorAll('.board .bcard')].find(c => c.querySelector('.cont-go'))!, '.bfoot > .cbtn'));
      await until(() => title().includes('Launched one'), 'the stopped session\'s chat');
      await click($(m.container, 'aside.chat .cont-go'));
      await until(() => title().includes('Second half'), 'the copy\'s chat, opened from the drawer');
      await m.unmount();
    }));

    tally(await test('a copy started from a card, answered while another chat is open, leaves that chat and its text; the card says where the copy is', async () => {
      fresh();
      const accounts = accountsOf([account(1, { usage: limits(100, 40) }), account(2)]);
      const stopped: Session = { ...rowFor('term-1'), status: 'incomplete', surface: 'local', accountUuid: 'acct-1', stopState: undefined,
        apiError: { kind: 'rate_limit', resetsAtMs: null, text: '' } };
      const open: Session = { ...rowFor('mine-1'), sessionName: 'Open one', status: 'idle', surface: 'dashboard', stopState: undefined, processLive: undefined,
        desktopOwned: undefined, apiError: undefined };
      const copied: Session = { ...rowFor(LAUNCHED), sessionName: 'Second half', accountUuid: 'acct-2' };
      let land: (v: unknown) => void = () => {};
      serve({ payload: () => copy({ sessions: [stopped, open, copied], launching: [] }), accounts, spawn: () => new Promise(r => { land = r; }) });
      const m = await render(h(AccountsProvider, null, h(View, {})));
      await until(() => m.container.querySelector('.cont-go') !== null, 'the control on the board');
      await click($(m.container, '.s-body .cont-go'));
      await click($([...m.container.querySelectorAll('.board .bcard')].find(c => c.textContent!.includes('Open one'))!, '.bfoot > .cbtn'));
      await until(() => m.container.querySelector('aside.chat .qpanel.resume textarea') !== null, 'the resume box');
      const box = $<HTMLTextAreaElement>(m.container, 'aside.chat .qpanel.resume textarea');
      await typeInto(box, 'half a reply');
      await act(async () => { land({ surface: 'dashboard', sessionId: LAUNCHED }); });
      await settle();
      assert.ok(m.container.querySelector('aside.chat .qpanel.resume textarea') === box, 'the open chat was not replaced');
      assert.strictEqual(box.value, 'half a reply');
      assert.strictEqual($(m.container, '.s-body .cont-done').textContent, 'The copy is running. Find it under Sessions.');
      await m.unmount();
    }));

    const TWO = accountsOf([account(1), account(2, { name: 'Personal' })]);
    const mine: Session = { ...rowFor('mine-1'), sessionName: 'On one', status: 'working', accountUuid: 'acct-1' };
    const other: Session = { ...rowFor('other-1'), sessionName: 'On two', status: 'working', accountUuid: 'acct-2' };
    const answer = (sessions: Session[]): SessionsResponse =>
      copy({ sessions, launching: [], totals: { ...structuredClone(FIXTURE.totals), active: sessions.length } });
    /** The server's own filter: a uuid it does not list is ignored. */
    const byAccount = (url: string): SessionsResponse => {
      const uuid = new URL(url, 'http://x').searchParams.get('account');
      return answer([mine, other].filter(s => !uuid || uuid === 'acct-9' || s.accountUuid === uuid));
    };
    const polls = () => dom.calls.filter(c => c.url.startsWith('/api/sessions?')).map(c => c.url);
    const names = (m: Mounted) => [...m.container.querySelectorAll('.board .sname')].map(e => ['On one', 'On two'].find(n => e.textContent!.includes(n)));
    const active = (m: Mounted) => $(m.container, '.facts .fact b').textContent;
    let pick: (uuid: string | null) => void = () => {};
    const Picker = () => { pick = useAccounts().pick; return null; };
    const mountPicked = async (picked: string | null): Promise<Mounted> => {
      if (picked) localStorage.setItem('dashboard.account', JSON.stringify(picked));
      const m = await render(h(SettingsProvider, null, h(AccountsProvider, null, h(Picker), h(View, {}))));
      await settle();
      return m;
    };

    tally(await test('a pick: the other account\'s rows go at once, the next poll asks for this one, and its count follows; clearing it asks for all', async () => {
      fresh();
      let hold: Promise<void> | null = null;
      let release = () => {};
      serve({ payload: async url => { await hold; return byAccount(url); }, accounts: TWO });
      const m = await mountPicked(null);
      await until(() => names(m).length === 2, 'both rows');
      assert.ok(!polls().at(-1)!.includes('account='), polls().at(-1));
      hold = new Promise(r => { release = r; });
      await act(async () => { pick('acct-2'); });
      assert.deepStrictEqual(names(m), ['On two'], 'before the answer');
      assert.ok(polls().at(-1)!.endsWith('&account=acct-2'), polls().at(-1));
      hold = null;
      release();
      await until(() => active(m) === '1', 'the filtered count');
      assert.deepStrictEqual(names(m), ['On two']);
      await act(async () => { pick(null); });
      await until(() => names(m).length === 2, 'both rows again');
      assert.ok(!polls().at(-1)!.includes('account='), polls().at(-1));
      await m.unmount();
    }));

    tally(await test('a pick none of the rows on screen belong to reads as loading, not as an account without sessions, until its answer lands', async () => {
      fresh();
      let hold: Promise<void> | null = null;
      let release = () => {};
      serve({ payload: async url => { await hold; return url.includes('account=') ? byAccount(url) : answer([mine]); }, accounts: TWO });
      const m = await mountPicked(null);
      await until(() => names(m).length === 1, 'the first row');
      hold = new Promise(r => { release = r; });
      await act(async () => { pick('acct-2'); });
      assert.strictEqual($(m.container, '.s-body .s-card.empty').textContent, '◌Loading…');
      hold = null;
      release();
      await until(() => names(m)[0] === 'On two', 'the picked account\'s row');
      await m.unmount();
    }));

    tally(await test('with one account left, a stored pick stops being asked for once the list is known, and every row draws', async () => {
      fresh();
      serve({ payload: byAccount, accounts: accountsOf([account(1)]) });
      const m = await mountPicked('acct-2');
      await until(() => names(m).length === 2, 'both rows');
      assert.ok(polls()[0].endsWith('&account=acct-2') && !polls().at(-1)!.includes('account='), polls().join(' '));
      await m.unmount();
    }));

    tally(await test('a stored pick this machine does not list hides nothing, before the list is known and after', async () => {
      fresh();
      serve({ payload: byAccount });
      const before = await mountPicked('acct-9');
      await until(() => names(before).length === 2, 'both rows, no list');
      await before.unmount();
      serve({ payload: byAccount, accounts: TWO });
      const after = await mountPicked('acct-9');
      await until(() => names(after).length === 2, 'both rows, listed');
      await after.unmount();
    }));

    tally(await test('an account without sessions says so by name, with a way back to all of them; a filter that hides its rows still says that', async () => {
      fresh();
      serve({ payload: url => url.includes('account=acct-2') ? answer([]) : answer([mine]), accounts: TWO });
      const m = await mountPicked('acct-2');
      await until(() => m.container.querySelector('.clear-filters') !== null, 'the empty state');
      assert.strictEqual($(m.container, '.s-card.empty').textContent, '◌No recent sessions on Personal in the lookback window.Show all accounts');
      await click($(m.container, '.clear-filters'));
      await until(() => names(m).length === 1, 'the row on the other account');
      assert.strictEqual(localStorage.getItem('dashboard.account'), 'null');
      await m.unmount();

      fresh();
      localStorage.setItem('dashboard.view', JSON.stringify({ ...DEFAULT_VIEW, statuses: ['question'] }));
      serve({ payload: byAccount, accounts: TWO });
      const n = await mountPicked('acct-2');
      await until(() => n.container.querySelector('.clear-filters') !== null, 'the empty state');
      assert.strictEqual($(n.container, '.s-card.empty').textContent, '◌The only session is hidden by the status filter.Clear filters');
      await n.unmount();
    }));

    tally(await test('an account without sessions in the picked project blames both filters, each with its own way out', async () => {
      const project = availableProjects(answer([mine]))[0]!;
      const start = async (): Promise<Mounted> => {
        fresh();
        localStorage.setItem('dashboard.view', JSON.stringify({ ...DEFAULT_VIEW, projects: [project] }));
        // Both filters are the server's, so the account's sessions elsewhere are not in the answer; `projects` still names every project.
        serve({ payload: url => url.includes('account=acct-2') ? { ...answer(url.includes('project=') ? [] : [other]), projects: [project] } : answer([mine]), accounts: TWO });
        const m = await mountPicked('acct-2');
        await until(() => m.container.querySelector('.clear-filters') !== null, 'the empty state');
        assert.strictEqual($(m.container, '.s-card.empty').textContent, '◌No recent sessions on Personal match the project filter.Clear filtersShow all accounts');
        return m;
      };
      const exits = (m: Mounted) => [...m.container.querySelectorAll<HTMLElement>('.clear-filters')];
      const m = await start();
      await click(exits(m)[0]!);
      await until(() => names(m)[0] === 'On two', 'the account\'s session in another project');
      await m.unmount();
      const n = await start();
      await click(exits(n)[1]!);
      await until(() => names(n)[0] === 'On one', 'the other account\'s session in the project');
      assert.deepStrictEqual(JSON.parse(localStorage.getItem('dashboard.view')!).projects, [project]);
      await n.unmount();
    }));

    tally(await test('picking an account does not announce the questions already waiting on it; one asked afterwards is announced', async () => {
      const g = globalThis as Record<string, unknown>;
      const saved = Object.getOwnPropertyDescriptor(g, 'Notification');
      const tags: string[] = [];
      g.Notification = class { static permission = 'granted'; constructor(_t: string, o: NotificationOptions) { tags.push(o.tag!); } };
      try {
        fresh();
        localStorage.setItem('dashboard.settings', JSON.stringify({ notifyBrowser: true }));
        const waiting: Session = { ...other, surface: 'dashboard', remoteQuestion: true };
        let later = false;
        serve({
          payload: url => url.includes('account=acct-2') ? answer([waiting, { ...waiting, id: 'other-2', remoteQuestion: later }]) : answer([mine]), accounts: TWO
        });
        const m = await mountPicked(null);
        await until(() => names(m)[0] === 'On one', 'every account');
        await act(async () => { pick('acct-2'); });
        await until(() => names(m)[0] === 'On two', 'the picked account');
        assert.deepStrictEqual(tags, []);
        later = true;
        await dom.tick();
        await until(() => tags.length > 0, 'the new question');
        assert.deepStrictEqual(tags, ['other-2']);
        await m.unmount();
      } finally {
        if (saved) Object.defineProperty(g, 'Notification', saved); else delete g.Notification;
      }
    }));

    tally(await test('phone: the strip\'s + opens the spawn panel', async () => {
      fresh();
      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      serve();
      const m = await mount();
      await until(() => m.container.querySelector('.s-plus') !== null, 'the strip +');
      await click($(m.container, '.s-plus'));
      await until(() => m.container.querySelector('.spawn') !== null, 'the spawn panel');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
