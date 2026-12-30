/**
 * usage-shape.ts — the pure halves of `GET /api/usage/profile` and `GET /api/usage/rates` (plus the history route's fail-open body): given what the
 * routes read off disk, the exact body each one
 * sends. No clock, no disk, no settings read, so every calendar edge and honesty rule is testable without a server. The routes in `api.ts` keep the reads
 * and call in here.
 */

import type { ProfileState, UsageSample } from './usage-history.js';
import { deriveProfile } from './usage-history.js';
import type { LedgerLine } from './usage-ledger.js';
import {
  BASELINE_MS, WEEKLY_FLOORS, coverageBreakdown, currentRange, dailyRates, distinctWindows, driftRow, externalShare,
  fitDeviation, fitRates, joinIntervals, joinWeeklyIntervals, ledgerBreakMs,
  poolRate, rateFor, separationContext
} from './usage-rate.js';
import type { ErrorBand, Interval } from './usage-rate.js';
import { detectBoost, emptyBoost } from './usage-boost.js';
import { HOURS_PER_WEEK, confidenceOf, flatProfile, walkForward } from './usage-forecast.js';
import type {
  ModelRateRow, RateLimit, UsageCoverage, UsageHistoryResponse, UsageProfileCell, UsageProfileResponse, UsageRatesResponse, UsageRecording
} from '../../shared/types.js';

/** An empty grid, for the fail-open path and for a never-recorded profile. */
export function blankCells(): UsageProfileCell[] {
  return Array.from({ length: HOURS_PER_WEEK }, (_, hourOfWeek) => ({
    hourOfWeek, weight: null, observedMin: 0, staleWeeks: 0, pendingObservedMin: 0, pendingActiveMin: 0
  }));
}

/**
 * The fail-open `GET /api/usage/profile` body: an empty grid and no walk, still dated with the host's offset. `error` marks the route's catch, so the
 * client can tell a failed read from recording being off — both are otherwise this same blank body.
 */
export function blankUsageProfile(offsetMinutes: number, error?: true): UsageProfileResponse {
  return {
    cells: blankCells(), offsetMinutes, globalMean: 1, confidence: 'none',
    recording: false, walk: [], exhaustAt: null, walkAbsent: 'recording-off',
    utilizationPct: null, resetsAt: null, dutyCycle: null,
    ...(error ? { error: true } : {})
  };
}

/**
 * Shape one `GET /api/usage/profile` body. Pure — no clock, no disk, no
 * timezone — so every calendar edge is testable (test/usage/usage-profile-api.test.ts).
 *
 * The walk is re-run here with the *same* implementation that produced the
 * projection in `usage-pace.ts`, and with the same profile: it follows the
 * projection's `forecastConfidence`, walking flat when that is `'none'` — the
 * rate was not corrected to an active rate, so the learned weights would
 * discount idle time a second time. And it deliberately carries **no raw samples and no file
 * paths** — cells and the walk only, the same posture as `NTFY_TOPIC` never
 * leaving the server.
 *
 * With recording off the learned cells are still returned (they are real
 * evidence, and this endpoint exists to disclose it) but `confidence` is `none`
 * and the walk is empty: nothing is feeding the forecast, so claiming otherwise
 * would be the dishonest option. The view leads with `recording: false`; `usageOff`, when set, says it is `SHOW_USAGE` and not the setting.
 * A walk the projection left uncorrected
 * (`forecastConfidence: 'none'`) is the same situation reached another way: it walks flat, so it likewise reports `confidence: 'none'` while
 * still returning the learned cells.
 */
