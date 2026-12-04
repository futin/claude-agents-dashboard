/**
 * `scripts/stop-failure-hook.sh` — the `StopFailure` hook (#735): one `POST /api/notify/event` carrying `failure`, the CLI's `error` enum filtered to
 * `[a-z_]`, and nothing of `last_assistant_message` or `error_details` (the CLI's error text, API host included). The exits it shares with
 * `stop-notify-hook.sh` — `CLAUDECODE`, the token-renewal turn, a routine step — and the two markers it deliberately does NOT exempt (`BM_ORCH_RUN`,
 * `CLAUDE_DASHBOARD_ONESHOT`, which still push "finished" and so push "failed" too) are each paired with the case that proves the other side.
 *
 * Driven the way the CLI drives it — one payload on stdin — against an in-process fake dashboard that records every request's raw text. Async `spawn`,
 * never `spawnSync`: the fake answers from this process's own event loop, which a sync child would block.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { failMissingTools, missingTools } from '../hook-tools.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(REPO, 'scripts', 'stop-failure-hook.sh');
const SID = '5f0e8a52-3c1d-4b7a-9e2f-6a1b2c3d4e5f';

interface Recorded { path: string; raw: string; headers: string; }

/** A fake dashboard that records every request — path, raw body and the raw header block — and answers `{}`. */
async function fakeDashboard(): Promise<{ url: string; reqs: Recorded[]; close: () => Promise<void> }> {
  const reqs: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      reqs.push({ path: req.url ?? '', raw, headers: req.rawHeaders.join('\n') });
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, reqs, close: () => new Promise(resolve => server.close(() => resolve())) };
}

/** Run the hook once with `payload` on stdin. Every marker it reads is cleared first, then `env` is laid on top. */
async function runHook(url: string, home: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; ms: number }> {
  const full: NodeJS.ProcessEnv = { ...process.env, CLAUDECODE: '1', CLAUDE_DASHBOARD_URL: url, HOME: home };
  for (const k of ['BM_ORCH_RUN', 'CLAUDE_DASHBOARD_ONESHOT', 'CLAUDE_DASHBOARD_REFRESH', 'CLAUDE_DASHBOARD_ROUTINE', 'CLAUDE_DASHBOARD_SCHEDULE',
    'CLAUDE_CONFIG_DIR']) delete full[k];
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete full[k]; else full[k] = v; }
  const start = Date.now();
  const child = spawn('bash', [HOOK], { env: full, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(JSON.stringify(payload));
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  return { code, ms: Date.now() - start };
}

const PAYLOAD = {
  session_id: SID, hook_event_name: 'StopFailure', error: 'rate_limit', error_details: 'upstream secret-host 429',
  last_assistant_message: 'API Error: secret-host'
};

async function ok(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export async function run(): Promise<number> {
  console.log('\n=== stop-failure-hook.sh: the failed-turn push ===\n');
  let p = 0, f = 0;

  const missing = missingTools(['jq', 'curl']);
  if (missing.length > 0) return failMissingTools(missing, 'the hook exits before posting without them');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-failure-home-'));
  const tally = (passed: boolean) => { if (passed) p++; else f++; };
  /** One case against a fresh fake dashboard. */
  const withDash = (fn: (dash: Awaited<ReturnType<typeof fakeDashboard>>) => Promise<void>) => async () => {
    const dash = await fakeDashboard();
    try { await fn(dash); } finally { await dash.close(); }
  };
  try {
    tally(await ok('posts exactly {sessionId, event: stop, failure} once, and no error text (secret-host) leaves the machine', withDash(async dash => {
      const r = await runHook(dash.url, home, PAYLOAD);
      assert.strictEqual(r.code, 0);
      assert.strictEqual(dash.reqs.length, 1, 'one request, no health probe');
      assert.strictEqual(dash.reqs[0].path, '/api/notify/event');
      assert.strictEqual(dash.reqs[0].raw, JSON.stringify({ sessionId: SID, event: 'stop', failure: 'rate_limit' }));
      assert.ok(!dash.reqs[0].raw.includes('secret-host') && !dash.reqs[0].headers.includes('secret-host'));
    })));

    tally(await ok('a missing error is failure "unknown"; only [a-z_] of a hostile one survives', withDash(async dash => {
      const { error: _drop, ...noError } = PAYLOAD;
      await runHook(dash.url, home, noError);
      await runHook(dash.url, home, { ...PAYLOAD, error: 'rate_limit; rm -rf /' });
      await runHook(dash.url, home, { ...PAYLOAD, error: 'RATE-LIMIT 42' });
      assert.deepStrictEqual(dash.reqs.map(r => JSON.parse(r.raw).failure), ['unknown', 'rate_limitrmrf', 'unknown']);
    })));

    for (const [why, env] of [
      ['CLAUDECODE unset', { CLAUDECODE: undefined }],
      ['the token-renewal turn (CLAUDE_DASHBOARD_REFRESH=1)', { CLAUDE_DASHBOARD_REFRESH: '1' }],
      ['a routine step (CLAUDE_DASHBOARD_ROUTINE=x)', { CLAUDE_DASHBOARD_ROUTINE: 'x' }],
      ['a pre-Routines schedule step (CLAUDE_DASHBOARD_SCHEDULE=x)', { CLAUDE_DASHBOARD_SCHEDULE: 'x' }]
    ] as Array<[string, NodeJS.ProcessEnv]>) {
      tally(await ok(`${why}: no POST, exit 0`, withDash(async dash => {
        const r = await runHook(dash.url, home, PAYLOAD, env);
        assert.strictEqual(r.code, 0);
        assert.strictEqual(dash.reqs.length, 0);
      })));
    }

    for (const [why, env] of [
      ['an orchestrator-run session (BM_ORCH_RUN=run-1)', { BM_ORCH_RUN: 'run-1' }],
      ['a one-shot session (CLAUDE_DASHBOARD_ONESHOT=1)', { CLAUDE_DASHBOARD_ONESHOT: '1' }]
    ] as Array<[string, NodeJS.ProcessEnv]>) {
      tally(await ok(`${why} is not exempt: one POST`, withDash(async dash => {
        const r = await runHook(dash.url, home, PAYLOAD, env);
        assert.strictEqual(r.code, 0);
        assert.strictEqual(dash.reqs.filter(x => x.path === '/api/notify/event').length, 1);
      })));
    }

    tally(await ok('an empty session_id: no POST, exit 0', withDash(async dash => {
      const r = await runHook(dash.url, home, { ...PAYLOAD, session_id: '' });
      assert.strictEqual(r.code, 0);
      assert.strictEqual(dash.reqs.length, 0);
    })));

    tally(await ok('dashboard unreachable (closed port): exit 0 within 5 s', async () => {
      const dash = await fakeDashboard();
      const url = dash.url;
      await dash.close();
      const r = await runHook(url, home, PAYLOAD);
      assert.strictEqual(r.code, 0);
      assert.ok(r.ms < 5000, `took ${r.ms} ms`);
    }));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(f => process.exit(f > 0 ? 1 : 0));
