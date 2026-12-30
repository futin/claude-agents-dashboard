/**
 * chat.ts — the chat-history tail behind `GET /api/sessions/:id/chat`.
 *
 * A transcript is append-only JSONL, so paging is pure byte arithmetic: a fixed
 * `CHAT_WINDOW_BYTES` window ending at EOF is the first page, `cursor` walks
 * forward for the live tail (O(new bytes) per poll, capped at
 * `CHAT_MAX_WINDOW_BYTES`), and `headOffset` walks backward one window at a time
 * for older history. No cache is needed — unlike agents-cache.ts there is no
 * accumulated reducer state to keep, every call is already O(window) or
 * O(min(appended bytes, 8 MB)): on an 805 KB transcript a tail page was ≈ 10 KB and an idle poll ≈ 110 bytes.
 *
 * Correctness notes (same rules as agents-cache.ts):
 *  - Offsets are BYTES and lines are split on 0x0A *before* decoding — a
 *    multibyte UTF-8 sequence can straddle a window boundary, so string lengths
 *    must never drive an offset. That's also why this file reads Buffers itself
 *    instead of using transcript.ts `readTail` (which returns decoded text).
 *  - A window that doesn't start at byte 0 begins mid-line; that fragment is
 *    dropped (`dropFirstPartial`).
 *  - The newline-less final line of a growing file may still be a complete
 *    record: if it parses as JSON it is consumed (a strict prefix of a JSON
 *    document never parses), otherwise `consumed` stops before it and the next
 *    poll re-reads it.
 *
 * See `docs/subsystems/chat.md`.
 */

import fs from 'node:fs';

import { SUGGESTION_CAP, echoSuggestion, extractMarker } from './suggest.js';
import { unwrapRemoteMessage } from './remote-message-prose.js';
import { describeTool, isConversationRecord } from './transcript.js';
import { cutReminders } from './transcript-text.js';
import type { ChatMessage, ChatToolCall, SessionChat, WrapUpNextStep } from '../../shared/types.js';

/** Messages per page (tail and each older page). */
export const CHAT_PAGE_MESSAGES = 100;
/** Bytes read per page — ~300 records at the observed p50 record size. */
export const CHAT_WINDOW_BYTES = 512 * 1024;
/**
 * How far a page may widen when its window holds no message. One screenshot `Read` lands as
 * a single base64 tool_result record — seen at 1.35 MB, four in a row — which renders
 * nothing and outgrows a whole window, so a fixed window behind it comes back empty.
 */
export const CHAT_MAX_WINDOW_BYTES = 8 * 1024 * 1024;
/** Per-message text cap; the drawer is a monitor, not a full transcript viewer. */
export const TEXT_CAP = 2000;
/** Cap for a tool body (a proposed plan runs 2–10 KB; this bounds pathological ones). */
export const TOOL_BODY_CAP = 20_000;

/**
 * How hard to cut a record. Truncation happens here, server-side, so the client
 * can't undo it after the fact — the bytes were never sent. That's why the
 * "show me the whole message" setting rides in as `?full=1` (see `api.ts`)
 * instead of being a rendering choice in the drawer.
 *
 * A `full` page is still bounded: a page never reads more than
 * `CHAT_WINDOW_BYTES` (`CHAT_MAX_WINDOW_BYTES` only when that window held no
 * message at all), so lifting the per-message caps raises the worst case from
 * ~200 KB to the window size, not to the transcript size. The live tail
 * (`?after=`) reads at most `CHAT_MAX_WINDOW_BYTES` of appended bytes per
 * call, so no read of any of the three kinds is bounded by the transcript.
 */
export interface ChatCaps {
  text: number;
  toolBody: number;
}

export const DEFAULT_CAPS: ChatCaps = { text: TEXT_CAP, toolBody: TOOL_BODY_CAP };
/** Cut nothing. `Infinity` keeps the compare/slice arithmetic identical. */
export const NO_CAPS: ChatCaps = { text: Infinity, toolBody: Infinity };

/** A page, minus the `id` the API handler owns. */
export type ChatPage = Omit<SessionChat, 'id'>;

/** The Desktop app's end-of-turn tool; its `actions` are the next-step buttons. */
const WRAP_UP_TOOL = 'mcp__ccd_turn__wrap_up';
/** A button's text is ≤300 chars by the tool's own schema; this only bounds a malformed one. */

/**
 * The reply a wrap_up recommends: `actions[0]`, the primary button, and only when it is a reply. An app action (`action: 'commit'` …) has no text to
 * send, and falling through to the next button would offer the alternative — typically "Not now" — as the recommendation.
 */
