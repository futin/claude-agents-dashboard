/**
 * usage-rate.ts — what one percent of the 5-hour window is worth, per model.
 *
 * Joins `.usage-history.jsonl` (percent) with `.usage-ledger.jsonl` (tokens)
 * into intervals and fits rates per model over them. Pure — no clock, no disk,
 * everything injected.
 *
 * Four estimators, not all reading the same set of those intervals: the pooled
 * ratio takes only intervals one model owns outright, and the separated rate and
 * the two joint fits take the mixed and idle ones too. So "which intervals are
 * discarded" is a property of the estimator. The table of each one's set is in
 * `docs/subsystems/usage-rates.md` §Which intervals count. The discipline they
 * share is refusal: publishing nothing rather than a number the evidence does not
 * carry.
 */

import { setImmediate as yieldToLoop } from 'node:timers/promises';

import { sameWindow } from './usage-history.js';
import type { UsageSample } from './usage-history.js';
import { addCounts, emptyCounts, rawTokens, scaleCounts, weightedTokens } from './usage-ledger.js';
import type { LedgerLine, TokenCounts } from './usage-ledger.js';
import { HEADLESS_ENTRYPOINT } from './entrypoint.js';
import type {
  ModelDayRate, ModelDayState, ModelRateSurface, ModelSurfaceRate, ModelThinReason
} from '../../shared/types.js';

/** Weighted share of an interval one model must hold to own it. */
export const DOMINANCE = 0.9;

/** Matches `shouldWrite`'s epsilon, so a sample the history log thought unchanged is never fitted on. */
export const IDLE_EPS = 0.01;

/** A percent is ~a million weighted tokens, so a rise backed by less was another device. */
export const EXTERNAL_WEIGHTED_MAX = 5_000;

/**
 * The same threshold for a point of the **weekly** window. **Provisional.**
 *
 * Derived by holding the proportion the 5-hour constant already has:
 * {@link EXTERNAL_WEIGHTED_MAX} is 5 000 against this machine's measured 0.192 M
 * weighted per 5-hour point, i.e. 2.6% of a point's worth, and 2.6% of 1.78 M is
 * ~46 000 — rounded to 45 000.
 *
 * 1.78 M is the **lower** of the two clean weekly estimates measured on
 * 2026-09-06 (the bracket was 1.8 M–2.8 M weighted per weekly point), and the
 * lower one on purpose: too high a threshold discards real intervals as another
 * device's spend, and refusing real data is the more expensive error here
 * because weekly points are scarce.
 *
 * That bracket comes from a week in which Anthropic reset the weekly counter
 * **twice** off-cadence (2026-09-01 and 2026-09-04), so it is not a settled
 * figure. Re-derive this constant from the first normal week of recorded weekly
 * data — and if that week is abnormal too, leave it provisional rather than
 * re-deriving from a second bad one.
 */
export const EXTERNAL_WEIGHTED_MAX_WEEKLY = 45_000;

/**
 * Below this the recorder missed minutes we would otherwise price — the interval is unpriced. Not loosened for the weekly set, where a laptop that sleeps
 * makes about one `partial` interval a night: most of that span has no ledger, so whether another device spent in it cannot be known. The card discloses it.
 */
export const LEDGER_COVERAGE_MIN = 0.8;

/**
 * The three kinds whose tokens are missing by construction — and they are three
 * because the reasons differ, not the arithmetic:
 *
 * - `pre-ledger` — the span provably predates the ledger. Benign, and it ages
 *   out of every window on its own; nothing is broken.
 * - `gap` — recording had begun and covered *none* of the span: the recorder
 *   was down. This is the only one of the three that reports a fault.
 * - `partial` — the recorder ran but covered under {@link LEDGER_COVERAGE_MIN}
 *   of the span, so the tokens are there but incomplete.
 */
export type UnpricedKind = 'pre-ledger' | 'gap' | 'partial';

/** What an interval turned out to be. Only `{model}` is ever fitted on; the rest are named separately because they mean different things. */
export type IntervalKind = 'idle' | 'external' | 'mixed' | UnpricedKind | { model: string };

/**
 * Is this a kind no rate may ever be fitted on?
 *
 * **Every consumer asks through here rather than naming a kind.** The two sites
 * that used to compare against `'gap'` literally behaved differently under the
 * split — one fails closed, the other fails *open* and would have quietly
 * admitted `pre-ledger` and `partial` intervals into the two-term fit.
 */
export function isUnpriced(kind: IntervalKind): boolean {
  return kind === 'pre-ledger' || kind === 'gap' || kind === 'partial';
}

/** One consecutive pair of history samples, with the tokens spent between them. */
export interface Interval {
  fromT: number;
  toT: number;
  /** Utilization percentage points gained. Never negative — a drop is discarded. */
  dUtil: number;
  tok: Record<string, TokenCounts>;
  /**
   * Requests per model over the same span, pro-rated at the edges exactly like
   * `tok`. Only meaningful when {@link Interval.reqUsable} is true.
   */
  req: Record<string, number>;
  /**
   * Whether every ledger line behind `req` actually recorded a count.
   *
   * One line that did not poisons the whole interval: a partial count fitted as
   * if it were whole understates the per-request term by an unknown amount,
   * which is worse than dropping the interval from the two-term fit. Token
   * totals are unaffected either way.
   */
  reqUsable: boolean;
  kind: IntervalKind;
  /**
   * Which session surface spent the owning model's tokens here, when one holds
   * {@link DOMINANCE} of them — absent otherwise, and on every interval built
   * from ledger lines written before surfaces were recorded. Only a model-owned
   * interval ever carries one. See {@link mixAdjustedDeviation} for why (bug-23).
   */
  surface?: ModelRateSurface;
  /**
   * Each model's own dominant surface: the one holding {@link DOMINANCE} of
   * *that model's* weighted tokens here, whatever the interval's kind — a
   * mixed interval has no owner but every model in it still spent from some
   * surface. Absent when no model has one. The separated estimator stratifies
   * on this; `surface` above stays the owner-only field bug-23 pinned.
   */
  modelSurfaces?: Record<string, ModelRateSurface>;
}

/**
 * The two surfaces a rate is stratified by, from the transcript `entrypoint`:
 * the `sdk-cli` label against everything else. A billing class, not session
 * ownership, so deliberately not `scan.ts`' `sessionSurface`: a spawn stamped
 * `claude-agents-dashboard` (`SPAWN_OWN_ENTRYPOINT`) is a dashboard session but
 * reportedly draws on the window at the interactive rate (anthropics/claude-code#97074),
 * and filing it under headless would blend two rates into one.
 */
export function rateSurface(entrypoint: string): ModelRateSurface {
  return entrypoint === HEADLESS_ENTRYPOINT ? 'headless' : 'interactive';
}

/** Fixed order, so a row's surfaces never reshuffle between polls. */
export const RATE_SURFACES: readonly ModelRateSurface[] = ['interactive', 'headless'];

export function totalWeighted(tok: Record<string, TokenCounts>): number {
  let sum = 0;
  for (const [model, counts] of Object.entries(tok)) sum += weightedTokens(counts, model);
  return sum;
}

/**
 * Which model owns this interval, or null when none holds {@link DOMINANCE}.
 *
 * Dominance rather than decomposing mixed intervals: one equation per interval
 * is under-determined exactly when it matters (two models always used together),
 * and a wrong split is indistinguishable from drift.
 */
export function dominantModel(tok: Record<string, TokenCounts>): string | null {
  const total = totalWeighted(tok);
  if (total <= 0) return null;
  for (const [model, counts] of Object.entries(tok)) {
    if (weightedTokens(counts, model) / total >= DOMINANCE) return model;
  }
  return null;
}

/**
 * The ledger's overlap with `[fromT, toT]`: tokens summed, milliseconds covered.
 *
 * Overlap-weighted, not whole-lines-only: the two logs are written on different
 * grids, and against real logs the whole-lines rule classified **759 of 759**
 * intervals as `gap`. Edge ticks are split pro rata — the one approximation
 * here, bounded by two ticks per interval.
 *
 * **Request counts are pro-rated as a float, exactly like tokens.** A count is
 * an integer event stream, so half a tick's requests is not a thing that
 * happened; the alternative — attributing a straddling tick's count whole to
 * one side — would make the two regressors disagree about the same two edge
 * minutes, and it is their *ratio* the two-term fit measures. A fractional
 * count is unbiased under the same uniform-spend assumption the tokens already
 * make, and bounded by the same two ticks per interval.
 *
 * **A sorted ledger is walked, not scanned** (#540): the full scan made the rates route O(samples × ledger lines), ~2.3 s of `joinIntervals` on this
 * machine's 17,032 ledger lines (2026-11-24). With `index.sorted`, the walk starts at the first line with `t > fromT` — a line ending at or before `fromT`
 * cannot overlap — and stops at the first with `t >= toT + index.maxSpan`, since from there every line began at or after `toT`. The bound is
 * `toT + maxSpan`, not `toT`: lines may overlap, and one ending past `toT` can still have begun inside the interval. Inside the window every line takes the
 * same test and arithmetic as the scan, in ledger order, so every float sums in the same order. An unsorted ledger (a hand-made fixture,
 * `scripts/rates-audit.ts`' rebuilt lines) gets the full scan; sorting a copy would reorder the sums.
 */
export function gather(ledger: LedgerLine[], index: LedgerIndex, fromT: number, toT: number): {
  tok: Record<string, TokenCounts>;
  req: Record<string, number>;
  reqUsable: boolean;
  /** Per model, per surface class — only what the lines attributed to one. */
  sur: Record<string, Partial<Record<ModelRateSurface, TokenCounts>>>;
  coveredMs: number;
} {
  const tok: Record<string, TokenCounts> = {};
  const req: Record<string, number> = {};
  const sur: Record<string, Partial<Record<ModelRateSurface, TokenCounts>>> = {};
  let reqUsable = true;
  let coveredMs = 0;
  let start = 0;
  let stopT = Infinity;
  if (index.sorted) {
    let hi = ledger.length;
    while (start < hi) {
      const mid = (start + hi) >>> 1;
      if (ledger[mid].t <= fromT) start = mid + 1;
      else hi = mid;
    }
    stopT = toT + index.maxSpan;
  }
  for (let i = start; i < ledger.length; i++) {
    const line = ledger[i];
    if (line.t >= stopT) break;
    const span = line.t - line.prevT;
    if (span <= 0) continue;
    const overlapMs = Math.min(toT, line.t) - Math.max(fromT, line.prevT);
    if (overlapMs <= 0) continue;
    coveredMs += overlapMs;
    const share = overlapMs / span;
    for (const [model, counts] of Object.entries(line.tok)) {
      const bucket = tok[model] ?? (tok[model] = emptyCounts());
      addCounts(bucket, share === 1 ? counts : scaleCounts(counts, share));
      // A line with no `req` at all only poisons the interval if it also
      // carries spend: zero tokens is zero requests, since an event with no
      // tokens is never recorded in the first place.
      const n = line.req?.[model];
      if (n === undefined) reqUsable = false;
      else req[model] = (req[model] ?? 0) + n * share;
    }
    for (const [model, bySurface] of Object.entries(line.sur ?? {})) {
      const into = sur[model] ?? (sur[model] = {});
      for (const [entrypoint, counts] of Object.entries(bySurface)) {
        const cls = rateSurface(entrypoint);
        addCounts(into[cls] ?? (into[cls] = emptyCounts()), share === 1 ? counts : scaleCounts(counts, share));
      }
    }
  }
  return { tok, req, reqUsable, sur, coveredMs };
}

