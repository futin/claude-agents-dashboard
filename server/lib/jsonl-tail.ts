/**
 * jsonl-tail.ts — follow an append-only JSONL file by byte offset.
 *
 * Two layers. `foldLines` is the read loop every transcript and log follower shares (agents-cache.ts and session-spend.ts through `followJsonl`;
 * tasks.ts, pr-detect.ts, usage-ledger.ts, routine-log.ts and routine-run.ts directly); `followJsonl` adds a parse and the EOF rule on top. The rules:
 *  - Offsets are BYTES and lines are split on 0x0A before decoding — a multibyte
 *    UTF-8 sequence can straddle a read boundary, so string lengths must never
 *    drive the offset.
 *  - Reads are chunked (`FOLD_CHUNK_BYTES`), so memory is bounded by one chunk plus the longest line, never the whole unread span. A line longer than a
 *    chunk is carried across chunks and delivered whole (single records run past 1 MiB: 1.36 MB seen, 2026-10-07).
 *  - A read can end mid-line; `foldLines` hands that fragment back for the caller to keep. `followJsonl` buffers it in `partial` and prepends it to the
 *    next read; if the newline-less tail parses as JSON it is a complete record (a strict prefix of a JSON document never parses), so it is consumed.
 *    That EOF rule holds only at the file's real end: a follow told its span stops short (`eof: false`) only buffers the fragment.
 *
 * `foldLinesInSlices` is the async form for request paths: the same fold, one slice per event-loop turn (tasks.ts, pr-detect.ts and analyze.ts warm or
 * read through it; agents-cache.ts and session-spend.ts keep their own sliced follow over `followJsonl`). All of them take their turns from `foldTurn`, one
 * queue for the process, so folds started together share the loop one slice at a time and never add up to one long turn (#891). `record-cache.ts` takes the
 * turns of its backward walk from it too (#948).
 *
 * Truncation is the caller's to detect (`size < tail.offset`), because whatever it
 * derived from the consumed bytes has to be reset along with the tail.
 */

import fs from 'node:fs';

export interface JsonlTail {
  /** Bytes read so far: a line boundary or a consumed EOF tail, plus `partial`. */
  offset: number;
  /** The last bytes before `offset`, read but not yet forming a parseable line. */
  partial: Buffer;
}

export function createTail(): JsonlTail {
  return { offset: 0, partial: Buffer.alloc(0) };
}

/** Most bytes one `readSync` asks for. */
export const FOLD_CHUNK_BYTES = 1024 * 1024;

/**
 * Sessions held by each per-session cache that a poll reads (agents-cache.ts, session-spend.ts, tasks.ts). It must exceed what all devices poll together —
 * `SCAN_CAPS.limit` (50) rows per device, a few devices, plus notify and row lookups — or a cyclic working set misses on every access and each transcript
 * re-folds from byte 0 every poll (#635, #855). One number for all of them, so a new poller has one place to check: `test/guards/session-cache-caps.test.ts`.
 */
export const SESSION_CACHE_MAX = 256;

export interface FoldOptions {
  /** Most bytes per read; default {@link FOLD_CHUNK_BYTES}. */
  chunkBytes?: number;
  /** The fragment an earlier call handed back: the bytes at `[cursor.offset, cursor.offset + carry.length)`, already read, so reading resumes after them. */
  carry?: Buffer;
  /** Called with each read's byte count, as it happens — so a caller's read statistics stay exact even when `onLine` throws. */
  onRead?: (bytes: number) => void;
}

/** The fragment of a span that ended on a newline: one shared buffer, so an empty tail holds nothing of its own. */
const NO_REST = Buffer.alloc(0);

/**
 * Hand every complete line of `[cursor.offset, size)` to `onLine`, as a raw Buffer without its 0x0A — never decoded, so a caller can prefilter the bytes
 * before paying for a parse. `cursor.offset` advances past each line only once `onLine` has returned, so if `onLine` or a read throws, `cursor.offset` is
 * the end of the last line delivered whole and a retry from it re-delivers the line that threw. Returns the newline-less fragment after the last newline
 * (empty when the span ended on one): it is not consumed, and `cursor.offset` stops before it.
 *
 * The fragment is a copy, because callers keep it: a view, even an empty one, would hold the whole chunk in memory for as long as the tail lives (#863).
 * The lines are views of that chunk, so `onLine` uses them during the call and must not keep them.
 */
export function foldLines(
  fd: number, cursor: { offset: number }, size: number, onLine: (line: Buffer) => void, opts: FoldOptions = {}
): Buffer {
  const chunkBytes = opts.chunkBytes ?? FOLD_CHUNK_BYTES;
  let carry = opts.carry ?? NO_REST;
  let pos = cursor.offset + carry.length;
  while (pos < size) {
    const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, size - pos));
    const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
    if (n <= 0) break;
    pos += n;
    opts.onRead?.(n);

    const buf = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
    let start = 0;
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a, start)) {
      onLine(buf.subarray(start, nl));
      cursor.offset += nl + 1 - start;
      start = nl + 1;
    }
    carry = buf.subarray(start);
  }
  return carry.length > 0 ? Buffer.from(carry) : NO_REST;
}

/** The folds waiting for {@link foldTurn}, longest wait first. An immediate is scheduled exactly while this holds one. */
const waiting: (() => void)[] = [];

/** Hand this event-loop turn to the first waiter. An immediate set from an immediate runs in the next turn, so the one after it waits that long. */
function grantTurn(): void {
  const next = waiting.shift()!;
  if (waiting.length > 0) setImmediate(grantTurn);
  next();
}

