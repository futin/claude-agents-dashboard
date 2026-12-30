/**
 * usage-history.ts — learn which hours of the week you actually work.
 *
 * `usage-forecast.ts` walks forward over 168 hour-of-week weights. This module
 * is where those weights come from: a stream of (time, utilization, resetsAt)
 * samples of the **5-hour** window, classified pairwise into active / idle /
 * ambiguous / reset intervals, accumulated per hour-of-week bucket, and folded
 * once a week through an EWMA.
 *
 * Three things about the classification are counter-intuitive enough that each
 * was gotten backwards once:
 *
 * 1. **A flat interval is a measurement of idleness, not missing data.**
 *    Utilization is cumulative within a window, so two samples bracketing a gap
 *    with the same `resetsAt` and the same utilization *prove* nothing was
 *    spent in between. "No data means unknown" would defeat the whole feature:
 *    the laptop sleeps at night, night is exactly what the profile needs to
 *    learn, and those buckets would never collect evidence. A sleeping laptop is
 *    the best teacher this module has — but only for the stretch of the sleep
 *    during which no window was open. A sleep long enough to outlast a window
 *    is a window *change*, and `provableIdleSpan` is what salvages it: most of a
 *    real overnight sleep, never the tail after the next window opens.
 * 2. **Ambiguity is a function of duration, not direction.** Two samples a
 *    minute apart with utilization rising pin that activity to that minute —
 *    it is the only way `activeMin` ever grows. Only a *long* rising interval is
 *    unattributable. Get this backwards and every hour learns as idle.
 * 3. **The trust floor is lifetime, not per-week.** A bucket gathers at most 60
 *    minutes per week, so a per-week floor at an hour could never be met. Trust
 *    accrues across weeks; the weight itself is what tracks recency.
 *
 * And a quiet bucket must *decay*, not freeze: a weight only moves when its
 * bucket folds, so an abandoned hour would otherwise keep its old weight forever
 * while lifetime evidence kept it trusted. `observedWeeks` records the weeks we
 * were recording at all, so a month of server downtime ages nothing while a
 * month of ordinary use with that hour idle ages it at the normal half-life.
 *
 * **A sample also carries the weekly window, and profile learning must never
 * read it.** `UsageSample.week` exists only so `usage-rate.ts` can price a point
 * of the weekly limit; the 5-hour window stays the sole sensor the duty-cycle
 * profile is learned from, because it is the one that moves in ~10%/h steps
 * where the weekly crawls in ~1% ones. `classifyInterval`, `provableIdleSpan`,
 * `accumulate`, `foldBucket` and the classifier ring read `utilization` and
 * `resetsAt` and nothing else — a diff that has any of them touch `week` is
 * scope that slipped, not a feature.
 *
 * See `docs/subsystems/usage-limits.md`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic-write.js';
import { dashboardStateDir } from './paths.js';
import { readFault } from './read-fault.js';
import { getSettings } from './settings.js';
import { HOURS_PER_WEEK, hourOfWeek, localOffsetMinutes } from './usage-forecast.js';
import type { DutyProfile } from './usage-forecast.js';
import { resetLedgerRecorder } from './usage-ledger.js';
import { plainPace, type PaceStore } from './usage-pace.js';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * How much of a week's ratio replaces the standing weight on each fold. 0.3
 * gives a half-life of about two weeks — quick enough to follow a change of
 * habit, slow enough that one unusual week doesn't rewrite the profile.
 */
export const EWMA_ALPHA = 0.3;

/** Lifetime observed minutes before a bucket's weight is used at all. */
export const TRUST_FLOOR_MIN = 60;

/**
 * Longest rising interval whose activity can still be pinned to it. Comfortably
 * above the one-minute sampling cadence, well below any real gap. A rise across
 * anything longer is discarded rather than spread — spreading it by existing
 * weights would train the profile on its own output.
 */
export const MAX_ATTRIBUTABLE_MS = 300_000;

/** Matches the utilization-drop epsilon `recordAndPace` already uses. */
const MOVE_EPSILON = 0.5;

/**
 * How far two `resetsAt` stamps may differ and still be the same window.
 *
 * **Not string equality, and this was measured, not guessed.** The upstream
 * endpoint recomputes the stamp per request, so four consecutive real fetches of
 * one unchanged 5-hour window returned `21:19:59.657311`, `21:20:00.387292`,
 * `21:20:00.404859`, `21:20:00.508567` — sub-second jitter, ~0.85s across the
 * set. Comparing the strings would classify *every* interval as a `reset`, so
 * the profile would never learn a single minute, and `shouldWrite` would append
 * a line every tick. Two minutes is three orders of magnitude above the observed
 * jitter and three orders below a genuine window change (+5h, or +7d).
 */
