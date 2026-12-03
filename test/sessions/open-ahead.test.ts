/**
 * `openAhead` (#721): each async warm opens a cold file asynchronously before its synchronous read, so an open that is slow on this machine — an
 * on-access scanner held single opens 45–102 ms (2026-12-03) — waits on the threadpool, and the read's own `openSync` then finds the verdict cached.
 * A file the warm's cache already holds is not opened ahead, so a warm poll opens nothing extra.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openAhead, openAheadCount, resetOpenAheadCount } from '../../server/lib/open-ahead.js';
import { resetOriginCache, resetTranscriptMemo, warmLaunchCwds, warmTranscripts } from '../../server/lib/transcript.js';
import { resetArchivedCache, warmDesktopStore } from '../../server/lib/archived.js';
import { resetProjectCwdsCache, warmProjectCwds } from '../../server/lib/management.js';
import { resetTaskCache, warmSessionTasks } from '../../server/lib/tasks.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const line = (r: unknown): string => JSON.stringify(r) + '\n';
/** A transcript in `dir` whose records carry `cwd`. */
function transcript(dir: string, name: string, cwd: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, line({ type: 'attachment', cwd, timestamp: '2026-09-01T10:00:00Z' })
    + line({ type: 'user', cwd, message: { role: 'user', content: 'hi' }, timestamp: '2026-09-01T10:01:00Z' }));
  return file;
}
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'cad-oa-'));

export async function run(): Promise<number> {
  console.log('\n=== openAhead (lib/open-ahead.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('openAhead opens and closes a file, and resolves without rejecting for a missing one', async () => {
    resetOpenAheadCount();
    const f = transcript(tmp(), 'a.jsonl', '/o/a');
    await openAhead(f);
    await openAhead(path.join(os.tmpdir(), 'cad-oa-absent-' + process.pid));
    assert.strictEqual(openAheadCount(), 2);
  }));

  check(await testAsync('warmLaunchCwds opens each cold head ahead, and nothing once the origin cache holds them', async () => {
    resetOriginCache(); resetOpenAheadCount();
    const d = tmp();
    const refs = ['a', 'b', 'c'].map(n => transcript(d, n + '.jsonl', '/o/' + n)).map(file => ({ file, size: fs.statSync(file).size }));
    await warmLaunchCwds(refs);
    assert.strictEqual(openAheadCount(), 3);
    await warmLaunchCwds(refs);
    assert.strictEqual(openAheadCount(), 3, 'a cached head was opened ahead');
    resetOriginCache();
  }));

  check(await testAsync('warmTranscripts opens each cold tail ahead, and nothing once the memo holds them', async () => {
    resetTranscriptMemo(); resetOpenAheadCount();
    const d = tmp();
    const files = ['a', 'b'].map(n => transcript(d, n + '.jsonl', '/t/' + n));
    await warmTranscripts(files);
    assert.strictEqual(openAheadCount(), 2);
    await warmTranscripts(files);
    assert.strictEqual(openAheadCount(), 2, 'a memoised tail was opened ahead');
    resetTranscriptMemo();
  }));

  check(await testAsync('warmSessionTasks opens a cold file ahead, and nothing once its fold is current', async () => {
    resetTaskCache(); resetOpenAheadCount();
    const f = transcript(tmp(), 'k.jsonl', '/k');
    await warmSessionTasks([f]);
    assert.strictEqual(openAheadCount(), 1);
    await warmSessionTasks([f]);
    assert.strictEqual(openAheadCount(), 1, 'a folded file was opened ahead');
    resetTaskCache();
  }));

  check(await testAsync('warmDesktopStore opens each unclassified record ahead, and nothing on a pass that finds them classified', async () => {
    const root = tmp();
    const dir = path.join(root, 'install-1', 'account-1');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, `local_o${i}.json`), JSON.stringify({ sessionId: `local_o${i}`, cliSessionId: `o${i}`, isArchived: false }));
    resetArchivedCache(); resetOpenAheadCount();
    await warmDesktopStore({ root });
    assert.strictEqual(openAheadCount(), 3);
    await warmDesktopStore({ root });
    assert.strictEqual(openAheadCount(), 3, 'a classified record was opened ahead');
    resetArchivedCache();
  }));

  check(await testAsync('warmProjectCwds opens each dir\'s newest transcript ahead, and nothing on a pass that finds them cached', async () => {
    const root = tmp();
    transcript(path.join(root, '-p-a'), 's1.jsonl', '/p/a');
    transcript(path.join(root, '-p-b'), 's2.jsonl', '/p/b');
    resetProjectCwdsCache(); resetListingCache(); resetOpenAheadCount();
    await warmProjectCwds({ root });
    assert.strictEqual(openAheadCount(), 2);
    await warmProjectCwds({ root });
    assert.strictEqual(openAheadCount(), 2, 'a cached transcript was opened ahead');
    resetProjectCwdsCache(); resetListingCache();
  }));

  console.log(`\nopenAhead: ${ok}/${total} passed`);
  return total - ok;
}
