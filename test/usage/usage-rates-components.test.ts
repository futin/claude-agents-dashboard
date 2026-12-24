/**
 * The Token value page (`UsageRates`) mounted over bodies the real `shapeUsageRates` made: what it says about the weekly limit before any weekly rate exists,
 * once one does, and when nothing moved (#861). The counters and the rates come from different code on the server, so a body written by hand could not show
 * the two disagreeing.
 */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, installDom, render, test, type Dom, type Mounted } from '../client-dom.js';
import { shapeUsageRates } from '../../server/lib/usage-shape.js';
import { resetSeparationMemo } from '../../server/lib/usage-rate.js';
import type { UsageSample } from '../../server/lib/usage-history.js';
import type { LedgerLine } from '../../server/lib/usage-ledger.js';
import type { UsageRatesResponse } from '../../shared/types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-08-29T09:00:00.000Z');
const WEEK_RESETS = '2026-09-04T08:00:00.000Z';

/**
 * One model working `hours` hours on each of `days` UTC dates, both counters up by `step` points an hour, or the weekly one by `weekStep`. Days start 24 h
 * apart, so the interval bridging two of them is only part-covered by the recorder.
 */
function bodyOf(o: { days: number; hours: number; step: number; weekStep?: number }): UsageRatesResponse {
  const samples: UsageSample[] = [];
  const ledger: LedgerLine[] = [];
  let used = 10, weekUsed = 10;
  for (let day = 0; day < o.days; day++) {
    const base = T0 + day * DAY;
    const resetsAt = new Date(base + 12 * HOUR).toISOString();
    for (let i = 0; i <= o.hours; i++) {
      const t = base + i * HOUR;
      if (i > 0) {
        used += o.step;
        weekUsed += o.weekStep ?? o.step;
        ledger.push({ t, prevT: t - HOUR, tok: { 'opus-5': { in: 100_000, out: 0, cc: 0, cr: 0 } } });
      }
      samples.push({ t, utilization: used, resetsAt, week: { utilization: weekUsed, resetsAt: WEEK_RESETS } });
    }
  }
  resetSeparationMemo();
  const nowMs = samples[samples.length - 1].t + 60_000;
  return shapeUsageRates({ recording: true, samples, ledger, ledgerStartMs: T0, nowMs });
}

export async function run(): Promise<number> {
  console.log('\n=== token value page ===\n');
  const dom: Dom = installDom();
  const { UsageRates } = await import('../../client/src/components/usage/UsageRates.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const mount = (body: UsageRatesResponse): Promise<Mounted> => { dom.onFetch(() => body); return render(h(UsageRates)); };
  const sheet = (m: Mounted, title: string): HTMLElement | undefined =>
    [...m.container.querySelectorAll('table')].map(t => t.parentElement!).find(s => s.textContent!.includes(title));
  const notes = (m: Mounted): string[] => [...sheet(m, 'Evidence ledger')!.querySelectorAll('.note')].map(n => n.textContent!);
  const PENDING = /not ticked enough inside a recorded window to price a point of it yet/;

  try {
    for (const hours of [2, 5, 9]) {
      tally(await test(`a new account, ${hours} h in: no weekly rate, and no line claims one`, async () => {
        const body = bodyOf({ days: 1, hours, step: 1 });
        assert.deepStrictEqual(body.models.map(r => [r.weekly.weightedPerPct, r.weekly.fittedWeightedPerPct]), [[null, null]]);
        assert.strictEqual(body.weeklyCoverage.pricedPct, hours, 'the counter still counts the points one model owned');
        const m = await mount(body);
        const [pending, line, ...rest] = notes(m);
        assert.match(pending, PENDING);
        assert.strictEqual(line, `Weekly limit: of ${hours} pts moved, 100% in windows one model owned.`);
        assert.deepStrictEqual(rest, []);
        // The 5-hour total row counts the same way, under a Priced tile that says 0.
        assert.strictEqual(body.models[0].weightedPerPct, null);
        const total = $(m.container, 'tr.tot');
        assert.ok(!/priced/i.test(total.outerHTML), total.outerHTML);
        assert.ok(total.textContent!.includes(`owned outright, of ${hours} pts moved`), total.textContent!);
        await m.unmount();
      }));
    }

    tally(await test('with a weekly rate: the row prints it, the pending note is gone, the line keeps its words and names the refusal', async () => {
      const body = bodyOf({ days: 2, hours: 9, step: 1 });
      assert.strictEqual(body.models[0].weekly.weightedPerPct, 100_000);
      const m = await mount(body);
      const [line, ...rest] = notes(m);
      assert.deepStrictEqual(rest, []);
      assert.strictEqual(line, 'Weekly limit: of 18 pts moved, 94% in windows one model owned. '
        + 'Refused: 6% windows the recorder only part-covered; 0% recorder down 15.0 h.');
      assert.match(sheet(m, 'Evidence ledger')!.textContent!, /weekly limit: pooled 100k/);
      await m.unmount();
    }));

    tally(await test('refusals and no rate yet: the refusals sheet does not call its list everything no rate read', async () => {
      const body = bodyOf({ days: 2, hours: 2, step: 1 });
      assert.deepStrictEqual([body.models[0].weightedPerPct, body.models[0].fittedWeightedPerPct, body.coverage.pricedPct], [null, null, 4]);
      const m = await mount(body);
      const refusals = sheet(m, 'Refused because')!.textContent!;
      assert.ok(!refusals.includes('no rate read'), refusals);
      assert.ok(refusals.includes('Every point the 5-hour counter moved that was kept out of the fit, and why'), refusals);
      await m.unmount();
    }));

    tally(await test('the weekly counter stood still while the 5-hour one moved: the evidence ledger is drawn, without a weekly line', async () => {
      const body = bodyOf({ days: 1, hours: 5, step: 1, weekStep: 0 });
      assert.deepStrictEqual([body.weeklyRecorded, body.coverage.movedPct, body.weeklyCoverage.movedPct], [true, 5, 0]);
      const m = await mount(body);
      assert.ok(sheet(m, 'Evidence ledger'), 'the sheet that holds the line');
      assert.ok(!m.container.textContent!.includes('Weekly limit:'), m.container.textContent!);
      await m.unmount();
    }));

    tally(await test('the Fitted cell: the deviation under the figure, and nothing under it when there is none', async () => {
      const body = bodyOf({ days: 2, hours: 9, step: 1 });
      const fitted = async (fitDeviationPct: number | null): Promise<string | undefined> => {
        const m = await mount({ ...body, models: [{ ...body.models[0], fittedWeightedPerPct: 106_000, fitDeviationPct }] });
        const text = $(m.container, 'td[data-l="Fitted"]').textContent!;
        await m.unmount();
        return text;
      };
      assert.strictEqual(await fitted(6), '106k+6.0% vs weighted');
      assert.strictEqual(await fitted(null), '106k');
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
