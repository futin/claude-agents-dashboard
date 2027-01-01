/**
 * `TaskPanel` mounted over its real hook and a stubbed API: each state of the mock board by its exact text, starting and refusals, several proposals, hiding,
 * what a poll must leave as the user set it, and the phone's folded start. What needs the drawer around it is in `chat-drawer-components.test.ts`.
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import type { TaskProposal } from '../../shared/types.js';

const SID = '3f2a9c4e-7b1d-4e8a-9c2f-5d6e7a8b9c01';
const NEW = '44444444-4444-4444-8444-444444444444';

function task(over: Partial<TaskProposal> = {}): TaskProposal {
  return {
    taskId: 'task_0000000a', title: 'Build invoice export from its plan', brief: '/autopilot build docs/plans/invoice-export.md\n\nWork in this worktree.',
    proposedAt: '2027-01-01T10:00:00.000Z', project: 'billing-api', folder: '.worktrees/invoice-export', newWorktree: false, baseNote: null, state: 'open',
    startedIn: null, sessionId: null, startError: null, blocked: null, ...over
  };
}
/** Newest first, as the server lists them. */
const three = (): TaskProposal[] => [
  task(), task({ taskId: 'task_0000000b', title: 'Split the importer into modules' }), task({ taskId: 'task_0000000c', title: 'Fix the two timing-dependent tests' })
];

