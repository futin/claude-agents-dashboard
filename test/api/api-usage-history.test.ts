/**
 * `GET /api/usage/history` — `serveUsageHistory` driven with a fake response, a fixture log directory and a fixed clock.
 *
 * Every case runs with DASHBOARD_STATE_DIR (and the cwd) on a tmpdir and settings reset, because `settings.ts` resolves its file from the state dir and
 * caches it — the developer's own `.dashboard-settings.json` must never decide whether a case passes.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';

import { serveUsageHistory } from '../../server/api.js';
import type { Config } from '../../server/lib/config.js';
import { HISTORY_FILE } from '../../server/lib/usage-history.js';
import { resetSettings, setSettings } from '../../server/lib/settings.js';
import type { UsageHistoryResponse } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-01T12:00:00.000Z');

interface Reply { status: number; raw: string; body: UsageHistoryResponse }

/** `failFirst`: the first `writeHead` throws. It reaches the route's own `catch` with a log that reads fine. */
function call(query: string, dir: string, failFirst = false, showUsage = true): Reply {
  let status = 0;
  let raw = '';
  let failing = failFirst;
  const res = {
    writeHead(code: number) {
      if (failing) { failing = false; throw new Error('the first writeHead fails'); }
      status = code;
      return res;
    },
    end(chunk: string) { raw = chunk; }
  } as unknown as ServerResponse;
  serveUsageHistory({ showUsage } as Config, res, new URLSearchParams(query), dir, NOW);
  return { status, raw, body: JSON.parse(raw) as UsageHistoryResponse };
}

/** A log whose readings are 11 and 10 days old, then one at each of `more`. */
function writeOldLog(dir: string, ...more: number[]): void {
  const line = (t: number): string => JSON.stringify({ t, utilization: 30, resetsAt: new Date(t + 3_600_000).toISOString() });
  fs.writeFileSync(path.join(dir, HISTORY_FILE), [NOW - 11 * DAY, NOW - 10 * DAY, ...more].map(line).join('\n') + '\n', 'utf8');
}

/** A log of one 5-hour window with a weekly reading, an hour of one-minute samples ending at NOW. */
function writeLog(dir: string): void {
  const lines: string[] = [];
  for (let i = 0; i <= 60; i++) {
    lines.push(JSON.stringify({
      t: NOW - (60 - i) * 60_000,
      utilization: i / 2,
      resetsAt: '2026-10-01T15:00:00.000Z',
      week: { utilization: 20, resetsAt: '2026-10-04T06:00:00.000Z' }
    }));
  }
  fs.writeFileSync(path.join(dir, HISTORY_FILE), lines.join('\n') + '\n', 'utf8');
}

