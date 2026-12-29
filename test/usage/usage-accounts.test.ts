/** The comparison of all accounts (`client/src/lib/usageAccounts.ts`): what each row says of its weekly forecast, and how the token bar is divided. */
import assert from 'node:assert';

import type { AccountTokensResponse, RateLimit, UsageLimits } from '../../shared/types.js';
import { formatResetTime } from '../../client/src/lib/format.js';
import { forecastOf, tokenShare } from '../../client/src/lib/usageAccounts.js';
import { account } from '../accounts-fixture.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== usageAccounts.ts ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const HOUR = 3_600_000;
  const now = Date.now();
  const iso = (hours: number): string => new Date(now + hours * HOUR).toISOString();
  const at = (hours: number): string => formatResetTime(iso(hours), now);
  // The 5-hour window is full in every case, so a row that read the wrong window would say *Used up*.
  const week = (over: Partial<RateLimit>) => account(1, {
    usage: { fiveHour: { utilization: 100, resetsAt: iso(2) }, sevenDay: { utilization: 40, resetsAt: iso(70), ...over } } as UsageLimits
  });
  const said = (a: ReturnType<typeof account>, shown = true) => { const r = forecastOf(a, shown, now); return [r.head, r.sub, r.out]; };

  tally(test('no reading of the week, or usage turned off: no forecast, each with its own reason', () => {
    for (const a of [account(1, { usage: null }), week({ utilization: null })]) {
      assert.deepStrictEqual(said(a), ['No forecast', 'limits not read', false]);
      assert.deepStrictEqual(said(a, false), ['No forecast', 'limits turned off', false]);
    }
    assert.deepStrictEqual(said(week({ ratePerHour: 1 }), false), ['No forecast', 'limits turned off', false]);
  }));

  tally(test('a full week is used up until its reset', () => {
    assert.deepStrictEqual(said(week({ utilization: 100, ratePerHour: 0 })), ['Used up', `until the ${at(70)} reset`, true]);
    assert.deepStrictEqual(said(week({ utilization: 100, resetsAt: null })), ['Used up', 'until it resets', true]);
  }));

  tally(test('a wall before the reset names both times, and one after it lasts', () => {
    assert.deepStrictEqual(said(week({ ratePerHour: 2, projectedExhaustAt: iso(30) })), [`Runs out ${at(30)}`, `before the ${at(70)} reset`, true]);
    assert.deepStrictEqual(said(week({ ratePerHour: 2, projectedExhaustAt: iso(90) })), ['Lasts to the reset', at(70), false]);
    assert.deepStrictEqual(said(week({ ratePerHour: 0, projectedExhaustAt: null })), ['Lasts to the reset', at(70), false]);
  }));

  tally(test('no pace yet, no reset time, or a reset that has passed: still learning', () => {
    const learning = ['No forecast yet', 'still learning this account', false];
    assert.deepStrictEqual(said(week({ ratePerHour: null })), learning);
    assert.deepStrictEqual(said(week({ ratePerHour: 2, resetsAt: null })), learning);
    // Full before its reset passed, so at 0% now: neither the old 100% nor the old wall says anything of the new window.
    assert.deepStrictEqual(said(week({ utilization: 100, ratePerHour: 2, resetsAt: iso(-1), projectedExhaustAt: iso(-3) })), learning);
  }));

  const tokens = (counts: Record<string, number>, unknown: number): AccountTokensResponse => ({
    recording: true, sinceT: 0, nowT: 1, fromT: null, accounts: Object.entries(counts).map(([accountUuid, n]) => ({ accountUuid, tokens: n })), unknown
  });
  const two = [account(1), account(2, { name: 'Personal' })];

  tally(test('the shares add up to the whole, in the list\'s order, Unknown last', () => {
    const shares = tokenShare(tokens({ 'acct-2': 30, 'acct-1': 60 }, 10), two, []);
    assert.deepStrictEqual(shares.map(s => [s.name, s.tag?.badge ?? null, s.tokens, Math.round(s.pct)]),
      [['Timify 1', 'T1', 60, 60], ['Personal', 'T2', 30, 30], ['Unknown', null, 10, 10]]);
    assert.strictEqual(new Set(shares.map(s => s.key)).size, 3);
    const thirds = tokenShare(tokens({ 'acct-1': 1, 'acct-2': 1 }, 1), two, []);
    assert.ok(Math.abs(thirds.reduce((sum, s) => sum + s.pct, 0) - 100) < 1e-9);
  }));

  tally(test('Unknown is left out at 0, an account the answer does not hold has 0, and nothing at all divides nothing', () => {
    assert.deepStrictEqual(tokenShare(tokens({ 'acct-1': 5 }, 0), two, []).map(s => [s.name, s.tokens, s.pct]), [['Timify 1', 5, 100], ['Personal', 0, 0]]);
    assert.deepStrictEqual(tokenShare(tokens({ 'acct-1': 0, 'acct-2': 0 }, 0), two, []).map(s => s.pct), [0, 0]);
  }));

  const gone = { accountUuid: 'acct-7', name: 'Personal', badge: 'OW', color: 'a4' as const };
  const older = { accountUuid: 'acct-8', name: 'Older', badge: 'OL', color: 'a3' as const };

  tally(test('a removed account\'s tokens keep their share, after the listed ones and before Unknown', () => {
    const shares = tokenShare(tokens({ 'acct-7': 30, 'acct-1': 60 }, 10), [account(1, { name: 'A' })], [gone]);
    assert.deepStrictEqual(shares.map(s => [s.key, s.name, s.tag, s.tokens, Math.round(s.pct)]), [
      ['acct-1', 'A', { badge: 'T1', color: 'a1' }, 60, 60],
      ['acct-7', 'Personal (removed)', { badge: 'OW', color: 'a4' }, 30, 30],
      ['unknown', 'Unknown', null, 10, 10]
    ]);
  }));

  tally(test('a removed account without tokens is left out, and each one with tokens is there', () => {
    assert.deepStrictEqual(tokenShare(tokens({ 'acct-1': 5, 'acct-7': 0 }, 0), two, [gone, older]).map(s => s.name), ['Timify 1', 'Personal']);
    assert.deepStrictEqual(tokenShare(tokens({ 'acct-7': 3, 'acct-8': 1 }, 0), [], [gone, older]).map(s => [s.name, s.pct]),
      [['Personal (removed)', 75], ['Older (removed)', 25]]);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