function wrapUpSuggestion(b: any): string | null {
  if (b.name !== WRAP_UP_TOOL) return null;
  const first = b.input && Array.isArray(b.input.actions) ? b.input.actions[0] : null;
  if (!first || typeof first !== 'object' || first.action) return null;
  const text = typeof first.message === 'string' && first.message.trim() ? first.message : first.label;
  return typeof text === 'string' && text.trim() ? text.trim().slice(0, SUGGESTION_CAP) : null;
}

/** A wrap_up button's text, trimmed and bounded, or null when it has none. */
function buttonText(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, SUGGESTION_CAP) : null;
}

/**
 * A wrap_up's whole next-step box: its question and every reply button (#794). App-action buttons are skipped, not stopped at — unlike
 * `wrapUpSuggestion`, which recommends only the first button, a choice list offers every reply. Null when there is neither a question nor a reply.
 * The question is read from here because it is nowhere else: the tool's result tells the model not to repeat it in prose.
 */
function wrapUpNextStep(b: any): WrapUpNextStep | null {
  if (b.name !== WRAP_UP_TOOL || !b.input || typeof b.input !== 'object') return null;
  const ask = buttonText(b.input.ask);
  const actions: unknown[] = Array.isArray(b.input.actions) ? b.input.actions : [];
  const first: any = actions[0];
  const choices: WrapUpNextStep['choices'] = [];
  for (const a of actions as any[]) {
    if (!a || typeof a !== 'object' || a.action) continue;
    const label = buttonText(a.label);
    const reply = buttonText(a.message) ?? label;
    if (label && reply) choices.push({ label, reply });
  }
  const recommended = choices.length > 0 && !!first && typeof first === 'object' && !first.action;
  return ask || choices.length ? { ask, recommended, choices } : null;
}

/**
 * The next-step box as markdown, so the transcript line reads on its own: the question, then one bullet per reply button — the message beside the label
 * when they differ — with `(Recommended)` on the first button only when that button is a reply, the same rule `wrapUpSuggestion` follows. `recap` is left
 * out: the closing text already says it.
 */
function wrapUpBody(b: any): string | null {
  const step = wrapUpNextStep(b);
  if (!step) return null;
  const lines = step.choices.map((c, i) =>
    `- **${c.label}**${c.reply !== c.label ? ` — ${c.reply}` : ''}${i === 0 && step.recommended ? ' (Recommended)' : ''}`);
  return [step.ask ? `**${step.ask}**` : null, lines.length ? lines.join('\n') : null].filter(Boolean).join('\n\n');
}

/**
 * Markdown body for the three tools whose input IS conversational content —
 * ExitPlanMode (the proposed plan), AskUserQuestion (the questions asked) and
 * the Desktop app's wrap_up (its next-step box, `wrapUpBody`).
 * Everything else (and any shape mismatch) → null, i.e. the plain tool line.
 */
function toolBody(b: any): string | null {
  const input = b.input;
  if (!input || typeof input !== 'object') return null;
  if (b.name === 'ExitPlanMode') {
    return typeof input.plan === 'string' && input.plan.trim() ? input.plan : null;
  }
  if (b.name === 'AskUserQuestion' && Array.isArray(input.questions)) {
    const parts: string[] = [];
    for (const q of input.questions) {
      if (!q || typeof q !== 'object' || typeof q.question !== 'string' || !q.question) continue;
      const head = typeof q.header === 'string' && q.header ? `**${q.header}** — ${q.question}` : q.question;
      const opts = Array.isArray(q.options)
        ? q.options
            .filter((o: any) => o && typeof o === 'object' && typeof o.label === 'string' && o.label)
            .map((o: any) => `- **${o.label}**${typeof o.description === 'string' && o.description ? ` — ${o.description}` : ''}`)
        : [];
      parts.push([head, ...opts].join('\n'));
    }
    return parts.length ? parts.join('\n\n') : null;
  }
  if (b.name === WRAP_UP_TOOL) return wrapUpBody(b);
  return null;
}

/**
 * One JSONL record → a chat message, or null when there's nothing to show.
 * Pure — the unit-tested core.
 *
 * Dropped: records with no user/assistant `message.role` (`last-prompt`,
 * `custom-title`, `queue-operation`, `attachment`, `system`), `api-request-blob`
 * replays of turns already recorded (`isConversationRecord`), sidechain records
 * (subagent traffic — SessionDetail already summarizes it), meta records, and
 * anything left empty after filtering (a user record holding only tool_results,
 * an assistant record holding only thinking).
 */
