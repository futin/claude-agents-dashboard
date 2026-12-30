import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  emptyState,
  classifyInterval,
  provableIdleSpan,
  isoWeekKey,
  accumulate,
  deriveProfile,
  MAX_ATTRIBUTABLE_MS,
  TRUST_FLOOR_MIN,
  EWMA_ALPHA,
  shouldWrite,
  appendSample,
  readRecentSamples,
  readSamplesSince,
  rotateIfNeeded,
  loadProfileState,
  saveProfileState,
  HISTORY_FILE,
  PROFILE_FILE,
  HEARTBEAT_MS,
  MAX_HISTORY_BYTES,
  recordTick,
  observedActiveMs,
  resetRecorder,
  createRecorder
} from '../../server/lib/usage-history.js';
import type { UsageSample } from '../../server/lib/usage-history.js';
import { HOURS_PER_WEEK } from '../../server/lib/usage-forecast.js';
import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Run `fn` with `DASHBOARD_STATE_DIR` set to `value` (deleted when undefined), restoring the caller's value after (#407). */
function withStateDir(value: string | undefined, fn: () => void): void {
  const prev = process.env.DASHBOARD_STATE_DIR;
  try {
    if (value === undefined) delete process.env.DASHBOARD_STATE_DIR;
    else process.env.DASHBOARD_STATE_DIR = value;
    fn();
  } finally {
    if (prev === undefined) delete process.env.DASHBOARD_STATE_DIR;
    else process.env.DASHBOARD_STATE_DIR = prev;
  }
}

const H = 3_600_000;
const MIN = 60_000;
const R1 = '2026-08-28T23:00:00.000Z';
const R2 = '2026-08-29T04:00:00.000Z';
const MON_09 = Date.parse('2026-08-31T09:00:00Z'); // hourOfWeek 33
const FRI_22 = Date.parse('2026-08-28T22:00:00Z'); // hourOfWeek 142
const MON_00 = Date.parse('2026-08-31T00:00:00Z'); // hourOfWeek 24
const SUN_21 = Date.parse('2026-08-30T21:00:00Z'); // hourOfWeek 21, the ISO week before

const iso = (ms: number) => new Date(ms).toISOString();

const s = (t: number, utilization: number, resetsAt: string | null = R1): UsageSample =>
  ({ t, utilization, resetsAt });

/** The weekly window's two stamps, a nominal week apart. */
const W1 = '2026-08-31T07:59:59.840279+00:00';
const W2 = '2026-09-07T07:59:59.840279+00:00';

/** A widened sample: the same 5-hour reading, plus a weekly one. */
const sw = (
  t: number, utilization: number, weekUtil: number,
  weekResets: string | null = W1, resetsAt: string | null = R1
): UsageSample => ({ t, utilization, resetsAt, week: { utilization: weekUtil, resetsAt: weekResets } });

