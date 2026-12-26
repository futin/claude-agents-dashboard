/** The session sidecar cards mounted in a browser: `OriginBadge`'s four routes, `PrCard`'s live / ended / unavailable shapes and its phone fold, `TasksCard`'s
 * progress, status line, fold and once-only scroll to the live task, and `SessionDetail`'s loading, failed and agent-timeline states off its poll. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, json, render, test, type Dom } from '../client-dom.js';
import { sessions } from '../visual/fixtures/sessions.js';
import type { AgentJob, ConnectionOrigin, Session, SessionDetail as Detail, SessionPrInfo, SessionPrLive, SessionTask } from '../../shared/types.js';

const task = (id: string, status: SessionTask['status'], activeForm: string | null = null): SessionTask => ({ id, subject: `do ${id}`, status, activeForm });

const live = (over: Partial<SessionPrLive> = {}): SessionPrLive => ({
  state: 'open', title: 'T', head: 'feat/x', base: 'main', checks: { passed: 2, failed: 0, running: 1, total: 3 }, review: 'approved', merge: 'clean',
  endedAt: null, ...over
});
const pr = (over: Partial<SessionPrInfo> = {}): SessionPrInfo => ({
  url: 'https://github.com/o/r/pull/7', number: 7, repo: 'o/r', title: 'Add thing', live: live(), unavailable: null, ...over
});

const agent = (over: Partial<AgentJob>): AgentJob => ({
  id: 'a', type: '', description: 'desc', status: 'done', startedAt: null, endedAt: null, durationMs: null, tokens: null, agentId: null, toolUses: null,
  ...over
});

// Elements are compared as booleans (`assert.ok(a === b)`), never handed to `strictEqual`: inspecting a happy-dom node on failure hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== session cards components ===\n');
  const dom: Dom = installDom();
  const { OriginBadge } = await import('../../client/src/components/OriginBadge.js');
  const { PrCard } = await import('../../client/src/components/PrCard.js');
  const { TasksCard } = await import('../../client/src/components/TasksCard.js');
  const { SessionDetail } = await import('../../client/src/components/SessionDetail.js');
  const { _resetServerClock } = await import('../../client/src/lib/serverClock.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('OriginBadge: one pill per route with its label and tooltip; no origin or an unknown value draws nothing', async () => {
      const want: [ConnectionOrigin, string][] = [['local', 'local'], ['lan', 'LAN'], ['tailnet', 'tailnet'], ['unknown', 'public']];
      for (const [origin, text] of want) {
        const m = await render(h(OriginBadge, { origin }));
        const pill = $(m.container, '.ra-pill');
        assert.strictEqual(pill.className, `ra-pill off origin o-${origin}`);
        assert.strictEqual(pill.textContent, text);
        assert.ok(pill.querySelector('.ra-dot'), 'dot drawn');
        assert.ok((pill.getAttribute('title') ?? '').length > 0, 'tooltip set');
        await m.unmount();
      }
      const none = await render(h(OriginBadge, {}));
      assert.strictEqual(none.container.innerHTML, '');
      await none.rerender(h(OriginBadge, { origin: 'bogus' as ConnectionOrigin }));
      assert.strictEqual(none.container.innerHTML, '');
      await none.unmount();
    }));

    tally(await test('PrCard: null draws nothing', async () => {
      const m = await render(h(PrCard, { pr: null }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('PrCard: an open PR draws head, title link, ref, checks bar and the three rows; the band folds and unfolds', async () => {
      const m = await render(h(PrCard, { pr: pr() }));
      const card = $(m.container, '.pr-kv');
      assert.strictEqual(card.className, 'kv pr-kv folded');
      assert.strictEqual($(card, '.pr-top .k').textContent, 'PR #7');
      assert.ok(card.querySelector('.pr-top .pr-glyph'), 'glyph drawn');
      assert.strictEqual($(card, '.pr-top .pr-state').className, 'pr-state open');
      assert.strictEqual($(card, '.pr-top .pr-state').textContent, 'Open');
      const a = $<HTMLAnchorElement>(card, 'a.pr-title');
      assert.deepStrictEqual([a.textContent, a.getAttribute('href'), a.getAttribute('target')], ['Add thing', 'https://github.com/o/r/pull/7', '_blank']);
      assert.strictEqual($(card, '.pr-ref').textContent, 'feat/x → main');
      assert.strictEqual($(card, '.pr-band .line').textContent, '2/3 checks · approved');
      const rows = [...card.querySelectorAll('.pr-rows .pr-row')].map(r => r.textContent);
      assert.deepStrictEqual(rows, ['Checks 2 of 3 passed · 1 running', 'Review Approved', 'Merge No conflicts']);
      assert.strictEqual(card.querySelectorAll('.pr-checks i').length > 0, true);
      const band = $(card, 'button.pr-band');
      assert.strictEqual(band.getAttribute('aria-expanded'), 'false');
      assert.ok(band.querySelector('.chev-down'));
      await click(band);
      assert.strictEqual(card.className, 'kv pr-kv');
      assert.strictEqual(band.getAttribute('aria-expanded'), 'true');
      assert.ok(band.querySelector('.chev-up'));
      await click(band);
      assert.strictEqual(card.className, 'kv pr-kv folded');
      await m.unmount();
    }));

    tally(await test('PrCard: an open PR with no checks has no checks bar; a missing title reads as a dash', async () => {
      const m = await render(h(PrCard, { pr: pr({ title: null, live: live({ checks: null, review: 'none', merge: 'conflicts', state: 'draft' }) }) }));
      assert.strictEqual($(m.container, 'a.pr-title').textContent, '—');
      assert.ok(m.container.querySelector('.pr-checks') === null, 'no checks bar');
      const rows = [...m.container.querySelectorAll('.pr-rows .pr-row')].map(r => r.textContent);
      assert.deepStrictEqual(rows, ['Checks None', 'Review Not requested', 'Merge Conflicts with main']);
      assert.strictEqual($(m.container, '.pr-top .pr-state').textContent, 'Draft');
      await m.unmount();
    }));

    tally(await test('PrCard: a merged or closed PR draws the ended line and no check rows', async () => {
      const m = await render(h(PrCard, { pr: pr({ live: live({ state: 'merged', endedAt: null }) }) }));
      assert.strictEqual($(m.container, '.pr-ended').textContent, 'into main');
      assert.ok(m.container.querySelector('.pr-checks') === null);
      assert.strictEqual(m.container.querySelectorAll('.pr-rows .pr-row').length, 1);
      await m.rerender(h(PrCard, { pr: pr({ live: live({ state: 'closed' }) }) }));
      assert.strictEqual($(m.container, '.pr-ended').textContent, 'not merged');
      assert.strictEqual($(m.container, '.pr-top .pr-state').className, 'pr-state closed');
      await m.unmount();
    }));

    tally(await test('PrCard: no live facts — no state pill, the repo as ref, and the unavailable reason (gh failed by default)', async () => {
      const m = await render(h(PrCard, { pr: pr({ live: null, unavailable: 'not logged in' }) }));
      assert.ok(m.container.querySelector('.pr-state') === null, 'no pill');
      assert.strictEqual($(m.container, '.pr-ref').textContent, 'o/r');
      assert.strictEqual($(m.container, '.pr-rows .pr-row').textContent, 'Status unavailable · not logged in');
      assert.strictEqual($(m.container, '.pr-row b').className, 'dim');
      assert.strictEqual($(m.container, '.pr-band .line').textContent, 'status unavailable');
      await m.rerender(h(PrCard, { pr: pr({ live: null, unavailable: null }) }));
      assert.strictEqual($(m.container, '.pr-rows .pr-row').textContent, 'Status unavailable · gh failed');
      await m.unmount();
    }));

    tally(await test('TasksCard: no tasks or an empty list draws nothing', async () => {
      const m = await render(h(TasksCard, { tasks: null, plan: null }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.rerender(h(TasksCard, { tasks: [], plan: null }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('TasksCard: a live task — counts, the live line, the track, one glyph per kind, no status line; the fold toggles', async () => {
      const tasks = [task('1', 'completed'), task('2', 'in_progress', 'Doing two'), task('3', 'pending')];
      const m = await render(h(TasksCard, { tasks, plan: null }));
      const card = $(m.container, '.tasks-kv');
      assert.strictEqual(card.className, 'kv tasks-kv folded');
      assert.deepStrictEqual([...card.querySelectorAll('.k > span')].map(s => s.textContent), ['Tasks', '1 / 3']);
      assert.ok(card.querySelector('.k > span')?.getAttribute('title') === null, 'no plan tooltip');
      assert.strictEqual($(card, '.tf-k').textContent, 'Tasks');
      assert.strictEqual($(card, '.tf-n').textContent, '1/3');
      assert.strictEqual($(card, '.tf-line').className, 'tf-line live');
      assert.strictEqual($(card, '.tf-line').textContent, 'Doing two');
      assert.strictEqual($(card, '.track .fill').className, 'fill');
      assert.strictEqual($(card, '.track .fill').getAttribute('style'), 'width: 33%;');
      assert.ok(card.querySelector('.task-status') === null, 'no status line mid-run');
      const lis = [...card.querySelectorAll('.task-list li')];
      assert.deepStrictEqual(lis.map(l => l.className), ['done', 'live', 'todo']);
      assert.deepStrictEqual(lis.map(l => l.getAttribute('data-task-id')), ['1', '2', '3']);
      assert.deepStrictEqual(lis.map(l => l.getAttribute('aria-current')), [null, 'step', null]);
      assert.deepStrictEqual(lis.map(l => $(l, '.g').textContent), ['✓', '', '○']);
      assert.ok(lis[1].querySelector('.task-dot'), 'live dot');
      assert.strictEqual($(lis[2], '.tsub').textContent, 'do 3');
      const fold = $(card, 'button.task-fold');
      await click(fold);
      assert.strictEqual(card.className, 'kv tasks-kv');
      assert.strictEqual(fold.getAttribute('aria-expanded'), 'true');
      assert.ok(fold.querySelector('.chev-up'));
      await m.unmount();
    }));

    tally(await test('TasksCard: a plan names the head (date prefix stripped, full name as tooltip); not started and all done get their status line', async () => {
      const m = await render(h(TasksCard, { tasks: [task('1', 'pending'), task('2', 'pending')], plan: '2026-12-01-big-plan' }));
      const head = $(m.container, '.k > span');
      assert.strictEqual(head.textContent, 'Plan · big-plan');
      assert.strictEqual(head.getAttribute('title'), '2026-12-01-big-plan');
      assert.strictEqual($(m.container, '.tf-k').textContent, 'Plan');
      assert.strictEqual($(m.container, '.tf-line').textContent, 'Next: do 1');
      assert.strictEqual($(m.container, '.task-status').className, 'task-status idle');
      assert.strictEqual($(m.container, '.task-status').textContent, 'Not started');
      await m.rerender(h(TasksCard, { tasks: [task('1', 'completed')], plan: null }));
      assert.strictEqual($(m.container, '.task-status').className, 'task-status');
      assert.strictEqual($(m.container, '.task-status').textContent, '✓ All tasks done');
      assert.strictEqual($(m.container, '.track .fill').className, 'fill done');
      assert.strictEqual($(m.container, '.tf-line').textContent, 'All done');
      // One done, one pending: neither all done nor not started.
      await m.rerender(h(TasksCard, { tasks: [task('1', 'completed'), task('2', 'pending')], plan: null }));
      assert.ok(m.container.querySelector('.task-status') === null);
      await m.unmount();
    }));

    tally(await test('TasksCard: scrolls the list to the live task once it has geometry, and only once per instance', async () => {
      // happy-dom lays nothing out, so geometry is stubbed: every row 20px high and 140px from the list top, the list 0px high until unfolded.
      const proto = dom.window.HTMLElement.prototype as unknown as object;
      const geo = { clientHeight: 0, offsetTop: 140, offsetHeight: 20 };
      const saved = Object.fromEntries(Object.keys(geo).map(k => [k, Object.getOwnPropertyDescriptor(proto, k)]));
      for (const k of Object.keys(geo) as (keyof typeof geo)[]) Object.defineProperty(proto, k, { configurable: true, get: () => geo[k] });
      try {
        const tasks = [task('1', 'completed'), task('2', 'in_progress'), task('3', 'pending')];
        const m = await render(h(TasksCard, { tasks, plan: null }));
        const list = $(m.container, '.task-list');
        assert.strictEqual(list.scrollTop, 0, 'a list with no height defers the scroll');
        geo.clientHeight = 100;
        await click($(m.container, 'button.task-fold'));
        assert.strictEqual(list.scrollTop, 100, 'centred on unfold: 140 - (100 - 20) / 2');
        list.scrollTop = 7;
        await m.rerender(h(TasksCard, { tasks: [task('1', 'completed'), task('2', 'completed'), task('3', 'in_progress')], plan: null }));
        assert.strictEqual(list.scrollTop, 7, 'a later poll with a new live task does not pull the reader back');
        await m.unmount();

        // Every task done: no target, nothing scrolls.
        const m3 = await render(h(TasksCard, { tasks: [task('1', 'completed')], plan: null }));
        assert.strictEqual($(m3.container, '.task-list').scrollTop, 0);
        await m3.unmount();
      } finally {
        for (const [k, d] of Object.entries(saved)) {
          if (d) Object.defineProperty(proto, k, d);
          else delete (proto as Record<string, unknown>)[k];
        }
      }
    }));

    tally(await test('TasksCard: a list that changes size or gets its font re-centres on the live task until the reader takes over', async () => {
      // The drawer's Tokens spent and PR cards answer after the first paint and take their height from this list.
      const proto = dom.window.HTMLElement.prototype as unknown as object;
      const geo = { clientHeight: 254, offsetTop: 196, offsetHeight: 44 };
      const saved = Object.fromEntries(Object.keys(geo).map(k => [k, Object.getOwnPropertyDescriptor(proto, k)]));
      for (const k of Object.keys(geo) as (keyof typeof geo)[]) Object.defineProperty(proto, k, { configurable: true, get: () => geo[k] });
      const g = globalThis as Record<string, unknown>;
      const savedRo = g.ResizeObserver;
      const observers = new Set<{ el: Element | null; fire: () => void }>();
      g.ResizeObserver = class {
        el: Element | null = null;
        constructor(readonly fire: () => void) {}
        observe(el: Element) { this.el = el; observers.add(this); }
        disconnect() { observers.delete(this); }
      };
      const fonts = new dom.window.EventTarget() as unknown as EventTarget;
      Object.defineProperty(dom.window.document, 'fonts', { configurable: true, value: fonts });
      const resize = (el: Element) => { for (const o of observers) if (o.el === el) o.fire(); };
      const tasks = [task('1', 'completed'), task('2', 'in_progress'), task('3', 'pending')];
      try {
        for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
          geo.clientHeight = 254;
          geo.offsetTop = 196;
          const m = await render(h(TasksCard, { tasks, plan: null }));
          const list = $(m.container, '.task-list');
          assert.strictEqual(list.scrollTop, 91, 'centred in the tall list: 196 - (254 - 44) / 2');
          geo.clientHeight = 130;
          resize(list);
          assert.strictEqual(list.scrollTop, 153, 'a late sibling card shrank the list: 196 - (130 - 44) / 2');
          geo.offsetTop = 213;
          fonts.dispatchEvent(new Event('loadingdone'));
          assert.strictEqual(list.scrollTop, 170, 'the web font wrapped a row above onto a second line');

          list.dispatchEvent(new dom.window.Event(type, { bubbles: true }) as unknown as Event);
          list.scrollTop = 7;
          geo.clientHeight = 100;
          resize(list);
          fonts.dispatchEvent(new Event('loadingdone'));
          assert.strictEqual(list.scrollTop, 7, `${type}: the reader has the list now`);
          await m.unmount();
          assert.strictEqual(observers.size, 0, 'unmounting stops the observer');
        }
      } finally {
        g.ResizeObserver = savedRo;
        delete (dom.window.document as unknown as Record<string, unknown>).fonts;
        for (const [k, d] of Object.entries(saved)) {
          if (d) Object.defineProperty(proto, k, d);
          else delete (proto as Record<string, unknown>)[k];
        }
      }
    }));

    tally(await test('SessionDetail: loading while the first answer is out; a failed first answer says so', async () => {
      dom.onFetch(() => new Promise(() => {}));
      const m = await render(h(SessionDetail, { id: 'abc' }));
      assert.strictEqual($(m.container, '.detail-empty').textContent, 'Loading agents…');
      assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/abc');
      await m.unmount();
      dom.onFetch(() => json({}, 404));
      const m2 = await render(h(SessionDetail, { id: 'a b' }));
      assert.strictEqual(dom.calls.at(-1)?.url, '/api/sessions/a%20b');
      assert.strictEqual($(m2.container, '.detail-empty').textContent, 'Couldn’t read this session.');
      await m2.unmount();
    }));

    tally(await test('SessionDetail: the summary, one row per agent with its type, meta and bar, the axis; clicks stay inside the panel', async () => {
      const now = Date.now();
      const iso = (ago: number) => new Date(now - ago).toISOString();
      const detail: Detail = {
        id: 'abc', running: 1, finished: 1, agents: [
          agent({ id: 'r', type: 'Explore', description: 'look', status: 'running', startedAt: iso(10_000), tokens: 1500, toolUses: 3 }),
          agent({ id: 'd', type: 'general-purpose', description: 'build', status: 'done', startedAt: iso(20_000), endedAt: iso(15_000), durationMs: 5000 }),
          agent({ id: 'n', description: 'no start', status: 'done' })
        ]
      };
      dom.onFetch(() => detail);
      let outer = 0;
      const m = await render(h('div', { onClick: () => { outer++; } }, h(SessionDetail, { id: 'abc' })));
      assert.deepStrictEqual([...m.container.querySelectorAll('.detail-sum span')].map(s => s.textContent), ['1 running', '·', '1 finished', '3 agents']);
      const blocks = [...m.container.querySelectorAll('.agent-block')];
      assert.strictEqual(blocks.length, 3);
      assert.deepStrictEqual(blocks.map(b => $(b, '.ag-pill').className), ['ag-pill running', 'ag-pill done', 'ag-pill done']);
      assert.deepStrictEqual(blocks.map(b => $(b, '.ag-pill').textContent), ['running', 'done', 'done']);
      assert.deepStrictEqual(blocks.map(b => b.querySelector('.ag-type')?.textContent ?? null), ['Explore', null, null]);
      assert.deepStrictEqual(blocks.map(b => $(b, '.ag-desc').textContent), ['look', 'build', 'no start']);
      assert.ok(($(blocks[0], '.ag-dur').textContent ?? '').startsWith('1.5k tok · 3 tools'), $(blocks[0], '.ag-dur').textContent ?? '');
      assert.deepStrictEqual(blocks.map(b => b.querySelector('.tl-bar')?.className ?? null), ['tl-bar running', 'tl-bar', null]);
      const axis = [...m.container.querySelectorAll('.tl-axis span')].map(s => s.textContent);
      assert.strictEqual(axis[0], '0s');
      assert.strictEqual(axis.length, 2);
      await click($(m.container, '.agent'));
      assert.strictEqual(outer, 0, 'click stopped at the panel');
      await m.unmount();
    }));

    tally(await test('SessionDetail: no agents draws only the summary; agents with no start draw no bars and no axis', async () => {
      dom.onFetch(() => ({ id: 'abc', running: 0, finished: 0, agents: [] }));
      const m = await render(h(SessionDetail, { id: 'abc' }));
      assert.strictEqual($(m.container, '.ds-total').textContent, '0 agents');
      assert.ok(m.container.querySelector('.agents') === null);
      await m.unmount();
      dom.onFetch(() => ({ id: 'x', running: 0, finished: 1, agents: [agent({ id: 'n' })] }));
      const m2 = await render(h(SessionDetail, { id: 'x' }));
      assert.strictEqual(m2.container.querySelectorAll('.agent-block').length, 1);
      assert.ok(m2.container.querySelector('.tl-track') === null, 'no bar');
      assert.ok(m2.container.querySelector('.tl-axis') === null, 'no axis');
      await m2.unmount();
    }));

    for (const [way, offMs] of [['behind', -60_000], ['ahead', 60_000]] as const) {
      tally(await test(`SessionDetail: a 30 s agent reads 30s with a full bar on a browser 60 s ${way}`, async () => {
        const realNow = Date.now;
        const serverMs = Date.UTC(2026, 11, 23, 12, 0, 0);
        Date.now = () => serverMs + offMs;
        try {
          const detail: Detail = {
            id: 'abc', running: 1, finished: 0, agents: [agent({ id: 'r', status: 'running', startedAt: new Date(serverMs - 30_000).toISOString() })]
          };
          dom.onFetch(() => new Response(JSON.stringify(detail), { headers: { 'content-type': 'application/json', date: new Date(serverMs).toUTCString() } }));
          const m = await render(h(SessionDetail, { id: 'abc' }));
          assert.strictEqual($(m.container, '.ag-dur').textContent, '30s');
          assert.strictEqual($(m.container, '.tl-bar').style.width, '100%');
          assert.strictEqual([...m.container.querySelectorAll('.tl-axis span')].at(-1)?.textContent, '30s');
          await m.unmount();
        } finally { Date.now = realNow; _resetServerClock(); }
      }));
    }

    const { BoardView } = await import('../../client/src/components/sessions/BoardView.js');
    const { TilesView } = await import('../../client/src/components/sessions/TilesView.js');
    const { TriageView } = await import('../../client/src/components/sessions/TriageView.js');
    const worktree: Session = {
      ...sessions.sessions[0]!, id: 'wt', status: 'working', sessionName: 'Rate limits', project: 'zen-joliot-19719c', repo: 'backlog-manager'
    };
    // Triage draws a session that needs you as a hero (`Tags`) and a working one as a compact row with a pill of its own, so both are mounted.
    const views = [
      ['Board', BoardView, worktree, '.sname'], ['Tiles', TilesView, worktree, '.nm'],
      ['Triage hero', TriageView, { ...worktree, status: 'question' } as Session, 'b'], ['Triage row', TriageView, worktree, '.nm']
    ] as const;
    for (const [name, View, base, title] of views) {
      const mount = (over: Partial<Session>) => render(h(View, {
        sessions: [{ ...base, ...over }], launching: [], expanded: new Set<string>(), onToggle: () => {}, onOpenChat: () => {}
      }));
      tally(await test(`${name}: a named worktree session's pill shows its repo, the project without one; an unnamed one is titled by its folder, no pill`, async () => {
        dom.onFetch(() => json({}, 404));
        const named = await mount({});
        assert.deepStrictEqual([...named.container.querySelectorAll('.proj-pill')].map(e => e.textContent), ['backlog-manager']);
        await named.unmount();
        const main = await mount({ project: 'mango', repo: null });
        assert.deepStrictEqual([...main.container.querySelectorAll('.proj-pill')].map(e => e.textContent), ['mango']);
        await main.unmount();
        const bare = await mount({ sessionName: null });
        assert.ok(bare.container.querySelector('.proj-pill') === null, 'no pill without a name');
        assert.strictEqual($(bare.container, title).textContent, 'zen-joliot-19719c');
        await bare.unmount();
      }));
    }
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
