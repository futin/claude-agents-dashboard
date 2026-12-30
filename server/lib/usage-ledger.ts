/**
 * usage-ledger.ts — what this machine actually spent, per minute, per model.
 *
 * The *goods* side of the exchange `usage-history.ts` prices: tokens consumed
 * over the same minute, so `usage-rate.ts` can divide one by the other. Split
 * into a pure core (weights, windowing, the line codec) and an I/O shell.
 *
 * Token types are weighted, not summed — see `docs/subsystems/usage-limits.md`
 * for why mix-invariance is the property the whole feature rests on.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic-write.js';
import { FOLD_CHUNK_BYTES, foldLines } from './jsonl-tail.js';
import { dashboardStateDir } from './paths.js';
import { listUsageTranscriptsInSlices, projectsRoot } from './scan.js';
import { getSettings } from './settings.js';
import { sliceClock } from './transcript.js';
import { assistantUsage } from './usage-line.js';
import type { TokenCounts } from './usage-line.js';

export type { TokenCounts } from './usage-line.js';

/** One recorded tick: everything consumed in `(prevT, t]`, split by model. */
export interface LedgerLine {
  /** Tick time, ms epoch. */
  t: number;
  /** The previous tick's time. Explicit so a recording gap is *visible* — two lines that do not abut cannot be bridged. */
  prevT: number;
  /** Model id → its counts. Empty means a measured zero, not missing data. */
  tok: Record<string, TokenCounts>;
  /**
   * Model id → requests counted in the same window, or **absent** on every
   * line written before counts were recorded.
   *
   * A parallel map rather than a fifth key inside {@link TokenCounts}: the
   * count is not a token type, so `weightedTokens` / `scaleCounts` must never
   * see it, and per-model absence has to survive a parse that coerces every
   * missing token type to 0. `req` absent means *not recorded*; `req: {}` on a
   * line with spend means recorded and nothing attributable — the two-term fit
   * in `usage-rate.ts` must be able to tell those apart from a measured zero.
   */
  req?: Record<string, number>;
  /**
   * Model id → transcript `entrypoint` → the counts spent from that surface, or
   * **absent** on every line written before surfaces were recorded (bug-23).
   *
   * A parallel map for the same reason `req` is one: `tok` stays the per-model
   * total every reader already sums. A model's surfaces need not add up to its
   * `tok` — an event whose record carried no `entrypoint` is counted in `tok`
   * and in no surface, so the shortfall reads as *unattributed*, never as a
   * third surface. The raw entrypoint is kept, not a headless/interactive class:
   * the classification is `usage-rate.ts`'s to change, the record is not.
   */
  sur?: Record<string, Record<string, TokenCounts>>;
}

/** What one window of events measured: tokens per model, and the requests behind them. */
export interface WindowSums {
  tok: Record<string, TokenCounts>;
  /** One per event kept — an event is one deduplicated assistant `message.id`. */
  req: Record<string, number>;
  /** Per model, per `entrypoint` — only the events that carried one. */
  sur: Record<string, Record<string, TokenCounts>>;
}

/** One assistant message's usage, as read out of a transcript. */
export interface UsageEvent {
  /** Message timestamp, ms epoch. */
  ts: number;
  /** `message.model`. Blank/absent events are dropped by {@link sumWindow}. */
  model: string;
  tok: TokenCounts;
  /** The record's `entrypoint` — which session surface spent it — or `''` when absent. */
  surface: string;
  /** The account that spent it; null when nothing on this machine says. Absent where nobody asked ({@link LedgerOwners}). */
  account?: string | null;
  /** `message.id`: a transcript copied from another holds the same turns under the same ids. Absent on a record that carried none. */
  id?: string;
}

/** How a tick is split between accounts: `account-usage.ts` answers from the launch log, the transcripts and the desktop app's store. */
export interface LedgerOwners {
  /** Every known account. Each gets a line each tick, also an empty one: a missing line reads as a recording gap. */
  accounts: readonly string[];
  /** Where an account's ledger is; null is the ledger of tokens nobody can place, which gets a line only when it has some. */
  dirOf(account: string | null): string;
  accountAt(rec: { sessionId: string; atMs: number; desktop: boolean; owner: string | null }): string | null;
  /** Whether a record came along when the session was copied: the original has spent it already. */
  copied(sessionId: string, atMs: number): boolean;
  /** The account a transcript names itself; asked once per session, when its first new record names none. Undefined when it could not be read: asked again. */
  ownerOf(sessionId: string): string | null | undefined;
}

