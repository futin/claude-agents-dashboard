/**
 * `scripts/probe-usage-split.ts` — its `--days` argument, its transcript event reader (`usageEvents`), and the report itself, run against
 * `test/usage-fixture.ts`'s generated record: utilization there is an exact linear function of each model's tokens and requests, so the two-term fit
 * has known coefficients to recover.
 *
 * `Number('7d')` is NaN and every window test against NaN is false, so a typo used to widen the window to the whole history. The flag is now parsed by
 * `scripts/lib/cli-args.ts`'s `parseDays`, which exits 2 before anything is read — so each case passes an empty `--dir` and still must not reach it.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { usageEvents } from '../../scripts/probe-usage-split.js';
import { writeUsageBlocks, writeUsageFixture } from '../usage-fixture.js';
import type { BlockTick, UsageBlock } from '../usage-fixture.js';
import { runTsx } from '../tsx-child.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'probe-usage-split.ts');

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function probe(...args: string[]): { status: number; stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pus-days-'));
  return probeAt(dir, null, ...args);
}

/** Run the probe over state dir `dir`, with `home` as the Claude home its `--reconstruct` replays (null: an empty one). */
function probeAt(dir: string, home: string | null, ...args: string[]): { status: number; stdout: string; stderr: string } {
  const claudeHome = home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pus-home-'));
  const r = runTsx([SCRIPT, '--dir', dir, ...args], {
    cwd: REPO, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome }
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function run(): number {
  console.log('\n=== probe-usage-split.ts --days ===\n');
  let p = 0, f = 0;

  if (test('--days 7d is refused with exit 2 and names the value', () => {
    const { status, stdout, stderr } = probe('--days', '7d');
    assert.strictEqual(status, 2, stdout + stderr);
    assert.ok(stderr.includes('"7d"'), stderr);
    assert.strictEqual(stdout, '', 'nothing is read or printed before the refusal');
  })) p++; else f++;

  if (test('--days with no value is refused with exit 2 as "got nothing"', () => {
    const { status, stdout, stderr } = probe('--days');
    assert.strictEqual(status, 2, stdout + stderr);
    assert.ok(stderr.includes('got nothing'), stderr);
  })) p++; else f++;

  const T0 = Date.parse('2026-11-20T10:00:00Z');
  const turn = { role: 'assistant', id: 'msg_1', model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 } };
  const lines = (...recs: unknown[]) => recs.map(r => JSON.stringify(r)).join('\n') + '\n';

  if (test('usageEvents: an assistant turn, its api-request-blob replay and a record with no usage yield one event', () => {
    const text = lines(
      { type: 'assistant', timestamp: new Date(T0).toISOString(), message: turn },
      { type: 'api-request-blob', message: turn },
      { type: 'user', timestamp: new Date(T0).toISOString(), message: { role: 'user', content: 'hi' } },
      { type: 'assistant', timestamp: new Date(T0).toISOString(), message: { role: 'assistant', id: 'msg_2', model: 'claude-opus-4-8' } }
    );
    assert.deepStrictEqual(usageEvents(text, T0 - 1000, new Set()), [{ ts: T0, model: 'claude-opus-4-8' }]);
  })) p++; else f++;

  if (test('usageEvents: a message id already seen in another file is a replay; a turn before the window is dropped', () => {
    const text = lines({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: turn });
    assert.deepStrictEqual(usageEvents(text, T0 - 1000, new Set(['msg_1'])), []);
    assert.deepStrictEqual(usageEvents(text, T0 + 1, new Set()), []);
  })) p++; else f++;

  if (test('usageEvents: a token count written as a string is no count, as in every usage reader (assistantUsage), so the turn has no tokens', () => {
    const text = lines({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: { ...turn, usage: { input_tokens: '10', output_tokens: '5' } } });
    assert.deepStrictEqual(usageEvents(text, T0 - 1000, new Set()), []);
  })) p++; else f++;

  const OPUS = 'claude-opus-5', FABLE = 'claude-fable-5';

  if (test('report: --reconstruct fills the uncounted half from transcripts, and the two-term fit recovers each model\'s exact coefficients', () => {
    const fx = writeUsageFixture({ days: 2.9, models: [OPUS, FABLE], weekly: true, oldLinesWithoutReq: true, transcripts: true });
    const { status, stdout, stderr } = probeAt(fx.dir, fx.home, '--weekly', '--reconstruct');
    assert.strictEqual(status, 0, stdout + stderr);
    const m = /ledger lines: (\d+) \((\d+) carry req\)/.exec(stdout);
    assert.ok(m && Number(m[2]) > 0 && Number(m[2]) < Number(m[1]), 'half the ledger carries req: ' + m?.[0]);
    assert.ok(stdout.includes('reconstructing missing counts from transcripts'), stdout);
    assert.ok(stdout.includes('transcripts read: 2 (0 older than the window)'), stdout);
    // The fixture's truth: opus 2 pt/Mtok + 0.05 pt/request, fable 5 pt/Mtok + 0.08 pt/request. Only exact reconstructed counts recover it.
    assert.ok(stdout.includes(`${OPUS}: 2.0000 pt/Mtok  +  0.05000 pt/request`), stdout);
    assert.ok(stdout.includes(`${FABLE}: 5.0000 pt/Mtok  +  0.08000 pt/request`), stdout);
    assert.ok(/two-term fit: +0\.40x/.test(stdout), 'opus:fable cost per weighted token is 2/5 under the two-term fit');
    assert.ok(stdout.includes('recording start: ') && stdout.includes('(provable)'), stdout);
    assert.ok(stdout.includes('weekly window boundaries observed: 2'), stdout);
    // The fixture moves the stamp by half its length: 2.9 days × 24 ÷ 2.
    assert.ok(stdout.includes('+34.8 h since the previous stamp'), stdout);
  })) p++; else f++;

  if (test('report: without --reconstruct the uncounted half stays out of the two-term fit', () => {
    const fx = writeUsageFixture({ days: 2.9, models: [OPUS, FABLE], oldLinesWithoutReq: true, transcripts: true });
    const { status, stdout, stderr } = probeAt(fx.dir, fx.home);
    assert.strictEqual(status, 0, stdout + stderr);
    assert.ok(!stdout.includes('reconstructing'), stdout);
    const intervals = Number(/\n {2}intervals: (\d+)/.exec(stdout)?.[1]);
    const usable = Number(/usable for the two-term fit: (\d+)/.exec(stdout)?.[1]);
    assert.ok(usable > 0 && usable < intervals, `usable ${usable} of ${intervals}`);
  })) p++; else f++;

  if (test('report: one model is a report with nothing to compare, and --weekly on lines with no week field says so instead of joining', () => {
    const fx = writeUsageFixture({ days: 2.9, models: [OPUS] });
    const { status, stdout, stderr } = probeAt(fx.dir, fx.home, '--weekly');
    assert.strictEqual(status, 0, stdout + stderr);
    assert.ok(/samples carrying a week field: 0 \/ \d+/.test(stdout), stdout);
    assert.ok(stdout.includes('every line predates the widened record'), stdout);
    assert.ok(stdout.includes('fewer than two models in this window; nothing to compare.'), stdout);
  })) p++; else f++;

  // The weekly half's figures, over hand-made days that end before today. Twelve ticks of opus alone, then twelve of fable alone, a weekly point every
  // second tick: opus costs 2.0M a weekly point and fable 0.8M.
  const DAY = 86_400_000, HOUR = 3_600_000;
  const mid = Math.floor(Date.now() / DAY) * DAY;
  const alone = (model: string, tokens: number): BlockTick[] =>
    Array.from({ length: 12 }, (_, i) => ({ pts: 1, disk: { [model]: tokens }, weekPts: i % 2 }));
  const day = (ago: number, resetsAt: number, extra: BlockTick[] = []): UsageBlock => ({
    start: mid - ago * DAY + 12 * HOUR, entrypoint: 'claude-desktop', week: { utilization: 10, resetsAt },
    ticks: [...alone(OPUS, 1_000_000), ...alone(FABLE, 400_000), ...extra]
  });
  const weeklyPart = (blocks: UsageBlock[]): string => {
    const fx = writeUsageBlocks(blocks);
    const { status, stdout, stderr } = probeAt(fx.dir, fx.home, '--weekly');
    assert.strictEqual(status, 0, stdout + stderr);
    // The 5-hour half prints lines of the same shape, so only this part may answer.
    const a = stdout.indexOf('the weekly window'), b = stdout.indexOf('Against the', a);
    assert.ok(a !== -1 && b !== -1, stdout);
    return stdout.slice(a, b);
  };

  if (test('report --weekly: boundaries, the interval tally, and the pooled and fitted rates of two days', () => {
    const out = weeklyPart([
      day(2, mid + 2 * DAY),
      day(1, mid + 5 * DAY, [{ pts: 1, disk: { [OPUS]: 1_000_000, [FABLE]: 400_000 }, weekPts: 1 }, { pts: 1, weekPts: 3 }])
    ]);
    for (const text of [
      'samples carrying a week field: 52 / 52',
      'weekly window boundaries observed: 2',
      '+72.0 h since the previous stamp',
      'weekly intervals: 26 ',
      `owned:${OPUS}: 12 intervals, 12.0 pts`,
      `owned:${FABLE}: 12 intervals, 12.0 pts`,
      'mixed: 1 intervals, 1.0 pts',
      'external: 1 intervals, 3.0 pts',
      `${OPUS}: pooled 2.000M weighted/pt  (12 owned, 12.0 pts, 2 days)`,
      `${FABLE}: pooled 0.800M weighted/pt  (12 owned, 12.0 pts, 2 days)`
    ]) assert.ok(out.includes(text), `no "${text}" in:\n${out}`);
    // The mixed tick costs 1.0 ÷ 2.0 + 0.4 ÷ 0.8 = 1 point, so the joint fit is exact with it in.
    assert.match(out, /claude-opus-5: fitted 2\.000M weighted\/pt {2}\(share=[\d.]+, 13 intervals, 13\.0 pts, 2 days\)/);
    assert.match(out, /claude-fable-5: fitted 0\.800M weighted\/pt {2}\(share=[\d.]+, 13 intervals, 13\.0 pts, 2 days\)/);
  })) p++; else f++;

  if (test('report --weekly: one day is under the weekly floors, so the pooled rate is measured but refused and nothing is fitted', () => {
    const out = weeklyPart([day(1, mid + 5 * DAY)]);
    for (const text of [
      'weekly intervals: 12 ',
      `${OPUS}: pooled refused (thin) — measured 2.000M weighted/pt  (6 owned, 6.0 pts, 1 days)`,
      `${FABLE}: pooled refused (thin) — measured 0.800M weighted/pt  (6 owned, 6.0 pts, 1 days)`,
      `${OPUS}: fitted none — thin-evidence`,
      `${FABLE}: fitted none — thin-evidence`
    ]) assert.ok(out.includes(text), `no "${text}" in:\n${out}`);
  })) p++; else f++;

  if (test('report: an empty state dir exits 1 with nothing countable, and calls the recording start unprovable', () => {
    const { status, stdout, stderr } = probe();
    assert.strictEqual(status, 1, stdout + stderr);
    assert.ok(stdout.includes('samples: 0   ledger lines: 0 (0 carry req)'), stdout);
    assert.ok(stdout.includes('recording start: unprovable'), stdout);
    assert.ok(stdout.includes('no model spent anything in a countable interval.'), stdout);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
