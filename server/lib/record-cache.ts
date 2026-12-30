/**
 * record-cache.ts — find the newest record of one kind in a transcript, even
 * after it has sunk below the tail window, and remember the answer.
 *
 * `readTranscript` only reads the last `DEFAULT_TAIL_BYTES` (256 KB) of a file, up to 4 MB when no turn fits in that (`readTailUntil`).
 * Some records Claude Code writes once and then buries under normal work: the
 * `custom-title` record (see `title-cache.ts`), observed live at 764 KB below
 * EOF on a 1.2 MB transcript, and the model-identity attachment (see
 * `model-identity.ts`), written near the session's start.
 *
 * Widening the window for these is not the fix — transcripts here run to 5.8 MB and the
 * scan re-reads every session every 3 s. Instead: search the tail (free, the
 * bytes are already decoded), and only when that misses fall back to a chunked
 * backward hunt through the rest of the file — once, then remembered.
 *
 * The entry records **which byte range has been searched**, not just the
 * answer, so a later poll can prove its own tail window joins up with what was
 * already covered and skip the disk entirely. Transcripts are append-only, so
 * "already searched" never expires; a file that shrank was rotated or truncated
 * and drops its entry.
 *
 * When appends outrun the tail window and open a gap, only the gap is searched — from `RECORD_SLACK` below the remembered size up to the window —
 * and the result is stitched onto the covered range. Safe because the file is append-only (nothing below the old size changed) and the overlap
 * re-reaches a record that was still being written at the old size, whose partial line was never parsed then.
 *
 * The hunt is synchronous, and three instances look through the same transcripts, so a cold large file cost three whole reads in one event-loop turn:
 * 40–75 ms for each of the largest files here (2026-12-26).
 * {@link warmRecordCaches} is the sliced form for a poll's warm (#948): one walk for all the instances, a chunk per turn, leaving the entries `resolve`
 * would have left. `resolve` still hunts by itself for a single file that no warm has read.
 *
 * Each lookup is one `createRecordCache(marker, extract)` instance: `marker` is
 * a cheap ASCII substring every wanted record contains, `extract` turns a
 * parsed record into the answer or null. The marker also matches ordinary
 * message text, so `extract` must check the record's shape, not trust the hit.
 */

import fs from 'node:fs';

import { foldTurn } from './jsonl-tail.js';

/** Bytes per backward chunk when hunting a record below the tail window. */
export const CHUNK_BYTES = 512 * 1024;
/**
 * Bounds the re-read that recovers the whole record around a marker hit, and
 * doubles as the chunk overlap — see `scanBack`.
 */
export const RECORD_SLACK = 4096;

interface Entry<T> {
  value: T | null;
  /** Everything in [scannedFrom, size) has been searched for a matching record. */
  scannedFrom: number;
  /** File size when that range was established. */
  size: number;
}

/** One read of a backward scan: the bytes from `start`, and the same bytes as latin1, one char each, so an index into `text` is a byte offset. */
interface Chunk {
  start: number;
  buf: Buffer;
  text: string;
  /** Bytes the read returned; fewer than `buf` holds when the file was cut short under the scan. */
  read: number;
}

/** One cache's part in a {@link warmRecordCaches} walk. */
interface RecordSearch {
  /** Lowest byte this cache still has to see. */
  from: number;
  /** False once it has its match, or once somebody else changed its entry for the file: that answer is at least as new. */
  open(): boolean;
  /** Look for the newest match in `chunk`, at or above `from`. */
  look(fd: number, chunk: Chunk): void;
  /** Count a chunk's bytes in this cache's statistics. */
  charge(bytes: number): void;
  /** Remember the outcome, as `resolve` would have. */
  commit(): void;
}