/**
 * Cost ratios between token types, normalized to input = 1. Deliberately only
 * the ratios: a fitted per-model rate already absorbs base price differences.
 *
 * Checked **2026-09-02** against
 * `https://platform.claude.com/docs/en/about-claude/pricing`. These are API
 * list-price ratios used as a *proxy*: Anthropic publishes no per-token-type
 * weighting for the 5-hour subscription limit, so nothing here is a claim
 * about how that limit charges — see `docs/subsystems/usage-limits.md`.
 *
 * `cc` is the **1-hour** cache-write tier (2x), not the 5-minute one (1.25x),
 * because that is what this machine writes: measured over 7 days of
 * transcripts, 99.96% of cache-write tokens carried
 * `cache_creation.ephemeral_1h_input_tokens`. The ledger records only the flat
 * `cache_creation_input_tokens`, so the TTL cannot be recovered per line — the
 * assumption is kept honest by `pnpm check:weights`, which re-measures the 1h
 * share and fails when it no longer supports this constant.
 */
export const TYPE_WEIGHTS: Readonly<TokenCounts> = { in: 1, out: 5, cc: 2, cr: 0.1 };

/**
 * Per-model departures from {@link TYPE_WEIGHTS}, keyed by model-id **prefix**.
 *
 * Fable 5.1 and Mythos 5.1 price cache reads at 0.025x base input rather than
 * the 0.1x every other current model charges; the pricing page states the
 * exception explicitly. Only the keys that differ appear — everything else
 * falls back to the uniform set.
 */
export const MODEL_TYPE_WEIGHT_OVERRIDES: Readonly<Record<string, Partial<TokenCounts>>> = {
  'claude-fable-5-1': { cr: 0.025 },
  'claude-mythos-5-1': { cr: 0.025 }
};

/**
 * Model-id prefixes whose ratios were actually checked on the date above.
 * A superset of {@link MODEL_TYPE_WEIGHT_OVERRIDES}: the entries with no
 * override are the ones measured to match the uniform set.
 *
 * Not consulted by the weighting — a model outside this list is weighted
 * uniformly all the same. It exists so `pnpm check:weights` can *say* that a
 * model's multipliers are unverified instead of silently assuming them.
 */
export const CHECKED_MODEL_PREFIXES: readonly string[] = [
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-mythos-5-1',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-haiku-4-5'
];

/**
 * The longest entry of `table` that prefixes `model`, or undefined.
 *
 * Longest prefix rather than an exact id because dated snapshots are live
 * (`claude-haiku-4-5-20251001`), and longest rather than first because a bare
 * `claude-fable-5` entry would otherwise swallow `claude-fable-5-1`, which
 * prices cache reads 4x lower. Both entries in the override table are already
 * the longer prefix, so today the rule guards the *next* entry, not these.
 */
export function longestPrefixMatch(keys: Iterable<string>, model: string): string | undefined {
  let best: string | undefined;
  for (const key of keys) {
    if (!model.startsWith(key)) continue;
    if (best === undefined || key.length > best.length) best = key;
  }
  return best;
}

/**
 * The weights to use for `model`, uniform set included.
 *
 * No model given is the **unknown-model fallback**, not a default to rely on:
 * it returns the uniform set, which is wrong by 4x on cache reads for Fable and
 * Mythos 5.1. Every caller that has a model id in scope must pass it.
 */
export function weightsFor(model?: string): Readonly<TokenCounts> {
  if (!model) return TYPE_WEIGHTS;
  const key = longestPrefixMatch(Object.keys(MODEL_TYPE_WEIGHT_OVERRIDES), model);
  if (key === undefined) return TYPE_WEIGHTS;
  return { ...TYPE_WEIGHTS, ...MODEL_TYPE_WEIGHT_OVERRIDES[key] };
}

/** The mix-invariant total — the quantity every rate and drift verdict is fitted on. */
export function weightedTokens(tok: TokenCounts, model?: string): number {
  const w = weightsFor(model);
  return tok.in * w.in
    + tok.out * w.out
    + tok.cc * w.cc
    + tok.cr * w.cr;
}