export function parseChatRecord(rec: any, caps: ChatCaps = DEFAULT_CAPS): ChatMessage | null {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.isSidechain === true) return null;
  if (!isConversationRecord(rec)) return null;

  const m = rec.message;
  if (!m || typeof m !== 'object') return null;
  const role = m.role;
  if (role !== 'user' && role !== 'assistant') return null;

  // Meta records are noise with exactly one exception: a remote follow-up sent from the drawer, which the CLI records as an `isMeta` Stop-hook
  // record. `unwrapRemoteMessage` (remote-message-prose.ts) recovers the typed text; anything that doesn't match is dropped — it fails closed.
  const remote = rec.isMeta === true ? unwrapRemoteMessage(m.content) : null;
  if (rec.isMeta === true && remote === null) return null;

  let text = '';
  const tools: ChatToolCall[] = [];
  const content = remote ?? m.content;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        text += (text ? '\n' : '') + b.text;
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        const tool: ChatToolCall = { name: b.name, detail: describeTool(b) };
        // body/bodyTruncated attach conditionally — most tools never carry them.
        const body = toolBody(b);
        if (body) {
          tool.body = body.slice(0, caps.toolBody);
          if (body.length > caps.toolBody) tool.bodyTruncated = true;
        }
        const suggestion = wrapUpSuggestion(b);
        if (suggestion) tool.suggestion = suggestion;
        const nextStep = wrapUpNextStep(b);
        if (nextStep) tool.nextStep = nextStep;
        tools.push(tool);
      }
      // thinking + tool_result blocks are intentionally dropped
    }
  }

  // Injected context is noise in a chat view.
  text = cutReminders(text).trim();
  // Both suggestions read the whole text, so they run before the cap cuts a closing question off.
  let suggestions: ChatMessage['suggestions'];
  if (role === 'assistant') {
    // Whatever `suggestionSource` says, so a session launched under `marker` never shows the comment once the setting changes.
    const lifted = extractMarker(text);
    text = lifted.text;
    const echo = echoSuggestion(text);
    if (echo || lifted.marker) suggestions = { ...(echo ? { echo } : {}), ...(lifted.marker ? { marker: lifted.marker } : {}) };
  }
  if (!text && tools.length === 0) return null;

  const textTruncated = text.length > caps.text;
  if (textTruncated) text = text.slice(0, caps.text);

  return {
    uuid: typeof rec.uuid === 'string' ? rec.uuid : '',
    role,
    ts: typeof rec.timestamp === 'string' ? rec.timestamp : null,
    text,
    textTruncated,
    tools,
    ...(suggestions ? { suggestions } : {})
  };
}

export interface WindowParse {
  /** Kept messages with the absolute byte offset of the line each came from. */
  items: Array<{ offset: number; msg: ChatMessage }>;
  /** Absolute offset up to which the window is fully consumed. */
  consumed: number;
  /** Absolute offset of the first whole line — past the dropped partial, if any. */
  lineStart: number;
}

/**
 * Parse a byte window into messages + the offset consumed. Pure.
 * `windowStart` is the window's absolute offset; pass `dropFirstPartial` when
 * the window began mid-line (i.e. `windowStart > 0`).
 */
export function parseChatWindow(
  buf: Buffer, windowStart: number, dropFirstPartial: boolean, caps: ChatCaps = DEFAULT_CAPS
): WindowParse {
  const items: WindowParse['items'] = [];
  let start = 0;

  if (dropFirstPartial) {
    const nl = buf.indexOf(0x0a);
    if (nl === -1) return { items, consumed: windowStart + buf.length, lineStart: windowStart + buf.length };
    start = nl + 1;
  }
  const lineStart = windowStart + start;

  let consumed = windowStart + start;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    const end = nl === -1 ? buf.length : nl;
    const line = buf.subarray(start, end).toString('utf8').trim();
    if (line) {
      let rec: any;
      let parsed = true;
      try { rec = JSON.parse(line); } catch { parsed = false; }
      if (parsed) {
        const msg = parseChatRecord(rec, caps);
        if (msg) {
          // Older records predate `uuid`; keep keys unique for the client.
          if (!msg.uuid) msg.uuid = 'off:' + (windowStart + start);
          items.push({ offset: windowStart + start, msg });
        }
        // An unterminated final line that parses IS a complete record.
        if (nl === -1) consumed = windowStart + buf.length;
      }
    } else if (nl === -1) {
      // Trailing whitespace only — nothing left to wait for.
      consumed = windowStart + buf.length;
    }
    if (nl === -1) break;
    start = nl + 1;
    consumed = windowStart + start;
  }

  return { items, consumed, lineStart };
}

function statSize(file: string): number | null {
  try { return fs.statSync(file).size; } catch { return null; }
}

