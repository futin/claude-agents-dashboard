/**
 * The run log of a Jobs row's fold (`client/src/lib/routines.ts`): what each line says, its dot, which runs fold together, where the day is written and
 * what is open. Dates are built from local parts and `now` is passed in, so the cases hold in any TZ.
 */
import assert from 'node:assert';

import {
  FOLD_LINES, FOLD_RUNS, buildRunLines, chooseLine, lineOpen, runDot, runSaid, runTotal, stepDot, stepSaid, type RunLine
} from '../../client/src/lib/routines.js';
import type { RoutineRun, RoutineStep } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Sunday 2026-04-19, noon, local. */
const NOW = new Date(2026, 3, 19, 12, 0);
const at = (month: number, day: number, hour = 0, minute = 0): string => new Date(2026, month - 1, day, hour, minute).toISOString();

function step(over: Partial<RoutineStep> = {}): RoutineStep {
  return {
    index: 0, repo: null, cwd: null, startedAt: at(4, 19, 6), endedAt: null, outcome: 'ok', ms: 1000, exit: 0, why: null, tail: null,
    costUsd: null, tokensIn: null, tokensOut: null, turns: null, model: null, sessionId: null, ...over
  };
}

function mkRun(over: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'r1', job: 'j', machine: 'mac', trigger: 'schedule', startedAt: at(4, 19, 11), endedAt: at(4, 19, 11, 1), ms: 20_000, late: false, state: 'ok',
    ok: 0, failed: 0, skipped: 0, total: 1, stopped: false, error: null, why: null, steps: [], ...over
  };
}

const failed = (repo: string): RoutineStep => step({ repo, outcome: 'failed', exit: 1 });
const okSteps = (n: number): RoutineStep[] => Array.from({ length: n }, (_, i) => step({ repo: `r${i}` }));
const skippedSteps = (n: number): RoutineStep[] => Array.from({ length: n }, (_, i) => step({ repo: `s${i}`, outcome: 'skipped' }));
const said = (over: Partial<RoutineRun>) => runSaid(mkRun(over));
const plain = (text: string, aside: string | null = null) => ({ text, tone: '', aside });
const bad = (text: string, aside: string | null = null) => ({ text, tone: 'bad', aside });
const warn = (text: string, aside: string | null = null) => ({ text, tone: 'warn', aside });

/** The two steps of the base pair; each call is a fresh copy. */
const pair = (): RoutineStep[] => [step({ repo: 'api', tail: 'main at 1a' }), step({ repo: 'web', tail: 'main at 2b' })];
const newer = (over: Partial<RoutineRun> = {}): RoutineRun => mkRun({ id: 'new', total: 2, steps: pair(), ...over });
const older = (over: Partial<RoutineRun> = {}): RoutineRun => mkRun({ id: 'old', startedAt: at(4, 19, 10), ms: 30_000, total: 2, steps: pair(), ...over });
const build = (runs: RoutineRun[], more: { tz?: string; older?: boolean } = {}) => buildRunLines(runs, { now: NOW, older: false, ...more });
/** A run with its own output, so that it folds with no other. */
const lone = (id: string, startedAt: string): RoutineRun => mkRun({ id, startedAt, steps: [step({ tail: id })] });

const line = (...runs: RoutineRun[]): RunLine => ({
  runs, heading: null, day: null, clock: '11:00', took: '', cost: null, byHand: false, repeat: null, opens: true
});

