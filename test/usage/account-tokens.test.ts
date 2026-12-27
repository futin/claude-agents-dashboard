/** `GET /api/usage/accounts`: the tokens of the last 7 days, added up from each account's ledger and the one of sessions no account claims. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import type { AccountTokensResponse } from '../../shared/types.js';
import { accountStateDir } from '../../server/lib/account-state.js';
import { knownAccounts } from '../../server/lib/account-store.js';
import { setSettings } from '../../server/lib/settings.js';
import { LEDGER_FILE } from '../../server/lib/usage-ledger.js';
import { A, B, bed, type Bed } from '../account-bed.js';
import { testAsync } from '../api-harness.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** One ledger line of an hour that ended `ago` ms ago, its tokens spread over all four counts and two models. */
const line = (ago: number, tokens: number): object => ({
  t: Date.now() - ago, prevT: Date.now() - ago - HOUR,
  tok: { 'claude-opus-5': { in: tokens - 60, out: 10, cc: 20, cr: 0 }, 'claude-haiku-5': { in: 0, out: 0, cc: 0, cr: 30 } }
});
function plant(dir: string, lines: object[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, LEDGER_FILE), lines.map(l => JSON.stringify(l) + '\n').join(''));
}
const ask = async (b: Bed): Promise<AccountTokensResponse> => {
  const r = await b.h.req('/api/usage/accounts');
  assert.equal(r.status, 200);
  return r.json as unknown as AccountTokensResponse;
};

export async function run(): Promise<number> {
  console.log('\n=== usage/account-tokens ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { ok ? p++ : f++; };

  check(await testAsync('each account\'s tokens of the last 7 days, by number, and those of no known account', () => bed(async b => {
    setSettings({ recordUsageHistory: true });
    plant(accountStateDir(A), [line(8 * DAY, 5000), line(2 * DAY, 100), line(HOUR, 200)]);
    plant(accountStateDir(B), [line(HOUR, 4000)]);
    plant(accountStateDir(null), [line(HOUR, 70)]);
    const body = await ask(b);
    assert.deepEqual(body.accounts, [{ accountUuid: A, tokens: 300 }, { accountUuid: B, tokens: 4000 }]);
    assert.deepEqual([body.unknown, body.recording, body.error], [70, true, undefined]);
    assert.equal(body.nowT - body.sinceT, 7 * DAY);
    assert.ok(Math.abs(body.nowT - Date.now()) < 5000);
  })));

  check(await testAsync('an account nothing was recorded for has 0', () => bed(async b => {
    plant(accountStateDir(B), [line(HOUR, 4000)]);
    const body = await ask(b);
    assert.deepEqual([body.accounts, body.unknown], [[{ accountUuid: A, tokens: 0 }, { accountUuid: B, tokens: 4000 }], 0]);
  })));

  check(await testAsync('recording began inside the 7 days: the earliest ledger says when', () => bed(async b => {
    const first = line(2 * DAY, 100) as { prevT: number };
    plant(accountStateDir(A), [first, line(HOUR, 100)]);
    plant(accountStateDir(B), [line(DAY, 100)]);
    assert.equal((await ask(b)).fromT, first.prevT);
  })));

  check(await testAsync('recording began earlier, or its beginning was trimmed away: the 7 days are whole', () => bed(async b => {
    assert.equal((await ask(b)).fromT, null, 'no ledger at all');
    plant(accountStateDir(A), [line(9 * DAY, 100), line(HOUR, 100)]);
    plant(accountStateDir(B), [line(DAY, 100)]);
    assert.equal((await ask(b)).fromT, null);
    plant(accountStateDir(A), [{ rotated: Date.now() }, line(2 * DAY, 100)]);
    assert.equal((await ask(b)).fromT, null);
  })));

  check(await testAsync('recording off: what was recorded is still added up', () => bed(async b => {
    setSettings({ recordUsageHistory: false });
    plant(accountStateDir(B), [line(HOUR, 4000)]);
    const body = await ask(b);
    assert.deepEqual([body.recording, body.accounts[1]?.tokens], [false, 4000]);
  })));

  const ROUTES = ['/api/usage/profile', '/api/usage/rates', '/api/usage/accounts', '/api/usage/history'];
  for (const [showUsage, setting, want] of [
    [false, true, { recording: false, usageOff: true }], [false, false, { recording: false, usageOff: true }],
    [true, true, { recording: true }], [true, false, { recording: false }]
  ] as const) {
    check(await testAsync(`SHOW_USAGE=${showUsage}, Record usage history ${setting ? 'On' : 'Off'}: all four usage bodies say ${JSON.stringify(want)} (#951)`, () => bed(async b => {
      setSettings({ recordUsageHistory: setting });
      for (const route of ROUTES) {
        const { status, json } = await b.h.req(route);
        const said = Object.fromEntries(Object.entries(json ?? {}).filter(([k]) => ['recording', 'usageOff', 'error'].includes(k)));
        assert.deepEqual([status, said], [200, want], route);
      }
    }, { env: `SHOW_USAGE=${showUsage}\nSKIP_PROC_SCAN=true\n` })));
  }

  check(await testAsync('the ledger of a one-account past counts as the main account\'s, also when nothing handed it over yet', () => bed(async b => {
    plant(b.h.home, [line(HOUR, 900)]);
    assert.equal((await ask(b)).accounts[0]?.tokens, 900);
  }, { env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n' })));

  check(await testAsync('the answer names accounts by id alone: no folder, no e-mail address', () => bed(async b => {
    knownAccounts();
    plant(accountStateDir(A), [line(HOUR, 100)]);
    const raw = JSON.stringify(await ask(b));
    assert.ok(!raw.includes('/') && !raw.includes('@') && !raw.includes('Ann'), raw);
  })));

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