export function shapeUsageProfile(opts: UsageRecording & {
  state: ProfileState;
  weekly: RateLimit | null;
  nowMs: number;
  offsetMinutes: number;
}): UsageProfileResponse {
  const { recording, usageOff, state, weekly, nowMs, offsetMinutes } = opts;
  const profile = deriveProfile(state);

  const cells: UsageProfileCell[] = state.buckets.map((b, hourOfWeek) => {
    const stamp = b.weekStamp;
    return {
      hourOfWeek,
      weight: profile.weights[hourOfWeek],
      observedMin: b.lifetimeObservedMin,
      // Observed weeks after the one this bucket last saw traffic in — the same
      // count the fold's decay applies. `observedWeeks` never holds a future
      // week, so "after the stamp" already means "up to now".
      staleWeeks: stamp === null ? 0 : state.observedWeeks.filter((w) => w > stamp).length,
      pendingObservedMin: b.observedMin,
      pendingActiveMin: b.activeMin
    };
  });

  const rate = weekly?.ratePerHour ?? null;
  const resetsAtMs = weekly?.resetsAt ? Date.parse(weekly.resetsAt) : Number.NaN;
  // The window's own two facts, reported whether or not a walk can be run:
  // the forecast page states them before any projection, so they follow the
  // *limits* being readable, not the profile being usable.
  const utilizationPct = typeof weekly?.utilization === 'number' ? weekly.utilization : null;
  const resetsAt = Number.isFinite(resetsAtMs) ? new Date(resetsAtMs).toISOString() : null;
  // Ordered, not combined: the strip states *which* precondition is missing, so
  // "there is nothing to draw" reads as a state rather than as a broken panel.
  // The two recording gates first, the outer one leading — with either shut
  // nothing else has been measured. The utilization before the rate: limits
  // nobody has read always come without a rate. A null rate on a used window is
  // one not measured yet, never idleness (#951). The reset time last: just after
  // a reset the window reads 0% with neither, and there "nothing spent yet" is
  // the true cause.
  const absent: UsageProfileResponse['walkAbsent'] =
    usageOff ? 'usage-off'
      : !recording ? 'recording-off'
        : utilizationPct === null ? 'no-window'
          : rate === null && utilizationPct > 0 ? 'measuring'
            : rate === null || rate <= 0 ? 'no-rate'
              : !Number.isFinite(resetsAtMs) ? 'no-window'
                : null;

  if (absent !== null) {
    return {
      cells,
      offsetMinutes,
      globalMean: profile.globalMean,
      confidence: recording ? confidenceOf(profile) : 'none',
      recording,
      ...(usageOff ? { usageOff } : {}),
      walk: [],
      exhaustAt: null,
      walkAbsent: absent,
      utilizationPct,
      resetsAt,
      // No walk, so no slices to weigh — null rather than 0, which would read
      // as a measured "never active".
      dutyCycle: null
    };
  }

  // Follow the projection's decision rather than re-deciding it: `usage-pace.ts` shapes the walk only when it corrected the wall slope into an
  // active rate, and says so with `forecastConfidence`. An absent field keeps the shaped walk — every walkable weekly limit it returns carries one.
  const flat = weekly!.forecastConfidence === 'none';
  const walked = walkForward({
    nowMs,
    utilization: weekly!.utilization as number,
    activeRatePerHour: rate as number,
    profile: flat ? flatProfile(1) : profile,
    resetsAtMs,
    offsetMinutes
  });
  return {
    cells,
    offsetMinutes,
    globalMean: profile.globalMean,
    // The confidence of the forecast this body walks: a flat walk used none of the grid, so it reports 'none', the value the header strip reads.
    confidence: flat ? 'none' : confidenceOf(profile),
    recording,
    walk: walked.steps.map((x) => ({
      t: new Date(x.tMs).toISOString(),
      gain: x.gain,
      cum: x.cum,
      weight: x.weight,
      // flatProfile trusts all 168 hours, so its steps would all read as measured; none of them is.
      learned: flat ? false : x.learned,
      hourOfWeek: x.hw
    })),
    exhaustAt: walked.exhaustAtMs == null ? null : new Date(walked.exhaustAtMs).toISOString(),
    // A walked window has nothing absent to report; the field is the negative
    // space of `walk`, so a non-empty walk always pairs with null.
    walkAbsent: null,
    utilizationPct,
    resetsAt,
    dutyCycle: walked.dutyCycle
  };
}

/**
 * An honest empty body — no ledger yet, recording off, or a failed fit.
 *
 * `coverage` is present and zeroed rather than absent: the counters have no
 * nulls, so "nothing measured" is a row of measured zeros, and an optional
 * field here would push a null check into the card for a state that cannot
 * happen. `startProvable` is false because nothing was read to prove it.
 */
function zeroCoverage(): UsageCoverage {
  return {
    movedPct: 0, pricedPct: 0, mixedPct: 0, externalPct: 0,
    preLedgerPct: 0, missingPct: 0, partialPct: 0,
    recorderBreakHours: 0, startProvable: false
  };
}