/** What {@link gather} needs to walk a window instead of scanning: built once per join call, never cached across calls. */
export interface LedgerIndex {
  /** `t` never decreases along the ledger. A `NaN` reads as unsorted, so it gets the scan. */
  sorted: boolean;
  /** The longest `t - prevT` over lines with a positive span; 0 when there are none. */
  maxSpan: number;
}

export function indexLedger(ledger: LedgerLine[]): LedgerIndex {
  let sorted = true;
  let maxSpan = 0;
  for (let i = 0; i < ledger.length; i++) {
    const line = ledger[i];
    if (i > 0 && !(ledger[i - 1].t <= line.t)) sorted = false;
    const span = line.t - line.prevT;
    if (span > maxSpan) maxSpan = span;
  }
  return { sorted, maxSpan };
}

/**
 * The surface that spent at least {@link DOMINANCE} of the owning model's
 * weighted tokens, or undefined. The denominator is the model's whole `tok`,
 * not its attributed part, so an interval stitched from pre-surface ledger
 * lines is unattributed rather than judged on whichever sliver was recorded.
 */
function surfaceOf(
  kind: IntervalKind, tok: Record<string, TokenCounts>,
  sur: Record<string, Partial<Record<ModelRateSurface, TokenCounts>>>
): ModelRateSurface | undefined {
  if (typeof kind !== 'object') return undefined;
  return modelSurfaceOf(kind.model, tok, sur);
}

/** One model's dominant surface over its own whole `tok` — {@link surfaceOf}'s rule, for any model. */
function modelSurfaceOf(
  model: string, tok: Record<string, TokenCounts>,
  sur: Record<string, Partial<Record<ModelRateSurface, TokenCounts>>>
): ModelRateSurface | undefined {
  const total = tok[model] ? weightedTokens(tok[model], model) : 0;
  if (total <= 0) return undefined;
  for (const surface of RATE_SURFACES) {
    const counts = sur[model]?.[surface];
    if (counts && weightedTokens(counts, model) / total >= DOMINANCE) return surface;
  }
  return undefined;
}

/**
 * `surface` and `modelSurfaces` as optional keys — absent, never `undefined`
 * or `{}`, so fixtures compare cleanly.
 */
function withSurface(
  interval: Interval, tok: Record<string, TokenCounts>,
  sur: Record<string, Partial<Record<ModelRateSurface, TokenCounts>>>
): Interval {
  const surface = surfaceOf(interval.kind, tok, sur);
  const modelSurfaces: Record<string, ModelRateSurface> = {};
  for (const model of Object.keys(tok)) {
    const own = modelSurfaceOf(model, tok, sur);
    if (own !== undefined) modelSurfaces[model] = own;
  }
  let out = interval;
  if (surface !== undefined) out = { ...out, surface };
  if (Object.keys(modelSurfaces).length > 0) out = { ...out, modelSurfaces };
  return out;
}

/**
 * Which of the six kinds this interval is, coverage first.
 *
 * Under-covered spans split three ways, in this order: provably before
 * recording began, then nothing recorded at all, then something but not enough.
 * Two boundary choices are deliberate and pinned by tests:
 *
 * - The pre-ledger test is on `toT`, not `fromT`. An interval that *straddles*
 *   the start of recording is not provably unrecorded, so it falls through to
 *   `gap`/`partial` on its actual coverage. That overstates the recorder-down
 *   bucket by at most one interval per install; testing `fromT` instead would
 *   swallow a genuine hole that happens to abut the boundary.
 * - `ledgerStartMs === null` — no ledger, or one that may have rotated —
 *   collapses `pre-ledger` into `gap`. The conservative reading, and the honest
 *   direction to fail in.
 */
function classify(
  dUtil: number,
  tok: Record<string, TokenCounts>,
  coveredMs: number,
  durationMs: number,
  toT: number,
  ledgerStartMs: number | null,
  /**
   * What a point of *this* window is worth, roughly — the floor under which a
   * rise was somebody else's device. Defaulted so `joinIntervals` is
   * behaviourally untouched; the weekly join passes
   * {@link EXTERNAL_WEIGHTED_MAX_WEEKLY}, which is ~9× larger because a weekly
   * point is worth ~9× a 5-hour one.
   */
  externalMax: number = EXTERNAL_WEIGHTED_MAX
): IntervalKind {
  if (coveredMs / durationMs >= LEDGER_COVERAGE_MIN) {
    if (dUtil <= IDLE_EPS) return 'idle';
    if (totalWeighted(tok) < externalMax) return 'external';
    const model = dominantModel(tok);
    return model === null ? 'mixed' : { model };
  }
  if (ledgerStartMs !== null && toT <= ledgerStartMs) return 'pre-ledger';
  if (coveredMs <= 0) return 'gap';
  return 'partial';
}

/**
 * Pair consecutive samples into classified intervals.
 *
 * A pair survives only inside one window and only rising, and is dropped rather
 * than clamped — a clamped interval contributes tokens with no price. An
 * out-of-order pair is discarded, not sorted: upstream is wrong.
 *
 * `ledgerStartMs` is when recording provably began (`ledgerStartMs()` in
 * `usage-ledger.ts`), and it only ever separates `pre-ledger` from `gap`.
 * Optional and null by default so a caller with no answer — a probe, a test —
 * gets the conservative classification rather than a compile error.
 */
export function joinIntervals(
  samples: UsageSample[], ledger: LedgerLine[], ledgerStartMs: number | null = null
): Interval[] {
  const out: Interval[] = [];
  const index = indexLedger(ledger);
  for (let i = 1; i < samples.length; i++) {
    const from = samples[i - 1];
    const to = samples[i];
    const durationMs = to.t - from.t;
    if (durationMs <= 0) continue;
    if (!sameWindow(from.resetsAt, to.resetsAt)) continue;
    const dUtil = to.utilization - from.utilization;
    if (dUtil < 0) continue;

    const { tok, req, reqUsable, sur, coveredMs } = gather(ledger, index, from.t, to.t);
    const kind = classify(dUtil, tok, coveredMs, durationMs, to.t, ledgerStartMs);
    out.push(withSurface({ fromT: from.t, toT: to.t, dUtil, tok, req, reqUsable, kind }, tok, sur));
  }
  return out;
}

/**
 * The same join over the **weekly** window, paired **tick to tick** — and that
 * pairing is the whole of this function's reason to exist.
 *
 * The history log writes a line whenever the *5-hour* counter moves: about one
 * line per 7 minutes overall, one per ~3 minutes during active work. Several
 * such lines land between two weekly ticks, so pairing consecutive samples the
 * way {@link joinIntervals} does hands almost every tick's tokens to intervals
 * with `dUtil = 0` — classified `idle`, excluded from the pool — and leaves the
 * one ticking interval holding a fraction of them. **Measured** by replaying
 * this machine's real logs with a synthetic weekly series at 8 / 10 / 14
 * five-hour points per weekly point: consecutive pairing yields 0.265 / 0.241 /
 * 0.296 M weighted per point where tick-to-tick pairing over identical input
 * yields 1.726 / 2.153 / 3.092 M. The published rate reads **6.5× to 10.4× too
 * low**.
 *
 * **No evidence floor can catch that.** Both pairings produce the same number of
 * owned intervals and the same cumulative points; only the token numerator
 * differs, so every counter the card shows as evidence looks healthy while the
 * rate is an order of magnitude wrong. Hence the pairing, rather than a floor.
 *
 * Four rules on the walk, each load-bearing:
 *
 * - A sample with no `week` is **skipped**: it carries no weekly reading, so it
 *   can neither open, close nor split a run. Every line written before the
 *   record was widened is such a sample.
 * - A weekly **window change** closes the run without emitting — utilization is
 *   cumulative only *within* one window — exactly as `joinIntervals` does on the
 *   5-hour stamp, and via the same {@link sameWindow} slack.
 * - A weekly utilization **drop** closes the run without emitting too, whether
 *   or not the stamp moved. Not defensive coding: this account saw the counter
 *   zeroed mid-window twice in one week (85% → 0 on 2026-09-04). If Anthropic
 *   republishes `resetsAt` with the reset, `sameWindow` catches it; if it zeroes
 *   the counter and leaves the stamp alone, only this rule does. Discarded and
 *   never clamped — a clamped interval contributes tokens with no price, and a
 *   negative one would poison the pooled sum.
 * - The trailing partial run — tokens spent since the last tick, with no tick
 *   yet — is not emitted. That is censoring, not bias: one interval per window.
 *
 * Returns the **same** `Interval` shape, so every downstream estimator — `pool`,
 * `rateFor`, `explainRates`, `coverageBreakdown`, `externalShare` — is reused
 * unchanged. Edge-tick pro-rating inside {@link gather} is a *smaller* relative
 * approximation here than at 5-hour grain: two ~88-second ledger ticks against
 * an interval of an hour or more.
 */
export function joinWeeklyIntervals(
  samples: UsageSample[], ledger: LedgerLine[], ledgerStartMs: number | null = null
): Interval[] {
  const out: Interval[] = [];
  /** The sample the current run opened at — the last one that *changed* the weekly reading. */
  let held: UsageSample | null = null;
  let heldWeek: NonNullable<UsageSample['week']> | null = null;
  const index = indexLedger(ledger);

  for (const sample of samples) {
    const week = sample.week;
    if (week === undefined) continue;
    if (held === null || heldWeek === null) {
      held = sample;
      heldWeek = week;
      continue;
    }
    if (!sameWindow(heldWeek.resetsAt, week.resetsAt)) {
      held = sample;
      heldWeek = week;
      continue;
    }
    const dUtil = week.utilization - heldWeek.utilization;
    if (dUtil < -IDLE_EPS) { // the mid-window reset
      held = sample;
      heldWeek = week;
      continue;
    }
    // Still inside one tick: the run continues, and its anchor does not move —
    // that is what collapses a run of flat samples into the interval that ends
    // at the tick, carrying all of the tokens spent across them.
    if (dUtil <= IDLE_EPS) continue;
    const durationMs = sample.t - held.t;
    // Out of order: upstream is wrong. Skip it rather than anchoring the run to
    // an earlier instant than the one it already holds.
    if (durationMs <= 0) continue;

    const { tok, req, reqUsable, sur, coveredMs } = gather(ledger, index, held.t, sample.t);
    const kind = classify(
      dUtil, tok, coveredMs, durationMs, sample.t, ledgerStartMs,
      EXTERNAL_WEIGHTED_MAX_WEEKLY
    );
    out.push(withSurface({ fromT: held.t, toT: sample.t, dUtil, tok, req, reqUsable, kind }, tok, sur));
    held = sample;
    heldWeek = week;
  }
  return out;
}

// ── Rates, baselines and drift ───────────────────────────────────────────────

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** How far back the baseline reaches. */
export const BASELINE_MS = 17 * DAY_MS;
/** The trailing span compared against that baseline. */
export const CURRENT_MS = 3 * DAY_MS;

/** Wide on purpose: a badge that cries drift at ±5% is ignored within a week. */
export const DRIFT_PCT = 20;

/** Wider still, and never called drift — raw moves whenever the token mix does. */
export const RAW_SHIFT_PCT = 25;