export function run(): number {
  console.log('\n=== usage-history.ts ===\n');
  let p = 0, f = 0;

  // ── classifyInterval: one test per row of the table ──

  if (test('classify: flat over a minute → idle', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(MIN, 40)), 'idle');
  })) p++; else f++;

  if (test('classify: flat over eight hours → still idle (the sleep case)', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(8 * H, 40)), 'idle');
  })) p++; else f++;

  if (test('classify: rose within the attributable window → active', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(MIN, 42)), 'active');
  })) p++; else f++;

  if (test('classify: rose across a long gap → ambiguous', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(4 * H, 55)), 'ambiguous');
  })) p++; else f++;

  if (test('classify: rose exactly at the threshold is still attributable', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(MAX_ATTRIBUTABLE_MS, 42)), 'active');
  })) p++; else f++;

  if (test('classify: a changed resetsAt is reset, even with identical utilization', () => {
    assert.strictEqual(classifyInterval(s(0, 40, R1), s(8 * H, 40, R2)), 'reset');
  })) p++; else f++;

  if (test('classify: a fallen utilization is reset', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(MIN, 10)), 'reset');
  })) p++; else f++;

  if (test('classify: sub-epsilon movement is not a rise', () => {
    assert.strictEqual(classifyInterval(s(0, 40), s(MIN, 40.3)), 'idle');
  })) p++; else f++;

  // Four consecutive *real* fetches of one unchanged 5-hour window, straight out
  // of .usage-history.jsonl. The endpoint recomputes resetsAt per request, so
  // string equality would call every one of these a reset and the profile would
  // never learn a minute. This is the case that caught it.
  const JITTER = [
    '2026-08-25T21:19:59.657311+00:00',
    '2026-08-25T21:20:00.387292+00:00',
    '2026-08-25T21:20:00.404859+00:00',
    '2026-08-25T21:20:00.508567+00:00'
  ];

  if (test('classify: sub-second resetsAt jitter is the same window, not a reset', () => {
    for (let i = 1; i < JITTER.length; i++) {
      assert.strictEqual(
        classifyInterval(s(0, 40, JITTER[i - 1]), s(MIN, 40, JITTER[i])), 'idle',
        'jitter pair ' + i
      );
    }
    // Across the whole set, not just neighbours.
    assert.strictEqual(classifyInterval(s(0, 40, JITTER[0]), s(MIN, 41, JITTER[3])), 'active');
  })) p++; else f++;

  if (test('MUTATION GUARD: the jitter tolerance does not swallow a real window change', () => {
    // R1 → R2 is five hours: a genuinely new 5h window. Widen the tolerance far
    // enough to cover that and this fails.
    assert.strictEqual(classifyInterval(s(0, 40, R1), s(MIN, 40, R2)), 'reset');
    // And an unscoped ⇄ scoped transition is a real change too, not jitter.
    assert.strictEqual(classifyInterval(s(0, 40, null), s(MIN, 40, R1)), 'reset');
  })) p++; else f++;

  // ── accumulate ──

  if (test('accumulate: an idle hour credits observed minutes and zero active', () => {
    const st = accumulate(emptyState(), s(MON_09, 40), s(MON_09 + H, 40), 0);
    assert.strictEqual(st.buckets[33].observedMin, 60);
    assert.strictEqual(st.buckets[33].activeMin, 0);
    assert.strictEqual(st.buckets[33].lifetimeObservedMin, 60);
  })) p++; else f++;

  if (test('accumulate: an active minute credits both counters', () => {
    const st = accumulate(emptyState(), s(MON_09, 40), s(MON_09 + MIN, 41), 0);
    assert.strictEqual(st.buckets[33].observedMin, 1);
    assert.strictEqual(st.buckets[33].activeMin, 1);
  })) p++; else f++;

  if (test('accumulate: an overnight idle interval teaches every hour it spans', () => {
    // Fri 22:00 → Sat 06:00. Friday is day 5, so 22:00→142 and 23:00→143;
    // Saturday is day 6, so 00:00→144 through 05:00→149. Eight buckets.
    const st = accumulate(emptyState(), s(FRI_22, 40), s(FRI_22 + 8 * H, 40), 0);
    for (const hw of [142, 143, 144, 145, 146, 147, 148, 149]) {
      assert.strictEqual(st.buckets[hw].observedMin, 60, 'bucket ' + hw);
      assert.strictEqual(st.buckets[hw].activeMin, 0, 'bucket ' + hw);
    }
  })) p++; else f++;

  if (test('accumulate: a week-boundary interval stamps each side with its own week', () => {
    // Sun 23:30 → Mon 00:30 local. Sunday is day 0 → bucket 23; Monday → bucket 24.
    // One week key per interval would file Sunday's minutes into the new week.
    const SUN_2330 = Date.parse('2026-08-30T23:30:00Z');
    const st = accumulate(emptyState(), s(SUN_2330, 40), s(SUN_2330 + H, 40), 0);
    assert.strictEqual(st.buckets[23].observedMin, 30);
    assert.strictEqual(st.buckets[24].observedMin, 30);
    assert.notStrictEqual(st.buckets[23].weekStamp, st.buckets[24].weekStamp);
  })) p++; else f++;

  if (test('MUTATION GUARD: an ambiguous interval leaves every counter untouched', () => {
    const st = accumulate(emptyState(), s(MON_09, 40), s(MON_09 + 4 * H, 55), 0);
    const touched = st.buckets.filter((b) => b.observedMin !== 0 || b.activeMin !== 0);
    assert.strictEqual(touched.length, 0);
  })) p++; else f++;

  if (test('MUTATION GUARD: a reset interval leaves every counter untouched', () => {
    // Identical utilization, so only the resetsAt comparison can reject this.
    // Delete that comparison and this test must fail.
    const st = accumulate(emptyState(), s(MON_09, 40, R1), s(MON_09 + 4 * H, 40, R2), 0);
    const touched = st.buckets.filter((b) => b.observedMin !== 0 || b.activeMin !== 0);
    assert.strictEqual(touched.length, 0);
  })) p++; else f++;


  // ── provableIdleSpan: the sub-span of a window change that is still evidence ──

  if (test('provable: sleep ending with no window open credits from the old expiry', () => {
    // Window expires 3h in, machine wakes 9h in with nothing open. Nothing can
    // have been spent after the expiry, so those six hours are measured idleness.
    const a = s(MON_00, 46, iso(MON_00 + 3 * H));
    const b = s(MON_00 + 9 * H, 0, null);
    assert.deepStrictEqual(provableIdleSpan(a, b), [MON_00 + 3 * H, MON_00 + 9 * H]);
  })) p++; else f++;

  if (test('provable: sleep ending with a fresh window open stops at its derived start', () => {
    // The 8/27 shape. b's window resets 11h in, so it opened 6h in; activity
    // happened somewhere after that and cannot be placed, but 2h→6h is clean.
    const a = s(MON_00, 0, iso(MON_00 + 2 * H));
    const b = s(MON_00 + 7 * H, 16, iso(MON_00 + 11 * H));
    assert.deepStrictEqual(provableIdleSpan(a, b), [MON_00 + 2 * H, MON_00 + 6 * H]);
  })) p++; else f++;

  if (test('provable: a window reading 0% still bounds the span at its derived start', () => {
    // A window that reads 0 has still been *opened* — the moment is bounded, not
    // known — so the derived start is the end of what is provable, not b.t.
    const a = s(MON_00, 46, iso(MON_00 + 3 * H));
    const b = s(MON_00 + 9 * H, 0, iso(MON_00 + 13 * H));
    assert.deepStrictEqual(provableIdleSpan(a, b), [MON_00 + 3 * H, MON_00 + 8 * H]);
  })) p++; else f++;

  if (test('provable: no window before, one after — the sample itself is the start', () => {
    const a = s(MON_00, 0, null);
    const b = s(MON_00 + 9 * H, 5, iso(MON_00 + 13 * H));
    assert.deepStrictEqual(provableIdleSpan(a, b), [MON_00, MON_00 + 8 * H]);
  })) p++; else f++;

  if (test('provable: a short rollover during active use still yields its real minute', () => {
    // The window expired 30s in and nothing had reopened by +90s. One minute of
    // genuine idleness, and self-limiting: a prompt reopen credits almost nothing.
    const a = s(MON_00, 96, iso(MON_00 + 30_000));
    const b = s(MON_00 + 90_000, 0, null);
    assert.deepStrictEqual(provableIdleSpan(a, b), [MON_00 + 30_000, MON_00 + 90_000]);
  })) p++; else f++;

  if (test('MUTATION GUARD: a same-window pair is never the helper’s business', () => {
    // Two unscoped samples are the *same* window — no window — so classifyInterval
    // already calls this idle and credits the whole span. Delete the sameWindow
    // early return and the helper starts claiming it a second time.
    assert.strictEqual(provableIdleSpan(s(MON_00, 0, null), s(MON_00 + 9 * H, 0, null)), null);
  })) p++; else f++;

  if (test('MUTATION GUARD: a sample claiming spend with no window open proves nothing', () => {
    // resetsAt null means no window exists, so a non-zero utilization is
    // self-contradictory. Drop either check and a contradiction becomes evidence.
    assert.strictEqual(provableIdleSpan(s(MON_00, 40, null), s(MON_00 + 9 * H, 5, iso(MON_00 + 13 * H))), null);
    assert.strictEqual(provableIdleSpan(s(MON_00, 46, iso(MON_00 + 3 * H)), s(MON_00 + 9 * H, 12, null)), null);
  })) p++; else f++;

  if (test('MUTATION GUARD: an expiry later than b.t yields no negative-length span', () => {
    // Clock skew, or a sleep shorter than the window. Remove the hi > lo clamp
    // and this returns a backwards span that accumulate would loop on forever.
    assert.strictEqual(provableIdleSpan(s(MON_00, 46, iso(MON_00 + 10 * H)), s(MON_00 + 9 * H, 0, null)), null);
  })) p++; else f++;

  if (test('MUTATION GUARD: overlapping stamps yield nothing rather than a gap', () => {
    // b's window is derived to have opened 4h in, before a's expired at 6h — so
    // there is no moment with no window open. Same clamp, the other direction.
    assert.strictEqual(provableIdleSpan(s(MON_00, 46, iso(MON_00 + 6 * H)), s(MON_00 + 9 * H, 5, iso(MON_00 + 9 * H))), null);
  })) p++; else f++;

  if (test('MUTATION GUARD: an unparseable stamp on either side yields null, not NaN', () => {
    assert.strictEqual(provableIdleSpan(s(MON_00, 46, 'not-a-date'), s(MON_00 + 9 * H, 0, null)), null);
    assert.strictEqual(provableIdleSpan(s(MON_00, 46, iso(MON_00 + 3 * H)), s(MON_00 + 9 * H, 0, 'nope')), null);
  })) p++; else f++;

  if (test('MUTATION GUARD: the derived start is a whole window before the reset', () => {
    // Drop the - WINDOW_MS and the derived start becomes b's *expiry*, crediting
    // five hours in which the new window was demonstrably open.
    const span = provableIdleSpan(s(MON_00, 0, iso(MON_00 + 2 * H)), s(MON_00 + 7 * H, 16, iso(MON_00 + 11 * H)));
    assert.strictEqual(span![1] - Date.parse(iso(MON_00 + 11 * H)), -5 * H);
  })) p++; else f++;

  // ── accumulate: crediting the recovered sub-span ──

  if (test('accumulate: a recovered sleep credits its hours and leaves the rest alone', () => {
    // Mon 00:00 → 09:00, window expiring at 03:00. Buckets 27–32 are 03:00–09:00.
    const st = accumulate(emptyState(), s(MON_00, 46, iso(MON_00 + 3 * H)), s(MON_00 + 9 * H, 0, null), 0);
    for (const hw of [27, 28, 29, 30, 31, 32]) {
      assert.strictEqual(st.buckets[hw].observedMin, 60, 'bucket ' + hw);
      assert.strictEqual(st.buckets[hw].activeMin, 0, 'bucket ' + hw);
      assert.strictEqual(st.buckets[hw].lifetimeObservedMin, 60, 'bucket ' + hw);
    }
    // The pre-expiry hours stay discarded: tokens could have been spent there.
    for (const hw of [24, 25, 26]) {
      assert.strictEqual(st.buckets[hw].observedMin, 0, 'bucket ' + hw);
      assert.strictEqual(st.buckets[hw].lifetimeObservedMin, 0, 'bucket ' + hw);
    }
  })) p++; else f++;

  if (test('accumulate: a recovered span crossing a week boundary stamps each side separately', () => {
    // Sun 21:00 → Mon 03:00, window expiring at 22:00. Credit is 22:00–03:00:
    // buckets 22, 23 on Sunday and 24, 25, 26 on Monday, two ISO weeks.
    const st = accumulate(emptyState(), s(SUN_21, 46, iso(SUN_21 + H)), s(SUN_21 + 6 * H, 0, null), 0);
    for (const hw of [22, 23, 24, 25, 26]) {
      assert.strictEqual(st.buckets[hw].observedMin, 60, 'bucket ' + hw);
    }
    assert.strictEqual(st.buckets[21].observedMin, 0, 'the pre-expiry hour stays discarded');
    assert.notStrictEqual(st.buckets[23].weekStamp, st.buckets[24].weekStamp);
  })) p++; else f++;

  if (test('MUTATION GUARD: an unprovable window change still touches nothing', () => {
    // Utilization dropped and no window is open at b, so b contradicts itself.
    // The state must come back untouched — and identical, not merely equal.
    const before = emptyState();
    const st = accumulate(before, s(MON_00, 46, iso(MON_00 + 3 * H)), s(MON_00 + 9 * H, 12, null), 0);
    assert.deepStrictEqual(st, before);
    assert.strictEqual(st.buckets.some((b) => Number.isNaN(b.observedMin)), false);
  })) p++; else f++;

  // ── week rollover ──

  // A rising interval only counts as `active` when it is within
  // MAX_ATTRIBUTABLE_MS, so an active stretch must be fed one minute at a time.
  // Ten active minutes and no idle ones gives that week a ratio of exactly 1.0.
  function activeMinutes(st: ReturnType<typeof emptyState>, startMs: number, mins: number) {
    let cur = st;
    for (let i = 0; i < mins; i++) {
      cur = accumulate(cur, s(startMs + i * MIN, 40 + i), s(startMs + (i + 1) * MIN, 41 + i), 0);
    }
    return cur;
  }

  /** 30 active minutes then 30 idle ones in bucket 33 — that week's ratio is 0.5. */
  function halfActiveWeek(st: ReturnType<typeof emptyState>, mondayNine: number) {
    const active = activeMinutes(st, mondayNine, 30);
    return accumulate(active, s(mondayNine + 30 * MIN, 70), s(mondayNine + 60 * MIN, 70), 0);
  }

  if (test('isoWeekKey: same week for two days in it, different across the boundary', () => {
    const mon = Date.parse('2026-08-31T12:00:00Z');
    const tue = Date.parse('2026-09-01T12:00:00Z');
    const prevWeek = Date.parse('2026-08-26T12:00:00Z');
    assert.strictEqual(isoWeekKey(mon, 0), isoWeekKey(tue, 0));
    assert.notStrictEqual(isoWeekKey(mon, 0), isoWeekKey(prevWeek, 0));
  })) p++; else f++;

  if (test('isoWeekKey: the year-end week is one week (2026-W53 reaches into January)', () => {
    // 2026-12-28 is a Monday, 2027-01-01 a Friday — the same ISO week, the exact
    // boundary naive day-of-year arithmetic breaks. 2027-01-04 starts W01.
    assert.strictEqual(
      isoWeekKey(Date.parse('2026-12-28T12:00:00Z'), 0),
      isoWeekKey(Date.parse('2027-01-01T12:00:00Z'), 0)
    );
    assert.notStrictEqual(
      isoWeekKey(Date.parse('2027-01-01T12:00:00Z'), 0),
      isoWeekKey(Date.parse('2027-01-04T12:00:00Z'), 0)
    );
  })) p++; else f++;

  if (test('week rollover: the first fold seeds the weight with the raw ratio', () => {
    // Week 1: 30 active of 60 observed in bucket 33 → ratio 0.5.
    let st = halfActiveWeek(emptyState(), MON_09);
    assert.strictEqual(st.buckets[33].weight, null, 'not folded until the week turns');
    // A sample in the next week triggers the fold.
    const next = MON_09 + 7 * 24 * H;
    st = accumulate(st, s(next, 40), s(next + MIN, 40), 0);
    assert.ok(Math.abs((st.buckets[33].weight ?? -1) - 0.5) < 1e-9,
      'expected 0.5, got ' + st.buckets[33].weight);
  })) p++; else f++;

  if (test('week rollover: a second fold applies the EWMA rather than replacing', () => {
    // Week 1 ratio 0.5, week 2 ratio 1.0 → 0.7·0.5 + 0.3·1.0 = 0.65.
    let st = halfActiveWeek(emptyState(), MON_09);
    const w2 = MON_09 + 7 * 24 * H;
    st = activeMinutes(st, w2, 10); // all active, no idle minutes → ratio 1.0
    const w3 = MON_09 + 14 * 24 * H;
    st = accumulate(st, s(w3, 40), s(w3 + MIN, 40), 0);
    const expected = (1 - EWMA_ALPHA) * 0.5 + EWMA_ALPHA * 1;
    assert.ok(Math.abs((st.buckets[33].weight ?? -1) - expected) < 1e-9,
      'expected ' + expected + ', got ' + st.buckets[33].weight);
  })) p++; else f++;

  if (test('quiet weeks decay a bucket rather than freezing it', () => {
    // Week 1: bucket 33 active for ten minutes → that week's ratio is 1.0.
    let st = activeMinutes(emptyState(), MON_09, 10);
    // Weeks 2 and 3: we were recording — a different hour saw traffic — but
    // bucket 33 was idle. Monday 12:00 is hourOfWeek 36.
    const MON_12 = MON_09 + 3 * H;
    for (const wk of [1, 2]) {
      const t = MON_12 + wk * 7 * 24 * H;
      st = accumulate(st, s(t, 40), s(t + MIN, 41), 0);
    }
    // Week 4 touches bucket 33 again, folding week 1 and then ageing it by the
    // two observed weeks it sat out. Thirty idle minutes accumulate for week 4.
    const w4 = MON_09 + 3 * 7 * 24 * H;
    st = accumulate(st, s(w4, 40), s(w4 + 30 * MIN, 40), 0);
    // Week 5 folds week 4's ratio of 0.
    const w5 = MON_09 + 4 * 7 * 24 * H;
    st = accumulate(st, s(w5, 40), s(w5 + MIN, 40), 0);
    const afterW4Fold = 1 * Math.pow(1 - EWMA_ALPHA, 2);          // 0.49
    const expected = (1 - EWMA_ALPHA) * afterW4Fold + EWMA_ALPHA * 0; // 0.343
    assert.ok(Math.abs((st.buckets[33].weight ?? -1) - expected) < 1e-9,
      'expected ' + expected + ', got ' + st.buckets[33].weight);
  })) p++; else f++;

  if (test('MUTATION GUARD: unobserved weeks do not decay (downtime is not idleness)', () => {
    // Week 1 active, nothing recorded anywhere for three weeks, then active again.
    // k must be 0 both times, so two ratio-1.0 folds leave the weight at 1.0.
    // Delete the "only observed weeks count" rule and this lands at 0.643 — the
    // seed decays to 0.49 (1 × 0.7²) before the week-4 ratio-1.0 fold — not 1.
    let st = activeMinutes(emptyState(), MON_09, 10);
    const w4 = MON_09 + 3 * 7 * 24 * H;
    st = activeMinutes(st, w4, 10);
    const w5 = MON_09 + 4 * 7 * 24 * H;
    st = accumulate(st, s(w5, 40), s(w5 + MIN, 40), 0);
    assert.ok(Math.abs((st.buckets[33].weight ?? -1) - 1) < 1e-9,
      'downtime must not decay; expected 1, got ' + st.buckets[33].weight);
  })) p++; else f++;

  if (test('observedWeeks is pruned and never grows without bound', () => {
    let st = emptyState();
    for (let wk = 0; wk < 40; wk++) {
      const t = MON_09 + wk * 7 * 24 * H;
      st = accumulate(st, s(t, 40), s(t + MIN, 41), 0);
    }
    assert.ok(st.observedWeeks.length <= 26,
      'expected <= 26 retained weeks, got ' + st.observedWeeks.length);
  })) p++; else f++;

  if (test('week rollover: two samples in the same week do not fold twice', () => {
    let st = accumulate(emptyState(), s(MON_09, 40), s(MON_09 + 30 * MIN, 40), 0);
    st = accumulate(st, s(MON_09 + 30 * MIN, 40), s(MON_09 + 60 * MIN, 40), 0);
    assert.strictEqual(st.buckets[33].weight, null);
    assert.strictEqual(st.buckets[33].observedMin, 60, 'accumulators must not reset mid-week');
  })) p++; else f++;

  // ── deriveProfile ──

  if (test('deriveProfile: a bucket under the trust floor reports no weight', () => {
    const st = accumulate(emptyState(), s(MON_09, 40), s(MON_09 + 30 * MIN, 40), 0);
    const next = MON_09 + 7 * 24 * H;
    const folded = accumulate(st, s(next, 40), s(next + MIN, 40), 0);
    // 30 lifetime observed minutes < TRUST_FLOOR_MIN, so untrusted despite a fold.
    assert.ok(TRUST_FLOOR_MIN > 30);
    assert.strictEqual(deriveProfile(folded).weights[33], null);
  })) p++; else f++;

  if (test('deriveProfile: globalMean is 1 when nothing is trusted yet', () => {
    const dp = deriveProfile(emptyState());
    assert.strictEqual(dp.trustedCount, 0);
    assert.strictEqual(dp.globalMean, 1);
  })) p++; else f++;

  if (test('deriveProfile: globalMean averages only the trusted buckets', () => {
    const st = emptyState();
    st.buckets[33] = { weight: 0.8, weekStamp: 'x', observedMin: 0, activeMin: 0, lifetimeObservedMin: 600 };
    st.buckets[34] = { weight: 0.2, weekStamp: 'x', observedMin: 0, activeMin: 0, lifetimeObservedMin: 600 };
    st.buckets[35] = { weight: 0.9, weekStamp: 'x', observedMin: 0, activeMin: 0, lifetimeObservedMin: 10 };
    const dp = deriveProfile(st);
    assert.strictEqual(dp.trustedCount, 2);
    assert.ok(Math.abs(dp.globalMean - 0.5) < 1e-9, 'expected 0.5, got ' + dp.globalMean);
    assert.strictEqual(dp.weights[35], null, 'the thin bucket must not be trusted');
  })) p++; else f++;

  if (test('deriveProfile: always returns 168 weights', () => {
    assert.strictEqual(deriveProfile(emptyState()).weights.length, HOURS_PER_WEEK);
  })) p++; else f++;

  // ── I/O shell (tmpdir-backed) ──

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-history-'));

  if (test('shouldWrite: the first sample always writes', () => {
    assert.strictEqual(shouldWrite(null, s(0, 40)), true);
  })) p++; else f++;

  if (test('shouldWrite: a changed utilization writes', () => {
    assert.strictEqual(shouldWrite(s(0, 40), s(MIN, 41)), true);
  })) p++; else f++;

  if (test('shouldWrite: a changed resetsAt writes even at the same utilization', () => {
    assert.strictEqual(shouldWrite(s(0, 40, R1), s(MIN, 40, R2)), true);
  })) p++; else f++;

  if (test('shouldWrite: sub-second resetsAt jitter is not a change', () => {
    // Otherwise write-on-change silently becomes write-always: ~55 MB/year
    // instead of ~17, which is the arithmetic the storage decision rests on.
    assert.strictEqual(shouldWrite(s(0, 40, JITTER[0]), s(MIN, 40, JITTER[3])), false);
  })) p++; else f++;

  if (test('shouldWrite: an unchanged sample inside the heartbeat does not write', () => {
    assert.strictEqual(shouldWrite(s(0, 40), s(MIN, 40)), false);
  })) p++; else f++;

  if (test('shouldWrite: an unchanged sample past the heartbeat writes', () => {
    assert.strictEqual(shouldWrite(s(0, 40), s(HEARTBEAT_MS + MIN, 40)), true);
  })) p++; else f++;

  // ── the weekly axis of the record (task-21) ──

  if (test('shouldWrite: a weekly tick writes even when the 5h reading is still', () => {
    // Without this the tick is only captured at the 15-minute heartbeat, and the
    // interval it lands in is scoped to whatever that heartbeat bracketed.
    assert.strictEqual(shouldWrite(sw(0, 40, 20), sw(MIN, 40, 21)), true);
  })) p++; else f++;

  if (test('shouldWrite: a weekly window change writes at an unchanged utilization', () => {
    // Otherwise a weekly reset lands up to 15 minutes late and the interval
    // straddling it is mis-scoped.
    assert.strictEqual(shouldWrite(sw(0, 40, 20, W1), sw(MIN, 40, 20, W2)), true);
  })) p++; else f++;

  if (test('shouldWrite: both axes unchanged inside the heartbeat still does not write', () => {
    assert.strictEqual(shouldWrite(sw(0, 40, 20), sw(MIN, 40, 20)), false);
  })) p++; else f++;

  if (test('shouldWrite: the pre-widening behaviour is untouched (the mirror)', () => {
    // A 5h change with no weekly reading on either sample must still write, or
    // the widening changed how the old record is written.
    assert.strictEqual(shouldWrite(s(0, 40), s(MIN, 41)), true);
    assert.strictEqual(shouldWrite(s(0, 40), s(MIN, 40)), false);
  })) p++; else f++;

  if (test('shouldWrite: the first line to carry a weekly reading is new information', () => {
    assert.strictEqual(shouldWrite(s(0, 40), sw(MIN, 40, 20)), true);
  })) p++; else f++;

  if (test('pre-widening lines read back with week undefined, none skipped', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'oldlines-'));
    fs.writeFileSync(path.join(dir, HISTORY_FILE),
      [1000, 2000, 3000].map((t) => JSON.stringify(s(t, 10))).join('\n') + '\n');
    const back = readRecentSamples(dir);
    assert.strictEqual(back.length, 3, 'a legitimately weekly-less line is not corrupt');
    for (const sample of back) assert.strictEqual(sample.week, undefined);
  })) p++; else f++;

  if (test('a mixed file reads back in order with the right lines carrying week', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'mixed-'));
    fs.writeFileSync(path.join(dir, HISTORY_FILE), [
      JSON.stringify(s(1000, 10)),
      JSON.stringify(sw(2000, 11, 20)),
      JSON.stringify(s(3000, 12)),
      JSON.stringify(sw(4000, 13, 21, W2))
    ].join('\n') + '\n');
    const back = readRecentSamples(dir);
    assert.deepStrictEqual(back.map((x) => x.t), [1000, 2000, 3000, 4000]);
    assert.strictEqual(back[0].week, undefined);
    assert.deepStrictEqual(back[1].week, { utilization: 20, resetsAt: W1 });
    assert.strictEqual(back[2].week, undefined);
    assert.deepStrictEqual(back[3].week, { utilization: 21, resetsAt: W2 });
  })) p++; else f++;

  if (test('a malformed week field is absent, not a thrown parse', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'badweek-'));
    fs.writeFileSync(path.join(dir, HISTORY_FILE), [
      '{"t":1000,"utilization":10,"resetsAt":null,"week":"nonsense"}',
      '{"t":2000,"utilization":11,"resetsAt":null,"week":{"resetsAt":"' + W1 + '"}}',
      JSON.stringify(sw(3000, 12, 20))
    ].join('\n') + '\n');
    const back = readRecentSamples(dir);
    assert.strictEqual(back.length, 3, 'a bad week must not cost the whole line');
    assert.strictEqual(back[0].week, undefined);
    assert.strictEqual(back[1].week, undefined, 'a week with no utilization is no week');
    assert.deepStrictEqual(back[2].week, { utilization: 20, resetsAt: W1 });
  })) p++; else f++;

  if (test('append then read round-trips samples in order', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'rt-'));
    appendSample(s(1000, 10), dir);
    appendSample(s(2000, 20), dir);
    const back = readRecentSamples(dir);
    assert.strictEqual(back.length, 2);
    assert.strictEqual(back[0].t, 1000);
    assert.strictEqual(back[1].utilization, 20);
  })) p++; else f++;

  if (test('readRecentSamples on an absent file returns empty, does not throw', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'absent-'));
    assert.deepStrictEqual(readRecentSamples(dir), []);
  })) p++; else f++;

  if (test('readRecentSamples skips a truncated leading line', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'trunc-'));
    // A partial first line is what a tail read produces mid-file.
    fs.writeFileSync(path.join(dir, HISTORY_FILE),
      '{"t":1,"utiliz\n' + JSON.stringify({ t: 2000, utilization: 20, resetsAt: R1 }) + '\n');
    const back = readRecentSamples(dir);
    assert.strictEqual(back.length, 1);
    assert.strictEqual(back[0].t, 2000);
  })) p++; else f++;

  if (test('readRecentSamples drops a malformed line without losing the good ones', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'bad-'));
    fs.writeFileSync(path.join(dir, HISTORY_FILE),
      JSON.stringify({ t: 1000, utilization: 10, resetsAt: R1 }) + '\n' +
      'not json at all\n' +
      JSON.stringify({ t: 3000, utilization: 30, resetsAt: R1 }) + '\n');
    const back = readRecentSamples(dir);
    assert.strictEqual(back.length, 2);
    assert.strictEqual(back[1].t, 3000);
  })) p++; else f++;

  if (test('profile state round-trips through disk', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'prof-'));
    const st = emptyState();
    st.buckets[33] = { weight: 0.75, weekStamp: '2026-W35', observedMin: 5, activeMin: 2, lifetimeObservedMin: 600 };
    assert.strictEqual(saveProfileState(st, dir), true);
    const back = loadProfileState(dir);
    assert.strictEqual(back.buckets[33].weight, 0.75);
    assert.strictEqual(back.buckets[33].lifetimeObservedMin, 600);
    assert.strictEqual(back.buckets.length, HOURS_PER_WEEK);
  })) p++; else f++;

  if (test('loadProfileState on an absent file returns an empty state', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'noprof-'));
    assert.strictEqual(loadProfileState(dir).buckets.length, HOURS_PER_WEEK);
    assert.strictEqual(loadProfileState(dir).buckets[0].weight, null);
  })) p++; else f++;

  if (test('loadProfileState on a malformed file falls back rather than throwing', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'badprof-'));
    fs.writeFileSync(path.join(dir, PROFILE_FILE), '{ this is not json');
    assert.strictEqual(loadProfileState(dir).buckets.length, HOURS_PER_WEEK);
  })) p++; else f++;

  if (test('loadProfileState on a wrong-length bucket array falls back', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'shortprof-'));
    fs.writeFileSync(path.join(dir, PROFILE_FILE), JSON.stringify({ buckets: [{ weight: 1 }] }));
    assert.strictEqual(loadProfileState(dir).buckets.length, HOURS_PER_WEEK);
    assert.strictEqual(loadProfileState(dir).buckets[0].weight, null);
  })) p++; else f++;

  if (test('saveProfileState leaves no .tmp file behind', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'atomic-'));
    saveProfileState(emptyState(), dir);
    const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, []);
  })) p++; else f++;

  if (test('saveProfileState whose swap fails returns false, leaves no .tmp and keeps the saved profile', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'atomicfail-'));
    assert.strictEqual(saveProfileState(emptyState(), dir), true);
    const before = fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]);
    overrideAtomicRename(() => { throw new Error('ENOSPC'); });
    try {
      assert.strictEqual(saveProfileState({ ...emptyState(), observedWeeks: ['2026-W01'] }, dir), false);
    } finally {
      overrideAtomicRename(null);
    }
    assert.deepStrictEqual(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]), before);
  })) p++; else f++;

  // The rotation cases pass an explicit small cap rather than writing 32 MB per
  // case: the behaviour under test is the trim-and-keep-the-tail logic, and
  // MAX_HISTORY_BYTES is asserted separately to be the production default.
  const ROT_CAP = 64 * 1024;

  if (test('MAX_HISTORY_BYTES is the production cap the timer runs against', () => {
    assert.strictEqual(MAX_HISTORY_BYTES, 33_554_432);
  })) p++; else f++;

  if (test('rotation trims an oversized log but keeps the newest lines readable', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'rot-'));
    const file = path.join(dir, HISTORY_FILE);
    const line = JSON.stringify({ t: 1, utilization: 1, resetsAt: R1 }) + '\n';
    // Exceed the cap, ending with a uniquely identifiable newest line.
    fs.writeFileSync(file, line.repeat(Math.ceil(ROT_CAP / line.length) + 10));
    fs.appendFileSync(file, JSON.stringify({ t: 999_999, utilization: 77, resetsAt: R1 }) + '\n');
    rotateIfNeeded(dir, ROT_CAP);
    assert.ok(fs.statSync(file).size < ROT_CAP, 'still oversized after rotation');
    const back = readRecentSamples(dir);
    assert.strictEqual(back[back.length - 1].t, 999_999, 'newest line lost in rotation');
  })) p++; else f++;

  if (test('rotation does not touch a log under the cap', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'norot-'));
    appendSample(s(1000, 10), dir);
    const before = fs.statSync(path.join(dir, HISTORY_FILE)).size;
    rotateIfNeeded(dir);
    assert.strictEqual(fs.statSync(path.join(dir, HISTORY_FILE)).size, before);
  })) p++; else f++;

  if (test('MUTATION GUARD: rotation preserves the weekly field on every line', () => {
    // `rotateIfNeeded` rewrites the file as `readRecentSamples(...).map(JSON.stringify)`,
    // so anything `parseSample` drops is destroyed at the next rotation — weeks
    // of weekly series gone, no error. Remove `week` from `parseSample`'s output
    // and this test must fail; a round trip that passes without it proves nothing.
    const dir = fs.mkdtempSync(path.join(tmp, 'rotweek-'));
    const file = path.join(dir, HISTORY_FILE);
    const line = JSON.stringify(sw(1, 1, 20)) + '\n';
    fs.writeFileSync(file, line.repeat(Math.ceil(ROT_CAP / line.length) + 10));
    fs.appendFileSync(file, JSON.stringify(sw(999_999, 77, 21, W2)) + '\n');
    rotateIfNeeded(dir, ROT_CAP);
    assert.ok(fs.statSync(file).size < ROT_CAP, 'still oversized after rotation');
    const back = readRecentSamples(dir);
    for (const sample of back) {
      assert.notStrictEqual(sample.week, undefined, 'a surviving line lost its weekly reading');
    }
    const newest = back[back.length - 1];
    assert.strictEqual(newest.t, 999_999, 'newest line lost in rotation');
    assert.deepStrictEqual(newest.week, { utilization: 21, resetsAt: W2 });
  })) p++; else f++;

  if (test('the profile survives rotation of the raw log', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'rotprof-'));
    const st = emptyState();
    st.buckets[33] = { weight: 0.6, weekStamp: '2026-W35', observedMin: 0, activeMin: 0, lifetimeObservedMin: 900 };
    saveProfileState(st, dir);
    const file = path.join(dir, HISTORY_FILE);
    const line = JSON.stringify({ t: 1, utilization: 1, resetsAt: R1 }) + '\n';
    fs.writeFileSync(file, line.repeat(Math.ceil(ROT_CAP / line.length) + 10));
    rotateIfNeeded(dir, ROT_CAP);
    // The learned profile is derived state in its own file; truncating the raw
    // log must not touch it. This is why the EWMA never needs the raw history.
    assert.strictEqual(loadProfileState(dir).buckets[33].weight, 0.6);
    assert.strictEqual(loadProfileState(dir).buckets[33].lifetimeObservedMin, 900);
  })) p++; else f++;

  if (test('a failed profile load is not saved over the learned weeks: the tick still logs its sample, the next one loads again (#949)', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'unread-'));
    const weeks = ['2026-W33', '2026-W34'];
    const file = path.join(dir, PROFILE_FILE);
    saveProfileState({ ...emptyState(), observedWeeks: weeks }, dir);
    const before = fs.readFileSync(file, 'utf8');
    resetRecorder();
    const broken = failReads(q => q === file);
    try { recordTick(s(MON_09, 40), dir); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0, 'no read failed');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'nothing saved without a loaded profile');
    recordTick(s(MON_09 + MIN, 41), dir);
    const saved = loadProfileState(dir);
    assert.deepStrictEqual(saved.observedWeeks.filter(w => weeks.includes(w)), weeks);
    assert.ok(saved.buckets.some(b => b.observedMin > 0), 'the minute between the two ticks is learned');
    assert.deepStrictEqual(readRecentSamples(dir).map(x => x.utilization), [40, 41]);
  })) p++; else f++;

  // ── the classifier ring behind observedActiveMs ──

  if (test('observedActiveMs: an empty ring returns null, never 0', () => {
    resetRecorder();
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + H), null);
  })) p++; else f++;

  if (test('observedActiveMs: one active minute inside a fully covered span', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-'));
    resetRecorder();
    // Two idle minutes, one active minute, one more idle: coverage starts at MON_09.
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + MIN, 40), dir);
    recordTick(s(MON_09 + 2 * MIN, 41), dir);   // the active minute
    recordTick(s(MON_09 + 3 * MIN, 41), dir);
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + 3 * MIN), 60_000);
  })) p++; else f++;

  if (test('observedActiveMs: a span reaching back before the ring returns null', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-partial-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + MIN, 41), dir);
    // Half-covered would undercount active time and overstate the rate, so the
    // only honest answer is "I don't know".
    assert.strictEqual(observedActiveMs(MON_09 - H, MON_09 + MIN), null);
  })) p++; else f++;

  if (test('observedActiveMs: only the overlap with the span counts', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-overlap-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + 2 * MIN, 42), dir);   // 2 active minutes, MON_09 → +2min
    recordTick(s(MON_09 + 3 * MIN, 42), dir);
    // Ask about the second half of the active interval only.
    assert.strictEqual(observedActiveMs(MON_09 + MIN, MON_09 + 3 * MIN), 60_000);
  })) p++; else f++;

  // ── recording gaps: the ring is contiguous by construction, so one entry can span hours nobody sampled (#763) ──

  /** 40 → 41 over a minute, then nothing for two hours while usage rose to 45, then 46 a minute later. */
  const tickAcrossGap = (dir: string) => {
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + MIN, 41), dir);
    recordTick(s(MON_09 + 2 * H, 45), dir);           // one ambiguous entry spanning the gap
    recordTick(s(MON_09 + 2 * H + MIN, 46), dir);
  };

  if (test('observedActiveMs: a gap with a rise inside the span returns null', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-gap-'));
    resetRecorder();
    tickAcrossGap(dir);
    // Counting the gap as covered would divide the gap's usage by two measured minutes.
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + 2 * H + MIN), null);
  })) p++; else f++;

  if (test('observedActiveMs: a gap entirely before the span is ignored', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-gap-before-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + MIN, 41), dir);
    recordTick(s(MON_09 + 2 * H, 45), dir);
    recordTick(s(MON_09 + 2 * H + MIN, 45), dir);
    recordTick(s(MON_09 + 2 * H + 2 * MIN, 46), dir); // the one rising minute
    recordTick(s(MON_09 + 2 * H + 3 * MIN, 46), dir);
    recordTick(s(MON_09 + 2 * H + 4 * MIN, 46), dir);
    recordTick(s(MON_09 + 2 * H + 5 * MIN, 46), dir);
    assert.strictEqual(observedActiveMs(MON_09 + 2 * H, MON_09 + 2 * H + 5 * MIN), 60_000);
  })) p++; else f++;

  if (test('observedActiveMs: a gap overlapping sinceMs returns null', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-gap-overlap-'));
    resetRecorder();
    tickAcrossGap(dir);
    assert.strictEqual(observedActiveMs(MON_09 + H, MON_09 + 2 * H + MIN), null);
  })) p++; else f++;

  if (test('observedActiveMs: a gap that is the newest entry returns null', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-gap-newest-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + MIN, 41), dir);
    recordTick(s(MON_09 + 2 * H + MIN, 45), dir);     // the gap closes on the newest tick
    assert.strictEqual(observedActiveMs(MON_09 + 2 * H, MON_09 + 2 * H + MIN), null);
  })) p++; else f++;

  if (test('observedActiveMs: a long flat gap stays measured (idle proves no usage)', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-flat-gap-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);
    recordTick(s(MON_09 + 2 * H, 40), dir);
    recordTick(s(MON_09 + 2 * H + MIN, 41), dir);
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + 2 * H + MIN), 60_000);
  })) p++; else f++;

  if (test('observedActiveMs: a long reset gap returns null', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-reset-gap-'));
    resetRecorder();
    recordTick(s(MON_09, 40, R1), dir);
    recordTick(s(MON_09 + 2 * H, 5, R2), dir);        // the window changed while nobody sampled
    recordTick(s(MON_09 + 2 * H + MIN, 6, R2), dir);
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + 2 * H + MIN), null);
  })) p++; else f++;

  if (test('observedActiveMs: a one-minute reset stays measured', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'ring-short-reset-'));
    resetRecorder();
    recordTick(s(MON_09, 40, R1), dir);
    recordTick(s(MON_09 + MIN, 41, R1), dir);         // active
    recordTick(s(MON_09 + 2 * MIN, 5, R2), dir);      // an ordinary rollover tick
    recordTick(s(MON_09 + 3 * MIN, 6, R2), dir);      // active
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + 3 * MIN), 120_000);
  })) p++; else f++;

  if (test('recordTick: an idle tick teaches the profile without writing a line', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'tick-'));
    resetRecorder();
    recordTick(s(MON_09, 40), dir);              // first sample always writes
    recordTick(s(MON_09 + MIN, 40), dir);        // unchanged, inside the heartbeat
    const lines = fs.readFileSync(path.join(dir, HISTORY_FILE), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1, 'the unchanged sample must not be appended');
    assert.strictEqual(observedActiveMs(MON_09, MON_09 + MIN), 0, 'idle, but observed');
  })) p++; else f++;

  if (test('createRecorder: two recorders keep their own log, profile and ring, and make their folder', () => {
    const [a, b] = ['rec/a', 'rec/b'].map((d) => path.join(tmp, d));
    const [ra, rb] = [createRecorder(a), createRecorder(b)];
    for (const [i, u] of [10, 12].entries()) ra.recordTick({ t: MON_09 + i * MIN, utilization: u, resetsAt: null });
    rb.recordTick({ t: MON_09, utilization: 50, resetsAt: null });
    assert.deepStrictEqual([a, b].map((d) => readSamplesSince(0, d).samples.map((x) => x.utilization)), [[10, 12], [50]]);
    assert.deepStrictEqual([ra, rb].map((r) => r.observedActiveMs(MON_09, MON_09 + MIN)), [60_000, null]);
    assert.ok(fs.existsSync(path.join(a, PROFILE_FILE)) && fs.existsSync(path.join(b, PROFILE_FILE)));
  })) p++; else f++;

  if (test('readSamplesSince: reads past 256 KB, filters to t >= sinceMs', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'since-'));
    const pad = 'x'.repeat(100);
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(JSON.stringify({ t: i * MIN, utilization: 1, resetsAt: R1, pad }));
    fs.writeFileSync(path.join(dir, HISTORY_FILE), lines.join('\n') + '\n', 'utf8');
    assert.ok(fs.statSync(path.join(dir, HISTORY_FILE)).size > 262_144, 'the fixture must exceed one tail read');
    const all = readSamplesSince(0, dir).samples;
    assert.strictEqual(all.length, 2000);
    assert.strictEqual(all[0].t, 0);
    assert.strictEqual(readSamplesSince(1_990 * MIN, dir).samples.length, 10);
    assert.deepStrictEqual(readSamplesSince(0, fs.mkdtempSync(path.join(tmp, 'since-empty-'))).samples, []);
  })) p++; else f++;

  // ~1 MB, sorted by t: four chunks of TAIL_BYTES and a bit, so the backward read crosses several chunk boundaries (#540).
  const sinceDir = fs.mkdtempSync(path.join(tmp, 'since-mb-'));
  const sinceLines: string[] = [];
  for (let i = 0; i < 7000; i++) sinceLines.push(JSON.stringify({ t: i * MIN, utilization: i % 100, resetsAt: R1, pad: 'p'.repeat(90 + (i % 37)) }));
  const sinceText = sinceLines.join('\n') + '\n';
  fs.writeFileSync(path.join(sinceDir, HISTORY_FILE), sinceText, 'utf8');
  const sinceSize = Buffer.byteLength(sinceText);
  /** The index of the line whose bytes span `offset` — the one a backward chunk read cuts in two. */
  const lineAt = (lines: string[], offset: number): number => {
    let pos = 0;
    for (let i = 0; i < lines.length; i++) {
      const end = pos + Buffer.byteLength(lines[i]) + 1;
      if (offset > pos && offset < end) return i;
      pos = end;
    }
    throw new Error('no line spans ' + offset);
  };

  if (test('readSamplesSince: equals readRecentSamples over the whole file, filtered, at every cutoff (#540)', () => {
    assert.ok(sinceSize > 1_000_000 && sinceSize < MAX_HISTORY_BYTES);
    const straddle = lineAt(sinceLines, sinceSize - 262_144 * 2);
    const whole = readRecentSamples(sinceDir, sinceSize);
    assert.strictEqual(whole.length, 7000);
    for (const sinceMs of [0, 1, straddle * MIN, (straddle + 1) * MIN, 6999 * MIN, 7000 * MIN]) {
      assert.deepStrictEqual(readSamplesSince(sinceMs, sinceDir).samples, whole.filter((x) => x.t >= sinceMs), `sinceMs ${sinceMs / MIN} min`);
    }
  })) p++; else f++;

  if (test('readSamplesSince: reads each byte of the file at most once (#540)', () => {
    const real = fs.readSync;
    let bytes = 0;
    (fs as { readSync: unknown }).readSync = (...args: Parameters<typeof fs.readSync>) => {
      const n = (real as (...a: Parameters<typeof fs.readSync>) => number)(...args);
      bytes += n;
      return n;
    };
    try {
      assert.strictEqual(readSamplesSince(0, sinceDir).samples.length, 7000);
    } finally {
      (fs as { readSync: unknown }).readSync = real;
    }
    assert.ok(bytes <= sinceSize, `read ${bytes} bytes of a ${sinceSize}-byte file`);
  })) p++; else f++;

  if (test('readSamplesSince: the byte cap drops the partial first line, as readRecentSamples does (#540)', () => {
    const cap = 300 * 1024;
    const capped = readSamplesSince(0, sinceDir, cap).samples;
    assert.deepStrictEqual(capped, readRecentSamples(sinceDir, cap));
    assert.ok(capped.length > 0 && capped[0].t > 0);
  })) p++; else f++;

  if (test('readSamplesSince: malformed and blank lines are skipped, one at a chunk boundary included (#540)', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'since-bad-'));
    const lines = sinceLines.slice();
    const size = Buffer.byteLength(lines.join('\n') + '\n');
    const cut = lineAt(lines, size - 262_144);
    lines[cut] = 'x'.repeat(Buffer.byteLength(lines[cut])); // same length, so the boundary still falls inside it
    lines[cut - 3] = '';
    lines[cut + 40] = '{"t": "not a number"}';
    lines[200] = '   ';
    fs.writeFileSync(path.join(dir, HISTORY_FILE), lines.join('\n') + '\n', 'utf8');
    const got = readSamplesSince(0, dir).samples;
    assert.strictEqual(got.length, 7000 - 4);
    assert.deepStrictEqual(got, readRecentSamples(dir, size));
    assert.ok(got.some((x) => x.t === (cut - 1) * MIN) && got.some((x) => x.t === (cut + 1) * MIN), 'the neighbours survive');
  })) p++; else f++;

  if (test('readSamplesSince: a missing or empty file returns [] (#540)', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'since-none-'));
    assert.deepStrictEqual(readSamplesSince(0, dir).samples, []);
    fs.writeFileSync(path.join(dir, HISTORY_FILE), '', 'utf8');
    assert.deepStrictEqual(readSamplesSince(0, dir).samples, []);
  })) p++; else f++;

  if (test('readSamplesSince: olderT is the newest reading before the range, and absent when there is none (#1014)', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'since-older-'));
    const write = (...ts: number[]): void =>
      fs.writeFileSync(path.join(dir, HISTORY_FILE), ts.map((t) => JSON.stringify({ t, utilization: 1, resetsAt: R1 }) + '\n').join(''), 'utf8');
    write(1 * MIN, 2 * MIN, 9 * MIN);
    assert.strictEqual(readSamplesSince(5 * MIN, dir).olderT, 2 * MIN);
    assert.strictEqual(readSamplesSince(2 * MIN, dir).olderT, 1 * MIN, 'the start of the range belongs to the range');
    assert.strictEqual(readSamplesSince(1 * MIN, dir).olderT, undefined);
    write(3 * MIN, 1 * MIN);
    assert.strictEqual(readSamplesSince(5 * MIN, dir).olderT, 3 * MIN, 'the newest by time, not the last line');
    assert.strictEqual(readSamplesSince(0, fs.mkdtempSync(path.join(tmp, 'since-older-none-'))).olderT, undefined);
  })) p++; else f++;

  if (test('readSamplesSince: a log that is there and cannot be read throws, it is not an empty log (#1014)', () => {
    for (const [name, code] of [['openSync', 'EACCES'], ['readSync', 'EIO']] as const) {
      const real = fs[name];
      (fs as unknown as Record<string, unknown>)[name] = () => { throw Object.assign(new Error(code), { code }); };
      try {
        assert.throws(() => readSamplesSince(0, sinceDir), { code });
      } finally {
        (fs as unknown as Record<string, unknown>)[name] = real;
      }
    }
  })) p++; else f++;

  if (test('DASHBOARD_STATE_DIR set: history and profile go there when no dir is passed (#407)', () => {
    const stateA = fs.mkdtempSync(path.join(tmp, 'state-a-'));
    withStateDir(stateA, () => {
      appendSample(s(MON_09, 10));
      assert.strictEqual(saveProfileState(emptyState()), true);
      assert.ok(fs.existsSync(path.join(stateA, HISTORY_FILE)), 'history must land in DASHBOARD_STATE_DIR');
      assert.ok(fs.existsSync(path.join(stateA, PROFILE_FILE)), 'profile must land in DASHBOARD_STATE_DIR');
      assert.deepStrictEqual(readRecentSamples(), [s(MON_09, 10)], 'and the default read finds it there');
    });
  })) p++; else f++;

  if (test('DASHBOARD_STATE_DIR set: an explicit dir argument still wins', () => {
    const stateA = fs.mkdtempSync(path.join(tmp, 'state-a-'));
    const dir = fs.mkdtempSync(path.join(tmp, 'seam-'));
    withStateDir(stateA, () => {
      appendSample(s(MON_09, 10), dir);
      saveProfileState(emptyState(), dir);
      assert.ok(fs.existsSync(path.join(dir, HISTORY_FILE)));
      assert.ok(fs.existsSync(path.join(dir, PROFILE_FILE)));
      assert.deepStrictEqual(fs.readdirSync(stateA), [], 'the env var must not pull a seam write away from dir');
    });
  })) p++; else f++;

  if (test('a rotation whose swap fails leaves the log unchanged byte for byte', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'rotfail-'));
    const file = path.join(dir, HISTORY_FILE);
    const line = JSON.stringify({ t: 1, utilization: 1, resetsAt: R1 }) + '\n';
    fs.writeFileSync(file, line.repeat(Math.ceil(ROT_CAP / line.length) + 10));
    const before = fs.readFileSync(file);
    overrideAtomicRename(() => { throw new Error('ENOSPC'); });
    try {
      rotateIfNeeded(dir, ROT_CAP);
    } finally {
      overrideAtomicRename(null);
    }
    assert.ok(fs.readFileSync(file).equals(before), 'the log changed');
    assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), []);
  })) p++; else f++;

  resetRecorder();
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}
