/**
 * #643 Part E — the one launch ↔ subagent-transcript pairing rule (`claimTranscript`, `settleSubagentSpend`, server/lib/subagent-usage.ts) that
 * `analyze.ts`, `session-spend.ts` and kaizen share. Pure functions, so plain objects stand in for the transcripts; the analyze ↔ kaizen parity cases
 * in test/analytics/analyze.test.ts prove both callers took it without drift.
 */
import assert from 'node:assert';

import { claimTranscript, emptyTotals, settleSubagentSpend, type SubagentFileUsage } from '../../server/lib/subagent-usage.js';
import type { AgentJob } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A launch row; `done` with no harness figure unless overridden. */
function job(over: Partial<AgentJob> & { id: string }): AgentJob {
  return {
    type: 'Explore', description: '', status: 'done', startedAt: null, endedAt: null, durationMs: null, tokens: null, agentId: null, ...over,
  } as AgentJob;
}

/** A transcript whose four classes sum to `combined` (all input, for simplicity). */
function file(agentId: string, combined: number, toolUseId: string | null = null): SubagentFileUsage {
  return { agentId, toolUseId, usage: { ...emptyTotals(), input: combined, combined, billableApprox: combined } };
}

export function run(): number {
  console.log('\n=== subagent pairing (subagent-usage.ts, #643) ===\n');
  let p = 0, f = 0;

  const byA = new Map([['a1', 'file-a1'], ['a2', 'file-a2']]);
  const byT = new Map([['tu-1', 'file-t1'], ['tu-2', 'file-a2']]);
  const claim = (l: { resumed?: boolean; agentId?: string | null; id: string }): string | undefined =>
    claimTranscript(l, id => byA.get(id), id => byT.get(id));

  if (test('claimTranscript: a resumed launch claims nothing, even with a matching agentId', () => {
    assert.strictEqual(claim({ resumed: true, agentId: 'a1', id: 'tu-1' }), undefined);
  })) p++; else f++;

  if (test('claimTranscript: an agentId hit wins over a toolUseId that would match another file', () => {
    assert.strictEqual(claim({ agentId: 'a1', id: 'tu-1' }), 'file-a1');
  })) p++; else f++;

  if (test('claimTranscript: an agentId miss falls back to the toolUseId', () => {
    assert.strictEqual(claim({ agentId: 'zz', id: 'tu-1' }), 'file-t1');
  })) p++; else f++;

  if (test('claimTranscript: both miss → undefined', () => {
    assert.strictEqual(claim({ agentId: 'zz', id: 'tu-zz' }), undefined);
  })) p++; else f++;

  if (test('claimTranscript: a null or absent agentId goes straight to the toolUseId', () => {
    assert.strictEqual(claim({ agentId: null, id: 'tu-2' }), 'file-a2');
    assert.strictEqual(claim({ id: 'tu-1' }), 'file-t1');
  })) p++; else f++;

  if (test('settleSubagentSpend: done, file sum ≥ harness → the file sum, joined to usage and tokens', () => {
    const r = settleSubagentSpend([job({ id: 't1', agentId: 'a1', tokens: 500 })], [file('a1', 9000)]);
    assert.strictEqual(r.agents[0].tokens, 9000);
    assert.deepStrictEqual(r.subagentTotals, { count: 1, tokens: 9000, usage: file('a1', 9000).usage, fallbackCount: 0, unknownTokenCount: 0 });
  })) p++; else f++;

  if (test('settleSubagentSpend: done, file sum < harness → the harness figure, fallbackCount 1, file not in usage', () => {
    const r = settleSubagentSpend([job({ id: 't1', agentId: 'a1', tokens: 5000 })], [file('a1', 300)]);
    assert.strictEqual(r.agents[0].tokens, 5000);
    assert.strictEqual(r.subagentTotals.fallbackCount, 1);
    assert.strictEqual(r.subagentTotals.tokens, 5000);
    assert.deepStrictEqual(r.subagentTotals.usage, emptyTotals());
  })) p++; else f++;

  if (test('settleSubagentSpend: done, no file, harness null → figure null, unknownTokenCount 1', () => {
    const r = settleSubagentSpend([job({ id: 't1' })], []);
    assert.strictEqual(r.agents[0].tokens, null);
    assert.strictEqual(r.subagentTotals.unknownTokenCount, 1);
    assert.strictEqual(r.subagentTotals.tokens, 0);
  })) p++; else f++;

  if (test('settleSubagentSpend: a running launch stays unknown even with a claimed file', () => {
    const r = settleSubagentSpend([job({ id: 't1', agentId: 'a1', status: 'running' })], [file('a1', 9000)]);
    assert.strictEqual(r.agents[0].tokens, null);
    assert.strictEqual(r.subagentTotals.unknownTokenCount, 1);
    assert.strictEqual(r.subagentTotals.tokens, 0);
  })) p++; else f++;

  if (test('settleSubagentSpend: two launches claiming one file count it once; both rows show the figure', () => {
    const r = settleSubagentSpend(
      [job({ id: 't1', agentId: 'a1' }), job({ id: 't2', agentId: 'a1' })],
      [file('a1', 7000)],
    );
    assert.deepStrictEqual(r.agents.map(a => a.tokens), [7000, 7000]);
    assert.strictEqual(r.subagentTotals.tokens, 7000);
    assert.strictEqual(r.subagentTotals.usage.combined, 7000);
    assert.strictEqual(r.subagentTotals.count, 2);
  })) p++; else f++;

  // #751: two rows on one file where one row's harness figure exceeds the file sum used to add the file AND that figure — the agent twice.
  if (test('settleSubagentSpend: one of two rows above the file settles the agent once, by its harness figure', () => {
    const r = settleSubagentSpend(
      [job({ id: 't1', agentId: 'a1', tokens: 5000 }), job({ id: 't2', agentId: 'a1', tokens: 9000 })],
      [file('a1', 7000)],
    );
    assert.deepStrictEqual(r.agents.map(a => a.tokens), [7000, 9000]);
    assert.strictEqual(r.subagentTotals.tokens, 9000);
    assert.strictEqual(r.subagentTotals.usage.combined, 0);
    assert.strictEqual(r.subagentTotals.fallbackCount, 1);
  })) p++; else f++;

  if (test('settleSubagentSpend: the same two rows reversed settle to the same totals', () => {
    const r = settleSubagentSpend(
      [job({ id: 't2', agentId: 'a1', tokens: 9000 }), job({ id: 't1', agentId: 'a1', tokens: 5000 })],
      [file('a1', 7000)],
    );
    assert.deepStrictEqual(r.agents.map(a => a.tokens), [9000, 7000]);
    assert.strictEqual(r.subagentTotals.tokens, 9000);
    assert.strictEqual(r.subagentTotals.usage.combined, 0);
    assert.strictEqual(r.subagentTotals.fallbackCount, 1);
  })) p++; else f++;

  if (test('settleSubagentSpend: two rows both above the file fall back once, on the larger figure', () => {
    const r = settleSubagentSpend(
      [job({ id: 't1', agentId: 'a1', tokens: 9000 }), job({ id: 't2', agentId: 'a1', tokens: 8000 })],
      [file('a1', 7000)],
    );
    assert.deepStrictEqual(r.agents.map(a => a.tokens), [9000, 8000]);
    assert.strictEqual(r.subagentTotals.tokens, 9000);
    assert.strictEqual(r.subagentTotals.fallbackCount, 1);
  })) p++; else f++;

  if (test('settleSubagentSpend: two rows on two different files, each by fallback, both count', () => {
    const r = settleSubagentSpend(
      [job({ id: 't1', agentId: 'a1', tokens: 9000 }), job({ id: 't2', agentId: 'a2', tokens: 8000 })],
      [file('a1', 7000), file('a2', 300)],
    );
    assert.strictEqual(r.subagentTotals.tokens, 17000);
    assert.strictEqual(r.subagentTotals.fallbackCount, 2);
  })) p++; else f++;

  if (test('settleSubagentSpend: a file no launch claims is left out of the totals', () => {
    const r = settleSubagentSpend([job({ id: 't1', agentId: 'a1' })], [file('a1', 100), file('orphan', 50_000, 'tu-x')]);
    assert.strictEqual(r.subagentTotals.tokens, 100);
    assert.strictEqual(r.subagentTotals.usage.combined, 100);
  })) p++; else f++;

  if (test('settleSubagentSpend: a resumed row is absent from agents and from count', () => {
    const r = settleSubagentSpend(
      [job({ id: 't1', agentId: 'a1' }), job({ id: 'send-1', agentId: 'a1', resumed: true })],
      [file('a1', 400)],
    );
    assert.deepStrictEqual(r.agents.map(a => a.id), ['t1']);
    assert.strictEqual(r.subagentTotals.count, 1);
    assert.strictEqual(r.subagentTotals.tokens, 400);
  })) p++; else f++;

  if (test('settleSubagentSpend: a toolUseId-only claim settles like an agentId one', () => {
    const r = settleSubagentSpend([job({ id: 'tu-9' })], [file('a9', 1200, 'tu-9')]);
    assert.strictEqual(r.agents[0].tokens, 1200);
    assert.strictEqual(r.subagentTotals.tokens, 1200);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
