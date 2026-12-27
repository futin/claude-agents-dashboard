import assert from 'node:assert';

import { blankUsageProfile, shapeUsageProfile } from '../../server/lib/usage-shape.js';
import { emptyState } from '../../server/lib/usage-history.js';
import { HOURS_PER_WEEK, flatProfile, walkForward } from '../../server/lib/usage-forecast.js';
import type { ProfileState } from '../../server/lib/usage-history.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const H = 3_600_000;
const SUN_00 = Date.parse('2026-08-30T00:00:00Z'); // hourOfWeek 0, on the boundary

const bucket = (over: Partial<ProfileState['buckets'][number]>) => ({
  weight: null, weekStamp: null, observedMin: 0, activeMin: 0, lifetimeObservedMin: 0, ...over
});

export function run(): number {
  console.log('\n=== /api/usage/profile shaping ===\n');
  let p = 0, f = 0;

  if (test('recording off: still 168 cells, but no confidence and no walk', () => {
    const r = shapeUsageProfile({
      recording: false, state: emptyState(), weekly: null, nowMs: SUN_00, offsetMinutes: 0
    });
    assert.strictEqual(r.recording, false);
    assert.strictEqual(r.cells.length, HOURS_PER_WEEK);
    assert.strictEqual(r.confidence, 'none');
    assert.deepStrictEqual(r.walk, []);
    assert.strictEqual(r.exhaustAt, null);
  })) p++; else f++;

  if (test('empty profile: 168 null weights, globalMean 1, confidence none', () => {
    const r = shapeUsageProfile({
      recording: true, state: emptyState(), weekly: null, nowMs: SUN_00, offsetMinutes: 0
    });
    assert.strictEqual(r.cells.length, HOURS_PER_WEEK);
    assert.strictEqual(r.cells.filter((c) => c.weight !== null).length, 0);
    assert.strictEqual(r.globalMean, 1);
    assert.strictEqual(r.confidence, 'none');
    // hourOfWeek must be the index, in order — the grid is laid out from it.
    assert.strictEqual(r.cells[0].hourOfWeek, 0);
    assert.strictEqual(r.cells[167].hourOfWeek, 167);
  })) p++; else f++;

  if (test('a seeded profile: the trusted bucket round-trips, the thin one reports null', () => {
    const state = emptyState();
    state.buckets[33] = bucket({ weight: 0.8, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    state.buckets[34] = bucket({ weight: 0.9, weekStamp: '2026-W36', lifetimeObservedMin: 10 });
    state.observedWeeks = ['2026-W36'];
    const r = shapeUsageProfile({
      recording: true, state, weekly: null, nowMs: SUN_00, offsetMinutes: 0
    });
    assert.strictEqual(r.cells[33].weight, 0.8);
    assert.strictEqual(r.cells[33].observedMin, 600);
    assert.strictEqual(r.cells[34].weight, null, 'under the trust floor');
    assert.strictEqual(r.cells[34].observedMin, 10, 'but its real evidence is still reported');
    assert.strictEqual(r.globalMean, 0.8, 'only trusted buckets feed the mean');
    assert.strictEqual(r.confidence, 'thin');
  })) p++; else f++;

  if (test('staleWeeks counts the observed weeks since the bucket last folded', () => {
    const state = emptyState();
    state.buckets[33] = bucket({ weight: 0.5, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    state.buckets[40] = bucket({ weight: 0.5, weekStamp: '2026-W39', lifetimeObservedMin: 600 });
    state.observedWeeks = ['2026-W36', '2026-W37', '2026-W38', '2026-W39'];
    const r = shapeUsageProfile({
      recording: true, state, weekly: null, nowMs: SUN_00, offsetMinutes: 0
    });
    assert.strictEqual(r.cells[33].staleWeeks, 3);
    assert.strictEqual(r.cells[40].staleWeeks, 0, 'the current week is not stale');
    assert.strictEqual(r.cells[0].staleWeeks, 0, 'a never-touched bucket is not stale');
  })) p++; else f++;

  if (test('pending minutes report the unfolded week, and a never-touched bucket reports none', () => {
    const state = emptyState();
    state.buckets[104] = bucket({
      weight: 0.013, weekStamp: '2026-W38', lifetimeObservedMin: 754, observedMin: 45.4, activeMin: 8.4
    });
    state.observedWeeks = ['2026-W38', '2026-W39'];
    const r = shapeUsageProfile({ recording: true, state, weekly: null, nowMs: SUN_00, offsetMinutes: 0 });
    assert.strictEqual(r.cells[104].pendingObservedMin, 45.4);
    assert.strictEqual(r.cells[104].pendingActiveMin, 8.4);
    assert.strictEqual(r.cells[104].weight, 0.013, 'pending minutes are reported beside the weight, never folded into it');
    assert.strictEqual(r.cells[0].pendingObservedMin, 0);
    assert.strictEqual(r.cells[0].pendingActiveMin, 0);
  })) p++; else f++;

  if (test('walk: one step per hour-slice, 168 on the boundary', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 40, resetsAt: new Date(SUN_00 + 168 * H).toISOString(), ratePerHour: 1 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.walk.length, 168);
    assert.strictEqual(r.walk[0].t, new Date(SUN_00).toISOString());
    assert.strictEqual(r.walk[0].gain, 1);
  })) p++; else f++;

  if (test('walk: a partial first and last slice makes 169, and never more', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: {
        utilization: 40,
        resetsAt: new Date(SUN_00 + 30 * 60_000 + 168 * H).toISOString(),
        ratePerHour: 1
      },
      nowMs: SUN_00 + 30 * 60_000,
      offsetMinutes: 0
    });
    assert.strictEqual(r.walk.length, 169);
    assert.ok(r.walk.length <= 169, 'a 168h span can never slice into more than 169');
  })) p++; else f++;

  if (test('a crossing inside the window is reported as exhaustAt', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 90, resetsAt: new Date(SUN_00 + 48 * H).toISOString(), ratePerHour: 10 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.exhaustAt, new Date(SUN_00 + 1 * H).toISOString());
  })) p++; else f++;

  if (test('no weekly resetsAt: empty walk, null exhaustAt, no throw', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 40, resetsAt: null, ratePerHour: 5 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.deepStrictEqual(r.walk, []);
    assert.strictEqual(r.exhaustAt, null);
    assert.strictEqual(r.cells.length, HOURS_PER_WEEK, 'the grid still renders');
  })) p++; else f++;

  if (test('no weekly rate yet: empty walk, but the grid still renders', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 40, resetsAt: new Date(SUN_00 + 48 * H).toISOString(), ratePerHour: null },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.deepStrictEqual(r.walk, []);
    assert.strictEqual(r.exhaustAt, null);
    assert.strictEqual(r.cells.length, HOURS_PER_WEEK);
  })) p++; else f++;

  if (test('the response never carries raw samples or file paths', () => {
    const state = emptyState();
    state.buckets[33] = bucket({ weight: 0.8, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    const r = shapeUsageProfile({
      recording: true,
      state,
      weekly: { utilization: 40, resetsAt: new Date(SUN_00 + 5 * H).toISOString(), ratePerHour: 2 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    const json = JSON.stringify(r);
    // An allowlist, not a spot check: a field added to the response has to be
    // named here, which is the moment to ask whether it discloses a sample.
    assert.deepStrictEqual(
      Object.keys(r).sort(),
      ['cells', 'confidence', 'dutyCycle', 'exhaustAt', 'globalMean', 'offsetMinutes', 'recording',
        'resetsAt', 'utilizationPct', 'walk', 'walkAbsent']
    );
    assert.ok(!json.includes('.jsonl'), 'no log path may leak');
    assert.ok(!json.includes('ratePerHour'), 'no raw sample may leak');
    // `utilizationPct` is the window's own published figure — the same one the
    // header prints — not a sample out of the ledger.
    assert.strictEqual(r.utilizationPct, 40);
    assert.deepStrictEqual(
      Object.keys(r.cells[0]).sort(),
      ['hourOfWeek', 'observedMin', 'pendingActiveMin', 'pendingObservedMin', 'staleWeeks', 'weight']
    );
  })) p++; else f++;

  // ── the strip's three new wire fields ──

  if (test('cum: the last step is utilization + Σgain, and the crossing sits inside the step that reaches 100', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 45, resetsAt: new Date(SUN_00 + 10 * H).toISOString(), ratePerHour: 10 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.walk.length, 10);
    const sum = r.walk.reduce((a, s) => a + s.gain, 0);
    assert.ok(Math.abs(r.walk[9].cum - (45 + sum)) < 1e-9, 'last cum = utilization + Σgain');
    // Each step's cum must also be its own predecessor plus its own gain, or the
    // curve and the crossing rule are drawn from two different series.
    for (let i = 1; i < r.walk.length; i++) {
      assert.ok(Math.abs(r.walk[i].cum - (r.walk[i - 1].cum + r.walk[i].gain)) < 1e-9, 'step ' + i);
    }
    const first = r.walk.findIndex((s) => s.cum >= 100);
    assert.strictEqual(first, 5);
    const at = Date.parse(r.exhaustAt as string);
    assert.ok(at >= Date.parse(r.walk[first].t), 'exhaustAt is not before the step that reaches 100');
    assert.ok(at < Date.parse(r.walk[first].t) + H, 'exhaustAt is inside that same step');
  })) p++; else f++;

  if (test('each shaped walk step carries its host-local hourOfWeek, the index the cells use', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: emptyState(),
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 3 * H).toISOString(), ratePerHour: 1 },
      nowMs: SUN_00,
      offsetMinutes: -300
    });
    // Sunday 00:00 UTC is Saturday 19:00 at -05:00: buckets 163, 164, 165.
    assert.deepStrictEqual(r.walk.map(s => s.hourOfWeek), [163, 164, 165]);
  })) p++; else f++;

  if (test('learned: true only for a bucket past the trust floor that has folded', () => {
    const state = emptyState();
    state.buckets[3] = bucket({ weight: 0.5, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    state.buckets[4] = bucket({ weight: 0.9, weekStamp: '2026-W36', lifetimeObservedMin: 10 });
    // Past the floor, not yet folded — reachable for up to a week, and the one
    // state where a null weight must report false rather than throw.
    state.buckets[5] = bucket({ weight: null, weekStamp: null, lifetimeObservedMin: 600 });
    state.buckets[10] = bucket({ weight: 0.9, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    state.observedWeeks = ['2026-W36'];
    const r = shapeUsageProfile({
      recording: true,
      state,
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 1 },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    // offsetMinutes 0 from hourOfWeek 0, so step index == bucket index.
    assert.strictEqual(r.globalMean, 0.7, 'trusted buckets 3 and 10 set the mean');
    assert.strictEqual(r.walk[3].learned, true);
    assert.strictEqual(r.walk[3].weight, 0.5, 'a learned step carries the bucket weight');
    assert.strictEqual(r.walk[4].learned, false, 'under the trust floor');
    assert.strictEqual(r.walk[4].weight, 0.7, 'and falls back to the mean');
    assert.strictEqual(r.walk[5].learned, false, 'at the floor but unfolded is still not measured');
    assert.strictEqual(r.walk[5].weight, 0.7);
  })) p++; else f++;

  // ── The walk follows the projection's own correction decision (#749) ──
  // usage-pace.ts walks the weekly rate with the learned profile only when it corrected the wall slope into an active rate, and records that as
  // forecastConfidence. An uncorrected slope ('none') is already diluted by idle hours, so the inspector must walk it flat, as the header did.

  const trustedState = (): ProfileState => {
    const state = emptyState();
    for (let i = 0; i < 12; i++) state.buckets[i] = bucket({ weight: 0.5, weekStamp: '2026-W36', lifetimeObservedMin: 600 });
    state.observedWeeks = ['2026-W36'];
    return state;
  };

  if (test('uncorrected weekly rate walks flat', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: trustedState(),
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 1, forecastConfidence: 'none' },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.walk.length, 12);
    assert.strictEqual(r.dutyCycle, 1);
    assert.ok(r.walk.every((s) => s.weight === 1), 'every step walks at weight 1');
    assert.ok(r.walk.every((s) => s.learned === false), 'no step of a flat walk is measured');
    assert.strictEqual(r.walk[r.walk.length - 1].cum, 22);
    assert.strictEqual(r.exhaustAt, null);
  })) p++; else f++;

  if (test('header and inspector agree on exhaustAt in the uncorrected case', () => {
    const resetsAtMs = SUN_00 + 12 * H;
    const r = shapeUsageProfile({
      recording: true,
      state: trustedState(),
      weekly: { utilization: 90, resetsAt: new Date(resetsAtMs).toISOString(), ratePerHour: 2, forecastConfidence: 'none' },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    const header = walkForward({
      nowMs: SUN_00, utilization: 90, activeRatePerHour: 2, profile: flatProfile(1), resetsAtMs, offsetMinutes: 0
    });
    assert.strictEqual(r.exhaustAt, new Date(header.exhaustAtMs as number).toISOString());
    assert.strictEqual(r.exhaustAt, new Date(SUN_00 + 5 * H).toISOString());
    assert.strictEqual(r.dutyCycle, header.dutyCycle);
    assert.strictEqual(r.dutyCycle, 1);
  })) p++; else f++;

  for (const conf of ['thin', 'ok'] as const) {
    if (test(`corrected rate ('${conf}') still walks shaped`, () => {
      const r = shapeUsageProfile({
        recording: true,
        state: trustedState(),
        weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 1, forecastConfidence: conf },
        nowMs: SUN_00,
        offsetMinutes: 0
      });
      assert.ok(r.walk.every((s) => s.weight === 0.5), 'the trusted weights shape the walk');
      assert.ok(r.walk.every((s) => s.learned === true), 'and every trusted step is measured');
      assert.strictEqual(r.dutyCycle, 0.5);
    })) p++; else f++;
  }

  // `confidence` describes the forecast this body walks (#765): a flat walk used none of the grid, so it reports 'none' — the header strip's value
  // for the same window — while the cells and globalMean still disclose the learned grid.
  if (test('a flat walk reports confidence none but still discloses the learned grid', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: trustedState(),
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 1, forecastConfidence: 'none' },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.confidence, 'none');
    assert.strictEqual(r.cells[0].weight, 0.5);
    assert.strictEqual(r.globalMean, 0.5);
  })) p++; else f++;

  // The mirror: a shaped walk reports the grid's own confidenceOf, never the header's forecastConfidence copied through.
  for (const conf of ['thin', 'ok', undefined] as const) {
    if (test(`a shaped walk (forecastConfidence ${conf ?? 'absent'}) reports the grid's confidence`, () => {
      const r = shapeUsageProfile({
        recording: true,
        state: trustedState(),
        weekly: {
          utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 1,
          ...(conf === undefined ? {} : { forecastConfidence: conf })
        },
        nowMs: SUN_00,
        offsetMinutes: 0
      });
      assert.ok(r.walk.length > 0 && r.walk.every((s) => s.learned === true), 'the walk is shaped');
      assert.strictEqual(r.confidence, 'thin', '12 trusted buckets is under TRUSTED_OK');
    })) p++; else f++;
  }

  if (test('no walk (measuring) with recording on keeps reporting the grid\'s confidence', () => {
    const r = shapeUsageProfile({
      recording: true,
      state: trustedState(),
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: null, forecastConfidence: 'none' },
      nowMs: SUN_00,
      offsetMinutes: 0
    });
    assert.strictEqual(r.walkAbsent, 'measuring');
    assert.strictEqual(r.confidence, 'thin');
  })) p++; else f++;

  // ── walkAbsent: the branches that all produce the same empty array ──

  type Weekly = { utilization: number | null; resetsAt: string | null; ratePerHour: number | null };
  const walkable: Weekly = {
    utilization: 40, resetsAt: new Date(SUN_00 + 12 * H).toISOString(), ratePerHour: 2
  };
  const absent = (over: Partial<Weekly> = {}, recording = true) =>
    shapeUsageProfile({
      recording, state: emptyState(), weekly: { ...walkable, ...over }, nowMs: SUN_00, offsetMinutes: 0
    }).walkAbsent;

  if (test('walkAbsent: recording off', () => {
    assert.strictEqual(absent({}, false), 'recording-off');
  })) p++; else f++;

  if (test('walkAbsent: a zero rate is no-rate, and a null one at 40% used is measuring (#951)', () => {
    assert.strictEqual(absent({ ratePerHour: 0 }), 'no-rate', 'idle reads 0, not null');
    assert.strictEqual(absent({ ratePerHour: null }), 'measuring');
    assert.strictEqual(absent({ ratePerHour: null, resetsAt: null }), 'measuring', 'asked before the reset time');
  })) p++; else f++;

  if (test('walkAbsent: no-window for a resetsAt that is missing or cannot be parsed', () => {
    assert.strictEqual(absent({ resetsAt: 'not a date' }), 'no-window');
    assert.strictEqual(absent({ resetsAt: null }), 'no-window');
  })) p++; else f++;

  // Limits nobody has read always come without a rate (`usage-pace.ts` answers null for a null utilization), so the rate must not be asked first (#861).
  if (test('walkAbsent: no-window when the limits were never read — weekly null, or a null utilization with its null rate', () => {
    const unread = shapeUsageProfile({ recording: true, state: emptyState(), weekly: null, nowMs: SUN_00, offsetMinutes: 0 });
    assert.strictEqual(unread.walkAbsent, 'no-window');
    assert.strictEqual(absent({ utilization: null, ratePerHour: null }), 'no-window');
  })) p++; else f++;

  if (test('walkAbsent: no-rate just after a reset — 0% read, no reset time and no rate yet', () => {
    assert.strictEqual(absent({ utilization: 0, resetsAt: null, ratePerHour: null }), 'no-rate');
  })) p++; else f++;

  if (test('walkAbsent: recording off comes before every other cause', () => {
    const unread = shapeUsageProfile({ recording: false, state: emptyState(), weekly: null, nowMs: SUN_00, offsetMinutes: 0 });
    assert.strictEqual(unread.walkAbsent, 'recording-off');
    const causes: Partial<Weekly>[] = [
      { utilization: null, ratePerHour: null }, { utilization: 0, resetsAt: null, ratePerHour: null }, { ratePerHour: null }, { resetsAt: null }
    ];
    for (const over of causes) assert.strictEqual(absent(over, false), 'recording-off', JSON.stringify(over));
  })) p++; else f++;

  if (test('walkAbsent: usage turned off comes before every other cause, and the learned cells are still served (#951)', () => {
    const causes: (Partial<Weekly> | null)[] = [
      null, {}, { utilization: null, ratePerHour: null }, { utilization: 0, resetsAt: null, ratePerHour: null }, { ratePerHour: null }, { ratePerHour: 0 },
      { resetsAt: null }
    ];
    for (const over of causes) {
      const r = shapeUsageProfile({
        recording: false, usageOff: true, state: trustedState(), weekly: over && { ...walkable, ...over }, nowMs: SUN_00, offsetMinutes: 0
      });
      assert.deepStrictEqual([r.walkAbsent, r.recording, r.usageOff, r.confidence, r.walk], ['usage-off', false, true, 'none', []], JSON.stringify(over));
      assert.strictEqual(r.cells[0].weight, 0.5);
    }
  })) p++; else f++;

  if (test('usageOff: absent from the body with recording on, and with only the setting off', () => {
    for (const recording of [true, false]) {
      for (const weekly of [walkable, null]) {
        const r = shapeUsageProfile({ recording, state: emptyState(), weekly, nowMs: SUN_00, offsetMinutes: 0 });
        assert.ok(!('usageOff' in r), `recording ${recording}`);
      }
    }
  })) p++; else f++;

  if (test('walkAbsent: null whenever the walk is non-empty', () => {
    const r = shapeUsageProfile({
      recording: true, state: emptyState(), weekly: walkable, nowMs: SUN_00, offsetMinutes: 0
    });
    assert.ok(r.walk.length > 0);
    assert.strictEqual(r.walkAbsent, null);
  })) p++; else f++;

  if (test('offsetMinutes: the host offset the cells were bucketed with rides on the body, walk or no walk', () => {
    const noWalk = shapeUsageProfile({ recording: true, state: emptyState(), weekly: null, nowMs: SUN_00, offsetMinutes: -300 });
    assert.strictEqual(noWalk.offsetMinutes, -300);
    const walked = shapeUsageProfile({
      recording: true, state: emptyState(), nowMs: SUN_00, offsetMinutes: 120,
      weekly: { utilization: 10, resetsAt: new Date(SUN_00 + 24 * H).toISOString(), ratePerHour: 1 } as never
    });
    assert.ok(walked.walk.length > 0, 'the walk ran');
    assert.strictEqual(walked.offsetMinutes, 120);
  })) p++; else f++;

  if (test('blankUsageProfile: the fail-open body carries the offset too, as a number', () => {
    const r = blankUsageProfile(60);
    assert.strictEqual(r.offsetMinutes, 60);
    assert.strictEqual(r.cells.length, HOURS_PER_WEEK);
    assert.strictEqual(r.walk.length, 0);
    assert.strictEqual(r.recording, false);
  })) p++; else f++;

  if (test('blankUsageProfile: only the fail-open body asked for one carries the error marker', () => {
    assert.strictEqual(blankUsageProfile(60, true).error, true);
    assert.strictEqual('error' in blankUsageProfile(60), false);
  })) p++; else f++;

  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}