const SAME_WINDOW_MS = 120_000;

/** Same window? Compares parsed stamps with {@link SAME_WINDOW_MS} of slack. */
export function sameWindow(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false; // scoped ⇄ unscoped is a real change
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return a === b;
  return Math.abs(ta - tb) <= SAME_WINDOW_MS;
}

/** Observed weeks retained for the decay count. Half a year is plenty. */
const MAX_OBSERVED_WEEKS = 26;

/** One reading of the 5-hour window, as recorded. */
export interface UsageSample {
  /** Sample time, ms epoch. */
  t: number;
  /** Utilization percent at that time (0–100). */
  utilization: number;
  /** The window's reset time; a change means a different window. */
  resetsAt: string | null;
  /**
   * The **weekly** window at the same instant, when the endpoint reported one.
   *
   * **Optional, not nullable, and the distinction is the whole version marker.**
   * Every line written before this field existed carries no weekly reading at
   * all, and `undefined` says exactly that where a `null` utilization would
   * claim a measured zero. A window the endpoint did not report is likewise
   * absent rather than a window at 0%. Nothing else is needed to tell the two
   * generations of line apart, which is why there is no `v:` key.
   *
   * Read by `usage-rate.ts`'s weekly joiner only — see the module header.
   */
  week?: { utilization: number; resetsAt: string | null };
}

/** One hour-of-week bucket. Indexed 0–167, 0 = Sunday 00:00 local. */
export interface Bucket {
  /** Learned expected active share, 0–1. Null until the first fold. */
  weight: number | null;
  /** ISO week the pending accumulators belong to. Null when never touched. */
  weekStamp: string | null;
  /** Minutes observed **this** week. Zeroed on fold. */
  observedMin: number;
  /** Of those, minutes attributed to activity. Zeroed on fold. */
  activeMin: number;
  /** Minutes observed ever. Never reset — the trust floor's input. */
  lifetimeObservedMin: number;
}

export interface ProfileState {
  buckets: Bucket[];
  /**
   * ISO week keys in which *any* bucket was observed, ascending, pruned to the
   * newest {@link MAX_OBSERVED_WEEKS}. A bucket that sits out one of these
   * decays by it; weeks we weren't recording are absent and cost nothing.
   */
  observedWeeks: string[];
}

export type IntervalKind = 'active' | 'idle' | 'ambiguous' | 'reset';

/** A fresh state. Always a new array — a shared constant would leak across calls. */
export function emptyState(): ProfileState {
  const buckets: Bucket[] = [];
  for (let i = 0; i < HOURS_PER_WEEK; i++) {
    buckets.push({
      weight: null,
      weekStamp: null,
      observedMin: 0,
      activeMin: 0,
      lifetimeObservedMin: 0
    });
  }
  return { buckets, observedWeeks: [] };
}

/**
 * What a pair of consecutive samples tells us about the span between them.
 *
 * `reset` and `ambiguous` are both discarded — the first spans two different
 * windows, the second cannot be attributed to any particular hour inside it.
 * A `reset` is not the end of it, though: {@link provableIdleSpan} recovers the
 * part of a window change during which no window was open at all, and
 * {@link accumulate} credits that.
 */
export function classifyInterval(
  a: UsageSample,
  b: UsageSample,
  maxAttributableMs: number = MAX_ATTRIBUTABLE_MS
): IntervalKind {
  if (!sameWindow(a.resetsAt, b.resetsAt)) return 'reset';
  const delta = b.utilization - a.utilization;
  if (delta < -MOVE_EPSILON) return 'reset';
  if (delta > MOVE_EPSILON) {
    return b.t - a.t <= maxAttributableMs ? 'active' : 'ambiguous';
  }
  return 'idle'; // flat at any duration — the sleep measurement
}

/**
 * Length of the 5-hour window, and the only way to date one's *start*: the
 * payload carries `resets_at` and nothing else (`usage.ts` `toRateLimit`), so a
 * window is known to have opened exactly this long before it resets.
 *
 * The name is the endpoint's own — `five_hour` — which is what makes the
 * subtraction safe. Watch one direction if that ever changes: a real window
 * *longer* than this puts the derived start too late and would credit idleness
 * over a stretch that did have a window open. A shorter one only under-credits.
 */
const WINDOW_MS = 5 * HOUR_MS;