/**
 * Resolves in an event-loop turn that belongs to the caller alone among all sliced folds: first come, first served, one waiter per turn, for the whole
 * process. Await it before every slice, the first included, and read at most one slice before awaiting anything else. Nothing is held and nothing needs
 * releasing, so a fold that throws or never asks again cannot stop the queue. Whatever the caller knew before the wait may be stale after it.
 */
export function foldTurn(): Promise<void> {
  return new Promise(resolve => {
    waiting.push(resolve);
    if (waiting.length === 1) setImmediate(grantTurn);
  });
}

let sliceBytes = FOLD_CHUNK_BYTES;

/** Test seam: the most bytes {@link foldLinesInSlices} reads per event-loop turn; `undefined` restores {@link FOLD_CHUNK_BYTES}. */
export function _setFoldSliceBytes(n?: number): void { sliceBytes = n ?? FOLD_CHUNK_BYTES; }

export interface SliceFoldOptions {
  /** Most bytes per slice (one event-loop turn); default the {@link _setFoldSliceBytes} value, {@link FOLD_CHUNK_BYTES} unless a test changed it. */
  sliceBytes?: number;
  /** As {@link FoldOptions.carry}: the fragment an earlier call handed back, so reading resumes after it. */
  carry?: Buffer;
  /** As {@link FoldOptions.onRead}. */
  onRead?: (bytes: number) => void;
}

/**
 * What {@link foldLinesInSlices} found: `done` with the newline-less fragment after the last delivered line (as {@link foldLines} returns it), `shrunk`
 * when the file was found shorter than the span before a slice, or a slice read nothing — it was truncated under the fold, so whatever the caller derived
 * is stale and starts over — or `gone` when the file could not be opened because it no longer exists.
 */
export type SliceFoldResult = { status: 'done'; rest: Buffer } | { status: 'shrunk' } | { status: 'gone' };

/**
 * {@link foldLines} over `[cursor.offset, size)` of `filePath`, every slice in a turn of its own from {@link foldTurn}, so a cold read of a large
 * transcript never holds the loop for more than a slice (#721, the shape #563 gave `agents-cache.ts`), and neither do many at once (#891). A span with
 * nothing to read waits for no turn. Same contract: raw Buffer lines, `cursor.offset` advances only past delivered lines, the trailing fragment is
 * returned, not consumed.
 *
 * Every slice resumes from `cursor.offset` as it stands after the wait, never a remembered offset: a synchronous fold that advanced the same cursor
 * during it is picked up where it stopped, and the fragment carried into the wait is dropped (it was read from an offset that is no longer the
 * cursor's). A line longer than a slice is carried and extended by the next slice, never re-read. Rejects on any I/O error but `ENOENT` at open;
 * `cursor.offset` then marks the last line delivered whole, as with {@link foldLines}.
 */
export async function foldLinesInSlices(
  filePath: string, cursor: { offset: number }, size: number, onLine: (line: Buffer) => void, opts: SliceFoldOptions = {}
): Promise<SliceFoldResult> {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'gone' };
    throw e;
  }
  try {
    const slice = Math.max(1, opts.sliceBytes ?? sliceBytes);
    let carry = opts.carry ?? NO_REST;
    while (cursor.offset + carry.length < size) {
      const mark = cursor.offset;
      await foldTurn();
      if (fs.fstatSync(fd).size < size) return { status: 'shrunk' };
      if (cursor.offset !== mark) carry = NO_REST;
      const from = cursor.offset + carry.length;
      if (from >= size) break;
      const end = Math.min(size, from + slice);
      let read = 0;
      carry = foldLines(fd, cursor, end, onLine, {
        carry, chunkBytes: slice, onRead: n => { read += n; opts.onRead?.(n); }
      });
      if (read === 0) return { status: 'shrunk' };
    }
    return { status: 'done', rest: carry };
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing left to do */ }
  }
}

function consumeLine(lineBuf: Buffer, onRecord: (rec: any) => void): void {
  const trimmed = lineBuf.toString('utf8').trim();
  if (!trimmed) return;
  let rec: any;
  try { rec = JSON.parse(trimmed); } catch { return; }
  onRecord(rec);
}

export interface FollowOptions {
  /**
   * `false` when `size` stops short of the file's real end, as a sliced follow's every slice but the last does: the newline-less fragment is then a cut
   * through a line, buffered without the EOF rule's parse attempt — which would otherwise re-parse a record longer than a slice once per slice.
   */
  eof?: boolean;
}

/**
 * Feed every record appended since `tail` to `onRecord`, advancing `tail`. A read failure throws; `tail` is then left at the last line delivered whole
 * (its fragment dropped and re-read from disk next time), so a retry re-delivers nothing and loses nothing.
 */
export function followJsonl(filePath: string, size: number, tail: JsonlTail, onRecord: (rec: any) => void, opts: FollowOptions = {}): void {
  let rest = tail.partial;
  if (size > tail.offset) {
    const cursor = { offset: tail.offset - tail.partial.length };
    const fd = fs.openSync(filePath, 'r');
    try {
      rest = foldLines(fd, cursor, size, line => consumeLine(line, onRecord), { carry: tail.partial });
    } catch (e) {
      tail.offset = cursor.offset;
      tail.partial = Buffer.alloc(0);
      throw e;
    } finally {
      fs.closeSync(fd);
    }
    tail.offset = cursor.offset + rest.length;
  }

  if (rest.length > 0 && opts.eof !== false) {
    const text = rest.toString('utf8').trim();
    if (text) {
      try {
        onRecord(JSON.parse(text));
        rest = Buffer.alloc(0);
      } catch { /* incomplete — keep buffering */ }
    } else {
      rest = Buffer.alloc(0);
    }
  }
  tail.partial = rest;
}
