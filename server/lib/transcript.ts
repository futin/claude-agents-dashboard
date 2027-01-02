/**
 * transcript.ts — read token usage, metadata, and current activity from a
 * Claude Code session transcript (JSONL). Self-contained, zero runtime deps.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';

import { boundaries, findCompactPreTokens, forgetCompactHistory, preTokensFromRecord, resolveCompactPreTokens } from './compact-history.js';
import { forgetCompactWindow, frozenCompactWindow, hearProject } from './compact-window.js';
import { foldLines } from './jsonl-tail.js';
import { findModelIdentity, forgetModelIdentity, identities, resolveModelIdentity } from './model-identity.js';
import { openAhead } from './open-ahead.js';
import { warmRecordCaches } from './record-cache.js';
import { findTitle, forgetTitle, resolveSessionTitle, titles } from './title-cache.js';
import { isConversationRecord } from './transcript-record.js';
import { isInterruptText, turnKind, type TurnKind } from './transcript-text.js';

import type { Activity, ApiErrorState } from '../../shared/types.js';

// The record filter lives in a zero-import leaf so `pnpm plugin:gen` can generate it for `/kaizen` (#580); re-exported so no importer changes.
export { isConversationRecord };

export const STANDARD_WINDOW = 200000;
export const LARGE_WINDOW = 1000000;
/** A 1M grant to a 200k-native model is recorded only on the session's model attachment (`model-identity.ts`), never in `message.model`. */
const LARGE_MARKER = '[1m]';
/**
 * Families whose native window is 1M from version 4.6 on, per platform.claude.com's
 * models overview (read 2026-09-24): Fable 5.1, Opus 5.5 and Sonnet 5 are 1M, Haiku 4.5
 * is 200k. Measured the same day, 49 transcripts here whose identity never carried
 * `[1m]` ran past 200k — up to 567k on `claude-opus-5` — so the marker is not the grant.
 */
const LARGE_NATIVE_FAMILIES = new Set(['opus', 'sonnet', 'fable', 'mythos']);
/** `claude-<family>-<major>[-<minor>]`; a date suffix (`-20250514`) is not a minor version. */
const MODEL_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=-|\[|$)/;
export const DEFAULT_TAIL_BYTES = 256 * 1024;
/** Largest tail window any reader grows to: the newest usage record sat at most 2.3 MB from the end of a file at any point (3,944 transcripts, 2026-12-24). */
export const TAIL_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Window for the launch-cwd read. Measured 2026-09-02 across all 652 transcripts
 * on this machine, the first `cwd`-bearing record (always the head `attachment`) ends by
 * byte 7,837 — this is a little over 2x that, and a miss fails open rather than
 * guessing (see {@link ParsedTranscript.originCwd}).
 */
export const HEAD_BYTES = 16 * 1024;

/**
 * Tools whose trailing `tool_use` means the session is parked on a human, not
 * churning: both draw an approval surface (the question dialog, the plan card)
 * and neither writes anything more to the transcript until you respond — so the
 * unanswered call IS the wait, readable straight off disk with no hook.
 *
 * This is why they differ from a permission dialog, which the TUI draws without
 * recording anything (see `docs/subsystems/permission-notify.md`).
 */
export const WAIT_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * The {@link turnKind}s that are local CLI plumbing rather than something said to the model: a slash command, a `!` command, and the output of either. A
 * message merely *mentioning* one of their tags is `typed`.
 */
const PLUMBING_KINDS: ReadonlySet<TurnKind> = new Set(['command', 'shell', 'shell-output', 'echo']);

/** Text of a message record's content, whether stored as a string or as blocks. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const first = content.find((b: any) => b && b.type === 'text' && typeof b.text === 'string') as any;
  return first ? first.text : '';
}

export interface ParsedTranscript {
  /** Set when a read below the tail window failed, so a field that comes from there may be missing: an answer for this call, never one to keep. */
  partial?: true;
  /** Context held: the newest usage record's total, or an estimate when a compaction is newer than every usage record ({@link compactedTokens}). */
  tokens: number;
  model: string;
  contextWindow: number;
  contextPct: number;
  activity: Activity | null;
  cwd: string | null;
  /**
   * Where the session was *launched*: the cwd of the oldest record that carries
   * one. Null when the head window held none (fail open — never a guess).
   *
   * Distinct from {@link cwd}, the newest record's, because the two drift apart
   * in both directions: a `cd` inside a Bash tool call moves the transcript's
   * cwd while the process stays put, and entering a worktree chdir's the process
   * so the newest cwd is the accurate one. Neither is reliable alone, so the
   * liveness gate in `scan.ts` matches on either (bug-7).
   */
  originCwd: string | null;
  /**
   * The account the transcript names itself: its last `session-owner` record in the tail window, else the first in the head window. Null on a transcript old
   * enough to predate the record. Not yet "the session's account": a later launch can have moved it (`account-of.ts`).
   */
  owner: string | null;
  gitBranch: string | null;
  version: string | null;
  /**
   * How the CLI was entered, verbatim off the record: `cli` (terminal),
   * `claude-desktop` (desktop app), `sdk-cli` (headless `-p` — a dashboard
   * spawn). Null on a transcript old enough to predate the field. Every
   * user/assistant record carries it (measured 2026-08-17: 1504/1504 across the
   * newest 12 transcripts on this machine), so the tail window always holds one — which
   * is what makes a session's surface readable with no stored state. `scan.ts`
   * maps it to `Session.surface`; this stays the raw value.
   */
  entrypoint: string | null;
  /** The newest main-chain assistant record's `effort`, verbatim; null when the scan met none. `scan.ts` maps it to `Session.effort`. */
  effort: string | null;
  /** User-set custom title (newest custom-title record); null when unnamed or placeholder. */
  sessionName: string | null;
  lastTimestamp: string | null;
  /**
   * Timestamp of the newest conversational message (user/assistant) record —
   * i.e. real agent activity. Unlike file mtime this ignores selection-only
   * writes (mode/last-prompt/custom-title records, which carry no timestamp),
   * so it's the reliable signal for recency.
   */
  lastMessageTs: string | null;
  /**
   * At least one conversational (user/assistant) message record was found.
   * False for a freshly-created transcript that only holds queue-operation/
   * attachment/meta records — e.g. a session just started or just `/clear`ed,
   * which has no content worth showing.
   */
  hasMessages: boolean;
  /**
   * Every conversational record this transcript has is local slash-command
   * plumbing — a `/login` (or `!ls`) run in a fresh terminal, which writes
   * user-role messages and stops: no assistant turn, no tokens. `hasMessages`
   * cannot catch it, because those records ARE messages; left alone it reads as
   * recent + turn-open and shows a phantom "your turn" row.
   *
   * Decided from the newest conversational record plus `tokens === 0`. The
   * token half is load-bearing: the same command run at the END of a real
   * session leaves usage on an older assistant record, and that session must
   * stay visible.
   */
  commandOnly: boolean;
  /**
   * The newest turn ended: cleanly (stop_reason "end_turn"), on an API-error record, whose own stop_reason says nothing, on the user's interrupt
   * ({@link interrupted}), or in a manual compaction. Read, like the three fields below, from the newest message record that is not a local command's echo
   * ({@link turnKind}).
   */
  turnComplete: boolean;
  /** The user stopped that turn ({@link isInterruptText}): it is over, but its work is not done. */
  interrupted: boolean;
  /** Newest assistant action is an unanswered {@link WAIT_TOOLS} call. */
  waitingOnQuestion: boolean;
  /** That record's API error, when it is an API-error turn end. */
  apiError: ApiErrorState | null;
}

