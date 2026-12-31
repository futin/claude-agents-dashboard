/**
 * The Routines page's pure view logic (`client/src/lib/routines.ts`): ledger row text, Runs day groups, stat formatting and the Repos helper's two
 * directions. Every date is built from local parts and `now` is passed in, so the cases hold in any TZ.
 */
import assert from 'node:assert';
import fs from 'node:fs';

import {
  busyAdd, busyRemove, canRunAgain, chipClass, costDelta, createPollSeq, focusRunNote, foldRuns, foreachLine, formatStat, groupRunsByDay, isFanOut, jobErrorText, jobErrorsText, jobTemplate, jobsSubtitle, launchdLabel, nameProblem,
  readForeach, dayBars, failedCount, fanChip, nextFire, shellJobMs, nextText, reconcileChip, reconcilePreview, rowText, runClock, dotTone, topFailure, jobFansOut, jobPins, pinFailed, pinOutcome, runAgainOnly, stepErrLine, runErrLine, runKicker, runPill, runRowErr, runRowNote, runsQueryString, setRepos,
  pausedLook, permissionNote, routinePermission, splitNext, splitSteps, stepErrText, stepNote, stepOutLine, stepName, stepPill, stepTook, successRate, topTokenShare, withLate, writeFailureText
} from '../../client/src/lib/routines.js';
import { nextSessionRow } from '../../client/src/lib/chatRow.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';
import { LABEL_PREFIX, parseJob } from '../../shared/routine-file.js';
import { nextAfter, parseCron } from '../../shared/cron.js';
import type { RoutineJob, RoutineJobRow, RoutineRun, RoutineStats, RoutineStep, Session } from '../../shared/types.js';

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

function mkRow(over: Partial<RoutineJobRow> = {}): RoutineJobRow {
  return {
    name: 'j', text: '', job: mkJob(), errors: [], mtimeMs: 0, installed: true, nextAt: at(4, 20, 7), last: null, running: null, ...over
  };
}