/**
 * The sub-span of `[a.t, b.t]` during which no window was open at all, or null
 * when nothing is provable.
 *
 * Only ever asked about a **window change**, which {@link classifyInterval}
 * discards whole as `reset` — rightly, since utilization is cumulative *within*
 * one window and says nothing across a boundary. But the *existence* of a window
 * does carry across it: no window open means nothing has been spent. Both edges
 * of that gap are in hand — the old window's expiry is `a.resetsAt` directly,
 * the new one's opening is `b.resetsAt` less {@link WINDOW_MS} — and either edge
 * can instead be a sample whose `resetsAt` is null, which says no window was
 * open at that instant.
 *
 * A null `resetsAt` alongside a non-zero utilization is a sample contradicting
 * itself, and a contradiction is not evidence.
 */
export function provableIdleSpan(a: UsageSample, b: UsageSample): [number, number] | null {
  if (sameWindow(a.resetsAt, b.resetsAt)) return null;

  let from: number;
  if (a.resetsAt === null) {
    if (a.utilization !== 0) return null;
    from = a.t;
  } else {
    from = Date.parse(a.resetsAt);
  }

  let to: number;
  if (b.resetsAt === null) {
    if (b.utilization !== 0) return null;
    to = b.t;
  } else {
    to = Date.parse(b.resetsAt) - WINDOW_MS;
  }

  // The clamp is the only guard the ends need, and it is load-bearing four ways:
  // clock skew, a window still open at `b`, stamps that overlap, and an
  // unparseable stamp — `Math.max`/`Math.min` propagate the NaN and every
  // comparison against it is false. Explicit NaN checks here would be dead code.
  const lo = Math.max(from, a.t);
  const hi = Math.min(to, b.t);
  return hi > lo ? [lo, hi] : null;
}

/**
 * `YYYY-Www` for the ISO-8601 week containing `ms` in local time.
 *
 * Real Thursday-anchored numbering, not `dayOfYear / 7`: only equality is ever
 * compared, but a wrong boundary would fold twice in one week or skip one
 * entirely. Note ISO weeks start on Monday while `hourOfWeek` counts from
 * Sunday — bucket indexing and fold grouping are independent axes.
 */
export function isoWeekKey(ms: number, offsetMinutes: number): string {
  const d = new Date(ms + offsetMinutes * 60_000);
  // Move to the Thursday of this ISO week; its calendar year is the ISO year.
  const dayNum = (d.getUTCDay() + 6) % 7; // Monday = 0
  const thursday = new Date(d.getTime());
  thursday.setUTCDate(d.getUTCDate() - dayNum + 3);
  thursday.setUTCHours(0, 0, 0, 0);
  const year = thursday.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstDayNum = (new Date(firstThursday).getUTCDay() + 6) % 7;
  const week1Monday = firstThursday - firstDayNum * 24 * HOUR_MS;
  const week = Math.round((thursday.getTime() - week1Monday) / (7 * 24 * HOUR_MS)) + 1;
  return year + '-W' + String(week).padStart(2, '0');
}

/** Observed weeks strictly between `from` and `to`, i.e. the ones sat out. */
function skippedWeeks(observedWeeks: string[], from: string, to: string): number {
  let n = 0;
  for (const wk of observedWeeks) if (wk > from && wk < to) n++;
  return n;
}

/**
 * Fold the pending week into the standing weight, then age it by the weeks this
 * bucket sat out.
 *
 * **The order is load-bearing.** The pending accumulators belong to the bucket's
 * `weekStamp` week and the skipped weeks came *after* it, so they age that
 * week's contribution. Decaying first would age a weight the skipped weeks
 * predate, and a first-ever fold would skip the decay entirely and leave a stale
 * seed at full strength.
 */
function foldBucket(bucket: Bucket, weekKey: string, observedWeeks: string[]): void {
  if (bucket.weekStamp === null || bucket.weekStamp === weekKey) return;
  if (bucket.observedMin <= 0) return; // nothing pending: nothing folds, nothing decays

  const ratio = bucket.activeMin / bucket.observedMin;
  const folded = bucket.weight === null
    ? ratio
    : (1 - EWMA_ALPHA) * bucket.weight + EWMA_ALPHA * ratio;
  const k = skippedWeeks(observedWeeks, bucket.weekStamp, weekKey);
  bucket.weight = folded * Math.pow(1 - EWMA_ALPHA, k);
  bucket.observedMin = 0;
  bucket.activeMin = 0;
}

/**
 * Credit one classified interval to every hour-of-week bucket it spans — or,
 * for a window change, just the sub-span {@link provableIdleSpan} vouches for.
 *
 * Never mutates `state` — callers hold onto earlier states. An interval can
 * cross hour and week boundaries, so it is split at local hour boundaries and
 * each slice stamps and folds with **its own** week key: one key per interval
 * would misfile the Sunday side of a week-boundary interval into the new week.
 */
