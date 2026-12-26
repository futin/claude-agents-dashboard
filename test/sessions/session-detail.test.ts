/** `buildSessionDetail` (#588): the reducer's rows overlaid with each subagent's file facts, plus `parentLive`, without touching the cache's rows. */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readAgents } from '../../server/lib/agents.js';
import { readAgentsCachedAsync, _resetAgentsCache } from '../../server/lib/agents-cache.js';
import type { ProcProbe } from '../../server/lib/scan.js';
import { buildSessionDetail } from '../../server/lib/session-detail.js';
import { _resetSubagentFactsMemo, readSubagentFacts } from '../../server/lib/subagent-facts.js';
import { setWarmSliceMs } from '../../server/lib/transcript.js';
import { bytesReadAsync, filesReadAsync } from '../fs-bytes.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  _resetAgentsCache();
  _resetSubagentFactsMemo();
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const jsonl = (recs: unknown[]): string => recs.map(r => JSON.stringify(r)).join('\n') + '\n';
const launch = (id: string, iso: string) =>
  ({ timestamp: iso, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'Explore', description: 'look' } }] } });
const ack = (toolUseId: string, agentId: string | null, iso: string) => ({
  timestamp: iso,
  toolUseResult: { isAsync: true, status: 'async_launched', ...(agentId ? { agentId } : {}) },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'launched' }] }
});
const rateLimit = {
  type: 'assistant', isApiErrorMessage: true, error: 'rate_limit',
  message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 5:30pm" }] }
};
const probe = (ids: string[]): ProcProbe => ({ runningClaudeProcs: 1, liveCwds: null, liveSessionIds: new Set(ids), claudePids: new Set(['1']) });

/** A session transcript plus, optionally, one subagent's transcript and meta. */
function session(mainRecs: unknown[], sub?: { agentId: string; recs: unknown[]; meta?: unknown }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-detail-'));
  const main = path.join(root, 'S1.jsonl');
  fs.writeFileSync(main, jsonl(mainRecs));
  if (sub) {
    const dir = path.join(root, 'S1', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `agent-${sub.agentId}.jsonl`), jsonl(sub.recs));
    if (sub.meta !== undefined) fs.writeFileSync(path.join(dir, `agent-${sub.agentId}.meta.json`), JSON.stringify(sub.meta));
  }
  return main;
}

