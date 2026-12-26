import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { analyzeSession } from '../../server/lib/analyze.js';
import { readAgents } from '../../server/lib/agents.js';
import { readAgentsCached, readAgentsCachedAsync, _resetAgentsCache } from '../../server/lib/agents-cache.js';
import {
  readSessionSpend, readSessionSpendAsync, readSubagentUsage, readSubagentUsageAsync, _resetSessionSpendCache, _setSpendSliceBytes
} from '../../server/lib/session-spend.js';
import { SESSION_CACHE_MAX } from '../../server/lib/jsonl-tail.js';
import { setWarmSliceMs } from '../../server/lib/transcript.js';
import { bytesReadAsync, filesReadAsync, withReadFaultAsync } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  _resetAgentsCache();
  _resetSessionSpendCache();
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** An async case on emptied caches; the slice budget is reset with them, so a case that shrinks it cannot leak into the next. */
async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  _resetAgentsCache();
  _resetSessionSpendCache();
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
  finally { _resetAgentsCache(); _resetSessionSpendCache(); }
}

const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Counts event-loop turns from the call until `stop`. */
function countTurns(): { turns: () => number; stop: () => void } {
  let n = 0;
  let on = true;
  const tick = (): void => { if (!on) return; n++; setImmediate(tick); };
  setImmediate(tick);
  return { turns: () => n, stop: () => { on = false; } };
}

const line = (rec: unknown): string => JSON.stringify(rec) + '\n';

/** One assistant record; usage is input/output/cacheCreation/cacheRead. */
function turn(id: string | null, i: number, o: number, cc: number, cr: number, extra: object = {}) {
  return {
    type: 'assistant',
    ...extra,
    message: {
      role: 'assistant', ...(id ? { id } : {}), content: [],
      usage: { input_tokens: i, output_tokens: o, cache_creation_input_tokens: cc, cache_read_input_tokens: cr }
    }
  };
}
const SIDE = { isSidechain: true };
const BOUNDARY = { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 200000 } };
const SUMMARY = { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary' } };

function launch(toolUseId: string) {
  return {
    type: 'assistant', timestamp: '2026-11-05T10:00:00Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Task', input: { subagent_type: 'Explore', description: 'd' } }] }
  };
}
function result(toolUseId: string, toolUseResult: object) {
  return {
    type: 'user', timestamp: '2026-11-05T10:01:00Z', toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] }
  };
}
const done = (toolUseId: string, agentId: string | null, totalTokens: number) =>
  result(toolUseId, { ...(agentId ? { agentId } : {}), totalTokens, totalDurationMs: 1000, totalToolUseCount: 1 });

interface Fixture { main: string; agent(agentId: string, recs: unknown[], toolUseId?: string): string }

function fixture(recs: unknown[] = []): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-session-spend-'));
  const main = path.join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  fs.writeFileSync(main, recs.map(line).join(''));
  const subDir = path.join(dir, '11111111-1111-4111-8111-111111111111', 'subagents');
  return {
    main,
    agent(agentId, agentRecs, toolUseId) {
      fs.mkdirSync(subDir, { recursive: true });
      const file = path.join(subDir, `agent-${agentId}.jsonl`);
      fs.writeFileSync(file, agentRecs.map(line).join(''));
      if (toolUseId) fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({ toolUseId }));
      return file;
    }
  };
}

const M1 = turn('m1', 10, 20, 30, 1000);
const M2 = turn('m2', 1, 2, 3, 500);
const M3 = turn('m3', 5, 5, 5, 0);

