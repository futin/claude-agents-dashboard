/** `buildSessionRowAsync` (server/lib/session-row.ts): the row is `sessionFromRef`'s, and the four readers behind it are warmed before it is built. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { bytesRead } from '../fs-bytes.js';
import { parkedParent, plantSubagents } from '../parked-parent.js';
import { readAgentsCached } from '../../server/lib/agents-cache.js';
import { sessionFromRef, subagentCheckStats } from '../../server/lib/scan.js';
import type { RowOptions, TranscriptRef } from '../../server/lib/scan.js';
import { buildSessionRowAsync } from '../../server/lib/session-row.js';
import { readSessionTasks, taskCacheStats } from '../../server/lib/tasks.js';
import { setWarmSliceMs, transcriptMemoStats } from '../../server/lib/transcript.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const NOW = Date.parse('2026-07-01T10:05:00Z');
const OPTS: RowOptions = { now: NOW, activeWindowMin: 10, liveCwds: null, lessons: null };

/** One transcript in its own project dir, so no cache entry of another test can hold it. */
function plant(): TranscriptRef {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-row-')), '-x-proj');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'row-1.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', cwd: '/x/proj', timestamp: '2026-07-01T10:00:00Z', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', cwd: '/x/proj', timestamp: '2026-07-01T10:00:01Z', message: { id: 'm1', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 1 }, stop_reason: 'end_turn' } },
    { type: 'custom-title', customTitle: 'my-name', sessionId: 'row-1' }
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const { mtimeMs, size } = fs.statSync(file);
  return { file, dirName: '-x-proj', id: 'row-1', mtimeMs, size };
}

export async function run(): Promise<number> {
  console.log('\n=== one Session row by ref (lib/session-row.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('the row is the one sessionFromRef builds from the same ref and options', async () => {
    const ref = plant();
    const row = await buildSessionRowAsync(ref, OPTS);
    assert.strictEqual(row?.id, 'row-1');
    assert.strictEqual(row?.sessionName, 'my-name');
    assert.deepStrictEqual(row, sessionFromRef(ref, OPTS));
  }));

  check(await testAsync('the task fold, the tail memo and the agents fold are all warmed by the sliced readers, so the build re-reads nothing', async () => {
    const ref = plant();
    const tasks = taskCacheStats(), memo = transcriptMemoStats();
    await buildSessionRowAsync(ref, OPTS);
    const size = fs.statSync(ref.file).size;
    assert.strictEqual(taskCacheStats().warmBytesRead - tasks.warmBytesRead, size, 'the task fold was not warmed');
    assert.strictEqual(taskCacheStats().bytesRead - tasks.bytesRead, size, 'the row build folded tasks a second time');
    assert.strictEqual(transcriptMemoStats().warmScans - memo.warmScans, 1, 'the tail memo was not warmed');
    assert.strictEqual(bytesRead(() => { readAgentsCached(ref.file); readSessionTasks(ref.file, null); }, p => p === ref.file).bytes, 0, 'a fold was left cold');
  }));

  check(await testAsync('a parked parent with 10 fresh finished subagents: the row\'s warm parses all 10, one per turn, and the build after it parses 0 (#891)', async () => {
    const ref = plant();
    fs.writeFileSync(ref.file, parkedParent('2026-07-01T10:04:00Z').map(r => JSON.stringify(r)).join('\n') + '\n');
    const { mtimeMs, size } = fs.statSync(ref.file);
    plantSubagents(ref.file, 10, NOW - 60_000);
    const before = subagentCheckStats();
    let most = 0;
    let seen = before.reads;
    let on = true;
    const tick = (): void => { if (!on) return; const { reads } = subagentCheckStats(); most = Math.max(most, reads - seen); seen = reads; setImmediate(tick); };
    setImmediate(tick);
    setWarmSliceMs(0);
    try {
      const row = await buildSessionRowAsync({ ...ref, mtimeMs, size }, OPTS);
      const after = subagentCheckStats();
      assert.deepStrictEqual([after.warmReads - before.warmReads, after.reads - before.reads], [10, 10]);
      assert.strictEqual(most, 1, 'one subagent file per turn');
      assert.strictEqual(row?.status, 'incomplete');
    } finally { on = false; setWarmSliceMs(null); }
  }));

  check(await testAsync('an unreadable transcript answers null, not a rejection', async () => {
    const ref = plant();
    fs.rmSync(ref.file);
    assert.strictEqual(await buildSessionRowAsync(ref, OPTS), null);
  }));

  console.log(`\nsession row: ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