/** The rates body with nothing measured: recording off, and the route's fail-open path. */
export function emptyRates(nowMs: number, recording: boolean, error?: true): UsageRatesResponse {
  return {
    generatedAt: new Date(nowMs).toISOString(),
    recording,
    models: [],
    windows: 0,
    externalSharePct: null,
    coverage: zeroCoverage(),
    // `weeklyRecorded` is false because nothing was read to say otherwise — the
    // same reasoning as `startProvable`, and not a claim that the record is old.
    weeklyRecorded: false,
    weeklyCoverage: zeroCoverage(),
    weeklyExternalSharePct: null,
    boost: emptyBoost(),
    ...(error ? { error: true } : {})
  };
}

/** The history body with nothing read: empty series and one gap over the range. `error` marks the route's fail-open path. */
export function emptyHistory(days: number, sinceMs: number, nowMs: number, error?: true): UsageHistoryResponse {
  return {
    recording: false, days, sinceT: sinceMs, nowT: nowMs, bucketMs: 60_000, fiveHour: [], weekly: [], gaps: [{ fromT: sinceMs, toT: nowMs }],
    ...(error ? { error: true } : {})
  };
}

/**
 * Shape one `GET /api/usage/rates` body. Pure — no clock, no disk — so the
 * arithmetic and every honesty rule are testable (test/api/api-usage-rates.test.ts).
 *
 * One row per model that either owns an attributable interval **or** is
 * identified by the one-term joint fit, richest evidence first: the model you
 * actually use should not sit under a model you tried once. A model with
 * neither still gets no row at all — there is nothing to say about it yet, and
 * a row of nulls reads as a broken fit rather than as an absence of evidence.
 *
 * The fitted-only case is the one the second half of that rule exists for: a
 * model used only as a subagent beside a driver model never holds `DOMINANCE`
 * of a window, and the card used to omit it entirely. Its separated rate still
 * reads every usable window; as the minor partner it usually comes out `thin`
 * with null rates and its counters carried — honest, and not special-cased.
 */
