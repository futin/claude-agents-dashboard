/**
 * `GET /api/usage/rates` — the per-model token-value endpoint.
 *
 * Two layers, deliberately split. The arithmetic and the honesty rules are
 * checked against the **pure** `shapeUsageRates`, fed through the real file
 * readers from a tmpdir fixture, so a wrong number fails with the fixture in
 * front of you. The router-level check goes over a socket, and keeps recording
 * **off** so it can never read the developer's own `.usage-history.jsonl` and
 * pass or fail depending on whose machine ran it.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { emptyRates, shapeUsageRates } from '../../server/lib/usage-shape.js';
import { getSettings, resetSettings, SETTINGS_FILE } from '../../server/lib/settings.js';
import { readRecentSamples } from '../../server/lib/usage-history.js';
import { LEDGER_FILE, ledgerStartMs, readLedgerSince } from '../../server/lib/usage-ledger.js';
import { serveUsageRates } from '../../server/api.js';
import { BASELINE_MS, fitDeviation, resetSeparationMemo } from '../../server/lib/usage-rate.js';
import { testAsync, withServer } from '../api-harness.js';
import type { Harness } from '../api-harness.js';

function test(name: string, fn: () => void): boolean {
  // The bands are memoized per clock hour and model set, and fixtures here share both; each case starts cold.
  resetSeparationMemo();
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.parse('2026-08-29T09:00:00.000Z');
/**
 * One reset window per fixture date.
 *
 * Both fixtures below span two UTC dates, because `CURRENT_FLOORS.minDays` is
 * 2 and a minute-scale fixture is one date however many intervals it holds.
 * They need a `resetsAt` each: `joinIntervals` drops any sample pair that
 * straddles two windows, so the pairs inside a date survive and the one pair
 * bridging the two dates is discarded — which is why the day-two block is one
 * interval shorter than the arithmetic alone would suggest.
 */
const RESETS = ['2026-08-29T13:00:00.000Z', '2026-08-30T13:00:00.000Z', '2026-08-31T13:00:00.000Z'];
/** One weekly window across every weekly fixture below — none of them spans a reset. */
const WEEK_RESETS = '2026-09-07T07:59:59.840279+00:00';
const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
/** For the cases that need a fit: with `SHOW_USAGE=false` the route is empty. It reads files only, so no login is asked for. */
const USAGE_ENV = 'SHOW_USAGE=true\nSKIP_PROC_SCAN=true\n';

/** The last sample `fixtureDir` writes — five minutes into its second date. */
const FIXTURE_END = T0 + DAY + 5 * MIN;

/**
 * Ten one-minute intervals of one model over two UTC dates, on disk in both logs.
 *
 * 4_500_000 cache-read tokens weigh 450_000 (×0.1) and every interval gains
 * 0.5 utilization points, so the pooled fit is 4_500_000 weighted / 5 points =
 * **900_000 weighted per 1%**, and 45_000_000 raw / 5 = **9_000_000 raw**.
 * Ten intervals, 5 cumulative points and 2 dates is exactly the current floor
 * on all three counts — five intervals a date, so the ratio is unchanged from
 * when this fixture was ten in a row.
 */