/**
 * Share of the current window's moved points that must sit in intervals with a
 * surface *and* that surface's own baseline before {@link mixAdjustedDeviation}
 * answers. The same 0.8 as {@link LEDGER_COVERAGE_MIN}, for the same reason: a
 * figure resting on four-fifths of the evidence is a measurement, and one
 * resting on less is a guess about the rest.
 */
export const SURFACE_COVERAGE_MIN = 0.8;

/** What a rate needs before it is worth reporting. */
export interface RateFloors {
  /** Distinct intervals behind the fit. */
  minIntervals: number;
  /** Cumulative utilization percentage points behind it. */
  minUtil: number;
  /**
   * Distinct UTC dates behind it. Required rather than optional: an optional
   * floor defaults to off, and defaulting to off is the defect this exists for.
   */
  minDays: number;
}

/**
 * All three floors, because each alone is fooled: 200 intervals of 0.02% is a
 * rounding-error rate, one interval covering 20% is unrepeated, and 60
 * intervals from one morning are a single day's habit wearing a fortnight's
 * clothes. Current is looser on the first two only because its window is a
 * fifth of the baseline's span.
 *
 * The day floors are 7 and 2 because that is the cheapest pair putting the
 * measured day-to-day dispersion of this machine's own rates (cv ≈ 24%, so a
 * 1σ deviation error of `√(cv²/7 + cv²/2)` ≈ 19.2%) under {@link DRIFT_PCT}.
 * 7 is also half the baseline window's 14-day width, so a verdict now needs a
 * baseline that is at least half-populated.
 */
export const BASELINE_FLOORS: RateFloors = { minIntervals: 30, minUtil: 15, minDays: 7 };
export const CURRENT_FLOORS: RateFloors = { minIntervals: 10, minUtil: 5, minDays: 2 };

/**
 * What a **weekly** rate needs — {@link CURRENT_FLOORS} with exactly one
 * deliberate change, and the 5-hour values are not simply reused.
 *
 * `minUtil` is 5 → **10**. Quantization is not what forces it: the pooled ratio
 * is `Σtokens / Σ dUtil`, and inside one window instance the ~1-point rounding
 * in `Σ dUtil` telescopes to `u_end − u_start`, a total error of ≤ 1 point
 * however many intervals it spans. 10 points bounds that at ≤ 10% and is
 * ~18–28 M weighted tokens on the measured bracket — a real measurement rather
 * than a rounding artefact.
 *
 * `minDays` stays 2 and **must never exceed the fit window's span in days**
 * ({@link CURRENT_MS}, 3): a floor that cannot be met is a column that never
 * fills. The weekly fit deliberately runs over the same 3-day
 * {@link currentRange} the 5-hour column reports — this card refuses to put two
 * figures spanning different windows side by side, and 3 days carries ample
 * weekly evidence (40–85 points on recent use; ~42 even at the ~14 points/day a
 * 7-day window capped at 100% allows).
 */
export const WEEKLY_FLOORS: RateFloors = { minIntervals: 10, minUtil: 10, minDays: 2 };

/** One fitted rate, with the evidence it rests on. */
export interface ModelRate {
  /** Weighted tokens per percentage point — the drift quantity. */
  weightedPerPct: number;
  /** Raw tokens per percentage point — the courtesy translation. */
  rawPerPct: number;
  intervals: number;
  utilSum: number;
  /** Distinct UTC dates those intervals fall on — the span, not the count. */
  days: number;
}

export type ModelRateVerdictKind = 'drift' | 'stable' | 'mix-shift' | 'surface-shift' | 'thin';

/** One model's row: current rate, baseline, and what the comparison says. */
export interface DriftRow {
  model: string;
  rawPerPct: number | null;
  weightedPerPct: number | null;
  baselineWeightedPerPct: number | null;
  /** Signed percent change of the weighted rate against baseline. */
  deviationPct: number | null;
  /** The same change with the surface mix held fixed — see {@link mixAdjustedDeviation}. */
  mixAdjustedDeviationPct: number | null;
  verdict: ModelRateVerdictKind;
  /** Why `verdict` is `thin` — the first side that could not be rated, current before baseline. Absent on every other verdict. */
  thinReason?: ModelThinReason;
  /** One entry per {@link RATE_SURFACES}, always both, in that order. */
  surfaces: ModelSurfaceRate[];
  /** Evidence in the **current** window — reported even when it is too thin to fit. */
  intervals: number;
  utilSum: number;
  /** Distinct UTC dates in the current window, on the same terms. */
  days: number;
  /**
   * Distinct UTC dates in the **baseline** window, on the same terms — the one
   * baseline figure reported whatever the verdict, so a card can say the
   * baseline is still forming rather than only that it is absent.
   */
  baselineDays: number;
}

/** `[now−17d, now−3d)` — the settled past a change is measured against. */
export function baselineRange(nowMs: number): { sinceMs: number; untilMs: number } {
  return { sinceMs: nowMs - BASELINE_MS, untilMs: nowMs - CURRENT_MS };
}

/**
 * `[now−3d, ∞)` — open at the top rather than closed at `now`, so an interval
 * stamped a moment ahead of the request clock is not dropped at exactly the
 * edge this window exists to watch.
 */
export function currentRange(nowMs: number): { sinceMs: number; untilMs: number } {
  return { sinceMs: nowMs - CURRENT_MS, untilMs: Number.POSITIVE_INFINITY };
}

/** `YYYY-MM-DD` in UTC — the key a day count is taken on. */
function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Is this interval this model's, and inside `[sinceMs, untilMs)`? */
function ownedBy(interval: Interval, model: string, sinceMs: number, untilMs: number): boolean {
  if (typeof interval.kind !== 'object' || interval.kind.model !== model) return false;
  return interval.toT >= sinceMs && interval.toT < untilMs;
}

/**
 * The pooled ratio and its evidence, floors not applied. With `surface`, only
 * the intervals that surface dominates — one stratum of the pool.
 */
export function poolRate(
  intervals: Interval[], model: string, sinceMs: number, untilMs: number, surface?: ModelRateSurface
): ModelRate | null {
  let weighted = 0, raw = 0, utilSum = 0, count = 0;
  // Distinct UTC dates rather than `max(toT) − min(toT)`: a span is cleared by
  // two clusters at either end of the window with nothing in between, which is
  // the same lie one day tells in a different shape.
  const dates = new Set<string>();
  for (const interval of intervals) {
    if (!ownedBy(interval, model, sinceMs, untilMs)) continue;
    if (surface !== undefined && interval.surface !== surface) continue;
    for (const [tokModel, counts] of Object.entries(interval.tok)) {
      weighted += weightedTokens(counts, tokModel);
      raw += counts.in + counts.out + counts.cc + counts.cr;
    }
    utilSum += interval.dUtil;
    dates.add(utcDate(interval.toT));
    count++;
  }
  if (count === 0 || utilSum <= 0) return null;
  return {
    weightedPerPct: weighted / utilSum, rawPerPct: raw / utilSum,
    intervals: count, utilSum, days: dates.size
  };
}

/**
 * One model's rate over a window, or null when the evidence is too thin.
 *
 * Pooled Σtokens / Σutil, not a mean of per-interval ratios: a mean lets a
 * 0.02% interval count as much as an hour of steady work. The floors are what
 * keep the pool robust, and why a median was not needed instead.
 */
export function rateFor(
  intervals: Interval[], model: string, sinceMs: number, untilMs: number, floors: RateFloors,
  surface?: ModelRateSurface
): ModelRate | null {
  const fitted = poolRate(intervals, model, sinceMs, untilMs, surface);
  if (fitted === null) return null;
  if (fitted.intervals < floors.minIntervals) return null;
  if (fitted.utilSum < floors.minUtil) return null;
  if (fitted.days < floors.minDays) return null;
  return fitted;
}

// ── The separated rate ───────────────────────────────────────────────────────

/**
 * The fallback error band, both sides, for a neighbour with no measured one — only a context built by hand (tests) lacks a model's band, since
 * {@link separationContext} measures every model with a horizon rate. For a single neighbour it reproduces the old flat cap: `s` ≈ 0.34 at `DRIFT_PCT` 20.
 */
export const SUB_ERR = 0.15;

/**
 * Resamples in the day-block bootstrap that measures each neighbour's error band. Each one is a full {@link fitRates}, ~6.8 ms on the live
 * 12,424-interval horizon (2026-11-09), so 200 is ~1.4 s — paid once an hour through the memo, and on the request path in slices
 * ({@link bootstrapBandsAsync}, one resample per loop turn), so the server answers other requests meanwhile.
 */
export const SUB_BOOTSTRAP = 200;

/** Fixed so the same ledger gives the same bands on every call; any constant would do. */
export const SUB_BOOTSTRAP_SEED = 0x5eed_2026;

/** A model fitted in fewer than half the resamples: its rate is not identified well enough to subtract, so any real share of its points trips `mixed`. */
const UNMEASURED_BAND: ErrorBand = { under: 0.99, over: 9 };

/**
 * A model holding at most this share of a span's weighted tokens is ignored by
 * the missing-rate guard, and not subtracted when it has no rate.
 * At the ~5× Fable/Opus price ratio, 1% of tokens is ≈ 5% of points — under
 * `DRIFT_PCT / 2`, so leaving it in the residual cannot move a verdict.
 */
export const UNPRICED_TRIVIAL_SHARE = 0.01;

/** How far a model's true rate may sit below (`under`) and above (`over`) its horizon point rate, as fractions of it. */
export interface ErrorBand {
  under: number;
  over: number;
}

/** Each model's weighted tokens per point, from the joint fit, keyed by model id. */
export interface SeparationContext {
  /** One fit over the whole 17-day horizon — the rate each model is priced out at. */
  horizon: ReadonlyMap<string, number>;
  /** The 3-day fit — read only by the repriced guard. */
  current: ReadonlyMap<string, number>;
  /** Each horizon model's bootstrap band, read by the sensitivity guard. A model absent from it takes {@link SUB_ERR} both sides. */
  error: ReadonlyMap<string, ErrorBand>;
}

/**
 * The band from one model's bootstrap draws (`draw / point`), by nearest rank: the p-th percentile of n sorted draws is the
 * `⌈p·n⌉`-th. Exactly half the resamples still counts as measured.
 */
export function errorBand(draws: readonly number[], resamples: number): ErrorBand {
  if (draws.length === 0 || draws.length < resamples / 2) return { ...UNMEASURED_BAND };
  const sorted = [...draws].sort((a, b) => a - b);
  const rank = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  return {
    under: Math.min(UNMEASURED_BAND.under, Math.max(0, 1 - rank(0.05))),
    over: Math.max(0, rank(0.95) - 1)
  };
}

/** mulberry32: a 32-bit seeded generator, enough to pick day keys and nothing else. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One bootstrap's state: the day blocks, the draws per model so far, the seeded generator, and the point rates each draw divides by. */
interface BootstrapRun {
  days: Interval[][];
  draws: Map<string, number[]>;
  random: () => number;
  point: ReadonlyMap<string, number>;
  sinceMs: number;
  untilMs: number;
}

/** The point rates a bootstrap defaults to: the window's own fit. */
function windowPoint(intervals: Interval[], sinceMs: number, untilMs: number): Map<string, number> {
  return new Map([...fitRates(intervals, sinceMs, untilMs)].map(([m, fit]) => [m, fit.weightedPerPct]));
}