/** The plain count, for the courtesy "1% ≈ N tokens" translation only. */
export function rawTokens(tok: TokenCounts): number {
  return tok.in + tok.out + tok.cc + tok.cr;
}

/** A zeroed bucket. */
export function emptyCounts(): TokenCounts {
  return { in: 0, out: 0, cc: 0, cr: 0 };
}

/** `tok × k`, for splitting a tick that straddles an interval edge. */
export function scaleCounts(tok: TokenCounts, k: number): TokenCounts {
  return { in: tok.in * k, out: tok.out * k, cc: tok.cc * k, cr: tok.cr * k };
}

/** `into += from`, in place. */
export function addCounts(into: TokenCounts, from: TokenCounts): void {
  into.in += from.in;
  into.out += from.out;
  into.cc += from.cc;
  into.cr += from.cr;
}

/**
 * Sum events per model over the **half-open** interval `(prevT, t]`, so
 * consecutive ticks tile the timeline exactly once. An event with no model is
 * dropped rather than bucketed under `''`, which would reach the UI as a model
 * named nothing.
 */
export function sumWindow(events: UsageEvent[], prevT: number, t: number): WindowSums {
  const tok: Record<string, TokenCounts> = {};
  const req: Record<string, number> = {};
  const sur: Record<string, Record<string, TokenCounts>> = {};
  for (const e of events) {
    if (e.ts <= prevT || e.ts > t) continue;
    if (!e.model) continue;
    const bucket = tok[e.model] ?? (tok[e.model] = emptyCounts());
    addCounts(bucket, e.tok);
    req[e.model] = (req[e.model] ?? 0) + 1;
    if (e.surface) {
      const bySurface = sur[e.model] ?? (sur[e.model] = {});
      addCounts(bySurface[e.surface] ?? (bySurface[e.surface] = emptyCounts()), e.tok);
    }
  }
  return { tok, req, sur };
}

/** One compact JSON object, no trailing newline — the caller adds it. */
export function serializeLedgerLine(line: LedgerLine): string {
  return JSON.stringify(line);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Parse one ledger line, or null when it isn't usable. `prevT` is required
 * alongside `t`: a fitter that guessed it would bridge the gaps it exposes.
 */
export function parseLedgerLine(line: string): LedgerLine | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.t !== 'number' || !Number.isFinite(raw.t)) return null;
  if (typeof raw.prevT !== 'number' || !Number.isFinite(raw.prevT)) return null;
  const rawTok = raw.tok;
  if (!rawTok || typeof rawTok !== 'object' || Array.isArray(rawTok)) return null;

  const tok: Record<string, TokenCounts> = {};
  for (const [model, counts] of Object.entries(rawTok as Record<string, unknown>)) {
    if (!model || !counts || typeof counts !== 'object' || Array.isArray(counts)) continue;
    const c = counts as Record<string, unknown>;
    tok[model] = { in: num(c.in), out: num(c.out), cc: num(c.cc), cr: num(c.cr) };
  }

  // Deliberately not through `num()`: a count that coerced to 0 would claim a
  // measured zero on every line written before counts existed. Absent stays
  // absent, per model and for the line as a whole, and a junk or negative
  // count drops that model's key rather than the line.
  const rawReq = raw.req;
  let req: Record<string, number> | undefined;
  if (rawReq && typeof rawReq === 'object' && !Array.isArray(rawReq)) {
    req = {};
    for (const [model, n] of Object.entries(rawReq as Record<string, unknown>)) {
      if (!model) continue;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) continue;
      req[model] = n;
    }
  }
  // Absent stays absent here too, and for the same reason: an empty map on an
  // old line would claim every token it carries was measured as unattributed.
  const rawSur = raw.sur;
  let sur: Record<string, Record<string, TokenCounts>> | undefined;
  if (rawSur && typeof rawSur === 'object' && !Array.isArray(rawSur)) {
    sur = {};
    for (const [model, bySurface] of Object.entries(rawSur as Record<string, unknown>)) {
      if (!model || !bySurface || typeof bySurface !== 'object' || Array.isArray(bySurface)) continue;
      const out: Record<string, TokenCounts> = {};
      for (const [surface, counts] of Object.entries(bySurface as Record<string, unknown>)) {
        if (!surface || !counts || typeof counts !== 'object' || Array.isArray(counts)) continue;
        const c = counts as Record<string, unknown>;
        out[surface] = { in: num(c.in), out: num(c.out), cc: num(c.cc), cr: num(c.cr) };
      }
      sur[model] = out;
    }
  }
  return {
    t: raw.t, prevT: raw.prevT, tok,
    ...(req === undefined ? {} : { req }),
    ...(sur === undefined ? {} : { sur })
  };
}