export function accumulate(
  state: ProfileState,
  a: UsageSample,
  b: UsageSample,
  offsetMinutes: number
): ProfileState {
  const kind = classifyInterval(a, b);
  let creditKind: 'active' | 'idle';
  let fromMs: number;
  let toMs: number;
  if (kind === 'active' || kind === 'idle') {
    creditKind = kind;
    fromMs = a.t;
    toMs = b.t;
  } else {
    // A window change is not all-or-nothing: part of it may still be provably
    // idle. `ambiguous` never yields a span — it can only arise inside one window.
    const span = provableIdleSpan(a, b);
    if (span === null) return state; // discarded
    creditKind = 'idle';
    [fromMs, toMs] = span;
  }
  if (toMs <= fromMs) return state;

  const buckets = state.buckets.map((x) => ({ ...x }));
  const observedWeeks = [...state.observedWeeks];

  let t = fromMs;
  while (t < toMs) {
    const shift = offsetMinutes * 60_000;
    const nextHour = Math.floor((t + shift) / HOUR_MS) * HOUR_MS + HOUR_MS - shift;
    const sliceEnd = Math.min(nextHour, toMs);
    const mins = (sliceEnd - t) / MINUTE_MS;
    const weekKey = isoWeekKey(t, offsetMinutes);
    const bucket = buckets[hourOfWeek(t, offsetMinutes)];

    foldBucket(bucket, weekKey, observedWeeks);
    bucket.weekStamp = weekKey;
    bucket.observedMin += mins;
    bucket.lifetimeObservedMin += mins;
    if (creditKind === 'active') bucket.activeMin += mins;

    if (!observedWeeks.includes(weekKey)) {
      observedWeeks.push(weekKey);
      observedWeeks.sort();
      if (observedWeeks.length > MAX_OBSERVED_WEEKS) {
        observedWeeks.splice(0, observedWeeks.length - MAX_OBSERVED_WEEKS);
      }
    }
    t = sliceEnd;
  }

  return { buckets, observedWeeks };
}

/**
 * The profile the forecast walk consumes: weights for the trusted buckets, and
 * the mean of those as the fallback for the rest.
 *
 * `globalMean` is 1 when nothing is trusted yet — the pessimistic default, which
 * reproduces today's flat-rate behaviour rather than inventing an optimistic one.
 */
export function deriveProfile(state: ProfileState): DutyProfile {
  const weights: (number | null)[] = state.buckets.map((b) =>
    b.lifetimeObservedMin >= TRUST_FLOOR_MIN ? b.weight : null
  );
  const trusted = weights.filter((w): w is number => typeof w === 'number');
  return {
    weights,
    globalMean: trusted.length > 0 ? trusted.reduce((a, w) => a + w, 0) / trusted.length : 1,
    trustedCount: trusted.length
  };
}

// ───────────────────────── the I/O shell ─────────────────────────
//
// Two files, both gitignored and both at the repo root: the raw append-only
// sample log, and the derived profile. The log is for charts and for
// rehydrating the pace ring; the profile is the profile's source of truth —
// rebuilding it from the log alone would be lossy (see `recordTick`).

/** Append-only raw samples. Replayable, rotated, never authoritative. */
export const HISTORY_FILE = '.usage-history.jsonl';
/** The learned profile — derived state, written atomically, authoritative. */
export const PROFILE_FILE = '.usage-profile.json';

/** Longest silence before an unchanged sample is written anyway. */
export const HEARTBEAT_MS = 900_000;
/** ~32 MB, roughly two years of write-on-change samples. */
export const MAX_HISTORY_BYTES = 33_554_432;
/** Tail window for a read — the same 256 KB `transcript.ts` uses. */
export const TAIL_BYTES = 262_144;
/**
 * How much of the history log a rate fit reads — `/api/usage/rates` and
 * `scripts/rates-audit.ts` both, so the audit replays the card's own window.
 *
 * Sized for the baseline horizon at the worst case — one write-on-change
 * sample per minute for 17 days is ~24_500 lines of ~80 bytes, under 2 MB — so
 * the fit can never be quietly starved of the oldest part of its own baseline.
 * Quiet stretches write the 15-minute heartbeat instead and cost far less.
 */
export const RATES_HISTORY_BYTES = 4_194_304;

function historyPath(dir?: string): string {
  return path.join(dir ?? dashboardStateDir(), HISTORY_FILE);
}

function profilePath(dir?: string): string {
  return path.join(dir ?? dashboardStateDir(), PROFILE_FILE);
}

/**
 * Movement below this is rounding, on either axis. Matches `IDLE_EPS` in
 * `usage-rate.ts`, so a sample this file thought unchanged is never fitted on.
 */
const WRITE_EPSILON = 0.01;