/** Group the window's usable intervals into UTC days, or null under 3 days — see {@link bootstrapBands}. */
function startBootstrap(intervals: Interval[], sinceMs: number, untilMs: number, point: ReadonlyMap<string, number>): BootstrapRun | null {
  const byDay = new Map<string, Interval[]>();
  for (const iv of intervals) {
    if (!usableForRate(iv) || iv.toT < sinceMs || iv.toT >= untilMs) continue;
    const key = utcDate(iv.toT);
    const day = byDay.get(key);
    if (day) day.push(iv); else byDay.set(key, [iv]);
  }
  const days = [...byDay.keys()].sort().map(key => byDay.get(key)!);
  // Under 3 distinct days a resample is fittable (2-day floor) only when it redraws both, and then it is the original sample: every draw is
  // exactly 1.0 whatever the noise, a band of 0. No band is the honest answer; callers fall back to SUB_ERR.
  if (days.length < 3) return null;
  return {
    days, point, sinceMs, untilMs,
    draws: new Map<string, number[]>([...point.keys()].map(model => [model, []])),
    random: seededRandom(SUB_BOOTSTRAP_SEED)
  };
}

/** One resample: redraw as many days as there are, with replacement, refit, and record each model's draw. The one step both bootstraps share. */
function resampleOnce(run: BootstrapRun): void {
  const { days, draws, random, point } = run;
  const sample: Interval[] = [];
  for (let d = 0; d < days.length; d++) sample.push(...days[Math.floor(random() * days.length)]);
  for (const [model, fit] of fitRates(sample, run.sinceMs, run.untilMs)) {
    const rate = point.get(model);
    if (rate !== undefined && rate > 0) draws.get(model)!.push(fit.weightedPerPct / rate);
  }
}

function finishBootstrap(run: BootstrapRun, resamples: number): Map<string, ErrorBand> {
  return new Map([...run.draws].map(([model, list]) => [model, errorBand(list, resamples)]));
}

/**
 * Each model's error band from a day-block bootstrap of the fit over `[sinceMs, untilMs)`: whole UTC days resampled with replacement,
 * because intervals within a day share a workload and a tick boundary, so resampling them one by one would understate the spread.
 * `point` defaults to that window's own fit; only models in it get a band. Seeded per call, so two calls on the same intervals agree.
 */
export function bootstrapBands(
  intervals: Interval[], sinceMs: number, untilMs: number,
  point: ReadonlyMap<string, number> = windowPoint(intervals, sinceMs, untilMs),
  resamples: number = SUB_BOOTSTRAP
): Map<string, ErrorBand> {
  const run = startBootstrap(intervals, sinceMs, untilMs, point);
  if (!run) return new Map();
  for (let b = 0; b < resamples; b++) resampleOnce(run);
  return finishBootstrap(run, resamples);
}

/**
 * {@link bootstrapBands} in slices: the same parameters, defaults, seed and draw order, so the same bands, but it yields to the event loop after each
 * resample. The request path's bootstrap, so `GET /api/usage/rates` never holds the loop for the whole ~1.4 s pass.
 */
export async function bootstrapBandsAsync(
  intervals: Interval[], sinceMs: number, untilMs: number,
  point: ReadonlyMap<string, number> = windowPoint(intervals, sinceMs, untilMs),
  resamples: number = SUB_BOOTSTRAP
): Promise<Map<string, ErrorBand>> {
  const run = startBootstrap(intervals, sinceMs, untilMs, point);
  if (!run) return new Map();
  for (let b = 0; b < resamples; b++) {
    resampleOnce(run);
    await yieldToLoop();
  }
  return finishBootstrap(run, resamples);
}

/**
 * The last bootstrap, keyed on the UTC hour and the set of models with a horizon rate. Not on the interval count: the recorder adds an
 * interval a minute, so a count key would miss on nearly every card open. A hit pairs bands from earlier in the hour with the current
 * point rates; bands are ratios, so that is second-order. One entry per scope, which says whose intervals they are: two accounts share the hour and mostly the
 * models, so the key alone would judge one account's rates on the other's bands. `''` is the scope of a caller that knows only one set.
 */
const bandMemo = new Map<string, { key: string; error: ReadonlyMap<string, ErrorBand> }>();

/** {@link separationBands}' last computation per scope, running or settled; a rejected one is dropped. */
const bandsInFlight = new Map<string, { key: string; bands: Promise<ReadonlyMap<string, ErrorBand>> }>();

/** Forget the memoized bands — for tests, whose fixtures share a clock hour and a model set but not their data. */
export function resetSeparationMemo(): void {
  bandMemo.clear();
  bandsInFlight.clear();
}

/** The horizon point rates and the memo key both band readers use: the UTC hour, then the sorted horizon model set. */
function horizonOf(intervals: Interval[], nowMs: number): { sinceMs: number; horizon: Map<string, number>; key: string } {
  const sinceMs = nowMs - BASELINE_MS;
  const horizon = windowPoint(intervals, sinceMs, Number.POSITIVE_INFINITY);
  return { sinceMs, horizon, key: `${Math.floor(nowMs / HOUR_MS)}|${[...horizon.keys()].sort().join('\n')}` };
}

/**
 * The request path's bands, under the same key as {@link separationContext}'s memo: a key already computing returns that same promise, so two card
 * opens in one hour share one bootstrap; a new key starts a new one. The computation is {@link bootstrapBandsAsync}, so it holds the loop for one
 * resample at a time. A settled result also fills the sync memo, and a sync memo hit answers without a computation. `scope` names the account.
 */
export function separationBands(intervals: Interval[], nowMs: number, scope = ''): Promise<ReadonlyMap<string, ErrorBand>> {
  const { sinceMs, horizon, key } = horizonOf(intervals, nowMs);
  const running = bandsInFlight.get(scope);
  if (running?.key === key) return running.bands;
  const memo = bandMemo.get(scope);
  if (memo?.key === key) return Promise.resolve(memo.error);
  const entry: { key: string; bands: Promise<ReadonlyMap<string, ErrorBand>> } = {
    key,
    bands: bootstrapBandsAsync(intervals, sinceMs, Number.POSITIVE_INFINITY, horizon).then(
      error => {
        bandMemo.set(scope, { key, error });
        return error;
      },
      e => {
        if (bandsInFlight.get(scope) === entry) bandsInFlight.delete(scope);
        throw e;
      }
    )
  };
  bandsInFlight.set(scope, entry);
  return entry.bands;
}

/**
 * The subtraction rates, built once per request so the headline, the baseline
 * and every day cell price other models out identically. `current` takes the
 * caller's existing 3-day fit when it has one rather than solving it twice.
 * `error` takes bands the caller already has ({@link separationBands}); then the memo is neither read nor written.
 */
export function separationContext(
  intervals: Interval[], nowMs: number, current?: Map<string, RateFit>, error?: ReadonlyMap<string, ErrorBand>
): SeparationContext {
  const perPct = (fits: Map<string, RateFit>): Map<string, number> =>
    new Map([...fits].map(([model, fit]) => [model, fit.weightedPerPct]));
  const cur = currentRange(nowMs);
  const { sinceMs, horizon, key } = horizonOf(intervals, nowMs);
  let bands = error;
  if (!bands) {
    let memo = bandMemo.get('');
    if (memo?.key !== key) {
      memo = { key, error: bootstrapBands(intervals, sinceMs, Number.POSITIVE_INFINITY, horizon) };
      bandMemo.set('', memo);
    }
    bands = memo.error;
  }
  return {
    horizon,
    current: perPct(current ?? fitRates(intervals, cur.sinceMs, cur.untilMs)),
    error: bands
  };
}

/** One model's separated rate over a span, its evidence, and why it is thin when it is. */
export interface SeparatedRate {
  /** `W_M / R`. Null when the residual `R` is not positive. */
  weightedPerPct: number | null;
  /** Raw tokens over the same residual. Null under the same condition. */
  rawPerPct: number | null;
  /** Usable intervals in the span in which this model spent anything. */
  intervals: number;
  /** The residual points, floored at zero. */
  utilSum: number;
  /** Distinct UTC dates of those intervals. */
  days: number;
  /** `(U − R) / U`. Null when `U ≤ 0`. */
  pricedOutShare: number | null;
  /** Null when the figure is rated; otherwise the first guard that fired, by precedence. */
  thinReason: ModelThinReason | null;
}

/** M's surface in one interval: its own, else the owner surface when M owns it. */
function surfaceFor(interval: Interval, model: string): ModelRateSurface | undefined {
  const own = interval.modelSurfaces?.[model];
  if (own !== undefined) return own;
  if (typeof interval.kind === 'object' && interval.kind.model === model) return interval.surface;
  return undefined;
}

/**
 * M's tokens against the points left once every other model's spend is priced
 * out at its own horizon rate: `W_M / (U − Σ_{m≠M} W_m / rate_m)`, over every
 * usable interval with `toT` in `[sinceMs, untilMs)`.
 *
 * Every usable interval counts, those where M spent nothing included — that is
 * what cancels a point carried from one tick onto the next whoever holds it.
 * With `surface`, the span is M's stratum: intervals whose M tokens the surface
 * dominates, plus a share of every interval where M spent nothing, weighted by
 * M's tokens in that stratum against all of M's stratified tokens. Intervals
 * where M spent but no surface dominates are in no stratum.
 *
 * Null only when M spent nothing in the span (or stratum). Figures are carried
 * whatever `thinReason` says; a caller that publishes rows nulls them itself.
 */