// ── The I/O shell ────────────────────────────────────────────────────────────

/** Append-only per-tick token ledger. Gitignored, beside the history log. */
export const LEDGER_FILE = '.usage-ledger.jsonl';

/** ~32 MB, the same ceiling the history log uses. Trimmed to its newest half. */
export const MAX_LEDGER_BYTES = 33_554_432;

/** Read granularity for the backward scan in {@link readLedgerSince}. */
const READ_CHUNK_BYTES = 1_048_576;

const NEWLINE = 0x0a;

/**
 * Turn ids remembered per transcript, so a turn split across two ticks is not
 * counted twice — records of one turn each carry a *copy* of the same usage
 * block, and a chunk boundary can land between those copies.
 */
const MAX_SEEN_IDS = 256;

interface FileCursor {
  /** Bytes already consumed. Only ever advanced to a line boundary. */
  offset: number;
  /** Recently counted `message.id`s, oldest first. */
  seen: string[];
  seenSet: Set<string>;
}

/** Most bytes read of a transcript none of which is consumed yet ({@link firstOffset}): its tail, so one huge file cannot stall a tick. */
export const NEW_FILE_READ_CAP = 8 * FOLD_CHUNK_BYTES;

/**
 * Where reading starts in a transcript of `size` bytes that is first seen after the seed, or that shrank below its cursor (#948). A big one is a fork or a
 * restored copy, whose old records `sumWindow` would drop anyway. The start lands mid-line, and that fragment fails to parse like any junk line.
 */
function firstOffset(size: number): number {
  return Math.max(0, size - NEW_FILE_READ_CAP);
}

/** How far ahead of a tick a carried event may sit: past it the stamp is a skewed clock, not a record written during the walk. */
export const PENDING_HORIZON_MS = 60 * 60_000;

let cursors = new Map<string, FileCursor>();
let prevTickMs: number | null = null;
let bytesRead = 0;
/**
 * Events read past their tick's `nowMs` — written while the walk ran — carried to the next tick, because the cursor has already moved past
 * them and no later read sees them again.
 */
let pending: UsageEvent[] = [];
/** The account each session's transcript named last, as the records pass; filled on a session's first new record. */
let sessionOwners = new Map<string, string | null>();
/** The tick still walking, if any: a second call while it runs resolves at once rather than walking the tree twice. */
let inFlight: Promise<void> | null = null;
/** Bumped by every reset, so a tick that was mid-walk when one ran sees it after its next await and writes nothing. */
let generation = 0;

/** Thrown inside a tick that a {@link resetLedgerRecorder} overtook; caught by the tick, which then writes nothing. */
class TickSuperseded extends Error {}

/** Forget every offset, so the next tick reseeds. What the usage cycle and the sampling timer do while recording is off; also a test seam. */
export function resetLedgerRecorder(): void {
  generation++;
  cursors = new Map();
  prevTickMs = null;
  bytesRead = 0;
  pending = [];
  sessionOwners = new Map();
}

/** Test seam: events read ahead of their tick and waiting for the next one. */
export function ledgerPendingCount(): number {
  return pending.length;
}

/** Test seam: transcript bytes the recorder has read since the last reset. */
export function ledgerReadStats(): { bytes: number } {
  return { bytes: bytesRead };
}

/** Test seam: the transcripts the recorder holds a cursor for, and each one's offset. */
export function ledgerCursorOffsets(): Map<string, number> {
  return new Map([...cursors].map(([file, cursor]) => [file, cursor.offset]));
}

function ledgerPath(dir?: string): string {
  return path.join(dir ?? dashboardStateDir(), LEDGER_FILE);
}

function remember(cursor: FileCursor, id: string): void {
  cursor.seen.push(id);
  cursor.seenSet.add(id);
  while (cursor.seen.length > MAX_SEEN_IDS) {
    const dropped = cursor.seen.shift();
    if (dropped !== undefined) cursor.seenSet.delete(dropped);
  }
}

