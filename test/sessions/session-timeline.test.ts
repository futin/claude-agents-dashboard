/**
 * The session detail panel's timeline maths (`client/src/lib/sessionDetail.ts`): the shared range, each agent's bar and its metrics line. The server's
 * `buildSessionDetail` is a different module, covered by `session-detail.test.ts`.
 */
import assert from 'node:assert';

import type { AgentJob } from '../../shared/types.js';
import { fmtDuration, fmtTok } from '../../client/src/lib/format.js';
import { agentBar, agentMeta, timeRange } from '../../client/src/lib/sessionDetail.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const T0 = Date.parse('2026-11-28T10:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

function agent(over: Partial<AgentJob> = {}): AgentJob {
  return { id: 'a', type: 'general-purpose', description: 'd', status: 'done', startedAt: null, endedAt: null, durationMs: null, tokens: null, agentId: null, toolUses: null, ...over };
}

export function run(): number {
  console.log('\n=== sessionDetail.ts timeline ===\n');
  let p = 0, f = 0;

  const first = agent({ id: '1', startedAt: iso(0), endedAt: iso(10_000) });
  const second = agent({ id: '2', status: 'running', startedAt: iso(5_000) });
  const now = T0 + 20_000;

  if (test('timeRange and agentBar: no agent with a parseable startedAt → no range, no bar', () => {
    const none = [agent(), agent({ startedAt: 'garbage' })];
    assert.strictEqual(timeRange(none, now), null);
    assert.strictEqual(agentBar(none[1], timeRange(none, now), now), null);
  })) p++; else f++;

  if (test('timeRange: earliest start to latest end, a running agent ending now', () => {
    assert.deepStrictEqual(timeRange([first, second], now), { min: T0, span: 20_000 });
  })) p++; else f++;

  if (test('timeRange: a span under 1s floors at 1000', () => {
    assert.deepStrictEqual(timeRange([agent({ startedAt: iso(0), endedAt: iso(200) })], now), { min: T0, span: 1000 });
  })) p++; else f++;

  if (test('agentBar: the running agent from 5s to now on a 20s span sits at 25% for 75%', () => {
    assert.deepStrictEqual(agentBar(second, timeRange([first, second], now), now), { left: 25, width: 75 });
  })) p++; else f++;

  if (test('agentMeta: a done agent reads tokens · tools · its duration', () => {
    assert.strictEqual(agentMeta(agent({ tokens: 1500, toolUses: 3, durationMs: 65_000 }), now), fmtTok(1500) + ' tok · 3 tools · ' + fmtDuration(65_000));
  })) p++; else f++;

  if (test('agentMeta: a running agent counts now - start; with no startedAt it has no duration part', () => {
    assert.strictEqual(agentMeta(second, now), fmtDuration(15_000));
    assert.strictEqual(agentMeta(agent({ status: 'running', tokens: 1500 }), now), fmtTok(1500) + ' tok');
  })) p++; else f++;

  if (test('agentMeta: no tokens and no tools gives only the duration', () => {
    assert.strictEqual(agentMeta(agent({ durationMs: 65_000 }), now), fmtDuration(65_000));
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
