/**
 * `toBool` (server/lib/config.ts) — every boolean `.env` key goes through it, so a dropped spelling silently turns a user's `REMOTE_ANSWER=off` back on.
 * Each unrecognised value is checked against both fallbacks, so a "default to true" bug cannot pass.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, toBool } from '../../server/lib/config.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== toBool (boolean .env spellings) ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const show = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : String(v));

  for (const s of ['false', '0', 'no', 'off']) tally(test(`${show(s)} → false (fallback true)`, () => assert.strictEqual(toBool(s, true), false)));
  for (const s of ['true', '1', 'yes', 'on']) tally(test(`${show(s)} → true (fallback false)`, () => assert.strictEqual(toBool(s, false), true)));

  for (const [s, want] of [['OFF', false], ['No', false], [' false ', false], ['YES', true], ['On', true]] as const) {
    tally(test(`${show(s)} → ${want} regardless of case and surrounding space`, () => assert.strictEqual(toBool(s, !want), want)));
  }

  for (const s of ['maybe', '2', 'enabled', '', undefined, null]) {
    tally(test(`${show(s)} → the fallback, either way`, () => {
      assert.strictEqual(toBool(s, true), true);
      assert.strictEqual(toBool(s, false), false);
    }));
  }

  tally(test('non-string 1 → true and 0 → false (through String(value))', () => {
    assert.strictEqual(toBool(1, false), true);
    assert.strictEqual(toBool(0, true), false);
  }));

  // End to end: both keys default to true, and loadConfig prefers process.env over the file, so both are cleared for the case.
  tally(test('loadConfig: REMOTE_ANSWER=off and SHOW_USAGE=no in .env turn both off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tobool-'));
    const saved = { REMOTE_ANSWER: process.env.REMOTE_ANSWER, SHOW_USAGE: process.env.SHOW_USAGE };
    delete process.env.REMOTE_ANSWER;
    delete process.env.SHOW_USAGE;
    try {
      const envPath = path.join(dir, '.env');
      fs.writeFileSync(envPath, 'REMOTE_ANSWER=off\nSHOW_USAGE=no\n');
      const cfg = loadConfig({ envPath });
      assert.strictEqual(cfg.remoteAnswer, false, 'remoteAnswer');
      assert.strictEqual(cfg.showUsage, false, 'showUsage');
      const defaults = loadConfig({ envPath: path.join(dir, 'absent.env') });
      assert.strictEqual(defaults.remoteAnswer, true, 'remoteAnswer defaults to true, so the file is what turned it off');
      assert.strictEqual(defaults.showUsage, true, 'showUsage defaults to true, so the file is what turned it off');
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