/**
 * Read one transcript record into an event, or null when it carries no spend.
 *
 * Mirrors `analyze.ts` for the same on-disk shape with one deliberate
 * difference: **subagent turns are counted here.** This ledger asks what the
 * *account* spent, and a subagent turn spends like any other. Those turns are
 * written to `<sessionId>/subagents/agent-*.jsonl` and no longer replay in the
 * parent transcript as `isSidechain: true` records, so reaching them is
 * `listUsageTranscripts`' job (`scan.ts`) rather than a filter here; a nested
 * record is read exactly like a top-level one, and the `isSidechain` flag it
 * still carries is ignored.
 */
function eventFromRecord(raw: unknown, cursor: FileCursor): UsageEvent | null {
  const line = assistantUsage(raw);
  if (!line) return null;
  const { tok, model, id, ts } = line;
  if (rawTokens(tok) <= 0) return null;
  if (!model) return null;

  // Without an id the record is its own turn — the same fail-open `analyze.ts`
  // takes, and the honest one: under-counting a real turn is worse than the
  // rare double-count a missing id could hide.
  if (id) {
    if (cursor.seenSet.has(id)) return null;
    remember(cursor, id);
  }

  if (!Number.isFinite(ts)) return null;

  const rec = raw as Record<string, any>;
  const surface = typeof rec.entrypoint === 'string' ? rec.entrypoint : '';
  return { ts, model, tok, surface, ...(id ? { id } : {}) };
}

function noteOwner(raw: unknown, sessionId: string): void {
  const rec = raw as { type?: unknown; accountUuid?: unknown } | null;
  if (rec?.type === 'session-owner' && typeof rec.accountUuid === 'string' && rec.accountUuid) sessionOwners.set(sessionId, rec.accountUuid);
}

function accountOfEvent(event: UsageEvent, sessionId: string, owners: LedgerOwners): string | null {
  let owner = sessionOwners.get(sessionId);
  if (owner === undefined) {
    owner = owners.ownerOf(sessionId);
    if (owner !== undefined) sessionOwners.set(sessionId, owner);
  }
  return owners.accountAt({ sessionId, atMs: event.ts, desktop: event.surface === 'claude-desktop', owner: owner ?? null });
}

/**
 * Consume the bytes appended to every transcript since the last tick.
 *
 * Offsets only ever advance to a **line boundary**: a transcript being written
 * while we read it ends mid-line, and re-reading that fragment next tick is the
 * only way it is ever seen whole. The read loop is `jsonl-tail.ts`'s `foldLines`.
 *
 * A turn is spent once however many transcripts hold it. A copy made in a terminal (`--resume --fork-session`) brings the original's turns along under their
 * own ids and times, and no launch record names it as a copy. Transcripts already followed are read first, so the original keeps the turn.
 *
 * Its own untiered walk, every tick, never the held listing (`transcript-listing.ts`) (#662): `sumWindow` drops an event at or before the previous tick,
 * so bytes this tick does not see are lost for good, not counted late. The held listing may be up to 3 s old, and its tiered stats see an append to a
 * transcript idle over 7 days up to 30 s late — either gap straddling a tick would silently drop that spend. One full walk a minute is the price, paid in
 * slices (#790): the walk yields between dirs and stats (`listUsageTranscriptsInSlices`), and this loop yields after each file it reads, so the walk
 * never holds the event loop for all of it. Rejects only with `TickSuperseded`, when a reset overtook the walk.
 */
