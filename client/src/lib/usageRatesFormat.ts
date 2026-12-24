/**
 * usageRatesFormat.ts — the pure formatting behind the token-value card.
 *
 * Out of the component so the statements the card makes can be tested. Nothing
 * here rounds a *decision* — the verdict arrives from the server.
 *
 * The card is a status board: it answers one question at the top
 * ({@link statusLine}), states each model's figures under their own labels, and
 * puts every definition in one place ({@link RATES_GLOSSARY}). So the functions
 * here return *parts* — a headline and its counts, a current clause and a
 * baseline clause — rather than pre-joined sentences. Where a word inside a
 * clause needs its own emphasis, the component finds it by prefix; the copy
 * still lives here.
 */

import type {
  BoostHour, ModelDayRate, ModelRateRow, ModelRateVerdict, ModelThinReason, UsageBoost, UsageCoverage, UsageRatesResponse
} from '../../../shared/types';
import type { StatTile } from './usageProfile';

/**
 * The day floors a verdict needs, stated once and read by two strings — the
 * `thin` hint and {@link evidenceParts}' `of 7 days`.
 *
 * Deliberately **not** imported from `server/lib/usage-rate.ts`'s
 * `BASELINE_FLOORS`, which is where the number is actually decided: the only
 * thing crossing the FE/BE boundary in this repo is the typed JSON in
 * `shared/types.ts`, and a client module importing server code would be a
 * runtime coupling for one integer. If the server ever moves off 7, this
 * constant is the one place the card has to follow, and
 * `test/guards/client-server-caps.test.ts` goes red until it does.
 */
export const BASELINE_DAY_FLOOR = 7;
export const CURRENT_DAY_FLOOR = 2;

/**
 * The three other constants the day strip mirrors from the server, under the
 * same rule as the two above — one integer each is not worth a runtime import
 * across the boundary, and each names the server constant it has to follow.
 *
 * `DRIFT_BAND_PCT` is `DRIFT_PCT`: the cells step at the band the verdict is
 * called on, so a cell outside it means "this day alone would have been called
 * drift". `DAY_FLOOR_PTS` is `CURRENT_FLOORS.minUtil`, the floor under which
 * the server marks a day `thin` — one of four reasons a day is `thin`, the others being
 * separation failures (`ModelThinReason`); the tip names it. `CURRENT_DAYS` is
 * `CURRENT_MS` in days — where the strip draws the current window's start.
 * All three are pinned by `test/guards/client-server-caps.test.ts`, and so is every constant in the next block.
 */
export const DRIFT_BAND_PCT = 20;
export const DAY_FLOOR_PTS = 5;
export const CURRENT_DAYS = 3;
const DAY_MS = 86_400_000;

/**
 * The rest of the server rules the card's copy states, under the same rule and pinned by the same suite (#509) — each one interpolated where the
 * card says it, so no sentence types a number the server decides.
 *
 * From `server/lib/usage-rate.ts`: `DOMINANCE_PCT` is `DOMINANCE` as a percentage, the token share that makes a window one model's own;
 * `CURRENT_MIN_WINDOWS` is `CURRENT_FLOORS.minIntervals`; `BASELINE_DAYS` is `BASELINE_MS` in days, the span the verdict is fitted over.
 * From `server/lib/usage-boost.ts`: the weekday peak hours `PEAK_START_HOUR_ET`–`PEAK_END_HOUR_ET`, `BOOST_MIN_RATIO`, `BOOST_MIN_RUN_DAYS`,
 * `WEEKEND_MIN_RUN_DAYS`, and `BOOST_DAYS`, which is `BOOST_MS` in days.
 */
export const DOMINANCE_PCT = 90;
export const CURRENT_MIN_WINDOWS = 10;
export const BASELINE_DAYS = 17;
export const PEAK_START_HOUR_ET = 8;
export const PEAK_END_HOUR_ET = 14;
export const BOOST_MIN_RATIO = 1.5;
export const BOOST_MIN_RUN_DAYS = 3;
export const WEEKEND_MIN_RUN_DAYS = 2;
export const BOOST_DAYS = 14;

/** The weekday peak window, as the glossary prints it. */
const PEAK_HOURS = `${etHourLabel(PEAK_START_HOUR_ET)}–${etHourLabel(PEAK_END_HOUR_ET)} ET`;

/** The card's body while no model has a row yet (and the ledger is recording): every floor a row has to clear, named. */
export const RATES_EMPTY_TEXT = `Nothing measurable yet. A model appears here once it has held at least ${DOMINANCE_PCT}% of the tokens in `
  + `${CURRENT_MIN_WINDOWS} recorded windows that moved the limit by at least ${DAY_FLOOR_PTS} pts across ${CURRENT_DAY_FLOOR} separate days, or once `
  + `${CURRENT_MIN_WINDOWS} windows of shared use meeting the same floors are enough to tell its cost apart from the models beside it — until then `
  + 'every interval is still being collected.';

