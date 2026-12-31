/**
 * server/lib/routine-log.ts — the run-log fold, its incremental reader, rotation, stats and push copy. Fixtures are JSONL in a tmpdir, written in the
 * shapes `plugin/lib/run-routine.mjs` appends them.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { RoutineRun, RoutineStep } from '../../shared/types.js';
import { LIVENESS_TTL_MS, RUN_RETAIN_DAYS, computeStats, createLogReader, pruneArchives, pushableEvents, rotateIfLarge } from '../../server/lib/routine-log.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const T0 = Date.UTC(2026, 9, 19, 20, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'routine-log-'));
}

const line = (rec: object): string => JSON.stringify(rec) + '\n';
const start = (run: string, o: object = {}): object => ({ kind: 'start', run, job: 'git-sync-all', machine: 'mac', trigger: 'schedule', at: iso(T0), late: false, steps: 2, pid: 4242, ...o });
const stepStart = (run: string, step: number, o: object = {}): object => ({ kind: 'step-start', run, step, repo: `repo${step}`, cwd: `/r/${step}`, at: iso(T0 + step * 1000), ...o });
const stepEnd = (run: string, step: number, o: object = {}): object =>
  ({ kind: 'step-end', run, step, at: iso(T0 + step * 1000 + 500), ms: 500, exit: 0, outcome: 'ok', ...o });
const end = (run: string, o: object = {}): object => ({ kind: 'end', run, at: iso(T0 + 5000), ms: 5000, ok: 2, failed: 0, skipped: 0, stopped: false, ...o });

function complete(run: string, o: { startO?: object; endO?: object; s1?: object } = {}): string {
  return [start(run, o.startO), stepStart(run, 0, { session: 'sess-0' }), stepEnd(run, 0, { cost: 0.5, tokensIn: 1000, tokensOut: 200, turns: 3, model: 'sonnet' }),
    stepStart(run, 1), stepEnd(run, 1, o.s1), end(run, o.endO)].map(line).join('');
}

const never = (): boolean | null => null;
const hour = (): number => 60 * MIN;
// The fixtures sit at T0; a reader on the wall clock would prune them once it passes T0 + RUN_RETAIN_DAYS, so every reader gets a clock. `later` is
// four weeks on, which is where the wall clock stood when the cases were written, so the ages they assert are unchanged.
const at0 = (): number => T0;
const later = (): number => T0 + 28 * 24 * 60 * MIN;

export function run(): number {
  console.log('\n=== routine-log.ts ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  t('a complete run folds to ok with its two steps and their numbers as the wrapper wrote them', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1'));
    const [r, ...rest] = createLogReader(dir, never, hour, later).read();
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.id, 'r1');
    assert.strictEqual(r.job, 'git-sync-all');
    assert.strictEqual(r.machine, 'mac');
    assert.strictEqual(r.trigger, 'schedule');
    assert.strictEqual(r.steps.length, 2);
    assert.strictEqual(r.total, 2);
    assert.strictEqual(r.endedAt, iso(T0 + 5000));
    assert.strictEqual(r.ms, 5000);
    assert.deepStrictEqual([r.ok, r.failed, r.skipped, r.stopped, r.late, r.error, r.why], [2, 0, 0, false, false, null, null]);
    const s = r.steps[0];
    assert.deepStrictEqual([s.repo, s.cwd, s.sessionId, s.outcome, s.ms, s.exit, s.costUsd, s.tokensIn, s.tokensOut, s.turns, s.model],
      ['repo0', '/r/0', 'sess-0', 'ok', 500, 0, 0.5, 1000, 200, 3, 'sonnet']);
    assert.strictEqual(r.steps[1].sessionId, null);
  });

  t('failed 1 on the end record folds to failed', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1', { endO: { ok: 1, failed: 1 }, s1: { outcome: 'failed', exit: 1, why: 'exit 1' } }));
    const [r] = createLogReader(dir, never, hour, later).read();
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(r.failed, 1);
    assert.strictEqual(r.steps[1].outcome, 'failed');
    assert.strictEqual(r.steps[1].why, 'exit 1');
  });

  t('a secret in the text of a step, a refusal or a run\'s error is redacted as it is read (#1009)', () => {
    const dir = tmp();
    const s1 = { outcome: 'failed', exit: 1, why: 'gate said TOKEN=abc123', tail: '+ curl -H "Authorization: Bearer abc123"' };
    const refused = { kind: 'refused', job: 'other', at: iso(T0), trigger: 'schedule', why: 'invalid: 0: API_KEY=abc123', pid: 1 };
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1', { s1, endO: { error: 'planning failed: PASSWORD=abc123' } }) + line(refused));
    const runs = createLogReader(dir, never, hour, later).read();
    const r = runs.find(x => x.id === 'r1')!;
    assert.strictEqual(r.steps[1].tail, '+ curl -H "Authorization: Bearer [redacted]"');
    assert.strictEqual(r.steps[1].why, 'gate said TOKEN=[redacted]');
    assert.strictEqual(r.error, 'planning failed: PASSWORD=[redacted]');
    assert.strictEqual(runs.find(x => x.state === 'refused')!.why, 'invalid: 0: API_KEY=[redacted]');
    assert.ok(!JSON.stringify(runs).includes('abc123'));
  });

  t('a quoted secret that spans lines is redacted before the last line is cut out of the tail (#1009)', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1', { s1: { tail: 'PASSWORD="first half\nsecond half" run' } }));
    assert.strictEqual(createLogReader(dir, never, hour, later).read()[0].steps[1].tail, 'PASSWORD="[redacted]" run');
  });

  t('a tail the wrapper cut inside its only line shows nothing: a secret in it may have lost the name that marks it (#1009)', () => {
    const wrapper = fs.readFileSync(new URL('../../plugin/lib/run-routine.mjs', import.meta.url), 'utf8');
    const cap = Number(/const TAIL_MAX_CHARS = (\d+);/.exec(wrapper)?.[1]);
    assert.ok(cap > 1000, 'the wrapper names its cap');
    const shown = (tail: string): string | null | undefined => {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1', { s1: { tail } }));
      return createLogReader(dir, never, hour, later).read()[0].steps[1].tail;
    };
    const fill = (head: string, length: number, end = ' done'): string => head + 'x'.repeat(length - head.length - end.length) + end;
    const cases: Array<[string, string]> = [
      // What is left of `API_TOKEN=v`, `--password v`, `Bearer v` and `PASSWORD="a b"` after a cut.
      ['a cut name', fill('KEN=hunter2 ', cap)], ['a cut flag', fill('word hunter2 ', cap)], ['a cut scheme', fill('arer hunter2 ', cap)],
      ['a cut quoted value', fill('a hunter2" ', cap)],
      ['a value longer than the cap', `+ API_TOKEN=${'abcdefghij'.repeat(900)}`.slice(-cap)],
      ['a quoted value of many words, longer than the cap', `PASSWORD="${'some words here '.repeat(600)}"`.slice(-cap)],
      ['a line that redaction makes short', fill('EN=hunter2 Authorization: Bearer ', cap, '')],
      ['blank lines after it', fill('KEN=hunter2 ', cap, ' done\r\n \n')]
    ];
    for (const [name, tail] of cases) {
      assert.strictEqual(tail.length, cap, name);
      assert.strictEqual(shown(tail), null, name);
    }
    assert.strictEqual(shown(fill('cut\nstart ', cap)), fill('start ', 500, ''), 'a line that starts behind the cut is whole');
    assert.strictEqual(shown(fill('start ', cap - 1)), fill('start ', 500, ''), 'a tail under the cap was not cut');
  });

  t('a step keeps only the last non-blank line of its tail, trimmed and cut at 500 characters; none reads null', () => {
    const cases: Array<[string, unknown, string | null]> = [
      ['last line', 'one\ntwo\n', 'two'], ['trimmed, CRLF, blank lines after', 'one\r\n  two  \r\n\r\n  \n', 'two'], ['only blank lines', '\n  \n\n', null],
      ['empty', '', null], ['absent', undefined, null], ['long', `head\n${'x'.repeat(600)}`, 'x'.repeat(500)]
    ];
    for (const [name, tail, want] of cases) {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1', { s1: { tail } }));
      assert.strictEqual(createLogReader(dir, never, hour, later).read()[0].steps[1].tail, want, name);
    }
  });

  t('an end.error with no steps folds to failed and keeps the error', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), [start('r1', { steps: 0 }), end('r1', { ok: 0, error: 'no pins snapshot' })].map(line).join(''));
    const [r] = createLogReader(dir, never, hour, later).read();
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(r.error, 'no pins snapshot');
    assert.deepStrictEqual(r.steps, []);
  });

  t('a start with no end is lost when liveness says false, with the reason, and its unfinished step stays in flight', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), [start('r1'), stepStart('r1', 0), stepEnd('r1', 0), stepStart('r1', 1)].map(line).join(''));
    const calls: Array<[number, string]> = [];
    const [r] = createLogReader(dir, (pid, job) => { calls.push([pid, job]); return false; }, hour, later).read();
    assert.strictEqual(r.state, 'lost');
    assert.strictEqual(r.why, 'wrapper not running');
    assert.deepStrictEqual(calls, [[4242, 'git-sync-all']]);
    assert.strictEqual(r.steps[1].outcome, null);
    assert.strictEqual(r.steps[1].endedAt, null);
    assert.strictEqual(r.failed, 0);
    assert.strictEqual(r.ok, 1);
    assert.strictEqual(r.endedAt, null);
    assert.strictEqual(r.ms, null);
  });

  t('a start with no end is running when liveness says true, however old', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1')));
    const [r] = createLogReader(dir, () => true, hour, () => T0 + 30 * 24 * 60 * MIN).read();
    assert.strictEqual(r.state, 'running');
  });

  // Liveness is memoised per run (spec 2026-11-14-poll-path-probes A4): false is final, true and null are reused for LIVENESS_TTL_MS.
  const memoReader = (dir: string, answer: (pid: number) => boolean | null) => {
    const calls: number[] = [];
    let clock = T0;
    const reader = createLogReader(dir, (pid) => { calls.push(pid); return answer(pid); }, hour, () => clock);
    return { calls, reader, at: (ms: number) => { clock = T0 + ms; return reader.read(); } };
  };
  const SEC = 1000;

  t('liveness memo: a true answer is reused for 10 s, then asked again', () => {
    assert.strictEqual(LIVENESS_TTL_MS, 10_000);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1')));
    const m = memoReader(dir, () => true);
    assert.strictEqual(m.at(0)[0].state, 'running');
    assert.strictEqual(m.at(5 * SEC)[0].state, 'running');
    assert.strictEqual(m.calls.length, 1);
    assert.strictEqual(m.at(11 * SEC)[0].state, 'running');
    assert.strictEqual(m.calls.length, 2);
  });

  t('liveness memo: a false answer is final — one call across an hour, lost every time', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1')));
    const m = memoReader(dir, () => false);
    for (const ms of [0, MIN, 60 * MIN]) {
      const [r] = m.at(ms);
      assert.deepStrictEqual([r.state, r.why], ['lost', 'wrapper not running']);
    }
    assert.strictEqual(m.calls.length, 1);
  });

  t('liveness memo: a null answer is reused for 10 s, then asked again', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1')));
    const m = memoReader(dir, () => null);
    m.at(0); m.at(5 * SEC);
    assert.strictEqual(m.calls.length, 1);
    m.at(11 * SEC);
    assert.strictEqual(m.calls.length, 2);
  });

  t('liveness memo: once the end record is folded the run is settled and liveness is not asked again', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, line(start('r1')));
    const m = memoReader(dir, () => true);
    m.at(0);
    fs.appendFileSync(file, line(end('r1')));
    assert.strictEqual(m.at(SEC)[0].state, 'ok');
    assert.strictEqual(m.at(20 * SEC)[0].state, 'ok');
    assert.strictEqual(m.calls.length, 1);
  });

  t('liveness memo: per run — a lost run and a running one keep their own memos, and one ending leaves the other\'s', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, [start('ra', { job: 'a', pid: 101 }), start('rb', { job: 'b', pid: 202, at: iso(T0 + SEC) })].map(line).join(''));
    const m = memoReader(dir, (pid) => pid === 202);
    const state = (runs: RoutineRun[], job: string) => runs.find(r => r.job === job)!.state;
    for (const ms of [0, 5 * SEC, 11 * SEC]) {
      const runs = m.at(ms);
      assert.deepStrictEqual([state(runs, 'a'), state(runs, 'b')], ['lost', 'running'], `at ${ms} ms`);
    }
    assert.deepStrictEqual([m.calls.filter(p => p === 101).length, m.calls.filter(p => p === 202).length], [1, 2]);
    fs.appendFileSync(file, line(end('ra')));
    m.at(12 * SEC);
    assert.strictEqual(m.calls.filter(p => p === 202).length, 2, 'b\'s memo survives a\'s end');
  });

  t('liveness null falls to the age rule: timeout x steps + 5 min, 124 min running, 126 min lost', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1', { steps: 2 })));
    const at = (min: number): RoutineRun => createLogReader(dir, never, hour, () => T0 + min * MIN).read()[0];
    assert.strictEqual(at(124).state, 'running');
    assert.strictEqual(at(126).state, 'lost');
    assert.strictEqual(at(126).why, 'no end record past its timeout');
    assert.strictEqual(at(125).state, 'running');
  });

  t('the age rule asks timeoutMsFor for the run\'s own job', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), line(start('r1', { job: 'pull-pins', steps: 1 })));
    const asked: string[] = [];
    const [r] = createLogReader(dir, never, (job) => { asked.push(job); return 10 * MIN; }, () => T0 + 16 * MIN).read();
    assert.deepStrictEqual(asked, ['pull-pins']);
    assert.strictEqual(r.state, 'lost');
  });

  t('a torn last line is ignored; once its rest arrives, with more records, read() picks them up from the offset', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    const torn = line(stepEnd('r1', 1, { outcome: 'ok' }));
    const head = [start('r1'), stepStart('r1', 0), stepEnd('r1', 0), stepStart('r1', 1)].map(line).join('');
    fs.writeFileSync(file, head + torn.slice(0, 14));
    const reader = createLogReader(dir, () => true, hour, later);
    const before = reader.read();
    assert.strictEqual(before[0].state, 'running');
    assert.strictEqual(before[0].steps[1].outcome, null);
    assert.deepStrictEqual(reader.read(), before);
    fs.appendFileSync(file, torn.slice(14) + line(end('r1')) + line(start('r2', { at: iso(T0 + MIN) })));
    const after = reader.read();
    assert.deepStrictEqual(after.map((r) => [r.id, r.state]), [['r2', 'running'], ['r1', 'ok']]);
    assert.strictEqual(after[1].steps[1].outcome, 'ok');
  });

  t('the offset cache reads only what was appended: a poll after one appended record does not re-fold the earlier ones', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, complete('r1'));
    const reader = createLogReader(dir, never, hour, later);
    reader.read();
    // Overwrite the first record's bytes in place with a same-length different job: a re-read from 0 would show it, an offset read cannot.
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('git-sync-all', 'xxx-xxxx-xxx'));
    fs.appendFileSync(file, complete('r2', { startO: { at: iso(T0 + MIN) } }));
    const runs = reader.read();
    assert.strictEqual(runs.find((r) => r.id === 'r1')?.job, 'git-sync-all');
    assert.strictEqual(runs.find((r) => r.id === 'r2')?.state, 'ok');
  });

  t('a rotated file (mac.20261001.jsonl) is read too, and the machine comes from the name before the first dot', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.20261001.jsonl'), complete('old', { startO: { at: iso(T0 - 20 * 24 * 60 * MIN) } }));
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('new') + line({ kind: 'refused', job: 'pull-pins', at: iso(T0 + MIN), trigger: 'schedule', why: 'file gone' }));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a log');
    const runs = createLogReader(dir, never, hour, later).read();
    assert.deepStrictEqual(runs.map((r) => r.id).sort(), ['new', 'old', 'refused-mac-pull-pins-' + Date.parse(iso(T0 + MIN))].sort());
  });

  // Archives past retention are not read (spec 2026-11-14-poll-path-probes A6). Each archive's run is its job's only run.
  const DAY = 24 * 60 * MIN;
  const stampOf = (d: Date): string => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const cutoffOf = (ms: number): Date => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - RUN_RETAIN_DAYS); };
  const onDay = (stamp: string): number => Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), 12);

  t('retention: an archive stamped before the cutoff is not read, and stays on disk', () => {
    assert.strictEqual(RUN_RETAIN_DAYS, 181);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r-live', { startO: { job: 'live' } }));
    fs.writeFileSync(path.join(dir, 'mac.20200101.jsonl'), complete('r-old', { startO: { job: 'old', at: iso(Date.UTC(2019, 11, 31)) } }));
    const runs = createLogReader(dir, never, hour, at0).read();
    assert.deepStrictEqual(runs.map((r) => r.job), ['live']);
    assert.ok(fs.existsSync(path.join(dir, 'mac.20200101.jsonl')));
  });

  t('retention: an archive stamped on the cutoff day is read; one stamped a day earlier is not', () => {
    const dir = tmp();
    const edge = stampOf(cutoffOf(T0));
    const before = new Date(cutoffOf(T0)); before.setDate(before.getDate() - 1);
    fs.writeFileSync(path.join(dir, `mac.${edge}.jsonl`), complete('r-edge', { startO: { job: 'edge', at: iso(onDay(edge)) } }));
    fs.writeFileSync(path.join(dir, `mac.${stampOf(before)}.jsonl`), complete('r-gone', { startO: { job: 'gone', at: iso(onDay(stampOf(before))) } }));
    assert.deepStrictEqual(createLogReader(dir, never, hour, at0).read().map((r) => r.job), ['edge']);
  });

  t('retention: a numbered archive (mac.20200101.2.jsonl) is skipped the same way', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r-live', { startO: { job: 'live' } }));
    fs.writeFileSync(path.join(dir, 'mac.20200101.2.jsonl'), complete('r-old', { startO: { job: 'old', at: iso(Date.UTC(2019, 11, 31)) } }));
    assert.deepStrictEqual(createLogReader(dir, never, hour, at0).read().map((r) => r.job), ['live']);
  });

  t('retention: a rotation to today\'s stamp while a run is open loses and duplicates nothing', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, complete('r1') + line(start('r2', { at: iso(T0 + MIN) })));
    const reader = createLogReader(dir, () => true, hour, at0);
    assert.deepStrictEqual(reader.read().map((r) => [r.id, r.state]), [['r2', 'running'], ['r1', 'ok']]);
    fs.renameSync(file, path.join(dir, `mac.${stampOf(new Date(T0))}.jsonl`));
    fs.writeFileSync(file, line(end('r2', { at: iso(T0 + 2 * MIN) })));
    assert.deepStrictEqual(reader.read().map((r) => [r.id, r.state]), [['r2', 'ok'], ['r1', 'ok']]);
  });

  t('retention: an archive tracked while in range stays tracked once it ages out — no rebuild drops its run', () => {
    const dir = tmp();
    const stamp = stampOf(new Date(T0 - 10 * DAY));
    fs.writeFileSync(path.join(dir, `mac.${stamp}.jsonl`), complete('r-solo', { startO: { job: 'solo', at: iso(T0 - 10 * DAY) } }));
    let clock = T0;
    const reader = createLogReader(dir, never, hour, () => clock);
    assert.deepStrictEqual(reader.read().map((r) => r.job), ['solo']);
    clock = T0 + 200 * DAY;
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r-new', { startO: { job: 'live', at: iso(clock) } }));
    assert.deepStrictEqual(reader.read().map((r) => r.job).sort(), ['live', 'solo']);
  });

  // The fold forgets runs past retention, keeping each job's `last` (spec 2026-11-14-poll-path-probes A7); finished runs are built once.
  const run = (id: string, job: string, daysAgo: number): string => complete(id, { startO: { job, at: iso(T0 - daysAgo * DAY) } });
  const refused = (job: string, daysAgo: number): string =>
    line({ kind: 'refused', job, at: iso(T0 - daysAgo * DAY), trigger: 'schedule', why: 'file gone' });

  t('prune: runs past retention are dropped, but each job keeps its newest finished run', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), run('a-old', 'a', 300) + run('a-new', 'a', 1) + run('b-old', 'b', 300));
    assert.deepStrictEqual(createLogReader(dir, never, hour, at0).read().map((r) => r.id), ['a-new', 'b-old']);
  });

  t('prune: a lost run is a job\'s last too — kept over an older ok run, which goes', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), run('c-ok', 'c', 310) + line(start('c-lost', { job: 'c', at: iso(T0 - 300 * DAY) })));
    const runs = createLogReader(dir, never, hour, at0).read();
    assert.deepStrictEqual(runs.map((r) => [r.id, r.state]), [['c-lost', 'lost']]);
  });

  t('prune: an old refusal goes when its job has a newer run, and stays when it is the job\'s only record', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), refused('d', 300) + run('d-new', 'd', 1) + refused('e', 300));
    const runs = createLogReader(dir, never, hour, at0).read();
    assert.deepStrictEqual(runs.map((r) => [r.job, r.state]), [['d', 'ok'], ['e', 'refused']]);
  });

  t('prune: a run inside retention but older than the 90-day window stays, and counts in prev', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), run('f-120', 'f', 120) + run('f-1', 'f', 1));
    const runs = createLogReader(dir, never, hour, at0).read();
    assert.deepStrictEqual(runs.map((r) => r.id), ['f-1', 'f-120']);
    assert.strictEqual(computeStats(runs, 90, new Date(T0)).prev.runs, 1);
  });

  t('read(): no new bytes gives equal runs in a new array each time; changing one array leaves the next read alone', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), run('r1', 'a', 2) + run('r2', 'b', 1) + line(start('r3', { at: iso(T0 - MIN) })));
    const reader = createLogReader(dir, () => true, hour, at0);
    const first = reader.read();
    const second = reader.read();
    assert.notStrictEqual(first, second);
    assert.deepStrictEqual(first, second);
    const ids = second.map((r) => r.id);
    first.reverse();
    first.length = 1;
    assert.deepStrictEqual(reader.read().map((r) => r.id), ids);
    assert.deepStrictEqual(second.map((r) => r.id), ids);
  });

  t('read(): an end record appended for a running run flips it to ok on the next read', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, run('r1', 'a', 1) + line(start('r2')));
    const reader = createLogReader(dir, () => true, hour, at0);
    assert.deepStrictEqual(reader.read().map((r) => [r.id, r.state]), [['r2', 'running'], ['r1', 'ok']]);
    fs.appendFileSync(file, line(end('r2')));
    assert.deepStrictEqual(reader.read().map((r) => [r.id, r.state]), [['r2', 'ok'], ['r1', 'ok']]);
  });

  t('rotateIfLarge renames a 21 MB log to today\'s mac.<yyyymmdd>.jsonl and leaves a 1 MB one alone', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), Buffer.alloc(21 * 1024 * 1024, 0x20));
    fs.writeFileSync(path.join(dir, 'wsl.jsonl'), Buffer.alloc(1024 * 1024, 0x20));
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    assert.deepStrictEqual(rotateIfLarge(dir), [`mac.${stamp}.jsonl`]);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), [`mac.${stamp}.jsonl`, 'wsl.jsonl']);
    assert.strictEqual(fs.statSync(path.join(dir, 'wsl.jsonl')).size, 1024 * 1024);
  });

  t('rotateIfLarge does not overwrite an earlier rotation from the same day', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), Buffer.alloc(300, 0x41));
    const first = rotateIfLarge(dir, 100);
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), Buffer.alloc(300, 0x42));
    const second = rotateIfLarge(dir, 100);
    assert.strictEqual(first.length, 1);
    assert.strictEqual(second.length, 1);
    assert.notStrictEqual(first[0], second[0]);
    assert.strictEqual(fs.readFileSync(path.join(dir, first[0]), 'utf8')[0], 'A');
    assert.strictEqual(fs.readFileSync(path.join(dir, second[0]), 'utf8')[0], 'B');
  });

  t('read() after a rotation still folds every run, whether or not the reader had seen the file before', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, complete('r1'));
    fs.appendFileSync(file, Buffer.alloc(200, 0x20));
    fs.appendFileSync(file, '\n');
    const seen = createLogReader(dir, never, hour, later);
    assert.strictEqual(seen.read().length, 1);
    const unseen = createLogReader(dir, never, hour, later);
    assert.deepStrictEqual(rotateIfLarge(dir, 100).length, 1);
    // The wrapper's next run lands in a fresh mac.jsonl, and a run may even straddle the rotation: its start is in the old file, its end in the new.
    fs.writeFileSync(file, complete('r2', { startO: { at: iso(T0 + MIN) } }));
    for (const reader of [seen, unseen]) {
      const runs = reader.read();
      assert.deepStrictEqual(runs.map((r) => r.id), ['r2', 'r1']);
      assert.strictEqual(runs[0].state, 'ok');
    }
    fs.appendFileSync(file, line(start('r3', { at: iso(T0 + 2 * MIN) })));
    assert.deepStrictEqual(seen.read().map((r) => r.id), ['r3', 'r2', 'r1']);
  });

  t('a renamed file keeps its offset: bytes rewritten in place under the new name are not read again', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), complete('r1'));
    const reader = createLogReader(dir, never, hour, later);
    reader.read();
    const rotated = path.join(dir, 'mac.20261001.jsonl');
    fs.renameSync(path.join(dir, 'mac.jsonl'), rotated);
    fs.writeFileSync(rotated, fs.readFileSync(rotated, 'utf8').replace('git-sync-all', 'xxx-xxxx-xxx'));
    assert.strictEqual(reader.read()[0].job, 'git-sync-all');
  });

  t('a run split across a rotation folds into one: start in the old file, step-end and end in the new', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, [start('r1'), stepStart('r1', 0)].map(line).join(''));
    const reader = createLogReader(dir, () => true, hour, later);
    assert.strictEqual(reader.read()[0].state, 'running');
    assert.strictEqual(rotateIfLarge(dir, 10).length, 1);
    fs.writeFileSync(file, [stepEnd('r1', 0), stepStart('r1', 1), stepEnd('r1', 1), end('r1')].map(line).join(''));
    const runs = reader.read();
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].state, 'ok');
    assert.strictEqual(runs[0].steps.length, 2);
  });

  const ymdOf = (d: Date): string => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const daysFrom = (ms: number, days: number): Date => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days); };

  t('pruneArchives deletes archives stamped before the retention cutoff and leaves the cutoff day, newer archives and live logs alone', () => {
    const dir = tmp();
    const cutoff = ymdOf(daysFrom(T0, -RUN_RETAIN_DAYS));
    const before = ymdOf(daysFrom(T0, -RUN_RETAIN_DAYS - 1));
    const names = [`mac.${before}.jsonl`, `mac.${before}.2.jsonl`, `wsl.${cutoff}.jsonl`, `mac.${ymdOf(daysFrom(T0, -3))}.jsonl`, 'mac.jsonl', 'notes.txt'];
    for (const n of names) fs.writeFileSync(path.join(dir, n), 'x\n');
    assert.deepStrictEqual(pruneArchives(dir, at0).sort(), [`mac.${before}.2.jsonl`, `mac.${before}.jsonl`]);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), names.slice(2).sort());
    assert.deepStrictEqual(pruneArchives(path.join(dir, 'nope'), at0), []);
  });

  t('a tracked archive pruned past retention is dropped without a rebuild: the job keeps its last run', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, `mac.${ymdOf(new Date(T0))}.jsonl`), complete('r1'));
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), '');
    let clock = T0;
    const reader = createLogReader(dir, never, hour, () => clock);
    assert.deepStrictEqual(reader.read().map((r) => r.id), ['r1']);
    clock = T0 + (RUN_RETAIN_DAYS + 2) * 24 * 60 * MIN;
    assert.strictEqual(pruneArchives(dir, () => clock).length, 1);
    assert.deepStrictEqual(reader.read().map((r) => r.id), ['r1'], 'a rebuild would have re-read only mac.jsonl and lost r1');
  });

  t('a tracked archive inside retention that vanishes still rebuilds, so the runs it held are gone', () => {
    const dir = tmp();
    const archive = path.join(dir, `mac.${ymdOf(new Date(T0))}.jsonl`);
    fs.writeFileSync(archive, complete('r1'));
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), '');
    const reader = createLogReader(dir, never, hour, later);
    assert.deepStrictEqual(reader.read().map((r) => r.id), ['r1']);
    fs.unlinkSync(archive);
    assert.deepStrictEqual(reader.read(), []);
  });

  t('a file truncated in place is re-read from 0 and the runs it dropped are gone', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, complete('r1') + complete('r2', { startO: { at: iso(T0 + MIN) } }));
    const reader = createLogReader(dir, never, hour, later);
    assert.strictEqual(reader.read().length, 2);
    fs.writeFileSync(file, complete('r3', { startO: { at: iso(T0 + 2 * MIN) } }));
    assert.deepStrictEqual(reader.read().map((r) => r.id), ['r3']);
  });

  t('an end that arrives after the run was read as lost flips it to ok, and a record repeated changes nothing', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, [start('r1'), stepStart('r1', 0), stepEnd('r1', 0), stepStart('r1', 1)].map(line).join(''));
    const reader = createLogReader(dir, () => false, hour, later);
    assert.strictEqual(reader.read()[0].state, 'lost');
    fs.appendFileSync(file, [stepEnd('r1', 1), stepEnd('r1', 1), end('r1')].map(line).join(''));
    const [r] = reader.read();
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.why, null);
    assert.strictEqual(r.steps.length, 2);
  });

  // The wrapper appends `end` and only then exits, so a pid probed dead after one `sync()` may already have its end on disk: the read must not say lost.
  t('a run whose end lands between the sync and a dead liveness probe reads ok in that same read, not lost', () => {
    const dir = tmp();
    const file = path.join(dir, 'mac.jsonl');
    fs.writeFileSync(file, [start('r1'), stepStart('r1', 0), stepEnd('r1', 0), stepStart('r1', 1)].map(line).join(''));
    let calls = 0;
    const reader = createLogReader(dir, () => {
      if (calls++ === 0) fs.appendFileSync(file, [stepEnd('r1', 1), end('r1')].map(line).join(''));
      return false;
    }, hour, later);
    const [r] = reader.read();
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.why, null);
    assert.strictEqual(r.endedAt, iso(T0 + 5000));
    assert.strictEqual(calls, 1);
  });

  t('two dead runs with nothing appended stay lost, and each is probed once — the re-read folds nothing, so nothing is rebuilt', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), [start('r1'), start('r2', { at: iso(T0 + MIN), pid: 4343 })].map(line).join(''));
    const calls: number[] = [];
    const runs = createLogReader(dir, (pid) => { calls.push(pid); return false; }, hour, later).read();
    assert.deepStrictEqual(runs.map((r) => [r.id, r.state, r.why]), [['r2', 'lost', 'wrapper not running'], ['r1', 'lost', 'wrapper not running']]);
    assert.deepStrictEqual(calls.sort(), [4242, 4343]);
  });

  t('refused why running is not a run; refused why "file gone" is a refused row with its reason and no steps', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'), [
      { kind: 'refused', job: 'pull-pins', at: iso(T0), trigger: 'schedule', why: 'running', heldBy: 99 },
      { kind: 'refused', job: 'pull-pins', at: iso(T0 + MIN), trigger: 'manual', why: 'file gone' },
      { kind: 'refused', job: 'pull-pins', at: iso(T0 + 2 * MIN), trigger: 'schedule', why: 'invalid: 3: unknown key "foo"' },
    ].map(line).join(''));
    const runs = createLogReader(dir, never, hour, later).read();
    assert.strictEqual(runs.length, 2);
    assert.deepStrictEqual(runs.map((r) => [r.state, r.why, r.trigger, r.job, r.machine, r.steps.length]), [
      ['refused', 'invalid: 3: unknown key "foo"', 'schedule', 'pull-pins', 'mac', 0],
      ['refused', 'file gone', 'manual', 'pull-pins', 'mac', 0],
    ]);
    assert.notStrictEqual(runs[0].id, runs[1].id);
  });

  t('runs come back newest first; late, manual and stopped carry through; unknown outcome reads failed, not in flight', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'mac.jsonl'),
      complete('a') + complete('b', { startO: { at: iso(T0 + MIN), late: true, trigger: 'manual' }, endO: { stopped: true, ok: 1, failed: 1 }, s1: { outcome: 'weird' } }));
    const runs = createLogReader(dir, never, hour, later).read();
    assert.deepStrictEqual(runs.map((r) => r.id), ['b', 'a']);
    assert.deepStrictEqual([runs[0].late, runs[0].trigger, runs[0].stopped, runs[0].steps[1].outcome], [true, 'manual', true, 'failed']);
  });

  t('a missing runs folder reads as no runs; watch on it arms nothing and its closer is safe', () => {
    const reader = createLogReader(path.join(tmp(), 'nope'), never, hour, later);
    assert.deepStrictEqual(reader.read(), []);
    const close = reader.watch(() => assert.fail('no folder, no event'));
    close();
    close();
  });

  // --- computeStats ----------------------------------------------------------------------------------------------------------------------------------

  const NOW = new Date(2026, 9, 19, 12, 0, 0);
  const at = (daysAgo: number, hh = 10): string => new Date(2026, 9, 19 - daysAgo, hh, 0, 0).toISOString();
  const step = (o: Partial<RoutineStep> = {}): RoutineStep => ({
    index: 0, repo: null, cwd: null, startedAt: '', endedAt: null, outcome: 'ok', ms: 1, exit: 0, why: null, tail: null, costUsd: null, tokensIn: null,
    tokensOut: null, turns: null, model: null, sessionId: null, ...o,
  });
  const mk = (id: string, daysAgo: number, state: RoutineRun['state'], o: Partial<RoutineRun> = {}): RoutineRun => ({
    id, job: 'git-sync-all', machine: 'mac', trigger: 'schedule', startedAt: at(daysAgo), endedAt: null, ms: 1000, late: false, state, ok: 0, failed: 0, skipped: 0, total: 1,
    stopped: false, error: null, why: null, steps: [step({ costUsd: 0.25, tokensIn: 100, tokensOut: 10 })], ...o,
  });

  // 61 runs: days 0..29 ago one each (day 0 has two), days 30..59 ago one each. In the window: 31 runs = 24 ok, 5 failed, 1 lost, 1 running; 30 in prev.
  const fixture: RoutineRun[] = [];
  for (let d = 0; d < 30; d++) fixture.push(mk(`w${d}`, d, d % 6 === 5 ? 'failed' : 'ok', { failed: d % 6 === 5 ? 1 : 0 }));
  fixture.push(mk('extra-today', 0, 'ok', { startedAt: at(0, 11) }));
  fixture[3] = mk('w3', 3, 'lost', { ms: null, steps: [step({ outcome: null })] });
  fixture[4] = mk('w4', 4, 'running', { ms: null, steps: [step({ outcome: null })] });
  for (let d = 30; d < 60; d++) fixture.push(mk(`p${d}`, d, 'ok', { steps: [step({ costUsd: 1 })] }));
  fixture.push(mk('too-old', 60, 'ok'));
  fixture.push(mk('refused-x', 1, 'refused', { steps: [], ms: null }));

  t('computeStats over 61 runs: window totals, byDay has 30 entries oldest first, prev covers days 31-60', () => {
    assert.strictEqual(fixture.filter((r) => r.state !== 'refused' && r.id !== 'too-old').length, 61);
    const s = computeStats(fixture, 30, NOW);
    // failed at d = 5, 11, 17, 23, 29; d3 lost, d4 running; so ok = 31 - 5 - 1 - 1 = 24.
    assert.deepStrictEqual([s.runs, s.ok, s.failed, s.lost], [31, 24, 5, 1]);
    // 29 runs carry a 0.25 / 100 / 10 step and 1 s; the lost and running ones have no numbers yet.
    assert.strictEqual(s.costUsd, 0.25 * 29);
    assert.strictEqual(s.tokensIn, 100 * 29);
    assert.strictEqual(s.tokensOut, 10 * 29);
    assert.strictEqual(s.wallMs, 1000 * 29);
    assert.strictEqual(s.byDay.length, 30);
    assert.strictEqual(s.byDay[29].day, '2026-10-19');
    assert.strictEqual(s.byDay[0].day, '2026-09-20');
    assert.deepStrictEqual(s.byDay[29], { day: '2026-10-19', ok: 2, failed: 0 });
    assert.deepStrictEqual(s.byDay[24], { day: '2026-10-14', ok: 0, failed: 1 }, 'day 5 ago failed');
    assert.deepStrictEqual(s.byDay[26], { day: '2026-10-16', ok: 0, failed: 1 }, 'a lost run counts as failed in the bar');
    assert.deepStrictEqual(s.byDay[25], { day: '2026-10-15', ok: 0, failed: 0 }, 'a running run is in neither bar');
    assert.deepStrictEqual(s.prev, { costUsd: 30, runs: 30 });
  });

  t('computeStats: the 7-day window is the last 7 local days and its prev the 7 before, both ends inclusive of whole days', () => {
    const s = computeStats(fixture, 7, NOW);
    assert.strictEqual(s.byDay.length, 7);
    assert.strictEqual(s.byDay[0].day, '2026-10-13');
    // days 0..6 ago: 8 runs (day 0 twice); prev = days 7..13 ago: 7 runs, none refused.
    assert.strictEqual(s.runs, 8);
    assert.strictEqual(s.prev.runs, 7);
    assert.strictEqual(computeStats(fixture, 90, NOW).byDay.length, 90);
  });

  t('computeStats: a run just after local midnight and one just before belong to different days; refusals are never counted', () => {
    const runs = [mk('a', 0, 'ok', { startedAt: new Date(2026, 9, 19, 0, 0, 1).toISOString() }), mk('b', 1, 'ok', { startedAt: new Date(2026, 9, 18, 23, 59, 59).toISOString() }),
      mk('c', 0, 'refused')];
    const s = computeStats(runs, 7, NOW);
    assert.strictEqual(s.runs, 2);
    assert.deepStrictEqual([s.byDay[5], s.byDay[6]].map((d) => [d.day, d.ok]), [['2026-10-18', 1], ['2026-10-19', 1]]);
  });

  t('computeStats byJob: failed and lost, tokens and ms per job, in the order first seen; refused and out-of-window runs count nowhere', () => {
    const tokens = (tokensIn: number | null, tokensOut: number | null) => ({ steps: [step({ tokensIn, tokensOut })] });
    const runs = [
      mk('b1', 0, 'running', { job: 'b', ms: null, ...tokens(null, null) }),
      mk('c1', 0, 'refused', { job: 'c', ms: 9 }),
      mk('a1', 1, 'ok', { job: 'a', ms: 1, ...tokens(100, 10) }),
      mk('b2', 2, 'failed', { job: 'b', ms: 4, steps: [step({ tokensIn: 5, tokensOut: null }), step({ tokensIn: 6, tokensOut: 1 })] }),
      mk('b3', 3, 'lost', { job: 'b', ms: null, ...tokens(null, null) }),
      mk('a2', 8, 'failed', { job: 'a', ms: 1000, ...tokens(1000, 1000) })
    ];
    const s = computeStats(runs, 7, NOW);
    assert.deepStrictEqual(s.byJob, [{ job: 'b', failed: 2, tokens: 12, ms: 4 }, { job: 'a', failed: 0, tokens: 110, ms: 1 }]);
    assert.strictEqual(s.medianMs, 2.5, 'of 1 and 4: a run with no ms is skipped');
  });

  t('computeStats medianMs: odd and even counts, whatever the order; null when nothing finished', () => {
    const of = (...ms: Array<number | null>) => computeStats(ms.map((m, i) => mk(`m${i}`, 0, 'ok', { ms: m })), 7, NOW).medianMs;
    assert.strictEqual(of(30, 1, 200), 30);
    assert.strictEqual(of(1, 4, null), 2.5);
    assert.strictEqual(of(null), null);
    assert.strictEqual(of(), null);
  });

  // --- pushableEvents --------------------------------------------------------------------------------------------------------------------------------

  t('pushableEvents: a failed run is "<job> · 2 of 12 failed" with the first failed step\'s why', () => {
    const run = mk('r', 0, 'failed', {
      failed: 2, total: 12,
      steps: [step({ index: 0 }), step({ index: 1, outcome: 'skipped', why: 'pin unlisted' }), step({ index: 2, outcome: 'failed', why: 'exit 1' }), step({ index: 3, outcome: 'timeout', why: 'timeout' })],
    });
    assert.deepStrictEqual(pushableEvents([run]).map(({ title, body }) => ({ title, body })), [{ title: 'git-sync-all · 2 of 12 failed', body: 'exit 1' }]);
  });

  t('pushableEvents: a lost run is "<job> · lost" with the local start time and no end record', () => {
    const run = mk('r', 0, 'lost', { startedAt: new Date(2026, 9, 19, 22, 0, 0).toISOString(), ms: null });
    const [e] = pushableEvents([run]);
    assert.strictEqual(e.title, 'git-sync-all · lost');
    assert.strictEqual(e.body, 'started 22:00, no end record · machine slept?');
    assert.strictEqual(e.run, run);
  });

  t('pushableEvents: end.error is "<job> · failed before start", a refusal is "<job> · not run" with its why; ok and running runs never push', () => {
    const events = pushableEvents([
      mk('a', 0, 'failed', { job: 'pull-pins', error: 'ambiguous pin web', steps: [], total: 0 }),
      mk('b', 0, 'refused', { job: 'pull-pins', why: 'disabled', steps: [] }),
      mk('c', 0, 'ok'),
      mk('d', 0, 'running'),
    ]);
    assert.deepStrictEqual(events.map(({ title, body }) => [title, body]), [['pull-pins · failed before start', 'ambiguous pin web'], ['pull-pins · not run', 'disabled']]);
  });

  console.log(`\nroutine-log: ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
