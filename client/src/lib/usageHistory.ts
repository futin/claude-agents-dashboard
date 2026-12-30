import type { UsageHistoryPoint, UsageHistoryResponse, UsageHistoryWindow } from '../../../shared/types';
import { notRecording } from './usageRecording';

/**
 * usageHistory.ts — pure helpers for the Usage → History view: the coverage figure, the figure strip and the weekly-fill rows.
 *
 * Held, never interpolated: the log is write-on-change, so between two lines the reading stayed where the earlier one left it, and a straight line
 * across a quiet heartbeat stretch would draw a ramp that never happened (docs/subsystems/usage-tab.md §The history view).
 */

/** The History range switch's choices, in days. */
export const HISTORY_RANGES = [
  { days: 7, label: '7d' },
  { days: 30, label: '30d' },
  { days: 90, label: '90d' }
] as const;

export type HistoryDays = (typeof HISTORY_RANGES)[number]['days'];

/** A stored range read back: anything that is not one of `HISTORY_RANGES` (stale or hand-edited) reads as 7 days. */
export function historyDays(v: unknown): HistoryDays {
  return HISTORY_RANGES.find(r => r.days === v)?.days ?? 7;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** A day that gained less than this many points of the week is not drawn. */
export const MIN_GAIN_PCT = 0.3;
/** Unrecorded time under this is not worth marking on a day. */
export const OFF_MIN_MS = 3_600_000;

/** Percent of the range that was recorded, as an integer; 0 for an empty range. */
export function coveragePct(resp: UsageHistoryResponse): number {
  const span = resp.nowT - resp.sinceT;
  if (span <= 0) return 0;
  const missing = resp.gaps.reduce((sum, gap) => sum + (gap.toT - gap.fromT), 0);
  return Math.round(100 * (1 - missing / span));
}

export interface HistoryFigures {
  /** Recorded share of the range, percent. */
  coverage: number;
  /** 5-hour windows in range. */
  windows: number;
  /** 5-hour windows that reached 100%. */
  atLimit: number;
  /** Highest weekly reading in range; null when no weekly window was recorded — never a fabricated 0. */
  weeklyPeak: number | null;
}

/** The four figures the strip above the chart prints. */
export function historyFigures(resp: UsageHistoryResponse): HistoryFigures {
  return {
    coverage: coveragePct(resp),
    windows: resp.fiveHour.length,
    atLimit: resp.fiveHour.filter(w => w.peakPct >= 100).length,
    weeklyPeak: resp.weekly.length === 0 ? null : Math.max(...resp.weekly.map(w => w.peakPct))
  };
}

/**
 * What the view says about recording being off: `null` while it is on; `empty` when nothing was ever recorded; `before` when the range holds nothing but the
 * log ends at an older reading (`lastT`), `longer` telling whether a longer range on the switch reaches it; `ends` with the latest
 * reading's time when windows exist — read across BOTH kinds, since a range can hold weekly readings and no five-hour window (#680); `off` when windows
 * exist but none carries a reading time, so the view still says recording is off rather than nothing. With `SHOW_USAGE=false` it is always `usage-off`,
 * with that same latest time (`lastT` for an empty range), or null for none.
 */
export type RecordingNotice =
  | null
  | { kind: 'empty' }
  | { kind: 'before'; t: number; longer: boolean }
  | { kind: 'ends'; t: number }
  | { kind: 'off' }
  | { kind: 'usage-off'; t: number | null };

export function recordingNotice(resp: UsageHistoryResponse): RecordingNotice {
  const why = notRecording(resp);
  if (why === null) return null;
  const windows = [...resp.fiveHour, ...resp.weekly];
  const older = windows.length === 0 ? resp.lastT : undefined;
  const t = older ?? windows.reduce((last, win) => Math.max(last, win.lastT), 0);
  if (why === 'usage-off') return { kind: 'usage-off', t: t > 0 ? t : null };
  if (older !== undefined) {
    return { kind: 'before', t: older, longer: HISTORY_RANGES.some(r => r.days > resp.days && resp.nowT - r.days * DAY_MS <= older) };
  }
  if (windows.length === 0) return { kind: 'empty' };
  return t > 0 ? { kind: 'ends', t } : { kind: 'off' };
}

export interface WeekDay {
  /** Segment start: the row's `firstT`, or a local midnight. */
  fromT: number;
  /** Next local midnight, or the row's end. */
  toT: number;
  /** Reading held at `fromT`. */
  fromPct: number;
  /** Reading held at `toT`. */
  toPct: number;
  /**
   * Unrecorded ms between the last reading at or before `fromT` and `toT`, summed over the gaps the reading rose across (by at least {@link MIN_GAIN_PCT},
   * on a reading taken inside this day) — a gap it did not rise across is the server being off, not use that went unseen. 0 when under {@link OFF_MIN_MS}.
   */
  offMs: number;
}

export interface WeekRow {
  /** `<resetsAt>-<firstT>`, `unscoped` standing in for a missing `resetsAt`; the first reading keeps it unique when a counter reset splits one stamp into two windows. */
  key: string;
  /** `Date.parse(resetsAt)`; null when unscoped. */
  resetsAtMs: number | null;
  /** The previous weekly window's reset; null for the oldest window, an unscoped one, or a window opened by a mid-week counter reset (the previous reset is still ahead of it). Observed, never `resetsAt` minus 7 days. */
  startT: number | null;
  firstT: number;
  /** The window has not reset yet and no later window exists — only the newest row. */
  current: boolean;
  /** The first reading's pct — what the week had spent before this row's data; 0 when under {@link MIN_GAIN_PCT}. */
  prePct: number;
  /** Why the row opens part-filled: `range` when the range opened on it, `recording` when the first reading came late. */
  preCause: 'range' | 'recording';
  /** Chronological; days that gained under {@link MIN_GAIN_PCT} dropped. */
  days: WeekDay[];
  peakPct: number;
  /** 5-hour windows that reached 100% and opened inside this week. */
  limitHits: number;
}

/**
 * One row per weekly window, newest first, each filled day by day: a day runs from the row's first reading or a local midnight to the next midnight
 * or the row's end, holding each reading until the next. `offsetMinutes` is minutes east of UTC, held for the whole range — the convention of `localOffsetMinutes` in server/lib/usage-forecast.ts.
 */
export function weekRows(resp: UsageHistoryResponse, offsetMinutes: number): WeekRow[] {
  const offsetMs = offsetMinutes * MINUTE_MS;
  const sorted = [...resp.weekly].sort((a, b) => a.firstT - b.firstT);
  const resets = sorted.map(wk => (wk.resetsAt === null ? null : Date.parse(wk.resetsAt)));
  const rows = sorted.map((wk, i): WeekRow => {
    const resetsAtMs = resets[i];
    const prevReset = i > 0 ? resets[i - 1] : null;
    // A counter reset can split one window in two under the same stamp; the previous "reset" is then still ahead of this row's own first reading.
    const startT = prevReset !== null && prevReset <= wk.firstT ? prevReset : null;
    const next = sorted[i + 1];
    const points = wk.segments.flat();
    /** The last reading at or before `t`; the first when `t` precedes them all. */
    const lastPoint = (t: number): UsageHistoryPoint | undefined => {
      let hit = points[0];
      for (const p of points) { if (p.t > t) break; hit = p; }
      return hit;
    };
    const held = (t: number): number => lastPoint(t)?.pct ?? 0;
    const lastRead = (t: number): number => {
      const p = lastPoint(t);
      return p !== undefined && p.t <= t ? p.t : wk.firstT;
    };
    const end = Math.min(resetsAtMs ?? wk.lastT, resp.nowT);
    const bounds = [wk.firstT];
    for (let t = Math.floor((wk.firstT + offsetMs) / DAY_MS + 1) * DAY_MS - offsetMs; t < end; t += DAY_MS) {
      if (t > wk.firstT) bounds.push(t);
    }
    bounds.push(end);
    const days: WeekDay[] = [];
    for (let d = 0; d < bounds.length - 1; d++) {
      const fromT = bounds[d], toT = bounds[d + 1];
      const fromPct = held(fromT), toPct = held(toT);
      if (toPct - fromPct < MIN_GAIN_PCT) continue;
      const from = lastRead(fromT);
      const off = resp.gaps.reduce((sum, g) => {
        const overlap = Math.min(g.toT, toT) - Math.max(g.fromT, from);
        if (overlap <= 0) return sum;
        const after = points.find(pt => pt.t >= g.toT);
        return after !== undefined && after.t <= toT && after.pct - held(g.fromT) >= MIN_GAIN_PCT ? sum + overlap : sum;
      }, 0);
      days.push({ fromT, toT, fromPct, toPct, offMs: off >= OFF_MIN_MS ? off : 0 });
    }
    const first = held(wk.firstT);
    const limitHits = resp.fiveHour.filter(f =>
      f.peakPct >= 100 && f.firstT >= (startT ?? wk.firstT) && f.firstT < Math.min(resetsAtMs ?? wk.lastT, next?.firstT ?? Infinity)).length;
    return {
      key: `${wk.resetsAt ?? 'unscoped'}-${wk.firstT}`,
      resetsAtMs,
      startT,
      firstT: wk.firstT,
      current: next === undefined && resetsAtMs !== null && resetsAtMs > resp.nowT,
      prePct: first >= MIN_GAIN_PCT ? first : 0,
      preCause: wk.firstT - resp.sinceT <= 2 * resp.bucketMs ? 'range' : 'recording',
      days,
      peakPct: wk.peakPct,
      limitHits
    };
  });
  return rows.reverse();
}

const HOUR_MS = 3_600_000;

/** A percentage to one decimal, without the sign. */
export function fmtPct(pct: number): string {
  return `${Math.round(pct * 10) / 10}`;
}

/** `2h`, or `1.5d` from a day up; never under `1h`. */
function fmtDur(ms: number): string {
  return ms >= DAY_MS ? `${Math.round((ms / DAY_MS) * 10) / 10}d` : `${Math.max(1, Math.round(ms / HOUR_MS))}h`;
}

/**
 * A day segment's date or weekday, read in the same held offset `weekRows` placed its midnights with — the browser's own zone would label a midnight
 * from before a DST change a day early.
 */
export const fmtHeld = (ms: number, offsetMs: number, opts: Intl.DateTimeFormatOptions): string =>
  new Date(ms + offsetMs).toLocaleDateString(undefined, { ...opts, timeZone: 'UTC' });

/** A reading's wall-clock time, in the browser's zone. */
export const fmtClock = (ms: number): string => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** A week-fill day segment's tooltip: its held-offset date, `from HH:MM` on a mid-day start, the gain, and the not-recorded note for a day with a gap. */
export function dayTip(row: WeekRow, day: WeekDay, offsetMs: number): string {
  const gain = day.toPct - day.fromPct;
  // Only a row's first reading starts a day mid-day; a first day that was dropped for gaining too little leaves the next one at midnight, with no `from`.
  const from = row.prePct > 0 && day.fromT === row.firstT ? ` from ${fmtClock(day.fromT)}` : '';
  const off = day.offMs > 0 ? `\nincludes ${fmtDur(day.offMs)} not recorded — use from those hours lands here` : '';
  return `${fmtHeld(day.fromT, offsetMs, { weekday: 'short', day: 'numeric', month: 'short' })}${from}\n+${fmtPct(gain)}% of the week · ${fmtPct(day.toPct)}% by the end of the day${off}`;
}