export function run(): number {
  console.log('\n=== routines.ts (run log lines) ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };

  t('runSaid: the run\'s own error follows "failed:"', () => {
    assert.deepStrictEqual(said({ state: 'failed', error: 'no pin ghost in this job' }), bad('failed: no pin ghost in this job'));
  });

  t('runSaid: lost and refused follow with their why, or stand alone, ahead of the steps', () => {
    assert.deepStrictEqual(said({ state: 'lost', why: 'wrapper not running' }), warn('lost: wrapper not running'));
    assert.deepStrictEqual(said({ state: 'refused', why: 'disabled', total: 0 }), warn('not run: disabled'));
    assert.deepStrictEqual(said({ state: 'lost', total: 3, steps: okSteps(2) }), warn('lost'));
    assert.deepStrictEqual(said({ state: 'refused', total: 0 }), warn('not run'));
  });

  t('runSaid: failed steps of several are counted against the planned total and named', () => {
    const steps = [step({ repo: 'api' }), step({ repo: 'web' }), failed('docs'), step({ repo: 'cli' })];
    assert.deepStrictEqual(said({ state: 'failed', total: 6, steps }), bad('1 of 6 repos failed: docs'));
  });

  t('runSaid: a timeout counts as failed, and a stop after the failures is added', () => {
    const steps = [failed('docs'), step({ repo: 'web', outcome: 'timeout' }), step({ repo: 'api', outcome: 'stopped' })];
    assert.deepStrictEqual(said({ state: 'failed', stopped: true, total: 6, steps }), bad('2 of 6 repos failed: docs, web, then stopped'));
  });

  t('runSaid: a stopped run of several counts its ok and skipped steps, whatever state the log gave it', () => {
    assert.deepStrictEqual(said({ stopped: true, total: 6, steps: okSteps(3) }), warn('stopped after 3 of 6 repos'));
    const steps = [...okSteps(2), ...skippedSteps(1), step({ repo: 'api', outcome: 'stopped' })];
    assert.deepStrictEqual(said({ state: 'failed', stopped: true, total: 6, steps }), warn('stopped after 3 of 6 repos'));
    assert.deepStrictEqual(said({ stopped: true, total: 6 }), warn('stopped after 0 of 6 repos'));
  });

  t('runSaid: with no step at all it reads stopped, or no steps ran', () => {
    assert.deepStrictEqual(said({ stopped: true, total: 1 }), warn('stopped'));
    assert.deepStrictEqual(said({ total: 0 }), plain('no steps ran'));
    assert.deepStrictEqual(said({ total: 3 }), plain('no steps ran'));
  });

  t('runSaid: several steps with none failed count the ok and the skipped apart', () => {
    assert.deepStrictEqual(said({ total: 12, steps: okSteps(12) }), plain('12 repos ok'));
    assert.deepStrictEqual(said({ total: 14, steps: [...okSteps(12), ...skippedSteps(2)] }), plain('12 repos ok, 2 skipped'));
    assert.deepStrictEqual(said({ total: 6, steps: [...okSteps(1), ...skippedSteps(5)] }), plain('1 repo ok, 5 skipped'));
    assert.deepStrictEqual(said({ total: 12, steps: skippedSteps(12) }), plain('12 repos skipped'));
  });

  t('runSaid: one failed step gives its output, else its exit code, else the word alone; the repo follows', () => {
    const one = (over: Partial<RoutineStep>) => said({ state: 'failed', steps: [step({ outcome: 'failed', exit: null, ...over })] });
    assert.deepStrictEqual(one({ tail: 'boom', exit: 1 }), bad('failed: boom'));
    assert.deepStrictEqual(one({ exit: 1 }), bad('failed: exit 1'));
    assert.deepStrictEqual(one({}), bad('failed'));
    assert.deepStrictEqual(one({ exit: 0 }), bad('failed'));
    assert.deepStrictEqual(one({ tail: 'boom', repo: 'api' }), bad('failed: boom', 'api'));
  });

  t('runSaid: one step that timed out or was stopped does not repeat its word; a skipped one gives why and no repo', () => {
    const one = (over: Partial<RoutineStep>) => said({ steps: [step({ exit: null, repo: 'api', ...over })] });
    assert.deepStrictEqual(one({ outcome: 'timeout', why: 'timeout' }), bad('timeout', 'api'));
    assert.deepStrictEqual(one({ outcome: 'stopped', why: 'stopped' }), warn('stopped', 'api'));
    assert.deepStrictEqual(one({ outcome: 'skipped', why: 'remote run', tail: '{"run":false}' }), plain('skipped: remote run'));
    assert.deepStrictEqual(one({ outcome: 'skipped' }), plain('skipped'));
  });

  t('runSaid: one ok step gives its last output line, else its name and model', () => {
    assert.deepStrictEqual(said({ steps: [step({ tail: 'first\nlast\n', model: 'claude-opus-5-6' })] }), plain('last'));
    assert.deepStrictEqual(said({ steps: [step({ cwd: '/a/reports', model: 'claude-opus-5-6' })] }), plain('reports ok', 'claude-opus-5-6'));
  });

  t('runSaid: a one-step run stopped after its step finished keeps its text, in mustard, with "stopped" instead of the model', () => {
    const one = (over: Partial<RoutineStep>) => mkRun({ stopped: true, steps: [step({ cwd: '/a/reports', model: 'claude-opus-5-6', ...over })] });
    assert.deepStrictEqual(runSaid(one({ tail: 'done' })), warn('done', 'stopped'));
    assert.strictEqual(runDot(one({ tail: 'done' })), 'lost');
    assert.deepStrictEqual(runSaid(one({})), warn('reports ok', 'stopped'));
    assert.deepStrictEqual(runSaid(one({ outcome: 'skipped', why: 'remote run' })), warn('skipped: remote run', 'stopped'));
  });

  t('runSaid: a failed run that no step or error explains reads failed, never ok', () => {
    const lostEnd = step({ repo: 'web', outcome: null });
    for (const over of [{ total: 2, steps: [step({ repo: 'api' }), lostEnd] }, { steps: [lostEnd] }, { total: 2 }]) {
      assert.deepStrictEqual(said({ state: 'failed', ...over }), bad('failed'));
      assert.strictEqual(runDot(mkRun({ state: 'failed', ...over })), 'bad');
    }
  });

  t('runSaid: a running run reads its progress, its repo, or just running', () => {
    const steps = [...okSteps(3), step({ repo: 'api', outcome: null })];
    assert.deepStrictEqual(said({ state: 'running', total: 12, steps }), plain('running · 3 of 12'));
    assert.deepStrictEqual(said({ state: 'running', steps: [step({ repo: 'api', outcome: null })] }), plain('running · api'));
    assert.deepStrictEqual(said({ state: 'running', steps: [step({ outcome: null })] }), plain('running'));
    assert.deepStrictEqual(said({ state: 'running' }), plain('running'));
  });

  t('runDot: the first matching colour wins', () => {
    const dot = (over: Partial<RoutineRun>) => runDot(mkRun(over));
    assert.strictEqual(dot({ state: 'running', total: 2, steps: [failed('api')] }), 'live');
    assert.strictEqual(dot({ state: 'lost' }), 'lost');
    assert.strictEqual(dot({ state: 'refused' }), 'lost');
    assert.strictEqual(dot({ state: 'lost', total: 2, steps: [failed('api')] }), 'lost');
    assert.strictEqual(dot({ state: 'failed', total: 2, steps: [failed('api'), step({ repo: 'web' })] }), 'bad');
    assert.strictEqual(dot({ state: 'failed', total: 2, steps: [step({ outcome: 'timeout' })] }), 'bad');
    assert.strictEqual(dot({ state: 'failed', error: 'no pin ghost in this job' }), 'bad');
    assert.strictEqual(dot({ stopped: true }), 'lost');
    const inStep = step({ repo: 'web', outcome: 'stopped' });
    assert.strictEqual(dot({ state: 'failed', stopped: true, total: 2, steps: [inStep] }), 'lost');
    assert.strictEqual(dot({ state: 'failed', stopped: true, total: 3, steps: [failed('api'), inStep] }), 'bad');
    assert.strictEqual(dot({ total: 2, steps: skippedSteps(2) }), 'off');
    assert.strictEqual(dot({ total: 0 }), 'ok');
    assert.strictEqual(dot({ total: 2, steps: [...okSteps(1), ...skippedSteps(1)] }), 'ok');
  });

  t('stepDot: one colour per outcome; no outcome yet is live only while its run is', () => {
    assert.strictEqual(stepDot(step(), 'ok'), 'ok');
    assert.strictEqual(stepDot(step({ outcome: 'failed' }), 'failed'), 'bad');
    assert.strictEqual(stepDot(step({ outcome: 'timeout' }), 'failed'), 'bad');
    assert.strictEqual(stepDot(step({ outcome: 'stopped' }), 'failed'), 'lost');
    assert.strictEqual(stepDot(step({ outcome: 'skipped' }), 'ok'), 'off');
    assert.strictEqual(stepDot(step({ outcome: null }), 'running'), 'live');
    assert.strictEqual(stepDot(step({ outcome: null }), 'lost'), 'lost');
  });

  t('stepSaid: an ok step gives its output or nothing; one with no outcome is silent while running, lost after', () => {
    assert.deepStrictEqual(stepSaid(step({ tail: 'first\nlast' }), 'ok'), plain('last'));
    assert.strictEqual(stepSaid(step({ cwd: '/a/reports', model: 'claude-opus-5-6' }), 'ok'), null);
    assert.strictEqual(stepSaid(step({ outcome: null }), 'running'), null);
    assert.deepStrictEqual(stepSaid(step({ outcome: null }), 'lost'), warn('lost'));
  });

  t('stepSaid: a step that is not ok reads as a one-step run does', () => {
    assert.deepStrictEqual(stepSaid(step({ outcome: 'failed', exit: 1, repo: 'api' }), 'failed'), bad('failed: exit 1', 'api'));
    assert.deepStrictEqual(stepSaid(step({ outcome: 'timeout', exit: null, why: 'timeout' }), 'failed'), bad('timeout'));
    assert.deepStrictEqual(stepSaid(step({ outcome: 'stopped', exit: null, why: 'stopped' }), 'failed'), warn('stopped'));
    assert.deepStrictEqual(stepSaid(step({ outcome: 'skipped', why: 'remote run', repo: 'api' }), 'ok'), plain('skipped: remote run'));
  });

  t('buildRunLines: two identical ok runs fold into one line with the newer run\'s time and duration', () => {
    const a = newer(), b = older({ late: true });
    assert.deepStrictEqual(build([a, b]), {
      drawn: 2,
      lines: [{ runs: [a, b], heading: 'Today', day: null, clock: '11:00', took: '20s', cost: null, byHand: false, repeat: '2 runs since 10:00', opens: true }]
    });
  });

  const both = (over: () => Partial<RoutineRun>): [RoutineRun, RoutineRun] => [newer(over()), older(over())];
  const withStep = (over: Partial<RoutineStep>): RoutineStep[] => { const [x, y] = pair(); return [x, { ...y, ...over }]; };
  const breakers: Array<[string, [RoutineRun, RoutineRun]]> = [
    ['a different day', [newer(), older({ startedAt: at(4, 18, 10) })]],
    ['one failed', [newer(), older({ state: 'failed' })]],
    ['one stopped', [newer(), older({ stopped: true })]],
    ['one with a skipped step', [newer(), older({ steps: withStep({ outcome: 'skipped' }) })]],
    ['a session', both(() => ({ steps: withStep({ sessionId: 's-1' }) }))],
    ['a cost of 0', both(() => ({ steps: withStep({ costUsd: 0 }) }))],
    ['a different output in the second step', [newer(), older({ steps: withStep({ tail: 'main at 3c' }) })]],
    ['the repos swapped', [newer(), older({ steps: pair().map((s, i) => ({ ...s, repo: i === 0 ? 'web' : 'api' })) })]],
    ['the same repo name in another folder', [newer({ steps: withStep({ cwd: '/w/web' }) }), older({ steps: withStep({ cwd: '/o/web' }) })]],
    ['one step fewer', [newer(), older({ steps: pair().slice(0, 1) })]],
    ['one step more', [newer({ steps: pair().slice(0, 1) }), older()]],
    ['no steps', both(() => ({ steps: [] }))],
    ['the newer one running', [newer({ state: 'running' }), older()]]
  ];
  for (const [why, runs] of breakers) {
    t(`buildRunLines: no fold with ${why}`, () => {
      assert.deepStrictEqual(build(runs).lines.map(l => [l.runs.length, l.repeat]), [[1, null], [1, null]]);
    });
  }

  t('buildRunLines: runs A, B, A stay three lines', () => {
    const b = older({ id: 'b', steps: pair().slice(0, 1) });
    const { lines } = build([newer(), b, older({ startedAt: at(4, 19, 9) })]);
    assert.deepStrictEqual(lines.map(l => l.runs.length), [1, 1, 1]);
  });

  t('buildRunLines: a fold says "by hand" only when every run was', () => {
    assert.strictEqual(build([newer({ trigger: 'manual' }), older({ trigger: 'manual' })]).lines[0].byHand, true);
    assert.strictEqual(build([newer({ trigger: 'manual' }), older()]).lines[0].byHand, false);
    assert.strictEqual(build([newer(), older({ trigger: 'manual' })]).lines[0].byHand, false);
  });

  t('buildRunLines: the day that ends a fold is the zone\'s', () => {
    const runs = [newer({ startedAt: '2026-11-30T15:30:00Z' }), older({ startedAt: '2026-11-30T14:30:00Z' })];
    assert.strictEqual(build(runs, { tz: 'UTC' }).lines.length, 1);
    assert.strictEqual(build(runs, { tz: 'Asia/Tokyo' }).lines.length, 2);
    assert.strictEqual(build(runs, { tz: 'UTC' }).lines[0].repeat, '2 runs since 14:30');
  });

  t('buildRunLines: the time, the day and the heading are read on the zone\'s clock', () => {
    const now = new Date('2026-11-30T16:00:00Z');
    const runs = [newer({ startedAt: '2026-11-30T15:30:00Z' }), older({ startedAt: '2026-11-30T14:30:00Z' })];
    const read = (tz: string, list = runs) => buildRunLines(list, { now, tz, older: false }).lines.map(l => [l.clock, l.heading, l.day]);
    assert.deepStrictEqual(read('UTC'), [['15:30', 'Today', null]]);
    assert.deepStrictEqual(read('Asia/Tokyo'), [['00:30', null, 'Today'], ['23:30', null, 'Yesterday']]);
    const apart = [runs[0], { ...runs[1], steps: [step({ tail: 'other' })] }];
    assert.deepStrictEqual(read('UTC', apart), [['15:30', 'Today', null], ['14:30', null, null]]);
    const earlier = [newer({ startedAt: '2026-11-27T15:30:00Z' })];
    assert.deepStrictEqual(read('UTC', earlier), [['15:30', null, 'Fri 27 Nov']]);
    assert.deepStrictEqual(read('Asia/Tokyo', earlier), [['00:30', null, 'Sat 28 Nov']]);
  });

  t('buildRunLines: 8 lines are drawn of 16 distinct runs', () => {
    assert.strictEqual(FOLD_RUNS, 16);
    assert.strictEqual(FOLD_LINES, 8);
    const runs = Array.from({ length: 16 }, (_, i) => lone(`r${i}`, at(4, 19, 11, 59 - i)));
    const out = build(runs, { older: true });
    assert.strictEqual(out.lines.length, 8);
    assert.strictEqual(out.drawn, 8);
    assert.strictEqual(out.lines[7].runs[0], runs[7]);
  });

  t('buildRunLines: the count takes a + when the repeat reaches the oldest loaded run and older ones exist', () => {
    const runs = Array.from({ length: 16 }, (_, i) => newer({ id: `r${i}`, startedAt: at(4, 19, 11, 59 - i) }));
    const more = build(runs, { older: true });
    assert.strictEqual(more.lines.length, 1);
    assert.strictEqual(more.drawn, 16);
    assert.strictEqual(more.lines[0].repeat, '16+ runs since 11:44');
    assert.strictEqual(build(runs).lines[0].repeat, '16 runs since 11:44');
  });

  t('buildRunLines: no + on a fold that does not hold the oldest loaded run, and none on a single run', () => {
    const out = build([newer(), older(), lone('z', at(4, 19, 9))], { older: true });
    assert.deepStrictEqual(out.lines.map(l => l.repeat), ['2 runs since 10:00', null]);
    const folds = Array.from({ length: 9 }, (_, i) => {
      const steps = [step({ tail: `t${i}` })];
      return [mkRun({ id: `a${i}`, startedAt: at(4, 19, 11 - i, 30), steps }), mkRun({ id: `b${i}`, startedAt: at(4, 19, 11 - i), steps })];
    }).flat();
    assert.strictEqual(build(folds, { older: true }).lines[7].repeat, '2 runs since 04:00', 'the last drawn line is not the last loaded');
  });

  const dated = [lone('a', at(4, 19, 11)), lone('b', at(4, 19, 10)), lone('c', at(4, 18, 22)), lone('d', at(4, 17, 22))];

  t('buildRunLines: with two runs on a day, each day\'s first line carries a heading', () => {
    const { lines } = build(dated);
    assert.deepStrictEqual(lines.map(l => l.heading), ['Today', null, 'Yesterday', 'Fri 17 Apr']);
    assert.deepStrictEqual(lines.map(l => l.day), [null, null, null, null]);
    assert.deepStrictEqual(lines.map(l => l.clock), ['11:00', '10:00', '22:00', '22:00']);
  });

  t('buildRunLines: with every run on its own day, the day goes in the time column', () => {
    const { lines } = build(dated.filter(r => r.id !== 'b'));
    assert.deepStrictEqual(lines.map(l => l.heading), [null, null, null]);
    assert.deepStrictEqual(lines.map(l => l.day), ['Today', 'Yesterday', 'Fri 17 Apr']);
  });

  t('buildRunLines: a day shared by runs that are not drawn still gives headings', () => {
    const runs = Array.from({ length: 9 }, (_, i) => lone(`r${i}`, at(4, 19 - i, 12)));
    runs.push(lone('tenth', at(4, 11, 9)));
    assert.strictEqual(build(runs).lines[0].heading, 'Today');
    assert.strictEqual(build(runs.slice(0, 9)).lines[0].heading, null);
  });

  const live = mkRun({ id: 'live', state: 'running', startedAt: new Date(NOW.getTime() - 80_000).toISOString(), endedAt: null, ms: null });

  t('buildRunLines: a running run reads Now with its time so far, and does not count toward a shared day', () => {
    const { lines } = build([live, lone('a', at(4, 19, 11))]);
    assert.deepStrictEqual([lines[0].clock, lines[0].day, lines[0].heading, lines[0].took], ['Now', null, null, '1m 20s so far']);
    assert.deepStrictEqual([lines[1].day, lines[1].heading], ['Today', null]);
  });

  t('buildRunLines: under headings the line after a running one carries the day', () => {
    const { lines } = build([live, dated[0], dated[1]]);
    assert.deepStrictEqual(lines.map(l => l.heading), [null, 'Today', null]);
  });

  t('buildRunLines: a start that cannot be read shows a dash, has no day and never folds', () => {
    const odd = newer({ id: 'odd', startedAt: 'nonsense' });
    const { lines } = build([odd, { ...odd, id: 'odd2' }]);
    assert.strictEqual(lines.length, 2);
    assert.deepStrictEqual([lines[0].clock, lines[0].day, lines[0].heading], ['—', null, null]);
    const under = build([dated[0], odd, dated[1]]).lines;
    assert.deepStrictEqual(under.map(l => l.heading), ['Today', null, null]);
  });

  t('buildRunLines: a run with no duration shows none, and cost is the sum of the steps that have one', () => {
    assert.strictEqual(build([mkRun({ state: 'lost', ms: null })]).lines[0].took, '');
    const costs = (...c: Array<number | null>) => build([mkRun({ total: 3, steps: c.map(costUsd => step({ costUsd })) })]).lines[0].cost;
    assert.strictEqual(costs(0.3, 0.2, null), 0.5);
    assert.strictEqual(costs(null, null), null);
  });

  t('buildRunLines: a line opens when it is a fold or has several steps with one recorded', () => {
    const opens = (...runs: RoutineRun[]) => build(runs).lines[0].opens;
    assert.strictEqual(opens(newer({ steps: [step()], total: 1 }), older({ steps: [step()], total: 1 })), true);
    assert.strictEqual(opens(mkRun({ total: 3, steps: [step()] })), true);
    assert.strictEqual(opens(mkRun({ total: 1, steps: [step()] })), false);
    assert.strictEqual(opens(mkRun({ total: 3 })), false);
  });

  t('runTotal: a live run the answer does not hold yet is added', () => {
    assert.strictEqual(runTotal(null, [mkRun()], 5), 5);
    assert.strictEqual(runTotal(mkRun({ id: 'live' }), [mkRun({ id: 'live' })], 5), 5);
    assert.strictEqual(runTotal(mkRun({ id: 'live' }), [mkRun()], 5), 6);
    assert.strictEqual(runTotal(mkRun({ id: 'live' }), undefined, 0), 1);
  });

  const broken = (over: Partial<RoutineRun> = {}): RoutineRun => mkRun({ id: 'f', state: 'failed', total: 3, steps: [failed('api')], ...over });

  t('lineOpen: only a line of several steps with a failed or timed-out one starts open, whatever its run\'s state', () => {
    const dflt = (r: RoutineRun) => lineOpen(new Map(), line(r));
    const open = { open: true, chosen: false }, closed = { open: false, chosen: false };
    assert.deepStrictEqual(dflt(broken()), open);
    assert.deepStrictEqual(dflt(broken({ steps: [step({ outcome: 'timeout' })] })), open);
    assert.deepStrictEqual(dflt(broken({ state: 'running', total: 12 })), open);
    assert.deepStrictEqual(dflt(broken({ state: 'lost', total: 6 })), open);
    assert.deepStrictEqual(dflt(broken({ state: 'lost', total: 6, steps: okSteps(2) })), closed);
    assert.deepStrictEqual(dflt(broken({ state: 'ok', steps: okSteps(3) })), closed);
    assert.deepStrictEqual(dflt(broken({ stopped: true, steps: [step({ outcome: 'stopped' })] })), closed);
    assert.deepStrictEqual(dflt(broken({ error: 'no pin ghost in this job', steps: [] })), closed);
    assert.deepStrictEqual(dflt(broken({ total: 1 })), closed);
  });

  const other = line(broken({ id: 'other' }));
  const otherFold = line(newer({ id: 'x' }), older({ id: 'y' }));
  const untouched = (choices: ReadonlyMap<string, boolean>): void => {
    assert.deepStrictEqual(lineOpen(choices, other), { open: true, chosen: false });
    assert.deepStrictEqual(lineOpen(choices, otherFold), { open: false, chosen: false });
  };

  t('chooseLine: closing a failed line holds, and the map it was given is not changed', () => {
    const target = line(broken());
    const before = new Map<string, boolean>();
    const after = chooseLine(before, target, false);
    assert.strictEqual(before.size, 0);
    assert.deepStrictEqual(lineOpen(after, target), { open: false, chosen: true });
    untouched(after);
  });

  t('chooseLine: the choice survives a newer repeat joining and the oldest run dropping out', () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => newer({ id }));
    const choices = chooseLine(new Map(), line(c, b, a), true);
    assert.deepStrictEqual(lineOpen(choices, line(d, c, b)), { open: true, chosen: true });
    untouched(choices);
  });

  t('lineOpen: of two choices in one line, the newest run\'s counts', () => {
    const [a, b] = ['a', 'b'].map(id => newer({ id }));
    for (const newest of [true, false]) {
      const choices = new Map([['a', !newest], ['b', newest]]);
      assert.deepStrictEqual(lineOpen(choices, line(b, a)), { open: newest, chosen: true });
      untouched(choices);
    }
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
