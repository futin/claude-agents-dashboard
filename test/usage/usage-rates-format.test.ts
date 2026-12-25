import assert from 'node:assert';

import type {
  BoostHour, BoostWeekend, ModelDayRate, ModelRateRow, ModelRateVerdict, UsageBoost, UsageCoverage, UsageRatesResponse
} from '../../shared/types.js';
import {
  boostHoursText,
  boostLine,
  weekendBoostLine,
  baselineText,
  coverageCaveat,
  coverageRows,
  cutFraction,
  dayLabel,
  dayStep,
  dayTip,
  evidenceParts,
  evidenceText,
  figureTip,
  formatDeviation,
  formatShareOf,
  formatTok,
  hasFigures,
  measuredShare,
  movedLabel,
  movedTotal,
  ledgerReading,
  SEPARATION_THIN_NOTE,
  sharedLine,
  thinNotes,
  spanText,
  pricedShare,
  RATES_EMPTY_TEXT,
  RATES_GLOSSARY,
  ratesStats,
  formatShare,
  verdictClass,
  showsDays,
  statusLine,
  surfaceText,
  verdictText,
  waitingText,
  weeklyAsideText,
  weeklyCoverageLine,
  weeklyPendingNote
} from '../../client/src/lib/usageRatesFormat.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== usageRatesFormat.ts ===\n');
  let p = 0, f = 0;

  if (test('formatTok: the five documented magnitudes', () => {
    assert.strictEqual(formatTok(210_000), '210k');
    assert.strictEqual(formatTok(1_500_000), '1.5M');
    assert.strictEqual(formatTok(2_000_000), '2.0M');
    assert.strictEqual(formatTok(950), '950');
    assert.strictEqual(formatTok(null), '—');
  })) p++; else f++;

  if (test('formatTok: picks the unit on the rounded value, so never 1000k', () => {
    assert.strictEqual(formatTok(999_499), '999k');
    assert.strictEqual(formatTok(999_500), '1.0M');
    assert.strictEqual(formatTok(-999_999), '-1.0M');
  })) p++; else f++;

  if (test('formatTok: an unfitted rate is a dash, never a zero', () => {
    assert.strictEqual(formatTok(Number.NaN), '—');
    assert.strictEqual(formatTok(0), '0');
    assert.strictEqual(formatTok(999), '999');
    assert.strictEqual(formatTok(1_000), '1k');
  })) p++; else f++;

  if (test('formatDeviation always carries its sign', () => {
    assert.strictEqual(formatDeviation(66.6667), '+66.7%');
    assert.strictEqual(formatDeviation(-30), '-30.0%');
    assert.strictEqual(formatDeviation(0), '+0.0%');
    assert.strictEqual(formatDeviation(null), '—');
  })) p++; else f++;

  if (test('evidenceText states windows, days and cumulative movement', () => {
    assert.strictEqual(evidenceText(10, 2, 5), '10 windows · 2 days · 5.0 pts');
    assert.strictEqual(evidenceText(1, 1, 0.25), '1 window · 1 day · 0.3 pts');
    assert.strictEqual(evidenceText(428, 4, 455), '428 windows · 4 days · 455.0 pts');
  })) p++; else f++;

  if (test('baselineText tells a forming baseline apart from an absent one', () => {
    // The disclosure half of bug-17: with every baseline rate null, "no
    // baseline yet" and "one startup day, refused" read identically on screen.
    assert.strictEqual(baselineText(null, 0), 'no baseline yet');
    assert.strictEqual(baselineText(null, 1), 'baseline forming · 1 day');
    assert.strictEqual(baselineText(null, 6), 'baseline forming · 6 days');
    assert.strictEqual(baselineText(163_184, 9), 'baseline 163k · 9 days');
  })) p++; else f++;

  if (test('baselineText: a rate with no days behind it is still no baseline', () => {
    // Unreachable from the server — a fitted rate always has days — but the
    // day count is what the copy claims, so it is what decides the wording.
    assert.strictEqual(baselineText(900_000, 0), 'no baseline yet');
    assert.strictEqual(baselineText(Number.NaN, 3), 'baseline forming · 3 days');
  })) p++; else f++;

  if (test('every verdict has copy, and thin reads as collecting', () => {
    assert.strictEqual(verdictText('drift').label, 'drift');
    assert.strictEqual(verdictText('stable').label, 'stable');
    assert.strictEqual(verdictText('mix-shift').label, 'mix shift');
    assert.strictEqual(verdictText('surface-shift').label, 'surface shift');
    assert.strictEqual(verdictText('thin').label, 'collecting');
    for (const v of ['drift', 'stable', 'mix-shift', 'surface-shift', 'thin'] as const) {
      assert.ok(verdictText(v).hint.length > 0, `${v} needs a hint`);
    }
    // The thin hint names both day floors, so the card says what it is waiting
    // for rather than only that it is waiting.
    assert.match(verdictText('thin').hint, /7 separate days/);
    assert.match(verdictText('thin').hint, /2 behind the current window/);
  })) p++; else f++;

  if (test('weeklyAsideText: one line, naming the week, each estimator labelled', () => {
    // A weekly rate is ~8–14× a 5-hour one, so a line that did not say which
    // window it priced would read as a tenfold drift in the tiles above it.
    assert.strictEqual(
      weeklyAsideText(2_000_000, null),
      'weekly limit: pooled 2.0M weighted / 1%'
    );
    assert.strictEqual(
      weeklyAsideText(null, 2_400_000),
      'weekly limit: fitted 2.4M weighted / 1%'
    );
    assert.strictEqual(
      weeklyAsideText(2_000_000, 2_400_000),
      'weekly limit: pooled 2.0M · fitted 2.4M weighted / 1%'
    );
  })) p++; else f++;

  if (test('weeklyAsideText: no weekly rate is no line, never a dash', () => {
    assert.strictEqual(weeklyAsideText(null, null), null);
    assert.strictEqual(weeklyAsideText(Number.NaN, Number.NaN), null);
    assert.strictEqual(weeklyAsideText(Number.NaN, 2_400_000),
      'weekly limit: fitted 2.4M weighted / 1%');
  })) p++; else f++;

  if (test('weeklyAsideText makes no comparison to the 5-hour rate', () => {
    // The two are different quantities and the two clean measurements of the
    // ratio between them disagree by 57%, so a conversion factor would be a
    // claim the data does not carry.
    const line = weeklyAsideText(2_000_000, 2_400_000)!;
    assert.ok(!line.includes('vs'), line);
    assert.ok(!line.includes('%,') && !line.includes('+') && !line.includes('×'), line);
  })) p++; else f++;

  // ── the status strip, the rows and the fold line ──

  /**
   * The live 2026-09-06 opus row, every other field zeroed. Each case moves
   * only what it is about.
   */
  const rowOf = (over: Partial<ModelRateRow> = {}): ModelRateRow => ({
    model: 'claude-opus-5',
    rawPerPct: 1_332_086,
    weightedPerPct: 220_077,
    baselineWeightedPerPct: null,
    deviationPct: null,
    verdict: 'thin',
    intervals: 585,
    utilSum: 663,
    days: 4,
    baselineDays: 4,
    fittedWeightedPerPct: 332_070,
    fitDeviationPct: 50.888,
    weekly: {
      weightedPerPct: null, rawPerPct: null, fittedWeightedPerPct: null,
      verdict: 'thin', intervals: 0, utilSum: 0, days: 0
    },
    daily: [],
    mixAdjustedDeviationPct: null,
    surfaces: [],
    ...over
  });
  const verdicts = (...vs: ModelRateVerdict[]): ModelRateRow[] =>
    vs.map((verdict, i) => rowOf({ verdict, model: `m${i}` }));

  if (test('statusLine: no models is no claim at all, not "none drifting"', () => {
    assert.strictEqual(statusLine([]), null);
  })) p++; else f++;

  if (test('statusLine: five collecting models are not drifting', () => {
    const s = statusLine(verdicts('thin', 'thin', 'thin', 'thin', 'thin'))!;
    assert.strictEqual(s.headline, 'No model is drifting');
    assert.deepStrictEqual(s.counts, [{ label: 'collecting', n: 5 }]);
  })) p++; else f++;

  if (test('statusLine counts every verdict in a fixed order, zeroes omitted', () => {
    const s = statusLine(verdicts('drift', 'stable', 'thin'))!;
    assert.strictEqual(s.headline, '1 model is drifting');
    assert.deepStrictEqual(s.counts, [
      { label: 'drift', n: 1 }, { label: 'stable', n: 1 }, { label: 'collecting', n: 1 }
    ]);
  })) p++; else f++;

  if (test('statusLine: a surface shift is not drift either, and is counted after drift', () => {
    const s = statusLine(verdicts('surface-shift', 'mix-shift', 'drift'))!;
    assert.strictEqual(s.headline, '1 model is drifting');
    assert.deepStrictEqual(s.counts.map(c => c.label), ['drift', 'surface shift', 'mix shift']);
  })) p++; else f++;

  if (test('surfaceText: both surfaces, in order; a thin one is left out; none is null', () => {
    const surf = (i: number | null, h: number | null): Partial<ModelRateRow> => ({ surfaces: [
      { surface: 'interactive', weightedPerPct: i, baselineWeightedPerPct: null, utilSum: 0 },
      { surface: 'headless', weightedPerPct: h, baselineWeightedPerPct: null, utilSum: 0 }
    ] });
    assert.strictEqual(surfaceText(rowOf(surf(455_000, 249_000))), 'interactive 455k · headless 249k');
    assert.strictEqual(surfaceText(rowOf(surf(null, 249_000))), 'headless 249k');
    assert.strictEqual(surfaceText(rowOf(surf(null, Number.NaN))), null);
    assert.strictEqual(surfaceText(rowOf()), null, 'no surfaces at all');
  })) p++; else f++;

  if (test('statusLine agrees with itself in the plural', () => {
    assert.strictEqual(statusLine(verdicts('drift', 'drift'))!.headline, '2 models are drifting');
  })) p++; else f++;

  if (test('statusLine: a mix shift is not drift and never enters the headline', () => {
    // The opposite claim, in fact: the mix moved and the price did not.
    const s = statusLine(verdicts('mix-shift', 'stable', 'stable'))!;
    assert.strictEqual(s.headline, 'No model is drifting');
    assert.deepStrictEqual(s.counts, [{ label: 'mix shift', n: 1 }, { label: 'stable', n: 2 }]);
  })) p++; else f++;

  if (test('hasFigures: any one rate keeps a row, all three missing folds it', () => {
    assert.strictEqual(hasFigures(rowOf({
      weightedPerPct: null, rawPerPct: null, fittedWeightedPerPct: null
    })), false);
    assert.strictEqual(hasFigures(rowOf({
      weightedPerPct: null, rawPerPct: null
    })), true, 'a fitted-only model has something to show');
    assert.strictEqual(hasFigures(rowOf({
      weightedPerPct: null, fittedWeightedPerPct: null
    })), true);
    assert.strictEqual(hasFigures(rowOf({
      weightedPerPct: Number.NaN, rawPerPct: null, fittedWeightedPerPct: null
    })), false, 'NaN is not a figure');
  })) p++; else f++;

  if (test('evidenceParts splits the line the two "4 days" collided on', () => {
    const ev = evidenceParts(rowOf());
    assert.strictEqual(ev.current, '585 windows · 4 days · 663.0 pts');
    assert.strictEqual(ev.baseline, 'forming · 4 of 7 days');
  })) p++; else f++;

  if (test('evidenceParts: no baseline days at all is "none yet"', () => {
    assert.strictEqual(evidenceParts(rowOf({ baselineDays: 0 })).baseline, 'none yet');
  })) p++; else f++;

  if (test('evidenceParts states a baseline that exists', () => {
    assert.strictEqual(
      evidenceParts(rowOf({ baselineWeightedPerPct: 163_000, baselineDays: 9 })).baseline,
      '163k · 9 days'
    );
  })) p++; else f++;

  if (test('evidenceParts stops naming the floor once the baseline is past it', () => {
    // Still forming at 9 days means refused for some *other* reason, and
    // "9 of 7 days" would be nonsense.
    assert.strictEqual(evidenceParts(rowOf({ baselineDays: 9 })).baseline, 'forming · 9 days');
  })) p++; else f++;

  if (test('evidenceParts: the singulars', () => {
    const ev = evidenceParts(rowOf({ intervals: 1, days: 1, utilSum: 2, baselineDays: 1 }));
    assert.strictEqual(ev.current, '1 window · 1 day · 2.0 pts');
    assert.strictEqual(ev.baseline, 'forming · 1 of 7 days');
  })) p++; else f++;

  if (test('waitingText names the model and how far it has got', () => {
    const m = { model: 'claude-sonnet-5' };
    assert.strictEqual(waitingText(rowOf({ ...m, intervals: 2 })), 'claude-sonnet-5 · 2 windows');
    assert.strictEqual(waitingText(rowOf({ ...m, intervals: 1 })), 'claude-sonnet-5 · 1 window');
    assert.strictEqual(waitingText(rowOf({ ...m, intervals: 0 })), 'claude-sonnet-5 · 0 windows');
  })) p++; else f++;

  // ── the coverage bar ──

  /** Every counter zeroed and the start provable — each case moves what it needs. */
  const cov = (over: Partial<UsageCoverage> = {}): UsageCoverage => ({
    movedPct: 100, pricedPct: 0, mixedPct: 0, externalPct: 0,
    preLedgerPct: 0, missingPct: 0, partialPct: 0,
    recorderBreakHours: 0, startProvable: true, ...over
  });

  /** The live 2026-09-06 coverage, the shape the layout was designed against. */
  const LIVE = cov({
    movedPct: 1997, pricedPct: 1171, mixedPct: 152, externalPct: 183,
    preLedgerPct: 438, missingPct: 5, partialPct: 48, recorderBreakHours: 19.4519
  });

  if (test('formatShareOf keeps a decimal under 1%, so a real bucket never reads as 0%', () => {
    assert.strictEqual(formatShareOf(41.8, 100), '42%');
    assert.strictEqual(formatShareOf(0.2, 100), '0.2%');
    assert.strictEqual(formatShareOf(0, 100), '0%');
    assert.strictEqual(formatShareOf(5, 0), '0%', 'a share of nothing is not a division');
  })) p++; else f++;

  if (test('measuredShare is the bar headline, and null when nothing moved', () => {
    assert.strictEqual(measuredShare(LIVE), '59%');
    assert.strictEqual(measuredShare(cov({ movedPct: 0 })), null,
      'a share of nothing is not 0% — the whole block is omitted');
  })) p++; else f++;

  if (test('movedLabel names the denominator in whole points, thousands separated', () => {
    assert.strictEqual(movedLabel(LIVE), 'of 1,997 pts moved');
    assert.strictEqual(movedLabel(cov({ movedPct: 850.4 })), 'of 850 pts moved');
  })) p++; else f++;

  if (test('the live coverage lists every refusal, largest first', () => {
    // External is read from the *bucket*, never from `externalSharePct`: that
    // field divides by the attributable movement (12%), these divide by
    // everything that moved (9%), and only the bucket sums with the bar.
    assert.deepStrictEqual(coverageRows(LIVE), [
      { value: '22%', label: 'predates recording · ages out on its own' },
      { value: '9%', label: 'spent on another device · excluded from the fit' },
      { value: '2%', label: 'windows the recorder only part-covered' },
      { value: '0.3%', label: 'recorder down 19.5 h' }
    ]);
  })) p++; else f++;

  if (test('mixed is shared, not refused: out of the refusal list, said once by sharedLine', () => {
    assert.ok(!coverageRows(LIVE).some(r => /90%|shared/.test(r.label)), 'no refusal row for the shared bucket');
    const line = sharedLine(LIVE)!;
    assert.ok(line.startsWith('8% of the points moved in windows shared between models'), line);
    assert.ok(/not refused/.test(line), line);
    assert.strictEqual(sharedLine(cov({ mixedPct: 0 })), null);
    assert.strictEqual(sharedLine(cov({ movedPct: 0, mixedPct: 5 })), null);
  })) p++; else f++;

  if (test('thinNotes: the first-fortnight line needs a floor-thin row; the separation line a separation-thin one', () => {
    const t = (thinReason?: ModelRateRow['thinReason']) => rowOf({ verdict: 'thin', thinReason });
    assert.deepStrictEqual(thinNotes([rowOf({ verdict: 'stable' })]), { floors: false, separation: false });
    assert.deepStrictEqual(thinNotes([t()]), { floors: true, separation: false }, 'no reason is a floor');
    assert.deepStrictEqual(thinNotes([t('floor')]), { floors: true, separation: false });
    assert.deepStrictEqual(thinNotes([t('mixed'), t('repriced'), t('unpriced')]), { floors: false, separation: true },
      'every thin row separation-thin: the fortnight sentence would be false');
    assert.deepStrictEqual(thinNotes([t('mixed'), t('floor')]), { floors: true, separation: true });
    assert.ok(/mixed, repriced or unpriced/.test(SEPARATION_THIN_NOTE));
  })) p++; else f++;

  if (test('a bucket that cost nothing produces no row at all', () => {
    assert.deepStrictEqual(coverageRows(cov({ pricedPct: 100 })), [],
      'nothing was refused, so the list says nothing');
    assert.deepStrictEqual(coverageRows(cov({ movedPct: 0 })), []);
  })) p++; else f++;

  if (test('recorder downtime is listed on hours alone, and says 0% honestly', () => {
    // Most breaks overlap no interval at all: time was lost and nothing was
    // spent in it, which is exactly what "0% · recorder down 2.0 h" states.
    assert.deepStrictEqual(coverageRows(cov({ missingPct: 0, recorderBreakHours: 2 })), [
      { value: '0%', label: 'recorder down 2.0 h' }
    ]);
  })) p++; else f++;

  if (test('an unprovable start drops the pre-ledger row and leads with the caveat', () => {
    const rotated = cov({ preLedgerPct: 400, missingPct: 42, startProvable: false });
    const labels = coverageRows(rotated).map(r => r.label).join(' | ');
    assert.ok(!labels.includes('predates'), labels);
    assert.match(coverageCaveat(rotated)!, /rotated/);
    assert.strictEqual(coverageCaveat(cov({ startProvable: true })), null);
  })) p++; else f++;

  // ── the glossary ──

  if (test('the glossary is the single copy of every definition the card shows', () => {
    assert.deepStrictEqual(
      RATES_GLOSSARY.map(g => g.key),
      ['weighted', 'raw', 'fitted', 'baseline', 'daily', 'window', 'across', 'boost', 'weekendBoost']
    );
    for (const g of RATES_GLOSSARY) {
      assert.ok(g.term.length > 0 && g.text.length > 0, `${g.key} needs a term and a definition`);
    }
    // The ⓘ panel quotes the drawer verbatim, so there is one string to keep true.
    assert.strictEqual(figureTip('fitted'), RATES_GLOSSARY.find(g => g.key === 'fitted')!.text);
    assert.strictEqual(figureTip('weighted'), RATES_GLOSSARY[0].text);
  })) p++; else f++;

  // ── the table's own columns ──

  if (test("pricedShare: a model's slice of the evidence, summing to 100 across the rows", () => {
    const rows = [
      rowOf({ model: 'a', utilSum: 600 }),
      rowOf({ model: 'b', utilSum: 300 }),
      rowOf({ model: 'c', utilSum: 100 })
    ];
    const shares = rows.map(r => pricedShare(r, rows));
    assert.deepStrictEqual(shares, [60, 30, 10]);
    assert.strictEqual(shares.reduce((n, v) => n + (v ?? 0), 0), 100);
  })) p++; else f++;

  if (test('pricedShare: nothing priced is null, not 0 — a share of nothing is not zero', () => {
    const rows = [rowOf({ utilSum: 0 })];
    assert.strictEqual(pricedShare(rows[0], rows), null);
    assert.strictEqual(pricedShare(rowOf({ utilSum: 5 }), []), null);
    // A negative counter cannot pull a bar backwards out of its cell.
    const odd = [rowOf({ model: 'a', utilSum: -5 }), rowOf({ model: 'b', utilSum: 10 })];
    assert.deepStrictEqual(odd.map(r => pricedShare(r, odd)), [0, 100]);
  })) p++; else f++;

  if (test('formatShare keeps the sub-1% decimal the bar cannot show', () => {
    assert.strictEqual(formatShare(94), '94%');
    assert.strictEqual(formatShare(0.4), '0.4%');
    assert.strictEqual(formatShare(null), '—');
    assert.strictEqual(formatShare(Number.NaN), '—');
  })) p++; else f++;

  if (test('verdictClass: four states, three of them tinted, all distinct', () => {
    const all = (['stable', 'drift', 'mix-shift', 'thin'] as ModelRateVerdict[]).map(verdictClass);
    assert.strictEqual(new Set(all).size, 4);
    for (const c of all) assert.ok(c.startsWith('tag-v'), c);
    assert.strictEqual(verdictClass('thin'), 'tag-v', 'collecting is the bare pill');
    assert.strictEqual(verdictClass('surface-shift'), verdictClass('mix-shift'), 'both are "the mix moved, not the price"');
  })) p++; else f++;

  // ── the figure strip ──

  if (test('ratesStats: the five figures, in the order the page reads them', () => {
    const models = verdicts('stable', 'drift', 'mix-shift', 'thin', 'thin');
    const tiles = ratesStats(models, LIVE, 585);
    assert.strictEqual(ratesStats(verdicts('surface-shift', 'thin'), LIVE, 0)[0].value, '1', 'a surface shift is priced');
    assert.deepStrictEqual(tiles.map(t => t.key),
      ['priced', 'drifting', 'collecting', 'coverage', 'ledger']);
    assert.strictEqual(tiles[0].value, '3', 'stable + drift + mix-shift are priced');
    assert.strictEqual(tiles[1].value, '1');
    assert.strictEqual(tiles[1].warn, true);
    assert.strictEqual(tiles[2].value, '2');
    assert.strictEqual(tiles[3].value, measuredShare(LIVE));
    assert.strictEqual(tiles[3].sub, movedLabel(LIVE));
    assert.strictEqual(tiles[4].value, '585', 'the distinct windows the response carries, not a sum of the rows (a shared window is in several rows)');
  })) p++; else f++;

  if (test('ratesStats: nothing drifting is not a warning, and nothing moved is a dash', () => {
    const calm = ratesStats(verdicts('stable', 'stable'), cov({ movedPct: 0 }), 0);
    assert.strictEqual(calm[1].value, '0');
    assert.strictEqual(calm[1].warn, false);
    assert.strictEqual(calm[3].value, '—', 'a share of nothing is not 0%');
    const empty = ratesStats([], cov({ movedPct: 0 }), 0);
    assert.deepStrictEqual(empty.map(t => t.value), ['0', '0', '0', '—', '0']);
  })) p++; else f++;

  // ── the evidence ledger ──

  if (test('spanText names the days and points, never the windows beside it', () => {
    assert.strictEqual(spanText(rowOf({ intervals: 44, days: 1, utilSum: 59 })), '1 day · 59 pts');
    assert.strictEqual(spanText(rowOf({ days: 9, utilSum: 663 })), '9 days · 663 pts');
  })) p++; else f++;

  if (test('ledgerReading: collecting names this row\'s own unmet gates, not the hoisted hint', () => {
    // The hint is identical on every collecting row — printing it per row is
    // what made five rows read as five findings, and the page states it once.
    const hint = verdictText('thin').hint;
    const early = ledgerReading(rowOf({ verdict: 'thin', days: 1, baselineDays: 0 }));
    assert.notStrictEqual(early, hint);
    assert.ok(early.includes('0 of 7 baseline days'), early);
    assert.ok(early.includes('1 of 2 current days'), early);

    const halfway = ledgerReading(rowOf({ verdict: 'thin', days: 4, baselineDays: 3 }));
    assert.ok(halfway.includes('3 of 7 baseline days'), halfway);
    assert.ok(!halfway.includes('current days'), 'a met gate is not listed: ' + halfway);
  })) p++; else f++;

  if (test('ledgerReading: past both day floors and still thin, the refusal is the fit', () => {
    const text = ledgerReading(rowOf({ verdict: 'thin', days: 9, baselineDays: 12, intervals: 6 }));
    assert.ok(text.includes('6 windows'), text);
    assert.ok(text.includes('separate this model'), text);
  })) p++; else f++;

  if (test('ledgerReading: a judged row keeps its own hint, and its weekly line when it has one', () => {
    const drift = ledgerReading(rowOf({ verdict: 'drift' }));
    assert.strictEqual(drift, verdictText('drift').hint, 'no weekly figure, no weekly clause');
    const withWeekly = ledgerReading(rowOf({
      verdict: 'stable',
      weekly: { weightedPerPct: 5600, rawPerPct: null, fittedWeightedPerPct: null,
        verdict: 'fitted', intervals: 3, utilSum: 4, days: 2 }
    }));
    assert.ok(withWeekly.startsWith(verdictText('stable').hint), withWeekly);
    assert.ok(withWeekly.includes('weekly limit'), withWeekly);
  })) p++; else f++;

  /** A thin row with a weekly rate — a new account, whose weekly rate arrives days before its 5-hour verdict (#861). */
  const thinWeekly = (over: Partial<ModelRateRow>, weekly: Partial<ModelRateRow['weekly']>): ModelRateRow => {
    const row = rowOf({ verdict: 'thin', ...over });
    return { ...row, weekly: { ...row.weekly, ...weekly } };
  };
  const NOT_SEPARATED = '6 windows, not yet enough to separate this model from the ones it runs beside';
  const thinCases: { name: string; row: ModelRateRow; text: string }[] = [
    {
      name: 'on the day floors, pooled weekly rate',
      row: thinWeekly({ thinReason: 'floor', baselineDays: 2, days: 1 }, { weightedPerPct: 2_000_000 }),
      text: 'waiting on 2 of 7 baseline days and 1 of 2 current days. weekly limit: pooled 2.0M weighted / 1%'
    },
    {
      name: 'mixed, fitted weekly rate only',
      row: thinWeekly({ thinReason: 'mixed' }, { fittedWeightedPerPct: 1_500_000 }),
      text: `${verdictText('thin', 'mixed').hint}. weekly limit: fitted 1.5M weighted / 1%`
    },
    {
      name: 'past both day floors',
      row: thinWeekly({ days: 9, baselineDays: 12, intervals: 6 }, { weightedPerPct: 2_000_000 }),
      text: `${NOT_SEPARATED}. weekly limit: pooled 2.0M weighted / 1%`
    }
  ];
  for (const c of thinCases) {
    if (test(`ledgerReading: a thin row with a weekly rate prints it — ${c.name}`, () => {
      assert.strictEqual(ledgerReading(c.row), c.text);
      // The figure that hides the "not priced yet" note is the figure the row prints: never neither.
      assert.strictEqual(weeklyPendingNote({ recording: true, models: [c.row] }), false);
    })) p++; else f++;
  }

  if (test('ledgerReading: a thin row without a weekly rate reads as before', () => {
    assert.strictEqual(ledgerReading(rowOf({ verdict: 'thin', thinReason: 'floor', baselineDays: 2, days: 1 })),
      'waiting on 2 of 7 baseline days and 1 of 2 current days');
    assert.strictEqual(ledgerReading(rowOf({ verdict: 'thin', thinReason: 'mixed' })), verdictText('thin', 'mixed').hint);
    assert.strictEqual(ledgerReading(rowOf({ verdict: 'thin', days: 9, baselineDays: 12, intervals: 6 })), NOT_SEPARATED);
  })) p++; else f++;

  if (test('weeklyCoverageLine: the share one model owned, the refusals largest first, then the shared points', () => {
    assert.strictEqual(weeklyCoverageLine(cov({ movedPct: 40, pricedPct: 10, partialPct: 16, externalPct: 4, mixedPct: 10 })),
      'Weekly limit: of 40 pts moved, 25% in windows one model owned. Refused: 40% windows the recorder only part-covered; '
      + '10% spent on another device · excluded from the fit. Shared between models: 25%.');
  })) p++; else f++;

  if (test('weeklyCoverageLine: null when the weekly counter has not moved', () => {
    assert.strictEqual(weeklyCoverageLine(cov({ movedPct: 0 })), null);
  })) p++; else f++;

  if (test('weeklyCoverageLine: no refusal drops the Refused sentence', () => {
    assert.strictEqual(weeklyCoverageLine(cov({ movedPct: 40, pricedPct: 30, mixedPct: 10 })),
      'Weekly limit: of 40 pts moved, 75% in windows one model owned. Shared between models: 25%.');
  })) p++; else f++;

  if (test('weeklyCoverageLine: no mixed points drops the shared sentence', () => {
    assert.strictEqual(weeklyCoverageLine(cov({ movedPct: 40, pricedPct: 30, partialPct: 10 })),
      'Weekly limit: of 40 pts moved, 75% in windows one model owned. Refused: 25% windows the recorder only part-covered.');
  })) p++; else f++;

  if (test('movedTotal is the bare denominator movedLabel wraps', () => {
    assert.strictEqual(movedTotal(cov({ movedPct: 1412.4 })), '1,412');
    assert.strictEqual(movedLabel(cov({ movedPct: 1412.4 })), 'of 1,412 pts moved');
  })) p++; else f++;

  // ── the day strip ──────────────────────────────────────────────────────

  const day = (over: Partial<ModelDayRate>): ModelDayRate => ({
    date: '2026-09-08', weightedPerPct: 137_344, rawPerPct: 848_000, intervals: 131,
    utilSum: 151, deviationPct: -39.9, state: 'rated', ...over
  });
  const rowWith = (over: Partial<ModelRateRow>): ModelRateRow => ({
    model: 'claude-opus-5', rawPerPct: 875_000, weightedPerPct: 141_000,
    baselineWeightedPerPct: 228_461, deviationPct: -38.1,
    verdict: 'drift', intervals: 257, utilSum: 301, days: 4, baselineDays: 8,
    fittedWeightedPerPct: 281_000, fitDeviationPct: 99,
    weekly: {
      weightedPerPct: null, rawPerPct: null, fittedWeightedPerPct: null,
      verdict: 'thin', intervals: 0, utilSum: 0, days: 0
    },
    daily: [day({})],
    mixAdjustedDeviationPct: null,
    surfaces: [],
    ...over
  });

  if (test("dayStep: the ±20% band is the verdict's, and the boundaries fall the same way", () => {
    // `driftRow` calls drift on `|dev| > 20`, so exactly 20 is within — here too.
    assert.strictEqual(dayStep(0), 'within');
    assert.strictEqual(dayStep(20), 'within');
    assert.strictEqual(dayStep(-20), 'within');
    assert.strictEqual(dayStep(20.001), 'above');
    assert.strictEqual(dayStep(-20.001), 'below');
    assert.strictEqual(dayStep(40), 'above');
    assert.strictEqual(dayStep(-40), 'below');
    assert.strictEqual(dayStep(40.001), 'far-above');
    assert.strictEqual(dayStep(-40.001), 'far-below');
    assert.strictEqual(dayStep(null), 'unjudged');
    assert.strictEqual(dayStep(Number.NaN), 'unjudged');
  })) p++; else f++;

  if (test('dayLabel: month and day, no year, UTC', () => {
    assert.strictEqual(dayLabel('2026-09-08'), 'Sep 8');
    assert.strictEqual(dayLabel('2026-08-24'), 'Aug 24');
    assert.strictEqual(dayLabel('2026-12-31'), 'Dec 31');
  })) p++; else f++;

  if (test('dayTip: a rated day states rate, deviation and evidence, one per line', () => {
    assert.strictEqual(
      dayTip(day({}), '2026-09-10'),
      'Sep 8 (UTC)\n137k weighted tok / 1%\n-39.9% vs baseline\n131 windows · 151.0 pts'
    );
  })) p++; else f++;

  if (test('dayTip: today says so, a single window is singular, no baseline drops the comparison', () => {
    const today = day({ date: '2026-09-10', deviationPct: null, intervals: 1, utilSum: 7, weightedPerPct: 60_000 });
    assert.strictEqual(
      dayTip(today, '2026-09-10'),
      'Sep 10 (UTC) · today so far\n60k weighted tok / 1%\n1 window · 7.0 pts'
    );
  })) p++; else f++;

  if (test('dayTip: a thin day carries its figures and says why it is not coloured', () => {
    const thin = day({ date: '2026-09-10', state: 'thin', intervals: 3, utilSum: 3, weightedPerPct: 396_000, deviationPct: 73.3 });
    assert.strictEqual(
      dayTip(thin, '2026-09-11'),
      'Sep 10 (UTC)\n396k weighted tok / 1%\n+73.3% vs baseline\n3 windows · 3.0 pts\nunder 5 pts — not coloured'
    );
  })) p++; else f++;

  if (test('dayTip: none and pre-ledger are one sentence each, no figures', () => {
    const blank = { weightedPerPct: null, rawPerPct: null, intervals: 0, utilSum: 0, deviationPct: null } as const;
    assert.strictEqual(
      dayTip(day({ date: '2026-09-01', state: 'none', ...blank }), '2026-09-10'),
      'Sep 1 (UTC)\nno spend from this model that day'
    );
    assert.strictEqual(
      dayTip(day({ date: '2026-08-27', state: 'pre-ledger', ...blank }), '2026-09-10'),
      'Aug 27 (UTC)\nbefore recording began'
    );
  })) p++; else f++;

  if (test('cutFraction: the −3d boundary at its true position along the strip', () => {
    const daily = Array.from({ length: 18 }, (_, i) =>
      day({ date: new Date(Date.UTC(2026, 7, 24 + i)).toISOString().slice(0, 10) }));
    // 24 Aug 00:00 → 11 Sep 00:00 is 18 days; the cut is 7 Sep 11:30 = 14 d 11.5 h in.
    const frac = cutFraction(daily, '2026-09-10T11:30:00.000Z')!;
    assert.ok(Math.abs(frac - 347.5 / 432) < 1e-6, String(frac));
    assert.strictEqual(cutFraction([], '2026-09-10T11:30:00.000Z'), null);
  })) p++; else f++;

  if (test('showsDays: only a row with a baseline draws the strip', () => {
    assert.strictEqual(showsDays(rowWith({})), true);
    assert.strictEqual(showsDays(rowWith({ baselineWeightedPerPct: null })), false);
    assert.strictEqual(showsDays(rowWith({ daily: [] })), false);
  })) p++; else f++;

  if (test('the glossary defines the strip, and the ⓘ reads the same string', () => {
    const entry = RATES_GLOSSARY.find(g => g.key === 'daily');
    assert.ok(entry !== undefined && entry.text.length > 0);
    assert.strictEqual(figureTip('daily'), entry!.text);
  })) p++; else f++;

  // ── why a span is thin ──

  if (test('verdictText(thin): each reason has its own hint, floor and absent keep the day-floor one', () => {
    const floor = verdictText('thin').hint;
    assert.strictEqual(verdictText('thin', 'floor').hint, floor);
    assert.match(floor, /7 separate days/);
    assert.strictEqual(verdictText('thin', 'mixed').hint,
      "most of this model's points were priced out as another model's — its rate can't be separated from them");
    assert.strictEqual(verdictText('thin', 'repriced').hint,
      "another model's rate moved in the current window — this one is not judged until it settles");
    assert.strictEqual(verdictText('thin', 'unpriced').hint,
      "another model spent here without a rate of its own yet — this model's rate can't be separated from it");
    for (const r of ['mixed', 'repriced', 'unpriced'] as const) assert.strictEqual(verdictText('thin', r).label, 'collecting');
  })) p++; else f++;

  if (test('dayTip: each thin reason names itself on the last line', () => {
    const thin = (thinReason?: 'floor' | 'mixed' | 'repriced' | 'unpriced') =>
      dayTip(day({ date: '2026-09-10', state: 'thin', intervals: 3, utilSum: 3, weightedPerPct: 396_000, deviationPct: 73.3, thinReason }), '2026-09-11');
    const head = 'Sep 10 (UTC)\n396k weighted tok / 1%\n+73.3% vs baseline\n3 windows · 3.0 pts\n';
    assert.strictEqual(thin('floor'), `${head}under 5 pts — not coloured`);
    assert.strictEqual(thin(), `${head}under 5 pts — not coloured`);
    assert.strictEqual(thin('mixed'), `${head}mostly another model's spend — can't be separated, not coloured`);
    assert.strictEqual(thin('repriced'), `${head}another model's rate moved — can't be separated, not coloured`);
    assert.strictEqual(thin('unpriced'), `${head}another model has no rate yet — can't be separated, not coloured`);
  })) p++; else f++;

  if (test('dayTip: a thin cell with null figures has no rate line and no NaN', () => {
    const tip = dayTip(day({
      date: '2026-09-10', state: 'thin', intervals: 2, utilSum: 1.5, weightedPerPct: null, rawPerPct: null, deviationPct: null, thinReason: 'mixed'
    }), '2026-09-11');
    assert.strictEqual(tip, "Sep 10 (UTC)\n2 windows · 1.5 pts\nmostly another model's spend — can't be separated, not coloured");
    assert.ok(!/NaN|undefined|weighted tok/.test(tip), tip);
  })) p++; else f++;

  if (test('ledgerReading: a non-floor thin reason replaces the gate counters; floor keeps them', () => {
    const past = { verdict: 'thin', days: 9, baselineDays: 12, intervals: 6 } as const;
    assert.strictEqual(ledgerReading(rowOf({ ...past, thinReason: 'repriced' })), verdictText('thin', 'repriced').hint);
    assert.strictEqual(ledgerReading(rowOf({ ...past, thinReason: 'mixed' })), verdictText('thin', 'mixed').hint);
    assert.strictEqual(ledgerReading(rowOf({ verdict: 'thin', days: 1, baselineDays: 3, thinReason: 'floor' })),
      'waiting on 3 of 7 baseline days and 1 of 2 current days');
    assert.strictEqual(ledgerReading(rowOf({ verdict: 'thin', days: 1, baselineDays: 3 })),
      'waiting on 3 of 7 baseline days and 1 of 2 current days');
  })) p++; else f++;

  if (test('the mixed hint is span-neutral: a baseline-side mixed reason reads true too', () => {
    const hint = verdictText('thin', 'mixed').hint;
    assert.ok(!/current/i.test(hint), `names no span: ${hint}`);
    // The server publishes the baseline's reason when the current side is rated; the reading is the same text.
    const baselineMixed = rowOf({ verdict: 'thin', days: 9, baselineDays: 12, intervals: 6, thinReason: 'mixed', weightedPerPct: 220_077 });
    assert.strictEqual(ledgerReading(baselineMixed), hint);
    // `repriced` is only ever judged on the current window, so its hint naming that window is true wherever it is published.
    assert.ok(/current window/.test(verdictText('thin', 'repriced').hint));
    assert.ok(!/window|baseline/.test(verdictText('thin', 'unpriced').hint));
  })) p++; else f++;

  if (test('collecting tile and glossary carry the separation copy', () => {
    assert.strictEqual(ratesStats(verdicts('thin'), LIVE, 0)[2].sub, 'not enough windows, or not separable');
    const g = (k: string) => RATES_GLOSSARY.find(e => e.key === k)!.text;
    assert.ok(g('weighted').endsWith(" Other models' spend in the same windows is priced out at their own fitted rates, so a busier neighbour does not move it."));
    assert.ok(g('daily').includes("Hatched days moved under 5 pts or could not be separated from other models' spend, and are shown but not coloured"), g('daily'));
    assert.strictEqual(g('window'),
      'One window is one 5-hour limit period in which this model spent tokens, alone or beside other models. '
      + 'pts are the utilization percentage points left to it once the other models\' spend is priced out.');
  })) p++; else f++;

  if (test('#509: empty state and glossary state the server rules from their pinned constants', () => {
    for (const part of ['90%', '10 recorded windows', '5 pts', '2 separate days']) assert.ok(RATES_EMPTY_TEXT.includes(part), `${part}: ${RATES_EMPTY_TEXT}`);
    const g = (k: string) => RATES_GLOSSARY.find(e => e.key === k)!.text;
    for (const part of ['14 days', 'last 3']) assert.ok(g('baseline').includes(part), `${part}: ${g('baseline')}`);
    assert.ok(g('daily').includes('of the 17 '), g('daily'));
    for (const part of ['08:00–14:00 ET', '1.5×', '3 days running']) assert.ok(g('boost').includes(part), `${part}: ${g('boost')}`);
    for (const part of ['08:00–14:00 ET', 'last 14 days', '2 weekend days', '1.5×']) assert.ok(g('weekendBoost').includes(part), `${part}: ${g('weekendBoost')}`);
  })) p++; else f++;

  // ── the off-peak boost lines ──

  const noWeekend: BoostWeekend = {
    verdict: 'none', reason: 'flat', ratio: 1.01, rawRatio: 1.0, days: 4, since: null, controlDays: 10
  };
  const weekendFired: BoostWeekend = {
    verdict: 'boost', reason: null, ratio: 1.8, rawRatio: 1.85, days: 2, since: '2026-09-26', controlDays: 10
  };
  const boostOf = (over: Partial<UsageBoost> = {}): UsageBoost => ({
    verdict: 'boost', reason: null, model: 'claude-opus-5', ratio: 2.1, rawRatio: 2.05, days: 3,
    since: '2026-09-23', peakStartHourEt: 8, peakEndHourEt: 14,
    hours: [{ hour: 15, weightedPerPct: 420_000, utilSum: 6 }], weekend: noWeekend, ...over
  });
  const hoursOf = (hs: number[]): BoostHour[] => hs.map(hour => ({ hour, weightedPerPct: 400_000, utilSum: 5 }));

  if (test('boostLine says nothing for none and for inconclusive', () => {
    assert.strictEqual(boostLine(boostOf({ verdict: 'none', reason: 'flat', ratio: 1.0 })), null);
    assert.strictEqual(boostLine(boostOf({ verdict: 'inconclusive', reason: 'mix-shift' })), null);
  })) p++; else f++;

  if (test('boostLine names the ratio, the ET peak window, the model, the run and its start', () => {
    const line = boostLine(boostOf())!;
    for (const part of ['2.10', '08:00–14:00 ET', 'claude-opus-5', '3 ', '2026-09-23', '15:00–16:00 ET']) {
      assert.ok(line.includes(part), `missing ${JSON.stringify(part)} in: ${line}`);
    }
  })) p++; else f++;

  if (test('boostHoursText collapses contiguous hours, and midnight is 00:00', () => {
    const hs = [0, 1, 2, 3, 4, 5, 6, 7, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];
    assert.strictEqual(boostHoursText(hoursOf(hs)), '00:00–08:00, 14:00–00:00 ET');
    assert.strictEqual(boostHoursText(hoursOf([9])), '09:00–10:00 ET');
  })) p++; else f++;

  if (test('no observed hours → no hours text, and the sentence carries no hours clause', () => {
    assert.strictEqual(boostHoursText([]), null);
    const line = boostLine(boostOf({ hours: [] }))!;
    assert.ok(line !== null);
    assert.ok(!line.includes('Carried by'), line);
  })) p++; else f++;

  if (test('weekendBoostLine is its own claim — null unless the weekend verdict itself fired', () => {
    assert.strictEqual(weekendBoostLine(boostOf({ weekend: noWeekend })), null, 'weekday boost alone');
    assert.strictEqual(weekendBoostLine(boostOf({
      verdict: 'none', reason: 'flat', weekend: { ...weekendFired, verdict: 'none', reason: 'flat' }
    })), null);
    assert.strictEqual(weekendBoostLine(boostOf({
      weekend: { ...weekendFired, verdict: 'inconclusive', reason: 'mix-shift' }
    })), null);
  })) p++; else f++;

  if (test('weekendBoostLine names its ratio, days, start and the pooled weekday-peak control', () => {
    const line = weekendBoostLine(boostOf({ verdict: 'none', reason: 'flat', weekend: weekendFired }))!;
    for (const part of ['1.80', 'weekend', '2 ', '2026-09-26', 'weekday 08:00–14:00 ET rate', '10 weekday']) {
      assert.ok(line.includes(part), `missing ${JSON.stringify(part)} in: ${line}`);
    }
  })) p++; else f++;

  if (test('both fired → two sentences, neither carrying the other\'s ratio', () => {
    const both = boostOf({ weekend: weekendFired });
    const weekday = boostLine(both)!;
    const weekend = weekendBoostLine(both)!;
    assert.ok(weekday.includes('2.10') && !weekday.includes('1.80'), weekday);
    assert.ok(weekend.includes('1.80') && !weekend.includes('2.10'), weekend);
  })) p++; else f++;

  const weeklyOf = (over: Partial<ModelRateRow['weekly']>): ModelRateRow => {
    const row = rowOf();
    return { ...row, weekly: { ...row.weekly, ...over } };
  };

  if (test('weeklyPendingNote: recording on and every weekly figure null shows the note', () => {
    assert.strictEqual(weeklyPendingNote({ recording: true, models: [rowOf(), rowOf({ model: 'claude-sonnet-5' })] }), true);
  })) p++; else f++;

  if (test('weeklyPendingNote: one pooled or one fitted weekly figure hides it', () => {
    assert.strictEqual(weeklyPendingNote({ recording: true, models: [rowOf(), weeklyOf({ weightedPerPct: 9_000 })] }), false);
    assert.strictEqual(weeklyPendingNote({ recording: true, models: [weeklyOf({ fittedWeightedPerPct: 9_000 }), rowOf()] }), false);
  })) p++; else f++;

  if (test('weeklyPendingNote: recording on with no rows shows the note', () => {
    assert.strictEqual(weeklyPendingNote({ recording: true, models: [] }), true);
  })) p++; else f++;

  if (test('weeklyPendingNote: mirror — recording off never shows it, the recording-off block covers that', () => {
    assert.strictEqual(weeklyPendingNote({ recording: false, models: [rowOf()] }), false);
  })) p++; else f++;

  if (test('weeklyPendingNote: the 2026-09-06 regression — weeklyRecorded with no weekly figure still shows it', () => {
    const rates: Pick<UsageRatesResponse, 'recording' | 'models' | 'weeklyRecorded'> = { recording: true, models: [rowOf()], weeklyRecorded: true };
    assert.strictEqual(weeklyPendingNote(rates), true);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
