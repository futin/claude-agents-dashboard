/**
 * The drawer's two reads of one main transcript — the agents list (`readAgentsCached`) and the spend card (`readSessionSpend`) — share one byte-offset
 * pass, so a cold open reads the file once and an Analytics sweep through the session-spend cache cannot force the main transcript to be read again.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readAgents } from '../../server/lib/agents.js';
import { readAgentsCached, readAgentsCachedAsync, readSessionFold, _resetAgentsCache, _setFoldSliceBytes } from '../../server/lib/agents-cache.js';
import { readSessionSpend, readSessionSpendAsync, readSubagentUsage, _resetSessionSpendCache } from '../../server/lib/session-spend.js';
import { SESSION_CACHE_MAX } from '../../server/lib/jsonl-tail.js';
import { bytesRead, bytesReadAsync, withReadFaultAsync, withReadFaultOnce } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  _resetAgentsCache();
  _resetSessionSpendCache();
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** {@link test} for an async case; `_resetAgentsCache` also restores the default slice budget. */
async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  _resetAgentsCache();
  _resetSessionSpendCache();
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
  finally { _resetAgentsCache(); }
}

const line = (rec: unknown): string => JSON.stringify(rec) + '\n';

/** One assistant record; usage is input/output/cacheCreation/cacheRead. */
function turn(id: string, i: number, o: number, cc: number, cr: number, extra: object = {}) {
  return {
    type: 'assistant',
    ...extra,
    message: {
      role: 'assistant', id, content: [],
      usage: { input_tokens: i, output_tokens: o, cache_creation_input_tokens: cc, cache_read_input_tokens: cr }
    }
  };
}
const SIDE = { isSidechain: true };
const BOUNDARY = { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 200000 } };

function launch(toolUseId: string) {
  return {
    type: 'assistant', timestamp: '2026-11-24T10:00:00Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Task', input: { subagent_type: 'Explore', description: 'd' } }] }
  };
}
function done(toolUseId: string, agentId: string, totalTokens: number) {
  return {
    type: 'user', timestamp: '2026-11-24T10:01:00Z', toolUseResult: { agentId, totalTokens, totalDurationMs: 1000, totalToolUseCount: 1 },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] }
  };
}

const SESSION = '33333333-3333-4333-8333-333333333333';

