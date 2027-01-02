/**
 * `RunNowPopover` mounted in a browser: what each button sends to `runNow`, and in which order against `onClose`. Run all sends no `only` at all, a pick
 * sends dirNames and never an empty list (the server reads `only: []` as a caller bug), and only a red pill (failed or timeout) counts as failed.
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom, type Mounted } from '../client-dom.js';
import type { RoutineCtl } from '../../client/src/components/routines/ctl.js';
import { createDeepLink } from '../../client/src/lib/deepLink.js';
import { jobPins, type JobPin } from '../../client/src/lib/routines.js';
import { routineRuns } from '../visual/fixtures/routines.js';
import type { RoutineJob, RoutineJobRow, RoutineRun, RoutineStep } from '../../shared/types.js';

const at = (month: number, day: number, hour = 0, minute = 0): string => new Date(2026, month - 1, day, hour, minute).toISOString();

function step(over: Partial<RoutineStep> = {}): RoutineStep {
  return {
    index: 0, repo: null, cwd: null, startedAt: at(4, 19, 6), endedAt: null, outcome: 'ok', ms: 1000, exit: 0, why: null, tail: null,
    costUsd: null, tokensIn: null, tokensOut: null, turns: null, model: null, sessionId: null, ...over
  };
}

function mkRun(over: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'r1', job: 'j', machine: 'mac', trigger: 'schedule', startedAt: at(4, 19, 6), endedAt: at(4, 19, 6, 1), ms: 38_000, late: false, state: 'ok',
    ok: 1, failed: 0, skipped: 0, total: 1, stopped: false, error: null, why: null, steps: [], ...over
  };
}

function mkJob(over: Partial<RoutineJob> = {}): RoutineJob {
  return {
    name: 'j', cron: '0 7 * * 1-5', run: 'shell', foreach: 'pinned', cwd: null, enabled: true, model: null, effort: null, permissionMode: null,
    allowedTools: null, maxTurns: null, timeoutMs: 600_000, when: null, body: 'x', script: 'x', ...over
  };
}

const PINS: JobPin[] = ['one', 'two', 'three', 'four', 'five'].map(name => ({ key: `-r-${name}`, name, where: null, path: `/r/${name}` }));

/** One pin per outcome the failed filter has to sort: ok, failed, timeout, skipped, and `five` with no step at all. */
const ROW: RoutineJobRow = {
  name: 'j', text: '', job: mkJob(), errors: [], mtimeMs: 0, installed: true, nextAt: null, running: null,
  last: mkRun({
    state: 'failed', ok: 1, failed: 2, skipped: 1, total: 4,
    steps: [
      step({ index: 0, repo: 'one', outcome: 'ok' }),
      step({ index: 1, repo: 'two', outcome: 'failed', exit: 2 }),
      step({ index: 2, repo: 'three', outcome: 'timeout', exit: null }),
      step({ index: 3, repo: 'four', outcome: 'skipped', exit: null })
    ]
  })
};

type Call = ['close'] | ['runNow', string, string[] | undefined];

function mkCtl(calls: Call[], over: Partial<RoutineCtl> = {}): RoutineCtl {
  const none = () => { throw new Error('not expected in this suite'); };
  return {
    now: new Date(2026, 3, 19, 12), machine: 'mac', dir: '/r', owner: true, locked: false, busy: new Set(), days: 7, phone: false, pins: [],
    permission: { mode: 'auto', ceiling: 'auto' },
    runNow: (name, only) => { calls.push(['runNow', name, only]); },
    stop: none, toggle: none, openSession: none, edit: none, reveal: none, copyLabel: none, allRuns: none,
    ...over
  };
}

const buttons = (root: ParentNode): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>('button')];

function byText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = buttons(root).find(b => b.textContent === text);
  if (!hit) throw new Error(`no button reads "${text}" (have: ${buttons(root).map(b => b.textContent).join(' | ')})`);
  return hit;
}