export interface RecordCache<T> {
  /** Newest match in the tail window's decoded lines, scanned newest-first. */
  findInLines(lines: string[], first: number): T | null;
  /**
   * Resolve a file's newest match given what its tail window already yielded.
   *
   * @param tailHit   match found in the tail window, or null
   * @param tailStart byte offset the tail window began at (0 ⇒ whole file read)
   * @param size      file size the tail was read from
   * @param failed    called when the search below the tail could not read the file: the answer is what was known before, and the caller must not keep it
   */
  resolve(filePath: string, tailHit: T | null, tailStart: number, size: number, failed?: () => void): T | null;
  /**
   * This cache's part in a {@link warmRecordCaches} walk over a file of `size` bytes, or null when a tail window from `tailStart` joins up with what is
   * remembered, so that `resolve` will scan nothing.
   */
  search(filePath: string, size: number, tailStart: number): RecordSearch | null;
  /** Drop what is remembered for one file — it is gone from disk. */
  forget(filePath: string): void;
  /** Test seam: change this instance's entry cap; no argument restores {@link RECORD_CACHE_MAX}. */
  setMax(n?: number): void;
  /** Test seam: drop everything remembered. */
  reset(): void;
  /**
   * Test seam: entries held; scans below the tail window from byte 0 (`fullScans`) and over an append gap only (`gapScans`); bytes those scans read.
   */
  stats(): { entries: number; fullScans: number; gapScans: number; bytesScanned: number };
}

/** Most files one record cache holds, least-recently-used out past it (#721) — far above the transcripts one lookback lists. */
export const RECORD_CACHE_MAX = 4096;

/**
 * Read the chunk of `[from, end)` that ends at `end`. It overlaps the chunk above by a whole `RECORD_SLACK`, not merely by the marker length: a record can
 * straddle any boundary we pick, and the first boundary of a synchronous scan is the tail window's own start, whose straddling record the caller already
 * dropped as a partial line. A marker-sized overlap would miss a record that begins just below the window and carries its marker just above.
 *
 * Decoded as latin1 on purpose: the marker is pure ASCII and latin1 keeps one
 * char per byte, so string indices stay byte-exact regardless of what UTF-8
 * sits around them. Decoding as utf8 here would desync every offset.
 */
function readChunk(fd: number, size: number, from: number, end: number): Chunk {
  const start = Math.max(from, end - CHUNK_BYTES);
  const buf = Buffer.alloc(Math.min(size, end + RECORD_SLACK) - start);
  const read = fs.readSync(fd, buf, 0, buf.length, start);
  return { start, buf, text: buf.toString('latin1'), read };
}

