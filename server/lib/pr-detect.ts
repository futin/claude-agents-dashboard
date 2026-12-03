/**
 * pr-detect.ts — the newest pull request a session created, folded out of its transcript for the chat modal's PR card.
 *
 * Two signals, newest in transcript order wins:
 *   1. Claude Code's own `toolUseResult.gitOperation.pr` on a Bash result, `action: "created"`. Undocumented, so it can change between versions; when a
 *      result carries one, it alone decides that call. A URL that fails `ANY_PR_RE` contributes nothing, because the card renders it as a link.
 *   2. Fallback: a Bash call whose command contains `gh pr create`, did not fail, and whose result text holds a github.com PR URL (the last one).
 * Never the top-level `pr-link` record: Claude Code writes it for any PR URL seen in output, and on this machine (2026-10-24) it marked 11 PRs that
 * sessions did not create. Subagent files are not read — only the parent transcript the caller hands in.
 *
 * Same incremental fold as `tasks.ts` (`jsonl-tail.ts`'s `foldLines`): the file is read once, the offset reached is remembered, and later polls read
 * only what was appended.
 * Unlike `readSessionTasks`, an I/O error other than a missing file throws, because the one caller is the `/pr` endpoint and it answers 500.
 * That endpoint reads through `readSessionPrAsync`, which folds in slices (`foldLinesInSlices`) so a cold read of a large transcript never holds the event
 * loop for the whole file (#721); the sync `readSessionPr` stays as its test oracle.
 *
 * Design: docs/superpowers/specs/2026-10-24-chat-pr-card-design.md §How a PR is found.
 */

import fs from 'node:fs';

import { foldLines, foldLinesInSlices } from './jsonl-tail.js';

const MAX_ENTRIES = 64;
const CREATE_CMD = 'gh pr create';
const GIT_OP = '"gitOperation"';
const MARKERS = [Buffer.from(CREATE_CMD), Buffer.from(GIT_OP)];

/** A github.com PR URL; the lookahead keeps `…/pull/new/<branch>` (git push's hint) and `…/pull/12abc` out. */
const PR_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?![\w/])/g;

/**
 * A whole PR URL on any host; group 1 is `owner/repo`. No userinfo, query or fragment: `https://github.com@evil.example/…` reads as GitHub and goes elsewhere.
 * No `g` flag, unlike `PR_URL_RE`: `.test()` on a `g` regex keeps `lastIndex` between calls.
 */
export const ANY_PR_RE = /^https:\/\/[\w.-]+(?::\d+)?\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/;

/** `--title` / `-t`, then `=` or spaces, then a double-quoted, single-quoted or bare value. */
const TITLE_RE = /(?:^|\s)(?:--title|-t)(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']\S*))/;

export interface DetectedPr {
  url: string;
  number: number;
  title: string | null;
  /** The shell cwd Claude Code stamped on the call's record; null when absent. */
  cwd: string | null;
}

interface PendingCreate {
  command: string;
  cwd: string | null;
}

interface Entry {
  offset: number;
  size: number;
  /** `gh pr create` calls whose result has not been seen yet, by tool_use id. */
  pending: Map<string, PendingCreate>;
  newest: DetectedPr | null;
}

const cache = new Map<string, Entry>();

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The PR title a `gh pr create` command line carries; null when it has none or it comes from a heredoc / command substitution. */
export function parsePrTitle(command: string): string | null {
  const m = TITLE_RE.exec(command);
  if (!m) return null;
  const value = m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]);
  if (value === undefined || value === '' || value.startsWith('$(')) return null;
  return value;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => isObject(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function settle(entry: Entry, block: Record<string, any>, rec: Record<string, any>): void {
  const call = entry.pending.get(block.tool_use_id);
  if (call) entry.pending.delete(block.tool_use_id);
  const cwd = call ? call.cwd : nonEmpty(rec.cwd);
  const title = call ? parsePrTitle(call.command) : null;

  const op = isObject(rec.toolUseResult) && isObject(rec.toolUseResult.gitOperation) ? rec.toolUseResult.gitOperation.pr : undefined;
  if (isObject(op)) {
    if (op.action === 'created' && typeof op.number === 'number' && typeof op.url === 'string' && ANY_PR_RE.test(op.url)) {
      entry.newest = { url: op.url, number: op.number, title, cwd };
    }
    return;
  }
  if (!call || block.is_error === true) return;
  const urls = [...resultText(block.content).matchAll(PR_URL_RE)];
  const last = urls[urls.length - 1];
  if (last) entry.newest = { url: last[0], number: Number(last[1]), title, cwd };
}

function foldLine(entry: Entry, line: Buffer): void {
  // Most lines are neither a create nor its answer; skip them without decoding.
  let hit = MARKERS.some((m) => line.includes(m));
  if (!hit && entry.pending.size > 0) for (const id of entry.pending.keys()) if (line.includes(id)) { hit = true; break; }
  if (!hit) return;

  let rec: any;
  try { rec = JSON.parse(line.toString('utf8')); } catch { return; }
  const content = rec?.message?.content;
  if (!Array.isArray(content)) return;

  // The substring hit is not trusted: the words also turn up in prose, so only the exact block shape counts.
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'tool_use' && block.name === 'Bash' && typeof block.id === 'string') {
      const command = isObject(block.input) && typeof block.input.command === 'string' ? block.input.command : '';
      if (command.includes(CREATE_CMD)) entry.pending.set(block.id, { command, cwd: nonEmpty(rec.cwd) });
    } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      settle(entry, block, rec);
    }
  }
}

