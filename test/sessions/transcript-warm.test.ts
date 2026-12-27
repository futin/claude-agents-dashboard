/**
 * The async head and tail warms the sessions poll runs before its synchronous scan (#721): `warmLaunchCwds` fills the origin cache `scanCandidates`
 * reads, `warmTranscripts` fills the tail memo `scanSessions` reads, each yielding to the event loop between files so a cold poll never holds it for the
 * whole lookback. For a file larger than the tail window `warmTranscripts` also walks it once, a chunk per turn, for the title, the model identity and the
 * compaction together (`warmRecordCaches`, #948).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { COMPACT_MARKER, boundaries, resetCompactHistoryCache, resolveCompactPreTokens } from '../../server/lib/compact-history.js';
import { MODEL_MARKER, identities, resetModelIdentityCache, resolveModelIdentity } from '../../server/lib/model-identity.js';
import { CHUNK_BYTES, RECORD_SLACK, warmRecordCaches } from '../../server/lib/record-cache.js';
import { TITLE_MARKER, resetTitleCache, resolveSessionTitle, titles } from '../../server/lib/title-cache.js';
import * as tr from '../../server/lib/transcript.js';
import { turnsDuring } from '../count-turns.js';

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

const twelve = (prefix: string): string[] => Array.from({ length: 12 }, (_, i) => transcript(`/${prefix}/${i}`));

const line = (r: unknown): string => JSON.stringify(r) + '\n';
const TITLE = (t: string): string => line({ type: 'custom-title', customTitle: t, sessionId: 'x' });
const MODEL = line({ type: 'attachment', attachment: { type: 'model', identity: { modelId: 'claude-opus-5[1m]' } } });
const COMPACT = line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 268844 } });
const TURN = line({
  type: 'assistant', cwd: '/p', version: '2.1.0', timestamp: '2026-09-01T10:00:00Z',
  message: { role: 'assistant', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 9 }, content: [{ type: 'tool_use', name: 'Edit', input: {} }] }
});
const MB = 1024 * 1024;

/** Whole records of filler, exactly `bytes` long. */
function filler(bytes: number): string {
  const one = line({ pad: 'x'.repeat(989) });          // 1000 bytes and its newline
  assert.strictEqual(one.length, 1000);
  const last = 1000 + (bytes % 1000);
  return one.repeat(Math.floor(bytes / 1000) - 1) + line({ pad: 'x'.repeat(last - 11) });
}

/** A transcript of `body` and one finished turn at its end. */
function large(body: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tw-')), 's.jsonl');
  fs.writeFileSync(file, body + TURN);
  return file;
}

