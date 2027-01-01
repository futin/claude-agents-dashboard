/**
 * dir-cache.ts — a directory's entry list, re-read only when the directory itself changed.
 *
 * The transcript walks (`listTranscripts`, `listUsageTranscripts`, `findTranscript`'s name walk) used to `readdirSync` every project dir on every poll,
 * and that readdir — not the per-file stat — was most of their cost (`docs/subsystems/session-scan.md` §"Directory mtime cannot replace the per-file stat").
 * A directory's mtime moves when an entry is added, removed or renamed, so a listing taken after the mtime last moved is still the listing.
 * An append to a file inside does not move it, so the callers still stat the files they list — every one, or a tiered subset (`StatTiers` in `scan.ts`,
 * #662) whose accepted lag for a file idle over 7 days is one cold cycle.
 *
 * The racy rule is git's "racily clean" index rule: on a filesystem with coarse mtimes (HFS+, some network and WSL mounts — 1 s) an entry created in
 * the same tick as the read leaves the mtime unchanged, so a listing taken within {@link RACY_MS} of the mtime is never trusted.
 */

import fs from 'node:fs';
import path from 'node:path';

import { readFault } from './read-fault.js';

/** A listing read less than this long after the directory's mtime is re-read on the next call — see the header. */
export const RACY_MS = 2000;

/** One directory entry: `isDir` is the dirent's own `isDirectory()`, so a symlink to a directory reads `false`. */
export interface DirEntry {
  readonly name: string;
  readonly isDir: boolean;
}

interface Held {
  mtimeMs: number;
  ino: number;
  listedAtMs: number;
  entries: readonly DirEntry[];
}

const held = new Map<string, Held>();
let readdirs = 0;

/**
 * Drop the listing of `dir` and of every held path below it. The walks hold `<project>/<session>/subagents` without ever holding `<project>/<session>`, so
 * deleting the one key would leave those listings behind for good. Goes through the whole map: call it only for a dir that is known to have gone.
 */
function dropTree(dir: string): void {
  held.delete(dir);
  const below = dir + path.sep;
  for (const key of held.keys()) if (key.startsWith(below)) held.delete(key);
}

/**
 * The answer for a dir that cannot be stat-ed or read: null when that failed with `error`, `[]` when there is no such directory. Only a dir that was held is
 * dropped: the usage walk asks for `subagents/` in every session folder, and most have none (996 of them against 1,180 held listings, 2026-12-24), so going
 * through the map for each would cost about 120 ms a walk.
 */
function unreadable(dir: string, error?: unknown): readonly DirEntry[] | null {
  if (held.has(dir)) dropTree(dir);
  return error !== undefined && readFault(error) === 'failed' ? null : [];
}

/** Drop the held listings of `dir`'s former child dirs that its new listing no longer names, and all below them, so the map cannot outgrow the tree. */
function pruneChildren(dir: string, before: readonly DirEntry[] | undefined, after: readonly DirEntry[]): void {
  if (!before) return;
  const kept = new Set(after.filter(e => e.isDir).map(e => e.name));
  for (const e of before) {
    if (e.isDir && !kept.has(e.name)) dropTree(path.join(dir, e.name));
  }
}

/**
 * The entries of `dir`, served from the held listing when the directory's `mtimeMs` and `ino` are unchanged and that listing was read at least
 * {@link RACY_MS} after the mtime; otherwise read again and held. A directory that cannot be stat-ed or read answers `[]` and holds nothing.
 */
export function cachedEntries(dir: string, nowMs: number = Date.now()): readonly DirEntry[] {
  return entriesIfRead(dir, nowMs) ?? [];
}

/** {@link cachedEntries} for a caller that must not take a failed read for an empty directory: null then. One that is not there is empty. */
export function entriesIfRead(dir: string, nowMs: number = Date.now()): readonly DirEntry[] | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch (e) {
    return unreadable(dir, e);
  }
  if (!stat.isDirectory()) {
    return unreadable(dir);
  }
  const prev = held.get(dir);
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.ino === stat.ino && prev.listedAtMs - stat.mtimeMs >= RACY_MS) return prev.entries;

  let dirents: fs.Dirent[];
  try {
    readdirs++;
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return unreadable(dir, e);
  }
  const entries = dirents.map(d => ({ name: d.name, isDir: d.isDirectory() }));
  pruneChildren(dir, prev?.entries, entries);
  held.set(dir, { mtimeMs: stat.mtimeMs, ino: stat.ino, listedAtMs: nowMs, entries });
  return entries;
}

/** Test seam: directories actually read since the last reset, and listings held now. */
export function dirCacheStats(): { readdirs: number; entries: number } {
  return { readdirs, entries: held.size };
}

/** Test seam: forget every held listing and zero the counter. */
export function resetDirCache(): void {
  held.clear();
  readdirs = 0;
}
