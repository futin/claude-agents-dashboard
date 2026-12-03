/**
 * The async head and tail warms the sessions poll runs before its synchronous scan (#721): `warmLaunchCwds` fills the origin cache `scanCandidates`
 * reads, `warmTranscripts` fills the tail memo `scanSessions` reads, each yielding to the event loop between files so a cold poll never holds it for the
 * whole lookback.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as tr from '../../server/lib/transcript.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A transcript whose first record carries `cwd`, followed by one user turn. */
function transcript(cwd: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tw-'));
  const file = path.join(dir, 's.jsonl');
  const line = (r: unknown): string => JSON.stringify(r) + '\n';
  fs.writeFileSync(file, line({ type: 'attachment', cwd, timestamp: '2026-09-01T10:00:00Z' })
    + line({ type: 'user', cwd, message: { role: 'user', content: 'hi' }, timestamp: '2026-09-01T10:01:00Z' }));
  return file;
}
const refOf = (file: string): { file: string; size: number } => ({ file, size: fs.statSync(file).size });

/** True when a setImmediate queued before `start()` ran before the promise it returns settled — the warm yielded at least once. */
async function yieldsBeforeSettling(start: () => Promise<void>): Promise<boolean> {
  const order: string[] = [];
  setImmediate(() => order.push('immediate'));
  await start().then(() => order.push('warm'));
  await new Promise(r => setImmediate(r));
  return order[0] === 'immediate';
}

export async function run(): Promise<number> {
  console.log('\n=== transcript.ts async warms ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('warmLaunchCwds reads each head once, so a later launchCwd at the same size reads none', async () => {
    tr.resetOriginCache();
    const files = ['/w/a', '/w/b', '/w/c'].map(transcript);
    await tr.warmLaunchCwds(files.map(refOf));
    assert.deepStrictEqual({ ...tr.originCacheStats() }, { entries: 3, headReads: 3, warmHeadReads: 3 });
    assert.deepStrictEqual(files.map(f => tr.launchCwd(f, refOf(f).size)), ['/w/a', '/w/b', '/w/c']);
    assert.strictEqual(tr.originCacheStats().headReads, 3, 'the warm already read every head');
    tr.resetOriginCache();
  }));

  check(await testAsync('warmLaunchCwds yields between files: a setImmediate queued first runs before it settles', async () => {
    tr.resetOriginCache();
    tr.setWarmSliceMs(0);
    try {
      const refs = ['/y/a', '/y/b'].map(transcript).map(refOf);
      assert.strictEqual(await yieldsBeforeSettling(() => tr.warmLaunchCwds(refs)), true);
    } finally { tr.setWarmSliceMs(null); tr.resetOriginCache(); }
  }));

  check(await testAsync('warmTranscripts scans each tail once; a later readTranscript is a memo hit', async () => {
    tr.resetTranscriptMemo();
    const files = ['/m/a', '/m/b'].map(transcript);
    await tr.warmTranscripts(files);
    assert.deepStrictEqual({ ...tr.transcriptMemoStats() }, { scans: 2, hits: 0, entries: 2, warmScans: 2 });
    assert.strictEqual(tr.readTranscript(files[0])!.cwd, '/m/a');
    assert.strictEqual(tr.transcriptMemoStats().scans, 2, 'served from the memo the warm filled');
    assert.strictEqual(tr.transcriptMemoStats().hits, 1);
    tr.resetTranscriptMemo();
  }));

  check(await testAsync('warmTranscripts yields between files: a setImmediate queued first runs before it settles', async () => {
    tr.resetTranscriptMemo();
    tr.setWarmSliceMs(0);
    try {
      const files = ['/z/a', '/z/b'].map(transcript);
      assert.strictEqual(await yieldsBeforeSettling(() => tr.warmTranscripts(files)), true);
    } finally { tr.setWarmSliceMs(null); tr.resetTranscriptMemo(); }
  }));

  check(await testAsync('both warms resolve over a missing file, remembering nothing for it', async () => {
    tr.resetOriginCache();
    tr.resetTranscriptMemo();
    const gone = path.join(os.tmpdir(), `cad-tw-gone-${process.pid}.jsonl`);
    await tr.warmLaunchCwds([{ file: gone, size: 10 }]);
    await tr.warmTranscripts([gone]);
    assert.strictEqual(tr.originCacheStats().entries, 0);
    assert.strictEqual(tr.transcriptMemoStats().entries, 0);
  }));

  console.log(`\ntranscript warms: ${ok}/${total} passed`);
  return total - ok;
}