/** Read `[start, end)` as bytes. Never decodes — see the header note. */
function readRange(file: string, start: number, end: number): Buffer | null {
  const length = end - start;
  if (length <= 0) return Buffer.alloc(0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Parse the window ending at `end`, doubling it while it holds no message, up to
 * `CHAT_MAX_WINDOW_BYTES` or the start of the file. Without this, a tail sitting
 * behind a run of screenshot records is an empty page and the drawer goes blank.
 *
 * Each byte is read once and each line parsed once across the passes: an empty pass settles everything from its `lineStart` on, so the next one reads only
 * the bytes before this window and appends `carried`, the tail half of the line this window began inside. They join as bytes, because a character can straddle
 * the seam.
 */
function readWindow(
  file: string, end: number, caps: ChatCaps
): { parse: WindowParse; start: number; end: number } | null {
  let carried: Buffer = Buffer.alloc(0);
  let readEnd = end;
  // `consumed` describes the window's end, so it comes from the pass that parsed the last line; later passes end before that line.
  let consumed: number | undefined;
  let previous: { parse: WindowParse; start: number; end: number } | null = null;
  for (let span = CHAT_WINDOW_BYTES; ; span *= 2) {
    const start = Math.max(0, end - span);
    const head = readRange(file, start, readEnd);
    if (!head) return null;
    // The file shrank under the request: joining `carried` to a short read would misplace every offset.
    if (previous && head.length < readEnd - start) return previous;
    const buf = carried.length ? Buffer.concat([head, carried]) : head;
    const parse = parseChatWindow(buf, start, start > 0, caps);
    if (consumed === undefined && parse.lineStart < start + buf.length) consumed = parse.consumed;
    const win = { parse: { ...parse, consumed: consumed ?? parse.consumed }, start, end };
    if (parse.items.length || start === 0 || span >= CHAT_MAX_WINDOW_BYTES) return win;
    carried = buf.subarray(0, parse.lineStart - start);
    readEnd = start;
    previous = win;
  }
}

/** Keep the newest `limit` messages of a window and shape the page. */
function page(
  { parse, start: windowStart, end }: { parse: WindowParse; start: number; end: number },
  limit: number, cursor: number
): ChatPage {
  const { items } = parse;
  const kept = items.slice(Math.max(0, items.length - limit));
  // An empty page still has to hand back a line start, or the next older page ends mid-line
  // and drops that line. Only a window with no line start before `end` (one record wider
  // than the ceiling) falls back to its own start: that record is unreadable at any size.
  const headOffset = kept.length ? kept[0].offset
    : parse.lineStart < end ? parse.lineStart : windowStart;
  return {
    messages: kept.map(i => i.msg),
    cursor,
    headOffset,
    hasMore: headOffset > 0
  };
}

/** The first page: the newest `limit` messages in the last window of the file. */
export function readChatTail(
  file: string, limit = CHAT_PAGE_MESSAGES, caps: ChatCaps = DEFAULT_CAPS
): ChatPage | null {
  const size = statSize(file);
  if (size === null) return null;
  const win = readWindow(file, size, caps);
  if (!win) return null;
  return page(win, limit, win.parse.consumed);
}

/**
 * An older page: the newest `limit` messages in the window ending at `before`
 * (a `headOffset` from a previous page, so always a line start). `cursor` is 0
 * — backward pages never move the client's live-tail cursor.
 */
export function readChatBefore(
  file: string, before: number, limit = CHAT_PAGE_MESSAGES, caps: ChatCaps = DEFAULT_CAPS
): ChatPage | null {
  const size = statSize(file);
  if (size === null) return null;
  const end = Math.min(before, size);
  if (end <= 0) return { messages: [], cursor: 0, headOffset: 0, hasMore: false };
  const win = readWindow(file, end, caps);
  if (!win) return null;
  return page(win, limit, 0);
}

/**
 * The live tail: what was appended past `after`, at most `maxBytes` of it
 * (#486). A normal poll appends far less; a client further behind gets one
 * capped page per poll, each ending on a line boundary, and catches up from
 * `cursor`. A record starting at `after` and longer than the cap would leave
 * `cursor` where it was forever, so the cursor jumps to the window's end
 * instead: the next poll starts mid-record, that fragment fails `JSON.parse`
 * and is consumed at its newline, and the record is skipped (it is a base64
 * screenshot, which renders nothing). `after > size` means the file was
 * truncated/rotated, so the cursor is meaningless → `reset`.
 */
export function readChatAfter(
  file: string, after: number, caps: ChatCaps = DEFAULT_CAPS, maxBytes = CHAT_MAX_WINDOW_BYTES
): ChatPage | null {
  const size = statSize(file);
  if (size === null) return null;
  if (after > size) return { messages: [], cursor: 0, headOffset: 0, hasMore: false, reset: true };
  if (after === size) return { messages: [], cursor: after, headOffset: after, hasMore: after > 0 };
  const end = Math.min(size, after + maxBytes);
  const buf = readRange(file, after, end);
  if (!buf) return null;
  const parse = parseChatWindow(buf, after, false, caps);
  return {
    messages: parse.items.map(i => i.msg),
    cursor: end < size && parse.consumed === after ? end : parse.consumed,
    headOffset: after,
    hasMore: after > 0
  };
}