export async function run(): Promise<number> {
  console.log('\n=== session-detail.ts ===\n');
  let p = 0, f = 0;

  if (await testAsync('18: a running background subagent stuck on a rate limit, with a live parent', async () => {
    const file = session([launch('t1', '2026-11-27T10:00:00Z'), ack('t1', 'a1', '2026-11-27T10:00:01Z')],
      { agentId: 'a1', recs: [rateLimit], meta: { requestShape: 'background', model: 'm1' } });
    const d = (await buildSessionDetail('S1', file, { probe: probe(['S1']), registry: new Map() }))!;
    const a = d.agents[0];
    assert.deepStrictEqual([a.background, a.model, a.blockedReason, d.parentLive], [true, 'm1', 'rate-limit', true]);
    assert.ok(typeof a.lastWriteAt === 'string' && a.lastWriteAt.length > 0);
    assert.deepStrictEqual([d.running, d.finished], [1, 0]);
  })) p++; else f++;

  if (await testAsync('a running subagent\'s row says which tool it called last', async () => {
    const bash = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'pnpm test' } }] } };
    const file = session([launch('t1', '2026-11-27T10:00:00Z'), ack('t1', 'a1', '2026-11-27T10:00:01Z')], { agentId: 'a1', recs: [bash] });
    const d = (await buildSessionDetail('S1', file, { probe: null, registry: null }))!;
    assert.deepStrictEqual([d.agents[0].status, d.agents[0].lastTool, d.agents[0].blockedReason], ['running', 'Bash(pnpm test)', null]);
  })) p++; else f++;

  if (await testAsync('19: a row with no agentId gets null file facts and does not throw', async () => {
    const file = session([launch('t1', '2026-11-27T10:00:00Z'), ack('t1', null, '2026-11-27T10:00:01Z')]);
    const d = (await buildSessionDetail('S1', file, { probe: null, registry: null }))!;
    const a = d.agents[0];
    assert.deepStrictEqual([a.agentId, a.lastWriteAt, a.lastTool, a.blockedReason, d.parentLive], [null, null, null, null, null]);
  })) p++; else f++;

  if (await testAsync('20: meta foreground does not unset background on a resumed row; it does on the original', async () => {
    const file = session([
      launch('t1', '2026-11-27T10:00:00Z'),
      { timestamp: '2026-11-27T10:01:00Z', toolUseResult: { agentId: 'a1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } },
      { timestamp: '2026-11-27T10:05:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'sm', name: 'SendMessage', input: { to: 'a1', message: 'again' } }] } },
      { timestamp: '2026-11-27T10:05:01Z', toolUseResult: { success: true, resumedAgentId: 'a1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sm', content: 'Resuming' }] } }
    ], { agentId: 'a1', recs: [rateLimit], meta: { requestShape: 'foreground' } });
    const d = (await buildSessionDetail('S1', file, { probe: null, registry: null }))!;
    const [resumed, orig] = d.agents;
    assert.deepStrictEqual([resumed.resumed, resumed.background], [true, true]);
    assert.strictEqual(orig.background, false);
  })) p++; else f++;

  if (await testAsync('21: the answer never aliases the cache — mutating it leaves the next answer intact', async () => {
    const file = session([launch('t1', '2026-11-27T10:00:00Z'), ack('t1', 'a1', '2026-11-27T10:00:01Z')],
      { agentId: 'a1', recs: [rateLimit], meta: { requestShape: 'background', model: 'm1' } });
    const deps = { probe: null, registry: null };
    const first = (await buildSessionDetail('S1', file, deps))!;
    first.agents[0].model = 'mutated';
    first.agents[0].status = 'done';
    const second = (await buildSessionDetail('S1', file, deps))!;
    assert.notStrictEqual(second.agents[0], first.agents[0]);
    assert.deepStrictEqual([second.agents[0].model, second.agents[0].status], ['m1', 'running']);
  })) p++; else f++;

  if (await testAsync('counts running and done rows apart, and a subagent with no model of its own keeps the launch model', async () => {
    const done = (toolUseId: string, agentId: string, iso: string) => ({
      timestamp: iso,
      toolUseResult: { agentId, resolvedModel: 'launch-model' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] }
    });
    const file = session([
      launch('t1', '2026-11-27T10:00:00Z'), launch('t2', '2026-11-27T10:00:01Z'), launch('t3', '2026-11-27T10:00:02Z'),
      done('t1', 'a1', '2026-11-27T10:01:00Z'), done('t2', 'a2', '2026-11-27T10:01:01Z'), ack('t3', 'a3', '2026-11-27T10:00:03Z')
    ], { agentId: 'a1', recs: [rateLimit], meta: { requestShape: 'foreground' } });
    const d = (await buildSessionDetail('S1', file, { probe: null, registry: null }))!;
    assert.deepStrictEqual([d.running, d.finished], [1, 2]);
    const model = (id: string) => d.agents.find(a => a.agentId === id)?.model;
    assert.deepStrictEqual([model('a1'), model('a2'), model('a3')], ['launch-model', 'launch-model', null]);
  })) p++; else f++;

  /** A session with `n` background subagents still running, each with its two files. */
  const crowd = (n: number): string => {
    const ids = Array.from({ length: n }, (_, i) => i);
    const file = session(ids.flatMap(i => {
      const iso = new Date(Date.parse('2026-11-27T10:00:00Z') + i * 1000).toISOString();
      return [launch(`t${i}`, iso), ack(`t${i}`, `a${i}`, iso)];
    }), { agentId: 'a0', recs: [rateLimit], meta: { requestShape: 'background', model: 'm0' } });
    for (const i of ids) {
      const base = path.join(path.dirname(file), 'S1', 'subagents', `agent-a${i}`);
      fs.writeFileSync(`${base}.jsonl`, jsonl([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: { file_path: `/f${i}` } }] } }]));
      fs.writeFileSync(`${base}.meta.json`, JSON.stringify({ requestShape: 'background', model: `m${i}` }));
    }
    return file;
  };
  const deps = { probe: null, registry: null };

  if (await testAsync('a session with 600 subagents: the second poll reads no subagent transcript and no meta file (#891)', async () => {
    const file = crowd(600);
    const poll = async () => {
      const { result, opens } = await bytesReadAsync(
        () => filesReadAsync(() => buildSessionDetail('S1', file, deps), p => p.endsWith('.meta.json')), p => /agent-[^/]*\.jsonl$/.test(p));
      return { detail: result.result!, tails: opens, metas: result.files.length };
    };
    const first = await poll();
    assert.deepStrictEqual([first.tails, first.metas, first.detail.agents.length], [600, 600, 600]);
    const second = await poll();
    assert.deepStrictEqual([second.tails, second.metas], [0, 0]);
    assert.deepStrictEqual(second.detail, first.detail);
    fs.appendFileSync(path.join(path.dirname(file), 'S1', 'subagents', 'agent-a7.jsonl'), jsonl([rateLimit]));
    const third = await poll();
    assert.deepStrictEqual([third.tails, third.metas], [1, 1]);
    assert.deepStrictEqual(third.detail.agents.filter(a => a.blockedReason).map(a => a.agentId), ['a7']);
  })) p++; else f++;

  if (await testAsync('the rows carry the facts the synchronous reader gives, in the reducer\'s order, also when the transcript grows meanwhile (#891)', async () => {
    const file = crowd(8);
    const order = readAgents(file)!.map(j => j.agentId);
    setWarmSliceMs(0);
    try {
      const pending = buildSessionDetail('S1', file, deps);
      // The facts take a turn each, so this lands between two of them.
      const grow = (async () => {
        for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
        fs.appendFileSync(file, jsonl([launch('late', '2026-11-27T11:00:00Z')]));
        await readAgentsCachedAsync(file);
      })();
      const d = (await pending)!;
      await grow;
      assert.deepStrictEqual(d.agents.map(a => a.agentId), order);
      for (const a of d.agents) {
        const want = readSubagentFacts(file, a.agentId!, true);
        assert.deepStrictEqual([a.background, a.model, a.lastWriteAt, a.lastTool, a.blockedReason],
          [want.background, want.model, want.lastWriteAt, want.lastTool, want.blockedReason]);
      }
    } finally { setWarmSliceMs(null); }
  })) p++; else f++;

  if (await testAsync('an unreadable transcript is null', async () => {
    assert.strictEqual(await buildSessionDetail('S1', '/no/such/S1.jsonl', { probe: null, registry: null }), null);
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
