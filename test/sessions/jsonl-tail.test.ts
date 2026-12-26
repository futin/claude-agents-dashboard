/**
 * `server/lib/jsonl-tail.ts` — `foldLines`, the chunked read loop every transcript and log follower shares, and `followJsonl` on top of it. Byte offsets,
 * line splitting on bytes before decoding, a line longer than a chunk delivered whole, and the offset a throw leaves behind.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTail, foldLines, foldLinesInSlices, followJsonl } from '../../server/lib/jsonl-tail.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A fresh file holding `content`, removed after `fn`. */
async function withFile(content: string | Buffer, fn: (file: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-jsonl-slices-'));
  const file = path.join(dir, 'f.jsonl');
  fs.writeFileSync(file, content);
  try { await fn(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Counts event-loop turns from the call until `stop`: an immediate that re-queues itself runs once per turn. */
function countTurns(): { turns: () => number; stop: () => void } {
  let n = 0;
  let on = true;
  const tick = (): void => { if (!on) return; n++; setImmediate(tick); };
  setImmediate(tick);
  return { turns: () => n, stop: () => { on = false; } };
}

/** Write `content` to a fresh file, fold `[from, size)` with `chunkBytes`, and report what came out. */
function fold(content: string | Buffer, opts: { from?: number; chunkBytes?: number; onLine?: (line: Buffer, i: number) => void } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-jsonl-tail-'));
  const file = path.join(dir, 'f.jsonl');
  fs.writeFileSync(file, content);
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const lines: string[] = [];
  const cursor = { offset: opts.from ?? 0 };
  let bytesRead = 0;
  let rest: Buffer | null = null;
  let error: unknown = null;
  try {
    rest = foldLines(fd, cursor, size, line => { opts.onLine?.(line, lines.length); lines.push(line.toString('utf8')); },
      { chunkBytes: opts.chunkBytes, onRead: n => { bytesRead += n; } });
  } catch (e) {
    error = e;
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { lines, offset: cursor.offset, bytesRead, size, rest, error };
}

export async function run(): Promise<number> {
  console.log('\n=== jsonl-tail.ts (foldLines, followJsonl) ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('a\\nb\\nc: lines a and b, offset 4, the newline-less c handed back unconsumed', () => {
    const got = fold('a\nb\nc');
    assert.deepStrictEqual(got.lines, ['a', 'b']);
    assert.strictEqual(got.offset, 4);
    assert.strictEqual(got.rest!.toString(), 'c');
  }));

  r(test('a line straddling a chunk boundary is delivered whole, in order', () => {
    const got = fold('first\nsecond-line\nthird\n', { chunkBytes: 8 });
    assert.deepStrictEqual(got.lines, ['first', 'second-line', 'third']);
    assert.strictEqual(got.offset, got.size);
    assert.strictEqual(got.rest!.length, 0);
  }));

  r(test('a line three chunks long is delivered once, whole', () => {
    const long = 'x'.repeat(24);
    const got = fold(`${long}\nend\n`, { chunkBytes: 8 });
    assert.deepStrictEqual(got.lines, [long, 'end']);
  }));

  r(test('a 2-byte é whose bytes straddle a chunk boundary decodes as é, not U+FFFD', () => {
    // `{"s":"` is 6 bytes, so with 7-byte chunks é's two bytes land at 6 and 7 — one in each chunk.
    const got = fold('{"s":"é"}\n', { chunkBytes: 7 });
    assert.strictEqual(Buffer.from('{"s":"').length, 6);
    assert.strictEqual(JSON.parse(got.lines[0]).s, 'é');
    assert.ok(!got.lines[0].includes('�'));
  }));

  r(test('bytes read is size - from; folding again from size reads nothing', () => {
    const content = 'one\ntwo\nthree\n';
    const got = fold(content, { from: 4, chunkBytes: 5 });
    assert.deepStrictEqual(got.lines, ['two', 'three']);
    assert.strictEqual(got.bytesRead, got.size - 4);
    const again = fold(content, { from: Buffer.byteLength(content) });
    assert.strictEqual(again.bytesRead, 0);
    assert.deepStrictEqual(again.lines, []);
  }));

  r(test('onLine throwing on line 2 leaves the offset at the end of line 1, and a retry from it re-delivers line 2', () => {
    const content = 'l1\nl2\nl3\n';
    const got = fold(content, { onLine: (_line, i) => { if (i === 1) throw new Error('boom'); } });
    assert.ok(got.error, 'the throw propagates');
    assert.strictEqual(got.offset, 3);
    const retry = fold(content, { from: got.offset });
    assert.deepStrictEqual(retry.lines, ['l2', 'l3']);
  }));

  r(test('a carry from an earlier call is not read again, and is prefixed to the next line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-jsonl-tail-'));
    try {
      const file = path.join(dir, 'f.jsonl');
      fs.writeFileSync(file, 'ab');
      let fd = fs.openSync(file, 'r');
      const cursor = { offset: 0 };
      const carry = foldLines(fd, cursor, 2, () => assert.fail('no complete line yet'));
      fs.closeSync(fd);
      assert.strictEqual(carry.toString(), 'ab');
      fs.appendFileSync(file, 'c\n');
      fd = fs.openSync(file, 'r');
      const lines: string[] = [];
      let read = 0;
      foldLines(fd, cursor, 4, line => lines.push(line.toString()), { carry, onRead: n => { read += n; } });
      fs.closeSync(fd);
      assert.deepStrictEqual(lines, ['abc']);
      assert.strictEqual(read, 2, 'only the appended bytes are read');
      assert.strictEqual(cursor.offset, 4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  r(test('followJsonl: a newline-less complete JSON tail is consumed; a partial one waits for its newline', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-jsonl-tail-'));
    try {
      const file = path.join(dir, 'f.jsonl');
      const recs: unknown[] = [];
      const tail = createTail();
      fs.writeFileSync(file, '{"n":1}\n{"n":2}');
      followJsonl(file, fs.statSync(file).size, tail, rec => recs.push(rec));
      assert.deepStrictEqual(recs, [{ n: 1 }, { n: 2 }]);
      assert.strictEqual(tail.partial.length, 0);
      assert.strictEqual(tail.offset, fs.statSync(file).size);

      fs.appendFileSync(file, '\n{"a":');
      followJsonl(file, fs.statSync(file).size, tail, rec => recs.push(rec));
      assert.strictEqual(recs.length, 2, 'a strict prefix never parses');
      assert.strictEqual(tail.partial.toString(), '{"a":');

      fs.appendFileSync(file, '1}\n');
      followJsonl(file, fs.statSync(file).size, tail, rec => recs.push(rec));
      assert.deepStrictEqual(recs, [{ n: 1 }, { n: 2 }, { a: 1 }]);
      assert.strictEqual(tail.offset, fs.statSync(file).size);
      assert.strictEqual(tail.partial.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));


  // foldLinesInSlices — the async, one-slice-per-turn form (#721).
  const tenLines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ n: i, pad: 'x'.repeat(i * 3) })).join('\n') + '\n{"tail":';

  r(await testAsync('sliced fold, slice 64: same lines, same offset and same trailing fragment as foldLines over the same span', async () => {
    await withFile(tenLines, async file => {
      const oracle = fold(tenLines);
      const lines: string[] = [];
      const cursor = { offset: 0 };
      const got = await foldLinesInSlices(file, cursor, fs.statSync(file).size, l => lines.push(l.toString('utf8')), { sliceBytes: 64 });
      assert.strictEqual(got.status, 'done');
      assert.deepStrictEqual(lines, oracle.lines);
      assert.strictEqual(cursor.offset, oracle.offset);
      assert.strictEqual(got.status === 'done' && got.rest.toString(), oracle.rest!.toString());
    });
  }));

  r(await testAsync('sliced fold: a 300-byte line under a 64-byte slice is delivered whole, once, and the fold ends', async () => {
    const long = 'y'.repeat(300);
    await withFile(`a\n${long}\nb\n`, async file => {
      const lines: string[] = [];
      const cursor = { offset: 0 };
      let bytes = 0;
      const got = await foldLinesInSlices(file, cursor, fs.statSync(file).size, l => lines.push(l.toString('utf8')),
        { sliceBytes: 64, onRead: n => { bytes += n; } });
      assert.strictEqual(got.status, 'done');
      assert.deepStrictEqual(lines, ['a', long, 'b']);
      assert.strictEqual(cursor.offset, fs.statSync(file).size);
      assert.strictEqual(bytes, fs.statSync(file).size, 'the long line is extended slice by slice, never re-read');
    });
  }));

  r(await testAsync('sliced fold yields: a setImmediate queued before the call runs before the fold settles', async () => {
    const kb = Array.from({ length: 40 }, (_, i) => `{"i":${i},"p":"${'z'.repeat(16)}"}`).join('\n') + '\n';
    assert.ok(kb.length >= 1024);
    await withFile(kb, async file => {
      let ran = false;
      setImmediate(() => { ran = true; });
      let ranBeforeSettle: boolean | null = null;
      await foldLinesInSlices(file, { offset: 0 }, fs.statSync(file).size, () => {}, { sliceBytes: 64 }).then(() => { ranBeforeSettle = ran; });
      assert.strictEqual(ranBeforeSettle, true);
    });
  }));

  r(await testAsync('sliced fold: a file truncated under the fold reports shrunk and delivers nothing past the slice it was in', async () => {
    const forty = Array.from({ length: 8 }, (_, i) => `{"i":${i},"p":"${'q'.repeat(28)}"}`).join('\n') + '\n';
    await withFile(forty, async file => {
      const size = fs.statSync(file).size;
      const lines: string[] = [];
      const got = await foldLinesInSlices(file, { offset: 0 }, size, l => {
        if (lines.length === 0) fs.truncateSync(file, 0);
        lines.push(l.toString('utf8'));
      }, { sliceBytes: 64 });
      assert.strictEqual(got.status, 'shrunk');
      assert.strictEqual(lines.length, 1, 'only the line already read in the first slice');
    });
  }));

  r(await testAsync('sliced fold: a missing file resolves gone, never rejects', async () => {
    const got = await foldLinesInSlices(path.join(os.tmpdir(), 'cad-no-such-file-' + process.pid + '.jsonl'), { offset: 0 }, 100, () => {});
    assert.deepStrictEqual(got, { status: 'gone' });
  }));

  r(await testAsync('sliced fold: a sync fold that advances the cursor between slices is resumed from, so no line is delivered twice', async () => {
    await withFile(tenLines, async file => {
      const size = fs.statSync(file).size;
      const lines: string[] = [];
      const cursor = { offset: 0 };
      let stepped = false;
      const run = foldLinesInSlices(file, cursor, size, l => lines.push(l.toString('utf8')), { sliceBytes: 64 });
      setImmediate(() => {
        const fd = fs.openSync(file, 'r');
        // Part of the way only, so the async fold still has slices left to read after it.
        try { foldLines(fd, cursor, Math.min(size, cursor.offset + 100), l => lines.push(l.toString('utf8'))); stepped = true; } finally { fs.closeSync(fd); }
      });
      const got = await run;
      assert.ok(stepped);
      assert.strictEqual(got.status, 'done');
      assert.deepStrictEqual(lines, fold(tenLines).lines);
      assert.strictEqual(got.status === 'done' && got.rest.toString(), '{"tail":');
    });
  }));

  /**
   * Node's shared pool for small buffers: the most a short copied fragment may keep alive. Read from Node, because the size is the version's choice: 8,192
   * bytes on Node 22, 65,536 on Node 24. Every chunk the cases below read is larger than this, or a view of the chunk would pass for a copy.
   */
  const POOL = Buffer.poolSize;
  /** Complete records of 100 bytes, newline included, `bytes` in all. */
  const records = (bytes: number) => `{"p":"${'x'.repeat(91)}"}\n`.repeat(bytes / 100);

  r(await testAsync('followJsonl: a 500 KB file that ends in a newline leaves at most one buffer pool held, not the chunk', async () => {
    assert.ok(500_000 > POOL, `the pool is ${POOL} bytes: these files need to be larger`);
    await withFile(records(500_000), async file => {
      const tail = createTail();
      let n = 0;
      followJsonl(file, fs.statSync(file).size, tail, () => { n++; });
      assert.strictEqual(n, 5000);
      assert.strictEqual(tail.partial.length, 0);
      assert.ok(tail.partial.buffer.byteLength <= POOL, `holds ${tail.partial.buffer.byteLength} bytes`);
    });
  }));

  r(await testAsync('followJsonl: a short fragment after 500 KB is held as a copy, and its record arrives once when the rest is appended', async () => {
    await withFile(records(500_000) + '{"a":', async file => {
      const tail = createTail();
      const got: any[] = [];
      const follow = () => followJsonl(file, fs.statSync(file).size, tail, rec => { if ('a' in rec) got.push(rec); });
      follow();
      assert.strictEqual(tail.partial.toString(), '{"a":');
      assert.ok(tail.partial.buffer.byteLength <= POOL, `holds ${tail.partial.buffer.byteLength} bytes`);
      assert.deepStrictEqual(got, []);
      fs.appendFileSync(file, '1}\n');
      follow();
      follow();
      assert.deepStrictEqual(got, [{ a: 1 }]);
    });
  }));

  r(await testAsync('followJsonl: a fragment too large for the pool is held in a buffer of exactly its own size', async () => {
    const fragment = `{"p":"${'y'.repeat(POOL - 6)}`;
    await withFile(records(500_000) + fragment, async file => {
      const tail = createTail();
      followJsonl(file, fs.statSync(file).size, tail, () => {});
      assert.strictEqual(tail.partial.toString(), fragment);
      assert.strictEqual(tail.partial.buffer.byteLength, POOL);
    });
  }));

  r(await testAsync('sliced fold: a 1,000-byte line without a newline comes back whole, in a buffer no larger than the pool', async () => {
    const line = 'z'.repeat(1000);
    await withFile(line, async file => {
      const got = await foldLinesInSlices(file, { offset: 0 }, 1000, () => {}, { sliceBytes: 64 });
      assert.strictEqual(got.status === 'done' && got.rest.toString(), line);
      assert.ok(got.status === 'done' && got.rest.buffer.byteLength <= POOL);
    });
    // The same fragment at the end of a second slice of twice the pool: a view would hold that whole slice.
    const slice = Math.ceil(2 * POOL / 100) * 100;
    await withFile(records(2 * slice - 1000) + line, async file => {
      const got = await foldLinesInSlices(file, { offset: 0 }, 2 * slice, () => {}, { sliceBytes: slice });
      assert.strictEqual(got.status === 'done' && got.rest.toString(), line);
      assert.ok(got.status === 'done' && got.rest.buffer.byteLength <= POOL);
    });
  }));

  /* ------------------------------------------------ one queue for every sliced fold (#891) */

  /** Three slices of 64 bytes: six 32-byte lines. */
  const threeSlices = '{"p":"xxxxxxxxxxxxxxxxxxxxxxx"}\n'.repeat(6);

  r(await testAsync('sliced folds share one queue: three folds of three slices never share a turn, and start in call order', async () => {
    await withFile(threeSlices, async file => {
      assert.strictEqual(fs.statSync(file).size, 3 * 64);
      const clock = countTurns();
      const reads: { fold: number; turn: number }[] = [];
      const lines = [0, 0, 0];
      const got = await Promise.all([0, 1, 2].map(i => foldLinesInSlices(file, { offset: 0 }, 3 * 64, () => { lines[i]++; }, {
        sliceBytes: 64, onRead: () => { reads.push({ fold: i, turn: clock.turns() }); }
      })));
      clock.stop();
      assert.deepStrictEqual(got.map(g => g.status), ['done', 'done', 'done']);
      assert.deepStrictEqual(lines, [6, 6, 6]);
      assert.strictEqual(reads.length, 9);
      assert.strictEqual(new Set(reads.map(x => x.turn)).size, 9, `turns: ${reads.map(x => x.turn).join(',')}`);
      assert.deepStrictEqual(reads.map(x => x.fold), [0, 1, 2, 0, 1, 2, 0, 1, 2], 'first come, first served');
    });
  }));

  r(await testAsync('sliced folds share one queue: one that fails on its first slice does not hold the other two', async () => {
    await withFile(threeSlices, async file => {
      const lines = [0, 0, 0];
      const got = await Promise.allSettled([0, 1, 2].map(i => foldLinesInSlices(file, { offset: 0 }, 3 * 64, () => {
        if (i === 0) throw new Error('boom');
        lines[i]++;
      }, { sliceBytes: 64 })));
      assert.deepStrictEqual(got.map(g => g.status), ['rejected', 'fulfilled', 'fulfilled']);
      assert.deepStrictEqual(lines, [0, 6, 6]);
    });
  }));

  r(await testAsync('sliced fold: a span with nothing new to read answers without waiting for a turn', async () => {
    await withFile(threeSlices, async file => {
      const clock = countTurns();
      const got = await foldLinesInSlices(file, { offset: 3 * 64 }, 3 * 64, () => { throw new Error('nothing to deliver'); });
      const turns = clock.turns();
      clock.stop();
      assert.strictEqual(got.status, 'done');
      assert.strictEqual(turns, 0);
    });
  }));

  r(await testAsync('sliced fold: a file cut short while the fold waits for its first turn reports shrunk and delivers nothing', async () => {
    await withFile(threeSlices, async file => {
      let lines = 0;
      const run = foldLinesInSlices(file, { offset: 0 }, 3 * 64, () => { lines++; });
      fs.truncateSync(file, 64);
      assert.strictEqual((await run).status, 'shrunk');
      assert.strictEqual(lines, 0);
    });
  }));

  r(await testAsync('sliced fold: a sync fold that reaches the end while the fold waits for its first turn leaves nothing to deliver', async () => {
    await withFile(threeSlices, async file => {
      let lines = 0;
      const cursor = { offset: 0 };
      const run = foldLinesInSlices(file, cursor, 3 * 64, () => { lines++; });
      const fd = fs.openSync(file, 'r');
      try { foldLines(fd, cursor, 3 * 64, () => { lines++; }); } finally { fs.closeSync(fd); }
      const got = await run;
      assert.strictEqual(got.status === 'done' && got.rest.length, 0);
      assert.strictEqual(lines, 6);
    });
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
