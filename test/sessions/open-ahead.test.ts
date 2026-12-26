/**
 * Slow opens stay off the event loop. An on-access scanner on this machine held single opens 45–102 ms (2026-12-03). The poll's warms open a cold file
 * asynchronously before their synchronous read (`openAhead`, #721). The two startup passes, which cover every project dir and every desktop record, open
 * each file once and read all of it through that handle. A file a warm's cache already holds is not opened, so a warm poll opens nothing extra.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openAhead, openAheadCount, resetOpenAheadCount } from '../../server/lib/open-ahead.js';
import { readCwds, readTranscript, resetOriginCache, resetTranscriptMemo, warmLaunchCwds, warmTranscripts } from '../../server/lib/transcript.js';
import { desktopClassifications, desktopStoreIds, resetArchivedCache, warmDesktopStore } from '../../server/lib/archived.js';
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

  /** Run `fn` and list what it opened under `root`, synchronously (on the event loop) and asynchronously; `handles` collects what the latter gave. */
  const opensUnder = async (root: string, fn: () => Promise<void>, handles: fsp.FileHandle[] = []): Promise<{ sync: string[]; async: string[] }> => {
    const seen = { sync: [] as string[], async: [] as string[] };
    const real = { openSync: fs.openSync, readFileSync: fs.readFileSync, open: fsp.open };
    const note = (list: string[], file: unknown): void => { if (String(file).startsWith(root)) list.push(path.basename(String(file))); };
    fs.openSync = ((...a: Parameters<typeof fs.openSync>) => { note(seen.sync, a[0]); return real.openSync(...a); }) as typeof fs.openSync;
    fs.readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => { note(seen.sync, a[0]); return real.readFileSync(...a); }) as typeof fs.readFileSync;
    fsp.open = (async (...a: Parameters<typeof fsp.open>) => {
      note(seen.async, a[0]);
      const handle = await real.open(...a);
      if (String(a[0]).startsWith(root)) handles.push(handle);
      return handle;
    }) as typeof fsp.open;
    try { await fn(); } finally { fs.openSync = real.openSync; fs.readFileSync = real.readFileSync; fsp.open = real.open; }
    seen.sync.sort(); seen.async.sort();
    return seen;
  };

  check(await testAsync('openAhead opens and closes a file, and resolves without rejecting for a missing one', async () => {
    resetOpenAheadCount();
    const root = tmp();
    const f = transcript(root, 'a.jsonl', '/o/a');
    const handles: fsp.FileHandle[] = [];
    const opens = await opensUnder(root, async () => { await openAhead(f); await openAhead(path.join(root, 'absent.jsonl')); }, handles);
    assert.deepStrictEqual(opens, { sync: [], async: ['a.jsonl', 'absent.jsonl'] });
    // Node sets a handle's fd to -1 when it closes.
    assert.deepStrictEqual(handles.map(h => h.fd), [-1], 'the one file that opened was left open');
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

  /* ------------------------------------------------ the two startup passes: one asynchronous open per file, none on the event loop */

  check(await testAsync('warmDesktopStore opens each unclassified record once, off the event loop, and nothing on a pass that finds them classified', async () => {
    const root = tmp();
    const dir = path.join(root, 'install-1', 'account-1');
    fs.mkdirSync(dir, { recursive: true });
    const record = (name: string, body: unknown): void => fs.writeFileSync(path.join(dir, `local_${name}.json`), typeof body === 'string' ? body : JSON.stringify(body));
    record('live', { cliSessionId: 'live', isArchived: false });
    record('archived', { cliSessionId: 'archived', isArchived: true });
    // The flag and the id lie past the 8 KB prefix, so only a full parse settles it.
    record('deep', { pad: 'x'.repeat(20_000), cliSessionId: 'deep', isArchived: true });
    record('torn', '{"cliSessionId":"torn","isArchi');
    resetArchivedCache();
    const names = ['local_archived.json', 'local_deep.json', 'local_live.json', 'local_torn.json'];
    assert.deepStrictEqual(await opensUnder(root, () => warmDesktopStore({ root })), { sync: [], async: names });
    assert.deepStrictEqual(await opensUnder(root, () => warmDesktopStore({ root })), { sync: [], async: [] }, 'a classified record was opened again');
    const warm = desktopStoreIds({ root });
    assert.strictEqual(desktopClassifications(), names.length, 'the sweep classified nothing itself');
    assert.deepStrictEqual([[...warm.archived].sort(), [...warm.live]], [['archived', 'deep'], ['live']]);
    resetArchivedCache();
    assert.deepStrictEqual(desktopStoreIds({ root }), warm, 'a cold sweep reaches the same verdicts');
    resetArchivedCache();
  }));

  check(await testAsync('warmProjectCwds opens each dir\'s newest transcript once, off the event loop, and nothing on a pass that finds them cached', async () => {
    const root = tmp();
    transcript(path.join(root, '-p-a'), 's1.jsonl', '/p/a');
    // Past the 256 KB tail, so the launch cwd needs the head as well: still one open.
    const big = transcript(path.join(root, '-p-b'), 's2.jsonl', '/p/b');
    fs.appendFileSync(big, line({ type: 'user', cwd: '/p/b/sub', message: { role: 'user', content: 'x'.repeat(400_000) } }) + line({ type: 'system', cwd: '/p/b/sub' }));
    resetProjectCwdsCache(); resetListingCache();
    assert.deepStrictEqual(await opensUnder(root, () => warmProjectCwds({ root })), { sync: [], async: ['s1.jsonl', 's2.jsonl'] });
    assert.deepStrictEqual(await opensUnder(root, () => warmProjectCwds({ root })), { sync: [], async: [] }, 'a cached transcript was opened again');
    resetProjectCwdsCache(); resetListingCache();
  }));

  check(await testAsync('readCwds answers the two cwds readTranscript does', async () => {
    const d = tmp();
    const write = (name: string, text: string): string => { const f = path.join(d, name); fs.writeFileSync(f, text); return f; };
    const pad = line({ type: 'user', message: { role: 'user', content: 'é'.repeat(200_000) } });
    const cases: [string, string, unknown][] = [
      ['one cwd', transcript(d, 'one.jsonl', '/c/one'), { originCwd: '/c/one', cwd: '/c/one' }],
      ['moved', write('moved.jsonl', line({ cwd: '/c/a' }) + line({ cwd: '/c/b' }) + line({ type: 'mode' })), { originCwd: '/c/a', cwd: '/c/b' }],
      ['past the tail', write('big.jsonl', line({ cwd: '/c/a' }) + line({ cwd: '/c/mid' }) + pad + line({ cwd: '/c/z' })), { originCwd: '/c/a', cwd: '/c/z' }],
      ['only below the first window', write('head.jsonl', line({ cwd: '/c/a' }) + pad + line({ type: 'mode' })), { originCwd: '/c/a', cwd: '/c/a' }],
      ['a large last record', write('last.jsonl', line({ cwd: '/c/a' }) + line({ cwd: '/c/b' }) + pad), { originCwd: '/c/a', cwd: '/c/b' }],
      ['past the largest window', write('huge.jsonl', line({ cwd: '/c/a' }) + line({ type: 'user', pad: 'x'.repeat(5_000_000) })), { originCwd: '/c/a', cwd: null }],
      ['torn lines and an empty cwd', write('torn.jsonl', '{"cwd":"/no\n' + line({ cwd: '/c/a' }) + line({ cwd: '' }) + '{"cwd":"/half'), { originCwd: '/c/a', cwd: '/c/a' }],
      ['none', write('none.jsonl', line({ type: 'mode' })), { originCwd: null, cwd: null }],
      ['empty', write('empty.jsonl', ''), { originCwd: null, cwd: null }],
      ['missing', path.join(d, 'absent.jsonl'), null],
      ['a directory', d, null]
    ];
    for (const [name, file, expected] of cases) {
      resetTranscriptMemo(); resetOriginCache();
      const full = readTranscript(file);
      assert.deepStrictEqual(full && { originCwd: full.originCwd, cwd: full.cwd }, expected, `${name}: readTranscript`);
      resetTranscriptMemo(); resetOriginCache();
      assert.deepStrictEqual(await readCwds(file), expected, `${name}: readCwds`);
    }
    resetTranscriptMemo(); resetOriginCache();
  }));

  console.log(`\nopenAhead: ${ok}/${total} passed`);
  return total - ok;
}
