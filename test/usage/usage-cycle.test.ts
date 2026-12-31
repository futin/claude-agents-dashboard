/**
 * The usage fetch cycle (`refreshNow` / `fetchUsage`) against a local HTTP server. `CLAUDE_USAGE_BASE_URL` points the request at it, and
 * `setUsageCycleDeps` replaces the keychain read and the renewal spawn, so nothing here touches the real keychain, `claude`, or the network.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo, Socket } from 'node:net';

import * as usage from '../../server/lib/usage.js';
import type { TokenState } from '../../server/lib/usage.js';
import type { AutoRenewOptions } from '../../server/lib/token-refresh.js';
import { resetSettings, setSettings } from '../../server/lib/settings.js';
import { resetRecorder } from '../../server/lib/usage-history.js';
import type { UsageSample } from '../../server/lib/usage-history.js';
import { resetPaceStore } from '../../server/lib/usage-pace.js';
import type { UsageLimits } from '../../shared/types.js';

async function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A request the fake endpoint is holding; the test decides when and how it is answered. */
interface Held {
  token: string;
  res: http.ServerResponse;
}

function body(fiveHour: number): string {
  return JSON.stringify({ five_hour: { utilization: fiveHour, resets_at: null }, seven_day: { utilization: 1, resets_at: null } });
}