export function run(): number {
  console.log('\n=== routines.ts (client view logic) ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };

  t('rowText: a shell fan-out that finished this morning reads the mock\'s pull-pins row', () => {
    const r = mkRow({ last: mkRun({ startedAt: at(4, 19, 6), ms: 38_000, ok: 14, total: 14, steps: [step()] }) });
    assert.deepStrictEqual(rowText(r, NOW), { lastLine: '6:00 today · 38s', nextLine: 'tomorrow 07:00', pill: { text: '14 ok', tone: 'green' } });
  });

  t('rowText: a scheduled fan-out in flight reads running · n of N, with its start and "so far"', () => {
    const steps = Array.from({ length: 12 }, (_, i) => step({ index: i, repo: `r${i}`, outcome: i < 4 ? 'ok' : null }));
    const r = mkRow({ running: mkRun({ state: 'running', startedAt: at(4, 19, 11, 57), endedAt: null, ms: null, total: 12, steps }), nextAt: at(4, 19, 22) });
    assert.deepStrictEqual(rowText(r, NOW), { lastLine: '11:57 · 3m so far', nextLine: 'today 22:00', pill: { text: 'running · 4 of 12', tone: 'run' } });
  });

  t('rowText: a by-hand run of one repo reads running · <repo>, and a one-step run just running', () => {
    const hand = mkRun({ state: 'running', trigger: 'manual', startedAt: new Date(NOW.getTime() - 20_000).toISOString(), endedAt: null, total: 1, steps: [step({ repo: 'lookout', outcome: null })] });
    assert.deepStrictEqual(rowText(mkRow({ running: hand }), NOW), { lastLine: 'by hand · 20s', nextLine: 'tomorrow 07:00', pill: { text: 'running · lookout', tone: 'run' } });
    const plain = mkRun({ state: 'running', total: 1, steps: [step({ repo: null, outcome: null })] });
    assert.strictEqual(rowText(mkRow({ running: plain }), NOW).pill.text, 'running');
  });

  t('rowText: a paused job keeps its last run and reads "paused" for next; a claude run adds its cost', () => {
    const r = mkRow({
      job: mkJob({ enabled: false, run: 'claude' }), nextAt: null,
      last: mkRun({ startedAt: at(4, 7, 9), ms: 360_000, steps: [step({ costUsd: 0.5 }), step({ costUsd: 0.02 })] })
    });
    assert.deepStrictEqual(rowText(r, NOW), { lastLine: '12d ago · 6m · $0.52', nextLine: 'paused', pill: { text: 'ok', tone: 'green' } });
  });

  t('rowText: a manual job reads "manual" for next, paused or not; a scheduled paused one still reads "paused"', () => {
    for (const enabled of [false, true]) {
      const r = mkRow({ job: mkJob({ cron: 'manual', enabled }), nextAt: null });
      assert.deepStrictEqual(rowText(r, NOW), { lastLine: '', nextLine: 'manual', pill: { text: 'never run', tone: 'dim' } }, `enabled ${enabled}`);
    }
    assert.strictEqual(rowText(mkRow({ job: mkJob({ enabled: false }), nextAt: null }), NOW).nextLine, 'paused');
  });

  t('pausedLook: only an existing, disabled, non-manual job', () => {
    assert.strictEqual(pausedLook(null), false);
    assert.strictEqual(pausedLook(mkJob({ enabled: false })), true);
    assert.strictEqual(pausedLook(mkJob({ cron: 'manual', enabled: false })), false);
    assert.strictEqual(pausedLook(mkJob({ enabled: true })), false);
  });

  t('rowText: when the last run started: today, yesterday, under a fortnight ago in days, then the date', () => {
    const when = (start: string) => rowText(mkRow({ last: mkRun({ startedAt: start, ms: 11 * 60_000 }) }), NOW).lastLine;
    assert.strictEqual(when(at(4, 19, 0, 5)), '0:05 today · 11m');
    assert.strictEqual(when(at(4, 18, 22)), 'yesterday 22:00 · 11m');
    assert.strictEqual(when(at(4, 6, 9)), '13d ago · 11m');
    assert.strictEqual(when(at(4, 5, 9)), 'Apr 5 · 11m', 'a fortnight is the line');
    assert.strictEqual(when(at(4, 1, 9)), 'Apr 1 · 11m');
  });

  t('rowText: the next fire: today, tomorrow, then the date; always a padded clock', () => {
    const next = (iso: string) => rowText(mkRow({ nextAt: iso }), NOW).nextLine;
    assert.strictEqual(next(at(4, 19, 22)), 'today 22:00');
    assert.strictEqual(next(at(4, 20, 7)), 'tomorrow 07:00');
    assert.strictEqual(next(at(5, 1, 9, 30)), 'May 1 09:30');
    assert.strictEqual(rowText(mkRow({ nextAt: null }), NOW).nextLine, '—', 'enabled but nothing scheduled');
  });

  t('rowText: failed runs: some failed is amber, all failed and pre-step errors are red, a one-step failure is plain "failed"', () => {
    const pill = (over: Partial<RoutineRun>) => rowText(mkRow({ last: mkRun(over) }), NOW).pill;
    assert.deepStrictEqual(pill({ state: 'failed', ok: 10, failed: 2, total: 12 }), { text: '2 of 12 failed', tone: 'amber' });
    assert.deepStrictEqual(pill({ state: 'failed', ok: 0, failed: 12, total: 12 }), { text: '12 of 12 failed', tone: 'red' });
    assert.deepStrictEqual(pill({ state: 'failed', ok: 0, failed: 1, total: 1 }), { text: 'failed', tone: 'red' });
    assert.deepStrictEqual(pill({ state: 'failed', ok: 0, failed: 0, total: 0, error: 'no pins' }), { text: 'failed', tone: 'red' });
  });

  t('rowText: lost and refused read in mustard, a job that never ran says so, an unparsable file reads invalid', () => {
    assert.deepStrictEqual(rowText(mkRow({ last: mkRun({ state: 'lost', ms: null, endedAt: null }) }), NOW).pill, { text: 'lost', tone: 'mustard' });
    assert.deepStrictEqual(rowText(mkRow({ last: mkRun({ state: 'refused', ms: null, total: 0 }) }), NOW).pill, { text: 'not run', tone: 'mustard' });
    assert.deepStrictEqual(rowText(mkRow({ last: null }), NOW), { lastLine: '', nextLine: 'tomorrow 07:00', pill: { text: 'never run', tone: 'dim' } });
    assert.deepStrictEqual(rowText(mkRow({ job: null, errors: [{ line: 1, message: 'bad' }], nextAt: null }), NOW), { lastLine: '', nextLine: '—', pill: { text: 'invalid', tone: 'red' } });
  });

  t('rowText: an unreadable start time drops that part of the line instead of printing NaN', () => {
    const r = mkRow({ last: mkRun({ startedAt: 'garbage', ms: 38_000 }) });
    assert.strictEqual(rowText(r, NOW).lastLine, '38s');
  });

  t('groupRunsByDay: Apr 18 and Apr 15 against Sunday Apr 19 label "Yesterday · Sat 18" then "Wed 15", runs kept in arrival order', () => {
    const a = mkRun({ id: 'a', startedAt: at(4, 18, 22) });
    const b = mkRun({ id: 'b', startedAt: at(4, 18, 3, 12) });
    const c = mkRun({ id: 'c', startedAt: at(4, 15, 7) });
    const groups = groupRunsByDay([a, b, c], NOW);
    assert.deepStrictEqual(groups.map(g => g.label), ['Yesterday · Sat 18', 'Wed 15']);
    assert.deepStrictEqual(groups.map(g => g.runs.map(r => r.id)), [['a', 'b'], ['c']]);
  });

  t('groupRunsByDay: today gets its own label, an empty list gives no groups, a bad start time lands in a "—" group', () => {
    const groups = groupRunsByDay([mkRun({ id: 't', startedAt: at(4, 19, 9) }), mkRun({ id: 'x', startedAt: 'nope' }), mkRun({ id: 'o', startedAt: at(4, 11, 22) })], NOW);
    assert.deepStrictEqual(groups.map(g => g.label), ['Today · Sun 19', '—', 'Sat 11']);
    assert.deepStrictEqual(groupRunsByDay([], NOW), []);
  });

  t('groupRunsByDay: the same weekday a week back is not "Yesterday", and month ends count whole days', () => {
    const groups = groupRunsByDay([mkRun({ startedAt: at(4, 12, 9) })], NOW);
    assert.strictEqual(groups[0].label, 'Sun 12');
    const first = groupRunsByDay([mkRun({ startedAt: at(2, 28, 23) })], new Date(2026, 2, 1, 8, 0));
    assert.strictEqual(first[0].label, 'Yesterday · Sat 28');
  });

  t('formatStat: the mock\'s four shapes', () => {
    assert.strictEqual(formatStat(24.1, 'usd'), '$24.10');
    assert.strictEqual(formatStat(4_100_000, 'tokens'), '4.1M');
    assert.strictEqual(formatStat(18_720_000, 'ms'), '5h 12m');
    assert.strictEqual(formatStat(0.852, 'pct'), '85%');
  });

  t('formatStat: the edges of each shape', () => {
    assert.strictEqual(formatStat(0, 'usd'), '$0.00');
    assert.strictEqual(formatStat(0, 'tokens'), '0');
    assert.strictEqual(formatStat(850, 'tokens'), '850');
    assert.strictEqual(formatStat(1500, 'tokens'), '1.5k');
    assert.strictEqual(formatStat(99_900, 'tokens'), '99.9k');
    assert.strictEqual(formatStat(100_000, 'tokens'), '100k');
    assert.strictEqual(formatStat(310_000, 'tokens'), '310k');
    assert.strictEqual(formatStat(999_499, 'tokens'), '999k');
    assert.strictEqual(formatStat(999_500, 'tokens'), '1M');
    assert.strictEqual(formatStat(4_000_000, 'tokens'), '4M');
    assert.strictEqual(formatStat(500, 'ms'), '500ms');
    assert.strictEqual(formatStat(38_000, 'ms'), '38s');
    assert.strictEqual(formatStat(340_000, 'ms'), '5m 40s');
    assert.strictEqual(formatStat(360_000, 'ms'), '6m');
    assert.strictEqual(formatStat(3_599_600, 'ms'), '1h', 'a second short of the hour rounds up, never "60m"');
    assert.strictEqual(formatStat(18_000_000, 'ms'), '5h');
    assert.strictEqual(formatStat(1, 'pct'), '100%');
    assert.strictEqual(formatStat(NaN, 'usd'), '—');
    assert.strictEqual(formatStat(Infinity, 'ms'), '—');
  });

  t('foreachLine: pick lists the names, all is "pinned", cwd is empty (the caller writes cwd:)', () => {
    assert.strictEqual(foreachLine('pick', ['lookout', 'ixray']), 'foreach: [lookout, ixray]');
    assert.strictEqual(foreachLine('all', []), 'foreach: pinned');
    assert.strictEqual(foreachLine('cwd', []), '');
    assert.strictEqual(foreachLine('all', ['ignored']), 'foreach: pinned', 'picks only matter in Pick');
  });

  t('readForeach inverts foreachLine for every mode', () => {
    const file = (line: string) => `---\ncron: "0 9 * * *"\n${line}\nrun: claude\n---\nbody`;
    assert.deepStrictEqual(readForeach(file(foreachLine('pick', ['lookout', 'ixray']))), { mode: 'pick', picks: ['lookout', 'ixray'] });
    assert.deepStrictEqual(readForeach(file(foreachLine('all', []))), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach(file('cwd: ~/work/x')), { mode: 'cwd', picks: [] });
    assert.deepStrictEqual(readForeach(file(foreachLine('cwd', []))), { mode: 'cwd', picks: [] });
  });

  t('readForeach: quoted names, extra spaces, CRLF, an empty list and a pin named like a keyword', () => {
    assert.deepStrictEqual(readForeach('---\r\nforeach:   [ "a" ,\'b\',  c ]\r\n---\r\nx').picks, ['a', 'b', 'c']);
    assert.deepStrictEqual(readForeach('---\nforeach: []\n---\nx'), { mode: 'pick', picks: [] });
    assert.deepStrictEqual(readForeach('---\nforeach: [pinned]\n---\nx'), { mode: 'pick', picks: ['pinned'] });
    assert.deepStrictEqual(readForeach('---\nforeach: pinned   \n---\nx'), { mode: 'all', picks: [] });
  });

  t('readForeach reads the frontmatter only: a body that quotes the key, or a file with no frontmatter, is cwd', () => {
    assert.deepStrictEqual(readForeach('---\ncwd: ~/x\n---\nforeach: pinned\n'), { mode: 'cwd', picks: [] });
    assert.deepStrictEqual(readForeach('foreach: pinned\nno frontmatter'), { mode: 'cwd', picks: [] });
    assert.deepStrictEqual(readForeach(''), { mode: 'cwd', picks: [] });
    assert.deepStrictEqual(readForeach('---\nforeach: garbage\n---\nx'), { mode: 'cwd', picks: [] }, 'neither pinned nor a list: the validator reports it, the helper stays out');
  });

  t('createPollSeq: a tick is skipped while a fetch is out, and goes again once the newest has settled', () => {
    const q = createPollSeq();
    const a = q.next(false);
    assert.strictEqual(a, 1);
    assert.strictEqual(q.next(false), null, 'a timed tick does not pile on a slow fold');
    assert.strictEqual(q.settle(a as number), true);
    assert.strictEqual(q.next(false), 2);
  });

  t('createPollSeq: refresh supersedes a fetch in flight, and the older answer arriving late is not applied', () => {
    const q = createPollSeq();
    const slow = q.next(false) as number;
    const fast = q.next(true) as number;
    assert.strictEqual(fast, slow + 1, 'a forced poll goes even while one is out');
    assert.strictEqual(q.settle(fast), true, 'the newer answer lands first');
    assert.strictEqual(q.settle(slow), false, 'the older fold resolving after it is stale');
    assert.strictEqual(q.next(false), fast + 1, 'and the gate is open');
  });

  t('createPollSeq: a superseded answer arriving first does not open the gate or get applied', () => {
    const q = createPollSeq();
    const slow = q.next(false) as number;
    const fast = q.next(true) as number;
    assert.strictEqual(q.settle(slow), false);
    assert.strictEqual(q.next(false), null, 'the newest fetch is still out');
    assert.strictEqual(q.settle(fast), true);
  });

  t('formatStat: just under a million tokens promotes to M instead of reading 1000k', () => {
    assert.strictEqual(formatStat(999_500, 'tokens'), '1M');
    assert.strictEqual(formatStat(999_400, 'tokens'), '999k');
  });

  t('runsQueryString: days and limit always, filters and focus only when set', () => {
    assert.strictEqual(runsQueryString({ days: 30, job: '', outcome: '', runner: '', limit: 0, focus: '' }), '?days=30&limit=0');
    assert.strictEqual(runsQueryString({ days: 7, job: 'git-sync-all', outcome: 'failed', runner: 'claude', limit: 100, focus: 'r1' }),
      '?days=7&limit=100&job=git-sync-all&outcome=failed&runner=claude&focus=r1');
  });

  t('readForeach: a trailing comment on the line is not the value (the spec example file reads as All pinned)', () => {
    assert.deepStrictEqual(readForeach('---\nforeach: pinned               # absent = run once\n---\n'), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach('---\nforeach: [a, b]  # two\n---\n'), { mode: 'pick', picks: ['a', 'b'] });
    assert.deepStrictEqual(readForeach(jobTemplate('skill')), { mode: 'all', picks: [] });
  });

  t('readForeach: a quoted value reads like the bare one, as the validator unquotes it; mismatched quotes stay cwd', () => {
    assert.deepStrictEqual(readForeach('---\nforeach: "pinned"\n---\n'), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach("---\nforeach: 'pinned'\n---\n"), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach('---\nforeach: "[a, b]"\n---\n'), { mode: 'pick', picks: ['a', 'b'] });
    assert.deepStrictEqual(readForeach('---\nforeach: "pinned" # all of them\n---\n'), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach('---\nforeach: "pinned\'\n---\n'), { mode: 'cwd', picks: [] });
  });

  t('readForeach: a BOM or CRLF file reads the way the server reads it', () => {
    assert.deepStrictEqual(readForeach('﻿---\nrun: claude\nforeach: pinned\n---\n/x\n'), { mode: 'all', picks: [] });
    assert.deepStrictEqual(readForeach('﻿---\r\nrun: claude\r\nforeach: [a, b]\r\n---\r\n/x\r\n'), { mode: 'pick', picks: ['a', 'b'] });
  });

  t('readForeach: a space before the colon is not the key (the server rejects that line), and an unclosed fence is cwd', () => {
    assert.deepStrictEqual(readForeach('---\nrun: claude\nforeach : pinned\n---\n'), { mode: 'cwd', picks: [] });
    assert.deepStrictEqual(readForeach('---\nrun: claude\nforeach: pinned\n'), { mode: 'cwd', picks: [] });
  });

  t('setRepos keeps a BOM and every byte it does not own', () => {
    const out = setRepos('﻿---\ncron: "0 9 * * *"\nrun: claude\ncwd: ~/x\n---\n/x\n', 'all', []);
    assert.strictEqual(out, '﻿---\ncron: "0 9 * * *"\nrun: claude\nforeach: pinned\n---\n/x\n');
  });

  t('readForeach agrees with parseJob on every spelling of the foreach line', () => {
    const job = (line: string | null) => ['---', 'cron: "0 9 * * *"', 'run: claude', ...(line === null ? [] : [line]), '---', '/git-sync', ''].join('\n');
    const variants: Array<[string, string]> = [
      ['plain', job('foreach: pinned')],
      ['BOM', '﻿' + job('foreach: pinned')],
      ['CRLF', job('foreach: pinned').replace(/\n/g, '\r\n')],
      ['BOM+CRLF', '﻿' + job('foreach: pinned').replace(/\n/g, '\r\n')],
      ['quoted', job('foreach: "pinned"')],
      ['comment', job('foreach: pinned # c')],
      ['list', job('foreach: [a, b]')],
      ['space before colon', job('foreach : pinned')],
      ['indented', job('  foreach: pinned')],
      ['no foreach', job(null)],
    ];
    for (const [label, text] of variants) {
      const parsed = parseJob('a', text, 'mac').job;
      const want = parsed === null || parsed.foreach === null
        ? { mode: 'cwd', picks: [] }
        : parsed.foreach === 'pinned' ? { mode: 'all', picks: [] } : { mode: 'pick', picks: parsed.foreach };
      assert.deepStrictEqual(readForeach(text), want, label);
    }
  });

  t('readForeach agrees with parseJob on every spelling of pinned and of a list', () => {
    for (const value of ['pinned', '"pinned"', "'pinned'", '[a, b]', '"[a, b]"']) {
      const text = `---\ncron: "0 9 * * *"\nrun: claude\nforeach: ${value}\n---\n/git-sync\n`;
      const { job, errors } = parseJob('parity', text, 'mac');
      assert.deepStrictEqual(errors, [], value);
      const expected = job!.foreach === 'pinned' ? { mode: 'all', picks: [] } : { mode: 'pick', picks: job!.foreach };
      assert.deepStrictEqual(readForeach(text), expected, value);
    }
  });

  t('setRepos: all on a quoted foreach: "pinned" file rewrites that line, never adds a second', () => {
    const out = setRepos('---\nrun: shell\nforeach: "pinned"\n---\necho\n', 'all', []);
    assert.strictEqual(out.split('\n').filter(l => /^foreach\s*:/.test(l)).length, 1);
    assert.deepStrictEqual(readForeach(out), { mode: 'all', picks: [] });
  });

  t('setRepos: pick rewrites foreach in place and keeps its comment; all writes pinned', () => {
    const src = '---\ncron: "0 7 * * *"\nrun: shell\nforeach: pinned   # keep me\nenabled: true\n---\nbody\n';
    assert.strictEqual(setRepos(src, 'pick', ['a', 'b']), '---\ncron: "0 7 * * *"\nrun: shell\nforeach: [a, b]   # keep me\nenabled: true\n---\nbody\n');
    assert.strictEqual(setRepos(setRepos(src, 'pick', ['a']), 'all', []), src);
  });

  t('setRepos: from a cwd file, all inserts foreach after run: and drops the cwd: line; a # cwd comment stays', () => {
    const src = '---\ncron: "0 7 * * *"\nrun: shell\n# cwd: ~/x\ncwd: ~/Documents/x\nenabled: true\n---\nbody\n';
    assert.strictEqual(setRepos(src, 'all', []), '---\ncron: "0 7 * * *"\nrun: shell\nforeach: pinned\n# cwd: ~/x\nenabled: true\n---\nbody\n');
  });

  t('setRepos: cwd drops foreach and leaves cwd: alone; a body line naming the key is untouched; no frontmatter is unchanged', () => {
    const src = '---\nrun: shell\nforeach: [a]\ncwd: ~/y\n---\nforeach: pinned\n';
    assert.strictEqual(setRepos(src, 'cwd', []), '---\nrun: shell\ncwd: ~/y\n---\nforeach: pinned\n');
    assert.strictEqual(setRepos('no frontmatter', 'all', []), 'no frontmatter');
    assert.strictEqual(setRepos('---\nrun: shell\n', 'all', []), '---\nrun: shell\n');
  });

  t('setRepos: CRLF files keep CRLF on the rewritten and inserted lines', () => {
    assert.strictEqual(setRepos('---\r\nrun: shell\r\n---\r\nx\r\n', 'pick', ['a']), '---\r\nrun: shell\r\nforeach: [a]\r\n---\r\nx\r\n');
    assert.strictEqual(setRepos('---\r\nrun: shell\r\nforeach: pinned\r\n---\r\n', 'cwd', []), '---\r\nrun: shell\r\n---\r\n');
  });

  t('jobTemplate: every kind parses with no errors, and each is the runner its kind says', () => {
    for (const kind of ['shell', 'prompt', 'skill'] as const) {
      const parsed = parseJob('a-job', jobTemplate(kind), 'mac');
      assert.deepStrictEqual(parsed.errors, [], `${kind}: ${JSON.stringify(parsed.errors)}`);
      assert.strictEqual(parsed.job?.run, kind === 'shell' ? 'shell' : 'claude');
      assert.strictEqual(parsed.job?.foreach, 'pinned');
    }
    assert.strictEqual(parseJob('a-job', jobTemplate('skill'), 'mac').job?.body, '/git-sync');
    assert.strictEqual(parseJob('a-job', jobTemplate('shell'), 'mac').job?.script, 'git pull --ff-only --quiet');
  });

  t('nameProblem: empty, bad pattern, reserved, taken, then fine', () => {
    assert.strictEqual(nameProblem('', []), 'Name the job; it becomes the filename.');
    assert.strictEqual(nameProblem('Pull_Pins', []), 'Lowercase letters, digits and - only.');
    assert.strictEqual(nameProblem('runs', []), 'runs is reserved.');
    assert.strictEqual(nameProblem('pull-pins', ['pull-pins']), 'A job named pull-pins already exists.');
    assert.strictEqual(nameProblem('pull-pins', ['other']), null);
  });

  const AUTO = { mode: 'auto', ceiling: 'auto' } as const;
  const claude = (...keys: string[]): string => ['---', 'cron: "0 9 * * *"', 'run: claude', ...keys, '---', '/git-sync', ''].join('\n');

  t('routinePermission: the runner’s mode, read through the shared fence, so a BOM or CRLF file reads the same', () => {
    assert.strictEqual(routinePermission('\uFEFF' + claude('permission-mode: acceptEdits'), AUTO), 'acceptEdits');
    assert.strictEqual(routinePermission('\uFEFF' + claude('permission-mode: acceptEdits').replace(/\n/g, '\r\n'), AUTO), 'acceptEdits');
    assert.strictEqual(routinePermission(claude('permission-mode: auto'), AUTO), 'auto');
    assert.strictEqual(routinePermission(claude('permission-mode: "acceptEdits"  # comment'), AUTO), 'acceptEdits');
    assert.strictEqual(routinePermission(jobTemplate('skill'), AUTO), 'acceptEdits');
  });

  t('routinePermission: no key takes the host default; the ceiling clamps by the runner’s ladder', () => {
    assert.strictEqual(routinePermission(claude(), AUTO), 'auto');
    assert.strictEqual(routinePermission(claude(), { mode: 'plan', ceiling: 'auto' }), 'plan');
    assert.strictEqual(routinePermission(claude('permission-mode: auto'), { mode: 'auto', ceiling: 'acceptEdits' }), 'acceptEdits');
    assert.strictEqual(routinePermission(claude('permission-mode: acceptEdits'), { mode: 'auto', ceiling: 'plan' }), 'plan');
    // An unknown default ranks as auto, as the runner's clampPermission does.
    assert.strictEqual(routinePermission(claude(), { mode: 'bypassPermissions', ceiling: 'acceptEdits' }), 'acceptEdits');
  });

  t('routinePermission: an indented key or a space before the colon is no key, as the parser reads it', () => {
    assert.strictEqual(routinePermission(claude(' permission-mode: plan'), AUTO), 'auto');
    assert.strictEqual(routinePermission(claude('permission-mode : plan'), AUTO), 'auto');
    assert.strictEqual(routinePermission(claude('permission-mode: plan').replace('/git-sync', 'permission-mode: auto'), AUTO), 'plan');
  });

  t('routinePermission: null for no frontmatter, an unclosed fence and a shell job, which runs no claude', () => {
    assert.strictEqual(routinePermission('permission-mode: auto\n', AUTO), null);
    assert.strictEqual(routinePermission('---\nrun: claude\npermission-mode: auto\n', AUTO), null);
    assert.strictEqual(routinePermission(jobTemplate('shell'), AUTO), null);
  });

  t('routinePermission mirrors parseJob: every mode the parser reads off a file is the mode read here', () => {
    const files = [
      claude('permission-mode: acceptEdits'), '\uFEFF' + claude('permission-mode: acceptEdits'), claude('permission-mode: acceptEdits').replace(/\n/g, '\r\n'),
      claude("permission-mode: 'acceptEdits'"), claude('permission-mode: acceptEdits # why'), claude('permission-mode: auto'), claude('permission-mode: plan')
    ];
    for (const text of files) {
      const parsed = parseJob('j', text, 'wsl');
      assert.deepStrictEqual(parsed.errors, [], JSON.stringify(text));
      assert.strictEqual(routinePermission(text, AUTO), parsed.job!.permissionMode, JSON.stringify(text));
    }
  });

  t('permissionNote: acceptEdits keeps today’s note, auto names how to lower it and whether it came from the host, plan says nothing', () => {
    assert.strictEqual(permissionNote(claude('permission-mode: acceptEdits'), AUTO),
      'permission-mode acceptEdits: the run can edit files in each repo without asking. bypassPermissions is refused here.');
    const own = permissionNote(claude('permission-mode: auto'), AUTO) ?? '';
    assert.match(own, /^permission-mode auto: the run approves edits and commands on its own/);
    assert.match(own, /permission-mode: plan or acceptEdits/);
    assert.match(own, /bypassPermissions is refused here\.$/);
    assert.ok(!own.includes('host default'), own);
    const host = permissionNote(claude(), AUTO) ?? '';
    assert.match(host, /host default/);
    assert.match(host, /bypassPermissions is refused here\.$/);
    assert.strictEqual(permissionNote(claude('permission-mode: plan'), AUTO), null);
    assert.strictEqual(permissionNote(jobTemplate('shell'), AUTO), null);
    assert.strictEqual(permissionNote('\uFEFF' + claude('permission-mode: acceptEdits'), AUTO)?.startsWith('permission-mode acceptEdits:'), true);
  });

  const row = (id: string, status: Session['status']): Session => ({ id, status } as Session);

  t('nextSessionRow: a later tick replaces the open row, so a status change reaches the drawer', () => {
    const prev = row('a', 'working');
    assert.deepStrictEqual(nextSessionRow(prev, 'a', true, row('a', 'idle')), row('a', 'idle'));
  });

  t('nextSessionRow: an answer for another id, or after the drawer moved on, is not applied', () => {
    const prev = row('b', 'working');
    assert.strictEqual(nextSessionRow(prev, 'a', true, row('a', 'idle')), prev);
    assert.strictEqual(nextSessionRow(prev, 'b', true, row('a', 'idle')), prev);
    assert.strictEqual(nextSessionRow(null, 'a', true, row('a', 'idle')), null);
  });

  t('nextSessionRow: a failed or bodiless tick keeps the last row', () => {
    const prev = row('a', 'working');
    assert.strictEqual(nextSessionRow(prev, 'a', false, { error: 'no such session' }), prev);
    assert.strictEqual(nextSessionRow(prev, 'a', false, row('a', 'idle')), prev);
    assert.strictEqual(nextSessionRow(prev, 'a', true, null), prev);
    assert.strictEqual(nextSessionRow(prev, 'a', true, 'x'), prev);
  });

  t('splitNext: day then clock on the last space; a one-word line stays one line', () => {
    assert.deepStrictEqual(splitNext('tomorrow 07:00'), ['tomorrow', '07:00']);
    assert.deepStrictEqual(splitNext('Nov 1 09:30'), ['Nov 1', '09:30']);
    assert.deepStrictEqual(splitNext('paused'), ['paused', null]);
  });

  t('withLate: late lands after the time, alone on an empty line, and nowhere when the run was on time', () => {
    assert.strictEqual(withLate('6:00 today · 38s', true), '6:00 today · late · 38s');
    assert.strictEqual(withLate('22:00', true), '22:00 · late');
    assert.strictEqual(withLate('', true), 'late');
    assert.strictEqual(withLate('6:00 today · 38s', false), '6:00 today · 38s');
    assert.strictEqual(runClock(mkRun({ startedAt: at(4, 19, 7, 5), late: true })), '07:05 · late');
  });

  t('writeFailureText: read-only and token 403s, not-owner, running, 404, 422, network, anything else', () => {
    assert.strictEqual(writeFailureText('Run now', 403, { error: 'read-only from this network' }), READ_ONLY_TEXT);
    assert.strictEqual(writeFailureText('Run now', 403, { error: 'bad token' }), 'Run now needs the Answer token — set it under Settings › Local › Connection.');
    assert.strictEqual(writeFailureText('Save', 409, { error: 'not-owner' }), 'Another server owns the routines on this machine; this one only reads.');
    assert.strictEqual(writeFailureText('Run now', 409, { error: 'already-running' }), 'Run now: the job is already running.');
    assert.strictEqual(writeFailureText('Stop', 409, { error: 'not-running' }), 'Stop: the job is not running.');
    assert.strictEqual(writeFailureText('Save', 409, { error: 'changed' }), 'Save: the file changed on disk since it was opened — reload it first.');
    assert.strictEqual(writeFailureText('Delete', 404, null), 'Delete: no such job.');
    assert.strictEqual(writeFailureText('Save', 422, { errors: [] }), 'Save: the file has errors.');
    assert.strictEqual(writeFailureText('Reveal', 0, null), 'Reveal failed: the server did not answer.');
    assert.strictEqual(writeFailureText('Reconcile', 500, { error: 'x' }), 'Reconcile failed (HTTP 500).');
    // Run now's other 409s (server/lib/routine-run.ts RunResult), its 400 and its 500.
    assert.strictEqual(writeFailureText('Run now', 409, { error: 'invalid' }), 'Run now: the job file has errors — fix them before running it.');
    assert.strictEqual(writeFailureText('Run now', 409, { error: 'no-plugin' }), 'Run now needs the dashboard plugin installed on this machine.');
    assert.strictEqual(writeFailureText('Run now', 400, { error: 'bad-only' }), 'Run now: the steps picked to run were not valid.');
    assert.strictEqual(writeFailureText('Run now', 500, { error: 'spawn-failed' }), 'Run now failed: the job could not be launched.');
    assert.strictEqual(writeFailureText('Run now', 409, { error: 'toString' }), 'Run now failed (HTTP 409).', 'an inherited key is not a code');
  });

  const stats = (over: Partial<RoutineStats> = {}): RoutineStats => ({
    runs: 0, ok: 0, failed: 0, lost: 0, costUsd: 0, tokensIn: 0, tokensOut: 0, wallMs: 0, medianMs: null, byDay: [], byJob: [],
    prev: { costUsd: 0, runs: 0 }, ...over
  });
  const jobStat = (job: string, over: Partial<RoutineStats['byJob'][number]> = {}): RoutineStats['byJob'][number] => ({ job, failed: 0, tokens: 0, ms: 0, ...over });

  t('costDelta: up is red, down is green, a flat or empty previous window says so', () => {
    assert.deepStrictEqual(costDelta(stats({ costUsd: 24.1, prev: { costUsd: 20.7, runs: 50 } }), 30), { text: '↑ $3.40 vs previous 30d', dir: 'up' });
    assert.deepStrictEqual(costDelta(stats({ costUsd: 1, prev: { costUsd: 2.5, runs: 3 } }), 7), { text: '↓ $1.50 vs previous 7d', dir: 'dn' });
    assert.deepStrictEqual(costDelta(stats({ costUsd: 1, prev: { costUsd: 1.001, runs: 3 } }), 7), { text: 'same as previous 7d', dir: null });
    assert.deepStrictEqual(costDelta(stats({ costUsd: 1 }), 90), { text: 'nothing in the previous 90d', dir: null });
  });

  t('successRate: ok over ok + failed + lost; NaN reads — when nothing finished', () => {
    assert.strictEqual(formatStat(successRate(stats({ ok: 52, failed: 8, lost: 1 })), 'pct'), '85%');
    assert.strictEqual(formatStat(successRate(stats()), 'pct'), '—');
  });

  t('topTokenShare: the biggest job and its share; one job alone, or no tokens, is null', () => {
    const r = (job: string, tokens: number) => jobStat(job, { tokens });
    assert.deepStrictEqual(topTokenShare([r('a', 71), r('b', 20), r('c', 9)]), { job: 'a', share: 0.71 });
    assert.strictEqual(topTokenShare([r('a', 10), r('b', 0)]), null);
    assert.strictEqual(topTokenShare([r('a', 0), r('b', 0)]), null);
    assert.strictEqual(topTokenShare([]), null);
  });

  t('runKicker: a finished fan-out, a late one, a by-hand run in flight, a plain run', () => {
    const fan = mkRun({ startedAt: at(4, 18, 22), ms: 664_000, total: 12, steps: [step({ repo: 'a', costUsd: 0.5 }), step({ repo: 'b', costUsd: 0.34 })] });
    assert.strictEqual(runKicker(fan, NOW), 'Yesterday 22:00 · by schedule · 12 repos · 11m 4s · $0.84');
    assert.strictEqual(runKicker({ ...fan, startedAt: at(4, 17, 22), late: true }, NOW), 'Apr 17 22:00 · by schedule · late · 12 repos · 11m 4s · $0.84');
    const live = mkRun({ state: 'running', trigger: 'manual', startedAt: at(4, 19, 11, 59), ms: null, total: 1, steps: [step({ repo: 'lookout', outcome: null })] });
    assert.strictEqual(runKicker(live, NOW), 'Now · by hand · 1 repo · 1m so far');
    assert.strictEqual(runKicker(mkRun({ startedAt: at(4, 19, 6) }), NOW), 'Today 06:00 · by schedule · 38s');
    assert.strictEqual(isFanOut(mkRun()), false);
  });

  t('stepPill: ok, exit code, failed with no code, timeout, stopped, skipped, in flight, lost', () => {
    assert.deepStrictEqual(stepPill(step(), 'ok'), { text: 'ok', tone: 'green' });
    assert.deepStrictEqual(stepPill(step({ outcome: 'failed', exit: 1 }), 'failed'), { text: 'exit 1', tone: 'red' });
    assert.deepStrictEqual(stepPill(step({ outcome: 'failed', exit: null }), 'failed'), { text: 'failed', tone: 'red' });
    assert.deepStrictEqual(stepPill(step({ outcome: 'timeout' }), 'failed'), { text: 'timeout', tone: 'red' });
    assert.deepStrictEqual(stepPill(step({ outcome: 'stopped' }), 'failed'), { text: 'stopped', tone: 'mustard' });
    assert.deepStrictEqual(stepPill(step({ outcome: 'skipped' }), 'ok'), { text: 'skipped', tone: 'dim' });
    assert.deepStrictEqual(stepPill(step({ outcome: null }), 'running'), { text: 'running', tone: 'run' });
    assert.deepStrictEqual(stepPill(step({ outcome: null }), 'lost'), { text: 'lost', tone: 'mustard' });
    assert.deepStrictEqual(runPill(mkRun({ state: 'lost' })), { text: 'lost', tone: 'mustard' });
  });

  t('splitSteps: failures always show in order, ok steps fill up to the limit, the rest are counted', () => {
    const s = [step({ index: 0 }), step({ index: 1, outcome: 'failed' }), step({ index: 2 }), step({ index: 3 }), step({ index: 4, outcome: 'failed' })];
    const four = splitSteps(s, 4);
    assert.deepStrictEqual(four.shown.map(x => x.index), [0, 1, 2, 4]);
    assert.strictEqual(four.hiddenOk, 1);
    const none = splitSteps(s, 0);
    assert.deepStrictEqual(none.shown.map(x => x.index), [1, 4]);
    assert.strictEqual(none.hiddenOk, 3);
    assert.strictEqual(launchdLabel('git-sync-all'), 'com.claude-dashboard.routine.git-sync-all');
  });

  t('launchdLabel builds on the shared LABEL_PREFIX, and routines.ts copies neither it nor the reserved names', () => {
    assert.strictEqual(launchdLabel('x'), LABEL_PREFIX + 'x');
    const source = fs.readFileSync(new URL('../../client/src/lib/routines.ts', import.meta.url), 'utf8');
    assert.ok(!source.includes('com.claude-dashboard.routine.'), 'the label prefix is imported from shared/routine-file.ts');
    assert.ok(!source.includes("new Set(['runs'"), 'the reserved names are imported from shared/routine-file.ts');
  });

  t('reconcileChip: owned by <x>, not owner for a server that never opted in, then the owner\'s verdicts', () => {
    const rep = (state: 'in-sync' | 'drift' | 'failed', n = 0) => ({ state, changes: Array.from({ length: n }, () => ({ name: 'a', action: 'install' as const, why: '' })), unchanged: 0, error: null, at: '' });
    assert.deepStrictEqual(reconcileChip({ owner: { ownedBy: '/x:4173' }, reconcile: rep('in-sync'), jobs: [] }), { text: 'owned by /x:4173', tone: 'dim' });
    assert.deepStrictEqual(reconcileChip({ owner: { ownedBy: '' }, reconcile: rep('in-sync'), jobs: [] }), { text: 'not owner', tone: 'dim' });
    assert.deepStrictEqual(reconcileChip({ owner: 'owner', reconcile: rep('in-sync'), jobs: [mkRow(), mkRow({ installed: false })] }), { text: '1 installed · in sync', tone: 'green' });
    assert.deepStrictEqual(reconcileChip({ owner: 'owner', reconcile: rep('drift', 2), jobs: [] }), { text: 'drift · 2 to apply', tone: 'amber' });
    assert.deepStrictEqual(reconcileChip({ owner: 'owner', reconcile: rep('failed'), jobs: [] }), { text: 'reconcile failed', tone: 'red' });
  });

  t('the drift chip and the reconcile preview count the same changes: a pending one is not to apply', () => {
    const changes = [{ name: 'a', action: 'install' as const, why: 'new' }, { name: 'busy', action: 'pending' as const, why: 'running' }];
    const report = { state: 'drift' as const, changes, unchanged: 0, error: null, at: '' };
    assert.deepStrictEqual(reconcileChip({ owner: 'owner', reconcile: report, jobs: [] }), { text: 'drift · 1 to apply', tone: 'amber' });
    assert.strictEqual(reconcilePreview(report)?.summary, '1 change to apply · 1 pending');
    const deferred = { ...report, state: 'pending' as const, changes: [changes[1]] };
    assert.deepStrictEqual(reconcileChip({ owner: 'owner', reconcile: deferred, jobs: [] }), { text: '1 pending', tone: 'mustard' });
  });

  t('reconcilePreview: one row per change, pending listed but not counted, the nameless change named, Apply only with work to do', () => {
    const p = reconcilePreview({
      state: 'drift', unchanged: 2, error: null, at: '',
      changes: [
        { name: 'pull-pins', action: 'install', why: 'new' }, { name: 'old', action: 'remove', why: 'file gone' },
        { name: 'busy', action: 'pending', why: 'running' }, { name: '', action: 'remove', why: '1 unrecognised line(s) in the marker block' }
      ]
    });
    assert.deepStrictEqual(p, {
      summary: '3 changes to apply · 1 pending · 2 unchanged',
      rows: [
        { key: '0:pull-pins', name: 'pull-pins', action: 'install', why: 'new' }, { key: '1:old', name: 'old', action: 'remove', why: 'file gone' },
        { key: '2:busy', name: 'busy', action: 'pending', why: 'running' }, { key: '3:', name: 'crontab block', action: 'remove', why: '1 unrecognised line(s) in the marker block' }
      ],
      error: null,
      canApply: true
    });
    assert.strictEqual(reconcilePreview({ state: 'drift', unchanged: 0, error: null, at: '', changes: [{ name: 'a', action: 'update', why: 'changed' }] })?.summary, '1 change to apply');
  });

  t('reconcilePreview: nothing to do, all-pending and a refused plan cannot apply; a non-report body is null', () => {
    assert.deepStrictEqual(reconcilePreview({ state: 'in-sync', changes: [], unchanged: 3, error: null, at: '' }),
      { summary: 'Nothing to do · 3 unchanged', rows: [], error: null, canApply: false });
    assert.deepStrictEqual(reconcilePreview({ state: 'in-sync', changes: [], unchanged: 0, error: null, at: '' })?.summary, 'Nothing to do');
    const pend = reconcilePreview({ state: 'pending', changes: [{ name: 'busy', action: 'pending', why: 'running' }], unchanged: 0, error: null, at: '' });
    assert.strictEqual(pend?.summary, '1 pending');
    assert.strictEqual(pend?.canApply, false);
    const bad = reconcilePreview({ state: 'no-plugin', changes: [], unchanged: 0, error: 'plugin not installed', at: '' });
    assert.strictEqual(bad?.error, 'plugin not installed');
    assert.strictEqual(bad?.canApply, false);
    assert.strictEqual(reconcilePreview(null), null);
    assert.strictEqual(reconcilePreview({ error: 'reconcile failed' }), null);
  });

  t('chipClass: the running tone never takes `.rtn-run`, the fold row grid it once collided with', () => {
    assert.strictEqual(chipClass('run'), 'git-chip rtn-runner');
    assert.strictEqual(chipClass('red'), 'git-chip rtn-red');
    assert.strictEqual(chipClass('green'), 'git-chip green');
  });

  t('dotTone: running wins over paused, paused wins over the last outcome, mustard reads lost', () => {
    assert.strictEqual(dotTone({ text: 'running', tone: 'run' }, false), 'live');
    assert.strictEqual(dotTone({ text: 'failed', tone: 'red' }, false), 'off');
    assert.strictEqual(dotTone({ text: 'ok', tone: 'green' }, true), 'ok');
    assert.strictEqual(dotTone({ text: '2 of 12 failed', tone: 'amber' }, true), 'warn');
    assert.strictEqual(dotTone({ text: 'failed', tone: 'red' }, true), 'bad');
    assert.strictEqual(dotTone({ text: 'lost', tone: 'mustard' }, true), 'lost');
    assert.strictEqual(dotTone({ text: 'never run', tone: 'dim' }, true), '');
  });

  t('topFailure: the job with the most failures against them all; null when nothing failed', () => {
    const r = (job: string, failed: number) => jobStat(job, { failed });
    assert.strictEqual(topFailure([r('a', 0)]), null);
    assert.strictEqual(topFailure([r('a', 2), r('b', 1), r('c', 0)]), '2 of 3 failures: a');
    assert.strictEqual(topFailure([r('a', 2)]), 'all 2 from a');
    assert.strictEqual(topFailure([r('a', 1), r('b', 1)]), '1 of 2 failures: a', 'a tie goes to the job seen first');
  });

  const mkPin = (dirName: string, name: string, path: string | null = `/r/${name}`, listed = true) => ({ dirName, name, path, listed });
  const WORK = mkPin('-w-api', 'api', '/w/api');
  const OSS = mkPin('-o-api', 'api', '/o/api');
  const WEB = mkPin('-w-web', 'web', '/w/web');

  t('jobPins: pinned = listed pins only, a list keeps its order and its unpinned entries, cwd is none', () => {
    const pins = [mkPin('-x', 'x'), mkPin('-dead', 'dead', null, false), mkPin('-y', 'y')];
    assert.deepStrictEqual(jobPins('pinned', pins).map(p => p.key), ['-x', '-y']);
    assert.deepStrictEqual(jobPins(['y', 'not-here'], pins), [
      { key: '-y', name: 'y', where: null, path: '/r/y' }, { key: 'not-here', name: 'not-here', where: null, path: null }
    ]);
    assert.deepStrictEqual(jobPins(null, pins), []);
  });

  t('jobPins: two pins named api have their own keys and show their paths; the pin beside them does not (#852)', () => {
    const rows = [{ key: '-w-api', name: 'api', where: '/w/api', path: '/w/api' }, { key: '-o-api', name: 'api', where: '/o/api', path: '/o/api' }];
    assert.deepStrictEqual(jobPins('pinned', [WORK, OSS, WEB]), [...rows, { key: '-w-web', name: 'web', where: null, path: '/w/web' }]);
    assert.deepStrictEqual(jobPins(['-w-api', '-o-api'], [WORK, OSS, WEB]), rows);
    assert.deepStrictEqual(jobPins(['-o-api', 'web'], [WORK, OSS, WEB]).map(p => p.where), [null, null], 'the twin is not in this job');
  });

  t('jobPins: an ambiguous entry stays as written; two entries for one pin are one row', () => {
    assert.deepStrictEqual(jobPins(['api'], [WORK, OSS]), [{ key: 'api', name: 'api', where: null, path: null }]);
    assert.deepStrictEqual(jobPins(['web', '-w-web'], [WEB]).map(p => p.key), ['-w-web']);
  });

  t('pinOutcome: the step that ran in the pin\'s path, so a dirName entry and each of two same-named pins find their own (#852)', () => {
    const run = mkRun({ state: 'failed', steps: [
      step({ repo: 'api', cwd: '/w/api', outcome: 'ok' }), step({ repo: 'api', cwd: '/o/api', outcome: 'failed', exit: 1 })
    ] });
    const [work, oss] = jobPins('pinned', [WORK, OSS]);
    assert.deepStrictEqual(pinOutcome(run, work, [WORK, OSS]), { text: 'ok', tone: 'green' });
    assert.deepStrictEqual(pinOutcome(run, oss, [WORK, OSS]), { text: 'exit 1', tone: 'red' });
    assert.deepStrictEqual(pinOutcome(run, jobPins(['-o-api'], [WORK, OSS])[0], [WORK, OSS]), { text: 'exit 1', tone: 'red' });
  });

  t('pinOutcome: no step in the path falls back to the name, unless another row shares it; a null path never matches a null cwd', () => {
    const run = mkRun({ state: 'failed', steps: [step({ repo: 'api', cwd: '/old/api', outcome: 'failed', exit: 1 }), step({ repo: 'gone', cwd: null, outcome: 'skipped' })] });
    assert.deepStrictEqual(pinOutcome(run, jobPins('pinned', [WORK])[0], [WORK]), { text: 'exit 1', tone: 'red' });
    for (const pin of jobPins('pinned', [WORK, OSS])) assert.strictEqual(pinOutcome(run, pin, [WORK, OSS]), null, pin.key);
    assert.strictEqual(pinOutcome(run, jobPins(['other'], [])[0], []), null);
    assert.strictEqual(pinOutcome(null, jobPins(['api'], [WORK])[0], [WORK]), null);
  });

  t('runAgainOnly: the dirName of the pin the step ran in; the repo name only for a step with no folder (#852)', () => {
    const pins = [WORK, OSS];
    assert.deepStrictEqual(runAgainOnly(step({ repo: 'api', cwd: '/w/api' }), pins), ['-w-api']);
    assert.deepStrictEqual(runAgainOnly(step({ repo: 'api', cwd: '/o/api' }), pins), ['-o-api']);
    assert.deepStrictEqual(runAgainOnly(step({ repo: 'api', cwd: null }), [mkPin('-n', '-n', null)]), ['api']);
  });

  t('runAgainOnly and canRunAgain: a step whose folder is no pin is not run again, whatever pins are listed or before the pins are read (#852)', () => {
    const old = step({ repo: 'api', cwd: '/w/api', outcome: 'failed' });
    for (const pins of [[OSS], [OSS, mkPin('-x-api', 'api', '/x/api')], [mkPin('-n-api', 'api', null)], [WEB], []]) {
      assert.strictEqual(runAgainOnly(old, pins), null);
      assert.strictEqual(canRunAgain(old, mkRow(), true, pins), false);
    }
    assert.strictEqual(canRunAgain(old, mkRow(), true, [WORK, OSS]), true);
  });

  t('pinOutcome: a step of a repo that is still pinned is not shown on another row by name (#852)', () => {
    const run = mkRun({ state: 'failed', steps: [step({ repo: 'api', cwd: '/w/api', outcome: 'failed', exit: 1 })] });
    const [oss] = jobPins(['-o-api'], [WORK, OSS]);
    assert.strictEqual(pinOutcome(run, oss, [WORK, OSS]), null);
    assert.deepStrictEqual(pinOutcome(run, oss, [OSS]), { text: 'exit 1', tone: 'red' }, 'no pin has /w/api: the repo may have moved');
  });

  t('pinFailed: a red step that ran in the pin\'s folder, not one found by name in another folder (#852)', () => {
    const run = mkRun({ state: 'failed', steps: [step({ repo: 'api', cwd: '/w/api', outcome: 'failed', exit: 1 }), step({ repo: 'web', cwd: '/w/web' })] });
    const failed = (pins: typeof WORK[]) => jobPins('pinned', pins).filter(p => pinFailed(run, p, pins)).map(p => p.key);
    assert.deepStrictEqual(failed([WORK, WEB]), ['-w-api']);
    assert.deepStrictEqual(failed([OSS, WEB]), []);
    const noCwd = mkRun({ state: 'failed', steps: [step({ repo: 'api', cwd: null, outcome: 'failed', exit: 1 })] });
    assert.strictEqual(pinFailed(noCwd, jobPins('pinned', [OSS])[0], [OSS]), true);
  });

  t('stepErrLine: the last output line before why', () => {
    assert.strictEqual(stepErrLine(step({ tail: 'one\nfatal: no auth\n\n', why: 'exit 1' })), 'fatal: no auth');
    assert.strictEqual(stepErrLine(step({ tail: null, why: 'timeout' })), 'timeout');
    assert.strictEqual(stepErrLine(step({ tail: null, why: null })), null);
    // A when: gate's verdict: its why is the reason the runner worked out, the tail only the raw output behind it.
    const json = '{"verdict":"idle","reason":"nothing to do: x"}';
    assert.strictEqual(stepErrLine(step({ outcome: 'skipped', tail: json, why: 'nothing to do: x' })), 'nothing to do: x');
    assert.strictEqual(stepErrLine(step({ outcome: 'timeout', tail: 'waiting on api', why: 'when: timeout' })), 'when: timeout');
    assert.strictEqual(stepErrLine(step({ outcome: 'failed', tail: 'boom', why: 'when: exit 3' })), 'when: exit 3');
  });

  t('stepErrText: ok and unfinished steps show nothing; any other outcome shows stepErrLine, a skipped one with no why its tail (D1)', () => {
    assert.strictEqual(stepErrText(step({ outcome: 'ok', tail: 'x' })), null);
    assert.strictEqual(stepErrText(step({ outcome: null, tail: 'x' })), null);
    assert.strictEqual(stepErrText(step({ outcome: 'failed', tail: 'a\n\n boom \n' })), 'boom');
    assert.strictEqual(stepErrText(step({ outcome: 'skipped', why: 'paused', tail: 'x' })), 'paused');
    assert.strictEqual(stepErrText(step({ outcome: 'skipped', why: null, tail: 'x' })), 'x');
    assert.strictEqual(stepErrText(step({ outcome: 'timeout', why: 'when: timeout', tail: 'waiting' })), 'when: timeout');
  });

  t('stepTook: own ms, else counting up while its run is in flight and it has no outcome (D2), else a dash', () => {
    assert.strictEqual(stepTook(step({ ms: 1500 }), mkRun(), NOW), formatStat(1500, 'ms'));
    const startedAt = new Date(NOW.getTime() - 90_000).toISOString();
    assert.strictEqual(stepTook(step({ ms: null, outcome: null, startedAt }), mkRun({ state: 'running' }), NOW), formatStat(90_000, 'ms'));
    assert.strictEqual(stepTook(step({ ms: null, outcome: 'ok', startedAt }), mkRun({ state: 'running' }), NOW), '—');
    assert.strictEqual(stepTook(step({ ms: null, outcome: 'failed', startedAt }), mkRun({ state: 'failed' }), NOW), '—');
  });

  t('stepName: the repo, else the cwd\'s last segment with trailing slashes trimmed (D4), else the job', () => {
    const run = mkRun({ job: 'nightly' });
    assert.strictEqual(stepName(step({ repo: 'api', cwd: '/x/y' }), run), 'api');
    assert.strictEqual(stepName(step({ repo: null, cwd: '/a/b/proj//' }), run), 'proj');
    assert.strictEqual(stepName(step({ repo: null, cwd: null }), run), 'nightly');
  });

  t('runErrLine: error wins and stays one line (D3); else why, on a lost or refused run only', () => {
    assert.strictEqual(runErrLine(mkRun({ error: 'x', why: 'y', state: 'refused' })), 'x');
    assert.strictEqual(runErrLine(mkRun({ error: null, why: 'w', state: 'lost' })), 'w');
    assert.strictEqual(runErrLine(mkRun({ error: null, why: 'w', state: 'refused' })), 'w');
    assert.strictEqual(runErrLine(mkRun({ error: null, why: 'w', state: 'failed' })), null);
  });

  t('runRowErr: a one-step run falls back to its step\'s error; an ok step or a fan-out does not', () => {
    const one = (outcome: RoutineStep['outcome']) => mkRun({ state: 'failed', error: null, steps: [step({ outcome, tail: 'boom' })] });
    assert.strictEqual(runRowErr(one('failed')), 'boom');
    assert.strictEqual(runRowErr(one('ok')), null);
    const fan = mkRun({ state: 'failed', error: null, total: 2, steps: [step({ index: 0, repo: 'a', outcome: 'failed', tail: 'boom' }), step({ index: 1, repo: 'b' })] });
    assert.strictEqual(isFanOut(fan), true);
    assert.strictEqual(runRowErr(fan), null);
  });

  t('stepOutLine: only an ok step with output has one, its last non-blank line', () => {
    assert.strictEqual(stepOutLine(step({ outcome: 'ok', tail: '/r/report.md\nui-kit: deleted 2 docs, PR x \n\n' })), 'ui-kit: deleted 2 docs, PR x');
    assert.strictEqual(stepOutLine(step({ outcome: 'ok', tail: null })), null);
    assert.strictEqual(stepOutLine(step({ outcome: 'ok', tail: ' \n ' })), null);
    assert.strictEqual(stepOutLine(step({ outcome: 'failed', tail: 'boom' })), null);
    assert.strictEqual(stepOutLine(step({ outcome: null, tail: 'half' })), null);
  });

  t('stepNote: the error wins; an ok step falls back to its output line', () => {
    assert.deepStrictEqual(stepNote(step({ outcome: 'failed', tail: 'boom' })), { text: 'boom', err: true });
    assert.deepStrictEqual(stepNote(step({ outcome: 'ok', tail: 'done' })), { text: 'done', err: false });
    assert.strictEqual(stepNote(step({ outcome: 'ok', tail: null })), null);
  });

  t('runRowNote: a one-step run (a fan-out of one too) shows its ok line; two steps or a run error do not borrow it', () => {
    const solo = mkRun({ state: 'ok', error: null, steps: [step({ outcome: 'ok', tail: 'ok line' })] });
    assert.deepStrictEqual(runRowNote(solo), { text: 'ok line', err: false });
    const fanOne = mkRun({ state: 'ok', error: null, total: 1, steps: [step({ repo: 'ui-kit', outcome: 'ok', tail: 'ui-kit: nothing to delete' })] });
    assert.strictEqual(isFanOut(fanOne), true);
    assert.deepStrictEqual(runRowNote(fanOne), { text: 'ui-kit: nothing to delete', err: false });
    const two = mkRun({ state: 'ok', error: null, total: 2, steps: [step({ index: 0, repo: 'a', outcome: 'ok', tail: 'a' }), step({ index: 1, repo: 'b', outcome: 'ok', tail: 'b' })] });
    assert.strictEqual(runRowNote(two), null);
    assert.deepStrictEqual(runRowNote(mkRun({ state: 'failed', error: 'lost', steps: [step({ outcome: 'ok', tail: 'x' })] })), { text: 'lost', err: true });
    assert.deepStrictEqual(runRowNote(mkRun({ state: 'failed', error: null, steps: [step({ outcome: 'failed', tail: 'boom' })] })), { text: 'boom', err: true });
  });

  t('canRunAgain: a failed or timed-out repo step of an idle job, for the owner; each condition alone turns it off', () => {
    const failed = step({ repo: 'api', outcome: 'failed' });
    const row = mkRow();
    assert.strictEqual(canRunAgain(failed, row, true, []), true);
    assert.strictEqual(canRunAgain(step({ repo: 'api', outcome: 'timeout' }), row, true, []), true);
    for (const outcome of ['ok', 'skipped', 'stopped'] as const) assert.strictEqual(canRunAgain(step({ repo: 'api', outcome }), row, true, []), false, outcome);
    assert.strictEqual(canRunAgain(step({ repo: null, outcome: 'failed' }), row, true, []), false);
    assert.strictEqual(canRunAgain(failed, null, true, []), false);
    assert.strictEqual(canRunAgain(failed, mkRow({ job: null }), true, []), false);
    assert.strictEqual(canRunAgain(failed, mkRow({ running: mkRun({ state: 'running' }) }), true, []), false);
    assert.strictEqual(canRunAgain(failed, row, false, []), false);
    assert.strictEqual(canRunAgain(failed, mkRow({ job: mkJob({ foreach: null }) }), true, []), false, 'the file has a single cwd now');
  });

  t('jobFansOut: pinned or a list, not a single-cwd job', () => {
    assert.deepStrictEqual((['pinned', ['a'], null] as const).map(foreach => jobFansOut({ foreach: foreach as RoutineJob['foreach'] })), [true, true, false]);
  });

  t('the permission warning comes from permissionNote() in both drawer views; JobRows keeps no copy of it (#672)', () => {
    const rows = fs.readFileSync(new URL('../../client/src/components/routines/JobRows.tsx', import.meta.url), 'utf8');
    assert.ok(!rows.includes('bypassPermissions is refused here'), 'JobRows carries its own copy of REFUSED');
    const control = rows.slice(rows.indexOf('function PermissionControl('), rows.indexOf('function LimitsControl('));
    assert.ok(control.length > 0 && !control.includes('rtn-vmsg warn'), 'PermissionControl renders its own warning');
    const source = fs.readFileSync(new URL('../../client/src/components/routines/JobDrawer.tsx', import.meta.url), 'utf8');
    assert.match(source, /const permNote = permissionNote\(text, ctl\.permission\);/);
    const formAt = source.indexOf("view === 'form' ? (");
    const fileAt = source.indexOf(') : (', formAt);
    assert.ok(formAt !== -1 && fileAt !== -1, 'the form/file ternary moved');
    const render = /\{permNote !== null && <span className="rtn-vmsg warn">\{permNote\}<\/span>\}/;
    assert.match(source.slice(formAt, fileAt), render, 'the Form view does not render the permission note');
    assert.match(source.slice(fileAt, source.indexOf('</label>', fileAt)), render, 'the File view does not render the permission note');
  });

  t('the timeout rule lives in shared/routine-file.ts: the form and the boot code keep no copy', () => {
    const form = fs.readFileSync(new URL('../../client/src/lib/routineForm.ts', import.meta.url), 'utf8');
    assert.ok(!form.includes('([smh])'), 'the grammar is imported');
    assert.ok(!form.includes("'1h timeout"), 'the default is built from DEFAULT_TIMEOUT_MS');
    const boot = fs.readFileSync(new URL('../../server/lib/routine-boot.ts', import.meta.url), 'utf8');
    assert.ok(!/const DEFAULT_TIMEOUT_MS\b/.test(boot), 'the default is imported');
  });

  t('jobsSubtitle: per-machine copy, no git sync claim', () => {
    const base = 'Jobs defined in /h/.claude/routines/jobs, run by launchd on this machine. They belong to this machine only — nothing syncs.';
    assert.strictEqual(jobsSubtitle('/h/.claude/routines/jobs', 'mac'), base);
    assert.strictEqual(jobsSubtitle('/h/.claude/routines/jobs', 'wsl'), base.replace('launchd', 'cron'));
    assert.ok(!jobsSubtitle('/d', 'mac').includes('sync through git'));
  });

  if (test('busy writes: two overlapping keys are both busy, settling one leaves the other, settling an absent key is a no-op', () => {
    const none: ReadonlySet<string> = new Set();
    const a = busyAdd(none, 'toggle:a');
    const both = busyAdd(a, 'run:b');
    assert.deepStrictEqual([both.has('toggle:a'), both.has('run:b')], [true, true]);
    assert.strictEqual(none.size, 0, 'the input set is not mutated');
    const afterB = busyRemove(both, 'run:b');
    assert.deepStrictEqual([afterB.has('toggle:a'), afterB.has('run:b')], [true, false]);
    assert.strictEqual(busyRemove(afterB, 'run:zzz'), afterB, 'an absent key returns the same set, so React sees no change');
    assert.strictEqual(busyRemove(busyRemove(afterB, 'toggle:a'), 'toggle:a').size, 0);
  })) p++; else f++;

  if (test('focusRunNote: null without a linked run, or when the run is in the list', () => {
    const q = { days: 30 as const, job: '', outcome: '' as const, runner: '' as const };
    assert.strictEqual(focusRunNote(null, [mkRun({ id: 'x' })], q), null);
    assert.strictEqual(focusRunNote('x', [mkRun({ id: 'a' }), mkRun({ id: 'x' })], q), null);
  })) p++; else f++;

  if (test('focusRunNote: a linked run outside the list names the window, and the filters when one is set', () => {
    const q = { days: 7 as const, job: '', outcome: '' as const, runner: '' as const };
    assert.strictEqual(focusRunNote('x', [mkRun({ id: 'a' })], q), 'The linked run is not in the last 7d.');
    assert.strictEqual(focusRunNote('x', [], q), 'The linked run is not in the last 7d.');
    assert.strictEqual(focusRunNote('x', [mkRun({ id: 'a' })], { ...q, outcome: 'failed' }), 'The linked run is not in the last 7d that match the filters.');
    assert.strictEqual(focusRunNote('x', [], { ...q, days: 90, job: 'nightly' }), 'The linked run is not in the last 90d that match the filters.');
    assert.strictEqual(focusRunNote('x', [], { ...q, runner: 'shell' }), 'The linked run is not in the last 7d that match the filters.');
  })) p++; else f++;

  if (test('nextFire: the host\'s nextAt wins, even when the local cron reading gives another time', () => {
    const hostNext = new Date(2026, 3, 21, 7, 30).toISOString();
    assert.strictEqual(nextFire('0 9 * * *', NOW, hostNext), nextText(new Date(hostNext), NOW));
    assert.notStrictEqual(nextFire('0 9 * * *', NOW, hostNext), nextFire('0 9 * * *', NOW, undefined));
  })) p++; else f++;

  if (test('nextFire: a null host answer reads as no next fire, even for a valid cron', () => {
    assert.strictEqual(nextFire('0 9 * * *', NOW, null), '—');
  })) p++; else f++;

  if (test('nextFire: no host answer yet → the local cron reading fills in; an invalid cron reads —', () => {
    const p0 = parseCron('0 9 * * *');
    assert.ok(p0.ok);
    assert.strictEqual(nextFire('0 9 * * *', NOW, undefined), nextText(nextAfter(p0.cron, NOW)!, NOW));
    assert.strictEqual(nextFire('nope', NOW, undefined), '—');
  })) p++; else f++;

  // #631: cron text is the host's clock, so every routine time renders in the host's zone when the server names one, not the browser's.
  const TZ_NOW = new Date('2026-11-30T12:00:00Z');
  const TZ_AT = new Date('2026-11-30T22:00:00Z');

  if (test('nextText in a named zone: Tokyo (UTC+9) reads tomorrow 07:00, UTC reads today 22:00', () => {
    assert.strictEqual(nextText(TZ_AT, TZ_NOW, 'Asia/Tokyo'), 'tomorrow 07:00');
    assert.strictEqual(nextText(TZ_AT, TZ_NOW, 'UTC'), 'today 22:00');
  })) p++; else f++;

  if (test('nextText: no zone, or one Intl rejects, reads the local clock exactly as before and never throws', () => {
    assert.strictEqual(nextText(TZ_AT, TZ_NOW, undefined), nextText(TZ_AT, TZ_NOW));
    assert.strictEqual(nextText(TZ_AT, TZ_NOW, 'Not/AZone'), nextText(TZ_AT, TZ_NOW));
  })) p++; else f++;

  if (test('rowText in a named zone: next and last lines both read the host clock', () => {
    const row = mkRow({ nextAt: TZ_AT.toISOString(), last: mkRun({ startedAt: '2026-11-30T09:00:00Z' }) });
    const r = rowText(row, TZ_NOW, 'Asia/Tokyo');
    assert.strictEqual(r.nextLine, 'tomorrow 07:00');
    assert.ok(r.lastLine.startsWith('18:00 today'), r.lastLine);
  })) p++; else f++;

  if (test('nextFire in a named zone: the hint’s next time agrees with describeCron’s 07:00 daily', () => {
    assert.strictEqual(nextFire('0 7 * * *', TZ_NOW, TZ_AT.toISOString(), 'Asia/Tokyo'), 'tomorrow 07:00');
  })) p++; else f++;

  if (test('nextFire before the host answers: the local cron reading runs on the host clock too, so it never mixes two zones', () => {
    // TZ_NOW is 21:00 in Tokyo and 12:00 in UTC: 12:30 is tomorrow on one clock and today on the other.
    assert.strictEqual(nextFire('30 12 * * *', TZ_NOW, undefined, 'Asia/Tokyo'), 'tomorrow 12:30');
    assert.strictEqual(nextFire('30 12 * * *', TZ_NOW, undefined, 'UTC'), 'today 12:30');
    assert.strictEqual(nextFire('0 7 * * *', TZ_NOW, undefined, 'Asia/Tokyo'), 'tomorrow 07:00');
    assert.strictEqual(nextFire('0 7 * * *', TZ_NOW, undefined, 'Not/AZone'), nextFire('0 7 * * *', TZ_NOW, undefined));
  })) p++; else f++;

  if (test('groupRunsByDay in a named zone: 14:00Z and 16:00Z are two Tokyo days, one UTC day', () => {
    const runs = [mkRun({ id: 'b', startedAt: '2026-11-30T16:00:00Z' }), mkRun({ id: 'a', startedAt: '2026-11-30T14:00:00Z' })];
    const now = new Date('2026-11-30T16:30:00Z');
    assert.deepStrictEqual(groupRunsByDay(runs, now, 'Asia/Tokyo').map(g => [g.label, g.runs.map(r => r.id)]),
      [['Today · Tue 1', ['b']], ['Yesterday · Mon 30', ['a']]]);
    assert.deepStrictEqual(groupRunsByDay(runs, now, 'UTC').map(g => [g.label, g.runs.map(r => r.id)]), [['Today · Mon 30', ['b', 'a']]]);
  })) p++; else f++;

  if (test('runClock and runKicker in a named zone read the host clock', () => {
    const run = mkRun({ startedAt: '2026-11-30T14:05:00Z' });
    assert.strictEqual(runClock(run, 'Asia/Tokyo'), '23:05');
    assert.strictEqual(runClock(run, 'UTC'), '14:05');
    assert.strictEqual(runKicker(run, new Date('2026-11-30T16:30:00Z'), 'Asia/Tokyo'), 'Yesterday 23:05 · by schedule · 38s');
    assert.strictEqual(runKicker(run, new Date('2026-11-30T16:30:00Z'), 'UTC'), 'Today 14:05 · by schedule · 38s');
  })) p++; else f++;

  if (test('fanChip: a pinned job counts the listed pins; a list counts itself', () => {
    const pins = [{ name: 'a', listed: true }, { name: 'b', listed: false }, { name: 'c', listed: true }];
    assert.deepStrictEqual(fanChip('pinned', null, pins), { long: '× 2 pinned', short: '× 2' });
    assert.deepStrictEqual(fanChip(['x', 'y', 'z'], null, pins), { long: '× 3', short: '× 3' });
  })) p++; else f++;

  if (test('fanChip: a single-cwd job shows its folder, trailing slash dropped; no cwd shows nothing', () => {
    assert.deepStrictEqual(fanChip(null, '/a/b/proj/', []), { long: '…/proj', short: 'proj' });
    assert.strictEqual(fanChip(null, null, []), null);
  })) p++; else f++;

  if (test('shellJobMs: sums the shell jobs\' run time; no shell job sums to 0', () => {
    const jobs = [mkRow({ name: 'sh', job: mkJob({ name: 'sh', run: 'shell' }) }), mkRow({ name: 'cl', job: mkJob({ name: 'cl', run: 'claude' }) })];
    const byJob = [{ job: 'sh', failed: 0, tokens: 0, ms: 1000 }, { job: 'cl', failed: 0, tokens: 0, ms: 5000 }];
    assert.strictEqual(shellJobMs(byJob, jobs), 1000);
    assert.strictEqual(shellJobMs(byJob, [jobs[1]]), 0);
  })) p++; else f++;

  if (test('dayBars: empty days are none with no height; a failed run makes a bar bad; heights are shares of the peak, floored at 10%', () => {
    const bars = dayBars([{ day: 'd1', ok: 0, failed: 0 }, { day: 'd2', ok: 1, failed: 0 }, { day: 'd3', ok: 8, failed: 2 }]);
    assert.deepStrictEqual(bars.map(b => b.tone), ['none', '', 'bad']);
    assert.deepStrictEqual(bars.map(b => b.heightPct), [null, 10, 100]);
    assert.deepStrictEqual(bars.map(b => b.day), ['d1', 'd2', 'd3']);
    assert.strictEqual(dayBars([{ day: 'a', ok: 1, failed: 0 }, { day: 'b', ok: 50, failed: 0 }])[0].heightPct, 10, 'the floor, not 2');
  })) p++; else f++;

  if (test('dayBars: an all-empty window keeps the peak at 1 and every bar none', () => {
    const bars = dayBars([{ day: 'a', ok: 0, failed: 0 }, { day: 'b', ok: 0, failed: 0 }]);
    assert.deepStrictEqual(bars.map(b => [b.tone, b.heightPct]), [['none', null], ['none', null]]);
  })) p++; else f++;

  if (test('failedCount: failed plus lost', () => {
    assert.strictEqual(failedCount(stats({ failed: 2, lost: 1 })), 3);
  })) p++; else f++;

  if (test('jobErrorText: `line N: ` for a line-level error, the bare message for line 0 or below', () => {
    assert.strictEqual(jobErrorText({ line: 0, message: 'no frontmatter' }), 'no frontmatter');
    assert.strictEqual(jobErrorText({ line: 3, message: 'bad cron' }), 'line 3: bad cron');
    assert.strictEqual(jobErrorText({ line: 1, message: 'x' }), 'line 1: x', 'line 1 is a real line');
    assert.strictEqual(jobErrorText({ line: -1, message: 'x' }), 'x');
  })) p++; else f++;

  if (test('jobErrorsText: each error through jobErrorText, joined with ` · `; none is empty', () => {
    assert.strictEqual(jobErrorsText([]), '');
    assert.strictEqual(jobErrorsText([{ line: 2, message: 'a' }, { line: 0, message: 'b' }]), 'line 2: a · b');
  })) p++; else f++;

  if (test('routines components: no inline JobError line rule; the ledger cell no longer drops the line', () => {
    const dir = new URL('../../client/src/components/routines/', import.meta.url);
    const files = fs.readdirSync(dir).filter(n => n.endsWith('.tsx'));
    for (const n of ['JobFold.tsx', 'JobRows.tsx', 'JobDrawer.tsx', 'JobLedger.tsx']) assert.ok(files.includes(n), `${n} is read`);
    const copies = files.filter(n => fs.readFileSync(new URL(n, dir), 'utf8').includes('e.line > 0'));
    assert.deepStrictEqual(copies, []);
    const ledger = fs.readFileSync(new URL('JobLedger.tsx', dir), 'utf8');
    assert.ok(!ledger.includes('errors[0]?.message'), 'the ledger cell goes through jobErrorText');
  })) p++; else f++;

  if (test('foldRuns: live run first, fetched order kept, deduped by id, cut to the cap', () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => mkRun({ id }));
    const r = mkRun({ id: 'live', state: 'running' });
    const r2 = mkRun({ id: 'live', state: 'ok' });
    const ids = (runs: RoutineRun[]): string[] => runs.map(x => x.id);
    assert.deepStrictEqual(ids(foldRuns(null, [a, b, c, d], 3)), ['a', 'b', 'c']);
    assert.deepStrictEqual(foldRuns(null, undefined, 3), []);
    assert.deepStrictEqual(ids(foldRuns(r, undefined, 3)), ['live']);
    assert.deepStrictEqual(ids(foldRuns(r, [a, b, c], 3)), ['live', 'a', 'b'], 'the live run pushes the oldest out');
    const head = foldRuns(r, [r2, a, b], 3);
    assert.deepStrictEqual(ids(head), ['live', 'a', 'b']);
    assert.strictEqual(head[0], r, 'the live object is kept, not the fetched copy');
    assert.deepStrictEqual(ids(foldRuns(r, [a, r2, b, c], 3)), ['live', 'a', 'b'], 'dedupe works mid-list');
    assert.deepStrictEqual(ids(foldRuns(null, [a, b], 3)), ['a', 'b']);
  })) p++; else f++;

  if (test('foldRuns: never mutates the fetched list', () => {
    const fetched = ['a', 'live', 'b'].map(id => mkRun({ id }));
    const before = [...fetched];
    foldRuns(mkRun({ id: 'live' }), fetched, 2);
    assert.strictEqual(fetched.length, 3);
    fetched.forEach((x, i) => assert.strictEqual(x, before[i]));
  })) p++; else f++;

  if (test('JobFold.tsx: builds its run list through foldRuns', () => {
    const fold = fs.readFileSync(new URL('../../client/src/components/routines/JobFold.tsx', import.meta.url), 'utf8');
    assert.ok(fold.includes('foldRuns('));
    assert.ok(!fold.includes('.filter(r => r.id !== row.running?.id)'));
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