/**
 * Tokens, at a magnitude a person can hold in their head. One decimal in the
 * millions, where the interesting numbers live. `—` for null, never `0`:
 * printing zero would claim a measurement that was never fitted.
 */
export function formatTok(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  // The unit is picked on the rounded value: 999,500 would otherwise print `1000k`.
  if (Math.abs(n) >= 999_500) return (n / 1_000_000).toFixed(1) + 'M';
  if (Math.abs(n) >= 1_000) return Math.round(n / 1_000) + 'k';
  return String(Math.round(n));
}

/**
 * What a point of the **weekly** limit costs, as one line that closes
 * the row's ledger reading — carrying whichever of the two estimators actually produced a number.
 *
 * `null` — not `—` — when neither did: a line the card omits rather than a dash
 * claiming a measurement nobody made.
 *
 * **Naming the week is the whole point.** Every tile on the row prices the
 * 5-hour window, and a weekly rate is ~8–14× larger, so a line that did not say
 * which window it meant would read as a tenfold drift in the 5-hour rate. It
 * makes **no comparison to the 5-hour rate**: the two are different quantities,
 * and a ratio between them would read as a conversion factor the data does not
 * support — the two clean measurements of it disagree by 57%.
 */
export function weeklyAsideText(
  pooledWeightedPerPct: number | null, fittedWeightedPerPct: number | null
): string | null {
  const usable = (n: number | null): number | null =>
    n !== null && Number.isFinite(n) ? n : null;
  const pooled = usable(pooledWeightedPerPct);
  const fitted = usable(fittedWeightedPerPct);
  if (pooled === null && fitted === null) return null;
  const parts: string[] = [];
  if (pooled !== null) parts.push(`pooled ${formatTok(pooled)}`);
  if (fitted !== null) parts.push(`fitted ${formatTok(fitted)}`);
  return `weekly limit: ${parts.join(' · ')} weighted / 1%`;
}

/** Signed percent, one decimal. The sign is the point, so it is always shown. */
export function formatDeviation(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return (pct < 0 ? '-' : '+') + Math.abs(pct).toFixed(1) + '%';
}

/** "10 windows · 2 days · 5.0 pts" — the evidence a rate rests on, always beside it. */
export function evidenceText(intervals: number, days: number, utilSum: number): string {
  const windows = `${intervals} window${intervals === 1 ? '' : 's'}`;
  return `${windows} · ${dayCount(days)} · ${utilSum.toFixed(1)} pts`;
}

