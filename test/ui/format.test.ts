import assert from 'node:assert';

import { ageAt, compactTok, fmtBytes, fmtDuration, fmtTok, fmtWindow, formatAgo, formatResetTime } from '../../client/src/lib/format.js';
import { _resetServerClock, noteServerDate } from '../../client/src/lib/serverClock.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== format.ts ===\n');
  let p = 0, f = 0;

  if (test('fmtBytes: bytes under 1 KB stay whole', () => {
    assert.strictEqual(fmtBytes(0), '0 B');
    assert.strictEqual(fmtBytes(1), '1 B');
    assert.strictEqual(fmtBytes(1023), '1023 B');
  })) p++; else f++;

  if (test('fmtBytes: KB and MB get one decimal, rounded', () => {
    assert.strictEqual(fmtBytes(1024), '1.0 KB');
    assert.strictEqual(fmtBytes(15456), '15.1 KB');
    assert.strictEqual(fmtBytes(1024 * 1024), '1.0 MB');
    assert.strictEqual(fmtBytes(2_600_000), '2.5 MB');
  })) p++; else f++;

  if (test('fmtBytes: a value that rounds up to 1024 KB moves to MB', () => {
    assert.strictEqual(fmtBytes(1024 * 1024 - 1), '1.0 MB');
    assert.strictEqual(fmtBytes(1024 * 1024 - 52), '1023.9 KB');
  })) p++; else f++;

  if (test('fmtWindow: rounded k, M without a forced decimal, whole under 1k', () => {
    assert.strictEqual(fmtWindow(200_000), '200k');
    assert.strictEqual(fmtWindow(300_000), '300k');
    assert.strictEqual(fmtWindow(1_000_000), '1M');
    assert.strictEqual(fmtWindow(1_500_000), '1.5M');
    assert.strictEqual(fmtWindow(999), '999');
  })) p++; else f++;

  if (test('fmtTok: whole under 1k, one decimal k, two decimal M', () => {
    assert.strictEqual(fmtTok(0), '0');
    assert.strictEqual(fmtTok(999), '999');
    assert.strictEqual(fmtTok(1000), '1.0k');
    assert.strictEqual(fmtTok(3_449), '3.4k');
    assert.strictEqual(fmtTok(1_234_567), '1.23M');
  })) p++; else f++;

  if (test('fmtTok: a value that rounds up to 1000.0k moves to M', () => {
    assert.strictEqual(fmtTok(999_949), '999.9k');
    assert.strictEqual(fmtTok(999_960), '1.00M');
    assert.strictEqual(fmtTok(999_999), '1.00M');
  })) p++; else f++;

  if (test('compactTok: the caller sets the decimals, and the unit is picked on the thousands as rounded for them', () => {
    assert.strictEqual(compactTok(0, 1, 2), '0');
    assert.strictEqual(compactTok(999, 1, 2), '999');
    assert.strictEqual(compactTok(1_000, 1, 2), '1.0k');
    assert.strictEqual(compactTok(999_949, 1, 2), '999.9k');
    assert.strictEqual(compactTok(999_950, 1, 2), '1.00M');
    assert.strictEqual(compactTok(999_999, 1, 2), '1.00M');
    assert.strictEqual(compactTok(0, 0, 1), '0');
    assert.strictEqual(compactTok(999_499, 0, 1), '999k');
    assert.strictEqual(compactTok(999_500, 0, 1), '1.0M');
    assert.strictEqual(compactTok(-999_999, 0, 1), '-1.0M');
  })) p++; else f++;

  if (test('fmtDuration: each unit, and each boundary rounds into the next unit', () => {
    assert.strictEqual(fmtDuration(-1), '');
    assert.strictEqual(fmtDuration(NaN), '');
    assert.strictEqual(fmtDuration(900), '900ms');
    assert.strictEqual(fmtDuration(999.4), '999ms');
    assert.strictEqual(fmtDuration(999.6), '1s');
    assert.strictEqual(fmtDuration(12_000), '12s');
    assert.strictEqual(fmtDuration(59_499), '59s');
    assert.strictEqual(fmtDuration(59_500), '1m');
    assert.strictEqual(fmtDuration(90_000), '1m30s');
    assert.strictEqual(fmtDuration(3_599_500), '1h');
    assert.strictEqual(fmtDuration(7_500_000), '2h5m');
  })) p++; else f++;

  if (test('ageAt: seconds, minutes, hours, days against a given now; a future timestamp reads 0s', () => {
    const now = 1_000_000_000_000;
    assert.strictEqual(ageAt(now - 5_000, now), '5s');
    assert.strictEqual(ageAt(now - 180_000, now), '3m');
    assert.strictEqual(ageAt(now - 2 * 3_600_000, now), '2h');
    assert.strictEqual(ageAt(now - 26 * 3_600_000, now), '1d');
    assert.strictEqual(ageAt(now + 9_000, now), '0s');
  })) p++; else f++;

  if (test('ageAt: the ages on both sides of each unit change', () => {
    const now = 1_000_000_000_000;
    for (const [age, want] of [[59_499, '59s'], [59_500, '1m'], [3_569_499, '59m'], [3_569_500, '1h'], [84_569_499, '23h'], [84_569_500, '1d']] as const) {
      assert.strictEqual(ageAt(now - age, now), want, `${age} ms`);
    }
  })) p++; else f++;

  if (test('formatAgo still reads the clock: it agrees with ageAt at Date.now()', () => {
    const t = Date.now() - 3 * 3_600_000;
    assert.strictEqual(formatAgo(t), '3h');
    assert.strictEqual(formatAgo(Date.now()), '0s');
  })) p++; else f++;

  for (const [way, offMs] of [['ahead', 60_000], ['behind', -60_000]] as const) {
    if (test(`formatAgo and formatResetTime read the server clock: browser 60 s ${way}`, () => {
      const realNow = Date.now;
      // Five seconds from local midnight, so a browser a minute off is on the other day from the server.
      const serverMs = new Date(2026, 10, 3, 0, 0, 0).getTime() + (offMs > 0 ? -5_000 : 5_000);
      Date.now = () => serverMs + offMs;
      try {
        noteServerDate(new Date(serverMs).toUTCString(), serverMs + offMs);
        assert.strictEqual(formatAgo(serverMs - 180_000), '3m');
        const reset = new Date(serverMs + 1_000).toISOString();
        assert.strictEqual(formatResetTime(reset), formatResetTime(reset, serverMs));
      } finally { Date.now = realNow; _resetServerClock(); }
    })) p++; else f++;
  }

  // Local parts, so these hold in any TZ. The default locale decides the weekday's language and the hour's shape ("Do 14:14", "Wed 0:10"), so the cases spell
  // what they expect in that locale, and the en-US case pins the exact text.
  const resetAt = (now: Date, reset: Date): string => formatResetTime(reset.toISOString(), now.getTime());
  const clock = (d: Date): string => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase().replace(' ', '');
  const dayAndClock = (d: Date): string => d.toLocaleDateString([], { weekday: 'short' }) + ' ' + clock(d);

  if (test('formatResetTime: a reset later today has no weekday', () => {
    const reset = new Date(2026, 10, 3, 14, 14);
    assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), reset), clock(reset));
    // Two different days: a formatResetTime that read the real clock could agree with only one of them.
    const other = new Date(2026, 2, 10, 14, 14);
    assert.strictEqual(resetAt(new Date(2026, 2, 10, 10, 0), other), clock(other));
  })) p++; else f++;

  if (test('formatResetTime: a reset on a later day leads with its weekday', () => {
    const reset = new Date(2026, 10, 5, 14, 14);
    assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), reset), dayAndClock(reset));
  })) p++; else f++;

  if (test('formatResetTime: under 24 hours away but another calendar day still gets a weekday', () => {
    const reset = new Date(2026, 10, 4, 0, 10);
    assert.strictEqual(resetAt(new Date(2026, 10, 3, 23, 50), reset), dayAndClock(reset));
  })) p++; else f++;

  if (test('formatResetTime: the same weekday a week on is still prefixed, so the comparison is the date', () => {
    const reset = new Date(2026, 10, 10, 14, 14);
    assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), reset), dayAndClock(reset));
  })) p++; else f++;

  // CI's locale. Elsewhere there is no fixed spelling to hold the function to, so this one case says so rather than failing a machine set to another language.
  if (new Intl.DateTimeFormat().resolvedOptions().locale === 'en-US') {
    if (test('formatResetTime in en-US: lower-case, no space before am/pm', () => {
      assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), new Date(2026, 10, 3, 14, 14)), '2:14pm');
      assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), new Date(2026, 10, 5, 14, 14)), 'Thu 2:14pm');
      assert.strictEqual(resetAt(new Date(2026, 10, 3, 23, 50), new Date(2026, 10, 4, 0, 10)), 'Wed 12:10am');
      assert.strictEqual(resetAt(new Date(2026, 10, 3, 10, 0), new Date(2026, 10, 10, 14, 14)), 'Tue 2:14pm');
    })) p++; else f++;
  } else {
    console.log('  - formatResetTime in en-US: skipped, this locale is ' + new Intl.DateTimeFormat().resolvedOptions().locale);
  }

  if (test('formatResetTime still reads the clock with one argument', () => {
    const iso = new Date().toISOString();
    assert.strictEqual(formatResetTime(iso), formatResetTime(iso, Date.now()));
  })) p++; else f++;

  console.log(`\nformat: ${p} passed, ${f} failed`);
  return f;
}