function reply(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

/** Rejects if `p` has not settled within `ms` — so a hang reads as a failure instead of a stuck suite. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no result within ${ms}ms`)), ms); });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
}

export async function run(): Promise<number> {
  console.log('\n=== usage.ts fetch cycle ===\n');
  let p = 0, f = 0;

  // Every request lands here; `onRequest` scripts the reply, and `waitForRequests` lets a test hold replies back.
  const held: Held[] = [];
  let onRequest: (h: Held) => void = (h) => held.push(h);
  let waiters: Array<() => void> = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    onRequest({ token: auth.replace(/^Bearer /, ''), res });
    const w = waiters; waiters = []; w.forEach((fn) => fn());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const waitForRequests = (n: number): Promise<void> => within(new Promise((resolve) => {
    const check = () => { if (held.length >= n) resolve(); else waiters.push(check); };
    check();
  }), 2000, `request ${n}`);

  const prevBase = process.env.CLAUDE_USAGE_BASE_URL;
  process.env.CLAUDE_USAGE_BASE_URL = `http://127.0.0.1:${port}`;
  // Settings resolve from the state dir: an empty dir keeps `recordUsageHistory` at its default (off), so no cycle writes a history or ledger file.
  const prevCwd = process.cwd();
  const cycleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-cycle-'));
  process.chdir(cycleDir);
  // The recording cases read the profile state through the state dir: point it here too, so they never read the repo's own.
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  process.env.DASHBOARD_STATE_DIR = cycleDir;
  resetSettings();
  const realNow = Date.now;

  // Each test starts from boot state with a token source of its own; a renewal is recorded, never spawned.
  let renewals: AutoRenewOptions[] = [];
  let reads = 0;
  const setup = (tokens: (() => TokenState)) => {
    usage.resetUsageCache();
    held.length = 0;
    onRequest = (h) => held.push(h);
    renewals = [];
    reads = 0;
    usage.setUsageCycleDeps({
      readToken: () => { reads++; return tokens(); },
      autoRenew: async (o) => { renewals.push(o); }
    });
    usage.setUsageAutoRefresh(true, 'claude');
  };

  try {
    if (await test('fetchUsage: 2xx JSON → mapped limits, with the bearer token sent', async () => {
      setup(() => ({ state: 'missing' }));
      onRequest = (h) => { held.push(h); reply(h.res, 200, body(17)); };
      const u = await within(usage.fetchUsage('tok-x'), 2000, 'fetchUsage');
      assert.strictEqual(u?.fiveHour.utilization, 17);
      assert.strictEqual(held[0].token, 'tok-x');
    })) p++; else f++;

    if (await test('fetchUsage: non-2xx → null, even when the body is a valid usage payload', async () => {
      setup(() => ({ state: 'missing' }));
      for (const status of [500, 429, 401]) {
        onRequest = (h) => reply(h.res, status, body(42));
        assert.strictEqual(await within(usage.fetchUsage('tok'), 2000, `status ${status}`), null, `status ${status}`);
      }
    })) p++; else f++;

    if (await test('fetchUsage: 2xx with a body that is not JSON → null', async () => {
      setup(() => ({ state: 'missing' }));
      onRequest = (h) => reply(h.res, 200, '<html>gateway</html>');
      assert.strictEqual(await within(usage.fetchUsage('tok'), 2000, 'fetchUsage'), null);
    })) p++; else f++;

    if (await test('fetchUsage: an endpoint that never answers times out → null', async () => {
      setup(() => ({ state: 'missing' }));
      // Held and never answered: only the request timeout can settle the promise.
      assert.strictEqual(await within(usage.fetchUsage('tok', 100), 2000, 'fetchUsage'), null);
    })) p++; else f++;

    // #862: the reply starts and never ends. The limit is the real 5 s in the cut cases, so a null within a second came from the cut, not from the limit.
    const cuts: [string, (res: http.ServerResponse) => void][] = [
      ['cut short of its content length', res => { res.writeHead(200, { 'Content-Length': 5000 }); res.write(body(5)); setTimeout(() => res.destroy(), 20); }],
      ['chunked and cut before the last chunk', res => { res.writeHead(200); res.write(body(5)); setTimeout(() => res.destroy(), 20); }],
      ['reset', res => { res.writeHead(200); res.write(body(5)); setTimeout(() => (res.socket as Socket).resetAndDestroy(), 20); }],
    ];
    for (const [what, answer] of cuts) {
      if (await test(`fetchUsage: a body that is ${what} → null at once, though what came is valid JSON`, async () => {
        setup(() => ({ state: 'missing' }));
        onRequest = (h) => answer(h.res);
        assert.strictEqual(await within(usage.fetchUsage('tok'), 1000, 'fetchUsage'), null);
      })) p++; else f++;
    }

    if (await test('fetchUsage: a body that trickles without end → null at the limit, which counts from the request', async () => {
      setup(() => ({ state: 'missing' }));
      onRequest = ({ res }) => {
        res.writeHead(200);
        const drip = setInterval(() => res.write(' '), 20);
        res.on('close', () => clearInterval(drip));
      };
      const started = realNow();
      assert.strictEqual(await within(usage.fetchUsage('tok', 200), 1500, 'fetchUsage'), null);
      assert.ok(realNow() - started >= 190, 'not before the limit');
    })) p++; else f++;

    if (await test('fetchUsage: a whole body in several pieces parses', async () => {
      setup(() => ({ state: 'missing' }));
      onRequest = ({ res }) => { const text = body(23); res.writeHead(200); res.write(text.slice(0, 10)); setTimeout(() => res.end(text.slice(10)), 30); };
      assert.strictEqual((await within(usage.fetchUsage('tok'), 2000, 'fetchUsage'))?.fiveHour.utilization, 23);
    })) p++; else f++;

    if (await test('refreshNow: overlapping cycles — the older settling last does not overwrite the newer', async () => {
      let n = 0;
      setup(() => ({ state: 'ok', token: n++ === 0 ? 'tok-old' : 'tok-new' }));
      const old = usage.refreshNow(true);
      await waitForRequests(1);
      // Past the stall window, the gate abandons the old cycle and lets a new one start.
      const start = realNow();
      Date.now = () => start + 50_000;
      const fresh = usage.refreshNow(true);
      await waitForRequests(2);
      const byToken = (t: string) => held.find((h) => h.token === t)!;
      reply(byToken('tok-new').res, 200, body(10));
      await within(fresh, 2000, 'new cycle');
      reply(byToken('tok-old').res, 200, body(99));
      await within(old, 2000, 'old cycle');
      const state = usage.plainCycle.state();
      assert.strictEqual(state.status, 'ok');
      assert.strictEqual(state.usage?.fiveHour.utilization, 10, 'the abandoned cycle must not write the cache');
    })) p++; else f++;
    Date.now = realNow;

    if (await test('refreshNow: a cycle that settles synchronously is released, so the next one starts', async () => {
      setup(() => ({ state: 'missing' }));
      await within(usage.refreshNow(true), 2000, 'first cycle');
      assert.strictEqual(reads, 1);
      await within(usage.refreshNow(true), 2000, 'second cycle');
      assert.strictEqual(reads, 2, 'a settled cycle left pinned as in-flight blocks the next one');
      assert.strictEqual(usage.plainCycle.state().status, 'unavailable');
    })) p++; else f++;

    if (await test('refreshNow: an expired token reports token-expired and asks for one renewal', async () => {
      setup(() => ({ state: 'expired' }));
      await within(usage.refreshNow(true), 2000, 'cycle');
      assert.strictEqual(usage.plainCycle.state().status, 'token-expired');
      assert.strictEqual(renewals.length, 1);
      assert.strictEqual(held.length, 0, 'no request goes out without a usable token');
    })) p++; else f++;

    // The real `readToken` is async (spec 2026-11-14-poll-path-probes A2); the cycle awaits whatever its source answers.
    if (await test('refreshNow: an async token source — ok fetches with its token, expired reports token-expired and renews once', async () => {
      usage.resetUsageCache();
      held.length = 0;
      renewals = [];
      onRequest = (h) => { held.push(h); reply(h.res, 200, body(7)); };
      usage.setUsageCycleDeps({ readToken: async () => ({ state: 'ok', token: 'tok-async' }), autoRenew: async (o) => { renewals.push(o); } });
      await within(usage.refreshNow(true), 2000, 'ok cycle');
      assert.strictEqual(held[0]?.token, 'tok-async');
      assert.strictEqual(usage.plainCycle.state().status, 'ok');

      usage.resetUsageCache();
      held.length = 0;
      usage.setUsageCycleDeps({ readToken: async () => ({ state: 'expired' }), autoRenew: async (o) => { renewals.push(o); } });
      await within(usage.refreshNow(true), 2000, 'expired cycle');
      assert.strictEqual(usage.plainCycle.state().status, 'token-expired');
      assert.strictEqual(renewals.length, 1);
      assert.strictEqual(held.length, 0);
      assert.strictEqual(await renewals[0].probe(), false, 'the renewal probe awaits the async source');
    })) p++; else f++;

    if (await test('refreshNow: the renewal gets the command the server was set up with', async () => {
      setup(() => ({ state: 'expired' }));
      usage.setUsageAutoRefresh(true, '/opt/claude');
      await within(usage.refreshNow(true), 2000, 'expired cycle');
      assert.deepStrictEqual(renewals.map(r => r.command), ['/opt/claude']);
    })) p++; else f++;

    if (await test('refreshNow: no renewal for a valid, missing or signed-out token, nor with auto-refresh off', async () => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      onRequest = (h) => reply(h.res, 200, body(5));
      await within(usage.refreshNow(true), 2000, 'ok cycle');
      assert.strictEqual(usage.plainCycle.state().status, 'ok');
      assert.strictEqual(renewals.length, 0, 'valid token');

      for (const state of ['missing', 'signed-out'] as const) {
        setup(() => ({ state }));
        await within(usage.refreshNow(true), 2000, `${state} cycle`);
        assert.strictEqual(renewals.length, 0, state);
      }

      setup(() => ({ state: 'expired' }));
      usage.setUsageAutoRefresh(false, 'claude');
      await within(usage.refreshNow(true), 2000, 'expired cycle, auto-refresh off');
      assert.strictEqual(renewals.length, 0, 'auto-refresh off');
    })) p++; else f++;

    if (await test('refreshNow: a non-2xx reply leaves the cache empty and unavailable', async () => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      onRequest = (h) => reply(h.res, 503, body(42));
      await within(usage.refreshNow(true), 2000, 'cycle');
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'unavailable', readAtMs: null });
    })) p++; else f++;

    // #521: one failed fetch used to blank the bars for a whole CACHE_TTL_MS though a minute-old reading was in hand.
    if (await test('refreshNow: 200 then 429 → the last good reading is kept, status ok', async () => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      onRequest = (h) => reply(h.res, 200, body(30));
      await within(usage.refreshNow(true), 2000, 'good cycle');
      onRequest = (h) => reply(h.res, 429, '{}');
      await within(usage.refreshNow(true), 2000, 'failed cycle');
      const state = usage.plainCycle.state();
      assert.strictEqual(state.status, 'ok');
      assert.strictEqual(state.usage?.fiveHour.utilization, 30);
    })) p++; else f++;

    if (await test('refreshNow: 200, then 429 past STALE_MAX_MS → unavailable', async () => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      onRequest = (h) => reply(h.res, 200, body(30));
      await within(usage.refreshNow(true), 2000, 'good cycle');
      const start = realNow();
      Date.now = () => start + usage.STALE_MAX_MS + 1000;
      onRequest = (h) => reply(h.res, 429, '{}');
      await within(usage.refreshNow(true), 2000, 'failed cycle');
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'unavailable', readAtMs: null });
    })) p++; else f++;
    Date.now = realNow;

    // #861: the limit used to be asked only when a fetch had failed, so the first look after hours without one got the old number as `ok`.
    const goodAt = async (t0: number): Promise<void> => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      onRequest = (h) => reply(h.res, 200, body(30));
      Date.now = () => t0;
      await within(usage.refreshNow(true), 2000, 'good cycle');
      onRequest = (h) => held.push(h);
    };

    if (await test('state: a good reading exactly STALE_MAX_MS old is still served, status ok', async () => {
      const t0 = realNow();
      await goodAt(t0);
      Date.now = () => t0 + usage.STALE_MAX_MS;
      const state = usage.plainCycle.state();
      assert.strictEqual(state.status, 'ok');
      assert.strictEqual(state.usage?.fiveHour.utilization, 30);
      await waitForRequests(1);
      reply(held[0].res, 200, body(31));
      await within(usage.refreshNow(), 2000, 'background cycle');
    })) p++; else f++;
    Date.now = realNow;

    if (await test('state: 1 ms past STALE_MAX_MS → unavailable, one request started, and its answer is served next', async () => {
      const t0 = realNow();
      await goodAt(t0);
      Date.now = () => t0 + usage.STALE_MAX_MS + 1;
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'unavailable', readAtMs: null });
      await waitForRequests(1);
      assert.strictEqual(held.length, 1);
      const refreshed = usage.refreshNow();
      reply(held[0].res, 200, body(44));
      await within(refreshed, 2000, 'background cycle');
      const state = usage.plainCycle.state();
      assert.strictEqual(state.status, 'ok');
      assert.strictEqual(state.usage?.fiveHour.utilization, 44);
    })) p++; else f++;
    Date.now = realNow;

    if (await test('state: the age is the reading\'s, not the last cycle\'s — a failed cycle in between does not make it younger', async () => {
      const t0 = realNow();
      await goodAt(t0);
      onRequest = (h) => reply(h.res, 503, '{}');
      Date.now = () => t0 + usage.STALE_MAX_MS / 2;
      await within(usage.refreshNow(true), 2000, 'failed cycle');
      assert.strictEqual(usage.plainCycle.state().status, 'ok', 'kept while young enough');
      Date.now = () => t0 + usage.STALE_MAX_MS + 1;
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'unavailable', readAtMs: null });
      await within(usage.refreshNow(), 2000, 'background cycle');
    })) p++; else f++;
    Date.now = realNow;

    if (await test('state: a request that never answers does not keep the old reading past STALE_MAX_MS', async () => {
      const t0 = realNow();
      await goodAt(t0);
      const hung = usage.refreshNow(true);
      await waitForRequests(1);
      Date.now = () => t0 + usage.STALE_MAX_MS;
      assert.strictEqual(usage.plainCycle.state().status, 'ok', 'young enough, whatever the request does');
      Date.now = () => t0 + usage.STALE_MAX_MS + 1;
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'unavailable', readAtMs: null });
      await waitForRequests(2);
      const second = usage.refreshNow();
      held.forEach((h) => reply(h.res, 503, '{}'));
      await within(Promise.all([hung, second]), 2000, 'both cycles');
    })) p++; else f++;
    Date.now = realNow;

    if (await test('refreshNow: an expired token after a good reading blanks at once → token-expired', async () => {
      let state: TokenState = { state: 'ok', token: 'tok' };
      setup(() => state);
      onRequest = (h) => reply(h.res, 200, body(30));
      await within(usage.refreshNow(true), 2000, 'good cycle');
      state = { state: 'expired' };
      await within(usage.refreshNow(true), 2000, 'expired cycle');
      assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status: 'token-expired', readAtMs: null });
    })) p++; else f++;

    // #1015: a keychain that could not be asked is a miss, not a login that is gone.
    const goodThen = async (t0: number, later: TokenState): Promise<void> => {
      let state: TokenState = { state: 'ok', token: 'tok' };
      setup(() => state);
      onRequest = (h) => reply(h.res, 200, body(30));
      Date.now = () => t0;
      await within(usage.refreshNow(true), 2000, 'good cycle');
      onRequest = (h) => held.push(h);
      state = later;
    };

    if (await test('refreshNow: unread credentials after a good reading → it is kept, status ok, no request and no renewal', async () => {
      const t0 = realNow();
      await goodThen(t0, { state: 'unread', otherwise: { state: 'expired' } });
      Date.now = () => t0 + usage.STALE_MAX_MS;
      await within(usage.refreshNow(true), 2000, 'unread cycle');
      assert.strictEqual(reads, 2);
      const state = usage.plainCycle.state();
      assert.strictEqual(state.status, 'ok');
      assert.strictEqual(state.usage?.fiveHour.utilization, 30);
      assert.strictEqual(state.readAtMs, t0, 'a kept reading does not get younger');
      assert.strictEqual(held.length, 0);
      assert.strictEqual(renewals.length, 0);
    })) p++; else f++;
    Date.now = realNow;

    if (await test('refreshNow: unread credentials past STALE_MAX_MS → what the other stores said, renewal included', async () => {
      for (const [otherwise, status, renewed] of [['missing', 'unavailable', 0], ['signed-out', 'signed-out', 0], ['expired', 'token-expired', 1]] as const) {
        const t0 = realNow();
        await goodThen(t0, { state: 'unread', otherwise: { state: otherwise } });
        // A kept cycle on the way: the limit counts from the last real reading, not from this.
        Date.now = () => t0 + usage.STALE_MAX_MS / 2;
        await within(usage.refreshNow(true), 2000, 'unread cycle, young reading');
        Date.now = () => t0 + usage.STALE_MAX_MS + 60_000;
        await within(usage.refreshNow(true), 2000, 'unread cycle, old reading');
        assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status, readAtMs: null }, otherwise);
        assert.strictEqual(renewals.length, renewed, otherwise);
        assert.strictEqual(held.length, 0, otherwise);
      }
    })) p++; else f++;
    Date.now = realNow;

    if (await test('refreshNow: unread credentials at boot → what the other stores said, renewal included', async () => {
      for (const [otherwise, status, renewed] of [['missing', 'unavailable', 0], ['signed-out', 'signed-out', 0], ['expired', 'token-expired', 1]] as const) {
        setup(() => ({ state: 'unread', otherwise: { state: otherwise } }));
        await within(usage.refreshNow(true), 2000, `unread cycle, otherwise ${otherwise}`);
        assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status, readAtMs: null }, otherwise);
        assert.strictEqual(renewals.length, renewed, otherwise);
      }
    })) p++; else f++;

    if (await test('refreshNow: a missing or signed-out token after a good reading still blanks at once', async () => {
      for (const [state, status] of [['missing', 'unavailable'], ['signed-out', 'signed-out']] as const) {
        await goodThen(realNow(), { state });
        await within(usage.refreshNow(true), 2000, `${state} cycle`);
        assert.deepStrictEqual(usage.plainCycle.state(), { usage: null, status, readAtMs: null });
      }
    })) p++; else f++;
    Date.now = realNow;

    // The recording branch (#568). Every recorder is swapped for a spy, so these cases see what the branch fed each one and write no history or ledger file.
    interface Fed { ticks: UsageSample[]; readings: (UsageLimits | null)[]; resets: number; profiles: unknown[]; }
    const recordingSetup = (recording: boolean): Fed => {
      setup(() => ({ state: 'ok', token: 'tok' }));
      assert.ok(setSettings({ recordUsageHistory: recording }), 'the settings patch must apply');
      const fed: Fed = { ticks: [], readings: [], resets: 0, profiles: [] };
      usage.setUsageCycleDeps({
        readToken: () => ({ state: 'ok', token: 'tok' }),
        autoRenew: async () => { /* never spawned */ },
        recordTick: (s) => { fed.ticks.push(s); },
        onUsageReading: (l) => { fed.readings.push(l); },
        resetLedgerRecorder: () => { fed.resets++; },
        setForecastProfile: (p) => { fed.profiles.push(p); }
      });
      return fed;
    };

    if (await test('recording on: a reading with no weekly utilization → the sample carries no `week`; with one, it does', async () => {
      const fed = recordingSetup(true);
      onRequest = (h) => reply(h.res, 200, JSON.stringify({ five_hour: { utilization: 12, resets_at: null }, seven_day: { utilization: null, resets_at: null } }));
      await within(usage.refreshNow(true), 2000, 'cycle without weekly');
      onRequest = (h) => reply(h.res, 200, JSON.stringify({ five_hour: { utilization: 14, resets_at: null }, seven_day: { utilization: 3, resets_at: null } }));
      await within(usage.refreshNow(true), 2000, 'cycle with weekly');
      assert.strictEqual(fed.ticks.length, 2);
      assert.strictEqual(fed.ticks[0].utilization, 12);
      assert.ok(!('week' in fed.ticks[0]), 'a window the endpoint did not report is not a window at 0%');
      assert.deepStrictEqual(fed.ticks[1].week, { utilization: 3, resetsAt: null });
    })) p++; else f++;

    if (await test('recording on: a failed fetch records no sample, but the alert detector still runs', async () => {
      const fed = recordingSetup(true);
      onRequest = (h) => reply(h.res, 503, '{}');
      await within(usage.refreshNow(true), 2000, 'failed cycle');
      assert.strictEqual(fed.ticks.length, 0, 'no reading, no sample');
      assert.deepStrictEqual(fed.readings, [null], 'the detector must see the failed fetch as "no reading"');
      assert.strictEqual(fed.profiles.length, 1);
      assert.notStrictEqual(fed.profiles[0], null, 'recording on pushes a derived profile');
    })) p++; else f++;

    if (await test('recording on: the ledger recorder is never reset, on a good cycle or a failed one', async () => {
      const fed = recordingSetup(true);
      onRequest = (h) => reply(h.res, 200, body(20));
      await within(usage.refreshNow(true), 2000, 'good cycle');
      onRequest = (h) => reply(h.res, 503, '{}');
      await within(usage.refreshNow(true), 2000, 'failed cycle');
      assert.strictEqual(fed.readings.length, 2, 'both cycles reached the recording branch');
      assert.strictEqual(fed.resets, 0, 'a reset here would lose every minute of the ledger');
    })) p++; else f++;

    if (await test('recording off: the forecast profile is cleared and no recorder runs', async () => {
      const fed = recordingSetup(false);
      onRequest = (h) => reply(h.res, 200, body(20));
      await within(usage.refreshNow(true), 2000, 'cycle');
      assert.deepStrictEqual(fed.profiles, [null]);
      assert.strictEqual(fed.ticks.length, 0);
      assert.strictEqual(fed.readings.length, 0);
    })) p++; else f++;

    if (await test('recording off: every cycle resets the ledger recorder once (#808)', async () => {
      const fed = recordingSetup(false);
      onRequest = (h) => reply(h.res, 200, body(20));
      await within(usage.refreshNow(true), 2000, 'first cycle');
      assert.strictEqual(fed.resets, 1);
      await within(usage.refreshNow(true), 2000, 'second cycle');
      assert.strictEqual(fed.resets, 2);
    })) p++; else f++;
  } finally {
    Date.now = realNow;
    resetRecorder();
    usage.setUsageCycleDeps(null);
    usage.setUsageAutoRefresh(true, 'claude');
    usage.resetUsageCache();
    resetPaceStore();
    resetSettings();
    process.chdir(prevCwd);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    if (prevBase === undefined) delete process.env.CLAUDE_USAGE_BASE_URL;
    else process.env.CLAUDE_USAGE_BASE_URL = prevBase;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