/**
 * Did the weekly reading say anything new?
 *
 * Both axes matter and for different reasons. Without the utilization test a
 * weekly tick during a 5-hour-flat stretch is only captured at the 15-minute
 * heartbeat, and the interval it lands in is scoped to whatever the heartbeat
 * happened to bracket. Without the window test a weekly reset lands up to 15
 * minutes late, and the interval straddling it is mis-scoped the same way.
 *
 * Appearing or disappearing counts as a change: the first line that carries a
 * weekly reading is new information, and a window that stopped being reported
 * is too. In practice neither fires often — the weekly counter rarely moves
 * while the 5-hour one is still — so this adds almost no lines.
 */
function weeklyMoved(prev: UsageSample['week'], next: UsageSample['week']): boolean {
  if (prev === undefined || next === undefined) return prev !== next;
  if (Math.abs(next.utilization - prev.utilization) > WRITE_EPSILON) return true;
  return !sameWindow(prev.resetsAt, next.resetsAt);
}

/**
 * Write-on-change plus a heartbeat, on **both** windows.
 *
 * Per-minute density would buy the profile nothing — the gap rule already reads
 * sparse records correctly — and the heartbeat doubles as the liveness marker
 * that separates server downtime from a quiet machine.
 */
export function shouldWrite(
  prev: UsageSample | null,
  next: UsageSample,
  heartbeatMs: number = HEARTBEAT_MS
): boolean {
  if (prev === null) return true;
  if (Math.abs(next.utilization - prev.utilization) > WRITE_EPSILON) return true;
  if (!sameWindow(prev.resetsAt, next.resetsAt)) return true;
  if (weeklyMoved(prev.week, next.week)) return true;
  return next.t - prev.t >= heartbeatMs;
}

/** One compact JSON object per line. Swallows failures — a read-only fs must
 * not break the poll. */
export function appendSample(sample: UsageSample, dir?: string): void {
  try {
    if (dir) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(historyPath(dir), JSON.stringify(sample) + '\n', 'utf8');
  } catch {
    /* read-only fs / missing dir — recording is best-effort by design */
  }
}

/**
 * The weekly half of one log line, or undefined when the line has none.
 *
 * Defensive exactly as `resetsAt` is: present and well-shaped is kept, anything
 * else is *absent* rather than a thrown parse — a pre-widening line is a valid
 * line that simply predates the field, not a corrupt one.
 */
function parseWeek(raw: unknown): UsageSample['week'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const week = raw as Record<string, unknown>;
  if (typeof week.utilization !== 'number' || !Number.isFinite(week.utilization)) return undefined;
  return {
    utilization: week.utilization,
    resetsAt: typeof week.resetsAt === 'string' ? week.resetsAt : null
  };
}

/**
 * Parse one log line, or null when it isn't a usable sample.
 *
 * **Whatever this drops, `rotateIfNeeded` destroys.** Rotation rewrites the file
 * as `readRecentSamples(...).map(JSON.stringify)`, so a field parsed away here
 * is silently gone from every surviving line at the next rotation, with no
 * error and no way back. The round trip is pinned by a test for that reason.
 */
function parseSample(line: string): UsageSample | null {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (typeof raw?.t !== 'number' || typeof raw?.utilization !== 'number') return null;
    const sample: UsageSample = {
      t: raw.t,
      utilization: raw.utilization,
      resetsAt: typeof raw.resetsAt === 'string' ? raw.resetsAt : null
    };
    // Set only when it is really there: an own `week: undefined` key is not the
    // same object as one without the key, and the tests compare whole samples.
    const week = parseWeek(raw.week);
    if (week !== undefined) sample.week = week;
    return sample;
  } catch {
    return null;
  }
}

/**
 * The trailing `maxBytes` of the log as samples, oldest first.
 *
 * A tail read almost always starts mid-line, so the first fragment is dropped
 * whenever the window didn't reach the top of the file. Malformed lines are
 * skipped individually rather than failing the read.
 */