export async function run(): Promise<number> {
  console.log('\n=== session spend (main + subagents) ===\n');
  const results: boolean[] = [];
  const t = (name: string, fn: () => void): void => { results.push(test(name, fn)); };

  t('counts one turn once across its records and leaves cache reads out', () => {
    const f = fixture([M1, M1, M2]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.main, 66);
    assert.equal(s.total, 66);
    assert.equal(s.compactions, 0);
  });

  t('a compaction never lowers the total, and its replay and summary add nothing', () => {
    const f = fixture([M1, M1, M2]);
    const before = readSessionSpend(f.main)!.total;
    fs.appendFileSync(f.main, [BOUNDARY, SUMMARY, M1, M3].map(line).join(''));
    const after = readSessionSpend(f.main)!;
    assert.equal(after.main, 81);
    assert.equal(after.compactions, 1);
    assert.ok(after.total >= before, 'the total must not fall');
  });

  t('main skips a sidechain record that an older transcript replays', () => {
    const f = fixture([M2, turn('side', 100, 100, 100, 0, SIDE)]);
    assert.equal(readSessionSpend(f.main)!.main, 6);
  });

  t('main counts each record with no message.id on its own', () => {
    const f = fixture([turn(null, 1, 1, 1, 0), turn(null, 1, 1, 1, 0)]);
    assert.equal(readSessionSpend(f.main)!.main, 6);
  });

  t('a subagent matched by agentId adds its transcript to the total', () => {
    const f = fixture([M1, M1, M2, BOUNDARY, SUMMARY, M1, M3, launch('t1'), done('t1', 'a1', 100)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.main, 81);
    assert.equal(s.subagents, 100);
    assert.equal(s.total, 181);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('two subagents each resolve to their own file, by agentId and by toolUseId, with sidechain records counted', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 100), launch('t2')]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    f.agent('a2', [turn('s2', 10, 10, 20, 3, SIDE)], 't2');
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 140);
    assert.equal(s.main, 0);
    assert.equal(s.total, 140);
  });

  t('two sessions read alternately keep their own figures', () => {
    const a = fixture([M2]);
    const b = fixture([M3]);
    assert.equal(readSessionSpend(a.main)!.main, 6);
    assert.equal(readSessionSpend(b.main)!.main, 15);
    fs.appendFileSync(a.main, line(turn('m9', 1, 0, 0, 0)));
    assert.equal(readSessionSpend(a.main)!.main, 7);
    assert.equal(readSessionSpend(b.main)!.main, 15);
  });

  t('a running subagent counts so far and grows as it writes', () => {
    const f = fixture([launch('t1')]);
    const file = f.agent('a1', [turn('s1', 10, 10, 20, 0, SIDE)], 't1');
    assert.equal(readSessionSpend(f.main)!.subagents, 40);
    fs.appendFileSync(file, line(turn('s2', 5, 5, 0, 0, SIDE)));
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 50);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('a running launch with no file yet is not uncounted', () => {
    const f = fixture([launch('t1')]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 0);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('a transcript no launch claims adds nothing and is not uncounted', () => {
    const f = fixture([M2]);
    f.agent('orphan', [turn('s1', 100, 100, 100, 0, SIDE)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 0);
    assert.equal(s.total, 6);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('a finished launch with no transcript is uncounted, and its harness figure is not added', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 5000)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 0);
    assert.equal(s.uncountedSubagents, 1);
  });

  t('a finished transcript below the harness figure counts its own sum and is uncounted', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 5000)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 0, SIDE)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 100);
    assert.equal(s.uncountedSubagents, 1);
  });

  t('an unreadable transcript counts as none: uncounted once finished, and main still reads', () => {
    const finished = fixture([M2, launch('t1'), done('t1', 'a1', 100)]);
    finished.agent('a1', []);
    const finishedFile = path.join(finished.main.replace(/\.jsonl$/, ''), 'subagents', 'agent-a1.jsonl');
    fs.rmSync(finishedFile);
    fs.mkdirSync(finishedFile); // readdir lists it and the read fails with EISDIR
    const s = readSessionSpend(finished.main)!;
    assert.equal(s.main, 6);
    assert.equal(s.subagents, 0);
    assert.equal(s.uncountedSubagents, 1);

    const running = fixture([M2, launch('t2'), result('t2', { isAsync: true, agentId: 'a2', status: 'async_launched' })]);
    running.agent('a2', []);
    const runningFile = path.join(running.main.replace(/\.jsonl$/, ''), 'subagents', 'agent-a2.jsonl');
    fs.rmSync(runningFile);
    fs.mkdirSync(runningFile);
    const r = readSessionSpend(running.main)!;
    assert.equal(r.main, 6);
    assert.equal(r.uncountedSubagents, 0);
  });

  t('a resumed row sharing a transcript counts that transcript once', () => {
    const f = fixture([
      launch('t1'), done('t1', 'a1', 100),
      { type: 'assistant', timestamp: '2026-11-05T10:02:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'send1', name: 'SendMessage', input: { to: 'a1', summary: 'more' } }] } },
      result('send1', { resumedAgentId: 'a1' })
    ]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 100);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('a finished resumed row is not measured against the harness, because its figure is not the launch row\'s', () => {
    const f = fixture([
      launch('t1'), done('t1', 'a1', 100),
      { type: 'assistant', timestamp: '2026-11-05T10:02:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'send1', name: 'SendMessage', input: { to: 'a1', summary: 'more' } }] } },
      result('send1', { resumedAgentId: 'a1' }),
      {
        type: 'user', timestamp: '2026-11-05T10:03:00Z',
        message: { role: 'user', content: [{ type: 'text', text: '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<usage><subagent_tokens>5000</subagent_tokens><tool_uses>1</tool_uses><duration_ms>9</duration_ms></usage>\n</task-notification>' }] }
      }
    ]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.subagents, 100);
    assert.equal(s.uncountedSubagents, 0);
  });

  t('two launches claiming one transcript count it once', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 100), launch('t2'), done('t2', 'a1', 100)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    assert.equal(readSessionSpend(f.main)!.subagents, 100);
  });

  t('a subagent turn written as several records counts once', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 100)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE), turn('s1', 40, 30, 30, 7, SIDE)]);
    assert.equal(readSessionSpend(f.main)!.subagents, 100);
  });

  t('a boundary inside a subagent transcript counts as a compaction', () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 100)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE), { ...BOUNDARY, ...SIDE }]);
    const s = readSessionSpend(f.main)!;
    assert.equal(s.compactions, 1);
    assert.equal(s.subagents, 100);
  });

  t('an unfinished last line counts only once the rest of it arrives, a split multibyte character included', () => {
    const f = fixture([M2]);
    const whole = Buffer.from(JSON.stringify({ ...turn('m7', 1, 1, 1, 0), note: 'é€😀' }) + '\n');
    const cut = whole.indexOf(Buffer.from('€')) + 1; // inside the three bytes of the euro sign
    fs.appendFileSync(f.main, whole.subarray(0, cut));
    assert.equal(readSessionSpend(f.main)!.main, 6);
    fs.appendFileSync(f.main, whole.subarray(cut));
    assert.equal(readSessionSpend(f.main)!.main, 9);
    assert.equal(readSessionSpend(f.main)!.main, 9);
  });

  t('a truncated file is recomputed from what remains', () => {
    const f = fixture([M1, M2]);
    assert.equal(readSessionSpend(f.main)!.main, 66);
    fs.writeFileSync(f.main, line(M3));
    assert.equal(readSessionSpend(f.main)!.main, 15);
    assert.deepStrictEqual(readAgentsCached(f.main), readAgents(f.main));
  });

  t('bytes already consumed are not read again', () => {
    const f = fixture([M2]);
    assert.equal(readSessionSpend(f.main)!.main, 6);
    const same = JSON.stringify(M2).replace('"input_tokens":1', '"input_tokens":9');
    fs.writeFileSync(f.main, same + '\n');
    assert.equal(readSessionSpend(f.main)!.main, 6);
  });

  t('an unreadable session is null', () => {
    assert.equal(readSessionSpend(path.join(os.tmpdir(), 'cad-session-spend-gone', 'x.jsonl')), null);
  });

  t('agrees with analyzeSession once every subagent has finished', () => {
    const f = fixture([M1, M1, M2, BOUNDARY, SUMMARY, M1, M3, launch('t1'), done('t1', 'a1', 100), launch('t2'), done('t2', null, 40)]);
    f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE)]);
    f.agent('a2', [turn('s2', 10, 10, 20, 3, SIDE)], 't2');
    const a = analyzeSession(f.main)!;
    const s = readSessionSpend(f.main)!;
    assert.equal(s.main, a.totals.billableApprox);
    assert.equal(s.subagents, a.subagentTotals.usage.billableApprox);
    assert.equal(s.main, 81);
    assert.equal(s.subagents, 140);
  });

  // Claude Code 2.1.302 replays each API request's turns as `api-request-blob` records: same role, content and usage, no uuid, no timestamp, and here no
  // message.id, so only the record-type filter keeps the replay from counting as a turn of its own.
  const blob = (rec: ReturnType<typeof turn>) => ({ type: 'api-request-blob', sessionId: 's', hash: 'h', message: rec.message });

  t('main skips an api-request-blob replay of an id-less turn: its usage counts once', () => {
    const real = turn(null, 10, 20, 30, 1000);
    const f = fixture([real, blob(real)]);
    assert.equal(readSessionSpend(f.main)!.main, 60);
  });

  t('a subagent replay that carries the same message.id counts once: the id is the subagent path’s only dedup, it has no blob filter', () => {
    const f = fixture([launch('t1')]);
    const real = turn('s1', 10, 10, 20, 0, SIDE);
    f.agent('a1', [real, blob(real), turn('s1', 10, 10, 20, 0, SIDE)], 't1');
    assert.equal(readSessionSpend(f.main)!.subagents, 40);
  });

  // ── #803: the route's reader follows subagent files in yielding slices — the sync reader is its oracle ──
  const ta = async (name: string, fn: () => Promise<void>): Promise<void> => { results.push(await testAsync(name, fn)); };

  /** The sync reader's answer from empty caches, leaving them empty; the slice budget is put back to `slice`. */
  const oracle = (main: string, slice?: number): ReturnType<typeof readSessionSpend> => {
    _resetAgentsCache();
    _resetSessionSpendCache();
    const want = readSessionSpend(main);
    _resetAgentsCache();
    _resetSessionSpendCache();
    _setSpendSliceBytes(slice);
    return want;
  };
  const isAgentFile = (p: string): boolean => p.includes(`${path.sep}subagents${path.sep}`) && p.endsWith('.jsonl');
  /** `n` subagent turns, each its own message.id, 3 billable tokens apiece. */
  const turns = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => turn(`${prefix}${i}`, 1, 1, 1, 5, SIDE));

  for (const slice of [undefined, 64]) {
    await ta(`async: deep-equals the sync reader, ${slice ?? 'default'} slice`, async () => {
      const f = fixture([M1, M2, launch('t1'), done('t1', 'a1', 100), launch('t2')]);
      f.agent('a1', [turn('s1', 40, 30, 30, 7, SIDE), turn('s1', 40, 30, 30, 7, SIDE)]);
      f.agent('a2', [turn('s2', 10, 10, 20, 3, SIDE), { ...BOUNDARY, ...SIDE }], 't2');
      const want = oracle(f.main, slice);
      assert.deepEqual(want, { main: 66, subagents: 140, total: 206, compactions: 1, uncountedSubagents: 0 });
      assert.deepEqual(await readSessionSpendAsync(f.main), want);
    });
  }

  await ta('async: one large subagent file is read at most one slice per event-loop turn', async () => {
    const f = fixture([launch('t1')]);
    const file = f.agent('a1', turns('s', 20), 't1');
    const size = fs.statSync(file).size;
    assert.ok(size >= 2048, `fixture is only ${size} bytes`);
    const want = oracle(f.main, 64);
    const clock = countTurns();
    const perTurn = new Map<number, number>();
    const { result, bytes } = await bytesReadAsync(() => readSessionSpendAsync(f.main), isAgentFile, n => {
      perTurn.set(clock.turns(), (perTurn.get(clock.turns()) ?? 0) + n);
    });
    clock.stop();
    assert.deepEqual(result, want);
    assert.equal(bytes, size, 'each byte is read once');
    assert.ok(clock.turns() >= 2, `the loop turned only ${clock.turns()} times`);
    assert.ok(Math.max(...perTurn.values()) <= 64, `one turn read ${Math.max(...perTurn.values())} bytes`);

    oracle(f.main); // the default slice again
    assert.deepEqual(await readSessionSpendAsync(f.main), want);
  });

  await ta('async: many small files yield by the bytes read across them, not only inside one', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `a${i}`);
    const f = fixture(ids.map(id => launch(`t-${id}`)));
    for (const id of ids) f.agent(id, [turn(id, 1, 1, 1, 0, SIDE)], `t-${id}`);
    const want = oracle(f.main, 256);
    assert.equal(want!.subagents, 60);
    const clock = countTurns();
    const got = await readSessionSpendAsync(f.main);
    clock.stop();
    assert.deepEqual(got, want);
    assert.ok(clock.turns() >= 5, `the loop turned only ${clock.turns()} times`);
  });

  await ta('async: a record longer than a slice is counted once', async () => {
    const f = fixture([launch('t1')]);
    f.agent('a1', [turn('s1', 1, 1, 1, 0, SIDE), { ...turn(null, 10, 10, 20, 0, SIDE), note: 'x'.repeat(600) }, turn('s3', 2, 2, 2, 0, SIDE)], 't1');
    const want = oracle(f.main, 64);
    assert.equal(want!.subagents, 49);
    assert.deepEqual(await readSessionSpendAsync(f.main), want);
  });

  await ta('async: a last record with no trailing newline is counted; a cut one waits for the rest', async () => {
    const f = fixture([launch('t1')]);
    const file = f.agent('a1', [turn('s1', 1, 1, 1, 0, SIDE)], 't1');
    fs.appendFileSync(file, JSON.stringify(turn('s2', 10, 10, 20, 0, SIDE)));
    const want = oracle(f.main, 64);
    assert.equal(want!.subagents, 43);
    assert.deepEqual(await readSessionSpendAsync(f.main), want);

    const whole = line(turn('s3', 1, 0, 0, 0, SIDE));
    fs.appendFileSync(file, '\n' + whole.slice(0, 90));
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 43);
    fs.appendFileSync(file, whole.slice(90));
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 44);
  });

  await ta('async: a grown file costs its appended bytes, an unchanged one none', async () => {
    const f = fixture([launch('t1')]);
    const file = f.agent('a1', turns('s', 5), 't1');
    _setSpendSliceBytes(64);
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 15);
    const added = line(turn('new', 10, 10, 20, 0, SIDE));
    fs.appendFileSync(file, added);
    const grown = await bytesReadAsync(() => readSessionSpendAsync(f.main), isAgentFile);
    assert.equal(grown.result!.subagents, 55);
    assert.equal(grown.bytes, Buffer.byteLength(added));
    const same = await bytesReadAsync(() => readSessionSpendAsync(f.main), isAgentFile);
    assert.equal(same.result!.subagents, 55);
    assert.equal(same.bytes, 0);
  });

  await ta('async: a subagent file rewritten shorter between reads is recomputed', async () => {
    const f = fixture([launch('t1')]);
    const file = f.agent('a1', turns('s', 5), 't1');
    _setSpendSliceBytes(64);
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 15);
    fs.writeFileSync(file, line(turn('n1', 2, 2, 3, 0, SIDE)));
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 7);
  });

  // Both ways a follow can find its file cut short under it: it reads nothing where bytes should be, or a sync read noticed first and reset the tally —
  // after which the file may have grown past the old offset again, so only the replaced tally tells.
  for (const syncToo of [false, true]) {
    await ta(`async: a file cut short mid-follow starts over${syncToo ? ', also when a sync read reset it first and it grew back' : ''}`, async () => {
      const f = fixture([launch('t1')]);
      const file = f.agent('a1', turns('s', 20), 't1');
      const short = line(turn('n1', 2, 2, 3, 0, SIDE));
      _setSpendSliceBytes(64);
      let read = 0;
      const { result } = await bytesReadAsync(() => {
        const pending = readSessionSpendAsync(f.main);
        const cut = (async () => {
          while (read <= short.length + 64) await nextTurn();
          fs.writeFileSync(file, short);
          if (!syncToo) return;
          assert.equal(readSessionSpend(f.main)!.subagents, 7);
          fs.appendFileSync(file, turns('r', 30).map(line).join(''));
        })();
        return Promise.all([pending, cut]);
      }, isAgentFile, n => { read += n; });
      assert.equal(result[0]!.subagents, syncToo ? 97 : 7);
      assert.equal(readSessionSpend(f.main)!.subagents, syncToo ? 97 : 7);
    });
  }

  // ── #891: a follow waits for its first turn too, so the file can change before anything of it is read ──
  await ta('async: a subagent file truncated while its follow waits for its first turn answers as a fresh synchronous read (#891)', async () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 1)]); // names its agentId, so no meta file is read before the follow
    const file = f.agent('a1', turns('s', 20), 't1');
    await readAgentsCachedAsync(f.main); // the main fold is done, so the read below waits for the subagent file only
    const { result, bytes } = await bytesReadAsync(async () => {
      const pending = readSessionSpendAsync(f.main);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      fs.writeFileSync(file, line(turn('n1', 2, 2, 3, 0, SIDE)));
      return pending;
    }, isAgentFile);
    assert.equal(bytes, fs.statSync(file).size, 'the shorter file is noticed before the read, not by it');
    assert.deepEqual(result, oracle(f.main, 64));
    assert.equal(result!.subagents, 7);
  });

  await ta('async: a file cut short of a half-read follow starts over, although it is still longer than what was read (#891)', async () => {
    const f = fixture([launch('t1')]);
    // No message.id: the id dedup would hide what the old content left behind.
    const nameless = (n: number, tokens: number): string => Array.from({ length: n }, () => line(turn(null, tokens, 0, 0, 0, SIDE))).join('');
    const file = f.agent('a1', [], 't1');
    fs.writeFileSync(file, nameless(20, 1));
    _setSpendSliceBytes(400);
    let read = 0;
    const { result } = await bytesReadAsync(async () => {
      const pending = readSessionSpendAsync(f.main);
      while (read === 0) await nextTurn();
      fs.writeFileSync(file, nameless(10, 7));
      assert.ok(fs.statSync(file).size > read, 'still longer than what the follow consumed');
      return pending;
    }, isAgentFile, n => { read += n; });
    assert.equal(result!.subagents, 70);
  });

  await ta('async: a sync read that finishes a file while its follow waits for its first turn leaves it nothing to read (#891)', async () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 1)]);
    const file = f.agent('a1', Array.from({ length: 20 }, () => turn(null, 1, 1, 1, 0, SIDE)), 't1');
    await readAgentsCachedAsync(f.main);
    const { result, bytes } = await bytesReadAsync(async () => {
      const pending = readSessionSpendAsync(f.main);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return [readSessionSpend(f.main), await pending];
    }, isAgentFile);
    assert.equal(bytes, fs.statSync(file).size);
    assert.equal(result[1]!.subagents, 60);
    assert.deepEqual(result[1], result[0]);
  });

  await ta('async: cold reads of three sessions never share an event-loop turn (#891)', async () => {
    const mains = [1, 2, 3].map(() => {
      const f = fixture([launch('t1'), launch('t2')]);
      f.agent('a1', turns('s', 10), 't1');
      f.agent('a2', turns('u', 10), 't2');
      return f.main;
    });
    const want = mains.map(m => oracle(m, 64));
    const clock = countTurns();
    const perTurn = new Map<number, number>();
    const { result } = await bytesReadAsync(() => Promise.all(mains.map(m => readSessionSpendAsync(m))), isAgentFile, n => {
      perTurn.set(clock.turns(), (perTurn.get(clock.turns()) ?? 0) + n);
    });
    clock.stop();
    assert.deepEqual(result, want);
    assert.ok(Math.max(...perTurn.values()) <= 64, `one turn read ${Math.max(...perTurn.values())} bytes`);
  });

  // ── #891: the meta files that pair a launch with its transcript ──
  const isMeta = (p: string): boolean => p.endsWith('.meta.json');
  const readers: [string, (main: string) => Promise<unknown>, (main: string) => unknown][] = [
    ['readSessionSpendAsync', m => readSessionSpendAsync(m), m => readSessionSpend(m)],
    ['readSubagentUsageAsync', m => readSubagentUsageAsync(m), m => readSubagentUsage(m)]
  ];
  for (const [name, read, sync] of readers) {
    await ta(`${name}: 20 subagents paired by meta file open at most one per turn, and none on the second read (#891)`, async () => {
      const ids = Array.from({ length: 20 }, (_, i) => `a${i}`);
      const f = fixture([...ids.map((_, i) => launch(`t${i}`)), launch('lost')]);
      ids.forEach((id, i) => f.agent(id, turns(id, 1), `t${i}`));
      const file = f.agent('nameless', turns('n', 1));
      fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), '{"agentType":"Explore"}');
      setWarmSliceMs(0);
      try {
        const clock = countTurns();
        const perTurn = new Map<number, number>();
        const first = await filesReadAsync(() => read(f.main), isMeta, () => { perTurn.set(clock.turns(), (perTurn.get(clock.turns()) ?? 0) + 1); });
        clock.stop();
        assert.equal(first.files.length, 21, 'each meta file once, the one without an id too');
        assert.equal(Math.max(...perTurn.values()), 1);
        const second = await filesReadAsync(() => read(f.main), isMeta);
        assert.deepEqual(second.files, []);
        assert.deepEqual(second.result, first.result);
        _resetSessionSpendCache();
        assert.deepEqual(first.result, sync(f.main));
      } finally {
        setWarmSliceMs(null);
      }
    });
  }

  await ta('a meta file remembered as naming no launch is read again once it is written anew, and a missing one is picked up when it appears (#891)', async () => {
    const f = fixture([launch('t1'), launch('t2')]);
    const [m1, m2] = ['a1', 'a2'].map(id => f.agent(id, turns(id, 1)).replace(/\.jsonl$/, '.meta.json'));
    const writeM1 = (text: string): void => { fs.writeFileSync(m1!, text); fs.utimesSync(m1!, 1_700_000_000, 1_700_000_000); };
    writeM1('{"toolUse');
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 0);
    writeM1('{"toolUseId":"t1"}'); // finished within the same mtime
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 3);
    fs.writeFileSync(m2, '{"toolUseId":"t2"}');
    assert.equal((await readSessionSpendAsync(f.main))!.subagents, 6);
  });

  await ta('async: launches that all name their agentId open no meta file (#891)', async () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 1)]);
    f.agent('a1', turns('s', 1), 't1');
    const { files, result } = await filesReadAsync(() => readSessionSpendAsync(f.main), isMeta);
    assert.deepEqual(files, []);
    assert.equal(result!.subagents, 3);
  });

  await ta('async: two overlapping reads of a cold session share one follow per file: each byte read once, still one slice per turn', async () => {
    const f = fixture([launch('t1'), launch('t2')]);
    const sizes = ['a1', 'a2'].map((id, i) => fs.statSync(f.agent(id, turns(id, 10), `t${i + 1}`)).size);
    const want = oracle(f.main, 64);
    assert.equal(want!.subagents, 60);
    const clock = countTurns();
    const perTurn = new Map<number, number>();
    const { result, bytes } = await bytesReadAsync(() => Promise.all([readSessionSpendAsync(f.main), readSessionSpendAsync(f.main)]), isAgentFile, n => {
      perTurn.set(clock.turns(), (perTurn.get(clock.turns()) ?? 0) + n);
    });
    clock.stop();
    assert.deepEqual(result, [want, want]);
    assert.equal(bytes, sizes[0] + sizes[1]);
    assert.ok(Math.max(...perTurn.values()) <= 64, `one turn read ${Math.max(...perTurn.values())} bytes`);
  });

  await ta('async: a sync read between two slices advances the same tally — nothing counted twice', async () => {
    const f = fixture([launch('t1')]);
    // No message.id: the id dedup would hide a record delivered twice.
    const file = f.agent('a1', Array.from({ length: 20 }, () => turn(null, 1, 1, 1, 0, SIDE)), 't1');
    const want = oracle(f.main, 64);
    assert.equal(want!.subagents, 60);
    let read = 0;
    const { result } = await bytesReadAsync(async () => {
      const pending = readSessionSpendAsync(f.main);
      while (read === 0) await nextTurn();
      assert.ok(read < fs.statSync(file).size, 'the async read must still be under way');
      const sync = readSessionSpend(f.main);
      return [sync, await pending];
    }, isAgentFile, n => { read += n; });
    assert.deepEqual(result, [want, want]);
  });

  await ta('async: a subagent file gone after the listing, or unreadable, is uncounted like the sync reader’s', async () => {
    const f = fixture([M2, launch('t1'), done('t1', 'a1', 10), launch('t2'), done('t2', 'a2', 10)]);
    f.agent('a1', turns('s', 10));
    const gone = f.agent('a2', turns('g', 10));
    _setSpendSliceBytes(64);
    const { result } = await bytesReadAsync(() => readSessionSpendAsync(f.main), isAgentFile, () => fs.rmSync(gone, { force: true }));
    assert.deepEqual(result, { main: 6, subagents: 30, total: 36, compactions: 0, uncountedSubagents: 1 });
    assert.deepEqual(result, oracle(f.main, 64));

    fs.mkdirSync(gone); // readdir lists it and the read fails with EISDIR
    assert.deepEqual(await readSessionSpendAsync(f.main), result);
  });

  await ta('async: a read failure mid-file loses nothing — the next read resumes at the last whole line', async () => {
    const f = fixture([launch('t1'), done('t1', 'a1', 10)]);
    f.agent('a1', Array.from({ length: 20 }, () => turn(null, 1, 1, 1, 0, SIDE)));
    const want = oracle(f.main, 64);
    const failed = await withReadFaultAsync(() => readSessionSpendAsync(f.main), isAgentFile, 10);
    assert.equal(failed!.subagents, 0);
    assert.equal(failed!.uncountedSubagents, 1);
    assert.deepEqual(await readSessionSpendAsync(f.main), want);
  });

  await ta('async: an unreadable session is null', async () => {
    assert.equal(await readSessionSpendAsync(path.join(os.tmpdir(), 'cad-session-spend-gone', 'x.jsonl')), null);
  });

  await ta('readSubagentUsageAsync deep-equals readSubagentUsage, orphans in and non-files out, one slice per turn', async () => {
    const f = fixture([]);
    assert.deepEqual(await readSubagentUsageAsync(f.main), [], 'no subagents dir');
    f.agent('a1', turns('s', 20), 't1');
    const other = f.agent('orphan', turns('o', 5));
    fs.mkdirSync(path.join(path.dirname(other), 'agent-dir.jsonl'));
    const want = readSubagentUsage(f.main);
    assert.deepEqual(want.map(u => [u.agentId, u.toolUseId, u.usage.input]).sort(), [['a1', 't1', 20], ['orphan', null, 5]]);
    _resetSessionSpendCache();
    _setSpendSliceBytes(64);
    const clock = countTurns();
    const perTurn = new Map<number, number>();
    const { result } = await bytesReadAsync(() => readSubagentUsageAsync(f.main), isAgentFile, n => {
      perTurn.set(clock.turns(), (perTurn.get(clock.turns()) ?? 0) + n);
    });
    clock.stop();
    assert.deepEqual(result, want);
    assert.ok(Math.max(...perTurn.values()) <= 64, `one turn read ${Math.max(...perTurn.values())} bytes`);
  });

  await ta('sinceMs: a copy counts only what it wrote itself — turns, compactions and lost subagents of the original stay out', async () => {
    const at = (rec: object, timestamp: string): object => ({ ...rec, timestamp });
    const fx = fixture([
      at(turn('m1', 1000, 100, 10, 5), '2026-11-05T10:00:00Z'),
      at(BOUNDARY, '2026-11-05T10:00:30Z'),
      launch('toolu_1'), done('toolu_1', null, 5000),
      at(turn('m2', 2000, 200, 20, 5), '2026-11-05T10:02:00Z'),
      at(turn('m3', 30, 3, 0, 5), '2026-11-05T12:00:00Z')
    ]);
    const cut = Date.parse('2026-11-05T11:00:00Z');
    assert.deepStrictEqual(await readSessionSpendAsync(fx.main, cut), { main: 33, subagents: 0, total: 33, compactions: 0, uncountedSubagents: 0 });
    fs.appendFileSync(fx.main, line(at(turn('m4', 7, 0, 0, 0), '2026-11-05T12:01:00Z')));
    assert.strictEqual((await readSessionSpendAsync(fx.main, cut))?.main, 40);
    assert.deepStrictEqual(await readSessionSpendAsync(fx.main), readSessionSpend(fx.main));
    assert.strictEqual((await readSessionSpendAsync(fx.main))?.main, 3370);
    fx.agent('own', turns('s', 3), 'toolu_2');
    for (const rec of [at(launch('toolu_2'), '2026-11-05T12:02:00Z'), at(done('toolu_2', 'own', 3), '2026-11-05T12:03:00Z'), at(BOUNDARY, '2026-11-05T12:04:00Z')]) {
      fs.appendFileSync(fx.main, line(rec));
    }
    const own = await readSessionSpendAsync(fx.main, cut);
    assert.deepStrictEqual([own?.subagents, own?.compactions], [9, 1], 'what the copy started itself counts');
  });

  // ── #855: the poll reads every listed session in the same order each tick, so the caches must hold them all ──
  const isTranscript = (p: string): boolean => p.endsWith('.jsonl');
  /** `n` sessions of one turn and one finished subagent each: 66 main and 6 subagent tokens. */
  const sessions = (n: number): { main: string; size: number }[] => Array.from({ length: n }, () => {
    const f = fixture([M1, M2, launch('t1'), done('t1', 'a1', 6)]);
    const agent = f.agent('a1', turns('s', 2));
    return { main: f.main, size: fs.statSync(f.main).size + fs.statSync(agent).size };
  });
  const pass = (mains: string[]) => bytesReadAsync(async () => {
    const totals: (number | undefined)[] = [];
    for (const main of mains) totals.push((await readSessionSpendAsync(main))?.total);
    return totals;
  }, isTranscript);

  await ta('async: 50 sessions read in the same order: the second and third pass read 0 bytes, and a grown one costs its new record only', async () => {
    const all = sessions(50);
    const mains = all.map(s => s.main);
    const want = mains.map(() => 72);
    const cold = await pass(mains);
    assert.deepEqual(cold.result, want);
    assert.equal(cold.bytes, all.reduce((sum, s) => sum + s.size, 0));
    for (const nth of ['second', 'third']) {
      const again = await pass(mains);
      assert.equal(again.bytes, 0, `the ${nth} pass read ${again.bytes} bytes`);
      assert.deepEqual(again.result, want);
    }
    const appended = line(M3);
    fs.appendFileSync(mains[20], appended);
    const grown = await pass(mains);
    assert.equal(grown.bytes, Buffer.byteLength(appended));
    assert.deepEqual(grown.result, want.map((n, i) => (i === 20 ? n + 15 : n)));
  });

  await ta('async: past SESSION_CACHE_MAX sessions the oldest is read again from byte 0, the newest is not', async () => {
    const all = sessions(SESSION_CACHE_MAX + 1);
    await pass(all.map(s => s.main));
    assert.equal((await pass([all[SESSION_CACHE_MAX].main])).bytes, 0);
    assert.equal((await pass([all[1].main])).bytes, 0, 'only the oldest goes');
    assert.equal((await pass([all[0].main])).bytes, all[0].size);
  });

  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  return results.length - ok;
}