export function separatedRate(
  intervals: Interval[], model: string, sinceMs: number, untilMs: number, ctx: SeparationContext,
  opts: { floors: RateFloors; surface?: ModelRateSurface; checkRepriced?: boolean }
): SeparatedRate | null {
  const span = intervals.filter(iv => usableForRate(iv) && iv.toT >= sinceMs && iv.toT < untilMs);
  const own = (iv: Interval): number => (iv.tok[model] ? weightedTokens(iv.tok[model], model) : 0);

  // The spread share for intervals M spent nothing in: M's tokens in this
  // stratum against M's tokens in every stratum. 1 without a surface.
  let spread = 1;
  if (opts.surface !== undefined) {
    let inStratum = 0, stratified = 0;
    for (const iv of span) {
      const w = own(iv);
      if (w <= 0) continue;
      const surface = surfaceFor(iv, model);
      if (surface === undefined) continue;
      stratified += w;
      if (surface === opts.surface) inStratum += w;
    }
    spread = stratified > 0 ? inStratum / stratified : 0;
  }

  let wM = 0, rawM = 0, util = 0, pricedOut = 0, total = 0, count = 0;
  const others = new Map<string, number>();
  const dates = new Set<string>();
  for (const iv of span) {
    const w = own(iv);
    let factor: number;
    if (w > 0) factor = opts.surface === undefined || surfaceFor(iv, model) === opts.surface ? 1 : 0;
    else factor = spread;
    if (factor <= 0) continue;
    if (w > 0) {
      wM += w;
      rawM += rawTokens(iv.tok[model]);
      total += w;
      dates.add(utcDate(iv.toT));
      count++;
    }
    util += factor * iv.dUtil;
    for (const [other, counts] of Object.entries(iv.tok)) {
      if (other === model) continue;
      const wo = factor * weightedTokens(counts, other);
      total += wo;
      others.set(other, (others.get(other) ?? 0) + wo);
      const rate = ctx.horizon.get(other);
      if (rate !== undefined && rate > 0) pricedOut += wo / rate;
    }
  }
  if (wM <= 0) return null;

  const residual = util - pricedOut;
  const pricedOutShare = util > 0 ? pricedOut / util : null;
  const figures = residual > 0;

  // Both guards measure how far M's figure W_M / R could move, against DRIFT_PCT / 2: half the drift band, so a move
  // the subtraction alone could cause never reads as drift.
  const limit = DRIFT_PCT / 200;
  const bandSide = (value: number | undefined): number => (value !== undefined && Number.isFinite(value) ? Math.max(0, value) : SUB_ERR);
  let unpriced = false, repriced = false, squaresUnder = 0, squaresOver = 0;
  for (const [other, w] of others) {
    const horizon = ctx.horizon.get(other);
    if (horizon === undefined) {
      if (total > 0 && w / total > UNPRICED_TRIVIAL_SHARE) unpriced = true;
      continue;
    }
    if (!(horizon > 0)) continue;
    const points = w / horizon;
    const band = ctx.error.get(other);
    // A true rate lower than the point prices more out (R shrinks); higher, less. Root-sum-square: the neighbours' errors are independent.
    squaresUnder += (points * (1 / (1 - Math.min(bandSide(band?.under), 0.99)) - 1)) ** 2;
    squaresOver += (points * (1 - 1 / (1 + bandSide(band?.over)))) ** 2;
    // With no positive residual there is no figure for a swap to move; `mixed` already holds the span.
    const current = ctx.current.get(other);
    if (opts.checkRepriced && residual > 0 && current !== undefined && current > 0) {
      const swapped = residual + points - w / current;
      if (swapped <= 0 || Math.abs(residual / swapped - 1) > limit) repriced = true;
    }
  }
  const moveUnder = Math.sqrt(squaresUnder), moveOver = Math.sqrt(squaresOver);
  // Only a span that subtracts something can be too sensitive to the subtraction; U ≤ 0 alone is a floor.
  const mixed = pricedOut > 0 && (
    residual <= 0 || residual - moveUnder <= 0
    || residual / (residual - moveUnder) - 1 > limit
    || 1 - residual / (residual + moveOver) > limit
  );
  const utilSum = Math.max(0, residual);
  const under = util <= 0 || count < opts.floors.minIntervals || utilSum < opts.floors.minUtil
    || dates.size < opts.floors.minDays;
  const thinReason: ModelThinReason | null =
    unpriced ? 'unpriced'
      : repriced ? 'repriced'
        : mixed ? 'mixed'
          : under ? 'floor'
            : null;

  return {
    weightedPerPct: figures ? wM / residual : null,
    rawPerPct: figures ? rawM / residual : null,
    intervals: count, utilSum, days: dates.size, pricedOutShare, thinReason
  };
}

function deviation(current: number, baseline: number): number {
  return ((current - baseline) / baseline) * 100;
}

/** A separated figure that may be published: no guard fired and both figures are positive. */
function isRated(rate: SeparatedRate | null): rate is SeparatedRate & { weightedPerPct: number; rawPerPct: number } {
  return rate !== null && rate.thinReason === null
    && rate.weightedPerPct !== null && rate.weightedPerPct > 0
    && rate.rawPerPct !== null && rate.rawPerPct > 0;
}

/**
 * The current window's rate against its baseline **with the surface mix held
 * at the current window's own**, or null when too little of it can be judged.
 *
 * Why it exists (bug-23): a rate assumes every token of a model buys the same
 * fraction of the window, and on this machine a headless `claude -p` token
 * measured ~1.8× the window cost of an interactive one. A fortnight that
 * moved from mostly-interactive to mostly-headless read −22% pooled while each
 * surface, on its own, moved −2% and −4% — Simpson's paradox, reported as a
 * repricing. The day floors and the ±20% band guard against sampling noise;
 * nothing guarded against a change in *what* was being sampled.
 *
 * The figure asks one question: what would these same current-window tokens
 * have cost at each surface's **baseline** rate? Σ(tokens ÷ that surface's
 * baseline rate) is the points they would have charged; against the points
 * they did charge, that is the deviation. A pure mix shift reads 0 here however
 * far the rate moved; a repricing of every surface reads its full size; a
 * repricing of one surface reads in proportion to that surface's share.
 *
 * Everything is on the separated basis: a stratum's points are the residual
 * once other models' spend is priced out, and its tokens are this model's
 * alone. The strata sum to the span, so a point carried between ticks cancels
 * across them. A current stratum the separation cannot price — `mixed`,
 * `repriced` or `unpriced` — drops out, and coverage falls with it; a stratum
 * that is merely under its floors still counts, since the floors guard the
 * headline figure and this one is judged on its coverage instead.
 *
 * Null — and the row's own deviation stands, unguarded — when the strata that
 * have a baseline carry under {@link SURFACE_COVERAGE_MIN} of the current
 * window's points. That is every model for the first 14 days after surfaces
 * began to be recorded: a stratum baseline is held to the full
 * {@link BASELINE_FLOORS}, no looser, because a guard that could veto a verdict
 * on thinner evidence than the verdict itself would be the noisier of the two.
 */
export function mixAdjustedDeviation(
  intervals: Interval[], model: string, nowMs: number,
  ctx: SeparationContext = separationContext(intervals, nowMs)
): number | null {
  const base = baselineRange(nowMs);
  const cur = currentRange(nowMs);
  const span = separatedRate(intervals, model, cur.sinceMs, cur.untilMs, ctx, { floors: CURRENT_FLOORS });
  if (span === null || span.utilSum <= 0) return null;

  let covered = 0, expected = 0;
  for (const surface of RATE_SURFACES) {
    const baseline = separatedRate(intervals, model, base.sinceMs, base.untilMs, ctx, { floors: BASELINE_FLOORS, surface });
    if (!isRated(baseline)) continue;
    const stratum = separatedRate(intervals, model, cur.sinceMs, cur.untilMs, ctx, {
      floors: CURRENT_FLOORS, surface, checkRepriced: true
    });
    if (stratum === null || (stratum.thinReason !== null && stratum.thinReason !== 'floor')) continue;
    // The figure is null exactly when the residual is not positive, and such a stratum has no points to cover.
    if (stratum.weightedPerPct === null || stratum.utilSum <= 0) continue;
    covered += stratum.utilSum;
    expected += (stratum.weightedPerPct * stratum.utilSum) / baseline.weightedPerPct;
  }
  if (covered <= 0 || covered / span.utilSum < SURFACE_COVERAGE_MIN) return null;
  return (expected / covered - 1) * 100;
}

/** Each surface's own current and baseline rate — the breakdown under the headline. */
export function surfaceRates(
  intervals: Interval[], model: string, nowMs: number,
  ctx: SeparationContext = separationContext(intervals, nowMs)
): ModelSurfaceRate[] {
  const base = baselineRange(nowMs);
  const cur = currentRange(nowMs);
  return RATE_SURFACES.map((surface) => {
    const current = separatedRate(intervals, model, cur.sinceMs, cur.untilMs, ctx, {
      floors: CURRENT_FLOORS, surface, checkRepriced: true
    });
    const baseline = separatedRate(intervals, model, base.sinceMs, base.untilMs, ctx, { floors: BASELINE_FLOORS, surface });
    return {
      surface,
      weightedPerPct: isRated(current) ? current.weightedPerPct : null,
      baselineWeightedPerPct: isRated(baseline) ? baseline.weightedPerPct : null,
      utilSum: current?.utilSum ?? 0
    };
  });
}

/**
 * Compare a model's trailing rate against its baseline, both on the separated
 * basis: every other model's spend priced out at its own rate.
 *
 * Verdict order matters — **thin outranks everything**, or the badge would fire
 * hardest exactly when it knows least. A side the separation cannot price, or
 * that is under its floors, is thin with that side's reason, current before
 * baseline; a model that spent nothing in a window counts as `floor`. The
 * pooled figure is never the fallback. The evidence counters are reported
 * whatever the verdict — the current window's in full, the baseline's day
 * count beside them — so the card can say "collecting — 4 windows over 2 days"
 * rather than a bare `thin`.
 */
export function driftRow(
  intervals: Interval[], model: string, nowMs: number,
  ctx: SeparationContext = separationContext(intervals, nowMs)
): DriftRow {
  const base = baselineRange(nowMs);
  const cur = currentRange(nowMs);

  const currentSep = separatedRate(intervals, model, cur.sinceMs, cur.untilMs, ctx, {
    floors: CURRENT_FLOORS, checkRepriced: true
  });
  const baselineSep = separatedRate(intervals, model, base.sinceMs, base.untilMs, ctx, { floors: BASELINE_FLOORS });
  const current = isRated(currentSep) ? currentSep : null;
  const baseline = isRated(baselineSep) ? baselineSep : null;

  const row: DriftRow = {
    model,
    rawPerPct: current?.rawPerPct ?? null,
    weightedPerPct: current?.weightedPerPct ?? null,
    baselineWeightedPerPct: baseline?.weightedPerPct ?? null,
    deviationPct: null,
    mixAdjustedDeviationPct: null,
    verdict: 'thin',
    surfaces: surfaceRates(intervals, model, nowMs, ctx),
    intervals: currentSep?.intervals ?? 0,
    utilSum: currentSep?.utilSum ?? 0,
    days: currentSep?.days ?? 0,
    baselineDays: baselineSep?.days ?? 0
  };

  if (current === null) {
    row.thinReason = currentSep?.thinReason ?? 'floor';
    return row;
  }
  if (baseline === null) {
    row.thinReason = baselineSep?.thinReason ?? 'floor';
    return row;
  }

  const weightedDev = deviation(current.weightedPerPct, baseline.weightedPerPct);
  const rawDev = deviation(current.rawPerPct, baseline.rawPerPct);
  row.deviationPct = weightedDev;
  row.mixAdjustedDeviationPct = mixAdjustedDeviation(intervals, model, nowMs, ctx);
  // Drift is judged on the mix-adjusted figure whenever there is one, in both
  // directions: a −22% that is −3% surface by surface is not drift, and a −5%
  // hiding a −25% repricing behind a move to the cheaper surface is. With no
  // adjusted figure the headline deviation is judged, as it always was.
  const judged = row.mixAdjustedDeviationPct ?? weightedDev;
  row.verdict = Math.abs(judged) > DRIFT_PCT ? 'drift'
    : Math.abs(weightedDev) > DRIFT_PCT ? 'surface-shift'
      : Math.abs(rawDev) > RAW_SHIFT_PCT ? 'mix-shift'
        : 'stable';
  return row;
}

/**
 * One model's token value, one UTC date at a time, over the same 17-day horizon
 * the verdict is fitted over — the days behind {@link driftRow}'s two numbers.
 *
 * Each cell is {@link separatedRate} over that date **clipped to the horizon**:
 * the first date starts where the baseline range does, not at its own midnight,
 * so the strip never counts an interval the fit did not. Other models' spend is
 * priced out at the same `ctx` rates the row's two figures use, so a day with a
 * sibling model running beside this one no longer reads as this model's. Only
 * the utilization floor applies, the current window's own ({@link CURRENT_FLOORS}),
 * because with the ~1-point rounding in `Σ dUtil` a 3-point day is a ±33% number.
 * A day the separation cannot price (`thinReason`) is `thin` and still carries
 * its figures — the pooled figure is never the fallback — and the repriced
 * guard runs only on days inside the current window, where a sibling's current
 * rate is the one that mattered.
 *
 * A date that ended before the ledger provably began is `pre-ledger`: nothing
 * was measured, nothing is wrong, and it ages out on its own. With the start
 * unprovable nothing is called that — the same rule `coverageBreakdown` follows.
 *
 * Deviation is against the baseline the caller hands in, so the cells and the
 * badge judge against one and the same figure; without a baseline every
 * deviation is null and the strip shows the days without judging them.
 */