interface TailResult {
  text: string;
  truncated: boolean;
  /** Byte offset the window starts at (0 when the whole file was read). */
  start: number;
  /** Total file size, so callers can reason about what lies below the window. */
  size: number;
}

/** Read the trailing `tailBytes` of a file as UTF-8, tolerant of big files. */
export function readTail(filePath: string, tailBytes: number): TailResult | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    const start = size > tailBytes ? size - tailBytes : 0;
    const length = size - start;
    if (length <= 0) return { text: '', truncated: false, start: 0, size };
    const buf = Buffer.alloc(length);
    // A file truncated between the fstat and the read yields fewer bytes; the rest of `buf` is zeros, never content.
    const n = fs.readSync(fd, buf, 0, length, start);
    return { text: buf.toString('utf8', 0, n), truncated: start > 0, start, size: n < length ? start + n : size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** The next tail window after one of `current` bytes that held too little, or null when it reached the start of the file or {@link TAIL_MAX_BYTES}. */
function nextTailBytes(current: number, size: number): number | null {
  return current >= size || current >= TAIL_MAX_BYTES ? null : Math.min(current * 4, TAIL_MAX_BYTES);
}

/**
 * Run `read` over the last `tailBytes` of a file, and over a window four times as large while `enough` turns its answer down, up to the start of the file or
 * {@link TAIL_MAX_BYTES}; the last window's answer stands. One record can be larger than any fixed window, and a single look then finds no whole record.
 * `read` gets the window's lines and the index of the first whole one. Null when the file cannot be read. The only caller of {@link readTail}
 * (`test/guards/transcript-windows.test.ts`).
 */
export function readTailUntil<T>(
  filePath: string, tailBytes: number, read: (lines: string[], first: number, tail: TailResult) => T, enough: (value: T) => boolean
): T | null {
  for (let bytes = tailBytes; ;) {
    const tail = readTail(filePath, bytes);
    if (!tail) return null;
    const value = read(tail.text.split('\n'), tail.truncated ? 1 : 0, tail);
    const next = enough(value) ? null : nextTailBytes(bytes, tail.size);
    if (next === null) return value;
    bytes = next;
  }
}

/** Read the leading `headBytes` of a file as UTF-8, tolerant of big files. */
export function readHead(filePath: string, headBytes: number): TailResult | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    const length = Math.min(size, headBytes);
    if (length <= 0) return { text: '', truncated: false, start: 0, size };
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, 0);
    return { text: buf.toString('utf8', 0, n), truncated: length < size, start: 0, size: n < length ? n : size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

interface OriginEntry {
  cwd: string | null;
  /** First `session-owner` account in the head window; undefined while the window was not full yet when read, so the record may still come. */
  owner: string | null | undefined;
  /** File size the answer was established at. */
  size: number;
}

/**
 * A transcript's launch cwd never changes, and the scan re-reads every session
 * every 3s — so the head read happens once per file, not once per poll.
 * Least-recently-used past {@link ORIGIN_MAX} entries, and a transcript found gone is dropped (#721), so a long-running server holds one entry per
 * transcript it still sees, not one per transcript it ever saw.
 */
const originCache = new Map<string, OriginEntry>();
let originHeadReads = 0;
/** The part of {@link originHeadReads} {@link warmLaunchCwds} made — a test reads it to prove the poll's synchronous scan read no head. */
let originWarmHeadReads = 0;
/** Most launch cwds held. Far above the transcripts one lookback lists, so in steady state nothing the scan uses is evicted. */
export const ORIGIN_MAX = 4096;
let originMax = ORIGIN_MAX;

/** Remember `entry` as the newest use of `filePath`, evicting the least recently used past the cap. */
function putOrigin(filePath: string, entry: OriginEntry): void {
  originCache.delete(filePath);
  originCache.set(filePath, entry);
  while (originCache.size > originMax) originCache.delete(originCache.keys().next().value as string);
}

/** Forget a transcript's launch cwd — it is gone from disk. */
export function forgetOrigin(filePath: string): void {
  originCache.delete(filePath);
}

/** Test seam: drop all remembered launch cwds. */
export function resetOriginCache(): void {
  originCache.clear();
  originHeadReads = 0;
  originWarmHeadReads = 0;
}

/** Test seam: change the origin cache's entry cap; null restores {@link ORIGIN_MAX}. */
export function setOriginCacheMax(n: number | null): void {
  originMax = n === null ? ORIGIN_MAX : n;
  while (originCache.size > originMax) originCache.delete(originCache.keys().next().value as string);
}

/** Test seam: how many times we actually went to disk for a head window. */
export function originCacheStats(): { entries: number; headReads: number; warmHeadReads: number } {
  return { entries: originCache.size, headReads: originHeadReads, warmHeadReads: originWarmHeadReads };
}

/** Oldest record carrying a string `cwd`, scanning the given lines forward. */
function firstCwd(lines: string[], first: number): string | null {
  for (let i = first; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (typeof rec.cwd === 'string') return rec.cwd;
  }
  return null;
}

/** Newest record carrying a non-empty string `cwd`, as {@link scanTail} picks it. */
function newestCwd(lines: string[], first: number): string | null {
  for (let i = lines.length - 1; i >= first; i--) {
    if (!lines[i]!.includes('"cwd"')) continue;
    try {
      const rec = JSON.parse(lines[i]!);
      if (typeof rec.cwd === 'string' && rec.cwd) return rec.cwd;
    } catch { /* a torn line */ }
  }
  return null;
}

/** The account of one line when it is a `session-owner` record. The substring test comes first: almost no line is one, and parsing each costs. */
function ownerOnLine(line: string): string | null {
  if (!line.includes('"session-owner"')) return null;
  try {
    const rec = JSON.parse(line);
    return rec?.type === 'session-owner' && typeof rec.accountUuid === 'string' && rec.accountUuid ? rec.accountUuid : null;
  } catch {
    return null;
  }
}

/** What the head window alone tells: the first cwd and the first owner. */
function originOf(head: TailResult): { cwd: string | null; owner: string | null | undefined } {
  const lines = head.text.split('\n');
  let owner: string | null = null;
  for (const line of lines) if ((owner = ownerOnLine(line)) !== null) break;
  return { cwd: firstCwd(lines, 0), owner: owner ?? (head.size >= HEAD_BYTES ? null : undefined) };
}

/** The newest owner the tail holds, else the head's. `headOwner` is null when the tail is the whole file: it has been searched already. */
function resolveOwner(lines: string[], first: number, headOwner: string | null): string | null {
  for (let i = lines.length - 1; i >= first; i--) {
    const owner = ownerOnLine(lines[i]!);
    if (owner !== null) return owner;
  }
  return headOwner;
}

/**
 * Resolve the launch cwd, paying for a second read only when one is needed.
 *
 * An untruncated tail already holds the whole file, so its oldest decoded line
 * *is* the first record — scan what's in memory instead of touching the disk.
 */
function resolveOrigin(
  filePath: string,
  tail: TailResult,
  lines: string[],
  first: number,
  failed: () => void
): { cwd: string | null; owner: string | null } {
  if (!tail.truncated) return { cwd: firstCwd(lines, first), owner: null };

  const prev = originCache.get(filePath);
  if (prev) {
    // Shrunk ⇒ rotated or truncated; nothing we remembered describes this file.
    if (tail.size < prev.size) originCache.delete(filePath);
    else if (prev.owner !== undefined) {
      putOrigin(filePath, { ...prev, size: tail.size });
      return { cwd: prev.cwd, owner: prev.owner };
    }
  }

  const head = readHead(filePath, HEAD_BYTES);
  if (!head) {
    failed();
    return { cwd: null, owner: null };                          // unreadable now — remember nothing
  }
  originHeadReads++;
  // A partial trailing line can't parse, so no need to trim the window's end.
  // Past the tail window the head window is long full, so an owner it lacks now it lacks for good.
  const origin = originOf(head);
  const owner = origin.owner ?? null;
  putOrigin(filePath, { cwd: origin.cwd, owner, size: tail.size });
  return { cwd: origin.cwd, owner };
}

/**
 * The launch cwd from the head window alone, without the 256 KB tail read `readTranscript` pays — what the scan's project filter and project list run
 * over every transcript in the lookback. Shares `originCache` with `resolveOrigin`: both answer "first cwd in the head window", so an entry either
 * writes is right for the other. A null is not cached: a fresh transcript may not have written its first cwd record yet, and remembering that would hide
 * the session from its project for good. `size` is the file size the caller already has from its listing.
 */
export function launchCwd(filePath: string, size: number): string | null {
  const prev = originCache.get(filePath);
  if (prev && size >= prev.size && prev.cwd !== null) {
    putOrigin(filePath, prev);
    return prev.cwd;
  }
  const head = readHead(filePath, HEAD_BYTES);
  if (!head) {
    // Unreadable now — most often deleted; a remembered cwd would outlive the file.
    originCache.delete(filePath);
    return null;
  }
  originHeadReads++;
  const origin = originOf(head);
  if (origin.cwd !== null) putOrigin(filePath, { ...origin, size: head.size });
  return origin.cwd;
}

/** Sum the context-contributing token fields from a record's usage block. */
export function usageTokens(record: any): number {
  const u = record && record.message && record.message.usage;
  if (!u || typeof u !== 'object') return 0;
  const total =
    (Number.isFinite(u.input_tokens) ? u.input_tokens : 0) +
    (Number.isFinite(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0) +
    (Number.isFinite(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0);
  return total > 0 ? total : 0;
}

/** How far into a file {@link firstTurnTokens} looks, and in what steps. The farthest first usage record here ends at 1.26 MB (2026-12-24). */
const FIRST_TURN_MAX_BYTES = 2 * 1024 * 1024;
const FIRST_TURN_STEP_BYTES = 256 * 1024;
const FIRST_TURN_ENTRIES_MAX = 4096;
/** Usage of each session's first turn, which never changes once written; least recently used out first. */
const firstTurns = new Map<string, number>();
let firstTurnReads = 0;

/** Test seam: drop every remembered first turn and zero the counter. */
export function resetFirstTurnCache(): void {
  firstTurns.clear();
  firstTurnReads = 0;
}

/** Test seam: first turns held, and how many times a file was read for one. */
export function firstTurnStats(): { entries: number; reads: number } {
  return { entries: firstTurns.size, reads: firstTurnReads };
}

/** Context the session's first turn read: its first main-chain assistant record with usage, from the file's start. 0 when there is none, which is not kept. */
function firstTurnTokens(filePath: string, failed: () => void): number {
  const held = firstTurns.get(filePath);
  let found = held ?? 0;
  if (held === undefined) {
    firstTurnReads++;
    const take = (line: Buffer): void => {
      if (found > 0 || !line.includes('"usage"')) return;
      try {
        const rec = JSON.parse(line.toString('utf8'));
        if (isConversationRecord(rec) && rec.message?.role === 'assistant' && !rec.isSidechain) found = usageTokens(rec);
      } catch { /* a torn line */ }
    };
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, 'r');
      const { size } = fs.fstatSync(fd);
      const limit = Math.min(size, FIRST_TURN_MAX_BYTES);
      const cursor = { offset: 0 };
      let carry: Buffer = Buffer.alloc(0);
      for (let end = 0; end < limit && found === 0;) {
        end = Math.min(limit, end + FIRST_TURN_STEP_BYTES);
        carry = foldLines(fd, cursor, end, take, { carry, chunkBytes: FIRST_TURN_STEP_BYTES });
      }
      if (limit === size) take(carry);
    } catch {
      failed();
      return 0;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    if (found === 0) return 0;
  }
  firstTurns.delete(filePath);
  firstTurns.set(filePath, found);
  if (firstTurns.size > FIRST_TURN_ENTRIES_MAX) firstTurns.delete(firstTurns.keys().next().value as string);
  return found;
}

/**
 * The context a session holds right after a compaction, before a turn has measured it. The boundary's `postTokens` leaves out the system prompt, the tools
 * and the files attached again: the next real turn read 3.1 times as much (median of 1,182 compactions, 2026-12-24). Adding the usage of the session's
 * first turn, which is mostly those parts, lands within 0.90 to 1.14 of it. Never more than the compaction started from.
 */
function compactedTokens(filePath: string, postTokens: number, preTokens: number | null, failed: () => void): number {
  return Math.min(postTokens + firstTurnTokens(filePath, failed), preTokens ?? Infinity);
}

/**
 * Pick a context window size. Order: the dashboard's own env override, then
 * the model maximum — context past 200k, live or at the newest compaction
 * (proof, so it beats any identity), then a `[1m]` marker, then the native
 * window of the model named by the session's identity or else `message.model`
 * (see {@link nativeWindow}) — capped at the session's configured compact
 * window, as Claude Code caps it. Context already past that window proves the
 * cap is not in force, so the tokens beat the file.
 *
 * @param identityModel `identity.modelId` off the newest model attachment, if any
 * @param compactWindow the session's `autoCompactWindow` (see `compact-window.ts`), if any
 * @param compactedAt   `preTokens` of the session's newest compaction (see `compact-history.ts`), if any
 */
export function resolveWindow(
  tokens: number, model: string, env?: NodeJS.ProcessEnv, identityModel?: string | null,
  compactWindow?: number | null, compactedAt?: number | null
): number {
  const e = env || (typeof process !== 'undefined' ? process.env : {}) || {};
  const override = Number.parseInt(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW || e.CLAUDE_OBS_CONTEXT_WINDOW || '', 10);
  if (Number.isInteger(override) && override > 0) return override;
  const reached = Math.max(Number.isFinite(tokens) ? tokens : 0, Number.isFinite(compactedAt) ? compactedAt as number : 0);
  const modelMax = modelMaxWindow(reached, model, identityModel);
  if (typeof compactWindow === 'number' && compactWindow > 0 && reached <= compactWindow) return Math.min(modelMax, compactWindow);
  return modelMax;
}

function modelMaxWindow(reached: number, model: string, identityModel?: string | null): number {
  if (reached > STANDARD_WINDOW) return LARGE_WINDOW;
  if (typeof identityModel === 'string' && identityModel.includes(LARGE_MARKER)) return LARGE_WINDOW;
  if (typeof model === 'string' && model.includes(LARGE_MARKER)) return LARGE_WINDOW;
  return nativeWindow(identityModel) ?? nativeWindow(model) ?? STANDARD_WINDOW;
}

/** Native window for a parseable model id — 1M for a large family at 4.6 or later, else 200k — or null for an unparseable one. */
function nativeWindow(id: string | null | undefined): number | null {
  const m = typeof id === 'string' ? MODEL_ID.exec(id) : null;
  if (!m) return null;
  const major = Number(m[2]), minor = m[3] === undefined ? 0 : Number(m[3]);
  const large = LARGE_NATIVE_FAMILIES.has(m[1]) && (major > 4 || (major === 4 && minor >= 6));
  return large ? LARGE_WINDOW : STANDARD_WINDOW;
}

/**
 * The cut applied to every free-form argument below. It is a transport bound,
 * not a display one: the board's collapsed rows show the tool *name* only and
 * the open body wraps whatever arrives, so anything shorter than this is the
 * client being handed a truncation it never asked for — an 80-char cut ate the
 * tail of most absolute paths and any shell command worth reading.
 */
const DETAIL_MAX = 200;

/** Short human label describing what a tool_use block is doing. */
export function describeTool(block: any): string {
  const input = (block && block.input) || {};
  switch (block && block.name) {
    case 'Task':
    case 'Agent': // Claude Code renamed the subagent tool from Task to Agent (#594)
      return [input.subagent_type, input.description].filter(Boolean).join(': ');
    case 'Bash':
      return String(input.description || input.command || '').slice(0, DETAIL_MAX);
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return String(input.file_path || input.notebook_path || '').slice(0, DETAIL_MAX);
    case 'Grep':
    case 'Glob':
      return String(input.pattern || '').slice(0, DETAIL_MAX);
    case 'Skill':
      return String(input.skill || '');
    default: {
      const first = Object.values(input).find(v => typeof v === 'string');
      return first ? String(first).slice(0, DETAIL_MAX) : '';
    }
  }
}

/**
 * Newest usable custom-title in the tail window, scanned newest-first.
 *
 * Separate from the main scan on purpose: that loop breaks as soon as its six
 * fields are filled — usually within a couple of records — while the title sits
 * deeper. Claude Code appends a custom-title record when the session is named
 * or selected, then normal work piles on top of it, so the title is the newest
 * record only right after a select. Folding sessionName into that break
 * condition would instead force a full-window scan for every *unnamed* session
 * on every 3s poll. Here only lines textually holding the marker are parsed, so
 * this stays a string scan over text already in memory.
 *
 * A placeholder ("New session") does not stop the search — an older real title
 * still wins. A miss here is not the end: `resolveSessionTitle` hunts below the
 * window and remembers what it finds (see `title-cache.ts`).
 */
function findSessionName(lines: string[], first: number): string | null {
  return findTitle(lines, first);
}

function apiErrorOf(rec: any): ApiErrorState {
  const resetsAt = rec.quotaLimits?.resetsAt;
  return {
    kind: typeof rec.error === 'string' ? rec.error : 'unknown',
    text: contentText(rec.message.content).trim(),
    resetsAtMs: typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? resetsAt * 1000 : null
  };
}

/**
 * Everything {@link readTranscript} learns from the tail bytes: every returned field but the window and the percent, which are recomputed per call
 * from `identityModel`, `compactedAt` and `size` because they read env overrides and the compact-window cache (`docs/subsystems/session-scan.md`).
 */
type TailScan = Omit<ParsedTranscript, 'contextWindow' | 'contextPct'> & { identityModel: string | null; compactedAt: number | null; size: number };

/** Tail scans memoised per path, keyed by the stat that preceded them; a `Map` in least-recently-used order. */
export const TRANSCRIPT_MEMO_MAX = 1024;
let memoMax = TRANSCRIPT_MEMO_MAX;
const memo = new Map<string, { size: number; mtimeMs: number; scan: TailScan }>();
let memoScans = 0;
let memoHits = 0;
/** The part of {@link memoScans} {@link warmTranscripts} made. */
let memoWarmScans = 0;

/** Test seam: forget every memoised tail scan and zero the counters. */
export function resetTranscriptMemo(): void {
  memo.clear();
  memoScans = 0;
  memoHits = 0;
  memoWarmScans = 0;
}

/** Test seam: tail scans actually performed, memo hits, and entries held. */
export function transcriptMemoStats(): { scans: number; hits: number; entries: number; warmScans: number } {
  return { scans: memoScans, hits: memoHits, entries: memo.size, warmScans: memoWarmScans };
}

/** Test seam: change the memo's entry cap; null restores {@link TRANSCRIPT_MEMO_MAX}. */
export function setTranscriptMemoMax(n: number | null): void {
  memoMax = n === null ? TRANSCRIPT_MEMO_MAX : n;
  while (memo.size > memoMax) memo.delete(memo.keys().next().value as string);
}

/**
 * Drop everything the per-transcript caches hold for a file that is gone (#721): the memo, the compact window, the origin, the first turn and the three record
 * caches.
 */
function forgetTranscript(filePath: string): void {
  memo.delete(filePath);
  forgetCompactWindow(filePath);
  forgetOrigin(filePath);
  firstTurns.delete(filePath);
  forgetTitle(filePath);
  forgetModelIdentity(filePath);
  forgetCompactHistory(filePath);
}

/**
 * Read a transcript and return usage, metadata, and current activity. An unchanged file (same size and mtime as the last default-tail read) is served
 * from the memo without reading a byte; the window and percent are still computed on every call. A `partial` answer is not memoised. `memo: false` reads past the memo and leaves it as it
 * was, for a caller that keeps its own answer per file and would only push listed sessions out.
 */
export function readTranscript(
  filePath: string,
  options: { tailBytes?: number; memo?: boolean } = {}
): ParsedTranscript | null {
  const custom = Number.isInteger(options.tailBytes) && (options.tailBytes as number) > 0 && options.tailBytes !== DEFAULT_TAIL_BYTES;
  const memoised = !custom && options.memo !== false;
  let st: fs.Stats;
  try { st = fs.statSync(filePath); } catch { forgetTranscript(filePath); return null; }
  if (!st.isFile()) { forgetTranscript(filePath); return null; }

  let scan: TailScan | null;
  const prev = memoised ? memo.get(filePath) : undefined;
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
    memoHits++;
    memo.delete(filePath);
    memo.set(filePath, prev);
    scan = prev.scan;
  } else {
    scan = scanTail(filePath, custom ? options.tailBytes as number : DEFAULT_TAIL_BYTES);
    if (memoised) {
      memo.delete(filePath);
      // Keyed by the stat taken before the read: an append in between stores a scan newer than its key, so the next call misses and reads once more.
      if (scan && !scan.partial) {
        memo.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, scan });
        if (memo.size > memoMax) memo.delete(memo.keys().next().value as string);
      }
    }
  }
  if (!scan) return null;

  const { identityModel, compactedAt, size, ...fields } = scan;
  const win = resolveWindow(
    fields.tokens, fields.model, undefined, identityModel,
    frozenCompactWindow(filePath, size, fields.originCwd, identityModel || fields.model, fields.owner, !fields.partial), compactedAt
  );
  const contextPct = win > 0 ? Math.min(100, Math.round((fields.tokens / win) * 1000) / 10) : 0;
  return { ...fields, contextWindow: win, contextPct };
}