/** A main transcript of `recs` with subagent `a1` (100 billable) beside it, claimed by the launch `t1` the records carry. */
function fixture(recs: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-session-fold-'));
  const main = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(main, recs.map(line).join(''));
  const subDir = path.join(dir, SESSION, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-a1.jsonl'), line(turn('s1', 40, 30, 30, 7, SIDE)));
  return main;
}

const RECS = [turn('m1', 10, 20, 30, 1000), turn('m1', 10, 20, 30, 1000), turn('m2', 1, 2, 3, 500), BOUNDARY, launch('t1'), done('t1', 'a1', 100)];

/** Bytes read from `main` itself, never its subagent files. */
const mainBytes = <T>(main: string, fn: () => T) => bytesRead(fn, p => p === main);
const sizeOf = (p: string): number => fs.statSync(p).size;

/** `readSessionSpend` on caches emptied first — what a server that never saw the file answers. */
function fresh(main: string) {
  _resetAgentsCache();
  _resetSessionSpendCache();
  return readSessionSpend(main);
}

export async function run(): Promise<number> {
  console.log('\n=== one main-transcript pass for agents and spend ===\n');
  const results: boolean[] = [];
  const t = (name: string, fn: () => void): void => { results.push(test(name, fn)); };

  t('a cold open, detail first, reads the main transcript once', () => {
    const main = fixture(RECS);
    const both = mainBytes(main, () => { readAgentsCached(main); return readSessionSpend(main)!; });
    assert.equal(both.bytes, sizeOf(main));
    assert.equal(both.result.main, 66);
    assert.equal(both.result.subagents, 100);
    assert.equal(both.result.compactions, 1);
  });

  t('a cold open, spend first, reads the main transcript once', () => {
    const main = fixture(RECS);
    const both = mainBytes(main, () => { const s = readSessionSpend(main)!; readAgentsCached(main); return s; });
    assert.equal(both.bytes, sizeOf(main));
    assert.equal(both.result.main, 66);
  });

  t('a repeat poll with no growth reads nothing', () => {
    const main = fixture(RECS);
    readAgentsCached(main);
    const first = readSessionSpend(main);
    const again = mainBytes(main, () => { readAgentsCached(main); return readSessionSpend(main); });
    assert.equal(again.bytes, 0);
    assert.deepStrictEqual(again.result, first);
  });

  t('an append costs its own bytes once, shared by both reads', () => {
    const main = fixture(RECS);
    readAgentsCached(main);
    readSessionSpend(main);
    const appended = line(turn('m3', 5, 5, 5, 0));
    fs.appendFileSync(main, appended);
    const spend = mainBytes(main, () => readSessionSpend(main)!);
    assert.equal(spend.bytes, Buffer.byteLength(appended));
    assert.equal(spend.result.main, 81);
    assert.equal(mainBytes(main, () => readAgentsCached(main)).bytes, 0);
  });

  t('an Analytics sweep over more sessions than the cache holds does not make the drawer re-read its main transcript', () => {
    const main = fixture(RECS);
    const first = readSessionSpend(main);
    for (let i = 0; i < SESSION_CACHE_MAX + 1; i++) readSubagentUsage(fixture([turn(`o${i}`, 1, 0, 0, 0)]));
    const again = mainBytes(main, () => readSessionSpend(main));
    assert.equal(again.bytes, 0);
    assert.deepStrictEqual(again.result, first);
  });

  t('an agents-cache eviction re-reads the main transcript once and resets spend with it', () => {
    const main = fixture(RECS);
    readSessionSpend(main);
    for (let i = 0; i < SESSION_CACHE_MAX + 1; i++) readAgentsCached(fixture([turn(`o${i}`, 1, 0, 0, 0)]));
    const after = mainBytes(main, () => readSessionSpend(main));
    assert.equal(after.bytes, sizeOf(main));
    assert.deepStrictEqual(after.result, fresh(main));
  });

  t('a read failure mid-fold: agents fall back to the oracle, spend throws, and the next clean read recovers both', () => {
    const main = fixture(RECS);
    const onMain = (p: string): boolean => p === main;
    assert.deepStrictEqual(withReadFaultOnce(() => readAgentsCached(main), onMain), readAgents(main));
    assert.throws(() => withReadFaultOnce(() => readSessionSpend(main), onMain), /injected read failure/);
    const recovered = readSessionSpend(main);
    assert.deepStrictEqual(readAgentsCached(main), readAgents(main));
    assert.deepStrictEqual(recovered, fresh(main));
    assert.equal(recovered!.main, 66);
  });

  /* ------------------------------------------------ the async drawer reads (#563) */

  const ta = async (name: string, fn: () => Promise<void>): Promise<void> => { results.push(await testAsync(name, fn)); };
  /** A longer main transcript, so 64-byte slices make many of them. */
  const LONG = [...RECS, ...Array.from({ length: 12 }, (_, i) => turn(`n${i}`, i, 1, 2, 3))];

  for (const budget of [0, 64]) {
    await ta(`async spend and agents match the sync reads, ${budget ? `${budget}-byte slices` : 'the default slice'}`, async () => {
      for (const recs of [RECS, LONG, []]) {
        const main = fixture(recs);
        const want = { spend: fresh(main), agents: readAgents(main) };
        _resetAgentsCache();
        _resetSessionSpendCache();
        if (budget) _setFoldSliceBytes(budget);
        assert.deepStrictEqual(await readSessionSpendAsync(main), want.spend);
        assert.deepStrictEqual(await readAgentsCachedAsync(main), want.agents);
      }
    });
  }

  await ta('async: a cold open firing both reads together folds the main transcript once, one slice per event-loop turn', async () => {
    const main = fixture(LONG);
    const want = { spend: fresh(main), agents: readAgents(main) };
    _resetAgentsCache();
    _resetSessionSpendCache();
    _setFoldSliceBytes(64);
    // Bytes read per event-loop turn: an immediate that re-queues itself runs once per turn and closes the bucket.
    const turns: number[] = [0];
    let open = true;
    const tick = (): void => { if (!open) return; turns.push(0); setImmediate(tick); };
    setImmediate(tick);
    const both = await bytesReadAsync(
      () => Promise.all([readAgentsCachedAsync(main), readSessionSpendAsync(main)]), p => p === main, n => { turns[turns.length - 1] += n; }
    );
    open = false;
    assert.equal(both.bytes, sizeOf(main));
    assert.deepStrictEqual(both.result[0], want.agents);
    assert.deepStrictEqual(both.result[1], want.spend);
    assert.ok(Math.max(...turns) <= 64, `one turn read ${Math.max(...turns)} bytes of the main transcript, over the 64-byte slice`);
  });

  await ta('async: a sync fold landing between slices counts no record twice', async () => {
    const main = fixture(LONG);
    const want = fresh(main);
    _resetAgentsCache();
    _resetSessionSpendCache();
    _setFoldSliceBytes(64);
    const spend = readSessionSpendAsync(main);
    readSessionFold(main);
    assert.deepStrictEqual(await spend, want);
    assert.deepStrictEqual(readSessionSpend(main), want);
  });

  await ta('async: a read failure mid-fold rejects the spend read, and the next read recovers', async () => {
    const main = fixture(LONG);
    const want = fresh(main);
    _resetAgentsCache();
    _resetSessionSpendCache();
    _setFoldSliceBytes(64);
    await assert.rejects(withReadFaultAsync(() => readSessionSpendAsync(main), p => p === main, 1), /injected read failure/);
    assert.deepStrictEqual(await readSessionSpendAsync(main), want);
  });

  await ta('async: a file truncated while the fold waits for its first turn answers as a fresh synchronous read of the new content (#891)', async () => {
    for (const kept of [[RECS[0]], LONG.slice(0, 3)]) {
      const main = fixture(LONG);
      const { result: got, bytes } = await bytesReadAsync(async () => {
        const run = readAgentsCachedAsync(main);
        const spend = readSessionSpendAsync(main);
        fs.writeFileSync(main, kept.map(rec => JSON.stringify(rec) + '\n').join(''));
        return { agents: await run, spend: await spend };
      }, p => p === main);
      assert.equal(bytes, sizeOf(main), 'the shorter file is noticed before the read, not by it');
      _resetAgentsCache();
      _resetSessionSpendCache();
      assert.deepStrictEqual(got, { agents: readAgentsCached(main), spend: readSessionSpend(main) });
    }
  });

  await ta('async: a file deleted while the fold waits for its first turn answers null, as a missing one does (#891)', async () => {
    const main = fixture(LONG);
    const spend = readSessionSpendAsync(main);
    fs.rmSync(main);
    assert.equal(await spend, null);
  });

  await ta('async: a file cut short of a half-read fold starts over, although it is still longer than what was folded (#891)', async () => {
    const main = fixture(LONG);
    _setFoldSliceBytes(64);
    const run = readAgentsCachedAsync(main);
    await new Promise(resolve => setImmediate(resolve)); // the first slice of the old content is in
    const other = [turn('z0', 9, 9, 9, 0), ...LONG.slice(3)];
    const text = other.map(rec => JSON.stringify(rec) + '\n').join('');
    assert.ok(Buffer.byteLength(text) < sizeOf(main) && Buffer.byteLength(text) > 64);
    fs.writeFileSync(main, text);
    await run;
    const got = readSessionFold(main)!;
    const spent = { input: got.main.input, output: got.main.output };
    _resetAgentsCache();
    const want = readSessionFold(main)!;
    assert.deepStrictEqual(spent, { input: want.main.input, output: want.main.output });
    assert.deepStrictEqual(got.jobs, want.jobs);
  });

  await ta('async: a sync read that finishes the file while the fold waits for its first turn leaves it nothing to read (#891)', async () => {
    const main = fixture(LONG);
    const { result: got, bytes } = await bytesReadAsync(() => {
      const run = readSessionSpendAsync(main);
      readSessionFold(main);
      return run;
    }, p => p === main);
    assert.equal(bytes, sizeOf(main));
    assert.deepStrictEqual(got, fresh(main));
  });

  await ta('async: cold folds of three sessions never share an event-loop turn (#891)', async () => {
    const mains = [fixture(LONG), fixture(LONG), fixture(LONG)];
    _setFoldSliceBytes(64);
    const turns: number[] = [0];
    let open = true;
    const tick = (): void => { if (!open) return; turns.push(0); setImmediate(tick); };
    setImmediate(tick);
    await bytesReadAsync(() => Promise.all(mains.map(m => readAgentsCachedAsync(m))), p => mains.includes(p), n => { turns[turns.length - 1] += n; });
    open = false;
    assert.ok(Math.max(...turns) <= 64, `one turn read ${Math.max(...turns)} bytes, over the 64-byte slice`);
  });

  await ta('async: a torn last line with nothing new after it is answered without waiting for a turn (#891)', async () => {
    const main = fixture(LONG);
    fs.appendFileSync(main, '{"torn":');
    await readAgentsCachedAsync(main);
    let turned = false;
    setImmediate(() => { turned = true; });
    await readAgentsCachedAsync(main);
    assert.equal(turned, false);
  });

  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  return results.length - ok;
}