export function dailyRates(
  intervals: Interval[], model: string, nowMs: number,
  ledgerStartMs: number | null, baselineWeightedPerPct: number | null,
  ctx: SeparationContext = separationContext(intervals, nowMs)
): ModelDayRate[] {
  const sinceMs = nowMs - BASELINE_MS;
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const judged = baselineWeightedPerPct !== null && baselineWeightedPerPct > 0;
  const currentSince = currentRange(nowMs).sinceMs;
  const floors = { minIntervals: 0, minUtil: CURRENT_FLOORS.minUtil, minDays: 0 };
  const out: ModelDayRate[] = [];
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    const sep = separatedRate(intervals, model, Math.max(day, sinceMs), day + DAY_MS, ctx, {
      floors, checkRepriced: day + DAY_MS > currentSince
    });
    let state: ModelDayState;
    if (ledgerStartMs !== null && day + DAY_MS <= ledgerStartMs) state = 'pre-ledger';
    else if (sep === null) state = 'none';
    else if (sep.thinReason !== null) state = 'thin';
    else state = 'rated';
    const cell: ModelDayRate = {
      date: utcDate(day),
      weightedPerPct: sep?.weightedPerPct ?? null,
      rawPerPct: sep?.rawPerPct ?? null,
      intervals: sep?.intervals ?? 0,
      utilSum: sep?.utilSum ?? 0,
      deviationPct: sep?.weightedPerPct != null && judged
        ? deviation(sep.weightedPerPct, baselineWeightedPerPct)
        : null,
      state
    };
    if (state === 'thin' && sep?.thinReason) cell.thinReason = sep.thinReason;
    out.push(cell);
  }
  return out;
}

/**
 * Share of the *moved* utilization that this machine cannot account for.
 *
 * `idle` and every unpriced kind are out of the denominator — counting our own
 * downtime as another device's spend would turn a server restart into a claim
 * about the account, and counting the span that predates recording would turn
 * the recorder's own start into one. Null rather than 0 when nothing moved:
 * "no external burn" and "no evidence either way" are different statements.
 */
export function externalShare(intervals: Interval[], sinceMs: number, untilMs: number): number | null {
  let external = 0, moved = 0;
  for (const interval of intervals) {
    if (interval.toT < sinceMs || interval.toT > untilMs) continue;
    if (interval.kind === 'idle' || isUnpriced(interval.kind)) continue;
    moved += interval.dUtil;
    if (interval.kind === 'external') external += interval.dUtil;
  }
  if (moved <= 0) return null;
  return external / moved;
}

/** Utilization points per interval kind over one window. Counters, not fits — a zero is a measured zero. */
export interface CoverageBreakdown {
  /** Every non-`idle` point in the window: the denominator every share below is read against. */
  moved: number;
  /** Points in `{model}`-owned intervals. Ownership, not reach: the separated rate also reads `mixed` and `idle` intervals. */
  priced: number;
  mixed: number;
  external: number;
  preLedger: number;
  /** Recorder down: recording had begun and covered none of the span. */
  gap: number;
  partial: number;
}

/**
 * Distinct usable intervals in `[sinceMs, untilMs)` in which any of `models` spent tokens. Per-model counts (`SeparatedRate.intervals`) count a shared
 * interval once for each model, so the card's Windows total reads this instead of a sum.
 */
export function distinctWindows(intervals: Interval[], sinceMs: number, untilMs: number, models: Iterable<string>): number {
  const wanted = [...models];
  let count = 0;
  for (const iv of intervals) {
    if (!usableForRate(iv) || iv.toT < sinceMs || iv.toT >= untilMs) continue;
    if (wanted.some(m => iv.tok[m] !== undefined && weightedTokens(iv.tok[m], m) > 0)) count++;
  }
  return count;
}

/**
 * Utilization points per bucket over `[sinceMs, untilMs)`, so the card can say
 * *which* refusal cost what.
 *
 * `idle` is in no bucket and out of `moved`, for the same reason
 * {@link externalShare} excludes it: it is a measurement of nothing moving, and
 * putting it in the denominator would shrink every share by however long the
 * machine sat quiet. Every other bucket sums to `moved` exactly, which is what
 * lets a reader check the split themselves.
 *
 * Windowed on `toT` and half-open, matching the fit's own windows.
 */
export function coverageBreakdown(
  intervals: Interval[], sinceMs: number, untilMs: number
): CoverageBreakdown {
  const out: CoverageBreakdown = {
    moved: 0, priced: 0, mixed: 0, external: 0, preLedger: 0, gap: 0, partial: 0
  };
  for (const interval of intervals) {
    if (interval.toT < sinceMs || interval.toT >= untilMs) continue;
    if (interval.kind === 'idle') continue;
    out.moved += interval.dUtil;
    if (typeof interval.kind === 'object') out.priced += interval.dUtil;
    else if (interval.kind === 'mixed') out.mixed += interval.dUtil;
    else if (interval.kind === 'external') out.external += interval.dUtil;
    else if (interval.kind === 'pre-ledger') out.preLedger += interval.dUtil;
    else if (interval.kind === 'gap') out.gap += interval.dUtil;
    else out.partial += interval.dUtil;
  }
  return out;
}

/**
 * Milliseconds inside `[sinceMs, untilMs)` that fall between two ledger lines
 * which do not abut — how long the recorder was not running.
 *
 * A property of the ledger rather than of the join, which is the point: the
 * server that writes the ledger also writes the history log, so most of these
 * breaks overlap no interval at all and the point buckets cannot see them. The
 * two measures answer different questions — these hours say how much of the
 * *time* went unrecorded, {@link coverageBreakdown} says how much of the
 * *spend* that cost. A break straddling an edge is clamped to the window, and
 * out-of-order or overlapping lines contribute nothing rather than negative
 * time.
 */
export function ledgerBreakMs(ledger: LedgerLine[], sinceMs: number, untilMs: number): number {
  let total = 0;
  for (let i = 1; i < ledger.length; i++) {
    const from = Math.max(ledger[i - 1].t, sinceMs);
    const to = Math.min(ledger[i].prevT, untilMs);
    if (to > from) total += to - from;
  }
  return total;
}

// ── The two-term fit: tokens and requests, separated ─────────────────────────

/**
 * What a two-parameter fit needs per model, against the one-parameter
 * {@link CURRENT_FLOORS} it sits beside.
 *
 * Twice the evidence for twice the parameters, and nothing cleverer: the split
 * is only worth reporting when it is not a line drawn through a handful of
 * points, and a floor is the same instrument the pooled ratio already trusts.
 *
 * `minDays: 1` is a no-op today and deliberately so — the split publishes no
 * cross-window verdict, so a one-day span is not what misfires. It is wired
 * anyway, because a required field nobody reads is a decoration that does
 * nothing the day a later reader raises it.
 */
export const SPLIT_FLOORS: RateFloors = { minIntervals: 20, minUtil: 10, minDays: 1 };

/**
 * Above this the two regressors are one regressor.
 *
 * Uncentered r² between a model's weighted tokens and its request count —
 * uncentered because the fit has no intercept, where collinearity means
 * literally "one column is a multiple of the other". 0.99 is a variance
 * inflation of 100: past it the split is decided by a couple of intervals that
 * happen to break the proportionality, which is a coin toss dressed as a
 * measurement.
 */
export const SPLIT_MAX_R2 = 0.99;

/**
 * How much of a unit-length column has to be *new* for it to stay in the fit.
 *
 * Every column is normalized before the QR pass, so this is a share: a column
 * whose residual against the columns already accepted is under a thousandth of
 * its own length carries no information the fit does not already have, and
 * keeping it makes the solve arbitrary rather than merely noisy.
 */
export const SPLIT_RANK_TOL = 1e-3;

/**
 * How much of a column has to survive projecting out **every other** column
 * before its coefficient is worth publishing.
 *
 * The gap this closes: {@link SPLIT_MAX_R2} compares a model's own two columns
 * and says nothing about model A's tokens against model B's, while
 * {@link SPLIT_RANK_TOL} is a *numerical* floor the solve needs — a residual of
 * 1e-3 is r² ≈ 0.999999, so it only ever fires on columns that are collinear to
 * six decimal places. Between the two lies a wide band where the solve is
 * severely ill-conditioned, no gate fires, and every model is published
 * `fitted`. Measured at r²(A_tok, B_tok) = 0.999957, two models generated from
 * 0.500 and 1.200 pt/Mtok came back 0.763 and 0.667 — a cross-model ratio of
 * 0.87x where the truth is 0.42x, **inverted**, with nothing refused.
 *
 * That is the exact failure this whole feature exists to avoid, and "two models
 * always used together" is the case `DOMINANCE` protects the pooled rate from —
 * the two-term fit drops `DOMINANCE` deliberately, so it owes a guard of its
 * own. 0.1 is a variance inflation of 100, the same the r² ceiling encodes, and
 * the check is **symmetric**: measured against all the other columns rather
 * than only the ones offered earlier, because otherwise the first of a
 * collinear pair is published while only the second is caught — and if the
 * second is dropped from the solve instead, the first silently absorbs its
 * utilization. It refused nothing on this machine's data, where every model sat
 * at 0.22-0.999 (2026-09-02).
 */
export const SPLIT_MIN_INDEPENDENT_SHARE = 0.1;

/** Millions of weighted tokens — the token column's unit, so both columns are O(1). */
const MTOK = 1_000_000;

/** One model's separated cost, in the units the fit is actually in. */
export interface SplitFit {
  /** Utilization points per 1M weighted tokens. Never negative. */
  pctPerMWeighted: number;
  /** Utilization points per request. Never negative. */
  pctPerRequest: number;
  /** Intervals in which this model spent anything — the evidence, not a published rate. */
  intervals: number;
  /** Cumulative utilization points across those intervals. */
  utilSum: number;
}

/** Why one model got no split, in the words the probe and the docs use. */
export type SplitRefusal =
  /** Its requests and its tokens move together past {@link SPLIT_MAX_R2}. */
  | 'collinear'
  /** Under {@link SPLIT_FLOORS} — not enough intervals, or not enough movement. */
  | 'thin-evidence'
  /**
   * Its columns are in — or too near — the span of the others: this data cannot
   * single it out. Covers both an exactly dependent column and one whose
   * independent share is under {@link SPLIT_MIN_INDEPENDENT_SHARE}.
   */
  | 'unidentified'
  /** Least squares wanted a negative per-token or per-request cost. */
  | 'negative';