/**
 * How long an async warm below may run before it yields to the event loop. The warms together took a cold first poll's longest event-loop block from 533–660 ms
 * to 40–113 ms (2026-12-03, 16 runs over 3,700 transcripts, load 10–26 on 10 cores).
 */
const WARM_SLICE_MS = 8;
let warmSliceMs = WARM_SLICE_MS;

/** Test seam: a different slice; 0 yields after every file. `null` restores {@link WARM_SLICE_MS}. */
export function setWarmSliceMs(ms: number | null): void {
  warmSliceMs = ms ?? WARM_SLICE_MS;
}

/**
 * A slice timer for an async warm: await the function it returns after each unit of work, and it yields to the event loop once a slice's time
 * ({@link setWarmSliceMs}) is spent, so no single turn runs past the slice by more than one unit.
 */
export function sliceClock(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < warmSliceMs) return;
    await new Promise(resolve => setImmediate(resolve));
    since = performance.now();
  };
}

/** Run `step` over `items` in {@link sliceClock} slices, opening ahead (`open-ahead.ts`) each file `coldFile` names — the ones the step will read. */
export async function inSlices<T>(items: readonly T[], coldFile: (item: T) => string | null, step: (item: T) => void): Promise<void> {
  const tick = sliceClock();
  for (const item of items) {
    const file = coldFile(item);
    if (file !== null) await openAhead(file);
    step(item);
    await tick();
  }
}