async function collectEvents(root: string, gen: number, owners?: LedgerOwners): Promise<UsageEvent[]> {
  const events: UsageEvent[] = [];
  const listing = await listUsageTranscriptsInSlices(root);
  if (gen !== generation) throw new TickSuperseded();
  const tick = sliceClock();
  const counted = new Set(pending.map(e => e.id));
  const followed = listing.filter(ref => cursors.has(ref.file));
  const fresh = listing.filter(ref => !cursors.has(ref.file));
  for (const ref of [...followed, ...fresh]) {
    const size = ref.size; // the listing's own stat — a second one per file doubled every tick's syscalls
    let cursor = cursors.get(ref.file);
    if (!cursor) {
      cursor = { offset: firstOffset(size), seen: [], seenSet: new Set() };
      cursors.set(ref.file, cursor);
    }
    if (size < cursor.offset) cursor.offset = firstOffset(size); // rotated out from under us
    if (size <= cursor.offset) continue;

    // A subagent's file names no account, so its spend goes by the session that started it — listed, and so read, before it.
    const sessionId = ref.parentId ?? path.basename(ref.file, '.jsonl');
    let fd: number | undefined;
    try {
      fd = fs.openSync(ref.file, 'r');
      const fileCursor = cursor;
      // An unterminated last line is left unconsumed and re-read next tick.
      foldLines(fd, fileCursor, size, buf => {
        const line = buf.toString('utf8');
        if (line.trim() === '') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return; // a junk line costs one record, never the tick
        }
        if (owners && ref.parentId === null) noteOwner(parsed, sessionId);
        const event = eventFromRecord(parsed, fileCursor);
        if (!event) return;
        if (owners) {
          if (owners.copied(sessionId, event.ts)) return;
          event.account = accountOfEvent(event, sessionId, owners);
        }
        if (event.id) {
          if (counted.has(event.id)) return;
          counted.add(event.id);
        }
        events.push(event);
      }, { onRead: n => { bytesRead += n; } });
    } catch {
      /* unreadable transcript — skip it, never break the tick */
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    // One await per file read, so a minute with many busy transcripts does not run every read in one turn.
    await tick();
    if (gen !== generation) throw new TickSuperseded();
  }
  // A transcript gone from the listing takes its cursor with it, or the map grows with every session this server ever saw.
  const listed = new Set(listing.map(ref => ref.file));
  for (const file of cursors.keys()) if (!listed.has(file)) cursors.delete(file);
  if (sessionOwners.size > 0) {
    const sessions = new Set(listing.map(ref => ref.parentId ?? path.basename(ref.file, '.jsonl')));
    for (const id of sessionOwners.keys()) if (!sessions.has(id)) sessionOwners.delete(id);
  }
  return events;
}

/**
 * The seeding tick: point every cursor at its transcript's current end, one `stat` each. Everything before it falls outside the first window anyway, so
 * reading it — every transcript, synchronously, on the event loop — bought nothing and, before seeding stopped reading, froze the server for ~4.5 min per
 * restart (2026-10-15: 4,158 transcripts, 2.7 GB). The stats themselves run in slices (#790). An end that lands mid-line costs only that record, which
 * predates the seed.
 */
async function seedCursors(root: string, gen: number): Promise<void> {
  const listing = await listUsageTranscriptsInSlices(root);
  if (gen !== generation) throw new TickSuperseded();
  for (const ref of listing) {
    cursors.set(ref.file, { offset: ref.size, seen: [], seenSet: new Set() });
  }
}

/** Best-effort append, exactly like `appendSample`. */
function appendLedgerLine(line: LedgerLine, dir?: string): void {
  try {
    if (dir) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(ledgerPath(dir), serializeLedgerLine(line) + '\n', 'utf8');
  } catch {
    /* read-only fs / missing dir — recording is best-effort by design */
  }
}

/**
 * Trim the ledger to its newest half once it passes `maxBytes`, behind one `{"rotated":<ms>}` line: the trimmed file is smaller than
 * {@link LEDGER_UNROTATED_MAX_BYTES}, so only that mark tells {@link ledgerStartMs} an earlier line is gone. The next rotation trims the old mark away
 * with the old half, so there is never more than one.
 */