export function createRecordCache<T>(marker: string, extract: (rec: any) => T | null): RecordCache<T> {
  const cache = new Map<string, Entry<T>>();
  let max = RECORD_CACHE_MAX;
  /** Remember `entry` as the newest use of `filePath`; every resolve that answers re-puts its entry, so a hit refreshes it too. */
  const put = (filePath: string, entry: Entry<T>): void => {
    cache.delete(filePath);
    cache.set(filePath, entry);
    while (cache.size > max) cache.delete(cache.keys().next().value as string);
  };
  let fullScans = 0;
  let gapScans = 0;
  let bytesScanned = 0;

  /**
   * Recover the whole record containing a marker hit and extract from it.
   * Takes a bounded window, from the chunk when it holds all of it, and splits on `0x0A` **before** decoding — same
   * byte-discipline as `chat.ts`, since a multibyte sequence can straddle any
   * boundary we pick. A clipped record fails to parse and reads as "no match",
   * which is also the right answer for the literal marker text appearing inside
   * some message body. A read error is thrown, never "no match": the callers then leave the range unsearched.
   */
  function readAt(fd: number, size: number, markerOffset: number, chunk: Chunk): T | null {
    const start = Math.max(0, markerOffset - RECORD_SLACK);
    const end = Math.min(size, markerOffset + RECORD_SLACK);
    const len = end - start;
    if (len <= 0) return null;
    let buf: Buffer;
    if (start >= chunk.start && end <= chunk.start + chunk.buf.length) {
      buf = chunk.buf.subarray(start - chunk.start, end - chunk.start);
    } else {
      buf = Buffer.alloc(len);
      bytesScanned += fs.readSync(fd, buf, 0, len, start);
    }

    const rel = markerOffset - start;
    const from = buf.lastIndexOf(0x0a, rel);           // -1 ⇒ line starts at `start`
    const to = buf.indexOf(0x0a, rel);
    const line = buf.subarray(from + 1, to === -1 ? buf.length : to).toString('utf8').trim();
    if (!line) return null;
    try { return extract(JSON.parse(line)); } catch { return null; }
  }

  /** Newest match in `chunk` whose marker starts at `from` or above. */
  function newestIn(fd: number, size: number, chunk: Chunk, from: number): T | null {
    let idx = chunk.text.lastIndexOf(marker);
    while (idx !== -1 && chunk.start + idx >= from) {
      const hit = readAt(fd, size, chunk.start + idx, chunk);
      if (hit !== null) return hit;
      idx = idx > 0 ? chunk.text.lastIndexOf(marker, idx - 1) : -1;
    }
    return null;
  }

  /**
   * Newest match in [from, upTo), walking backwards a chunk at a time and
   * stopping at the first hit. `from` is 0 for a full scan, the gap's start for a gap scan.
   * Throws on a read error, which `resolve` answers by remembering nothing new.
   */
  function scanBack(fd: number, size: number, upTo: number, from = 0): T | null {
    let end = Math.min(upTo, size);
    while (end > from) {
      const chunk = readChunk(fd, size, from, end);
      bytesScanned += chunk.read;
      const hit = newestIn(fd, size, chunk, from);
      if (hit !== null) return hit;
      end = chunk.start;
    }
    return null;
  }

  function findInLines(lines: string[], first: number): T | null {
    for (let i = lines.length - 1; i >= first; i--) {
      const line = lines[i];
      if (!line || line.indexOf(marker) === -1) continue;
      try {
        const hit = extract(JSON.parse(line.trim()));
        if (hit !== null) return hit;
      } catch { continue; }
    }
    return null;
  }

  function resolve(filePath: string, tailHit: T | null, tailStart: number, size: number, failed?: () => void): T | null {
    const prev = cache.get(filePath);
    // Shrunk ⇒ rotated or truncated; nothing we remembered describes this file.
    const entry = prev && size >= prev.size ? prev : undefined;
    if (prev && !entry) cache.delete(filePath);

    // The tail window is the newest bytes, so a hit there wins outright.
    if (tailHit !== null) {
      put(filePath, { value: tailHit, scannedFrom: tailStart, size });
      return tailHit;
    }

    // No hit in the tail. If the range we searched before runs into this tail
    // window with no gap, [entry.scannedFrom, size) is covered and the remembered
    // answer is still the newest one there is.
    if (entry && entry.size >= tailStart) {
      put(filePath, { ...entry, size });
      return entry.value;
    }

    // Appends opened a gap wider than the tail window. Search only the gap —
    // [entry.size - RECORD_SLACK, tailStart) — and stitch it onto the covered
    // range: a hit there is newer than anything remembered, a miss leaves the
    // remembered answer the newest. The slack re-reaches a record whose marker
    // sat just below the old size while its line was still being written.
    if (entry) {
      let fd: number | undefined;
      let found: T | null = null;
      try {
        fd = fs.openSync(filePath, 'r');
        gapScans++;
        found = scanBack(fd, size, tailStart, Math.max(0, entry.size - RECORD_SLACK));
      } catch {
        failed?.();
        return entry.value;   // unreadable now — keep what we had
      } finally {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
      const value = found !== null ? found : entry.value;
      put(filePath, { value, scannedFrom: entry.scannedFrom, size });
      return value;
    }

    // Nothing remembered: establish coverage from byte 0, once per file.
    if (tailStart <= 0) {
      // The tail already was the whole file; the miss is authoritative.
      put(filePath, { value: null, scannedFrom: 0, size });
      return null;
    }

    let fd: number | undefined;
    let found: T | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      fullScans++;
      found = scanBack(fd, size, tailStart);
    } catch {
      failed?.();
      return null;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }

    put(filePath, { value: found, scannedFrom: 0, size });
    return found;
  }

  function search(filePath: string, size: number, tailStart: number): RecordSearch | null {
    const before = cache.get(filePath);
    // The same three cases as `resolve`: covered, a gap to stitch on, or nothing usable remembered.
    const entry = before && size >= before.size ? before : undefined;
    if (tailStart <= 0 || (entry && entry.size >= tailStart)) return null;
    const from = entry ? Math.max(0, entry.size - RECORD_SLACK) : 0;
    if (entry) gapScans++; else fullScans++;
    let found: T | null = null;
    const unchanged = (): boolean => cache.get(filePath) === before;
    return {
      from,
      open: () => found === null && unchanged(),
      look(fd, chunk) { found = newestIn(fd, size, chunk, from); },
      charge(bytes) { bytesScanned += bytes; },
      commit() {
        if (unchanged()) put(filePath, { value: found ?? entry?.value ?? null, scannedFrom: entry?.scannedFrom ?? 0, size });
      }
    };
  }

  return {
    findInLines,
    resolve,
    search,
    forget(filePath) { cache.delete(filePath); },
    setMax(n) {
      max = n ?? RECORD_CACHE_MAX;
      while (cache.size > max) cache.delete(cache.keys().next().value as string);
    },
    reset() { cache.clear(); fullScans = 0; gapScans = 0; bytesScanned = 0; },
    stats() { return { entries: cache.size, fullScans, gapScans, bytesScanned }; }
  };
}