/** "1 day" / "9 days". Split out because three call sites read it. */
function dayCount(days: number): string {
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * What the card says about the baseline, in the three states it has.
 *
 * `forming` is the state this function exists for: a baseline can hold days of
 * evidence and still be refused for not holding enough of them, and with every
 * baseline rate null there was nothing on screen telling that apart from a
 * baseline that does not exist yet. That gap is how a one-day baseline came to
 * be badged as drift without disclosing what it was measured against.
 */
export function baselineText(weightedPerPct: number | null, days: number): string {
  if (days <= 0) return 'no baseline yet';
  if (weightedPerPct === null || !Number.isFinite(weightedPerPct)) {
    return `baseline forming · ${dayCount(days)}`;
  }
  return `baseline ${formatTok(weightedPerPct)} · ${dayCount(days)}`;
}

const THIN_HINT: Record<Exclude<ModelThinReason, 'floor'>, string> = {
  mixed: "most of this model's points were priced out as another model's — its rate can't be separated from them",
  repriced: "another model's rate moved in the current window — this one is not judged until it settles",
  unpriced: "another model spent here without a rate of its own yet — this model's rate can't be separated from it"
};

const THIN_DAY_REASON: Record<ModelThinReason, string> = {
  floor: `under ${DAY_FLOOR_PTS} pts — not coloured`,
  mixed: "mostly another model's spend — can't be separated, not coloured",
  repriced: "another model's rate moved — can't be separated, not coloured",
  unpriced: "another model has no rate yet — can't be separated, not coloured"
};

/** Badge copy per verdict. The hint is the sentence the badge cannot fit. */
export function verdictText(verdict: ModelRateVerdict, thinReason?: ModelThinReason): { label: string; hint: string } {
  switch (verdict) {
    case 'drift':
      return {
        label: 'drift',
        hint: 'the weighted rate has moved more than 20% against the 14-day baseline'
          + ' — measured surface by surface once both surfaces have a baseline'
      };
    case 'mix-shift':
      return {
        label: 'mix shift',
        hint: 'the raw token count moved but the weighted rate did not — a change of habit, not a repricing'
      };
    case 'surface-shift':
      return {
        label: 'surface shift',
        hint: 'the pooled rate moved more than 20% but, headless and interactive each on its own, it did not'
          + ' — the mix of sessions changed, not the price'
      };
    case 'stable':
      return { label: 'stable', hint: 'the weighted rate is within 20% of its baseline' };
    default:
      return {
        label: 'collecting',
        hint: thinReason === undefined || thinReason === 'floor'
          ? `a verdict needs ${BASELINE_DAY_FLOOR} separate days behind the baseline`
            + ` and ${CURRENT_DAY_FLOOR} behind the current window`
          : THIN_HINT[thinReason]
      };
  }
}

/**
 * The question the card answers first, and its answer.
 *
 * **Mix shift is not drift** and never enters the headline: it says the token
 * mix moved while the price did not, which is the opposite of the thing the
 * headline is watching for. It still gets a count, because it is a state a
 * model is in.
 *
 * `null` for an empty list — the "Nothing measurable yet" note stands alone,
 * and "No model is drifting" over no models would be a claim about nothing.
 */
export function statusLine(models: ModelRateRow[]): {
  headline: string; counts: { label: string; n: number }[];
} | null {
  if (models.length === 0) return null;
  const drifting = models.filter(m => m.verdict === 'drift').length;
  const headline = drifting === 0
    ? 'No model is drifting'
    : `${drifting} model${drifting === 1 ? ' is' : 's are'} drifting`;
  // A fixed order, not a frequency sort: the reader learns where to look, and
  // the list is not a ranking. Zero counts are omitted — a row of zeroes reads
  // as a fault, the same rule the coverage list follows.
  const order: ModelRateVerdict[] = ['drift', 'surface-shift', 'mix-shift', 'stable', 'thin'];
  const counts = order
    .map(v => ({ label: verdictText(v).label, n: models.filter(m => m.verdict === v).length }))
    .filter(c => c.n > 0);
  return { headline, counts };
}

/**
 * The per-surface breakdown under a model's name — `interactive 455k ·
 * headless 249k` — or null when neither surface has a current rate.
 *
 * The card's honesty rule is that no rate is comparable across models; this is
 * the same rule across surfaces (bug-23). A headless point and an interactive
 * point are not the same goods, so a pooled rate that moved because the
 * proportion between them did is only readable with the two shown apart. A
 * surface too thin to rate is left out rather than dashed, the way a zero count
 * is left out of the status line.
 */
export function surfaceText(row: ModelRateRow): string | null {
  const parts = row.surfaces
    .filter(s => s.weightedPerPct !== null && Number.isFinite(s.weightedPerPct))
    .map(s => `${s.surface} ${formatTok(s.weightedPerPct)}`);
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * Has this model anything to show at all? The rows this refuses go to the fold
 * line rather than rendering three dashes each — a dash is honest for *one*
 * missing figure beside two present ones, and pure noise for a whole row.
 */
export function hasFigures(row: ModelRateRow): boolean {
  return [row.weightedPerPct, row.rawPerPct, row.fittedWeightedPerPct]
    .some(n => n !== null && Number.isFinite(n));
}

/**
 * The evidence line, split in two — the fix for a line that read
 * `baseline forming · 4 days · 585 windows · 4 days · 663.0 pts`, where two
 * identical "4 days" meant two different windows and nothing said which.
 *
 * `forming · N of 7 days` names the floor while the baseline is under it, and
 * stops naming it once past: a baseline that holds 9 days and is still forming
 * is being refused for some *other* reason, and "9 of 7" would be nonsense.
 */
export function evidenceParts(row: ModelRateRow): { current: string; baseline: string } {
  const current = evidenceText(row.intervals, row.days, row.utilSum);
  const rate = row.baselineWeightedPerPct;
  if (row.baselineDays <= 0) return { current, baseline: 'none yet' };
  if (rate === null || !Number.isFinite(rate)) {
    return {
      current,
      baseline: row.baselineDays < BASELINE_DAY_FLOOR
        ? `forming · ${row.baselineDays} of ${BASELINE_DAY_FLOOR} days`
        : `forming · ${dayCount(row.baselineDays)}`
    };
  }
  return { current, baseline: `${formatTok(rate)} · ${dayCount(row.baselineDays)}` };
}

/** One model on the fold line: what it is, and how far it has got. */
export function waitingText(row: ModelRateRow): string {
  return `${row.model} · ${row.intervals} window${row.intervals === 1 ? '' : 's'}`;
}

/**
 * One bucket's share of everything that moved. One decimal under 1%, because a
 * real 0.2% rounded to `0%` reads as a bucket that is empty — and the whole
 * point of the split is that one of these buckets is genuinely tiny.
 */
export function formatShareOf(points: number, movedPct: number): string {
  if (movedPct <= 0 || !Number.isFinite(points / movedPct)) return '0%';
  const pct = (points / movedPct) * 100;
  return pct > 0 && pct < 1 ? pct.toFixed(1) + '%' : Math.round(pct) + '%';
}

/**
 * The coverage bar's headline: how much of the measured movement fell in
 * windows one model owned — not how much reached a rate. Null when nothing moved — a share of nothing is not 0%, and
 * the whole block is omitted rather than drawn empty.
 */
export function measuredShare(coverage: UsageCoverage): string | null {
  if (coverage.movedPct <= 0) return null;
  return formatShareOf(coverage.pricedPct, coverage.movedPct);
}

/** The denominator as a bare figure. `en-US` explicitly, so tests pin it. */
export function movedTotal(coverage: UsageCoverage): string {
  return Math.round(coverage.movedPct).toLocaleString('en-US');
}

/** The denominator, in the reader's words. */
export function movedLabel(coverage: UsageCoverage): string {
  return `of ${movedTotal(coverage)} pts moved`;
}

/**
 * The refusals, largest first, each named for its cause — and **only** the ones
 * that cost something: a row of zeroes reads as a fault.
 *
 * `external` is listed from `coverage.externalPct`, never from the response's
 * `externalSharePct`. The two are different denominators, not a discrepancy:
 * `externalSharePct` divides by the *attributable* movement, these buckets
 * divide by everything that moved. Reading the bucket is what makes this list
 * sum with the bar above it.
 *
 * Recorder downtime is listed whenever *either* counter is non-zero, so `0%`
 * can appear beside real hours. That is the correct statement and not a
 * rounding artifact: most breaks overlap no interval at all, so time was lost
 * and nothing was spent in it.
 */
export function coverageRows(coverage: UsageCoverage): { value: string; label: string }[] {
  const { movedPct, startProvable } = coverage;
  if (movedPct <= 0) return [];
  const share = (points: number): string => formatShareOf(points, movedPct);
  const ranked: { points: number; value: string; label: string }[] = [];

  if (startProvable && coverage.preLedgerPct > 0) {
    ranked.push({
      points: coverage.preLedgerPct,
      value: share(coverage.preLedgerPct),
      label: 'predates recording · ages out on its own'
    });
  }
  if (coverage.externalPct > 0) {
    ranked.push({
      points: coverage.externalPct,
      value: share(coverage.externalPct),
      label: 'spent on another device · excluded from the fit'
    });
  }
  if (coverage.partialPct > 0) {
    ranked.push({
      points: coverage.partialPct,
      value: share(coverage.partialPct),
      label: 'windows the recorder only part-covered'
    });
  }
  if (coverage.missingPct > 0 || coverage.recorderBreakHours > 0) {
    ranked.push({
      points: coverage.missingPct,
      value: share(coverage.missingPct),
      label: `recorder down ${coverage.recorderBreakHours.toFixed(1)} h`
    });
  }
  ranked.sort((a, b) => b.points - a.points);
  return ranked.map(({ value, label }) => ({ value, label }));
}

/**
 * The shared-between-models bucket, said once beside the refusals rather than in them: those intervals are **read** — the separated rate prices every
 * other model out of them — so listing them as refused would say the headline figure rests on less than it does. Null when none moved.
 */
export function sharedLine(coverage: UsageCoverage): string | null {
  if (coverage.movedPct <= 0 || coverage.mixedPct <= 0) return null;
  return `${formatShareOf(coverage.mixedPct, coverage.movedPct)} of the points moved in windows shared between models — not refused: the separated rate reads `
    + 'them, pricing each other model out at its own rate.';
}

/**
 * Which thin-row notes the card owes. The first-fortnight sentence is true only of a row thin on the day floors; a row thin because its neighbours'
 * share cannot be priced out is not waiting for days, so it gets a line of its own.
 */
export function thinNotes(models: ModelRateRow[]): { floors: boolean; separation: boolean } {
  const thin = models.filter(m => m.verdict === 'thin');
  return {
    floors: thin.some(m => m.thinReason === undefined || m.thinReason === 'floor'),
    separation: thin.some(m => m.thinReason !== undefined && m.thinReason !== 'floor')
  };
}

/** The one line for rows thin on a separation reason, whichever it was. */
export const SEPARATION_THIN_NOTE = "Rows marked mixed, repriced or unpriced wait until their neighbours' share of the same windows can be priced out.";

/**
 * The caveat that qualifies every row above rather than adding to them: with the
 * start of recording unprovable, nothing may be claimed as pre-ledger and
 * `missingPct` has absorbed whatever predates it. Null when the start is known.
 */
export function coverageCaveat(coverage: UsageCoverage): string | null {
  if (coverage.startProvable) return null;
  return 'The ledger has rotated, so the start of recording is unknown — whatever '
    + 'predates it is counted as recorder downtime below.';
}

/**
 * Which colour step a day cell takes — polarity against the model's baseline,
 * not magnitude.
 *
 * Two hues and a neutral middle rather than one ramp, because the question the
 * strip answers is "which side of the baseline did this day land on", and a
 * single-hue ramp of the rate itself needs the baseline figure in the reader's
 * head. Stepped at the verdict's own band and twice it, with the boundaries
 * falling exactly as `driftRow`'s do: `|dev| > 20` is drift there, so exactly
 * 20 is `within` here. `unjudged` is a rated day with no baseline to judge
 * against — the strip that would show it is not drawn (see {@link showsDays}),
 * but the function stays total.
 */
export type DayStep = 'far-below' | 'below' | 'within' | 'above' | 'far-above' | 'unjudged';

export function dayStep(deviationPct: number | null): DayStep {
  if (deviationPct === null || !Number.isFinite(deviationPct)) return 'unjudged';
  if (deviationPct > 2 * DRIFT_BAND_PCT) return 'far-above';
  if (deviationPct > DRIFT_BAND_PCT) return 'above';
  if (deviationPct < -2 * DRIFT_BAND_PCT) return 'far-below';
  if (deviationPct < -DRIFT_BAND_PCT) return 'below';
  return 'within';
}

/**
 * The class a day cell wears: its colour step when rated, otherwise its state,
 * which the stylesheet renders as texture. `none` is the bare cell.
 */
export function dayClass(day: ModelDayRate): string {
  if (day.state === 'rated') {
    const step = dayStep(day.deviationPct);
    return step === 'unjudged' ? '' : step;
  }
  return day.state === 'none' ? '' : day.state;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-09-08` → `Sep 8`. UTC, like the date it is given. */
export function dayLabel(date: string): string {
  const d = new Date(date + 'T00:00:00Z');
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * What a day cell says when hovered, focused or pressed — the readout, since
 * an 18-cell strip on a phone is too small to carry a figure in the cell.
 *
 * One fact per line, `pre-line` rendered: the date first and always, then the
 * rate, the comparison when there is a baseline, the evidence, and for a thin
 * day the reason it carries a figure but no colour. `today` is the UTC date of
 * `generatedAt`, so the last cell can say it is still filling.
 */
export function dayTip(day: ModelDayRate, today: string): string {
  const when = `${dayLabel(day.date)} (UTC)${day.date === today ? ' · today so far' : ''}`;
  if (day.state === 'pre-ledger') return `${when}\nbefore recording began`;
  if (day.state === 'none') return `${when}\nno spend from this model that day`;
  // A thin day whose residual was <= 0 carries no figure; it still says why.
  const lines = [when];
  if (day.weightedPerPct !== null && Number.isFinite(day.weightedPerPct)) {
    lines.push(`${formatTok(day.weightedPerPct)} weighted tok / 1%`);
  }
  if (day.weightedPerPct !== null && day.deviationPct !== null && Number.isFinite(day.deviationPct)) {
    lines.push(`${formatDeviation(day.deviationPct)} vs baseline`);
  }
  lines.push(`${day.intervals} window${day.intervals === 1 ? '' : 's'} · ${day.utilSum.toFixed(1)} pts`);
  if (day.state === 'thin') lines.push(THIN_DAY_REASON[day.thinReason ?? 'floor']);
  return lines.join('\n');
}

/**
 * Where along the strip the current window begins, as a fraction of its width.
 *
 * The window starts `CURRENT_DAYS` before `generatedAt`, which is almost never
 * a midnight — so the rule cuts *through* a day cell, at its true position.
 * That is the honest geometry: the day it cuts belongs to both windows, and it
 * is why the evidence line can say "4 days" for a 3-day window. Null for an
 * empty strip. Clamped, so a clock oddity draws a rule at an edge rather than
 * off the strip.
 */
export function cutFraction(daily: ModelDayRate[], generatedAt: string): number | null {
  if (daily.length === 0) return null;
  const start = Date.parse(daily[0].date + 'T00:00:00Z');
  const cut = Date.parse(generatedAt) - CURRENT_DAYS * DAY_MS;
  if (!Number.isFinite(start) || !Number.isFinite(cut)) return null;
  return Math.max(0, Math.min(1, (cut - start) / (daily.length * DAY_MS)));
}

/**
 * Does this row draw its strip? Only with a baseline: without one every cell
 * would be the same unjudged grey, and a row of grey under a `collecting` badge
 * reads as a broken chart rather than as a chart with nothing to say yet. The
 * evidence line already says the baseline is forming.
 */
export function showsDays(row: ModelRateRow): boolean {
  const base = row.baselineWeightedPerPct;
  return base !== null && Number.isFinite(base) && row.daily.length > 0;
}

/**
 * Every definition the card owns, in one place, read by two renderers: the
 * `How to read this` drawer prints every one, and the ⓘ beside a figure label
 * opens the matching one. One copy of each string, so the drawer and the panel
 * cannot drift apart.
 */
export const RATES_GLOSSARY: readonly {
  key: 'weighted' | 'raw' | 'fitted' | 'baseline' | 'daily' | 'window' | 'across' | 'boost' | 'weekendBoost';
  term: string;
  text: string;
}[] = [
  {
    key: 'weighted',
    term: 'Weighted rate',
    text: 'Tokens per 1% of the limit, with each token type weighted by what it '
      + 'costs the window. Mix-invariant, so a change here is a real repricing. '
      + 'Drift is judged on this and nothing else.'
      + " Other models' spend in the same windows is priced out at their own fitted rates, so a busier neighbour does not move it."
  },
  {
    key: 'raw',
    term: 'Raw tokens',
    text: "The same 1% in plain token counts, at the model's recent mix. Moves "
      + 'when the cache-read habit moves, so it is a translation, not a price.'
  },
  {
    key: 'fitted',
    term: 'Fitted',
    text: 'A second estimate of the weighted rate, measured jointly across the '
      + 'windows where several models ran together. Reads more of the evidence, '
      + 'has no baseline yet. The only figure a subagent-only model ever gets.'
  },
  {
    key: 'baseline',
    term: 'Baseline',
    text: `The trailing ${BASELINE_DAYS - CURRENT_DAYS} days before the last ${CURRENT_DAYS}. A verdict needs ${BASELINE_DAY_FLOOR} `
      + 'separate days in it.'
  },
  {
    key: 'daily',
    term: 'By day',
    text: `One cell per UTC day of the ${BASELINE_DAYS} the verdict is fitted over, coloured by how far that `
      + "day's weighted rate sits from the model's baseline: red is fewer tokens per 1% "
      + `(pricier), cyan is more (cheaper), grey is within the ±${DRIFT_BAND_PCT}% band the `
      + `verdict uses. Hatched days moved under ${DAY_FLOOR_PTS} pts or could not be separated from other models' spend, and are shown but not `
      + 'coloured; dotted days predate recording. The dashed rule is the exact start of the '
      + `${CURRENT_DAYS}-day current window — it cuts through a day because the window does.`
  },
  {
    key: 'window',
    term: 'Window · pts',
    text: 'One window is one 5-hour limit period in which this model spent tokens, alone or beside other models. '
      + "pts are the utilization percentage points left to it once the other models' spend is priced out."
  },
  {
    key: 'across',
    term: 'Across models',
    text: 'Not a price list. A model that fires more requests per token carries '
      + 'that per-request cost inside its rate, so rates compare a model to its '
      + 'own past, not to another model.'
  },
  {
    key: 'boost',
    term: 'Off-peak boost',
    text: `Watches for a time-of-day promotion — limits raised outside weekday peak hours (${PEAK_HOURS}), as in March 2026. Each `
      + "weekday's off-peak tokens per 1% are compared against that same day's peak, on the one model with the most evidence, and "
      + `both the weighted and the raw rate must rise ${BOOST_MIN_RATIO}× for ${BOOST_MIN_RUN_DAYS} days running. When it sees nothing it says nothing: no line `
      + 'under the headline means no boost was measured.'
  },
  {
    key: 'weekendBoost',
    term: 'Weekend boost',
    text: 'The weaker of the two readings. A weekend day has no peak hours of its own to compare against, so it is measured '
      + `against the weekday ${PEAK_HOURS} rate pooled across every weekday of the last ${BOOST_DAYS} days, not against the same day — a `
      + `weekend-long change in the work itself can move it where the weekday reading cannot. ${WEEKEND_MIN_RUN_DAYS} weekend days in a row must `
      + `each clear ${BOOST_MIN_RATIO}× on weighted and raw alike.`
  }
];

/** The definition behind one figure's ⓘ — the same string the drawer prints. */
export function figureTip(key: typeof RATES_GLOSSARY[number]['key']): string {
  return RATES_GLOSSARY.find(g => g.key === key)!.text;
}

/**
 * This model's share of the spend a rate was actually fitted on.
 *
 * The denominator is the *priced* total — the sum of the rows' own `utilSum` —
 * not everything that moved. Those are different questions, and this column is
 * answering "of the evidence behind these rates, how much is this model's",
 * which is the one that makes the bars in the column read as a single
 * breakdown over the owned share underneath them.
 *
 * Null, not 0, when there is nothing priced: a share of nothing is not zero.
 */
export function pricedShare(row: ModelRateRow, models: ModelRateRow[]): number | null {
  const total = models.reduce((n, m) => n + Math.max(0, m.utilSum), 0);
  if (!(total > 0)) return null;
  return Math.min(100, Math.max(0, (Math.max(0, row.utilSum) / total) * 100));
}

/** A share as the table prints it. `—` for the null the column is honest about. */
export function formatShare(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return pct > 0 && pct < 1 ? pct.toFixed(1) + '%' : Math.round(pct) + '%';
}

/** The verdict pill's modifier class — the table's four states. */
export function verdictClass(verdict: ModelRateVerdict): string {
  switch (verdict) {
    case 'stable': return 'tag-v stable';
    case 'drift': return 'tag-v drift';
    case 'mix-shift':
    case 'surface-shift': return 'tag-v mix';
    default: return 'tag-v';
  }
}

/**
 * The token-value page's five figures: how many models are priced, how many
 * have moved, how many are still collecting, how much of the spend one model
 * owned outright, and how many windows are behind the whole thing.
 *
 * Counts of *models* on the left, points and windows on the right — the strip
 * reads left to right as "what the fit concluded, then what it read".
 */
export function ratesStats(models: ModelRateRow[], coverage: UsageCoverage, windows: number): StatTile[] {
  const n = (v: ModelRateVerdict) => models.filter(m => m.verdict === v).length;
  const drifting = n('drift');
  const measured = measuredShare(coverage);
  return [
    {
      key: 'priced',
      label: 'Priced',
      value: String(n('stable') + drifting + n('mix-shift') + n('surface-shift')),
      sub: drifting === 0 ? 'no rate has moved' : 'not all of them holding'
    },
    {
      key: 'drifting',
      label: 'Drifting',
      value: String(drifting),
      warn: drifting > 0,
      sub: drifting === 0 ? 'every rate within its baseline' : 'moved past the baseline spread'
    },
    {
      key: 'collecting',
      label: 'Collecting',
      value: String(n('thin')),
      sub: n('thin') === 0 ? 'nothing waiting on evidence' : 'not enough windows, or not separable'
    },
    {
      key: 'coverage',
      label: 'Coverage',
      value: measured ?? '—',
      sub: coverage.movedPct > 0 ? movedLabel(coverage) : 'nothing has moved yet'
    },
    {
      key: 'ledger',
      label: 'Ledger',
      value: String(windows),
      sub: windows === 1 ? 'recorded window' : 'recorded windows'
    }
  ];
}

/**
 * The evidence ledger's span column: what the current fit read, without
 * repeating the window count standing in the cell beside it.
 */
export function spanText(row: ModelRateRow): string {
  return `${dayCount(row.days)} · ${row.utilSum.toFixed(0)} pts`;
}

/**
 * The ledger's reading for one model — a fact about *this* row, never the
 * hoisted one.
 *
 * `collecting` is the case that forces the distinction. Its hint is a statement
 * about the measurement, identical on every row, and printing it per row is
 * what made five rows read as five separate findings; the page states it once,
 * above the table. What belongs here instead is the row's own distance from the
 * gates — which floor it is short of, in its own numbers. Drift and mix-shift
 * hints stay: those *are* facts about one model.
 *
 * The weekly rate closes the reading on every row, thin ones included: it has its own evidence and can arrive days before the 5-hour verdict, and
 * {@link weeklyPendingNote} goes away the moment any row has one.
 */
export function ledgerReading(row: ModelRateRow): string {
  const weekly = weeklyAsideText(row.weekly.weightedPerPct, row.weekly.fittedWeightedPerPct);
  return weekly === null ? fiveHourReading(row) : `${fiveHourReading(row)}. ${weekly}`;
}

/** The 5-hour half of {@link ledgerReading}. */
function fiveHourReading(row: ModelRateRow): string {
  if (row.verdict !== 'thin') return verdictText(row.verdict).hint;
  if (row.thinReason !== undefined && row.thinReason !== 'floor') return verdictText('thin', row.thinReason).hint;
  // Both gates, with this row's own counts — the baseline first, because it is
  // the one that takes a fortnight and therefore the one still unmet at the end.
  const parts: string[] = [];
  if (row.baselineDays < BASELINE_DAY_FLOOR) {
    parts.push(`${row.baselineDays} of ${BASELINE_DAY_FLOOR} baseline days`);
  }
  if (row.days < CURRENT_DAY_FLOOR) {
    parts.push(`${row.days} of ${CURRENT_DAY_FLOOR} current days`);
  }
  if (parts.length === 0) {
    // Past both day floors and still collecting: the refusal is the window
    // count or a fit that could not tell this model from the ones beside it.
    return `${row.intervals} window${row.intervals === 1 ? '' : 's'}, not yet enough to `
      + 'separate this model from the ones it runs beside';
  }
  return `waiting on ${parts.join(' and ')}`;
}

/** `HH:00`, two digits, from an ET hour — 24 wraps to `00:00`. */
function etHourLabel(hour: number): string {
  return `${String(hour % 24).padStart(2, '0')}:00`;
}

/**
 * The hours a boost was observed on, contiguous runs collapsed: `[0..7, 14..23]` reads `00:00–08:00, 14:00–00:00 ET`. Each run's end
 * label is its last hour plus one. Runs are not joined across midnight — the list arrives ascending, and the two ends are reported as the
 * two runs they are. Null for no hours, so the sentence carries no empty clause.
 */
export function boostHoursText(hours: BoostHour[]): string | null {
  if (hours.length === 0) return null;
  const runs: [number, number][] = [];
  for (const { hour } of hours) {
    const last = runs[runs.length - 1];
    if (last !== undefined && hour === last[1] + 1) last[1] = hour;
    else runs.push([hour, hour]);
  }
  return runs.map(([from, to]) => `${etHourLabel(from)}–${etHourLabel(to + 1)}`).join(', ') + ' ET';
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The weekday boost, in one sentence — or null for every verdict but `boost`, so the null case renders nothing. Claims only what was
 * measured: more tokens per 1% than in this account's own peak hours, never that the limit doubled.
 */
export function boostLine(boost: UsageBoost): string | null {
  if (boost.verdict !== 'boost' || boost.ratio === null) return null;
  const window = `${etHourLabel(boost.peakStartHourEt)}–${etHourLabel(boost.peakEndHourEt)} ET`;
  const hours = boostHoursText(boost.hours);
  return `Off-peak boost: ${boost.ratio.toFixed(2)}× the tokens per 1% outside weekday ${window} than inside it, on ${boost.model}, `
    + `${plural(boost.days, 'weekday')} running since ${boost.since}.`
    + (hours === null ? '' : ` Carried by ${hours}.`);
}

/**
 * The weekend verdict's own sentence — null for every weekend verdict but `boost`, whatever the weekday one says; the two are independent
 * claims. It names its control in the sentence itself, because that clause is what separates it from the weekday line: a reader who sees
 * only this one has to be able to tell it is the weaker, cross-day reading.
 */
export function weekendBoostLine(boost: UsageBoost): string | null {
  const w = boost.weekend;
  if (w.verdict !== 'boost' || w.ratio === null) return null;
  const window = `${etHourLabel(boost.peakStartHourEt)}–${etHourLabel(boost.peakEndHourEt)} ET`;
  return `Weekend boost (weaker reading): ${w.ratio.toFixed(2)}× the tokens per 1% on the last ${plural(w.days, 'weekend day')} `
    + `since ${w.since}, measured against the weekday ${window} rate pooled over ${plural(w.controlDays, 'weekday')} — not against `
    + 'the same day, so a weekend-long change in the work can move it too.';
}

/**
 * How much of the weekly counter's movement fell in windows one model owned and what refused the rest, in the words the 5-hour refusals use. It never says
 * the points reached a rate: `pricedPct` counts ownership, and a rate also needs the weekly floors, so on a new account that claim would contradict
 * {@link weeklyPendingNote} right above it. One line, because it discloses a second window beside the ledger rather than opening a second breakdown. Null
 * when the weekly counter has not moved.
 */
export function weeklyCoverageLine(coverage: UsageCoverage): string | null {
  const { movedPct, pricedPct, mixedPct } = coverage;
  if (movedPct <= 0) return null;
  const refused = coverageRows(coverage).map(r => `${r.value} ${r.label}`);
  return `Weekly limit: of ${movedTotal(coverage)} pts moved, ${formatShareOf(pricedPct, movedPct)} in windows one model owned.`
    + (refused.length === 0 ? '' : ` Refused: ${refused.join('; ')}.`)
    + (mixedPct > 0 ? ` Shared between models: ${formatShareOf(mixedPct, movedPct)}.` : '');
}

/**
 * Whether the card shows its "weekly not priced yet" note: recording on, and no row carries a weekly figure, pooled or fitted.
 *
 * The note stays up until a weekly figure actually appears, not merely until
 * the first widened line is written. Measured live on 2026-09-06: the record
 * carried a weekly reading within 90 seconds of the recorder starting, while
 * every weekly slot stayed empty for the rest of the day — so gating on
 * `weeklyRecorded` alone would have shown the note for one tick and then left
 * the page looking broken, which is the state it exists to explain.
 */
export function weeklyPendingNote(rates: Pick<UsageRatesResponse, 'recording' | 'models'>): boolean {
  return rates.recording && !rates.models.some(row => row.weekly.weightedPerPct !== null || row.weekly.fittedWeightedPerPct !== null);
}
