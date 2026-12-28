import assert from 'node:assert';

import * as shared from '../../shared/cron.js';
import type { Cron } from '../../shared/cron.js';

// Every case runs twice: against the source, and against `plugin/lib/cron.mjs`, the transpiled copy the routine wrapper runs under plain node. The guard
// in test/guards/plugin-manifest.test.ts proves the copy is today's transpile; this proves the transpile behaves the same.
type CronModule = typeof shared;
let { describeCron, isManualCron, lastBefore, nextAfter, parseCron, slotAt, toCalendarIntervals }: CronModule = shared;
function use(m: CronModule): void {
  ({ describeCron, isManualCron, lastBefore, nextAfter, parseCron, slotAt, toCalendarIntervals } = m);
}
const PLUGIN_COPY = new URL('../../plugin/lib/cron.mjs', import.meta.url).href;

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function must(expr: string): Cron {
  const r = parseCron(expr);
  if (!r.ok) throw new Error(`"${expr}" should parse: ${r.error}`);
  return r.cron;
}

function sorted(s: Set<number>): number[] {
  return [...s].sort((a, b) => a - b);
}

// Local-time constructor on purpose: cron fires in the machine's local time, and an ISO string with Z would shift under a non-UTC TZ.
const at = (y: number, mo: number, d: number, h = 0, mi = 0): Date => new Date(y, mo - 1, d, h, mi);

// Node re-reads process.env.TZ on assignment, so a test can sit in a zone with a real DST transition whatever the machine's own zone is.
function inZone(tz: string, fn: () => void): void {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
}