export async function run(): Promise<number> {
  console.log('\n=== suggested task panel component ===\n');
  const dom: Dom = installDom();
  const { default: TaskPanel } = await import('../../client/src/components/TaskPanel.js');
  const { useTaskProposals } = await import('../../client/src/hooks/useTaskProposals.js');
  const { SessionLinks } = await import('../../client/src/components/Markdown.js');
  const { NEEDS_TOKEN_TEXT } = await import('../../client/src/lib/answerToken.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let list: TaskProposal[] = [];
  let onStart: () => unknown = () => ({ sessionId: NEW });
  let onHide: () => unknown = () => new Response(null, { status: 204 });
  dom.onFetch((url, init) => {
    if (init?.method === 'POST') return url.endsWith('/hide') ? onHide() : onStart();
    return { id: SID, proposals: list };
  });
  const posts = () => dom.calls.filter(c => c.init?.method === 'POST').map(c => c.url);
  const reads = () => dom.calls.filter(c => c.url.endsWith('/proposals')).length;

  interface Props { crowded?: boolean; onDoHere?: ((title: string) => void) | null }
  function Harness({ crowded = false, onDoHere = null }: Props) {
    return h(TaskPanel, { state: useTaskProposals(SID, true), crowded, onDoHere });
  }
  async function mount(proposals: TaskProposal[], props: Props = {}): Promise<Mounted> {
    list = proposals;
    dom.calls.length = 0;
    return render(h(Harness, props));
  }
  async function done(m: Mounted): Promise<void> {
    await m.unmount();
    localStorage.clear();
    onStart = () => ({ sessionId: NEW });
    onHide = () => new Response(null, { status: 204 });
    dom.window.happyDOM.setViewport({ width: 1280, height: 900 });
  }
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map(e => e.textContent);
  const button = (root: ParentNode, label: string): HTMLButtonElement => {
    const b = [...root.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent === label);
    if (!b) throw new Error(`no "${label}" button`);
    return b;
  };
  const rows = (root: ParentNode) => [...root.querySelectorAll('.qpanel.task.min')].map(r => $(r, '.qp-hint.one').textContent);
  const openTitle = (root: ParentNode) => texts(root, '.qpanel.task:not(.min) .qp-qtext');

  try {
    dom.window.happyDOM.setViewport({ width: 1280, height: 900 });

    tally(await test('no proposals: renders nothing', async () => {
      const m = await mount([]);
      assert.strictEqual(m.container.innerHTML, '');
      await done(m);
    }));

    tally(await test('open: badge, hint, title, the clipped brief, the folder line and its buttons', async () => {
      const m = await mount([task()], { onDoHere: () => {} });
      const c = m.container;
      assert.deepStrictEqual(texts(c, '.qp-badge'), ['suggested task']);
      assert.deepStrictEqual(texts(c, '.qp-hint'), ['runs as its own session', 'in billing-api · .worktrees/invoice-export']);
      assert.deepStrictEqual(openTitle(c), ['Build invoice export from its plan']);
      assert.match($(c, '.qp-plan.clip .cmsg-text').textContent!, /^\/autopilot build docs\/plans\/invoice-export\.md/);
      assert.deepStrictEqual(texts(c, '.qp-actions button'), ['start session', 'do it here', 'hide']);
      assert.strictEqual(button(c, 'hide').title, 'Hides it in this dashboard only. The desktop app keeps its card.');
      assert.ok(c.querySelector('.qp-refused') === null);
      await done(m);
    }));

    tally(await test('the folder line: a worktree of its own, the main checkout, and left out when no project is known', async () => {
      const line = async (over: Partial<TaskProposal>) => {
        const m = await mount([task(over)]);
        const out = texts(m.container, '.qp-hint').slice(1);
        await done(m);
        return out;
      };
      assert.deepStrictEqual(await line({ newWorktree: true }), ['in a new worktree of billing-api']);
      assert.deepStrictEqual(await line({ folder: null }), ['in billing-api']);
      assert.deepStrictEqual(await line({ project: '' }), []);
    }));

    tally(await test('the base note, and why the last start from here failed', async () => {
      const m = await mount([task({ baseNote: 'starts from the default branch, not from this session’s branch', startError: 'The session did not start.' })]);
      assert.ok(texts(m.container, '.qp-hint').includes('starts from the default branch, not from this session’s branch'));
      assert.deepStrictEqual(texts(m.container, '.qp-refused'), ['The session did not start.']);
      assert.strictEqual(button(m.container, 'start session').disabled, false);
      await done(m);
    }));

    tally(await test('blocked: the reason, and no start in the open panel or in a folded row; hide stays', async () => {
      const blocked = 'This task runs somewhere else. Start it in the desktop app.';
      const m = await mount([task({ blocked })]);
      assert.deepStrictEqual(texts(m.container, '.qp-refused'), [blocked]);
      assert.deepStrictEqual(texts(m.container, '.qp-actions button'), ['hide']);
      await click($(m.container, '.qp-head .qp-min'));
      assert.ok(m.container.querySelector('.qp-send') === null);
      await done(m);
    }));

    tally(await test('started: one line, here or in the app; open chat only when the session is known', async () => {
      const m = await mount([
        task({ state: 'started', startedIn: 'dashboard', sessionId: NEW }), task({ taskId: 'task_0000000b', state: 'started', startedIn: 'app' })
      ]);
      const lines = [...m.container.querySelectorAll('.qpanel.task.min')];
      assert.deepStrictEqual(lines.map(l => $(l, '.qp-badge').textContent), ['started in the app', 'started']);
      assert.strictEqual(lines[0].querySelectorAll('a, button').length, 0);
      assert.strictEqual($(lines[1], 'a.md-link').textContent, 'open chat');
      assert.strictEqual($(lines[1], 'a.md-link').getAttribute('href'), `?session=${NEW}`);
      await done(m);
    }));

    tally(await test('open chat asks the drawer, and leaves the link to the browser when it may not switch', async () => {
      list = [task({ state: 'started', startedIn: 'dashboard', sessionId: NEW })];
      const opened: string[] = [];
      let may = true;
      const links = { idOf: () => null, open: (id: string) => { opened.push(id); return may; }, opening: null };
      const m = await render(h(SessionLinks.Provider, { value: links }, h(Harness, {})));
      const follow = async () => {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        await act(async () => { $(m.container, 'a.md-link').dispatchEvent(event); });
        return event.defaultPrevented;
      };
      assert.strictEqual(await follow(), true);
      may = false;
      assert.strictEqual(await follow(), false);
      assert.deepStrictEqual(opened, [NEW, NEW]);
      await done(m);
    }));

    tally(await test('open chat says it is opening, then that there is nothing to open; only on its own line, and each link has its own name', async () => {
      list = [
        task({ state: 'started', startedIn: 'dashboard', sessionId: NEW }),
        task({ taskId: 'task_0000000b', title: 'Split the importer into modules', state: 'started', startedIn: 'app', sessionId: SID })
      ];
      const at = (opening: { id: string; state: 'waiting' | 'none' } | null) =>
        h(SessionLinks.Provider, { value: { idOf: () => null, open: () => true, opening } }, h(Harness, {}));
      const m = await render(at(null));
      const names = () => [...m.container.querySelectorAll('a.md-link')].map(a => a.getAttribute('aria-label'));
      const IMPORTER = 'open chat — Split the importer into modules';
      assert.deepStrictEqual(names(), [IMPORTER, 'open chat — Build invoice export from its plan']);
      await m.rerender(at({ id: NEW, state: 'waiting' }));
      assert.deepStrictEqual(texts(m.container, 'a.md-link'), ['open chat', 'opening…']);
      assert.deepStrictEqual(names(), [IMPORTER, 'opening… — Build invoice export from its plan']);
      assert.ok(m.container.querySelector('.qp-hint.gone') === null);
      await m.rerender(at({ id: NEW, state: 'none' }));
      assert.deepStrictEqual(texts(m.container, 'a.md-link'), ['open chat', 'open chat']);
      assert.deepStrictEqual(texts(m.container, '.qp-hint.gone'), ['That session has no conversation to open yet.']);
      assert.strictEqual($(m.container, '.qp-hint.gone').getAttribute('role'), 'status');
      assert.ok($(m.container, '.qp-hint.gone').closest('.qpanel') === m.container.querySelectorAll('.qpanel')[1], 'on the other line');
      await done(m);
    }));

    /** What the panel last announced. */
    const said = (root: ParentNode) => $(root, '[role="status"].qp-live').textContent;

    tally(await test('a start, its refusal and the started line are announced; what was there when the chat opened is not', async () => {
      const T = 'Build invoice export from its plan';
      const m = await mount([
        task({ startError: 'The session did not start.' }), task({ taskId: 'task_0000000b', state: 'started', startedIn: 'app' })
      ]);
      assert.strictEqual(said(m.container), '');
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(r => { release = r; });
      await click(button(m.container, 'start session'));
      assert.strictEqual(said(m.container), `starting… — ${T}`);
      await act(async () => { release(json({ error: 'too many launches in flight' }, 429)); });
      await settle();
      assert.strictEqual(said(m.container), `too many launches in flight — ${T}`);
      await click(button(m.container, 'start session'));
      list = [task({ state: 'started', startedIn: 'dashboard', sessionId: NEW }), list[1]];
      await act(async () => { release({ sessionId: NEW }); });
      await settle();
      assert.strictEqual(said(m.container), `started — ${T}`);
      await done(m);
    }));

    tally(await test('a row that is starting is named so, not as one to start', async () => {
      onStart = () => new Promise(() => {});
      const m = await mount(three());
      const start = () => $(m.container, '.qpanel.task.min .qp-send');
      assert.strictEqual(start().getAttribute('aria-label'), 'Start session — Fix the two timing-dependent tests');
      await click(start());
      assert.strictEqual(start().textContent, 'starting…');
      assert.strictEqual(start().getAttribute('aria-label'), 'starting… — Fix the two timing-dependent tests');
      await done(m);
    }));

    /** Press `el` as the keyboard does: it holds the focus first. */
    const press = async (el: HTMLElement) => {
      await act(async () => { el.focus(); });
      await click(el);
    };
    const inFocus = (el: Element | null) => el !== null && document.activeElement === el;

    tally(await test('keyboard focus stays in the panel: opened, it is on the minimise button; folded, on the line; started, on open chat', async () => {
      const m = await mount(three());
      await press($(m.container, '.qpanel.task.min .qp-minrow'));
      assert.deepStrictEqual(openTitle(m.container), ['Fix the two timing-dependent tests']);
      assert.ok(inFocus($(m.container, '.qp-head .qp-min')), 'opened');
      await press($(m.container, '.qp-head .qp-min'));
      assert.ok(inFocus(m.container.querySelectorAll('.qpanel.task.min .qp-minrow')[0]), 'folded');
      await press($(m.container, '.qpanel.task.min .qp-minrow'));
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(r => { release = r; });
      await press(button(m.container, 'start session'));
      assert.ok(inFocus($(m.container, '.qpanel.task:not(.min)')), 'on the panel while its buttons are off');
      list = three().map(t => (t.taskId === 'task_0000000c' ? { ...t, state: 'started', startedIn: 'dashboard', sessionId: NEW } : t));
      await act(async () => { release({ sessionId: NEW }); });
      await settle();
      assert.ok(inFocus($(m.container, 'a.md-link')), 'started');
      await done(m);
    }));

    tally(await test('keyboard focus is left alone when it was not in the panel, and once the reader moved on', async () => {
      const m = await mount(three());
      await click($(m.container, '.qpanel.task.min .qp-minrow'));
      assert.ok(inFocus(document.body), 'a pointer that took no focus gets none');
      const elsewhere = document.body.appendChild(document.createElement('button'));
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(r => { release = r; });
      await press(button(m.container, 'start session'));
      await act(async () => { elsewhere.focus(); });
      await act(async () => { release(json({ error: 'too many launches in flight' }, 429)); });
      await settle();
      assert.ok(inFocus(elsewhere), 'the refusal took the focus back');
      // Leaving for nothing in particular counts as leaving: a later poll must not pull the focus back in.
      await press($(m.container, '.qp-head .qp-min'));
      await act(async () => { (document.activeElement as HTMLElement).blur(); });
      await dom.tick();
      assert.ok(inFocus(document.body), 'a poll took the focus back');
      elsewhere.remove();
      await done(m);
    }));

    tally(await test('starting: the button reads starting…, every action is off, a second click sends nothing; then the started line with open chat', async () => {
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(r => { release = r; });
      const m = await mount([task()], { onDoHere: () => {} });
      const start = button(m.container, 'start session');
      await act(async () => { start.click(); start.click(); });
      await settle();
      assert.deepStrictEqual(posts(), [`/api/sessions/${SID}/proposals/task_0000000a/start`]);
      assert.deepStrictEqual(texts(m.container, '.qp-actions button'), ['starting…', 'do it here', 'hide']);
      assert.ok([...m.container.querySelectorAll<HTMLButtonElement>('.qp-actions button, .qp-head .qp-min')].every(b => b.disabled), 'an action is still on');
      list = [task({ state: 'started', startedIn: 'dashboard', sessionId: NEW })];
      await act(async () => { release({ sessionId: NEW }); });
      await settle();
      assert.deepStrictEqual(texts(m.container, '.qp-badge'), ['started']);
      assert.strictEqual($(m.container, 'a.md-link').textContent, 'open chat');
      await done(m);
    }));

    tally(await test('a refused start shows the server\'s text and leaves the panel usable; an account refusal (409 with no start named) too', async () => {
      for (const [status, error] of [[503, 'The folder this task was proposed in did not answer. Try again in a moment.'], [409, 'Pick an account first.']] as const) {
        onStart = () => json({ error }, status);
        const m = await mount([task()]);
        await click(button(m.container, 'start session'));
        assert.deepStrictEqual(texts(m.container, '.qp-refused'), [error]);
        assert.strictEqual(button(m.container, 'start session').disabled, false);
        await done(m);
      }
    }));

    tally(await test('either 409 asks for the list again: a start elsewhere turns into its line, a closed task goes away', async () => {
      onStart = () => { list = [task({ state: 'started', startedIn: 'app', sessionId: NEW })]; return json({ error: 'already started', startedIn: 'app', sessionId: NEW }, 409); };
      const m = await mount([task()]);
      let before = reads();
      await click(button(m.container, 'start session'));
      assert.strictEqual(reads(), before + 1);
      assert.deepStrictEqual(texts(m.container, '.qp-badge'), ['started in the app']);
      await done(m);
      onStart = () => { list = []; return json({ error: 'no longer open' }, 409); };
      const n = await mount([task()]);
      before = reads();
      await click(button(n.container, 'start session'));
      assert.strictEqual(reads(), before + 1);
      assert.strictEqual(n.container.innerHTML, '');
      await done(n);
    }));

    tally(await test('a lost reply does not say the start failed, and asks for the list again', async () => {
      onStart = () => { throw new Error('offline'); };
      const m = await mount([task()]);
      const before = reads();
      await click(button(m.container, 'start session'));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'Could not reach the server. It may be running — check Sessions before trying again.');
      assert.strictEqual(reads(), before + 1);
      await done(m);
    }));

    tally(await test('a token refusal shows the token box, whose save is sent with the next start; read-only shows its line', async () => {
      onStart = () => json({ error: 'bad token' }, 403);
      const m = await mount([task()]);
      await click(button(m.container, 'start session'));
      assert.strictEqual($(m.container, '.qp-token .qp-note').textContent, NEEDS_TOKEN_TEXT);
      await typeInto($<HTMLInputElement>(m.container, '.qp-token input'), 'example-token');
      await click(button(m.container, 'save'));
      onStart = () => json({ error: 'read-only from this network' }, 403);
      await click(button(m.container, 'start session'));
      const headers = new Headers(dom.calls.filter(c => c.init?.method === 'POST').at(-1)!.init!.headers);
      assert.strictEqual(headers.get('authorization'), 'Bearer example-token');
      assert.deepStrictEqual(texts(m.container, '.qp-token .qp-note'), [READ_ONLY_TEXT]);
      await done(m);
    }));

    tally(await test('three proposals: the newest is open below two one-line rows with start; a row\'s title opens that one', async () => {
      const m = await mount(three());
      assert.deepStrictEqual(openTitle(m.container), ['Build invoice export from its plan']);
      assert.deepStrictEqual(rows(m.container), ['Fix the two timing-dependent tests', 'Split the importer into modules']);
      assert.deepStrictEqual(texts(m.container, '.qpanel.task.min .qp-send'), ['start', 'start']);
      await click(m.container.querySelectorAll('.qpanel.task.min .qp-minrow')[1]);
      assert.deepStrictEqual(openTitle(m.container), ['Split the importer into modules']);
      assert.deepStrictEqual(rows(m.container), ['Fix the two timing-dependent tests', 'Build invoice export from its plan']);
      await done(m);
    }));

    tally(await test('a row\'s start starts that one; refused, the row opens to show why', async () => {
      const m = await mount(three());
      onStart = () => json({ error: 'too many launches in flight' }, 429);
      await click($(m.container, '.qpanel.task.min .qp-send'));
      assert.deepStrictEqual(posts(), [`/api/sessions/${SID}/proposals/task_0000000c/start`]);
      assert.deepStrictEqual(openTitle(m.container), ['Fix the two timing-dependent tests']);
      assert.deepStrictEqual(texts(m.container, '.qp-refused'), ['too many launches in flight']);
      await done(m);
    }));

    tally(await test('a refused start leaves the task the reader opened in place, and says why on its own line', async () => {
      const m = await mount(three());
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(r => { release = r; });
      await click($(m.container, '.qpanel.task.min .qp-send'));
      await click(m.container.querySelectorAll('.qpanel.task.min .qp-minrow')[1]);
      assert.deepStrictEqual(openTitle(m.container), ['Split the importer into modules']);
      await act(async () => { release(json({ error: 'too many launches in flight' }, 429)); });
      await settle();
      assert.deepStrictEqual(openTitle(m.container), ['Split the importer into modules']);
      const line = m.container.querySelectorAll('.qpanel.task')[0];
      assert.strictEqual($(line, '.qp-hint.one').textContent, 'Fix the two timing-dependent tests');
      assert.strictEqual($(line, '.qp-refused').textContent, 'too many launches in flight');
      await done(m);
    }));

    tally(await test('a start that fails later comes back open with its reason, not as a row that hides it', async () => {
      const m = await mount(three());
      const at = (over: Partial<TaskProposal>) => three().map(t => (t.taskId === 'task_0000000c' ? { ...t, ...over } : t));
      onStart = () => { list = at({ state: 'started', startedIn: 'dashboard', sessionId: NEW }); return { sessionId: NEW }; };
      await click($(m.container, '.qpanel.task.min .qp-send'));
      assert.deepStrictEqual(openTitle(m.container), ['Build invoice export from its plan']);
      list = at({ startError: 'The session did not start.' });
      await dom.tick();
      assert.deepStrictEqual(openTitle(m.container), ['Fix the two timing-dependent tests']);
      assert.deepStrictEqual(texts(m.container, '.qp-refused'), ['The session did not start.']);
      await done(m);
    }));

    tally(await test('do it here: absent without a composer; with one it hands the title over and sends nothing', async () => {
      const without = await mount([task()]);
      assert.deepStrictEqual(texts(without.container, '.qp-actions button'), ['start session', 'hide']);
      await done(without);
      const titles: string[] = [];
      const m = await mount([task()], { onDoHere: t => titles.push(t) });
      await click(button(m.container, 'do it here'));
      assert.deepStrictEqual(titles, ['Build invoice export from its plan']);
      assert.deepStrictEqual(posts(), []);
      await done(m);
    }));

    tally(await test('hide posts and takes the panel away at once; a refused hide shows why', async () => {
      const m = await mount([task()]);
      onHide = () => json({ error: 'hide failed' }, 500);
      await click(button(m.container, 'hide'));
      assert.deepStrictEqual(texts(m.container, '.qp-refused'), ['hide failed']);
      onHide = () => { list = []; return new Response(null, { status: 204 }); };
      await click(button(m.container, 'hide'));
      assert.deepStrictEqual(posts(), Array(2).fill(`/api/sessions/${SID}/proposals/task_0000000a/hide`));
      assert.strictEqual(m.container.innerHTML, '');
      await done(m);
    }));

    tally(await test('a poll and a new proposal leave the unfolded brief open and its task in place', async () => {
      const m = await mount(three().slice(1));
      await click($(m.container, '.qp-fold'));
      assert.ok(m.container.querySelector('.qp-plan:not(.clip)'), 'unfolded');
      await dom.tick();
      assert.ok(m.container.querySelector('.qp-plan:not(.clip)'), 'after a poll');
      list = three();
      await dom.tick();
      assert.deepStrictEqual(openTitle(m.container), ['Split the importer into modules']);
      assert.ok(m.container.querySelector('.qp-plan:not(.clip)'), 'after a new proposal');
      assert.strictEqual(rows(m.container).length, 2);
      await done(m);
    }));

    tally(await test('untouched, a new proposal is the open one', async () => {
      const m = await mount(three().slice(1));
      list = three();
      await dom.tick();
      assert.deepStrictEqual(openTitle(m.container), ['Build invoice export from its plan']);
      await done(m);
    }));

    tally(await test('minimised it is one line with start; a poll and a new proposal keep it so, and its title opens it again', async () => {
      const m = await mount(three().slice(1, 2));
      await click($(m.container, '.qp-head .qp-min'));
      assert.deepStrictEqual(openTitle(m.container), []);
      assert.deepStrictEqual(texts(m.container, '.qpanel.task.min .qp-send'), ['start']);
      await dom.tick();
      list = three().slice(0, 2);
      await dom.tick();
      assert.deepStrictEqual(rows(m.container), ['Split the importer into modules', 'Build invoice export from its plan']);
      await click($(m.container, '.qp-minrow'));
      assert.deepStrictEqual(openTitle(m.container), ['Split the importer into modules']);
      await done(m);
    }));

    tally(await test('the brief folds like a plan: the button and the box toggle it, a link in it does not', async () => {
      const m = await mount([task({ brief: 'Read [the notes](https://example.com/notes) first.' })]);
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'read all');
      assert.strictEqual($(m.container, '.qp-plan').getAttribute('aria-label'), 'Read the whole brief');
      await click($(m.container, '.qp-plan a'));
      assert.ok(m.container.querySelector('.qp-plan.clip'), 'a link folds nothing');
      await click($(m.container, '.qp-plan'));
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'collapse');
      await click($(m.container, '.qp-fold'));
      assert.ok(m.container.querySelector('.qp-plan.clip'));
      await done(m);
    }));

    tally(await test('phone: folded beside a question, plan or reply window, until it is opened; alone, or on a desktop, it starts open', async () => {
      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      const m = await mount([task()], { crowded: true });
      assert.deepStrictEqual(openTitle(m.container), []);
      await click($(m.container, '.qp-minrow'));
      assert.strictEqual(openTitle(m.container).length, 1);
      await dom.tick();
      assert.strictEqual(openTitle(m.container).length, 1, 'a poll does not fold it again');
      await done(m);
      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      const alone = await mount([task()]);
      assert.strictEqual(openTitle(alone.container).length, 1);
      await done(alone);
      const desk = await mount([task()], { crowded: true });
      assert.strictEqual(openTitle(desk.container).length, 1);
      await done(desk);
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