/** `length` bytes of an open file from `start`, shaped as {@link readTail} and {@link readHead} shape theirs; `size` is the file's. */
async function readWindow(handle: fsp.FileHandle, start: number, length: number, size: number): Promise<TailResult> {
  if (length <= 0) return { text: '', truncated: false, start: 0, size };
  const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, start);
  return { text: buffer.toString('utf8', 0, bytesRead), truncated: length < size, start, size: bytesRead < length ? start + bytesRead : size };
}

/**
 * {@link readTranscript}'s `originCwd` and `cwd` alone, from one asynchronous open and with {@link readTailUntil}'s window steps. The full parse opens a long
 * transcript up to five times on the event loop,
 * and where opens are slow (an on-access scanner: ~10 ms each on 2026-12-23) the startup pass over every project dir held the server for 15 s in all
 * (355 dirs, load about 60).
 */
export async function readCwds(filePath: string): Promise<Pick<ParsedTranscript, 'originCwd' | 'cwd'> | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(filePath, 'r');
    const st = await handle.stat();
    if (!st.isFile()) return null;
    let tail: TailResult, lines: string[], cwd: string | null;
    let bytes: number | null = DEFAULT_TAIL_BYTES;
    do {
      const length = Math.min(st.size, bytes);
      tail = await readWindow(handle, st.size - length, length, st.size);
      lines = tail.text.split('\n');
      cwd = newestCwd(lines, tail.truncated ? 1 : 0);
      bytes = cwd === null ? nextTailBytes(bytes, st.size) : null;
    } while (bytes !== null);
    if (!tail.truncated) return { originCwd: firstCwd(lines, 0), cwd };
    const origin = originOf(await readWindow(handle, 0, HEAD_BYTES, st.size));
    putOrigin(filePath, { cwd: origin.cwd, owner: origin.owner ?? null, size: tail.size });
    return { originCwd: origin.cwd, cwd };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** True when {@link launchCwd} would answer `file` at `size` from the origin cache, reading nothing. */