function fixtureDir(opts: { stillWeek?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  // `stillWeek` adds a weekly reading that never moves — the state that must
  // not look like a record written before the weekly field existed.
  const week = opts.stillWeek === true
    ? { week: { utilization: 20, resetsAt: WEEK_RESETS } }
    : {};
  let utilization = 10;
  for (let day = 0; day < 2; day++) {
    const base = T0 + day * DAY;
    samples.push(JSON.stringify({ t: base, utilization, resetsAt: RESETS[day], ...week }));
    for (let i = 1; i <= 5; i++) {
      utilization += 0.5;
      samples.push(JSON.stringify({
        t: base + i * MIN, utilization, resetsAt: RESETS[day], ...week
      }));
      ledger.push(JSON.stringify({
        t: base + i * MIN,
        prevT: base + (i - 1) * MIN,
        tok: { 'opus-5': { in: 0, out: 0, cc: 0, cr: 4_500_000 } }
      }));
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  return dir;
}

/** The coefficients `countedFixtureDir` generates its utilization from. */
const TRUE_PCT_PER_MTOK = 0.1;
const TRUE_PCT_PER_REQUEST = 0.005;

/** Intervals per UTC date in `countedFixtureDir`, summing to its 25. */
const COUNTED_PER_DAY = [13, 12];
/** The last sample it writes. */
const COUNTED_END = T0 + DAY + COUNTED_PER_DAY[1] * MIN;

/**
 * 25 one-minute intervals with **request counts recorded**, over two UTC dates,
 * and utilization generated from the two coefficients above rather than from a
 * single ratio.
 *
 * Tokens walk 1.0 → 3.0 Mtok on a 5-cycle and requests 40 → 140 on an
 * 11-cycle, so the two regressors are separable; the cycles run continuously
 * across the date boundary, so splitting the fixture over two dates leaves the
 * design matrix — and therefore the recovered coefficients — untouched. 25
 * intervals, ~16 cumulative points and 2 dates clear `SPLIT_FLOORS`
 * (20 / 10 / 1) as well as the pooled `CURRENT_FLOORS` (10 / 5 / 2). The row
 * carries the pooled numbers only; the split fit is not in the response.
 */
function countedFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-counted-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  let utilization = 10;
  let i = 0;
  for (let day = 0; day < COUNTED_PER_DAY.length; day++) {
    const base = T0 + day * DAY;
    samples.push(JSON.stringify({ t: base, utilization, resetsAt: RESETS[day] }));
    for (let j = 1; j <= COUNTED_PER_DAY[day]; j++) {
      const mtok = 1 + (i % 5) * 0.5;
      const reqs = 40 + ((i * 7) % 11) * 10;
      utilization += TRUE_PCT_PER_MTOK * mtok + TRUE_PCT_PER_REQUEST * reqs;
      samples.push(JSON.stringify({ t: base + j * MIN, utilization, resetsAt: RESETS[day] }));
      ledger.push(JSON.stringify({
        t: base + j * MIN,
        prevT: base + (j - 1) * MIN,
        // `in` tokens weigh exactly 1, so weighted tokens read off the fixture.
        tok: { 'opus-5': { in: mtok * 1_000_000, out: 0, cc: 0, cr: 0 } },
        req: { 'opus-5': reqs }
      }));
      i++;
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  return dir;
}

/** The coefficients `fittedOnlyFixtureDir` generates its utilization from, in pt per 1M weighted. */
const DRIVER_PCT_PER_MTOK = 0.4;
const SUBAGENT_PCT_PER_MTOK = 1.6;
const RARE_PCT_PER_MTOK = 2.5;

/**
 * Intervals per UTC date in `fittedOnlyFixtureDir`, summing to its 25. Three dates, not two: with fewer than 3 distinct days the
 * bootstrap gives no band (`bootstrapBands`) and the subtraction falls back to the flat `SUB_ERR`, which these shares fail.
 */
const FITTED_PER_DAY = [9, 8, 8];
/** The last sample it writes. */
const FITTED_END = T0 + 2 * DAY + FITTED_PER_DAY[2] * MIN;

/**
 * A driver model that owns half its windows, and a subagent model that owns none.
 *
 * Every odd interval is **mixed**: `opus-5` spends 1.0-3.0 Mtok and `haiku-4-5`
 * 0.8-1.7 Mtok beside it, so neither ever reaches `DOMINANCE` and `haiku-4-5`
 * has no pooled rate at any floor. The even intervals are `opus-5` alone, which
 * is both what gives it a pooled rate and what makes the joint design
 * identifiable. Utilization is generated exactly from the two coefficients
 * above, so `opus-5`'s pooled rate and its fitted rate are the same number —
 * 1M / 0.4 = **2_500_000** — and `haiku-4-5`'s fitted rate is 1M / 1.6 =
 * **625_000**.
 *
 * `rare` adds a third model to two of the mixed intervals: identified in
 * principle, refused on the evidence floors, and owner of nothing — the model
 * that must still get no row at all.
 */
function fittedOnlyFixtureDir(opts: { rare?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-fitted-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  const mtok = (m: number) => ({ in: m * 1_000_000, out: 0, cc: 0, cr: 0 });
  let utilization = 10;
  let i = 0;
  for (let day = 0; day < FITTED_PER_DAY.length; day++) {
    const base = T0 + day * DAY;
    samples.push(JSON.stringify({ t: base, utilization, resetsAt: RESETS[day] }));
    for (let j = 1; j <= FITTED_PER_DAY[day]; j++) {
      const driver = 1 + (i % 5) * 0.5;
      const sub = i % 2 === 1 ? 0.8 + (i % 7) * 0.15 : 0;
      const rare = opts.rare === true && (i === 3 || i === 15) ? 0.6 : 0;
      utilization += DRIVER_PCT_PER_MTOK * driver
        + SUBAGENT_PCT_PER_MTOK * sub
        + RARE_PCT_PER_MTOK * rare;
      samples.push(JSON.stringify({ t: base + j * MIN, utilization, resetsAt: RESETS[day] }));
      // `in` tokens weigh exactly 1 for these ids, so weighted tokens read off
      // the fixture and the dominance shares above are the shares on disk.
      const tok: Record<string, ReturnType<typeof mtok>> = { 'opus-5': mtok(driver) };
      if (sub > 0) tok['haiku-4-5'] = mtok(sub);
      if (rare > 0) tok['sonnet-5'] = mtok(rare);
      ledger.push(JSON.stringify({ t: base + j * MIN, prevT: base + (j - 1) * MIN, tok }));
      i++;
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  return dir;
}

/** Weekly ticks per UTC date in `weeklyOnlyFixtureDir`. */
const WEEKLY_TICKS = 7;
/** Where its second date's block starts — 21:00Z, twelve hours after `T0`. */
const WEEKLY_BLOCK_OFFSET = 12 * 60 * MIN;
/** The last sample it writes. */
const WEEKLY_END = T0 + DAY + WEEKLY_BLOCK_OFFSET + WEEKLY_TICKS * MIN;

/**
 * A model priced **only** weekly, beside one priced only at 5-hour grain.
 *
 * Two blocks per UTC date that never overlap in time:
 *
 * - `opus-5` at 09:00Z, on **pre-widening** lines with no weekly reading at all.
 *   The weekly joiner skips those samples entirely, so its spend falls outside
 *   every weekly interval and it owns nothing weekly.
 * - `fable-5` at 21:00Z, on widened lines whose **5-hour** utilization is flat
 *   while the weekly counter ticks a point a minute. Every 5-hour interval there
 *   is `idle` — no model owns an interval that did not move — so `fable-5` gets
 *   no pooled 5-hour rate, no fit (its rows carry zero utilization), and would
 *   have had no row at all before the weekly set joined the union.
 *
 * 13 weekly intervals of 1 point and 100_000 weighted each, over 2 UTC dates:
 * above `WEEKLY_FLOORS` on all three counts, for a weekly pooled rate of
 * **100_000 weighted per 1%**. The interval bridging the two dates spans a day
 * with minutes of ledger behind it, so it lands in `partial` and is priced by
 * nobody — which is the overnight case the weekly grain sees far more of, and
 * which is why 13 rather than 14: the second date's first tick is what closes
 * that bridging interval.
 */
function weeklyOnlyFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-weekly-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  let fiveHour = 10;
  let weekly = 30;
  for (let day = 0; day < 2; day++) {
    const base = T0 + day * DAY;
    // ── 09:00Z: the 5-hour-only model, on pre-widening lines ──
    samples.push(JSON.stringify({ t: base, utilization: fiveHour, resetsAt: RESETS[day] }));
    for (let i = 1; i <= 5; i++) {
      fiveHour += 0.5;
      samples.push(JSON.stringify({
        t: base + i * MIN, utilization: fiveHour, resetsAt: RESETS[day]
      }));
      ledger.push(JSON.stringify({
        t: base + i * MIN, prevT: base + (i - 1) * MIN,
        tok: { 'opus-5': { in: 0, out: 0, cc: 0, cr: 4_500_000 } }
      }));
    }
    // ── 21:00Z: the weekly-only model. The 5-hour reading does not move. ──
    const wBase = base + WEEKLY_BLOCK_OFFSET;
    samples.push(JSON.stringify({
      t: wBase, utilization: fiveHour, resetsAt: RESETS[day],
      week: { utilization: weekly, resetsAt: WEEK_RESETS }
    }));
    for (let i = 1; i <= WEEKLY_TICKS; i++) {
      weekly += 1;
      samples.push(JSON.stringify({
        t: wBase + i * MIN, utilization: fiveHour, resetsAt: RESETS[day],
        week: { utilization: weekly, resetsAt: WEEK_RESETS }
      }));
      ledger.push(JSON.stringify({
        t: wBase + i * MIN, prevT: wBase + (i - 1) * MIN,
        // `in` tokens weigh exactly 1, so the weighted total reads off the fixture.
        tok: { 'fable-5': { in: 100_000, out: 0, cc: 0, cr: 0 } }
      }));
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  return dir;
}

/** Where `boostFixtureDir`'s record ends: Saturday 2026-09-26 00:00 ET, the evening after its last weekday. */
const BOOST_NOW = Date.parse('2026-09-26T04:00:00.000Z');

/**
 * Three ET weekdays, each with a peak block at 10:00 ET and an off-peak block at 16:00 ET — six one-minute intervals of 0.5 points a block,
 * one reset window each so no pair straddles two. Off-peak carries **twice** the cache-read tokens per point of peak, so the weighted and the
 * raw ratio are both exactly 2: the step a real limit boost makes, three days running — the least the weekday verdict will claim.
 */
function boostFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-boost-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  for (const date of ['2026-09-23', '2026-09-24', '2026-09-25']) {
    for (const [hourEt, cr] of [[10, 4_500_000], [16, 9_000_000]] as const) {
      const base = Date.parse(`${date}T${hourEt}:00:00-04:00`);
      const resetsAt = new Date(base + 3 * 3_600_000).toISOString();
      let utilization = 10;
      samples.push(JSON.stringify({ t: base, utilization, resetsAt }));
      for (let i = 1; i <= 6; i++) {
        utilization += 0.5;
        samples.push(JSON.stringify({ t: base + i * MIN, utilization, resetsAt }));
        ledger.push(JSON.stringify({
          t: base + i * MIN, prevT: base + (i - 1) * MIN, tok: { 'opus-5': { in: 0, out: 0, cc: 0, cr } }
        }));
      }
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  return dir;
}

/**
 * `days` UTC days of `perDay` one-minute intervals each, ending yesterday — so inside the baseline horizon of a request made now — with two models on the
 * `fittedOnlyFixtureDir` coefficients (a tenth of their token sizes, so a day's block stays under 100%). One window block per day, from 01:00 UTC. Big
 * enough at the defaults that the 200-resample bootstrap is the request's longest stretch by far: the loop-gap case below needs that.
 */
function liveFixtureDir(days = 6, perDay = 240): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-live-'));
  const samples: string[] = [];
  const ledger: string[] = [];
  const mtok = (m: number) => ({ in: m * 100_000, out: 0, cc: 0, cr: 0 });
  const today = Math.floor(Date.now() / DAY) * DAY;
  let i = 0;
  for (let k = days; k >= 1; k--) {
    const base = today - k * DAY + 60 * MIN;
    const resetsAt = new Date(base + 5 * 60 * MIN).toISOString();
    let utilization = 1;
    samples.push(JSON.stringify({ t: base, utilization, resetsAt }));
    for (let j = 1; j <= perDay; j++) {
      const driver = 1 + (i % 5) * 0.5;
      const sub = i % 2 === 1 ? 0.8 + (i % 7) * 0.15 : 0;
      utilization += (DRIVER_PCT_PER_MTOK * driver + SUBAGENT_PCT_PER_MTOK * sub) / 10;
      samples.push(JSON.stringify({ t: base + j * MIN, utilization, resetsAt }));
      const tok: Record<string, ReturnType<typeof mtok>> = { 'opus-5': mtok(driver) };
      if (sub > 0) tok['haiku-4-5'] = mtok(sub);
      ledger.push(JSON.stringify({ t: base + j * MIN, prevT: base + (j - 1) * MIN, tok }));
      i++;
    }
  }
  fs.writeFileSync(path.join(dir, '.usage-history.jsonl'), samples.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ recordUsageHistory: true }), 'utf8');
  return dir;
}

/** A harness server whose state dir — settings, history and ledger — is `dir`, so the route reads the fixture with recording on. */
async function withStateDir(dir: string, fn: (h: Harness) => Promise<void>, env = USAGE_ENV): Promise<void> {
  resetSettings();
  try {
    await withServer(env, fn, undefined, { stateDir: dir });
  } finally {
    resetSettings();
  }
}

/** Every key but the clock-stamped ones, so two bodies built a few ms apart compare. */
function sansClock(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body, (k, v) => (k === 'generatedAt' ? undefined : v)));
}

/** `shapeUsageRates` over a fixture directory, read through the real file readers. */
function bodyFor(dir: string, nowMs: number) {
  return shapeUsageRates({
    recording: true,
    samples: readRecentSamples(dir),
    ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
    ledgerStartMs: ledgerStartMs(dir),
    nowMs
  });
}

/** Relative closeness, for a coefficient recovered by least squares. */
function near(actual: number | null, expected: number, what: string): void {
  assert.ok(actual !== null, `${what}: expected ${expected}, got null`);
  const err = Math.abs(actual - expected) / Math.abs(expected);
  assert.ok(err < 1e-6, `${what}: got ${actual}, expected ${expected} (rel err ${err})`);
}

export async function run(): Promise<number> {
  console.log('\n=== usage rates endpoint ===\n');
  let p = 0, f = 0;
  const check = (r: boolean): void => { if (r) p++; else f++; };

  check(test('a model that owns no window still gets a row, its separated rate agreeing with its fitted one', () => {
    const dir = fittedOnlyFixtureDir();
    try {
      const body = bodyFor(dir, FITTED_END + MIN);
      const sub = body.models.find(m => m.model === 'haiku-4-5');
      assert.ok(sub, 'the subagent model must reach the body: '
        + JSON.stringify(body.models.map(m => m.model)));
      // It owns nothing, but the separated rate does not need ownership: its 12
      // spending windows and the points left once opus is priced out are real
      // evidence. Opus's spend is over half of every point in the span, but the
      // fixture is generated exactly over three days, so opus's bootstrap band is
      // ~0: the subtraction is exact and the figure is the generated truth rather
      // than the pooled null of owned-only evidence.
      // The row is still `thin` — three days are no baseline — but by the floors.
      near(sub.weightedPerPct, 625_000, 'the separated rate');
      assert.strictEqual(sub.verdict, 'thin');
      assert.strictEqual(sub.thinReason, 'floor');
      assert.strictEqual(sub.intervals, 12);
      // The 12 shared windows are also opus's: summing the rows (25 + 12) would count them twice.
      const opus = body.models.find(m => m.model === 'opus-5')!;
      assert.strictEqual(opus.intervals + sub.intervals, 37, 'the rows overlap');
      assert.strictEqual(body.windows, 25, 'distinct windows, each counted once');
      near(sub.utilSum, 23.04, 'the points left after opus is priced out');
      assert.strictEqual(sub.days, 3);
      assert.strictEqual(sub.deviationPct, null);
      // And the joint fit reads the same truth, so the two agree.
      near(sub.fittedWeightedPerPct, 625_000, 'the subagent\'s fitted rate');
      assert.ok(Math.abs(sub.fitDeviationPct!) < 1e-6, `the two agree: ${sub.fitDeviationPct}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('a model with neither an owned window nor an identified fit gets no row', () => {
    const dir = fittedOnlyFixtureDir({ rare: true });
    try {
      const body = bodyFor(dir, FITTED_END + MIN);
      const names = body.models.map(m => m.model);
      assert.ok(!names.includes('sonnet-5'),
        'two mixed windows is under every floor — there is nothing to say: ' + JSON.stringify(names));
      // Ordered by the separated utilSum, which now credits the subagent's own points.
      assert.deepStrictEqual(names, ['haiku-4-5', 'opus-5'], 'and the other two are unaffected');
      // The rare model's own spend is in the design, so it does not distort the
      // two rows that survive: both rates are still the generated truth.
      near(body.models.find(m => m.model === 'opus-5')!.fittedWeightedPerPct, 2_500_000, 'the driver\'s fitted rate');
      near(body.models.find(m => m.model === 'haiku-4-5')!.fittedWeightedPerPct, 625_000, 'the subagent\'s fitted rate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('rows stay ordered by evidence, which is now the separated utilSum', () => {
    const dir = fittedOnlyFixtureDir();
    try {
      const body = bodyFor(dir, FITTED_END + MIN);
      // Owning no window no longer sorts a model last: the subagent's residual
      // (23.04 points) outweighs the driver's (20.0), so evidence puts it first.
      // Both rows have evidence; the order is the sort key, not the name.
      assert.deepStrictEqual(body.models.map(m => m.model), ['haiku-4-5', 'opus-5']);
      assert.ok(body.models[0].utilSum > body.models[1].utilSum, 'descending by utilSum');
      assert.ok(body.models[1].utilSum > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('fitDeviationPct is signed, is null rather than infinite, and never moves the verdict', () => {
    assert.strictEqual(fitDeviation(300_000, 200_000), 50, 'fitted above pooled is positive');
    assert.strictEqual(fitDeviation(100_000, 200_000), -50, 'fitted below pooled is negative');
    assert.strictEqual(fitDeviation(200_000, 200_000), 0);
    assert.strictEqual(fitDeviation(null, 200_000), null, 'no fitted rate is no comparison');
    assert.strictEqual(fitDeviation(300_000, null), null, 'and neither is no pooled rate');
    assert.strictEqual(fitDeviation(300_000, 0), null, 'a percentage against zero is not Infinity');
    assert.strictEqual(fitDeviation(300_000, -1), null);

    const dir = fittedOnlyFixtureDir();
    try {
      const body = bodyFor(dir, FITTED_END + MIN);
      const driver = body.models.find(m => m.model === 'opus-5')!;
      // The subagent's spend is over a third of the points here, but its band
      // is measured at ~0 on this exact fixture, so the separated figure is
      // published and the two estimators agree on the generated truth.
      near(driver.weightedPerPct, 2_500_000, 'the driver\'s separated rate');
      near(driver.fittedWeightedPerPct, 2_500_000, 'the driver\'s fitted rate');
      assert.ok(Math.abs(driver.fitDeviationPct!) < 1e-6, `the two agree: ${driver.fitDeviationPct}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // A withheld figure: the rare model has no horizon rate and ~1.8% of the
    // tokens, so the driver's span is `unpriced` and there is nothing to compare
    // the fit to — null, not a deviation against a withheld figure.
    const rare = fittedOnlyFixtureDir({ rare: true });
    try {
      const driver = bodyFor(rare, FITTED_END + MIN).models.find(m => m.model === 'opus-5')!;
      assert.strictEqual(driver.weightedPerPct, null);
      assert.strictEqual(driver.thinReason, 'unpriced');
      near(driver.fittedWeightedPerPct, 2_500_000, 'the driver\'s fitted rate');
      assert.strictEqual(driver.fitDeviationPct, null);
    } finally {
      fs.rmSync(rare, { recursive: true, force: true });
    }

    // A single model has no one to price out, so the separated rate is rated and
    // both estimators see the same generated truth: they agree exactly.
    const solo = fixtureDir();
    try {
      const row = bodyFor(solo, FIXTURE_END + MIN).models[0];
      near(row.weightedPerPct, 900_000, 'the separated rate');
      near(row.fittedWeightedPerPct, 900_000, 'the fitted rate');
      assert.ok(Math.abs(row.fitDeviationPct!) < 1e-6, `the two agree: ${row.fitDeviationPct}`);
      assert.strictEqual(row.verdict, 'thin', 'no baseline yet — the fitted rate cannot change that');
    } finally {
      fs.rmSync(solo, { recursive: true, force: true });
    }
  }));

  check(test('a ledger with counts: no field without a reader reaches the body, and the counts leave the single ratio alone', () => {
    const dir = countedFixtureDir();
    try {
      const nowMs = COUNTED_END + MIN;
      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      assert.strictEqual(body.models.length, 1, JSON.stringify(body.models));
      const row = body.models[0];
      // This fixture fits the two-term split, so all but `baselineRawPerPct` (no baseline here, so null) had a value while on the contract (#861).
      for (const name of ['pctPerMWeighted', 'pctPerRequest', 'splitVerdict', 'fitVerdict', 'baselineRawPerPct']) {
        assert.ok(!(name in row), `the row still sends ${name}`);
      }
      assert.ok(!('fitVerdict' in row.weekly), 'the weekly part still sends fitVerdict');

      // The pooled ratio takes no notice of the counts: 50M weighted over ~16.25 points is ~3.1M per point, against the token-only 10M.
      assert.strictEqual(row.intervals, 25);
      assert.strictEqual(row.days, 2, 'two dates, or the pooled rate is refused for span');
      // Non-null first: `null < 4_000_000` is true, so the bound below would
      // pass on an unfitted rate and assert nothing at all.
      assert.ok(row.weightedPerPct !== null, 'the pooled rate has to be fitted to be bounded');
      assert.ok(row.weightedPerPct < 4_000_000, `pooled was ${row.weightedPerPct}`);
      assert.strictEqual(row.verdict, 'thin', 'no baseline yet');
      assert.strictEqual(row.baselineDays, 0, 'nothing in the baseline window at all');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('the coverage counters are present and zeroed on an empty body', () => {
    // The response type is the source of truth: `coverage` is never absent, so
    // the card needs no null check for a state that cannot happen. A zero here
    // is a measured zero — these are counters, not fits.
    const zeroed = {
      movedPct: 0, pricedPct: 0, mixedPct: 0, externalPct: 0,
      preLedgerPct: 0, missingPct: 0, partialPct: 0,
      recorderBreakHours: 0, startProvable: false
    };
    const off = shapeUsageRates({
      recording: false, samples: [], ledger: [], ledgerStartMs: null, nowMs: T0
    });
    assert.deepStrictEqual(off.coverage, zeroed, 'recording off');
    const missing = path.join(os.tmpdir(), 'rates-coverage-none-' + T0);
    const empty = shapeUsageRates({
      recording: true,
      samples: readRecentSamples(missing),
      ledger: readLedgerSince(0, missing),
      ledgerStartMs: ledgerStartMs(missing),
      nowMs: T0
    });
    assert.deepStrictEqual(empty.coverage, zeroed, 'recording on with nothing on disk');
  }));

  check(test('a fitted body\'s buckets sum to what moved, and priced matches its rows', () => {
    const dir = fixtureDir();
    try {
      const nowMs = T0 + 11 * MIN;
      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      const c = body.coverage;
      assert.strictEqual(
        c.pricedPct + c.mixedPct + c.externalPct + c.preLedgerPct + c.missingPct + c.partialPct,
        c.movedPct
      );
      // Ten intervals of 0.5 points, every one of them owned by `opus-5`.
      assert.strictEqual(c.movedPct, 5);
      assert.strictEqual(c.pricedPct, 5);
      assert.strictEqual(c.pricedPct, body.models[0].utilSum, 'priced is exactly the points behind the row');
      // `fixtureDir` writes its two dates as two blocks of abutting lines with
      // nothing between them, so the day boundary is itself a recorder break —
      // the one hole in the window, and the whole of the figure.
      assert.strictEqual(c.recorderBreakHours, (DAY - 5 * MIN) / 3_600_000,
        'the only hole is the fixture\'s own day boundary');
      assert.strictEqual(c.startProvable, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('coverage spans the baseline horizon, exactly like externalSharePct', () => {
    const dir = fixtureDir();
    try {
      // Five days on, so every interval is older than the 3-day current window
      // but well inside the 17-day baseline. Two disclosure figures on one card
      // must never quietly describe different windows.
      const nowMs = T0 + 11 * MIN + 5 * 86_400_000;
      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      assert.strictEqual(body.models[0].intervals, 0, 'nothing is in the current window');
      assert.strictEqual(body.coverage.movedPct, 5, 'but the disclosure still sees all of it');
      assert.strictEqual(body.coverage.pricedPct, 5);
      assert.strictEqual(body.externalSharePct, 0, 'the same horizon as the share beside it');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('an unprovable start puts the pre-ledger points into missing, and says so', () => {
    const dir = fixtureDir();
    try {
      // Past both of the fixture's UTC dates, so a ledger starting `now` leaves
      // every one of its ten intervals before that start. Stopping inside the
      // first date would split the fixture and test the bucketing on half of it.
      const nowMs = T0 + DAY + 11 * MIN;
      const samples = readRecentSamples(dir);
      // No ledger at all: every interval is uncovered, so the only thing that
      // decides `pre-ledger` vs `gap` is whether the start could be proven.
      const provable = shapeUsageRates({
        recording: true, samples, ledger: [], ledgerStartMs: nowMs, nowMs
      });
      assert.strictEqual(provable.coverage.preLedgerPct, 5);
      assert.strictEqual(provable.coverage.missingPct, 0);
      assert.strictEqual(provable.coverage.startProvable, true);

      const unprovable = shapeUsageRates({
        recording: true, samples, ledger: [], ledgerStartMs: null, nowMs
      });
      assert.strictEqual(unprovable.coverage.preLedgerPct, 0, 'nothing may be claimed as pre-ledger');
      assert.strictEqual(unprovable.coverage.missingPct, 5, 'it is absorbed by the conservative bucket');
      assert.strictEqual(unprovable.coverage.startProvable, false);
      assert.strictEqual(unprovable.coverage.movedPct, 5, 'and the denominator is unchanged either way');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('recording off → an honest empty body, no error flag', () => {
    const body = shapeUsageRates({
      recording: false, samples: [], ledger: [], ledgerStartMs: null, nowMs: T0
    });
    assert.strictEqual(body.recording, false);
    assert.deepStrictEqual(body.models, []);
    assert.strictEqual(body.externalSharePct, null);
    assert.strictEqual(body.error, undefined);
    assert.strictEqual(new Date(body.generatedAt).toISOString(), body.generatedAt);
  }));

  check(test('recording on with no files yet → the same empty body, still no error', () => {
    const missing = path.join(os.tmpdir(), 'rates-does-not-exist-' + T0);
    const body = shapeUsageRates({
      recording: true,
      samples: readRecentSamples(missing),
      ledger: readLedgerSince(0, missing),
      ledgerStartMs: ledgerStartMs(missing),
      nowMs: T0
    });
    assert.strictEqual(body.recording, true, 'the recorder is on — say so');
    assert.deepStrictEqual(body.models, []);
    assert.strictEqual(body.externalSharePct, null);
    assert.strictEqual(body.error, undefined, 'a missing ledger is an absence, not a failure');
  }));

  check(test('a fixture above the floors fits one row, with the exact pooled rate', () => {
    const dir = fixtureDir();
    try {
      const nowMs = FIXTURE_END + MIN;
      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      assert.strictEqual(body.models.length, 1, JSON.stringify(body.models));
      const row = body.models[0];
      assert.strictEqual(row.model, 'opus-5');
      assert.strictEqual(row.weightedPerPct, 900_000);
      assert.strictEqual(row.rawPerPct, 9_000_000);
      assert.strictEqual(row.intervals, 10);
      assert.strictEqual(row.utilSum, 5);
      assert.strictEqual(row.days, 2);
      assert.strictEqual(row.verdict, 'thin', 'no baseline mass yet — collecting, not concluding');
      assert.strictEqual(row.baselineWeightedPerPct, null);
      assert.strictEqual(row.baselineDays, 0);
      assert.strictEqual(row.deviationPct, null);
      // The back-compat guard: this fixture's ledger lines predate request
      // counts, so every number above is the one the single ratio always gave.
      assert.strictEqual(body.externalSharePct, 0, 'every point of movement is accounted for');
      assert.strictEqual(new Date(body.generatedAt).toISOString(), body.generatedAt);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('every row carries a daily strip over the horizon, its dates stated as they are', () => {
    const dir = fixtureDir();
    try {
      const nowMs = FIXTURE_END + MIN;
      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      const daily = body.models[0].daily;
      // 13 Aug 09:06 → 30 Aug 09:06 touches 18 UTC dates.
      assert.strictEqual(daily.length, 18, JSON.stringify(daily.map(d => d.date)));
      assert.strictEqual(daily[0].date, '2026-08-13');
      assert.strictEqual(daily[17].date, '2026-08-30');
      // The fixture's two dates: five intervals × 0.5 pts each — under the
      // 5-point floor, so thin, but the figure is the exact pooled rate.
      for (const date of ['2026-08-29', '2026-08-30']) {
        const cell = daily.find(d => d.date === date)!;
        assert.strictEqual(cell.state, 'thin', date);
        assert.strictEqual(cell.intervals, 5);
        assert.strictEqual(cell.utilSum, 2.5);
        assert.strictEqual(cell.weightedPerPct, 900_000);
        assert.strictEqual(cell.rawPerPct, 9_000_000);
        assert.strictEqual(cell.deviationPct, null, 'no baseline on this fixture');
      }
      // Before the first ledger line the days are pre-ledger, never "none".
      assert.strictEqual(daily.find(d => d.date === '2026-08-28')!.state, 'pre-ledger');
      assert.strictEqual(daily[0].state, 'pre-ledger');
      assert.ok(daily.every(d => d.state !== 'none'), 'the fixture leaves no recorded-but-empty date');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('rows are ordered by evidence, richest first', () => {
    const dir = fixtureDir();
    try {
      // A second model with one interval of its own, appended after the first.
      const nowMs = FIXTURE_END + 3 * MIN;
      fs.appendFileSync(path.join(dir, '.usage-history.jsonl'),
        JSON.stringify({ t: FIXTURE_END + MIN, utilization: 15.4, resetsAt: RESETS[1] }) + '\n', 'utf8');
      fs.appendFileSync(path.join(dir, LEDGER_FILE), JSON.stringify({
        t: FIXTURE_END + MIN, prevT: FIXTURE_END,
        tok: { 'fable-5': { in: 0, out: 0, cc: 0, cr: 1_000_000 } }
      }) + '\n', 'utf8');

      const body = shapeUsageRates({
        recording: true,
        samples: readRecentSamples(dir),
        ledger: readLedgerSince(nowMs - BASELINE_MS, dir),
        ledgerStartMs: ledgerStartMs(dir),
        nowMs
      });
      assert.deepStrictEqual(body.models.map(m => m.model), ['opus-5', 'fable-5']);
      assert.strictEqual(body.models[1].weightedPerPct, null, 'one interval is under the floor');
      assert.strictEqual(body.models[1].intervals, 1, 'but the evidence it has is still counted');
      assert.strictEqual(body.models[1].days, 1, 'and so is the single date behind it');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  // ── the weekly window (task-21) ──

  check(test('weeklyRecorded separates a record that predates the field from a still counter', () => {
    const old = fixtureDir();
    const still = fixtureDir({ stillWeek: true });
    try {
      const nowMs = FIXTURE_END + MIN;
      const before = bodyFor(old, nowMs);
      assert.strictEqual(before.weeklyRecorded, false, 'no line carries a weekly reading');
      assert.strictEqual(before.weeklyCoverage.movedPct, 0);
      assert.strictEqual(before.weeklyExternalSharePct, null);

      const flat = bodyFor(still, nowMs);
      assert.strictEqual(flat.weeklyRecorded, true, 'the readings are there — the counter is still');
      assert.strictEqual(flat.weeklyCoverage.movedPct, 0, 'a still counter yields no interval');
      assert.strictEqual(flat.models[0].weekly.verdict, 'thin');
      assert.strictEqual(flat.models[0].weekly.weightedPerPct, null);
      // These two states must not look alike in the body: one says "wait for the
      // counter", the other says "this record predates the widening".
      assert.notStrictEqual(before.weeklyRecorded, flat.weeklyRecorded);
    } finally {
      fs.rmSync(old, { recursive: true, force: true });
      fs.rmSync(still, { recursive: true, force: true });
    }
  }));

  check(test('a model priced only weekly gets a row, and sorts last', () => {
    const dir = weeklyOnlyFixtureDir();
    try {
      const body = bodyFor(dir, WEEKLY_END + MIN);
      assert.deepStrictEqual(body.models.map(m => m.model), ['opus-5', 'fable-5'],
        'sorting is on the 5-hour utilSum, so the weekly-only model is last');
      const row = body.models[1];
      // Every 5-hour figure is honestly absent: no point moved while it ran, so
      // the residual is zero and the figure is refused. Its 14 spending windows
      // still count as evidence — the separated counters are not owned-only.
      assert.strictEqual(row.weightedPerPct, null);
      assert.strictEqual(row.rawPerPct, null);
      assert.strictEqual(row.verdict, 'thin');
      assert.strictEqual(row.fittedWeightedPerPct, null);
      assert.strictEqual(row.intervals, 14);
      assert.strictEqual(row.utilSum, 0);
      // And the weekly half is the only thing the card can show for it.
      assert.strictEqual(row.weekly.verdict, 'fitted');
      assert.strictEqual(row.weekly.weightedPerPct, 100_000);
      assert.strictEqual(row.weekly.rawPerPct, 100_000);
      // One short of `2 * WEEKLY_TICKS`: the second date's first tick is the one
      // that closes the interval bridging the two blocks, and that interval is
      // `partial`. The collapse eats it — which is the behaviour, not a loss.
      assert.strictEqual(row.weekly.intervals, 2 * WEEKLY_TICKS - 1);
      assert.strictEqual(row.weekly.utilSum, 2 * WEEKLY_TICKS - 1);
      assert.strictEqual(row.weekly.days, 2);
      assert.strictEqual(body.weeklyRecorded, true);
      assert.ok(body.weeklyCoverage.partialPct > 0,
        'the interval bridging the two dates is the overnight case, priced by nobody');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('every row carries a weekly object, thin rather than absent', () => {
    const dir = fixtureDir();
    try {
      const body = bodyFor(dir, FIXTURE_END + MIN);
      assert.ok(body.models.length > 0);
      for (const row of body.models) {
        assert.ok('weekly' in row, `${row.model} has no weekly key at all`);
        assert.deepStrictEqual(row.weekly, {
          weightedPerPct: null, rawPerPct: null, fittedWeightedPerPct: null,
          verdict: 'thin', intervals: 0, utilSum: 0, days: 0
        }, 'a thin weekly reading is the shape, not an absent key');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  check(test('boost is present and zeroed on the not-recording body and on the fail-open body', () => {
    const off = shapeUsageRates({ recording: false, samples: [], ledger: [], ledgerStartMs: null, nowMs: T0 });
    const failed = emptyRates(T0, false, true);
    assert.strictEqual(failed.error, true);
    for (const [label, body] of [['recording off', off], ['fail-open', failed]] as const) {
      assert.strictEqual(body.boost.verdict, 'none', label);
      assert.deepStrictEqual(body.boost.hours, [], label);
      assert.strictEqual(body.boost.days, 0, label);
      assert.strictEqual(body.boost.weekend.verdict, 'none', label);
      assert.strictEqual(body.boost.weekend.controlDays, 0, label);
    }
  }));

  check(test('a recorded three-day 2x weekday step reaches the body as a boost, window echoed', () => {
    const body = bodyFor(boostFixtureDir(), BOOST_NOW);
    assert.strictEqual(body.boost.verdict, 'boost');
    assert.strictEqual(body.boost.model, 'opus-5');
    assert.strictEqual(body.boost.days, 3);
    assert.strictEqual(body.boost.since, '2026-09-23');
    assert.ok(Math.abs((body.boost.ratio ?? 0) - 2) < 0.02, `ratio ${body.boost.ratio}`);
    assert.ok(Math.abs((body.boost.rawRatio ?? 0) - 2) < 0.02, `rawRatio ${body.boost.rawRatio}`);
    assert.strictEqual(body.boost.peakStartHourEt, 8);
    assert.strictEqual(body.boost.peakEndHourEt, 14);
    assert.deepStrictEqual(body.boost.hours.map((h) => h.hour), [16]);
  }));

  check(await testAsync('a settings cache primed elsewhere does not leak into the harness server', async () => {
    // `pnpm test` runs every suite in one process; any earlier read from a cwd holding a settings file fills the module cache.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-rates-leak-'));
    fs.writeFileSync(path.join(other, SETTINGS_FILE), JSON.stringify({ recordUsageHistory: true }));
    const prev = process.cwd();
    const prevStateDir = process.env.DASHBOARD_STATE_DIR;
    process.chdir(other);
    process.env.DASHBOARD_STATE_DIR = other;
    try {
      assert.equal(getSettings().recordUsageHistory, true, 'primed');
    } finally {
      process.chdir(prev);
      if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    }
    // USAGE_ENV, because with SHOW_USAGE=false `recording` is false whatever the cache holds.
    await withServer(USAGE_ENV, async h => {
      const reply = await h.req('/api/usage/rates');
      assert.equal(reply.json?.recording, false, 'the harness home has no settings file, so recording is the default');
    });
  }));

  /* ---------------------------------------------- the sliced bootstrap on the route (#619) */

  check(await testAsync('GET /api/usage/rates matches shapeUsageRates on the same files', async () => {
    const dir = liveFixtureDir(4, 30);
    await withStateDir(dir, async h => {
      resetSeparationMemo();
      const reply = await h.req('/api/usage/rates');
      assert.equal(reply.status, 200);
      const direct = bodyFor(dir, Date.now());
      assert.ok((direct.models as unknown[]).length > 0, 'the fixture must price something, or this compares two empty bodies');
      assert.deepStrictEqual(sansClock(reply.json), sansClock(direct));
    });
  }));

  check(await testAsync('GET /api/usage/rates with SHOW_USAGE=false: the empty body, though the setting is On and there is a ledger to fit (#951)', async () => {
    await withStateDir(liveFixtureDir(4, 30), async h => {
      const { json } = await h.req('/api/usage/rates');
      assert.deepStrictEqual(sansClock(json), sansClock({ ...emptyRates(Date.now(), false), usageOff: true }));
    }, ENV);
  }));

  check(await testAsync('GET /api/usage/rates: a second account with the same models is not judged on the first one\'s error bands', async () => {
    const [fresh, known] = [liveFixtureDir(2, 30), liveFixtureDir(4, 30)];
    resetSeparationMemo();
    const direct = sansClock(bodyFor(known, Date.now()));
    resetSeparationMemo();
    await withStateDir(known, async h => {
      // The route's own reader on each account's folder, which is what `?account=` turns into.
      const server = http.createServer((req, res) => void serveUsageRates(h.cfg, res, req.url === '/fresh' ? fresh : known));
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        assert.equal((await fetch(`${base}/fresh`)).status, 200);
        assert.deepStrictEqual(sansClock(await (await fetch(`${base}/known`)).json()), direct);
      } finally {
        await new Promise(done => server.close(done));
      }
    });
  }));

  check(await testAsync('two concurrent GET /api/usage/rates answer equal bodies', async () => {
    const dir = liveFixtureDir(4, 30);
    await withStateDir(dir, async h => {
      resetSeparationMemo();
      const [a, b] = await Promise.all([h.req('/api/usage/rates'), h.req('/api/usage/rates')]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.deepStrictEqual(sansClock(a.json), sansClock(b.json));
    });
  }));

  check(await testAsync('the loop stays free during a cold bootstrap', async () => {
    const dir = liveFixtureDir();
    await withStateDir(dir, async h => {
      resetSeparationMemo();
      let last = performance.now();
      let worst = 0;
      const ticker = setInterval(() => {
        const t = performance.now();
        worst = Math.max(worst, t - last);
        last = t;
      }, 5);
      try {
        const reply = await h.req('/api/usage/rates');
        assert.equal(reply.status, 200);
      } finally {
        clearInterval(ticker);
      }
      assert.ok(worst < 100, `the longest gap between 5 ms ticks was ${worst.toFixed(0)} ms`);
    });
  }));

  check(await testAsync('GET /api/usage/rates is routed and answers JSON', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/usage/rates');
      assert.equal(reply.status, 200);
      // The harness only fills `json` when the body parsed as JSON, which is
      // the reachable proxy for the content type here.
      assert.ok(reply.json, 'the body must be JSON: ' + reply.raw.slice(0, 80));
      assert.equal(reply.json?.recording, false, 'recording is off in the harness env');
      assert.deepStrictEqual(reply.json?.models, []);
      assert.equal(reply.json?.externalSharePct, null);
      assert.equal(reply.json?.error, undefined);
    });
  }));

  check(await testAsync('a near-miss path is not the rates endpoint', async () => {
    await withServer(ENV, async h => {
      // An unmatched /api path is the router's 404 JSON: `/api/usage/ratesx` must never answer a rates payload.
      const reply = await h.req('/api/usage/ratesx');
      assert.equal(reply.status, 404);
      assert.deepStrictEqual(reply.json, { error: 'not found' });
    });
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