/**
 * Fill `caches` for one transcript the way their `resolve` would after a tail window of `tailBytes`, in one walk from the end of the file towards byte 0:
 * one `CHUNK_BYTES` read per event-loop turn ({@link foldTurn}), searched for every cache that has no match yet, until all have one or nothing is left
 * (#948). A cache that knows part of the file is searched only down to there. A file inside the tail window, or covered already, is not opened.
 *
 * The walk starts at the end and not at the tail window, so that a record the tail holds ends the search for it. What the tail itself says still wins
 * afterwards, as it does in `resolve`.
 *
 * A file that shrank, was replaced or disappeared during the walk leaves no entry, and one that cannot be read leaves the entries as they were; the next
 * read then starts afresh. Never rejects.
 */
export async function warmRecordCaches(filePath: string, caches: readonly RecordCache<unknown>[], tailBytes: number): Promise<void> {
  const forgetAll = (): void => { for (const c of caches) c.forget(filePath); };
  let fd: number | undefined;
  try {
    const { size, ino } = fs.statSync(filePath);
    const searches = caches.map(c => c.search(filePath, size, size - tailBytes)).filter(s => s !== null);
    if (searches.length === 0) return;
    fd = fs.openSync(filePath, 'r');
    const wanting = (end: number): RecordSearch[] => searches.filter(s => s.from < end && s.open());
    for (let end = size; wanting(end).length > 0;) {
      await foldTurn();
      const now = fs.statSync(filePath);
      if (now.ino !== ino || now.size < size) { forgetAll(); return; }
      const looking = wanting(end);
      if (looking.length === 0) break;
      const chunk = readChunk(fd, size, Math.min(...looking.map(s => s.from)), end);
      looking[0]!.charge(chunk.read);   // one read serves them all, so it is counted once
      if (chunk.read < chunk.buf.length) { forgetAll(); return; }
      for (const s of looking) s.look(fd, chunk);
      end = chunk.start;
    }
    for (const s of searches) s.commit();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') forgetAll();
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* nothing left to do */ }
    }
  }
}