const utc = (y: number, mo: number, d: number, h: number, mi = 0): Date => new Date(Date.UTC(y, mo - 1, d, h, mi));
const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function cases(label: string): number {
  console.log(`\n=== ${label} ===\n`);
  let p = 0, f = 0;

  if (test('isManualCron: true only for the literal "manual" after trimming; case-sensitive, and a cron is not manual', () => {
    assert.strictEqual(isManualCron('manual'), true);
    assert.strictEqual(isManualCron(' manual '), true);
    assert.strictEqual(isManualCron('Manual'), false);
    assert.strictEqual(isManualCron('0 9 * * *'), false);
  })) p++; else f++;

  if (test('parseCron: "0 22 * * *" is ok with single minute and hour', () => {
    const c = must('0 22 * * *');
    assert.deepStrictEqual(sorted(c.minute), [0]);
    assert.deepStrictEqual(sorted(c.hour), [22]);
    assert.strictEqual(c.domRestricted, false);
    assert.strictEqual(c.dowRestricted, false);
  })) p++; else f++;

  if (test('parseCron: four fields is an error naming the count', () => {
    const r = parseCron('0 22 * *');
    assert.deepStrictEqual(r, { ok: false, error: 'cron needs five fields (minute hour day month weekday); got 4' });
  })) p++; else f++;

  if (test('parseCron: six fields and an empty string are errors with their own counts', () => {
    const six = parseCron('0 22 * * * *');
    assert.ok(!six.ok && six.error.endsWith('got 6'));
    const none = parseCron('   ');
    assert.ok(!none.ok && none.error.endsWith('got 0'));
  })) p++; else f++;

  if (test('parseCron: out-of-range minute names the field', () => {
    const r = parseCron('60 0 * * *');
    assert.ok(!r.ok);
    if (!r.ok) assert.ok(r.error.includes('minute'), r.error);
  })) p++; else f++;

  if (test('parseCron: out-of-range hour, day, month and weekday each name their field', () => {
    for (const [expr, field] of [['0 24 * * *', 'hour'], ['0 0 0 * *', 'day'], ['0 0 32 * *', 'day'], ['0 0 * 0 *', 'month'], ['0 0 * 13 *', 'month'],
      ['0 0 * * 8', 'weekday']] as const) {
      const r = parseCron(expr);
      assert.ok(!r.ok, expr);
      if (!r.ok) assert.ok(r.error.includes(field), `${expr}: ${r.error}`);
    }
  })) p++; else f++;

  if (test('parseCron: "*/15 * * * *" expands to {0,15,30,45}', () => {
    assert.deepStrictEqual(sorted(must('*/15 * * * *').minute), [0, 15, 30, 45]);
  })) p++; else f++;

  if (test('parseCron: "0 7 * * 1-5" has weekday {1..5} and marks weekday restricted', () => {
    const c = must('0 7 * * 1-5');
    assert.deepStrictEqual(sorted(c.dow), [1, 2, 3, 4, 5]);
    assert.strictEqual(c.dowRestricted, true);
    assert.strictEqual(c.domRestricted, false);
  })) p++; else f++;

  if (test('parseCron: weekday 7 normalises to 0 (also inside a range)', () => {
    assert.deepStrictEqual(sorted(must('0 9 * * 7').dow), [0]);
    assert.deepStrictEqual(sorted(must('0 9 * * 5-7').dow), [0, 5, 6]);
  })) p++; else f++;

  if (test('parseCron: lists, ranges with steps and mixed lists', () => {
    assert.deepStrictEqual(sorted(must('0,30 8-10 * * *').minute), [0, 30]);
    assert.deepStrictEqual(sorted(must('0,30 8-10 * * *').hour), [8, 9, 10]);
    assert.deepStrictEqual(sorted(must('0 1-10/3 * * *').hour), [1, 4, 7, 10]);
    assert.deepStrictEqual(sorted(must('0 0 1,15 * *').dom), [1, 15]);
  })) p++; else f++;

  if (test('parseCron: malformed pieces are errors (reversed range, zero step, empty list item, junk)', () => {
    for (const expr of ['0 10-5 * * *', '*/0 * * * *', '1,,2 * * * *', 'a * * * *', '1- * * * *', '*/x * * * *', '5/15 * * * *']) {
      assert.strictEqual(parseCron(expr).ok, false, expr);
    }
  })) p++; else f++;

  if (test('parseCron: day/weekday restricted flags follow the field text, so "*/2" counts as unrestricted like vixie cron', () => {
    assert.strictEqual(must('0 0 1 * *').domRestricted, true);
    assert.strictEqual(must('0 0 */2 * *').domRestricted, false);
  })) p++; else f++;

  if (test('nextAfter: 21:59 with "0 22 * * *" is 22:00 the same day', () => {
    assert.strictEqual(nextAfter(must('0 22 * * *'), at(2026, 10, 19, 21, 59))?.getTime(), at(2026, 10, 19, 22, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: from exactly 22:00:00 is strictly after, so the next day', () => {
    assert.strictEqual(nextAfter(must('0 22 * * *'), at(2026, 10, 19, 22, 0))?.getTime(), at(2026, 10, 20, 22, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: 22:00:30 is also past that minute, so the next day', () => {
    const from = new Date(2026, 9, 19, 22, 0, 30);
    assert.strictEqual(nextAfter(must('0 22 * * *'), from)?.getTime(), at(2026, 10, 20, 22, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: "0 9 1 * *" from Oct 19 is Nov 1 09:00', () => {
    assert.strictEqual(nextAfter(must('0 9 1 * *'), at(2026, 10, 19, 12, 0))?.getTime(), at(2026, 11, 1, 9, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: "0 0 31 2 *" never matches, so null', () => {
    assert.strictEqual(nextAfter(must('0 0 31 2 *'), at(2026, 10, 19, 0, 0)), null);
  })) p++; else f++;

  if (test('nextAfter: weekday set skips the weekend (Fri 17:00 -> Mon 07:00)', () => {
    // 2026-10-23 is a Friday.
    assert.strictEqual(nextAfter(must('0 7 * * 1-5'), at(2026, 10, 23, 17, 0))?.getTime(), at(2026, 10, 26, 7, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: "*/15 * * * *" steps to the next quarter hour', () => {
    assert.strictEqual(nextAfter(must('*/15 * * * *'), at(2026, 10, 19, 10, 16))?.getTime(), at(2026, 10, 19, 10, 30).getTime());
    assert.strictEqual(nextAfter(must('*/15 * * * *'), at(2026, 10, 19, 10, 45))?.getTime(), at(2026, 10, 19, 11, 0).getTime());
  })) p++; else f++;

  if (test('nextAfter: "0 0 29 2 *" lands on the next leap day', () => {
    assert.strictEqual(nextAfter(must('0 0 29 2 *'), at(2026, 10, 19))?.getTime(), at(2028, 2, 29).getTime());
  })) p++; else f++;

  if (test('nextAfter: day-of-month and weekday both restricted fire on either (cron OR)', () => {
    // 2026-10-19 is a Monday: the 20th (dom) comes before the next Friday the 23rd.
    const c = must('0 9 20 * 5');
    assert.strictEqual(nextAfter(c, at(2026, 10, 19, 12, 0))?.getTime(), at(2026, 10, 20, 9, 0).getTime());
    assert.strictEqual(nextAfter(c, at(2026, 10, 20, 12, 0))?.getTime(), at(2026, 10, 23, 9, 0).getTime());
  })) p++; else f++;

  if (test('a stepped day field (*/n) still narrows the days, joined with the other day field by AND: nextAfter, lastBefore and slotAt', () => {
    for (const [expr, from, want] of [
      ['0 9 */2 * *', at(2026, 10, 19, 12, 0), [at(2026, 10, 21, 9), at(2026, 10, 23, 9), at(2026, 10, 25, 9)]],
      // Mondays on an odd date.
      ['0 9 */2 * 1', at(2026, 10, 1), [at(2026, 10, 5, 9), at(2026, 10, 19, 9), at(2026, 11, 9, 9)]],
      // Sun, Tue, Thu and Sat in the first half of the month.
      ['0 9 1-15 * */2', at(2026, 10, 1, 12, 0), [at(2026, 10, 3, 9), at(2026, 10, 4, 9), at(2026, 10, 6, 9), at(2026, 10, 8, 9)]],
    ] as Array<[string, Date, Date[]]>) {
      let t: Date | null = from;
      for (const day of want) {
        t = nextAfter(must(expr), t!);
        assert.strictEqual(t?.toString(), day.toString(), expr);
      }
    }
    assert.strictEqual(lastBefore(must('0 9 */2 * 1'), at(2026, 10, 19))?.toString(), at(2026, 10, 5, 9).toString());
    assert.strictEqual(slotAt(must('0 9 */2 * *'), at(2026, 10, 20, 9, 0))?.toString(), at(2026, 10, 19, 9).toString());
  })) p++; else f++;

  if (test('nextAfter: a year rollover works (Dec 31 23:59 -> Jan 1 00:00)', () => {
    assert.strictEqual(nextAfter(must('0 0 * * *'), at(2026, 12, 31, 23, 59))?.getTime(), at(2027, 1, 1, 0, 0).getTime());
  })) p++; else f++;

  if (test('lastBefore: 22:01 with "0 22 * * *" is 22:00 the same day', () => {
    assert.strictEqual(lastBefore(must('0 22 * * *'), at(2026, 10, 19, 22, 1))?.getTime(), at(2026, 10, 19, 22, 0).getTime());
  })) p++; else f++;

  if (test('lastBefore: from exactly 22:00:00 is strictly before, so the previous day', () => {
    assert.strictEqual(lastBefore(must('0 22 * * *'), at(2026, 10, 19, 22, 0))?.getTime(), at(2026, 10, 18, 22, 0).getTime());
  })) p++; else f++;

  if (test('lastBefore: 22:00:30 counts the 22:00 slot that just passed', () => {
    const from = new Date(2026, 9, 19, 22, 0, 30);
    assert.strictEqual(lastBefore(must('0 22 * * *'), from)?.getTime(), at(2026, 10, 19, 22, 0).getTime());
  })) p++; else f++;

  if (test('lastBefore: "0 9 1 * *" from Oct 19 is Oct 1 09:00; "0 0 31 2 *" is null', () => {
    assert.strictEqual(lastBefore(must('0 9 1 * *'), at(2026, 10, 19, 12, 0))?.getTime(), at(2026, 10, 1, 9, 0).getTime());
    assert.strictEqual(lastBefore(must('0 0 31 2 *'), at(2026, 10, 19)), null);
  })) p++; else f++;

  if (test('lastBefore: weekday set skips back over the weekend (Mon 06:00 -> Fri 07:00) and a year rollover works', () => {
    assert.strictEqual(lastBefore(must('0 7 * * 1-5'), at(2026, 10, 26, 6, 0))?.getTime(), at(2026, 10, 23, 7, 0).getTime());
    assert.strictEqual(lastBefore(must('0 0 * * *'), at(2027, 1, 1, 0, 0))?.getTime(), at(2026, 12, 31, 0, 0).getTime());
  })) p++; else f++;

  if (test('lastBefore: "0 0 29 2 *" from 2026 reaches back to the 2024 leap day', () => {
    assert.strictEqual(lastBefore(must('0 0 29 2 *'), at(2026, 10, 19))?.getTime(), at(2024, 2, 29).getTime());
  })) p++; else f++;

  for (const [cron, now, want] of [
    ['0 * * * *', new Date(2026, 9, 19, 9, 59, 20), at(2026, 10, 19, 9, 0)],
    ['0 * * * *', new Date(2026, 9, 19, 10, 0, 0, 0), at(2026, 10, 19, 10, 0)],
    ['0 * * * *', new Date(2026, 9, 19, 10, 0, 0, 500), at(2026, 10, 19, 10, 0)],
    ['0 * * * *', new Date(2026, 9, 19, 10, 0, 59, 999), at(2026, 10, 19, 10, 0)],
    ['* * * * *', new Date(2026, 9, 19, 10, 0, 0, 500), at(2026, 10, 19, 10, 0)],
  ] as Array<[string, Date, Date]>) {
    const hms = (d: Date): string => d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
    if (test(`slotAt: "${cron}" at ${hms(now)} is ${hms(want).slice(0, 5)}`, () => {
      assert.strictEqual(slotAt(must(cron), now)?.getTime(), want.getTime());
    })) p++; else f++;
  }

  if (test('slotAt: an expression that never fires is null', () => {
    assert.strictEqual(slotAt(must('0 0 31 2 *'), at(2026, 10, 19)), null);
  })) p++; else f++;

  if (test('toCalendarIntervals: "0 22 * * *" is one Minute/Hour dict', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('0 22 * * *')), [{ Minute: 0, Hour: 22 }]);
  })) p++; else f++;

  if (test('toCalendarIntervals: "0 7 * * 1-5" is five dicts, one per weekday', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('0 7 * * 1-5')), [1, 2, 3, 4, 5].map((Weekday) => ({ Minute: 0, Hour: 7, Weekday })));
  })) p++; else f++;

  if (test('toCalendarIntervals: "*/15 * * * *" is four Minute-only dicts', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('*/15 * * * *')), [0, 15, 30, 45].map((Minute) => ({ Minute })));
  })) p++; else f++;

  if (test('toCalendarIntervals: day-of-month and weekday both restricted is null', () => {
    assert.strictEqual(toCalendarIntervals(must('0 9 1-5 * 1')), null);
  })) p++; else f++;

  if (test('toCalendarIntervals: a stepped day next to a narrowed weekday is null, however either is written; one full field still expands', () => {
    for (const src of ['0 9 */2 * 1-5', '0 9 1-15 * */2', '0 9 */2 * */2']) assert.strictEqual(toCalendarIntervals(must(src)), null, src);
    const odd = Array.from({ length: 16 }, (_, i) => ({ Minute: 0, Hour: 9, Day: 1 + 2 * i }));
    assert.deepStrictEqual(toCalendarIntervals(must('0 9 */2 * *')), odd);
    assert.deepStrictEqual(toCalendarIntervals(must('0 9 */1 * 1-5')), [1, 2, 3, 4, 5].map((Weekday) => ({ Minute: 0, Hour: 9, Weekday })));
  })) p++; else f++;

  if (test('toCalendarIntervals sweep: no spelling of day and weekday gives a dict with both Day and Weekday', () => {
    for (const dom of ['*', '*/2', '1-15', '1', '1-31']) for (const dow of ['*', '*/2', '1-5', '1']) {
      const src = `0 9 ${dom} * ${dow}`;
      const both = (toCalendarIntervals(must(src)) ?? []).filter((d) => 'Day' in d && 'Weekday' in d);
      assert.strictEqual(both.length, 0, `${src}: ${both.length} dicts hold both keys`);
    }
  })) p++; else f++;

  if (test('toCalendarIntervals: day-of-month and month emit Day and Month keys; only restricted fields appear', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('30 9 1 6 *')), [{ Minute: 30, Hour: 9, Day: 1, Month: 6 }]);
  })) p++; else f++;

  if (test('toCalendarIntervals: "0 9 * * 7" emits Weekday 0 (Sunday)', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('0 9 * * 7')), [{ Minute: 0, Hour: 9, Weekday: 0 }]);
  })) p++; else f++;

  if (test('toCalendarIntervals: "* * * * *" is one empty dict (every minute)', () => {
    assert.deepStrictEqual(toCalendarIntervals(must('* * * * *')), [{}]);
  })) p++; else f++;

  if (test('describeCron: the four named shapes', () => {
    assert.strictEqual(describeCron(must('0 22 * * *')), '22:00 daily');
    assert.strictEqual(describeCron(must('0 7 * * 1-5')), '07:00 Mon–Fri');
    assert.strictEqual(describeCron(must('30 9 1 * *')), '1st of month 09:30');
    assert.strictEqual(describeCron(must('0 9 * * 0')), 'Sun 09:00');
  })) p++; else f++;

  if (test('describeCron: weekday 7 reads as Sun; other day-of-month ordinals read naturally', () => {
    assert.strictEqual(describeCron(must('0 9 * * 7')), 'Sun 09:00');
    assert.strictEqual(describeCron(must('0 9 2 * *')), '2nd of month 09:00');
    assert.strictEqual(describeCron(must('0 9 3 * *')), '3rd of month 09:00');
    assert.strictEqual(describeCron(must('0 9 11 * *')), '11th of month 09:00');
    assert.strictEqual(describeCron(must('0 9 21 * *')), '21st of month 09:00');
  })) p++; else f++;

  if (test('describeCron: steps, ranges and lists read in words', () => {
    const pairs: Array<[string, string]> = [
      ['*/15 9-17 * * 1-5', 'Every 15 minutes, 09:00–17:45, Mon–Fri'],
      ['*/30 9-18 * * 1-5', 'Every 30 minutes, 09:00–18:30, Mon–Fri'],
      ['*/15 * * * *', 'Every 15 minutes'],
      ['0-59/15 * * * *', 'Every 15 minutes'],
      ['*/7 * * * *', 'Every 7 minutes'],
      ['* * * * *', 'Every minute'],
      ['* 9-17 * * *', 'Every minute, 09:00–17:59'],
      ['* 9 * * *', 'Every minute, 09:00–09:59'],
      ['*/15 9 * * *', 'Every 15 minutes, 09:00–09:45'],
      ['25 * * * *', 'Every hour at :25'],
      ['25 */2 * * *', 'Every 2h at :25'],
      ['0 9-17 * * *', 'Every hour 09:00–17:00'],
      ['0 10-18/2 * * *', 'Every 2h 10:00–18:00'],
      ['30 1,4,7,10,13 * * *', 'Every 3h 01:30–13:30'],
      ['0 9,13,17,21 * * *', '09:00, 13:00, 17:00, 21:00'],
      ['0 9,13,17 * * *', '09:00, 13:00, 17:00'],
      ['0  9   * *  1,3', '09:00, Mon/Wed'],
      ['0 9 * * 1,3,5', '09:00, Mon/Wed/Fri'],
      ['0 9 1 6 *', '09:00, 1st of month, Jun'],
      ['0 9 1,15 * *', '09:00, 1st/15th of month'],
      ['0 9 1-7 * *', '09:00, 1st–7th of month'],
      ['0 9 * 6-8 1-5', '09:00, Mon–Fri, Jun–Aug'],
      ['0 9 * 1,4,7,10 *', '09:00, Jan/Apr/Jul/Oct'],
    ];
    for (const [src, words] of pairs) assert.strictEqual(describeCron(must(src)), words, src);
  })) p++; else f++;

  if (test('describeCron: hours read as "Every Nh" only when N divides the day; the rest are listed or given as a span', () => {
    const pairs: Array<[string, string]> = [
      ['0 0,18 * * *', '00:00, 18:00'],
      ['0 */18 * * *', '00:00, 18:00'],
      ['0 0,13 * * *', '00:00, 13:00'],
      ['0 0,9,18 * * *', '00:00, 09:00, 18:00'],
      ['0 */5 * * *', 'Every 5h 00:00–20:00'],
      ['0 0,20 * * 1-5', '00:00, 20:00, Mon–Fri'],
      ['0 0,12 * * *', 'Every 12h at :00'],
    ];
    for (const [src, words] of pairs) assert.strictEqual(describeCron(must(src)), words, src);
  })) p++; else f++;

  if (test('describeCron: two minutes read as a step only 30 apart, else the source as written', () => {
    assert.strictEqual(describeCron(must('0,30 * * * *')), 'Every 30 minutes');
    for (const src of ['0,45 * * * *', '*/45 * * * *']) assert.strictEqual(describeCron(must(src)), src, src);
  })) p++; else f++;

  if (test('describeCron pair sweep: of every "0,h" and "0,m" only 0,12 and 0,30 read as an even interval', () => {
    const even = (srcs: string[]): string[] => srcs.filter((src) => /^Every \d/.test(describeCron(must(src))));
    const upTo = (max: number): number[] => Array.from({ length: max }, (_, i) => i + 1);
    assert.deepStrictEqual(even(upTo(23).map((h) => `0 0,${h} * * *`)), ['0 0,12 * * *']);
    assert.deepStrictEqual(even(upTo(59).map((m) => `0,${m} * * * *`)), ['0,30 * * * *']);
  })) p++; else f++;

  if (test('describeCron: what the rules cannot phrase is the whitespace-normalised source', () => {
    for (const src of ['0 9 1 * 1', '5,35 9 * * *', '*/15 */2 * * *', '0 1,2,5,7,9 * * *']) assert.strictEqual(describeCron(must(src)), src, src);
    assert.strictEqual(describeCron(must('0   9 1  * 1')), '0 9 1 * 1');
  })) p++; else f++;

  // New York falls back 2026-11-01: 01:00 EDT = 05:00Z, then 01:00 EST = 06:00Z, so 01:45 happens at 05:45Z and again at 06:45Z.
  if (test('DST fall-back: nextAfter is strictly after `from` and never earlier, including inside the repeated hour', () => inZone('America/New_York', () => {
    const c = must('45 1 * * *');
    assert.strictEqual(iso(nextAfter(c, utc(2026, 11, 1, 5, 30))), '2026-11-01T05:45:00.000Z');
    assert.strictEqual(iso(nextAfter(c, utc(2026, 11, 1, 6, 30))), '2026-11-01T06:45:00.000Z');
    assert.strictEqual(iso(nextAfter(c, utc(2026, 11, 1, 6, 45))), '2026-11-02T06:45:00.000Z');
    // The slot fires in both passes of the repeated hour, so from the first one the second is next.
    assert.strictEqual(iso(nextAfter(c, utc(2026, 11, 1, 5, 45))), '2026-11-01T06:45:00.000Z');
  }))) p++; else f++;

  if (test('DST fall-back: lastBefore is strictly before `from` and finds the same-day slot from inside the repeated hour', () => inZone('America/New_York', () => {
    const c = must('45 1 * * *');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 6, 30))), '2026-11-01T05:45:00.000Z');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 6, 45))), '2026-11-01T05:45:00.000Z');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 6, 46))), '2026-11-01T06:45:00.000Z');
    // After the repeated hour the second pass is still the latest slot; nextAfter fires both passes, so lastBefore must see both too.
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 7, 0))), '2026-11-01T06:45:00.000Z');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 8, 0))), '2026-11-01T06:45:00.000Z');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 11, 1, 12, 0))), '2026-11-01T06:45:00.000Z');
  }))) p++; else f++;

  if (test('DST fall-back: chained nextAfter / lastBefore over "*/30" step by exactly 30 absolute minutes through the repeated hour', () => inZone('America/New_York', () => {
    const c = must('*/30 * * * *');
    // The step cap keeps a non-monotone regression a failure instead of an endless loop.
    const fwd: number[] = [];
    for (let t: Date | null = utc(2026, 11, 1, 4, 0); t !== null && t.getTime() < utc(2026, 11, 1, 8, 0).getTime() && fwd.length < 20; t = nextAfter(c, t)) fwd.push(t.getTime());
    assert.strictEqual(fwd.length, 8);
    for (let i = 1; i < fwd.length; i++) assert.strictEqual(fwd[i] - fwd[i - 1], 30 * 60_000, `forward step ${i}`);
    const back: number[] = [];
    for (let t: Date | null = utc(2026, 11, 1, 8, 0); t !== null && t.getTime() > utc(2026, 11, 1, 4, 0).getTime() && back.length < 20; t = lastBefore(c, t)) back.push(t.getTime());
    assert.strictEqual(back.length, 8);
    for (let i = 1; i < back.length; i++) assert.strictEqual(back[i - 1] - back[i], 30 * 60_000, `backward step ${i}`);
  }))) p++; else f++;

  // New York springs forward 2026-03-08: 02:00 EST = 07:00Z becomes 03:00 EDT, so wall times 02:00-02:59 do not exist that day.
  if (test('DST spring-forward: a slot inside the skipped hour is skipped that day; a 03:00 slot lands on 07:00Z', () => inZone('America/New_York', () => {
    assert.strictEqual(iso(nextAfter(must('30 2 * * *'), utc(2026, 3, 8, 6, 0))), '2026-03-09T06:30:00.000Z');
    assert.strictEqual(iso(lastBefore(must('30 2 * * *'), utc(2026, 3, 8, 12, 0))), '2026-03-07T07:30:00.000Z');
    assert.strictEqual(iso(nextAfter(must('0 3 * * *'), utc(2026, 3, 8, 5, 0))), '2026-03-08T07:00:00.000Z');
    assert.strictEqual(iso(lastBefore(must('0 3 * * *'), utc(2026, 3, 8, 12, 0))), '2026-03-08T07:00:00.000Z');
  }))) p++; else f++;

  if (test('DST spring-forward: "*/30" goes 06:30Z -> 07:00Z across the gap in both directions', () => inZone('America/New_York', () => {
    const c = must('*/30 * * * *');
    assert.strictEqual(iso(nextAfter(c, utc(2026, 3, 8, 6, 30))), '2026-03-08T07:00:00.000Z');
    assert.strictEqual(iso(lastBefore(c, utc(2026, 3, 8, 7, 0))), '2026-03-08T06:30:00.000Z');
  }))) p++; else f++;

  console.log(`\n${label}: ${p} passed, ${f} failed`);
  return f;
}

export async function run(): Promise<number> {
  use(shared);
  let failed = cases('cron.ts');
  use(await import(PLUGIN_COPY) as CronModule);
  try { failed += cases('plugin/lib/cron.mjs'); } finally { use(shared); }
  return failed;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