const CACHES = [titles, identities, boundaries];
const walk = (file: string): Promise<void> => warmRecordCaches(file, CACHES, tr.DEFAULT_TAIL_BYTES);
function resetRecords(): void {
  tr.resetTranscriptMemo();
  resetTitleCache();
  resetModelIdentityCache();
  resetCompactHistoryCache();
}
const total3 = (key: 'entries' | 'fullScans' | 'gapScans' | 'bytesScanned'): number => CACHES.reduce((n, c) => n + c.stats()[key], 0);
/** What the three caches answer for `file` when its tail window holds none of the records. */
function answers(file: string): { title: string | null; model: string | null; compactedAt: number | null } {
  const { size } = fs.statSync(file);
  const tailStart = Math.max(0, size - tr.DEFAULT_TAIL_BYTES);
  return {
    title: resolveSessionTitle(file, null, tailStart, size),
    model: resolveModelIdentity(file, null, tailStart, size),
    compactedAt: resolveCompactPreTokens(file, null, tailStart, size)
  };
}
const turn = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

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

  check(await testAsync('warmLaunchCwds yields after every file: a pass over 12 cached heads takes 12 turns', async () => {
    tr.resetOriginCache();
    tr.setWarmSliceMs(0);
    try {
      const refs = twelve('y').map(refOf);
      await tr.warmLaunchCwds(refs);
      // The first pass waits in `openAhead` as well; this one opens nothing, so its yields are its only waits.
      const turns = await turnsDuring(() => tr.warmLaunchCwds(refs));
      assert.ok(turns >= 12, `12 files took ${turns} turns`);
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

  check(await testAsync('warmTranscripts yields after every file: a pass over 12 memoised tails takes 12 turns', async () => {
    tr.resetTranscriptMemo();
    tr.setWarmSliceMs(0);
    try {
      const files = twelve('z');
      await tr.warmTranscripts(files);
      const turns = await turnsDuring(() => tr.warmTranscripts(files));
      assert.ok(turns >= 12, `12 files took ${turns} turns`);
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

  check(await testAsync('one walk: an untitled 4 MB transcript is read once for all three caches, a chunk per turn, and a later read scans nothing (#948)', async () => {
    const file = large(filler(4 * MB));
    const { size } = fs.statSync(file);
    const chunks = Math.ceil(size / CHUNK_BYTES);
    resetRecords();
    await tr.warmTranscripts([file]);
    const read = total3('bytesScanned');
    assert.ok(read >= size && read <= size + chunks * RECORD_SLACK, `read ${read} bytes of ${size}`);
    assert.deepStrictEqual({ entries: total3('entries'), full: total3('fullScans'), gap: total3('gapScans') }, { entries: 3, full: 3, gap: 0 });

    tr.resetTranscriptMemo();
    assert.strictEqual(tr.readTranscript(file)!.sessionName, null);
    assert.deepStrictEqual({ full: total3('fullScans'), gap: total3('gapScans'), read: total3('bytesScanned') }, { full: 3, gap: 0, read });

    resetRecords();
    const turns = await turnsDuring(() => walk(file));
    assert.ok(turns >= chunks, `${chunks} chunks took ${turns} turns`);
    resetRecords();
  }));

  // A record cut `at` bytes in by the walk's second chunk border, counted from the end of the file.
  const straddling = (record: string, at: number): string => filler(MB) + record + filler(2 * CHUNK_BYTES + at - record.length - TURN.length);
  const insideMarker = TITLE('Cut').indexOf('"custom-title"') + 5;
  // The three records as a tool call's input: nested, not quoted, so their markers stand in the bytes unescaped.
  const decoy = line({
    type: 'assistant',
    message: { role: 'assistant', content: [TITLE('no'), MODEL, COMPACT].map(r => ({ type: 'tool_use', name: 'Write', input: JSON.parse(r) })) }
  });
  for (const marker of [TITLE_MARKER, MODEL_MARKER, COMPACT_MARKER]) assert.ok(decoy.includes(marker), `the decoy must hold ${marker}`);
  const none = { title: null, model: null, compactedAt: null };
  const same: [string, string, ReturnType<typeof answers>][] = [
    ['none present', filler(2 * MB), none],
    ['all near the start', TITLE('Deep') + MODEL + COMPACT + filler(2 * MB), { title: 'Deep', model: 'claude-opus-5[1m]', compactedAt: 268844 }],
    ['only the title', filler(MB) + TITLE('Older') + TITLE('Newer') + filler(MB), { ...none, title: 'Newer' }],
    ['a title whose marker lies across a chunk border', straddling(TITLE('Cut'), insideMarker), { ...none, title: 'Cut' }],
    ['a model attachment that starts below a chunk border', straddling(MODEL, 4), { ...none, model: 'claude-opus-5[1m]' }],
    ['the marker text inside a message body', TITLE('Real') + MODEL + COMPACT + filler(100_000) + decoy + filler(MB),
      { title: 'Real', model: 'claude-opus-5[1m]', compactedAt: 268844 }],
  ];
  for (const [name, body, want] of same) {
    check(await testAsync(`one walk gives what the synchronous path gives: ${name} (#948)`, async () => {
      const file = large(body);
      resetRecords();
      assert.deepStrictEqual(answers(file), want, 'the synchronous path');
      resetRecords();
      await walk(file);
      const scans = total3('fullScans');
      assert.deepStrictEqual(answers(file), want, 'after the walk');
      assert.strictEqual(total3('fullScans') + total3('gapScans'), scans, 'the answers came from the walk');
      resetRecords();
    }));
  }

  check(await testAsync('one walk stops at the chunk that holds the last of the three records (#948)', async () => {
    const file = large(filler(4 * MB) + TITLE('T') + MODEL + COMPACT + filler(tr.DEFAULT_TAIL_BYTES));
    resetRecords();
    await walk(file);
    assert.ok(total3('bytesScanned') <= CHUNK_BYTES, `read ${total3('bytesScanned')} bytes`);
    assert.strictEqual(answers(file).title, 'T');
    resetRecords();
  }));

  check(await testAsync('a transcript truncated during the walk leaves no entry, and the next read gives the right values (#948)', async () => {
    const file = large(TITLE('Before') + filler(4 * MB));
    resetRecords();
    const walking = walk(file);
    await turn();
    await turn();
    fs.writeFileSync(file, TITLE('After') + filler(MB) + TURN);
    await walking;
    assert.strictEqual(total3('entries'), 0);
    assert.ok(total3('bytesScanned') < 4 * MB, 'the walk had not finished');
    assert.strictEqual(tr.readTranscript(file)!.sessionName, 'After');
    resetRecords();
  }));

  check(await testAsync('a transcript truncated during a gap walk drops the entry it had (#948)', async () => {
    const file = large(TITLE('Before') + filler(MB));
    resetRecords();
    await walk(file);
    fs.appendFileSync(file, filler(3 * MB));
    const walking = walk(file);
    await turn();
    // Cut above where the walk stands, so its next read is still full: only the file's size tells.
    fs.truncateSync(file, fs.statSync(file).size - 1000);
    await walking;
    assert.strictEqual(total3('entries'), 0);
    resetRecords();
  }));

  check(await testAsync('a transcript deleted, or replaced by another file, during the walk leaves no entry (#948)', async () => {
    for (const replace of [false, true]) {
      const file = large(TITLE('Before') + filler(2 * MB));
      const other = large(TITLE('Other') + filler(3 * MB));
      resetRecords();
      const walking = walk(file);
      await turn();
      if (replace) fs.renameSync(other, file); else fs.rmSync(file);
      await walking;
      assert.strictEqual(total3('entries'), 0, replace ? 'replaced' : 'deleted');
    }
    resetRecords();
  }));

  check(await testAsync('the next warm after an append of more than a tail window reads only the gap (#948)', async () => {
    const file = large(TITLE('Old') + filler(4 * MB));
    resetRecords();
    await tr.warmTranscripts([file]);
    const before = total3('bytesScanned');
    const appended = MODEL + filler(MB) + TURN;
    fs.appendFileSync(file, appended);
    await tr.warmTranscripts([file]);
    const read = total3('bytesScanned') - before;
    const chunks = Math.ceil((appended.length + RECORD_SLACK) / CHUNK_BYTES);
    assert.ok(read >= appended.length && read <= appended.length + (chunks + 1) * RECORD_SLACK, `read ${read} bytes for ${appended.length} appended`);
    assert.deepStrictEqual({ full: total3('fullScans'), gap: total3('gapScans') }, { full: 3, gap: 3 });
    assert.deepStrictEqual(answers(file), { title: 'Old', model: 'claude-opus-5[1m]', compactedAt: null });
    resetRecords();
  }));

  check(await testAsync('a cache that knows the file keeps its answer when another cache\'s walk goes below it (#948)', async () => {
    // Longer than a backward scan can recover, so only a tail window ever reads it: a walk below what the title cache covers would find the older title.
    const long = 'L'.repeat(2 * RECORD_SLACK);
    const file = large(filler(MB) + TITLE('Older') + filler(100_000) + TITLE(long));
    resetRecords();
    await tr.warmTranscripts([file]);
    resetModelIdentityCache();
    fs.appendFileSync(file, filler(MB) + TURN);
    await walk(file);
    assert.strictEqual(answers(file).title, long);
    resetRecords();
  }));

  check(await testAsync('an answer another reader left during the walk stands (#948)', async () => {
    const file = large(TITLE('Old') + filler(2 * MB));
    resetRecords();
    const walking = walk(file);
    await turn();
    fs.appendFileSync(file, TITLE('New'));
    assert.strictEqual(tr.readTranscript(file)!.sessionName, 'New');
    const read = total3('bytesScanned');
    await walking;
    assert.strictEqual(total3('bytesScanned'), read, 'nothing left to look for');
    assert.strictEqual(answers(file).title, 'New');
    resetRecords();
  }));

  /** Run `fn` while every `readSync` that `fails` picks by its length throws EIO. */
  const withReadErrors = async (fails: (length: number) => boolean, fn: () => Promise<void> | void): Promise<void> => {
    const real = fs.readSync;
    let thrown = 0;
    (fs as { readSync: unknown }).readSync = (...args: [number, Buffer, number, number, number]) => {
      if (!fails(args[3])) return real(...args);
      thrown++;
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    };
    try { await fn(); } finally { fs.readSync = real; }
    assert.ok(thrown > 0, 'no read failed, so the case proves nothing');
  };

  check(await testAsync('a read error during the walk remembers nothing as searched: the next read still finds the record (#948)', async () => {
    // Half a title at the old size: the gap walk meets its marker at the very start of its last chunk, and reads the record around it from disk.
    const title = TITLE('Finished');
    const cut = title.indexOf(TITLE_MARKER) + TITLE_MARKER.length + 4;
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tw-')), 's.jsonl');
    fs.writeFileSync(file, TITLE('Old') + filler(MB) + title.slice(0, cut));
    resetRecords();
    await walk(file);
    fs.appendFileSync(file, title.slice(cut) + filler(MB) + TURN);
    await withReadErrors(length => length <= 2 * RECORD_SLACK, () => walk(file));
    assert.strictEqual(total3('entries'), 3, 'what was known before stays');
    assert.strictEqual(answers(file).title, 'Finished');
    resetRecords();
  }));

  check(await testAsync('a read error during a synchronous search remembers nothing as searched either (#948)', async () => {
    const file = large(TITLE('Deep') + filler(MB));
    resetRecords();
    await withReadErrors(() => true, () => { assert.strictEqual(answers(file).title, null); });
    assert.strictEqual(answers(file).title, 'Deep');
    resetRecords();
  }));

  check(await testAsync('the walk opens nothing for a file inside the tail window or one already covered, and resolves over a missing one (#948)', async () => {
    resetRecords();
    await walk(transcript('/small'));
    await walk(path.join(os.tmpdir(), `cad-tw-gone-${process.pid}.jsonl`));
    assert.strictEqual(total3('entries'), 0);
    const file = large(filler(MB));
    await walk(file);
    const read = total3('bytesScanned');
    await walk(file);
    assert.strictEqual(total3('bytesScanned'), read);
    resetRecords();
  }));

  console.log(`\ntranscript warms: ${ok}/${total} passed`);
  return total - ok;
}