export function run(): number {
  console.log('\napi-usage-history');
  let p = 0, f = 0;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-usage-history-'));
  const prevCwd = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  process.chdir(tmp);
  process.env.DASHBOARD_STATE_DIR = tmp;
  resetSettings();
  const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
  const logged = fs.mkdtempSync(path.join(tmp, 'logged-'));
  writeLog(logged);
  const old = fs.mkdtempSync(path.join(tmp, 'old-'));
  writeOldLog(old);

  try {
    if (test('days: digits only, clamped to [1, 365], anything else is 7', () => {
      const cases: Array<[string, number]> = [['', 7], ['days=30', 30], ['days=0', 1], ['days=999', 365], ['days=abc', 7], ['days=2.5', 7], ['days=-3', 7]];
      for (const [query, days] of cases) assert.strictEqual(call(query, empty).body.days, days, query || '(absent)');
    })) p++; else f++;

    if (test('with a log: 200, sinceT is nowT less the range, and no path or file name leaks', () => {
      const reply = call('days=30', logged);
      assert.strictEqual(reply.status, 200);
      assert.strictEqual(reply.body.nowT, NOW);
      assert.strictEqual(reply.body.sinceT, reply.body.nowT - 30 * DAY);
      assert.strictEqual(reply.body.fiveHour.length, 1);
      assert.strictEqual(reply.body.weekly.length, 1);
      assert.ok(!reply.raw.includes(logged), 'the fixture directory must not appear in the body');
      assert.ok(!reply.raw.includes('.usage-history'), 'the log file name must not appear in the body');
    })) p++; else f++;

    if (test('no log file: 200, empty series, one gap over the range, no error key', () => {
      const reply = call('', empty);
      assert.strictEqual(reply.status, 200);
      assert.deepStrictEqual(reply.body.fiveHour, []);
      assert.deepStrictEqual(reply.body.weekly, []);
      assert.deepStrictEqual(reply.body.gaps, [{ fromT: reply.body.sinceT, toT: reply.body.nowT }]);
      assert.ok(!('error' in reply.body));
    })) p++; else f++;

    if (test('lastT present: the range is empty and the log holds an older reading — the newest one', () => {
      const { body } = call('days=7', old);
      assert.deepStrictEqual([body.fiveHour, body.weekly], [[], []]);
      assert.strictEqual(body.lastT, NOW - 10 * DAY);
    })) p++; else f++;

    if (test('lastT absent: the range holds a reading, there is no log, or the body is the error one', () => {
      assert.ok(!('lastT' in call('days=30', old).body), 'the readings themselves say it');
      assert.ok(!('lastT' in call('days=7', empty).body), 'nothing was ever recorded');
      assert.ok(!('lastT' in call('days=7', old, true).body), 'a failed read knows nothing');
    })) p++; else f++;

    if (test('lastT with a last line stamped in the future (clock set back): still the newest reading before the range', () => {
      const ahead = fs.mkdtempSync(path.join(tmp, 'ahead-'));
      writeOldLog(ahead, NOW + DAY);
      const { body } = call('days=7', ahead);
      assert.deepStrictEqual([body.fiveHour, body.weekly, body.lastT], [[], [], NOW - 10 * DAY]);
    })) p++; else f++;

    if (test('a log that cannot be read: the error body, never an empty history that reads as nothing recorded', () => {
      setSettings({ recordUsageHistory: false });
      const real = fs.openSync;
      (fs as { openSync: unknown }).openSync = (...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]) === path.join(old, HISTORY_FILE)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return real(...args);
      };
      try {
        const { status, body } = call('days=7', old);
        assert.deepStrictEqual([status, body.error, body.fiveHour, body.weekly, 'lastT' in body], [200, true, [], [], false]);
      } finally {
        (fs as { openSync: unknown }).openSync = real;
      }
    })) p++; else f++;

    if (test('recording switched off: the history is still served, recording false', () => {
      setSettings({ recordUsageHistory: false });
      const reply = call('days=1', logged);
      assert.strictEqual(reply.body.recording, false);
      assert.strictEqual(reply.body.fiveHour.length, 1);
      assert.strictEqual(reply.body.weekly.length, 1);
    })) p++; else f++;

    if (test('recording switched on: recording true with a log and without one, and no error key', () => {
      assert.ok(setSettings({ recordUsageHistory: true }));
      for (const dir of [logged, empty]) {
        const { body } = call('', dir);
        assert.strictEqual(body.recording, true);
        assert.ok(!('error' in body) && !('usageOff' in body));
      }
    })) p++; else f++;

    if (test('usage turned off with the setting on: the history is still served, recording false and usageOff true (#951)', () => {
      assert.ok(setSettings({ recordUsageHistory: true }));
      const { body } = call('days=1', logged, false, false);
      assert.deepStrictEqual([body.recording, body.usageOff, body.fiveHour.length, body.weekly.length], [false, true, 1, 1]);
      assert.ok(!('error' in body));
    })) p++; else f++;

    if (test('a failure on the way out: 200 with the empty history, recording false and error true, whatever the setting', () => {
      assert.ok(setSettings({ recordUsageHistory: true }));
      const reply = call('', logged, true);
      assert.strictEqual(reply.status, 200);
      assert.deepStrictEqual(reply.body, {
        recording: false, days: 7, sinceT: NOW - 7 * DAY, nowT: NOW, bucketMs: 60_000, fiveHour: [], weekly: [],
        gaps: [{ fromT: NOW - 7 * DAY, toT: NOW }], error: true
      });
    })) p++; else f++;
  } finally {
    process.chdir(prevCwd);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}