/** Fold `[entry.offset, size)` (`foldLines`); `entry.offset` advances past whole lines only, so an unterminated last line waits for the next call. */
function foldFrom(fd: number, entry: Entry, size: number): void {
  foldLines(fd, entry, size, line => foldLine(entry, line));
}

/** The newest PR the session created; null when none or the file is gone. Throws on any other I/O error, keeping what was folded. */
export function readSessionPr(filePath: string): DetectedPr | null {
  let entry = cache.get(filePath);

  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return null; }
    throw e;
  }

  if (entry && size < entry.size) { cache.delete(filePath); entry = undefined; }
  if (entry && size === entry.offset) return entry.newest;

  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return null; }
    throw e;
  }

  if (!entry) {
    entry = { offset: 0, size: 0, pending: new Map(), newest: null };
    cache.set(filePath, entry);
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  try {
    foldFrom(fd, entry, size);
    entry.size = size;
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing left to do */ }
  }
  return entry.newest;
}

/** Folds in flight, by file: a second async reader waits on the first, then folds only what was appended since, never the same bytes twice. */
const inflight = new Map<string, Promise<unknown>>();

/**
 * {@link readSessionPr} for the HTTP route: the same answer from the same cache, folded at most one slice per event-loop turn. Rejects where the sync read
 * throws. A file that shrank under the fold drops its entry and is folded again from the start; an entry evicted mid-fold is finished as an orphan.
 */
export async function readSessionPrAsync(filePath: string): Promise<DetectedPr | null> {
  for (;;) {
    // Single-flight: wait out the fold in flight (its failure is ours too), then fold only what was appended since.
    for (let busy = inflight.get(filePath); busy; busy = inflight.get(filePath)) await busy;

    let size: number;
    try {
      size = fs.statSync(filePath).size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(filePath); return null; }
      throw e;
    }

    let entry = cache.get(filePath);
    if (entry && size < entry.size) { cache.delete(filePath); entry = undefined; }
    if (entry && size === entry.offset) return entry.newest;
    if (!entry) {
      entry = { offset: 0, size: 0, pending: new Map(), newest: null };
      cache.set(filePath, entry);
      if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    }

    const folding = entry;
    const run = foldLinesInSlices(filePath, folding, size, line => foldLine(folding, line));
    inflight.set(filePath, run);
    let result: Awaited<typeof run>;
    try {
      result = await run;
    } finally {
      if (inflight.get(filePath) === run) inflight.delete(filePath);
    }
    if (result.status === 'done') {
      if (folding.size < size) folding.size = size;
      return folding.newest;
    }
    if (cache.get(filePath) === folding) cache.delete(filePath);
    if (result.status === 'gone') return null;
  }
}

/** Test seam: forget every file. */
export function resetPrDetectCache(): void {
  cache.clear();
  inflight.clear();
}