/** One model's line of the fit's reasoning, reported whatever the outcome. */
export interface SplitDiagnostic {
  model: string;
  /** Uncentered r² between this model's two regressors, over the fitted rows. */
  r2: number;
  /** Fitted rows in which this model spent anything. */
  intervals: number;
  /** Cumulative utilization points over those rows. */
  utilSum: number;
  /** Distinct UTC dates those rows fall on — checked against {@link SPLIT_FLOORS}. */
  days: number;
  /**
   * The least independent of this model's columns, as a share of its own
   * length, after projecting out every other column in the design — 1 is
   * orthogonal to everything, 0 is a combination of the others. Compare against
   * {@link SPLIT_MIN_INDEPENDENT_SHARE}; the square of it is 1 − r² against
   * their span, so 0.1 is a variance inflation of 100.
   */
  independentShare: number;
  /** Null exactly when `fit` is set. */
  refusal: SplitRefusal | null;
  fit: SplitFit | null;
  /**
   * What least squares actually returned for this model, sign and all, before
   * the floors and the sign refusal were applied — null when its columns were
   * never in the solve.
   *
   * **Diagnostic only.** Nothing surfaces this: a negative cost is not a
   * measurement, and `scripts/probe-usage-split.ts` needs to say *which* of
   * the two terms came back impossible, because that is the difference between
   * "the model is missing a term" and "this data cannot see the term".
   */
  raw: { pctPerMWeighted: number; pctPerRequest: number } | null;
}

/**
 * Which intervals the two-term fit reads, and it is **not** the pooled ratio's set.
 *
 * - `pre-ledger`, `gap` and `partial` are out: the recorder missed minutes — or
 *   had not started — so the tokens are not all there. All three go through
 *   {@link isUnpriced}, because this predicate *admits* whatever it does not
 *   name: a kind added beside `gap` would have walked straight into the fit.
 * - `external` is out: utilization moved on almost no local spend, which is
 *   another device on the account. Fitting it would price our models for
 *   someone else's turns.
 * - `idle` is **in**, and that is the load-bearing one. Utilization is read
 *   coarsely, so spend often lands in one interval and its visible rise in the
 *   next; keeping only the intervals where utilization moved is selection on
 *   the dependent variable, and it inflates every coefficient. The zeros are
 *   measurements — `docs/subsystems/usage-rates.md` already says so — and
 *   including them is what makes the sum over intervals add back up.
 * - `mixed` is **in**, unlike the pooled ratio, which needs one model to own
 *   the interval. Fitting all models' coefficients jointly needs no ownership:
 *   one equation per interval, two unknowns per model, and many intervals.
 *   Those are the intervals where two models were used together, which is
 *   exactly where the information about telling them apart lives.
 *
 * An interval whose counts are not all recorded is out regardless of kind.
 */
function usableForSplit(interval: Interval): boolean {
  if (!interval.reqUsable) return false;
  return !isUnpriced(interval.kind) && interval.kind !== 'external';
}

/**
 * `v` with the orthonormal `basis` projected out: the residual, its length, and
 * how much of `v` each basis vector accounted for.
 *
 * Twice through, because one pass loses orthogonality exactly where these
 * tolerances have to mean something.
 */
function project(v: number[], basis: number[][]): { vector: number[]; norm: number; proj: number[] } {
  const vector = v.slice();
  const proj = new Array<number>(basis.length).fill(0);
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k < basis.length; k++) {
      let dot = 0;
      for (let i = 0; i < vector.length; i++) dot += basis[k][i] * vector[i];
      proj[k] += dot;
      for (let i = 0; i < vector.length; i++) vector[i] -= dot * basis[k][i];
    }
  }
  let norm = 0;
  for (const x of vector) norm += x * x;
  return { vector, norm: Math.sqrt(norm), proj };
}

/**
 * For each unit-normed column, the share of it that survives projecting out
 * **all** the others — 1 for a column orthogonal to every other, 0 for one
 * that is a combination of them, and `sqrt(1 - r²)` against their span between.
 *
 * Every column is in the basis for every other, including columns the solve
 * itself dropped: a column that was dropped is precisely the one whose
 * utilization the surviving columns silently absorb, so its presence is what
 * makes their coefficients arbitrary.
 */
function independentShares(cols: number[][]): number[] {
  return cols.map((col, j) => {
    const basis: number[][] = [];
    for (let k = 0; k < cols.length; k++) {
      if (k === j) continue;
      const { vector, norm } = project(cols[k], basis);
      if (!Number.isFinite(norm) || norm <= SPLIT_RANK_TOL) continue;
      basis.push(vector.map((x) => x / norm));
    }
    const { norm } = project(col, basis);
    return Number.isFinite(norm) ? norm : 0;
  });
}

/**
 * Least squares by modified Gram-Schmidt, dropping every column that the
 * columns before it already explain.
 *
 * A rank-revealing pass rather than normal equations, because on real logs the
 * design is *routinely* rank-deficient and it is not a pathology: a model used
 * in a single interval contributes two columns spanning one dimension, and one
 * such model made the whole joint solve singular — every model reported no
 * split, measured live before this was written. Dropping only the offending
 * column keeps every other model's answer.
 *
 * Columns arrive unit-normed, so {@link SPLIT_RANK_TOL} is a share of a
 * column's own length. Returns the coefficient per column, with `null` for
 * each column that was dropped.
 */
function leastSquares(cols: number[][], y: number[], tol: number): (number | null)[] {
  const q: number[][] = [];
  /** For each accepted column: its projections onto the earlier ones, then its residual norm. */
  const r: number[][] = [];
  const accepted: number[] = [];
  const coef: (number | null)[] = cols.map(() => null);

  for (let c = 0; c < cols.length; c++) {
    const { vector, norm, proj } = project(cols[c], q);
    if (!Number.isFinite(norm) || norm <= tol) continue;
    q.push(vector.map((x) => x / norm));
    r.push([...proj, norm]);
    accepted.push(c);
  }

  const m = accepted.length;
  if (m === 0) return coef;
  const qty = q.map((col) => {
    let acc = 0;
    for (let i = 0; i < y.length; i++) acc += col[i] * y[i];
    return acc;
  });
  // R is upper triangular with R[i][j] = r[j][i]; back-substitute.
  const z = new Array<number>(m).fill(0);
  for (let j = m - 1; j >= 0; j--) {
    let acc = qty[j];
    for (let k = j + 1; k < m; k++) acc -= r[k][j] * z[k];
    z[j] = acc / r[j][j];
  }
  if (!z.every(Number.isFinite)) return coef;
  accepted.forEach((c, j) => { coef[c] = z[j]; });
  return coef;
}

/**
 * Fit utilization against **two** regressors per model — weighted tokens and
 * request count — over `[sinceMs, untilMs)`, jointly across every usable
 * interval, and report the reasoning for each model either way.
 *
 * Why two terms at all: the pooled ratio is only a price if the window is
 * charged purely per token. It is not, and anything charged per request lands
 * in the utilization denominator with no tokens beside it, so a single ratio
 * hands all of it to the token term. Measured on live logs the opus:fable
 * per-token ratio came out at ~4.2-4.4x from two estimators with different
 * selection, where the API list price is 2.00x (checked 2026-09-02) — the
 * residual is the term this fits. The limit's own per-model weighting is
 * unpublished, so 2.00x is a reference point, not a target.
 *
 * The order the columns are offered in is load-bearing. Every model's **token**
 * column goes first, then every model's request column, so when the rank pass
 * has to drop something it drops a request column: a model whose split cannot
 * be identified still keeps a column with which to explain its own
 * utilization, instead of having that utilization pushed onto whichever models
 * remain. A model whose request column is collinear past
 * {@link SPLIT_MAX_R2} is not offered one at all, for the same reason.
 *
 * Being in the solve is not enough to be *published*. A model whose least
 * independent column survives less than {@link SPLIT_MIN_INDEPENDENT_SHARE} of
 * itself once every other column is projected out is refused as
 * `unidentified` — including when the rank pass dropped a *different* model's
 * column, since whoever remains has quietly absorbed its utilization. The rank
 * tolerance is a numerical floor for the solve; this is the honesty floor for
 * the answer, and it is the only one that looks across models.
 *
 * A negative coefficient is a **refusal, not a clamp**: both costs are
 * physically non-negative, so a negative one means this data cannot separate
 * the terms — and publishing the clamped 0 instead would state "requests are
 * free" as a measurement nobody made. Refusing keeps the null meaning "not
 * enough evidence to say", which is what every null in this file means.
 * Models are refused one at a time and the fit is never re-run on a set chosen
 * by its own output.
 */
export function explainSplits(intervals: Interval[], sinceMs: number, untilMs: number): SplitDiagnostic[] {
  const rows = intervals.filter(
    (interval) => interval.toT >= sinceMs && interval.toT < untilMs && usableForSplit(interval)
  );
  const models = [...new Set(rows.flatMap((interval) => Object.keys(interval.tok)))].sort();
  if (models.length === 0 || rows.length === 0) return [];

  const weighted = models.map((model) => rows.map((interval) => {
    const counts = interval.tok[model];
    return counts === undefined ? 0 : weightedTokens(counts, model) / MTOK;
  }));
  const requests = models.map((model) => rows.map((interval) => interval.req[model] ?? 0));
  const y = rows.map((interval) => interval.dUtil);

  const diagnostics: SplitDiagnostic[] = models.map((model, m) => {
    let sww = 0, srr = 0, swr = 0, intervalCount = 0, utilSum = 0;
    const dates = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const w = weighted[m][i], q = requests[m][i];
      sww += w * w; srr += q * q; swr += w * q;
      if (w > 0) { intervalCount++; utilSum += y[i]; dates.add(utcDate(rows[i].toT)); }
    }
    // A dead column is not separable from anything, and reads as r² = 1.
    const r2 = sww <= 0 || srr <= 0 ? 1 : (swr * swr) / (sww * srr);
    return {
      model, r2, intervals: intervalCount, utilSum, days: dates.size,
      independentShare: 0, refusal: null, fit: null, raw: null
    };
  });

  // Token columns first, then the request columns of the models still eligible
  // for one, each normalized so the rank tolerance is a share.
  const cols: number[][] = [];
  const owner: { model: number; term: 'tok' | 'req' }[] = [];
  const norms: number[] = [];
  const offer = (values: number[], model: number, term: 'tok' | 'req'): void => {
    let norm = 0;
    for (const x of values) norm += x * x;
    norm = Math.sqrt(norm);
    if (norm <= 0) return; // nothing observed — the rank pass would drop it anyway
    cols.push(values.map((x) => x / norm));
    owner.push({ model, term });
    norms.push(norm);
  };
  models.forEach((_, m) => offer(weighted[m], m, 'tok'));
  const collinear = models.map((_, m) => diagnostics[m].r2 > SPLIT_MAX_R2);
  models.forEach((_, m) => { if (!collinear[m]) offer(requests[m], m, 'req'); });

  const scaled = leastSquares(cols, y, SPLIT_RANK_TOL);
  const coef = new Map<string, number>();
  scaled.forEach((value, c) => {
    if (value === null) return;
    coef.set(`${owner[c].model}:${owner[c].term}`, value / norms[c]);
  });

  // How well conditioned each model's own columns are against everything else
  // in the design — the guard neither the r² ceiling nor the rank tolerance
  // covers. A model with no column at all keeps its 0 and is refused below.
  const shares = independentShares(cols);
  shares.forEach((share, c) => {
    const diagnostic = diagnostics[owner[c].model];
    diagnostic.independentShare = diagnostic.independentShare === 0
      ? share
      : Math.min(diagnostic.independentShare, share);
  });

  // Refusals are reported most-informative first, which is not the order they
  // are computed in: a model seen once is collinear *because* it was seen once,
  // and "not enough evidence" is the reason worth reading.
  for (let m = 0; m < models.length; m++) {
    const diagnostic = diagnostics[m];
    const perMTok = coef.get(`${m}:tok`);
    const perRequest = coef.get(`${m}:req`);
    if (perMTok !== undefined && perRequest !== undefined) {
      diagnostic.raw = { pctPerMWeighted: perMTok, pctPerRequest: perRequest };
    }
    if (
      diagnostic.intervals < SPLIT_FLOORS.minIntervals
      || diagnostic.utilSum < SPLIT_FLOORS.minUtil
      || diagnostic.days < SPLIT_FLOORS.minDays
    ) {
      diagnostic.refusal = 'thin-evidence';
      continue;
    }
    if (collinear[m]) {
      diagnostic.refusal = 'collinear';
      continue;
    }
    if (
      perMTok === undefined || perRequest === undefined
      || diagnostic.independentShare < SPLIT_MIN_INDEPENDENT_SHARE
    ) {
      diagnostic.refusal = 'unidentified';
      continue;
    }
    if (!Number.isFinite(perMTok) || !Number.isFinite(perRequest) || perMTok < 0 || perRequest < 0) {
      diagnostic.refusal = 'negative';
      continue;
    }
    diagnostic.fit = {
      pctPerMWeighted: perMTok,
      pctPerRequest: perRequest,
      intervals: diagnostic.intervals,
      utilSum: diagnostic.utilSum
    };
  }
  return diagnostics;
}

