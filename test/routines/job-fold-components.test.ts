/**
 * `JobFold` mounted in a browser: the run log a Jobs row opens into. What a line, a step row and a folded repeat hold, which lines open and stay open across
 * polls, and what the links call. Both width layouts are in the DOM and CSS picks one, so a case tells them apart by `.rtn-hide` (wide) and `.rtn-phone`.
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, blur, click, installDom, json, render, settle, test, type Dom, type Mounted } from '../client-dom.js';
import type { RoutineCtl } from '../../client/src/components/routines/ctl.js';
import { routineRuns } from '../visual/fixtures/routines.js';
import type { PinRow, RoutineJob, RoutineJobRow, RoutineRun, RoutineStep } from '../../shared/types.js';

const at = (month: number, day: number, hour = 0, minute = 0): string => new Date(2026, month - 1, day, hour, minute).toISOString();
const NOW = new Date(2026, 3, 19, 12);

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

const JOB: RoutineJob = {
  name: 'j', cron: '0 * * * *', run: 'shell', foreach: 'pinned', cwd: null, enabled: true, model: null, effort: null, permissionMode: null,
  allowedTools: null, maxTurns: null, timeoutMs: 600_000, when: null, body: 'x', script: 'x'
};
const ROW: RoutineJobRow = { name: 'j', text: '', job: JOB, errors: [], mtimeMs: 0, installed: true, nextAt: null, running: null, last: null };

const REPOS = ['ant', 'bee', 'cat', 'dog', 'eel', 'fox'];

/** A run of six repos whose third failed. */
const failedSix = (id: string, hour: number): RoutineRun => mkRun({
  id, startedAt: at(4, 19, hour), state: 'failed', ok: 5, failed: 1, total: 6,
  steps: REPOS.map((repo, index) => step({ index, repo, ...(repo === 'cat' ? { outcome: 'failed' as const, exit: 2, tail: 'tree not clean' } : {}) }))
});

/** A run of two repos that says the same as every other one with the same `word`. */
const repeat = (id: string, hour: number, minute: number, word = 'nothing to do', over: Partial<RoutineRun> = {}): RoutineRun => mkRun({
  id, startedAt: at(4, 19, hour, minute), ok: 2, total: 2,
  steps: [step({ index: 0, repo: 'ant', tail: `ant ${word}` }), step({ index: 1, repo: 'bee', tail: `bee ${word}` })], ...over
});

function mkCtl(over: Partial<RoutineCtl> = {}): RoutineCtl {
  const none = () => { throw new Error('not expected in this suite'); };
  return {
    now: NOW, machine: 'mac', dir: '/home/me/routines/', owner: true, locked: false, busy: new Set(), days: 7, phone: false, pins: [],
    permission: { mode: 'auto', ceiling: 'auto' },
    runNow: none, stop: none, toggle: none, openSession: none, edit: none, reveal: none, copyLabel: none, allRuns: none, ...over
  };
}

const all = (root: ParentNode, selector: string): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(selector)];
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const lines = (m: Mounted): HTMLElement[] => all(m.container, '.rtn-lrow');

function line(m: Mounted, clock: string): HTMLElement {
  const hit = lines(m).find(l => text(l.querySelector('.rtn-time')).startsWith(clock));
  if (!hit) throw new Error(`no line at ${clock} (have: ${lines(m).map(l => text(l.querySelector('.rtn-time'))).join(' | ')})`);
  return hit;
}

const isOpen = (l: HTMLElement): string | null => l.getAttribute('aria-expanded');
/** The rows listed under a line, or null while it is closed. */
function under(l: HTMLElement): HTMLElement[] | null {
  const next = l.nextElementSibling;
  return next?.classList.contains('rtn-steps') ? [...next.children] as HTMLElement[] : null;
}

function button(root: ParentNode, label: string): HTMLButtonElement {
  const hit = all(root, 'button').find(b => text(b) === label);
  if (!hit) throw new Error(`no button reads "${label}"`);
  return hit as HTMLButtonElement;
}