export function shapeUsageRates(opts: {
  recording: boolean;
  samples: UsageSample[];
  ledger: LedgerLine[];
  nowMs: number;
  /**
   * When recording provably began, or null when the ledger cannot prove it.
   * A parameter rather than a read, so this stays pure.
   */
  ledgerStartMs: number | null;
  /** The 5-hour intervals already joined from `samples` and `ledger`, when the caller needed them first (`serveUsageRates`); else joined here. */
  intervals?: Interval[];
  /** The neighbours' error bands, when the caller awaited them ({@link separationBands}); else the sync memo's. */
  bands?: ReadonlyMap<string, ErrorBand>;
}): UsageRatesResponse {
  const { recording, samples, ledger, nowMs, ledgerStartMs: startMs } = opts;
  if (!recording) return emptyRates(nowMs, false);

  const intervals = opts.intervals ?? joinIntervals(samples, ledger, startMs);
  const models = new Set<string>();
  for (const interval of intervals) {
    if (typeof interval.kind === 'object') models.add(interval.kind.model);
  }

  // The joint fit runs over the same current window the separated rate reports,
  // so a row's two numbers never describe different spans.
  const cur = currentRange(nowMs);
  const fitted = fitRates(intervals, cur.sinceMs, cur.untilMs);
  for (const model of fitted.keys()) models.add(model);

  // The weekly set, built once. Paired tick to tick rather than sample to
  // sample — see `joinWeeklyIntervals`, where the 6.5×–10.4× underestimate that
  // consecutive pairing produces is measured. Fitted over the *same* 3-day
  // window as everything above: this card refuses to put two figures spanning
  // different windows side by side.
  const weeklyIntervals = joinWeeklyIntervals(samples, ledger, startMs);
  const weeklyFitted = fitRates(weeklyIntervals, cur.sinceMs, cur.untilMs, WEEKLY_FLOORS);
  // A model priced only weekly still gets a row, exactly as a fitted-only model
  // already does.
  for (const interval of weeklyIntervals) {
    if (typeof interval.kind === 'object') models.add(interval.kind.model);
  }
  for (const model of weeklyFitted.keys()) models.add(model);

  // One subtraction basis for every row and every day cell, the 3-day fit reused.
  const ctx = separationContext(intervals, nowMs, fitted, opts.bands);

  const rows: ModelRateRow[] = [...models]
    .map((model) => {
      const fit = fitted.get(model);
      const drift = driftRow(intervals, model, nowMs, ctx);
      const weeklyPooled = rateFor(
        weeklyIntervals, model, cur.sinceMs, cur.untilMs, WEEKLY_FLOORS
      );
      const weeklyFit = weeklyFitted.get(model);
      // The evidence survives the refusal, as the 5-hour row's already does:
      // "10 windows over 2 days, still thin" and "nothing at all" are different
      // statements and the card says which.
      const weeklyEvidence = poolRate(weeklyIntervals, model, cur.sinceMs, cur.untilMs);
      return {
        ...drift,
        fittedWeightedPerPct: fit?.weightedPerPct ?? null,
        // Against the pooled rate the row already publishes, so the number the
        // card compares is the number the card shows.
        fitDeviationPct: fitDeviation(fit?.weightedPerPct ?? null, drift.weightedPerPct),
        weekly: {
          weightedPerPct: weeklyPooled?.weightedPerPct ?? null,
          rawPerPct: weeklyPooled?.rawPerPct ?? null,
          fittedWeightedPerPct: weeklyFit?.weightedPerPct ?? null,
          verdict: weeklyPooled === null ? ('thin' as const) : ('fitted' as const),
          intervals: weeklyEvidence?.intervals ?? 0,
          utilSum: weeklyEvidence?.utilSum ?? 0,
          days: weeklyEvidence?.days ?? 0
        },
        // The days the two figures above were pooled from, judged against the
        // same baseline the badge is — so the cells and the verdict cannot
        // disagree about what a day was compared to.
        daily: dailyRates(intervals, model, nowMs, startMs, drift.baselineWeightedPerPct, ctx)
      };
    })
    // On the **5-hour** `utilSum`, unchanged: a weekly-only model sorts last,
    // as a fitted-only model already does.
    .sort((a, b) => b.utilSum - a.utilSum || a.model.localeCompare(b.model));

  // Over the whole fitted horizon, not just the trailing window: it describes
  // how much of everything behind these numbers had to be thrown away.
  const share = externalShare(intervals, nowMs - BASELINE_MS, Number.POSITIVE_INFINITY);

  // Deliberately the same horizon as `externalSharePct` above: two disclosure
  // figures on one card that quietly spanned different windows would be a
  // defect, not a nuance.
  const buckets = coverageBreakdown(intervals, nowMs - BASELINE_MS, Number.POSITIVE_INFINITY);
  const breakMs = ledgerBreakMs(ledger, nowMs - BASELINE_MS, Number.POSITIVE_INFINITY);

  // Same horizon again for the weekly disclosure figures, for the same reason.
  const weeklyBuckets = coverageBreakdown(
    weeklyIntervals, nowMs - BASELINE_MS, Number.POSITIVE_INFINITY
  );
  const weeklyShare = externalShare(
    weeklyIntervals, nowMs - BASELINE_MS, Number.POSITIVE_INFINITY
  );

  return {
    generatedAt: new Date(nowMs).toISOString(),
    recording: true,
    models: rows,
    windows: distinctWindows(intervals, cur.sinceMs, cur.untilMs, models),
    externalSharePct: share === null ? null : share * 100,
    coverage: {
      movedPct: buckets.moved,
      pricedPct: buckets.priced,
      mixedPct: buckets.mixed,
      externalPct: buckets.external,
      preLedgerPct: buckets.preLedger,
      missingPct: buckets.gap,
      partialPct: buckets.partial,
      recorderBreakHours: breakMs / 3_600_000,
      startProvable: startMs !== null
    },
    // Read off the samples, not the intervals: a record that carries weekly
    // readings whose counter simply never moved yields no intervals at all, and
    // that is a different state from a record written before the field existed.
    weeklyRecorded: samples.some((sample) => sample.week !== undefined),
    weeklyCoverage: {
      movedPct: weeklyBuckets.moved,
      pricedPct: weeklyBuckets.priced,
      mixedPct: weeklyBuckets.mixed,
      externalPct: weeklyBuckets.external,
      preLedgerPct: weeklyBuckets.preLedger,
      missingPct: weeklyBuckets.gap,
      partialPct: weeklyBuckets.partial,
      recorderBreakHours: breakMs / 3_600_000,
      startProvable: startMs !== null
    },
    weeklyExternalSharePct: weeklyShare === null ? null : weeklyShare * 100,
    // Off the 5-hour intervals already built above — no second join, no second read.
    boost: detectBoost(intervals, nowMs)
  };
}