export function rotateLedgerIfNeeded(dir?: string, maxBytes: number = MAX_LEDGER_BYTES): void {
  const file = ledgerPath(dir);
  let fd: number | undefined;
  try {
    const { size } = fs.statSync(file);
    if (size <= maxBytes) return;
    const keep = Math.floor(maxBytes / 2);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(keep);
    fs.readSync(fd, buf, 0, keep, size - keep);
    fs.closeSync(fd);
    fd = undefined; // closed before the rename, so the swap never depends on an open handle to the old file
    const first = buf.indexOf(NEWLINE);
    if (first === -1) return; // one absurd line — leave it alone
    writeFileAtomic(file, Buffer.concat([Buffer.from(JSON.stringify({ rotated: Date.now() }) + '\n'), buf.subarray(first + 1)]));
  } catch {
    /* absent / unreadable / read-only — leave it alone */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export interface LedgerTickOptions {
  /** Where the one ledger is; a function is asked when the line is written, for a file that may move during the walk. */
  dir?: string | (() => string | undefined);
  root?: string;
  nowMs?: number;
  owners?: LedgerOwners;
}

/**
 * Record one tick: everything the transcripts on this machine consumed since
 * the previous tick, per model, as one line.
 *
 * Called by `refreshAllAccounts` (`account-usage.ts`) once the round's fetches have settled, or its wait for them ran out, so a line reaches past the
 * history samples it is joined with in `usage-rate.ts`. A line is
 * written every tick, even an empty one, and the first tick after start writes
 * nothing; `docs/subsystems/usage-limits.md` covers why both matter.
 *
 * With `owners` the tick is split: one line per account, in that account's own folder, all from the same walk and over the same stretch. Without them — a
 * machine where no account can be named — it is one line in `dir`. `dir` and `root` are injectable for tests. Never rejects. One tick at a time: a call while
 * another is still walking resolves at once and does nothing (its minute's bytes are read by the next tick, inside that tick's window), and a {@link resetLedgerRecorder} during a walk makes that tick write nothing at all.
 */
export function recordLedgerTick(opts?: LedgerTickOptions): Promise<void> {
  if (inFlight) return Promise.resolve();
  const run = tickOnce(opts).finally(() => { if (inFlight === run) inFlight = null; });
  inFlight = run;
  return run;
}

/** The ledgers one tick writes to, and the events of each. */
function shares(events: UsageEvent[], opts?: LedgerTickOptions): { dir?: string; own: UsageEvent[]; always: boolean }[] {
  const owners = opts?.owners;
  if (!owners) return [{ dir: typeof opts?.dir === 'function' ? opts.dir() : opts?.dir, own: events, always: true }];
  const known = new Set(owners.accounts);
  return [
    ...owners.accounts.map(uuid => ({ dir: owners.dirOf(uuid), own: events.filter(e => e.account === uuid), always: true })),
    { dir: owners.dirOf(null), own: events.filter(e => !e.account || !known.has(e.account)), always: false }
  ];
}

async function tickOnce(opts?: LedgerTickOptions): Promise<void> {
  try {
    if (!getSettings().recordUsageHistory) {
      // Not a pause: the offsets would be stale by an unknown amount when it
      // came back, and one tick of reseeding is cheaper than a wrong interval.
      // Only a direct caller gets here: while off, production never ticks, and the
      // usage cycle (`usage.ts`) and the sampling timer (`usage-history.ts`) reset.
      if (prevTickMs !== null || cursors.size > 0) resetLedgerRecorder();
      return;
    }
    // Captured before the walk: an event stamped after it, written while the walk spans several turns, goes to `pending` below. The seed reads its own.
    const nowMs = opts?.nowMs ?? Date.now();
    const root = opts?.root ?? projectsRoot();
    const gen = generation;
    if (prevTickMs === null) {
      await seedCursors(root, gen);
      // Read after the walk, not before: a cursor skips the bytes its file held when stat-ed, mid-walk, so the first window starts at the walk's end
      // and every byte past a cursor is stamped inside a later window.
      prevTickMs = opts?.nowMs ?? Date.now();
      return;
    }
    const events = pending.concat(await collectEvents(root, gen, opts?.owners));
    const inHorizon = (e: UsageEvent): boolean => e.ts <= nowMs + PENDING_HORIZON_MS;

    if (nowMs <= prevTickMs) {
      pending = events.filter(inHorizon); // a clock that went backwards: the reads wait for the next forward tick
      prevTickMs = nowMs;
      return;
    }
    pending = events.filter(e => e.ts > nowMs && inHorizon(e));
    const prevT = prevTickMs;
    prevTickMs = nowMs;
    for (const { dir, own, always } of shares(events, opts)) {
      const sums = sumWindow(own, prevT, nowMs);
      if (!always && Object.keys(sums.tok).length === 0) continue;
      appendLedgerLine({ t: nowMs, prevT, ...sums }, dir);
      rotateLedgerIfNeeded(dir);
    }
  } catch {
    /* fail open — the ledger must never break the usage fetch */
  }
}

/**
 * Every ledger line stamped at or after `sinceMs`, oldest first.
 *
 * Read **backwards** in chunks to the cutoff rather than tail-reading a fixed
 * byte window: a cap smaller than the caller's horizon would silently shorten
 * the baseline, which is exactly the failure this feature exists to catch.
 */
export function readLedgerSince(sinceMs: number, dir?: string): LedgerLine[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(ledgerPath(dir), 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return [];

    const newestFirst: LedgerLine[] = [];
    let end = size;
    // `subarray` keeps the parent's buffer type, which is not the plain
    // `Buffer` alias — name it once rather than casting at every slice.
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let done = false;

    while (end > 0 && !done) {
      const start = Math.max(0, end - READ_CHUNK_BYTES);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const combined = Buffer.concat([buf, carry]);
      carry = Buffer.alloc(0);

      const segments: Buffer<ArrayBufferLike>[] = [];
      let idx = 0;
      for (;;) {
        const nl = combined.indexOf(NEWLINE, idx);
        if (nl === -1) break;
        segments.push(combined.subarray(idx, nl));
        idx = nl + 1;
      }
      // Whatever follows the last newline is a whole line — the carry cannot
      // contain a newline.
      const trailing = combined.subarray(idx);
      if (trailing.length > 0) segments.push(trailing);
      // Carried as bytes, never as a string, so a multi-byte character split
      // across the chunk boundary survives.
      if (start > 0 && segments.length > 0) carry = segments.shift() as Buffer<ArrayBufferLike>;

      for (let i = segments.length - 1; i >= 0; i--) {
        const text = segments[i].toString('utf8').trim();
        if (text === '') continue;
        const parsed = parseLedgerLine(text);
        if (!parsed) continue;
        if (parsed.t < sinceMs) { done = true; break; }
        newestFirst.push(parsed);
      }
      end = start;
    }
    return newestFirst.reverse();
  } catch {
    return []; // absent / unreadable — no ledger is not an error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * At or above this size the ledger may already have been rotated, so its first
 * surviving line is a floor on recording rather than its start.
 *
 * The fallback for a ledger rotated before `rotateLedgerIfNeeded` left a mark: such a file was trimmed to just under this size and has grown since.
 * Being under it proves nothing by itself — a just-rotated file is, too.
 */
export const LEDGER_UNROTATED_MAX_BYTES = MAX_LEDGER_BYTES / 2;

/** Enough for the first line by orders of magnitude; a line is ~100 bytes. */
const HEAD_CHUNK_BYTES = 65_536;

/** Whether a ledger line is the mark {@link rotateLedgerIfNeeded} leaves at the head of a trimmed file. */
function isRotationMark(text: string): boolean {
  try {
    return typeof (JSON.parse(text) as { rotated?: unknown } | null)?.rotated === 'number';
  } catch {
    return false;
  }
}

/**
 * When recording **provably** began, or null when that cannot be proven.
 *
 * The first line covers `(prevT, t]`, so `prevT` is the instant before which
 * nothing was ever recorded — which is only the start of recording if no
 * earlier line was ever trimmed away, hence the rotation mark and, for a ledger
 * rotated before there was one, the {@link LEDGER_UNROTATED_MAX_BYTES} guard.
 * Null when the file is absent, empty, unparseable at the head, marked as
 * rotated, or big enough to have rotated: every caller
 * then reads its unrecorded intervals as plain downtime, which overstates the
 * recorder's holes rather than inventing a start.
 */
export function ledgerStartMs(dir?: string): number | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(ledgerPath(dir), 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return null;
    if (size >= LEDGER_UNROTATED_MAX_BYTES) return null;

    const length = Math.min(size, HEAD_CHUNK_BYTES);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, 0);

    let idx = 0;
    for (;;) {
      const nl = buf.indexOf(NEWLINE, idx);
      // Only a newline-terminated line is whole — unless the chunk *is* the
      // whole file, where the trailing bytes are a complete line.
      if (nl === -1 && length !== size) return null;
      const end = nl === -1 ? length : nl;
      const text = buf.subarray(idx, end).toString('utf8').trim();
      if (text !== '') {
        if (isRotationMark(text)) return null;
        const parsed = parseLedgerLine(text);
        if (parsed) return parsed.prevT;
      }
      if (nl === -1) return null;
      idx = nl + 1;
      if (idx >= length) return null;
    }
  } catch {
    return null; // absent / unreadable — no ledger is not an error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}