export async function run(): Promise<number> {
  console.log('\n=== job fold component ===\n');
  const dom: Dom = installDom();
  const { default: JobFold } = await import('../../client/src/components/routines/JobFold.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const answer = (runs: RoutineRun[], matched = runs.length) => { dom.onFetch(() => ({ ...routineRuns, runs, matched })); };
  const mount = async (runs: RoutineRun[], opts: { matched?: number; ctl?: Partial<RoutineCtl>; row?: Partial<RoutineJobRow> } = {}): Promise<Mounted> => {
    answer(runs, opts.matched);
    const m = await render(h(JobFold, { row: { ...ROW, ...opts.row }, ctl: mkCtl(opts.ctl), runBtn: null }));
    await settle();
    return m;
  };

  try {
    tally(await test('the fold asks for 16 runs of its job', async () => {
      const m = await mount([]);
      assert.strictEqual(dom.calls.at(-1)?.url, '/api/routines/runs?days=7&limit=16&job=j');
      await m.unmount();
    }));

    tally(await test('a failed run of six starts open on the failed step; closed and opened by hand it lists all six', async () => {
      const m = await mount([failedSix('a', 9)]);
      const l = lines(m)[0];
      assert.strictEqual(l.tagName, 'BUTTON');
      assert.strictEqual(isOpen(l), 'true');
      assert.strictEqual(text($(l, '.rtn-said .bad')), '1 of 6 repos failed: cat');
      assert.deepStrictEqual(under(l)?.map(r => text(r.querySelector('.rtn-strong') ?? r)), ['cat', '5 more ok']);
      assert.match(text(under(l)?.[0]), /failed: tree not clean/);
      await click(l);
      assert.strictEqual(isOpen(l), 'false');
      assert.ok(under(l) === null);
      await click(l);
      assert.deepStrictEqual(under(l)?.map(r => text(r.querySelector('.rtn-strong'))), REPOS);
      assert.doesNotMatch(text(m.container), /more ok/);
      await m.unmount();
    }));

    tally(await test('three identical runs are one line; opened it lists the three runs, then each repo\'s output once', async () => {
      const m = await mount([repeat('c', 10, 46), repeat('b', 10, 45, undefined, { trigger: 'manual' }), repeat('a', 10, 44)]);
      assert.strictEqual(lines(m).length, 1);
      const l = lines(m)[0];
      assert.strictEqual(text($(l, '.rtn-said')), '2 repos ok 3 runs since 10:44');
      assert.strictEqual(isOpen(l), 'false');
      await click(l);
      const rows = under(l)!;
      assert.deepStrictEqual(rows.slice(0, 3).map(r => text(r.querySelector('.rtn-strong'))), ['10:46', '10:45', '10:44']);
      assert.deepStrictEqual(rows.slice(0, 3).map(r => /by hand/.test(text(r))), [false, true, false]);
      assert.ok(rows.slice(0, 3).every(r => /38s/.test(text(r))), 'each run has its duration');
      assert.deepStrictEqual(rows.slice(3).map(r => [text(r.querySelector('.rtn-strong')), text(r.querySelector('p'))]),
        [['ant', 'ant nothing to do'], ['bee', 'bee nothing to do']]);
      await m.unmount();
    }));

    tally(await test('a repeat of one-step runs lists only its runs: the output is already the line\'s text', async () => {
      const one = (id: string, minute: number) => mkRun({ id, startedAt: at(4, 19, 10, minute), steps: [step({ tail: 'all quiet' })] });
      const m = await mount([one('b', 40), one('a', 20)]);
      await click(lines(m)[0]);
      assert.deepStrictEqual(under(lines(m)[0])?.map(r => text(r.querySelector('.rtn-strong'))), ['10:40', '10:20']);
      await m.unmount();
    }));

    tally(await test('open and closed lines stay so across a poll that adds a repeat and drops the oldest; the others keep their defaults', async () => {
      const older = [failedSix('f2', 9), failedSix('f1', 8), repeat('q2', 7, 20, 'other'), repeat('q1', 7, 0, 'other')];
      const m = await mount([repeat('c', 10, 46), repeat('b', 10, 45), repeat('a', 10, 44), ...older]);
      await click(line(m, '10:46'));
      await click(line(m, '09:00'));
      const states = () => lines(m).map(l => [text(l.querySelector('.rtn-time')), isOpen(l)]);
      assert.deepStrictEqual(states(), [['10:46', 'true'], ['09:00', 'false'], ['08:00', 'true'], ['07:20', 'false']]);

      answer([repeat('d', 10, 47), repeat('c', 10, 46), repeat('b', 10, 45), ...older]);
      await dom.tick();
      assert.deepStrictEqual(states(), [['10:47', 'true'], ['09:00', 'false'], ['08:00', 'true'], ['07:20', 'false']]);

      answer([repeat('e', 10, 48), repeat('d', 10, 47), repeat('c', 10, 46), repeat('b', 10, 45), ...older]);
      const before = line(m, '10:47');
      await dom.tick();
      assert.ok(line(m, '10:48') === before, 'a newer repeat keeps the button, and with it the keyboard focus');
      await m.unmount();
    }));

    tally(await test('a one-step claude run: a div with one session link per layout and its cost in the phone text', async () => {
      const opened: string[] = [];
      const claude = mkRun({ id: 'a', steps: [step({ repo: 'ant', model: 'claude-opus-5-6', sessionId: 's-1', costUsd: 2.91 })] });
      const m = await mount([claude], { ctl: { openSession: async id => { opened.push(id); return 'transcript is gone'; } } });
      const l = lines(m)[0];
      assert.strictEqual(l.tagName, 'DIV');
      assert.match(text($(l, '.rtn-said')), /^ant ok claude-opus-5-6/);
      const links = all(l, 'button');
      assert.deepStrictEqual(links.map(b => [text(b), !!b.closest('.rtn-phone'), !!b.closest('.rtn-hide')]), [['session →', true, false], ['session →', false, true]]);
      assert.match(text($(l, '.rtn-said .rtn-phone')), /\$2\.91/);
      assert.match(text($(l, '.rtn-side')), /\$2\.91/);
      await click(links[1]);
      assert.deepStrictEqual(opened, ['s-1']);
      assert.match(text($(l, '.rtn-side')), /transcript is gone/);
      await click(links[0]);
      assert.deepStrictEqual(opened, ['s-1', 's-1']);
      await m.unmount();
    }));

    tally(await test('a run of two claude steps: its line has no link and no phone cost; each step row has its own session, cost and model', async () => {
      const opened: string[] = [];
      const two = mkRun({
        id: 'a', ok: 2, total: 2,
        steps: [
          step({ index: 0, repo: 'ant', model: 'claude-opus-5-6', sessionId: 's-ant', costUsd: 0.5 }),
          step({ index: 1, repo: 'bee', model: 'claude-opus-5-6', sessionId: 's-bee', costUsd: 0.25 })
        ]
      });
      const m = await mount([two], { ctl: { openSession: async id => { opened.push(id); return null; } } });
      const l = lines(m)[0];
      assert.strictEqual(all(l, 'button').length, 0);
      const cost = all(l, 'span').filter(s => text(s) === '$0.75');
      assert.ok(cost.length > 0 && cost.every(s => s.closest('.rtn-hide')), 'the phone shows this cost only once open');
      await click(l);
      const rows = under(l)!;
      assert.strictEqual(rows.length, 2);
      for (const [i, want] of ['$0.50', '$0.25'].entries()) {
        const spans = all(rows[i], 'span');
        assert.ok(spans.some(s => text(s) === want && s.children.length === 0 && !s.closest('.rtn-hide') && !s.closest('.rtn-phone')), `${want} shows at both widths`);
        assert.ok(spans.find(s => text(s) === 'claude-opus-5-6')?.closest('.rtn-hide'), 'the model is for the wide layout');
        assert.deepStrictEqual(all(rows[i], 'button').map(b => !!b.closest('.rtn-phone')), [true, false]);
        await click(all(rows[i], 'button')[1]);
      }
      assert.deepStrictEqual(opened, ['s-ant', 's-bee']);
      await m.unmount();
    }));

    tally(await test('run again on a one-step failed run sends the pin its step ran in', async () => {
      const calls: unknown[] = [];
      const pins: PinRow[] = [['/w/api', '-w-api'], ['/o/api', '-o-api']].map(([path, dirName]) => ({ dirName, path, name: 'api', listed: true, lastActiveMs: null }));
      const failed = mkRun({ id: 'a', state: 'failed', ok: 0, failed: 1, steps: [step({ repo: 'api', cwd: '/o/api', outcome: 'failed', exit: 1 })] });
      const m = await mount([failed], { ctl: { pins, runNow: (name, only) => { calls.push([name, only]); } } });
      assert.strictEqual(lines(m)[0].tagName, 'DIV');
      assert.match(text($(lines(m)[0], '.rtn-said')), /^failed: exit 1 api/);
      await click(button(m.container, 'run again'));
      assert.deepStrictEqual(calls, [['j', ['-o-api']]]);
      await m.unmount();
    }));

    tally(await test('the foot counts the runs no drawn line holds, and always names the file', async () => {
      const asked: string[] = [];
      const ctl = { allRuns: (name: string) => { asked.push(name); } };
      const many = Array.from({ length: 12 }, (_, i) => mkRun({ id: `r${i}`, startedAt: at(4, 19, 11, 59 - i), steps: [step({ tail: `did ${i}` })] }));
      const m = await mount(many, { matched: 19, ctl });
      assert.strictEqual(lines(m).length, 8);
      await click(button($(m.container, '.rtn-foot'), 'All 19 runs →'));
      assert.deepStrictEqual(asked, ['j']);
      assert.match(text($(m.container, '.rtn-foot')), /j\.md$/);
      assert.strictEqual(all(m.container, '[title]').length, 0);
      await m.unmount();

      const few = await mount(many.slice(0, 2), { ctl });
      assert.match(text($(few.container, '.rtn-foot')), /^Open in Runs → ?j\.md$/);
      await few.unmount();

      const none = await mount([], { ctl });
      assert.match(text(none.container), /No runs in the last 7d\./);
      assert.strictEqual(text($(none.container, '.rtn-foot')), 'j.md');
      assert.strictEqual(all($(none.container, '.rtn-foot'), 'button').length, 0);
      await none.unmount();
    }));

    tally(await test('the file name opens the full path in the app\'s own tooltip on focus', async () => {
      const m = await mount([]);
      const file = $(m.container, '.rtn-foot [tabindex="0"]');
      const tip = $(m.container, '.up-tip');
      assert.strictEqual(text(tip), '');
      await act(async () => { file.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
      assert.strictEqual(text(tip), '/home/me/routines/j.md');
      assert.strictEqual(tip.style.opacity, '1');
      await blur(file);
      assert.strictEqual(tip.style.opacity, '0');
      await m.unmount();
    }));

    tally(await test('a live run the answer lacks is the first line, above the day heading, and neither hides a + nor the foot\'s count', async () => {
      const running = mkRun({
        id: 'live', state: 'running', trigger: 'manual', startedAt: new Date(NOW.getTime() - 80_000).toISOString(), endedAt: null, ms: null, total: 12, ok: 1,
        steps: [step({ index: 0, repo: 'ant' }), step({ index: 1, repo: 'bee', outcome: null, ms: null, exit: null })]
      });
      const m = await mount([repeat('b', 10, 46), repeat('a', 10, 44)], { matched: 5, row: { running } });
      const log = $(m.container, '.rtn-log');
      assert.ok(log.firstElementChild === lines(m)[0], 'the running line comes first');
      assert.strictEqual(text(lines(m)[0].querySelector('.rtn-time')), 'Now');
      assert.match(text(lines(m)[0]), /running · 1 of 12.*by hand.*1m 20s so far/);
      assert.strictEqual(text($(log, '.rtn-lday')), 'Today');
      assert.match(text(lines(m)[1]), /2\+ runs since 10:44/);
      button(m.container, 'All 6 runs →');
      await m.unmount();
    }));

    tally(await test('late stands by the time, on a line and on a run inside an opened fold', async () => {
      const m = await mount([mkRun({ id: 'z', startedAt: at(4, 19, 11), late: true, steps: [step({ tail: 'one' })] }), repeat('b', 10, 46), repeat('a', 10, 44, undefined, { late: true })]);
      assert.strictEqual(text(line(m, '11:00').querySelector('.rtn-time')), '11:00 late');
      const fold = line(m, '10:46');
      assert.strictEqual(text(fold.querySelector('.rtn-time')), '10:46');
      await click(fold);
      assert.deepStrictEqual(under(fold)?.slice(0, 2).map(r => /late/.test(text(r))), [false, true]);
      await m.unmount();
    }));

    tally(await test('runs on different days: no headings, the day is in the time column', async () => {
      const m = await mount([mkRun({ id: 'b', startedAt: at(4, 18, 22), late: true }), mkRun({ id: 'a', startedAt: at(4, 16, 22) })]);
      assert.ok($(m.container, '.rtn-log').classList.contains('daily'));
      assert.strictEqual(all(m.container, '.rtn-lday').length, 0);
      assert.deepStrictEqual(lines(m).map(l => text(l.querySelector('.rtn-time'))), ['Yesterday 22:00 · late', 'Thu 16 Apr 22:00']);
      await m.unmount();
    }));

    tally(await test('a 500 with no earlier answer says so, and still names the file', async () => {
      dom.onFetch(() => json({ error: 'x' }, 500));
      const m = await render(h(JobFold, { row: ROW, ctl: mkCtl(), runBtn: null }));
      await settle();
      assert.match(text(m.container), /Couldn’t load this job’s runs\./);
      assert.strictEqual(text($(m.container, '.rtn-foot')), 'j.md');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