export function readRecentSamples(dir?: string, maxBytes: number = TAIL_BYTES): UsageSample[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(historyPath(dir), 'r');
    const { size } = fs.fstatSync(fd);
    const start = size > maxBytes ? size - maxBytes : 0;
    const length = size - start;
    if (length <= 0) return [];
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // partial first line
    const out: UsageSample[] = [];
    for (const line of lines) {
      if (line.trim() === '') continue;
      const sample = parseSample(line);
      if (sample) out.push(sample);
    }
    return out;
  } catch {
    return []; // absent / unreadable — nothing to rehydrate from
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Every parseable sample with `t >= sinceMs`, oldest first — the history view's read — and `olderT`, the time of the newest reading before `sinceMs`,
 * absent when the read met none. An absent file is an empty log; a read that failed throws, because it says nothing about what was recorded (#1014).
 *
 * Reads **backwards** from the end in {@link TAIL_BYTES} chunks, each byte read and parsed once, the way `readLedgerSince` reads the ledger: a 90-day
 * view is about 1.6 MB at this machine's density (18 KB/day, measured 2026-10-01), and the read stops after the first chunk holding a sample older than
 * `sinceMs`, at the top of the file, or at `maxBytes` — where, as in {@link readRecentSamples}, the window's partial first line is dropped. The doubling
 * tail read this replaced re-read every byte at each step, about twice the bytes it kept (#540).
 */
export function readSamplesSince(sinceMs: number, dir?: string, maxBytes: number = MAX_HISTORY_BYTES): { samples: UsageSample[]; olderT?: number } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(historyPath(dir), 'r');
    const { size } = fs.fstatSync(fd);
    const floor = size > maxBytes ? size - maxBytes : 0;
    const newestFirst: UsageSample[] = [];
    let end = size;
    // Carried as bytes, never as a string, so a multi-byte character split across the chunk boundary survives.
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let olderT: number | undefined;
    while (end > floor && olderT === undefined) {
      const start = Math.max(floor, end - TAIL_BYTES);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const combined = Buffer.concat([buf, carry]);
      const segments: Buffer<ArrayBufferLike>[] = [];
      let idx = 0;
      for (let nl = combined.indexOf(0x0a, idx); nl !== -1; nl = combined.indexOf(0x0a, idx)) {
        segments.push(combined.subarray(idx, nl));
        idx = nl + 1;
      }
      if (idx < combined.length) segments.push(combined.subarray(idx));
      // Below the top of the file the first segment may be cut; it is finished by the next chunk, or dropped at the cap.
      carry = start > 0 && segments.length > 0 ? segments.shift() as Buffer<ArrayBufferLike> : Buffer.alloc(0);
      for (let i = segments.length - 1; i >= 0; i--) {
        const line = segments[i].toString('utf8');
        if (line.trim() === '') continue;
        const sample = parseSample(line);
        if (!sample) continue;
        if (sample.t < sinceMs) olderT = Math.max(olderT ?? sample.t, sample.t);
        else newestFirst.push(sample);
      }
      end = start;
    }
    return { samples: newestFirst.reverse(), olderT };
  } catch (e) {
    if (readFault(e) === 'failed') throw e;
    return { samples: [] }; // no log — no history is not an error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Trim the log to its newest half once it passes `maxBytes`.
 *
 * The learned profile lives in its own file, so throwing away old raw samples
 * costs nothing the forecast depends on — which is the whole reason the EWMA
 * never needs the raw history.
 */
export function rotateIfNeeded(dir?: string, maxBytes: number = MAX_HISTORY_BYTES): void {
  const file = historyPath(dir);
  try {
    if (fs.statSync(file).size <= maxBytes) return;
    const keep = readRecentSamples(dir, Math.floor(maxBytes / 2));
    writeFileAtomic(file, keep.map((x) => JSON.stringify(x) + '\n').join(''));
  } catch {
    /* absent / unreadable / read-only — leave it alone */
  }
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * The persisted profile, or a fresh one.
 *
 * Absent, malformed, and wrong-shaped all fall back silently to `emptyState()`:
 * a torn 168-bucket array is the one input that would render a broken grid and
 * misweight every walk, so the length is checked rather than trusted.
 */
export function loadProfileState(dir?: string): ProfileState {
  return readProfileState(dir) ?? emptyState();
}

/** {@link loadProfileState}, but null when the file could not be read: the recorder saves what it holds, so an empty state taken for that would erase the file. */
function readProfileState(dir?: string): ProfileState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(profilePath(dir), 'utf8')) as Record<string, unknown>;
    const buckets = raw?.buckets;
    if (!Array.isArray(buckets) || buckets.length !== HOURS_PER_WEEK) return emptyState();
    const weeks = Array.isArray(raw?.observedWeeks)
      ? (raw.observedWeeks as unknown[]).filter((w): w is string => typeof w === 'string')
      : [];
    return {
      buckets: buckets.map((b) => {
        const x = (b ?? {}) as Record<string, unknown>;
        return {
          weight: typeof x.weight === 'number' && Number.isFinite(x.weight) ? x.weight : null,
          weekStamp: typeof x.weekStamp === 'string' ? x.weekStamp : null,
          observedMin: num(x.observedMin, 0),
          activeMin: num(x.activeMin, 0),
          lifetimeObservedMin: num(x.lifetimeObservedMin, 0)
        };
      }),
      observedWeeks: weeks
    };
  } catch (e) {
    return readFault(e) === 'failed' ? null : emptyState();
  }
}

/**
 * Write the profile atomically: tmp file, then rename over the real path.
 *
 * Returns false rather than throwing, mirroring `settings.ts`'s `persisted`
 * flag — a failed write costs this week's fold, not the process.
 */
export function saveProfileState(state: ProfileState, dir?: string): boolean {
  try {
    if (dir) fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(profilePath(dir), JSON.stringify(state) + '\n');
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────── the recorder ─────────────────────────
//
// One entry point, `recordTick`, owns everything that happens per sample: the
// write decision, the live fold into the profile, the periodic save, and the
// classifier ring the weekly active rate is measured against.
//
// **Learning is live; the log is not a replayable substitute for it.** The
// profile learns at full one-minute sampling resolution against the in-memory
// previous sample. The log is deliberately sparser (write-on-change plus a
// heartbeat), which is fine for charts and for rehydrating the pace ring, but
// rebuilding a profile from the log alone would be lossy: a flat stretch that
// ends in a rise gets written as one long rising interval, which classifies as
// `ambiguous` and is discarded. The profile file is the profile's source of
// truth.

/** One classified interval, kept in RAM only. Feeds `observedActiveMs`. */
interface ClassifiedInterval {
  endMs: number;
  spanMs: number;
  kind: IntervalKind;
}

/** How much classified history the ring keeps — twice the weekly lookback. */
const RING_MS = 12 * HOUR_MS;

/**
 * How far behind `untilMs` the newest ring entry may be and still count as
 * covering it. A stale ring (recording toggled off, then a rise, then on again)
 * must not be read as "no active time in that span".
 */
const RING_FRONT_TOLERANCE_MS = MAX_ATTRIBUTABLE_MS;

/**
 * An entry that spans time the recorder did not sample: a rise too long to attribute (`ambiguous`), or a window change longer than one
 * attributable interval. A long `idle` entry is measured — flat utilization within one window proves no usage — and a short `reset` is an ordinary
 * rollover tick.
 */
function isUnmeasured(x: ClassifiedInterval): boolean {
  return x.kind === 'ambiguous' || (x.kind === 'reset' && x.spanMs > MAX_ATTRIBUTABLE_MS);
}

export type UsageRecorder = ReturnType<typeof createRecorder>;

/** One login's recorder: its log, its learned profile and its ring. `home` is the folder its files are in; the state folder itself when omitted. */
export function createRecorder(home?: string) {
  let lastWritten: UsageSample | null = null;
  let lastSample: UsageSample | null = null;
  let liveState: ProfileState | null = null;
  let lastSavedAt = 0;
  let ring: ClassifiedInterval[] = [];

  /** Test seam: forget everything the recorder holds in memory. */
  function resetRecorder(): void {
    lastWritten = null;
    lastSample = null;
    liveState = null;
    lastSavedAt = 0;
    ring = [];
  }

  /**
   * Record one sample of the 5-hour window: append it if it says anything new,
   * fold the interval since the previous sample into the profile, and save.
   * While the profile file cannot be read there is nothing to fold into: that
   * interval is not learned, nothing is saved, and the next tick loads again.
   *
   * Never throws — recording must not be able to break the usage fetch.
   */
  function recordTick(sample: UsageSample, dir: string | undefined = home): void {
    try {
      if (liveState === null) liveState = readProfileState(dir);

      if (shouldWrite(lastWritten, sample)) {
        appendSample(sample, dir);
        lastWritten = sample;
      }

      if (lastSample !== null && sample.t > lastSample.t) {
        ring.push({
          endMs: sample.t,
          spanMs: sample.t - lastSample.t,
          kind: classifyInterval(lastSample, sample)
        });
        const cutoff = sample.t - RING_MS;
        if (ring[0] && ring[0].endMs <= cutoff) ring = ring.filter((x) => x.endMs > cutoff);
        // The profile must be learned on the same local clock the walk queries;
        // passing 0 here would silently shift every bucket by the UTC offset.
        if (liveState !== null) liveState = accumulate(liveState, lastSample, sample, localOffsetMinutes(sample.t));
      }
      lastSample = sample;

      if (liveState !== null && (lastSavedAt === 0 || sample.t - lastSavedAt >= HEARTBEAT_MS)) {
        if (saveProfileState(liveState, dir)) rotateIfNeeded(dir);
        lastSavedAt = sample.t;
      }
    } catch {
      /* fail open — a broken recorder must never break the usage fetch */
    }
  }

  /**
   * Active time the recorder actually observed inside `[sinceMs, untilMs]`, or
   * null when the ring does not cover that whole span.
   *
   * Null rather than a partial sum on purpose: a half-covered lookback would
   * undercount active time, and the caller divides by it — so the rate would come
   * out too high, in the pessimistic direction, silently. Coverage is walked
   * backwards from the newest entry and stops at the first hole, so a gap in the
   * middle disqualifies the answer too, not just a short back edge. A stretch the
   * recorder did not sample is a hole too, even though the ring stays contiguous
   * across it: see {@link isUnmeasured}.
   */
  function observedActiveMs(sinceMs: number, untilMs: number): number | null {
    if (ring.length === 0) return null;
    const sorted = [...ring].sort((a, b) => a.endMs - b.endMs);
    const newest = sorted[sorted.length - 1];
    if (untilMs - newest.endMs > RING_FRONT_TOLERANCE_MS) return null;

    // Walk back through contiguous measured entries; the first gap ends the coverage,
    // and an unmeasured entry ends it at that entry's endMs.
    let coveredFrom = newest.endMs;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].endMs < coveredFrom) break; // a hole
      if (isUnmeasured(sorted[i])) break;
      coveredFrom = Math.min(coveredFrom, sorted[i].endMs - sorted[i].spanMs);
    }
    if (coveredFrom > sinceMs) return null;

    let total = 0;
    for (const x of sorted) {
      if (x.kind !== 'active') continue;
      const start = Math.max(x.endMs - x.spanMs, sinceMs);
      const end = Math.min(x.endMs, untilMs);
      if (end > start) total += end - start;
    }
    return total;
  }

  /**
   * The live profile state, loading it from disk on first use. Read-only — the
   * caller derives a `DutyProfile` from it or maps it into the inspector's cells.
   */
  function profileSnapshot(dir: string | undefined = home): ProfileState {
    if (liveState === null) liveState = readProfileState(dir);
    return liveState ?? emptyState();
  }

  return { resetRecorder, recordTick, observedActiveMs, profileSnapshot };
}

