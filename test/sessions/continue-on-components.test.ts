/** The *Continue on …* control where it stands: the five session views, the chat's resume panel, and the drawer of a session that can only be copied. */
import assert from 'node:assert';

import { act, createElement as h, type ReactElement } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { $, click, installDom, json, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import { sessions as FIXTURE } from '../visual/fixtures/sessions.js';
import type { AccountsResponse, Session } from '../../shared/types.js';

const A = account(1, { usage: limits(100, 40) });
const B = account(2, { usage: limits(1, 0) });
const C = account(3, { name: 'Personal', usage: limits(30, 80) });
const D = account(4, { name: 'Side work', usage: null });

export async function run(): Promise<number> {
  console.log('\n=== continue on another account, the control ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider } = await import('../../client/src/hooks/useAccounts.js');
  const { BoardView } = await import('../../client/src/components/sessions/BoardView.js');
  const { ListView } = await import('../../client/src/components/sessions/ListView.js');
  const { SplitView } = await import('../../client/src/components/sessions/SplitView.js');
  const { TilesView } = await import('../../client/src/components/sessions/TilesView.js');
  const { TriageView } = await import('../../client/src/components/sessions/TriageView.js');
  const { default: ChatDrawer } = await import('../../client/src/components/ChatDrawer.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const row = (over: Partial<Session> = {}): Session => ({
    ...structuredClone(FIXTURE.sessions[0]), id: 'sess-1', sessionName: 'Named one', status: 'incomplete', surface: 'dashboard', accountUuid: A.accountUuid,
    remoteQuestion: false, remotePlan: false, remoteReply: false, permissionWait: false, stopState: undefined, processLive: undefined, desktopOwned: undefined,
    apiError: { kind: 'rate_limit', resetsAtMs: null, text: '' }, ...over
  });
  const pending: { plan: unknown } = { plan: null };
  let answer: () => unknown = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
  const mount = (view: ReactElement, accounts: AccountsResponse = accountsOf([A, B])) => {
    dom.onFetch(url => {
      const path = url.split('?')[0];
      if (path === '/api/accounts') return accounts;
      if (path === '/api/spawn') return answer();
      if (path.endsWith('/chat')) return { id: 'sess-1', messages: [], cursor: 0, headOffset: 0, hasMore: false };
      if (path.endsWith('/plan')) return { id: 'sess-1', pending: pending.plan };
      if (/\/(question|message)$/.test(path)) return { id: 'sess-1', pending: null };
      return json({}, 404);
    });
    dom.calls.length = 0;
    return render(h(AccountsProvider, null, view));
  };
  const bodies = () => dom.calls.filter(c => c.url === '/api/spawn').map(c => JSON.parse(String(c.init?.body)));
  const go = (m: Mounted) => $<HTMLButtonElement>(m.container, '.cont .cont-go');
  let toggled = 0;
  const opened: string[] = [];
  const common = { launching: [], expanded: new Set<string>(), spawnAvailable: true, onToggle: () => { toggled++; }, onOpenChat: (id: string) => { opened.push(id); } };
  const board = (s: Session) => h(BoardView, { ...common, sessions: [s] });
  const views: [string, (s: Session) => ReactElement][] = [
    ['board', board],
    ['list', s => h(ListView, { ...common, sessions: [s] })],
    ['tiles', s => h(TilesView, { ...common, sessions: [s] })],
    ['split', s => h(SplitView, { ...common, sessions: [s], selectedId: null, onSelect: () => { toggled++; } })],
    ['triage', s => h(TriageView, { ...common, sessions: [s] })]
  ];
  const drawer = (s: Session, onOpenSession?: (id: string) => void) => h(ChatDrawer, { session: s, onClose: () => {}, spawnAvailable: true, onOpenSession });

  try {
    for (const [name, view] of views) {
      tally(await test(`${name}: one click continues on the account with room and toggles nothing`, async () => {
        toggled = 0; opened.length = 0;
        const m = await mount(view(row()));
        assert.strictEqual(m.container.querySelectorAll('.cont').length, 1);
        assert.strictEqual(go(m).textContent, 'Continue on Timify 2');
        await click(go(m));
        assert.deepStrictEqual(bodies(), [{ prompt: 'Continue where you stopped.', resume: 'sess-1', account: 'acct-2' }]);
        assert.deepStrictEqual([toggled, opened.length], [0, 0]);
        await m.unmount();
      }));
      tally(await test(`${name}: a session without the offer is as it was`, async () => {
        const m = await mount(view(row({ apiError: undefined })));
        assert.strictEqual(m.container.querySelectorAll('.cont').length, 0);
        await m.unmount();
      }));
    }

    tally(await test('a card keeps quiet while the session waits on a question, a plan or a reply', async () => {
      for (const over of [{ remoteQuestion: true }, { remotePlan: true }, { remoteReply: true }]) {
        const m = await mount(board(row(over)));
        assert.strictEqual(m.container.querySelectorAll('.cont').length, 0, Object.keys(over)[0]);
        await m.unmount();
      }
    }));

    tally(await test('a terminal session is copied, and the chat of the copy opens', async () => {
      opened.length = 0;
      answer = () => ({ surface: 'dashboard', sessionId: 'copy-1' });
      const m = await mount(board(row({ surface: 'local' })));
      assert.strictEqual(go(m).textContent, 'Continue a copy on Timify 2');
      await click(go(m));
      assert.deepStrictEqual(bodies(), [{ prompt: 'Continue where you stopped.', resume: 'sess-1', account: 'acct-2', copy: true }]);
      assert.deepStrictEqual(opened, ['copy-1']);
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('says that the other account gets the conversation', async () => {
      const m = await mount(board(row()));
      assert.strictEqual($(m.container, '.cont .cont-note').textContent, 'The account you continue on gets the whole conversation.');
      await m.unmount();
    }));

    tally(await test('two targets or more: a menu lists the rest with their limits, and a pick there sends that account', async () => {
      const m = await mount(board(row()), accountsOf([A, B, C, D]));
      assert.strictEqual(go(m).textContent, 'Continue on Timify 2');
      assert.ok(m.container.querySelector('.cont-list') === null, 'closed at first');
      const more = $(m.container, '.cont .cont-more');
      assert.deepStrictEqual([more.getAttribute('aria-expanded'), more.getAttribute('aria-label')], ['false', 'Other accounts']);
      toggled = 0;
      await click(more);
      assert.strictEqual(more.getAttribute('aria-expanded'), 'true');
      const opts = [...m.container.querySelectorAll('.cont-list button')];
      assert.deepStrictEqual(opts.map(o => [...o.children].map(c => c.textContent)), [['Personal', '5h 30% · week 80%'], ['Side work', 'limits unknown']]);
      await click(opts[0]);
      assert.strictEqual(bodies()[0].account, 'acct-3');
      assert.strictEqual(toggled, 0);
      assert.ok(m.container.querySelector('.cont-list') === null, 'closed by the pick');
      await m.unmount();
    }));

    tally(await test('one target: no menu; an only target without a reading says so on the button', async () => {
      const m = await mount(board(row()), accountsOf([A, D]));
      assert.ok(m.container.querySelector('.cont-more') === null);
      assert.strictEqual(go(m).textContent, 'Continue on Side work · limits unknown');
      await m.unmount();
    }));

    tally(await test('no account has room: text in the button\'s place', async () => {
      const m = await mount(board(row()), accountsOf([A, account(2, { usage: limits(2, 100) })]));
      assert.strictEqual($(m.container, '.cont').textContent, 'No other account has room');
      assert.strictEqual(m.container.querySelectorAll('.cont button').length, 0);
      await m.unmount();
    }));

    tally(await test('two quick clicks send one request, and the button stays shut until the session wakes', async () => {
      let land: (v: unknown) => void = () => {};
      answer = () => new Promise(r => { land = r; });
      const m = await mount(board(row()));
      await act(async () => { go(m).click(); go(m).click(); });
      await settle();
      assert.strictEqual(bodies().length, 1);
      assert.strictEqual(go(m).disabled, true);
      await act(async () => { land({ surface: 'dashboard', sessionId: 'sess-1' }); });
      await settle();
      assert.deepStrictEqual([go(m).disabled, go(m).textContent], [true, 'Continuing on Timify 2…']);
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('a refusal is visible text and the button works again; a refused token asks for one', async () => {
      answer = () => json({ error: 'account folder holds another account' }, 409);
      const m = await mount(board(row()));
      await click(go(m));
      assert.strictEqual($(m.container, '.cont [role="alert"]').textContent, 'account folder holds another account');
      assert.strictEqual(go(m).disabled, false);
      answer = () => json({ error: 'bad token' }, 403);
      await click(go(m));
      assert.ok(m.container.querySelector('.cont .qp-token'), 'the token prompt');
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('the chat: the control stands in the resume panel of a session the dashboard continues', async () => {
      const m = await mount(drawer(row()));
      assert.strictEqual(m.container.querySelectorAll('.cont').length, 1);
      assert.strictEqual($(m.container, '.qpanel.resume .cont .cont-go').textContent, 'Continue on Timify 2');
      assert.ok(m.container.querySelector('.qpanel.resume textarea'), 'beside the follow-up box');
      await m.unmount();
    }));

    tally(await test('the chat: a follow-up already typed goes along instead of being lost', async () => {
      const m = await mount(drawer(row()));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea'), 'then run the tests');
      await click(go(m));
      assert.deepStrictEqual(bodies(), [{ prompt: 'then run the tests', resume: 'sess-1', account: 'acct-2' }]);
      assert.ok(m.container.querySelector('.qpanel.resume') === null, 'the follow-up is on its way, so it cannot be sent a second time');
      assert.ok($(m.container, '.qpanel.sent .qp-note').textContent!.includes('Resuming'));
      await m.unmount();
    }));

    tally(await test('the chat: one start at a time, whichever of the two buttons made it', async () => {
      let land: (v: unknown) => void = () => {};
      answer = () => new Promise(r => { land = r; });
      const send = (m: Mounted) => $<HTMLButtonElement>(m.container, '.qpanel.resume .qp-actions .qp-send');
      const m = await mount(drawer(row()));
      const box = $<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea');
      await typeInto(box, 'then run the tests');
      await click(go(m));
      assert.deepStrictEqual([send(m).disabled, box.disabled], [true, true]);
      await act(async () => { land(json({ error: 'account folder holds another account' }, 409)); });
      await settle();
      assert.deepStrictEqual([send(m).disabled, box.value], [false, 'then run the tests'], 'a refusal gives both back');
      await click(send(m));
      assert.strictEqual(go(m).disabled, true);
      await click(go(m));
      assert.strictEqual(bodies().length, 2);
      await act(async () => { land({ surface: 'dashboard', sessionId: 'sess-1' }); });
      await settle();
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('the chat of a session that can only be copied: the control alone, and the copy opens', async () => {
      answer = () => ({ surface: 'dashboard', sessionId: 'copy-1' });
      const got: string[] = [];
      const m = await mount(drawer(row({ surface: 'local' }), id => got.push(id)));
      assert.strictEqual(m.container.querySelectorAll('.cont').length, 1);
      assert.ok(m.container.querySelector('.qpanel textarea') === null, 'no follow-up box');
      assert.strictEqual(go(m).textContent, 'Continue a copy on Timify 2');
      await click(go(m));
      assert.deepStrictEqual(got, ['copy-1']);
      // The page switches chats once the copy's row is there, and never when that takes too long or text is typed meanwhile.
      assert.strictEqual($(m.container, '.cont .cont-done').textContent, 'The copy is running. Find it under Sessions.', 'said while this chat stays');
      await m.unmount();
    }));

    tally(await test('a copy started while the drawer holds unsent text does not switch chats: the text stays, and the control says where the copy is', async () => {
      const DONE = 'The copy is running. Find it under Sessions.';
      const got: string[] = [];
      const onOpen = (id: string) => { got.push(id); };
      const terminal = row({ surface: 'local' });

      // A follow-up typed in the resume box, which then went away: no box shows it, the drawer still has it.
      let m = await mount(drawer(row(), onOpen));
      const again = (s: Session) => m.rerender(h(AccountsProvider, null, drawer(s, onOpen)));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea'), 'half a reply');
      answer = () => ({ surface: 'dashboard', sessionId: 'copy-1' });
      await again(terminal);
      assert.ok(m.container.querySelector('.qpanel textarea') === null, 'no follow-up box');
      await click(go(m));
      assert.deepStrictEqual(got, []);
      assert.strictEqual($(m.container, '.cont .cont-done').textContent, DONE);
      await again(row());
      assert.strictEqual($<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea').value, 'half a reply');
      await m.unmount();

      // Plan feedback that ended up in a note.
      pending.plan = { planId: 'p1', plan: '# Plan', askedAt: '2026-12-01T10:00:00Z' };
      m = await mount(drawer(terminal, onOpen));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.plan textarea'), 'split step 2');
      pending.plan = null;
      await dom.tick();
      assert.strictEqual($(m.container, '.qp-unsent').textContent, 'split step 2');
      await click(go(m));
      assert.deepStrictEqual(got, []);
      assert.strictEqual($(m.container, '.cont .cont-done').textContent, DONE);
      assert.strictEqual($(m.container, '.qp-unsent').textContent, 'split step 2');
      await m.unmount();

      // Spaces alone are not text.
      answer = () => ({ surface: 'dashboard', sessionId: 'copy-2' });
      pending.plan = { planId: 'p2', plan: '# Plan', askedAt: '2026-12-01T10:00:00Z' };
      m = await mount(drawer(terminal, onOpen));
      const feedback = $<HTMLTextAreaElement>(m.container, '.qpanel.plan textarea');
      pending.plan = null;
      assert.ok(m.container.querySelector('.cont') === null, 'a held plan offers no copy');
      await typeInto(feedback, '   ');
      await dom.tick();
      await click(go(m));
      assert.deepStrictEqual(got, ['copy-2'], 'the copy opens');
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('a copy answered after its chat was closed opens nothing: another chat may be open by then', async () => {
      const got: string[] = [];
      let land: (v: unknown) => void = () => {};
      answer = () => new Promise(r => { land = r; });
      const m = await mount(drawer(row({ surface: 'local' }), id => { got.push(id); }));
      await click(go(m));
      await m.unmount();
      land({ surface: 'dashboard', sessionId: 'copy-3' });
      for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
      assert.deepStrictEqual(got, []);
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('a start answered after the control has gone sets no timer', async () => {
      let land: (v: unknown) => void = () => {};
      answer = () => new Promise(r => { land = r; });
      const m = await mount(board(row()));
      await click(go(m));
      await m.unmount();
      const real = globalThis.setTimeout;
      const waits: unknown[] = [];
      globalThis.setTimeout = ((fn: () => void, ms?: number) => { waits.push(ms); return real(fn, ms); }) as typeof setTimeout;
      try {
        land({ surface: 'dashboard', sessionId: 'sess-1' });
        for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
      } finally { globalThis.setTimeout = real; }
      assert.ok(!waits.includes(15_000), `timers set: ${waits.join(', ')}`);
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));

    tally(await test('a chat that cannot open another session says where the copy is', async () => {
      const m = await mount(drawer(row({ surface: 'local' })));
      await click(go(m));
      assert.strictEqual($(m.container, '.cont .cont-done').textContent, 'The copy is running. Find it under Sessions.');
      await m.unmount();
      answer = () => ({ surface: 'dashboard', sessionId: 'sess-1' });
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