function originHolds(file: string, size: number): boolean {
  const prev = originCache.get(file);
  return prev !== undefined && size >= prev.size && prev.cwd !== null;
}

/** True when {@link readTranscript} would answer `file` from the tail memo; one stat, which `readTranscript` repeats. */
function memoHolds(file: string): boolean {
  const prev = memo.get(file);
  if (!prev) return false;
  try {
    const st = fs.statSync(file);
    return prev.size === st.size && prev.mtimeMs === st.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * Fill the origin cache for `refs` the way {@link launchCwd} would, a few files per event-loop turn (#721). The sessions poll runs it over the lookback
 * before `scanCandidates`, whose synchronous loop then reads no head: cold, that loop read one 16 KB head per transcript in the lookback in one turn.
 */
export async function warmLaunchCwds(refs: readonly { file: string; size: number }[]): Promise<void> {
  await inSlices(refs, ref => originHolds(ref.file, ref.size) ? null : ref.file, ref => {
    const before = originHeadReads;
    launchCwd(ref.file, ref.size);
    originWarmHeadReads += originHeadReads - before;
  });
}

/** {@link launchCwd} for a caller without the file's size. */
function launchCwdOf(file: string): string | null {
  try { return launchCwd(file, fs.statSync(file).size); } catch { return null; }
}

/** What {@link scanTail} looks for below the tail window. */
const RECORD_CACHES = [titles, identities, boundaries];

/**
 * Fill the tail memo for `files` the way {@link readTranscript} would, one file at a time with yields between slices (#721). The sessions poll runs it
 * over each tail the ranking asks for (`warmScanCandidates`) and over the candidate pool before `scanSessions`, whose ranking and rows then hit the memo
 * instead of each parsing a 256 KB tail in the same turn. What lies below the tail of a cold file is walked in slices first ({@link warmRecordCaches},
 * #948), or that one read would search the whole file in its turn, three times.
 * The first read of a transcript also reads its project's settings, on the user's own drive, so that drive is asked first ({@link hearProject}).
 */
export async function warmTranscripts(files: readonly string[]): Promise<void> {
  const tick = sliceClock();
  for (const file of files) {
    if (!memoHolds(file)) {
      await openAhead(file);
      await warmRecordCaches(file, RECORD_CACHES, DEFAULT_TAIL_BYTES);
    }
    const launched = launchCwdOf(file);
    if (launched) await hearProject(file, launched);
    const before = memoScans;
    readTranscript(file);
    memoWarmScans += memoScans - before;
    await tick();
  }
}

/** What one tail window yields; {@link scanTail} adds what comes from below the window. */
interface WindowScan {
  lines: string[];
  first: number;
  tail: TailResult;
  tokens: number;
  /** A usage record was met, so `model` is known. Not the same as `tokens`: a compaction newer than every usage record leaves both to the loop. */
  usageSeen: boolean;
  /** The newest main-chain compaction, when it is newer than every usage record and says what it left. */
  compaction: { postTokens: number; preTokens: number | null } | null;
  model: string;
  activity: Activity | null;
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  lastTs: string | null;
  entrypoint: string | null;
  effort: string | null;
  /** A message record was met at all; `lastMessageTs` and `newestIsPlumbing` are the newest one's. */
  messageSeen: boolean;
  lastMessageTs: string | null;
  newestIsPlumbing: boolean;
  /** The record that decides the turn was met: the newest message that is no command echo, and for a compaction's summary its boundary too. */
  turnSettled: boolean;
  turnComplete: boolean;
  interrupted: boolean;
  waitingOnQuestion: boolean;
  apiError: ApiErrorState | null;
}

/** Single newest-first scan over one window's whole lines; it stops early once everything is known. */
function scanWindow(lines: string[], first: number, tail: TailResult): WindowScan {
  const s: WindowScan = {
    lines, first, tail,
    tokens: 0, usageSeen: false, compaction: null, model: '', activity: null,
    cwd: null, gitBranch: null, version: null, lastTs: null, entrypoint: null, effort: null,
    messageSeen: false, lastMessageTs: null, newestIsPlumbing: false,
    turnSettled: false, turnComplete: true, interrupted: false, waitingOnQuestion: false, apiError: null
  };
  let turnSeen = false;
  let boundarySeen = false;

  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }

    if (!s.cwd && typeof rec.cwd === 'string') s.cwd = rec.cwd;
    if (!s.gitBranch && typeof rec.gitBranch === 'string') s.gitBranch = rec.gitBranch;
    if (!s.version && typeof rec.version === 'string') s.version = rec.version;
    if (!s.entrypoint && typeof rec.entrypoint === 'string') s.entrypoint = rec.entrypoint;
    if (!s.lastTs && typeof rec.timestamp === 'string') s.lastTs = rec.timestamp;
    // Every assistant record carries it, so the record that sets `usageSeen` below already has — no break condition needed, as for `entrypoint`.
    if (!s.effort && rec.type === 'assistant' && !rec.isSidechain && typeof rec.effort === 'string') s.effort = rec.effort;

    if (!s.usageSeen) {
      const t = usageTokens(rec);
      if (t > 0) {
        s.usageSeen = true;
        s.tokens = t;
        s.model = (rec.message && typeof rec.message.model === 'string') ? rec.message.model : s.model;
      }
    }

    if (rec.type === 'system' && rec.subtype === 'compact_boundary' && !rec.isSidechain) {
      // Only the newest boundary counts for the figure: an older one describes context that has been compacted again since.
      const postTokens = rec.compactMetadata?.postTokens;
      if (!boundarySeen && !s.usageSeen && Number.isFinite(postTokens) && postTokens > 0) {
        s.compaction = { postTokens, preTokens: preTokensFromRecord(rec) };
      }
      boundarySeen = true;
      // The newest message was this compaction's summary. An automatic compaction runs inside a turn; a manual one is a command of its own.
      if (turnSeen && !s.turnSettled) {
        s.turnSettled = true;
        s.turnComplete = rec.compactMetadata?.trigger === 'manual';
      }
    }

    if (isConversationRecord(rec)) {
      if (!s.activity) {
        const content = rec.message && rec.message.content;
        if (Array.isArray(content)) {
          for (let j = content.length - 1; j >= 0; j--) {
            const b = content[j];
            if (b && b.type === 'tool_use' && b.name) {
              s.activity = { tool: b.name, detail: describeTool(b) };
              break;
            }
          }
        }
      }

      const role = rec.message && rec.message.role;
      if (!turnSeen && (role === 'user' || role === 'assistant')) {
        const m = rec.message;
        const userText = role === 'user' ? contentText(m.content) : '';
        const kind = turnKind(userText);
        if (!s.messageSeen) {
          s.messageSeen = true;
          if (typeof rec.timestamp === 'string') s.lastMessageTs = rec.timestamp;
          s.newestIsPlumbing = PLUMBING_KINDS.has(kind);
        }
        if (kind !== 'echo') {
          turnSeen = true;
          s.turnSettled = rec.isCompactSummary !== true;
          if (role === 'assistant' && rec.isApiErrorMessage === true) s.apiError = apiErrorOf(rec);
          s.interrupted = isInterruptText(userText);
          s.turnComplete = s.apiError !== null || s.interrupted || (role === 'assistant' && m.stop_reason === 'end_turn');
          if (role === 'assistant' && Array.isArray(m.content)) {
            s.waitingOnQuestion = m.content.some(
              (b: any) => b && b.type === 'tool_use' && WAIT_TOOLS.has(b.name)
            );
          }
        }
      }
    }

    // `entrypoint` is deliberately absent from this condition even though it is
    // one of the returned fields: it is set at the top of the same iteration
    // that flips `messageSeen` (both come off a user/assistant record), so
    // it is always already captured when this breaks. Adding it would only
    // change behaviour for a transcript that predates the field — turning an
    // early break into a full-tail scan on every poll, to find nothing.
    if (s.usageSeen && s.activity && s.cwd && s.lastTs && s.version && s.turnSettled) break;
  }
  return s;
}

/** The expensive half of {@link readTranscript}: read the tail and run the newest-first scan. Nested objects are frozen, since the memo shares them. */
function scanTail(filePath: string, tailBytes: number): TailScan | null {
  memoScans++;
  const s = readTailUntil(filePath, tailBytes, scanWindow, w => w.turnSettled && w.usageSeen && w.cwd !== null);
  if (!s) return null;
  const { lines, first, tail } = s;
  let partial = false;
  const failed = (): void => { partial = true; };

  const sessionName = resolveSessionTitle(
    filePath, findSessionName(lines, first), tail.start, tail.size, failed
  );
  // Same tail-then-hunt shape as the title: the model attachment is written near the start.
  const identityModel = resolveModelIdentity(
    filePath, findModelIdentity(lines, first), tail.start, tail.size, failed
  );
  const compactedAt = resolveCompactPreTokens(
    filePath, findCompactPreTokens(lines, first), tail.start, tail.size, failed
  );
  const origin = resolveOrigin(filePath, tail, lines, first, failed);
  const tokens = s.compaction ? compactedTokens(filePath, s.compaction.postTokens, s.compaction.preTokens, failed) : s.tokens;

  return {
    ...(partial ? { partial } : {}),
    identityModel,
    compactedAt,
    size: tail.size,
    tokens,
    model: s.model,
    activity: s.activity && Object.freeze(s.activity),
    cwd: s.cwd,
    originCwd: origin.cwd,
    owner: resolveOwner(lines, first, origin.owner),
    gitBranch: s.gitBranch,
    version: s.version,
    entrypoint: s.entrypoint,
    effort: s.effort,
    sessionName,
    lastTimestamp: s.lastTs,
    lastMessageTs: s.lastMessageTs,
    hasMessages: s.messageSeen,
    commandOnly: s.newestIsPlumbing && tokens === 0,
    turnComplete: s.turnComplete,
    interrupted: s.interrupted,
    waitingOnQuestion: s.waitingOnQuestion,
    apiError: s.apiError && Object.freeze(s.apiError)
  };
}

/**
 * The effort the session's newest main-chain assistant turn ran at — the record's `effort` field, verbatim — or null when no tail window holds one.
 * `readTranscript` reports the same value as `effort`, but only from the records its scan reaches before it breaks early; a resume reads the whole tail
 * here instead, once per click rather than on every 3s poll. The caller validates the value; this never interprets it.
 */
export function lastSessionEffort(filePath: string): string | null {
  return readTailUntil(filePath, DEFAULT_TAIL_BYTES, (lines, first) => {
    for (let i = lines.length - 1; i >= first; i--) {
      // String test first: most lines are tool results, never worth a parse.
      if (!lines[i].includes('"effort"')) continue;
      let rec: any;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (rec.type === 'assistant' && !rec.isSidechain && typeof rec.effort === 'string') return rec.effort as string;
    }
    return null;
  }, effort => effort !== null);
}

/** A top-level main-chain user record's `permissionMode`, or null when `line` is not one. */
function userPermissionMode(line: string): string | null {
  // String test first: most lines are tool results, never worth a parse.
  if (!line.includes('"permissionMode"')) return null;
  let rec: any;
  try { rec = JSON.parse(line); } catch { return null; }
  return rec.type === 'user' && !rec.isSidechain && typeof rec.permissionMode === 'string' ? rec.permissionMode : null;
}

/**
 * The permission mode the session last ran under — the `permissionMode` the CLI writes on each top-level user record, verbatim — or null when neither
 * window holds one. The newest record in the tail wins; with none there, the first in the head, because a long `-p` turn can push the launch prompt out
 * of the tail and the launch prompt is the one record every dashboard session has. The caller validates the value; this never interprets it.
 */
export function lastSessionPermissionMode(filePath: string): string | null {
  const found = readTailUntil(filePath, DEFAULT_TAIL_BYTES, (lines, first, tail) => {
    for (let i = lines.length - 1; i >= first; i--) {
      const mode = userPermissionMode(lines[i]);
      if (mode !== null) return { mode, truncated: tail.truncated };
    }
    return { mode: null, truncated: tail.truncated };
  }, r => r.mode !== null);
  if (!found || found.mode !== null || !found.truncated) return found?.mode ?? null;
  const head = readHead(filePath, HEAD_BYTES);
  for (const line of head ? head.text.split('\n') : []) {
    const mode = userPermissionMode(line);
    if (mode !== null) return mode;
  }
  return null;
}