/** The recorder of a machine where no account can be named; the exports below are its methods. */
export const plainRecorder = createRecorder();
export const { resetRecorder, recordTick, observedActiveMs, profileSnapshot } = plainRecorder;

/**
 * Give a pace store what is on disk: the learned profile, and the 5-hour ring rebuilt from the log. Then let it ask the recorder for the active time.
 *
 * **The 5h ring only.** The log records the 5h sensor series, and the two windows' utilization are different series — a weekly ring seeded from it either
 * poisons the slope for up to the 6h lookback or gets wiped by the drop check. The weekly pace returns after ~30 minutes of live sampling.
 */
export function rehydrate(recorder: UsageRecorder, pace: PaceStore, dir?: string): void {
  if (getSettings().recordUsageHistory) {
    pace.setForecastProfile(deriveProfile(recorder.profileSnapshot(dir)));
    const samples = readRecentSamples(dir);
    if (samples.length > 0) pace.seedSamples('fiveHour', samples.map((x) => ({ t: x.t, utilization: x.utilization })));
  }
  // Re-read the setting per call so toggling recording off also retires the rate correction, with no restart.
  pace.setActiveTimeSource((a, b) => (getSettings().recordUsageHistory ? recorder.observedActiveMs(a, b) : null));
}

/** One minute — the cadence the profile learns at. */
const SAMPLE_INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Turn on recording for the machine: rehydrate the plain recorder and start sampling on our own interval.
 *
 * The interval exists because sampling is otherwise **request-driven**: with no browser open nothing would be sampled, and the recorded history would describe
 * when the dashboard was *watched* rather than when work happened.
 *
 * `refresh` is injected rather than imported: `usage.ts` imports this module, so importing it back would be a cycle. Production passes one refresh of every
 * login (`account-usage.ts`), through the same cycles the polls read — one code path to Anthropic, not two.
 */
export function startUsageRecording(refresh: () => void, dir?: string): void {
  try {
    rehydrate(plainRecorder, plainPace, dir);

    stopUsageRecording();
    timer = setInterval(() => {
      // Re-read on every tick: flipping the toggle in Settings takes effect
      // immediately, and while off this costs nothing and touches no network.
      if (!getSettings().recordUsageHistory) {
        // Here as well as in the usage cycle, which runs while off only if a browser polls and the token still reads.
        resetLedgerRecorder();
        return;
      }
      try { refresh(); } catch { /* the refresh path fails open on its own */ }
    }, SAMPLE_INTERVAL_MS);
    // Never hold the process open for a sample.
    timer.unref();
  } catch {
    /* recording is best-effort; the dashboard works without it */
  }
}

/** Stop sampling. The interval is already unref'd, so this is for shutdown. */
export function stopUsageRecording(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}
