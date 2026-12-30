/**
 * Open a file asynchronously and close it, before a synchronous read of it (#721). Where an open itself is slow — an on-access scanner on this machine
 * held single opens 45–102 ms on 2026-12-03 — the wait then runs on the threadpool instead of the event loop, and the read's own `openSync` finds the
 * scanner's verdict cached. That only softens the cost: with the scanner busy, a second open of the same file still took ~2 ms (2026-12-23), so a pass over
 * hundreds of files reads through one asynchronous open instead (`readCwds`, `warmDesktopStore`): a cold start went from ~3,570 synchronous opens to ~130, and
 * its first `/api/sessions` answer from 5.0–8.3 s to 2.2–2.4 s (2026-12-23, load 30–50, two runs each). The poll's warms call this only for a file their cache
 * misses, so a warm poll opens nothing extra. Never rejects: a file that cannot be opened is left for the read to report as it always has.
 */

import fsp from 'node:fs/promises';

let calls = 0;

export async function openAhead(file: string): Promise<void> {
  calls++;
  try {
    const handle = await fsp.open(file, 'r');
    await handle.close();
  } catch {
    // The synchronous read that follows meets the same error and handles it.
  }
}

/** Test seam: {@link openAhead} calls since {@link resetOpenAheadCount}. */
export function openAheadCount(): number {
  return calls;
}

/** Test seam: zero {@link openAheadCount}. */
export function resetOpenAheadCount(): void {
  calls = 0;
}