/** Just the models whose split is worth reporting — see {@link explainSplits}. */
export function fitSplits(intervals: Interval[], sinceMs: number, untilMs: number): Map<string, SplitFit> {
  const out = new Map<string, SplitFit>();
  for (const diagnostic of explainSplits(intervals, sinceMs, untilMs)) {
    if (diagnostic.fit !== null) out.set(diagnostic.model, diagnostic.fit);
  }
  return out;
}

/** One model's rate from the one-term joint fit, in both the units the card speaks. */
export interface RateFit {
  /**
   * Weighted tokens per percentage point — the same unit as
   * {@link ModelRate.weightedPerPct}, so the two estimators sit on one row and
   * compare directly. Always finite and positive: the reciprocal below is
   * refused before it can be published as `Infinity`.
   */
  weightedPerPct: number;
  /** Utilization points per 1M weighted tokens — the coefficient as fitted. Never negative. */
  pctPerMWeighted: number;
  /** Intervals in which this model spent anything — the evidence, not a published rate. */
  intervals: number;
  /** Cumulative utilization points across those intervals. */
  utilSum: number;
}

/** Why one model got no fitted rate, in the words the probe and the docs use. */
export type RateRefusal =
  /** Under {@link CURRENT_FLOORS} — not enough intervals, movement, or days. */
  | 'thin-evidence'
  /**
   * Its column is in — or too near — the span of the other models': this data
   * cannot tell it apart from whatever it always runs beside. Covers both an
   * exactly dependent column and one whose independent share is under
   * {@link SPLIT_MIN_INDEPENDENT_SHARE}.
   */
  | 'unidentified'
  /** Least squares wanted a non-positive cost per token. */
  | 'negative';

/** One model's line of the one-term fit's reasoning, reported whatever the outcome. */
export interface RateDiagnostic {
  model: string;
  /** Fitted rows in which this model spent anything. */
  intervals: number;
  /** Cumulative utilization points over those rows. */
  utilSum: number;
  /** Distinct UTC dates those rows fall on — checked against {@link CURRENT_FLOORS}. */
  days: number;
  /**
   * How much of this model's unit-length column survives projecting out every
   * other model's — 1 is orthogonal to all of them, 0 is a combination of
   * them. Compare against {@link SPLIT_MIN_INDEPENDENT_SHARE}.
   */
  independentShare: number;
  /** Null exactly when `fit` is set. */
  refusal: RateRefusal | null;
  fit: RateFit | null;
  /**
   * What least squares actually returned for this model in `pt/Mtok`, sign and
   * all, before the floors and the sign refusal — null when its column was
   * never in the solve.
   *
   * **Diagnostic only.** A negative cost is not a measurement; the probe
   * prints it because "the fit came back impossible" and "the fit never ran"
   * are different findings.
   */
  raw: number | null;
}

/**
 * Which intervals the one-term joint fit reads — the same set as the two-term
 * fit **minus its request-count condition**.
 *
 * `{model}`, `mixed` and `idle` are in; `external` and everything
 * {@link isUnpriced} names are out, for the reasons {@link usableForSplit}
 * gives — and through `isUnpriced` for the same reason, so a kind added later
 * beside `gap` cannot walk into the fit.
 *
 * **It deliberately does not test `reqUsable`.** That flag is a two-term-only
 * requirement: a missing request count says nothing about the token totals,
 * and `usableForSplit` gates on it only because its second regressor *is* the
 * request column. This fit has one regressor and it is tokens. Copying
 * `usableForSplit` wholesale would have thrown away the ~40% of live ledger
 * lines written before the recorder produced counts, for nothing.
 */
function usableForRate(interval: Interval): boolean {
  return !isUnpriced(interval.kind) && interval.kind !== 'external';
}

/**
 * Fit utilization against **one** regressor per model — its weighted tokens —
 * over `[sinceMs, untilMs)`, jointly across every usable interval, and report
 * the reasoning for each model either way.
 *
 * Why this beside the pooled ratio: the pooled rate needs one model to hold
 * {@link DOMINANCE} of an interval, so every window where two models ran
 * together is discarded — and a model used only as a subagent beside a driver
 * model owns nothing at all and gets no rate whatsoever. Fitting all models
 * jointly needs no ownership: one equation per interval, one unknown per
 * model, and many intervals. Measured on this machine's logs over 17 days
 * (2026-09-05) the mixed intervals are only 6.9% of the moved points but carry
 * most of the information about telling models apart — the two estimators
 * disagreed by +58% to +141% on the models that cleared these gates.
 *
 * The gates are the two-term fit's, minus the one that has nothing to say
 * here. {@link SPLIT_RANK_TOL} is the numerical floor the solve needs and
 * {@link SPLIT_MIN_INDEPENDENT_SHARE} is the honesty floor for the answer —
 * the guard that matters most, because cross-model collinearity is the entire
 * risk when every column belongs to a different model.
 * {@link SPLIT_MAX_R2} is **deliberately not applied**: it compares a model's
 * own two regressors against each other, and this fit gives a model one.
 *
 * The floors are {@link CURRENT_FLOORS}, not {@link SPLIT_FLOORS}.
 * `SPLIT_FLOORS` is doubled because the split fits two parameters per model;
 * this fits one — the same count the pooled ratio fits — so it earns the same
 * floor rather than the doubled one. That is a decision, not an oversight.
 *
 * A non-positive coefficient is a **refusal, not a clamp**, for the reason
 * {@link explainSplits} gives, and with one more edge of its own: the rate the
 * card publishes is `1M / coefficient`, so a clamped zero would not read as
 * "these tokens are free" but as an infinite price.
 */
export function explainRates(
  intervals: Interval[], sinceMs: number, untilMs: number,
  /**
   * A parameter rather than the hardcoded {@link CURRENT_FLOORS} it used to
   * read, so the weekly fit can pass {@link WEEKLY_FLOORS}. Defaulted, so every
   * existing caller is behaviourally unchanged.
   */
  floors: RateFloors = CURRENT_FLOORS
): RateDiagnostic[] {
  const rows = intervals.filter(
    (interval) => interval.toT >= sinceMs && interval.toT < untilMs && usableForRate(interval)
  );
  const models = [...new Set(rows.flatMap((interval) => Object.keys(interval.tok)))].sort();
  if (models.length === 0 || rows.length === 0) return [];

  const weighted = models.map((model) => rows.map((interval) => {
    const counts = interval.tok[model];
    return counts === undefined ? 0 : weightedTokens(counts, model) / MTOK;
  }));
  const y = rows.map((interval) => interval.dUtil);

  const diagnostics: RateDiagnostic[] = models.map((model, m) => {
    let intervalCount = 0, utilSum = 0;
    const dates = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      if (weighted[m][i] <= 0) continue;
      intervalCount++;
      utilSum += y[i];
      dates.add(utcDate(rows[i].toT));
    }
    return {
      model, intervals: intervalCount, utilSum, days: dates.size,
      independentShare: 0, refusal: null, fit: null, raw: null
    };
  });

  // One column per model, each normalized so the rank tolerance stays a share
  // of the column's own length rather than an absolute token count.
  const cols: number[][] = [];
  const owner: number[] = [];
  const norms: number[] = [];
  models.forEach((_, m) => {
    let norm = 0;
    for (const x of weighted[m]) norm += x * x;
    norm = Math.sqrt(norm);
    if (norm <= 0) return; // nothing observed — the rank pass would drop it anyway
    cols.push(weighted[m].map((x) => x / norm));
    owner.push(m);
    norms.push(norm);
  });

  const scaled = leastSquares(cols, y, SPLIT_RANK_TOL);
  const coef = new Map<number, number>();
  scaled.forEach((value, c) => { if (value !== null) coef.set(owner[c], value / norms[c]); });

  // Every column is in the basis for every other, including ones the solve
  // dropped: a dropped column is precisely the one whose utilization the
  // survivors silently absorb.
  independentShares(cols).forEach((share, c) => { diagnostics[owner[c]].independentShare = share; });

  // Most-informative refusal first, which is not the order they are computed
  // in: a model seen twice is unidentifiable *because* it was seen twice, and
  // "not enough evidence" is the reason worth reading.
  for (let m = 0; m < models.length; m++) {
    const diagnostic = diagnostics[m];
    const perMTok = coef.get(m);
    if (perMTok !== undefined) diagnostic.raw = perMTok;
    if (
      diagnostic.intervals < floors.minIntervals
      || diagnostic.utilSum < floors.minUtil
      || diagnostic.days < floors.minDays
    ) {
      diagnostic.refusal = 'thin-evidence';
      continue;
    }
    if (perMTok === undefined || diagnostic.independentShare < SPLIT_MIN_INDEPENDENT_SHARE) {
      diagnostic.refusal = 'unidentified';
      continue;
    }
    // `<= 0` rather than `< 0`: zero is where the reciprocal below becomes
    // `Infinity`, and an infinite price is not a measurement either.
    if (!Number.isFinite(perMTok) || perMTok <= 0) {
      diagnostic.refusal = 'negative';
      continue;
    }
    diagnostic.fit = {
      weightedPerPct: MTOK / perMTok,
      pctPerMWeighted: perMTok,
      intervals: diagnostic.intervals,
      utilSum: diagnostic.utilSum
    };
  }
  return diagnostics;
}

/** Just the models whose fitted rate is worth reporting — see {@link explainRates}. */
export function fitRates(
  intervals: Interval[], sinceMs: number, untilMs: number,
  floors: RateFloors = CURRENT_FLOORS
): Map<string, RateFit> {
  const out = new Map<string, RateFit>();
  for (const diagnostic of explainRates(intervals, sinceMs, untilMs, floors)) {
    if (diagnostic.fit !== null) out.set(diagnostic.model, diagnostic.fit);
  }
  return out;
}

/**
 * Signed percent of the fitted rate against the pooled one — how far the two
 * estimators disagree, which is the disclosure and never a verdict.
 *
 * Null when either rate is missing, and null rather than `Infinity` when the
 * pooled rate is not positive: a percentage against zero is not a comparison.
 */
export function fitDeviation(fitted: number | null, pooled: number | null): number | null {
  if (fitted === null || pooled === null) return null;
  if (!Number.isFinite(fitted) || !Number.isFinite(pooled) || pooled <= 0) return null;
  return deviation(fitted, pooled);
}