function pinRow(root: ParentNode, pin: string): HTMLElement {
  const hit = [...root.querySelectorAll<HTMLElement>('.rtn-prow')].find(r => r.querySelector('.rtn-pname')?.textContent === pin);
  if (!hit) throw new Error(`no row for pin ${pin}`);
  return hit;
}

export async function run(): Promise<number> {
  console.log('\n=== run-now popover component ===\n');
  const dom: Dom = installDom();
  const { default: RunNowPopover } = await import('../../client/src/components/routines/RunNowPopover.js');
  const { default: JobMenu } = await import('../../client/src/components/routines/JobMenu.js');
  const { default: JobFold } = await import('../../client/src/components/routines/JobFold.js');
  const { default: JobRows } = await import('../../client/src/components/routines/JobRows.js');
  const { default: RunsList } = await import('../../client/src/components/routines/RunsList.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Mounts with `onClose` and `runNow` writing to one list, so a case asserts the close-then-run order along with the arguments. */
  const mount = async (over: Partial<RoutineCtl> = {}): Promise<{ m: Mounted; calls: Call[] }> => {
    const calls: Call[] = [];
    const m = await render(h(RunNowPopover, { row: ROW, pins: PINS, ctl: mkCtl(calls, over), onClose: () => { calls.push(['close']); } }));
    return { m, calls };
  };

  try {
    tally(await test('desktop: Run all closes, then runs j with no only — undefined, not []', async () => {
      const { m, calls } = await mount();
      await click(byText($(m.container, '.rtn-pop'), 'Run all'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', undefined]]);
      assert.strictEqual((calls[1] as unknown[])[2], undefined);
      await m.unmount();
    }));

    tally(await test('desktop: Run the 2 failed sends their dirNames — a timeout is failed, skipped and never-run are not', async () => {
      const { m, calls } = await mount();
      await click(byText(m.container, 'Run the 2 failed'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', ['-r-two', '-r-three']]]);
      await m.unmount();
    }));

    tally(await test('desktop: the Run button on five\'s row sends five alone', async () => {
      const { m, calls } = await mount();
      await click(byText(pinRow(m.container, 'five'), 'Run'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', ['-r-five']]]);
      await m.unmount();
    }));

    tally(await test('phone, nothing ticked: Run selected is disabled and a click on it calls nothing', async () => {
      const { m, calls } = await mount({ phone: true });
      const btn = byText($(m.container, '.rtn-sheet'), 'Run selected');
      assert.strictEqual(btn.disabled, true);
      await click(btn);
      assert.deepStrictEqual(calls, []);
      await m.unmount();
    }));

    tally(await test('phone: tick five and one reads Run 2 selected; untick five and the click sends one alone', async () => {
      const { m, calls } = await mount({ phone: true });
      const box = (pin: string) => $<HTMLInputElement>(pinRow(m.container, pin), 'input[type=checkbox]');
      await click(box('five'));
      await click(box('one'));
      assert.strictEqual($(m.container, '.rtn-primary').textContent, 'Run 2 selected');
      await click(box('five'));
      await click(byText(m.container, 'Run 1 selected'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', ['-r-one']]]);
      await m.unmount();
    }));

    tally(await test('desktop: locked, or busy holding run:j, disables every button; busy holding run:k leaves Run all enabled', async () => {
      for (const [label, over] of [['locked', { locked: true }], ['busy run:j', { busy: new Set(['run:j']) }]] as const) {
        const { m } = await mount(over);
        const all = buttons(m.container);
        assert.strictEqual(all.length, 7, `${label}: 5 Run, Run the 2 failed, Run all`);
        assert.deepStrictEqual(all.filter(b => !b.disabled).map(b => b.textContent), [], label);
        await m.unmount();
      }
      const { m } = await mount({ busy: new Set(['run:k']) });
      assert.strictEqual(byText(m.container, 'Run all').disabled, false);
      await m.unmount();
    }));

    const APIS = [
      { dirName: '-w-api', name: 'api', path: '/w/api', listed: true, lastActiveMs: null }, { dirName: '-o-api', name: 'api', path: '/o/api', listed: true, lastActiveMs: null }
    ];
    const apiRow: RoutineJobRow = { ...ROW, last: mkRun({ state: 'failed', failed: 1, total: 2, steps: [
      step({ index: 0, repo: 'api', cwd: '/w/api' }), step({ index: 1, repo: 'api', cwd: '/o/api', outcome: 'failed', exit: 1 })
    ] }) };
    const mountApis = async (phone: boolean): Promise<{ m: Mounted; calls: Call[] }> => {
      const calls: Call[] = [];
      const ctl = mkCtl(calls, { phone, pins: APIS });
      return { m: await render(h(RunNowPopover, { row: apiRow, pins: jobPins('pinned', APIS), ctl, onClose: () => { calls.push(['close']); } })), calls };
    };

    tally(await test('desktop: two pins named api show their paths, and Run on the second sends its dirName alone (#852)', async () => {
      const { m, calls } = await mountApis(false);
      const rows = [...m.container.querySelectorAll<HTMLElement>('.rtn-prow')];
      assert.deepStrictEqual(rows.map(r => $(r, '.rtn-pwhere').textContent), ['/w/api', '/o/api']);
      await click(byText(rows[1], 'Run'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', ['-o-api']]]);
      await m.unmount();
    }));

    tally(await test('phone: ticking one of two pins named api leaves the other alone (#852)', async () => {
      const { m, calls } = await mountApis(true);
      const boxes = [...m.container.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
      await click(boxes[0]);
      assert.deepStrictEqual(boxes.map(b => b.checked), [true, false]);
      await click(byText(m.container, 'Run 1 selected'));
      assert.deepStrictEqual(calls, [['close'], ['runNow', 'j', ['-w-api']]]);
      await m.unmount();
    }));

    tally(await test('menu: "on one repo" follows the job file, not the last run (#852)', async () => {
      const offered = async (foreach: RoutineJob['foreach']): Promise<boolean> => {
        const m = await render(h(JobMenu, { row: { ...ROW, job: mkJob({ foreach }) }, ctl: mkCtl([]), onClose: () => {}, onRunOne: () => {} }));
        const hit = buttons(m.container).some(b => b.textContent === 'Run now on one repo…');
        await m.unmount();
        return hit;
      };
      assert.strictEqual(await offered(null), false, 'a single cwd, though the last run fanned out');
      assert.strictEqual(await offered(['one']), true);
    }));

    tally(await test('Runs list and job fold: run again on the second of two steps named api sends its dirName (#852)', async () => {
      dom.onFetch(url => (url.startsWith('/api/routines/runs') ? { ...routineRuns, matched: 1, runs: [apiRow.last] } : new Response('{}', { status: 404 })));
      const calls: Call[] = [];
      const ctl = mkCtl(calls, { pins: APIS });
      const query = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
      for (const el of [h(RunsList, { query, rows: [apiRow], ctl, focusRun: null, takeReveal: () => false, onClearFilters: () => {} }), h(JobFold, { row: apiRow, ctl, runBtn: null })]) {
        const m = await render(el);
        await act(async () => { await new Promise(r => setTimeout(r, 20)); });
        await click(byText(m.container, 'run again'));
        await m.unmount();
      }
      assert.deepStrictEqual(calls, [['runNow', 'j', ['-o-api']], ['runNow', 'j', ['-o-api']]]);
    }));

    tally(await test('the failed pin is gone and its twin stays: no run again in either list, and no Run the 1 failed (#852)', async () => {
      const calls: Call[] = [];
      const [, oss] = APIS;
      const row: RoutineJobRow = { ...ROW, last: mkRun({ state: 'failed', failed: 1, steps: [step({ repo: 'api', cwd: '/w/api', outcome: 'failed', exit: 1 })] }) };
      dom.onFetch(url => (url.startsWith('/api/routines/runs') ? { ...routineRuns, matched: 1, runs: [row.last] } : new Response('{}', { status: 404 })));
      const query = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
      const ctl = mkCtl(calls, { pins: [oss] });
      for (const el of [h(RunsList, { query, rows: [row], ctl, focusRun: null, takeReveal: () => false, onClearFilters: () => {} }), h(JobFold, { row, ctl, runBtn: null })]) {
        const m = await render(el);
        await act(async () => { await new Promise(r => setTimeout(r, 20)); });
        assert.match(m.container.textContent ?? '', /exit 1/, 'the step is drawn');
        assert.strictEqual(buttons(m.container).some(b => b.textContent === 'run again'), false);
        await m.unmount();
      }
      for (const phone of [false, true]) {
        const m = await render(h(RunNowPopover, { row, pins: jobPins('pinned', [oss]), ctl: mkCtl(calls, { pins: [oss], phone }), onClose: () => {} }));
        assert.match(m.container.textContent ?? '', /exit 1/);
        assert.doesNotMatch(m.container.textContent ?? '', /Run the/);
        await m.unmount();
      }
    }));

    tally(await test('Runs list: a page of 100, `Show 100 more` up to 1000, and back to 100 when a filter changes (#1007)', async () => {
      const wait = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
      let matched = 250;
      dom.onFetch(url => {
        const limit = Number(new URL(url, 'http://x').searchParams.get('limit'));
        return { ...routineRuns, matched, runs: Array.from({ length: Math.min(limit, matched) }, (_, i) => mkRun({ id: `r${i}` })) };
      });
      const lastUrl = () => dom.calls.at(-1)?.url;
      const base = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
      const list = (over: object = {}, focusRun: string | null = null) =>
        h(RunsList, { query: { ...base, ...over }, rows: [ROW], ctl: mkCtl([]), focusRun, takeReveal: () => false, onClearFilters: () => {} });
      const legend = (m: Mounted) => $(m.container, '.rtn-legend').textContent ?? '';
      const more = (m: Mounted) => buttons(m.container).some(b => b.textContent === 'Show 100 more');

      const m = await render(list({}, 'r7'));
      await wait();
      assert.strictEqual(lastUrl(), '/api/routines/runs?days=7&limit=100&focus=r7', 'the linked run is asked for by name');
      assert.match(legend(m), /showing 100 of 250/);
      await click(byText(m.container, 'Show 100 more'));
      await wait();
      assert.strictEqual(lastUrl(), '/api/routines/runs?days=7&limit=200&focus=r7');
      assert.match(legend(m), /showing 200 of 250/);
      await click(byText(m.container, 'Show 100 more'));
      await wait();
      assert.doesNotMatch(legend(m), /showing/, 'every match is on the page');
      assert.strictEqual(more(m), false);

      matched = 1200;
      await m.rerender(list({ outcome: 'failed' }, 'r7'));
      await wait();
      assert.strictEqual(lastUrl(), '/api/routines/runs?days=7&limit=100&outcome=failed&focus=r7', 'a changed filter starts at one page');
      await m.rerender(list({}, 'r7'));
      await wait();
      assert.strictEqual(lastUrl(), '/api/routines/runs?days=7&limit=100&focus=r7', 'and so does going back to the first one');
      for (let i = 0; i < 9; i++) {
        await click(byText(m.container, 'Show 100 more'));
        await wait();
      }
      assert.match(legend(m), /showing 1000 of 1200/);
      assert.match(legend(m), /pick a job or a shorter window to see older runs/);
      assert.strictEqual(more(m), false, 'the server sends no more than 1000');
      await m.unmount();
    }));

    tally(await test('Runs list: a linked run is scrolled to once per page, by the first mount that has its row (#1045)', async () => {
      const scrolls: string[] = [];
      dom.window.Element.prototype.scrollIntoView = function (this: { className: string }) { scrolls.push(this.className); };
      const link = createDeepLink({ location: { search: '?view=routines&run=r3', pathname: '/' }, history: { replaceState: () => {} } });
      const query = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
      /** One visit to the Runs page: mount, let the answer land, count the scrolls so far, leave. */
      const visit = async (ids: string[]): Promise<number> => {
        dom.onFetch(() => ({ ...routineRuns, matched: ids.length, runs: ids.map(id => mkRun({ id })) }));
        const m = await render(h(RunsList, { query, rows: [ROW], ctl: mkCtl([]), focusRun: link.run(), takeReveal: link.takeRunReveal, onClearFilters: () => {} }));
        await act(async () => { await new Promise(r => setTimeout(r, 20)); });
        assert.strictEqual(m.container.querySelectorAll('.rtn-runrow:not(.rtn-head)').length, ids.length, 'the answer is drawn');
        await m.unmount();
        return scrolls.length;
      };
      assert.strictEqual(await visit(['r1', 'r2']), 0, 'an answer without the run does not spend the reveal');
      assert.strictEqual(await visit(['r1', 'r2', 'r3']), 1);
      assert.strictEqual(await visit(['r1', 'r2', 'r3']), 1, 'coming back does not jump to it again');
    }));

    tally(await test('Runs list and job fold: no Show more when every match is on the page; the fold asks for limit=16 and draws the server\'s median (#1007)', async () => {
      const stats = { ...routineRuns.stats, medianMs: 90_000 };
      dom.onFetch(() => ({ stats, matched: 1, runs: [ROW.last] }));
      const query = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
      const list = await render(h(RunsList, { query, rows: [ROW], ctl: mkCtl([]), focusRun: null, takeReveal: () => false, onClearFilters: () => {} }));
      await act(async () => { await new Promise(r => setTimeout(r, 20)); });
      assert.doesNotMatch(list.container.textContent ?? '', /showing|Show 100 more/);
      await list.unmount();

      const fold = await render(h(JobFold, { row: ROW, ctl: mkCtl([]), runBtn: null }));
      await act(async () => { await new Promise(r => setTimeout(r, 20)); });
      assert.strictEqual(dom.calls.at(-1)?.url, '/api/routines/runs?days=7&limit=16&job=j');
      assert.match(fold.container.textContent ?? '', /1m 30s median/);
      await fold.unmount();
    }));

    tally(await test('no pins: the popover and the phone sheet both say so (#852)', async () => {
      for (const phone of [false, true]) {
        const m = await render(h(RunNowPopover, { row: ROW, pins: [], ctl: mkCtl([], { phone }), onClose: () => {} }));
        assert.match(m.container.textContent ?? '', /No pinned repos on this machine\./, phone ? 'phone' : 'desktop');
        await m.unmount();
      }
    }));

    tally(await test('editor: two pins named api are two chips that switch alone and are written as dirNames (#852)', async () => {
      const texts: string[] = [];
      const props = (text: string) => ({ text, onText: (s: string) => { texts.push(s); }, toolName: '', onToolName: () => {}, onNoDay: () => {}, errors: [], readOnly: false, ctl: mkCtl([], { pins: APIS }), onFile: () => {} });
      const m = await render(h(JobRows, props('---\ncron: manual\nrun: shell\nforeach: [-w-api]\n---\n```bash\ntrue\n```\n')));
      await click(buttons(m.container).find(b => b.textContent?.startsWith('Repos'))!);
      const chips = () => [...m.container.querySelectorAll<HTMLButtonElement>('.rtn-pick')];
      assert.deepStrictEqual(chips().map(c => [c.textContent, c.getAttribute('aria-pressed')]), [['api /w/api', 'true'], ['api /o/api', 'false']]);
      await click(chips()[1]);
      assert.match(texts[0], /^foreach: \[-w-api, -o-api\]$/m);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
