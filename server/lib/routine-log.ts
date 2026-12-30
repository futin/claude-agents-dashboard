/**
 * routine-log.ts — folds the run wrapper's JSONL log (`~/.claude/routines/runs/*.jsonl`) into runs, then into stats and push copy.
 * The producer is `plugin/lib/run-routine.mjs`; the record kinds and what `lost` means are in
 * docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md §The run log.
 *
 * The reader is incremental: per file it keeps the inode and the byte offset of the last complete line it folded, and a poll reads only what was
 * appended. Folding is keyed by run id (and step index), so reading a record twice changes nothing — which is what lets a renamed or re-read file be
 * absorbed without bookkeeping. `lost` is derived at `read()` time from the injected liveness check, never stored — but the check's answer is memoised per
 * run (spec 2026-11-14-poll-path-probes A4), so a poll does not fork a `ps` per unfinished run. A dead answer is confirmed by a re-read: the wrapper appends
 * `end` before it exits, so a read that saw a pid die syncs once more, and an `end` that landed after the first sync turns the run `ok`/`failed`, not `lost`.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { RoutineRun, RoutineStats, RoutineStep } from '../../shared/types.js';
import { foldLines } from './jsonl-tail.js';
import { scrubSecretText } from './redact.js';

/** The longest step tail kept, in characters: a row draws one ellipsized line of it. */
const TAIL_MAX = 500;
/** The wrapper's own `TAIL_MAX_CHARS`: a logged tail this long may start in the middle of a line. `routine-log.test.ts` holds the two together. */
const WRAPPER_TAIL_MAX = 8192;
const AGE_SLACK_MS = 5 * 60_000;
const WATCH_DEBOUNCE_MS = 100;
const OUTCOMES = new Set(['ok', 'failed', 'skipped', 'timeout', 'stopped']);

/** How long a `true` or `null` liveness answer is reused; `false` is final, since a wrapper that is gone does not come back under that run id. */
export const LIVENESS_TTL_MS = 10_000;

/**
 * How many days of runs the reader keeps: twice the widest stats window, since `computeStats`'s `prev` reads the window before it, plus one
 * (spec 2026-11-14-poll-path-probes A6). A rotated archive stamped before it is not read, and the owner deletes it (`pruneArchives`).
 */
export const RUN_RETAIN_DAYS = 181;

const ARCHIVE = /^[^.]+\.(\d{8})(?:\.\d+)?\.jsonl$/;

/** The local midnight `RUN_RETAIN_DAYS` days before `now`. */
function retainCutoff(now: number): Date {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - RUN_RETAIN_DAYS);
}

type Rec = Record<string, unknown>;

interface Fold {
  start: Rec | null;
  steps: Map<number, RoutineStep>;
  end: Rec | null;
}

interface FileState {
  ino: number;
  offset: number;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Text a routine printed or a job file holds, as every reader of the fold gets it: secrets redacted here, once, while the log on disk keeps them (#1009). */
function said(v: unknown): string | null {
  const text = str(v);
  return text === null ? null : scrubSecretText(text);
}

/**
 * The one line of a step's tail that any screen draws: the last non-blank one with its secrets redacted, or null. Cut here, so no route sends the rest on every
 * poll. Redacted whole before the cut, so a quoted secret that spans lines is seen whole. A line that the wrapper cut lost its start, and a secret at the cut
 * may have lost the name that marks it, so of such a line the end is shown and not the start (#1009).
 */
function saidTail(tail: unknown): string | null {
  const raw = str(tail);
  const line = said(raw)?.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? null;
  const cut = raw !== null && raw.length >= WRAPPER_TAIL_MAX && !raw.trimEnd().includes('\n');
  return line && (cut ? line.slice(-TAIL_MAX) : line.slice(0, TAIL_MAX));
}

/** `<machine>.jsonl` and `<machine>.<yyyymmdd>[.<n>].jsonl` both belong to `<machine>`. */
function machineOf(file: string): string {
  return file.split('.')[0];
}

function emptyStep(index: number, at: string): RoutineStep {
  return {
    index, repo: null, cwd: null, startedAt: at, endedAt: null, outcome: null, ms: null, exit: null, why: null, tail: null,
    costUsd: null, tokensIn: null, tokensOut: null, turns: null, model: null, sessionId: null,
  };
}

export function createLogReader(
  dir: string,
  liveness: (pid: number, job: string) => boolean | null,
  timeoutMsFor: (job: string) => number,
  now: () => number = Date.now,
): { read(): RoutineRun[]; watch(onChange: () => void): () => void } {
  let folds = new Map<string, Fold>();
  let refusals = new Map<string, RoutineRun>();
  let files = new Map<string, FileState>();
  const live = new Map<string, { alive: boolean | null; at: number }>();
  // Built runs of finished folds, reused until a record for that run arrives; unfinished runs are built on every read, since their state is a live probe.
  const built = new Map<string, RoutineRun>();
  // The run ids in display order, and whether a record, a rebuild or a prune may have changed the set since it was sorted.
  let order: string[] = [];
  let dirty = true;
  // Set when this read got a fresh (not memoised) `false` from `liveness`: that run's `end`, if the wrapper wrote one, may have landed after the sync.
  let sawDeath = false;

  const aliveOf = (id: string, pid: number, job: string): boolean | null => {
    const memo = live.get(id);
    const t = now();
    if (memo && (memo.alive === false || t - memo.at < LIVENESS_TTL_MS)) return memo.alive;
    const alive = liveness(pid, job);
    if (alive === false) sawDeath = true;
    live.set(id, { alive, at: t });
    return alive;
  };

  const foldOf = (id: string): Fold => {
    let f = folds.get(id);
    if (!f) folds.set(id, (f = { start: null, steps: new Map(), end: null }));
    return f;
  };

  function apply(rec: Rec, machine: string): void {
    const kind = rec.kind;
    if (kind === 'refused') {
      const job = str(rec.job);
      const at = str(rec.at);
      const why = said(rec.why);
      // A refusal because a live wrapper holds the lock is the lock working, not a run that failed to happen.
      if (!job || !at || !why || why === 'running') return;
      const id = `refused-${machine}-${job}-${Date.parse(at)}`;
      dirty = true;
      refusals.set(id, {
        id, job, machine, trigger: rec.trigger === 'manual' ? 'manual' : 'schedule', startedAt: at, endedAt: at, ms: null, late: false, state: 'refused',
        ok: 0, failed: 0, skipped: 0, total: 0, stopped: false, error: null, why, steps: [],
      });
      return;
    }
    const id = str(rec.run);
    if (!id) return;
    built.delete(id);
    dirty = true;
    const f = foldOf(id);
    if (kind === 'start') f.start = rec;
    else if (kind === 'end') { f.end = rec; live.delete(id); }
    else if (kind === 'step-start' || kind === 'step-end') {
      const index = num(rec.step);
      const at = str(rec.at);
      if (index === null || !at) return;
      let s = f.steps.get(index);
      if (!s) f.steps.set(index, (s = emptyStep(index, at)));
      if (kind === 'step-start') {
        s.startedAt = at;
        s.repo = str(rec.repo);
        s.cwd = str(rec.cwd);
        s.sessionId = str(rec.session);
        return;
      }
      s.endedAt = at;
      s.ms = num(rec.ms);
      s.exit = num(rec.exit);
      s.why = said(rec.why);
      s.tail = saidTail(rec.tail);
      s.costUsd = num(rec.cost);
      s.tokensIn = num(rec.tokensIn);
      s.tokensOut = num(rec.tokensOut);
      s.turns = num(rec.turns);
      s.model = str(rec.model);
      // An outcome the fold does not know must not read as in flight.
      s.outcome = OUTCOMES.has(rec.outcome as string) ? (rec.outcome as RoutineStep['outcome']) : 'failed';
    }
  }

  /** Complete lines from `offset` on (`jsonl-tail.ts`'s `foldLines`); a torn last line stays unread until its newline arrives. Returns the new offset. */
  function readFrom(file: string, offset: number, size: number): number {
    if (size <= offset) return offset;
    const cursor = { offset };
    const machine = machineOf(file);
    const fd = fs.openSync(path.join(dir, file), 'r');
    try {
      foldLines(fd, cursor, size, buf => {
        if (buf.length === 0) return;
        let rec: unknown;
        try { rec = JSON.parse(buf.toString('utf8')); } catch { return; }
        if (rec && typeof rec === 'object' && !Array.isArray(rec)) apply(rec as Rec, machine);
      });
    } finally {
      fs.closeSync(fd);
    }
    return cursor.offset;
  }

  function sync(): void {
    let names: string[];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort(); } catch { names = []; }
    const current = new Map<string, fs.Stats>();
    for (const n of names) {
      try {
        const st = fs.statSync(path.join(dir, n));
        if (st.isFile()) current.set(n, st);
      } catch { /* vanished between readdir and stat */ }
    }
    const byIno = new Map<number, string>();
    for (const [n, st] of current) byIno.set(st.ino, n);

    // A file whose inode shows up under another name was renamed (rotation) and keeps its offset; one that is gone, or shrank in place, may have
    // taken records with it, and the only honest fold is a rebuild.
    // An archive past retention that is gone was pruned: every record in it predates the cutoff, which `prune` already forgets, so it is simply dropped.
    const oldest = ymd(retainCutoff(now()));
    let rebuild = false;
    const next = new Map<string, FileState>();
    for (const [n, state] of files) {
      const st = current.get(n);
      if (st && st.ino === state.ino) {
        if (st.size < state.offset) rebuild = true;
        next.set(n, state);
        continue;
      }
      const moved = byIno.get(state.ino);
      if (moved !== undefined && !next.has(moved)) next.set(moved, state);
      else if (!st && pastRetention(n, oldest)) continue;
      else rebuild = true;
    }
    if (rebuild) {
      folds = new Map();
      refusals = new Map();
      built.clear();
      dirty = true;
      next.clear();
    }
    // An archive whose stamp is past retention is not read — unless it is tracked already: dropping a tracked file would read as "vanished" and rebuild.
    for (const [n, st] of current) {
      if (pastRetention(n, oldest) && !next.has(n)) continue;
      const state = next.get(n) ?? { ino: st.ino, offset: 0 };
      if (state.ino !== st.ino) { state.ino = st.ino; state.offset = 0; }
      try { state.offset = readFrom(n, state.offset, st.size); } catch { /* unreadable this poll; retried the next */ }
      next.set(n, state);
    }
    files = next;
  }

  /**
   * Forget runs that started before the retention cutoff, so the fold does not grow for ever — except each job's newest run that is not running, which
   * is what `GET /api/routines` shows as its `last` (spec 2026-11-14-poll-path-probes A7). `runs` is newest first; the kept ones come back in that order.
   */
  function prune(runs: RoutineRun[]): RoutineRun[] {
    const cutoff = retainCutoff(now()).getTime();
    const hasLast = new Set<string>();
    const kept: RoutineRun[] = [];
    for (const r of runs) {
      if (r.state !== 'running' && !hasLast.has(r.job)) {
        hasLast.add(r.job);
        kept.push(r);
      } else if (Date.parse(r.startedAt) < cutoff) {
        folds.delete(r.id);
        refusals.delete(r.id);
        built.delete(r.id);
        live.delete(r.id);
      } else kept.push(r);
    }
    return kept;
  }

  function build(id: string, f: Fold): RoutineRun | null {
    const start = f.start;
    if (!start) return null;
    const job = str(start.job);
    const startedAt = str(start.at);
    if (!job || !startedAt) return null;
    const steps = [...f.steps.values()].sort((a, b) => a.index - b.index);
    const total = num(start.steps) ?? steps.length;
    const end = f.end;
    let ok = 0, failed = 0, skipped = 0;
    if (end) {
      ok = num(end.ok) ?? 0;
      failed = num(end.failed) ?? 0;
      skipped = num(end.skipped) ?? 0;
    } else {
      for (const s of steps) {
        if (s.outcome === 'ok') ok++;
        else if (s.outcome === 'skipped') skipped++;
        else if (s.outcome !== null) failed++;
      }
    }
    const error = end ? said(end.error) : null;
    let state: RoutineRun['state'];
    let why: string | null = null;
    if (end) {
      state = failed > 0 || error ? 'failed' : 'ok';
    } else {
      const pid = num(start.pid);
      const alive = pid === null ? null : aliveOf(id, pid, job);
      if (alive === true) state = 'running';
      else if (alive === false) { state = 'lost'; why = 'wrapper not running'; }
      else if (now() - Date.parse(startedAt) > timeoutMsFor(job) * Math.max(total, 1) + AGE_SLACK_MS) { state = 'lost'; why = 'no end record past its timeout'; }
      else state = 'running';
    }
    return {
      id, job, machine: str(start.machine) ?? '', trigger: start.trigger === 'manual' ? 'manual' : 'schedule', startedAt,
      endedAt: end ? str(end.at) : null, ms: end ? num(end.ms) : null, late: start.late === true, state, ok, failed, skipped, total,
      stopped: end?.stopped === true, error, why, steps,
    };
  }

  /** The runs in display order, newest first: the whole set re-sorted when a record, rebuild or prune may have changed it, else the kept order rebuilt. */
  function collect(): RoutineRun[] {
    const runOf = (id: string): RoutineRun | null => {
      const refusal = refusals.get(id);
      if (refusal) return refusal;
      const cached = built.get(id);
      if (cached) return cached;
      const f = folds.get(id);
      const r = f ? build(id, f) : null;
      if (r && f?.end) built.set(id, r);
      return r;
    };
    let runs: RoutineRun[];
    if (dirty) {
      runs = [...refusals.values()];
      for (const id of folds.keys()) {
        const r = runOf(id);
        if (r) runs.push(r);
      }
      // ISO timestamps from toISOString() are UTC and fixed-width, so string order is time order. A state change never moves a run, so only a
      // change to the set re-sorts.
      runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : a.id < b.id ? -1 : 1));
      runs = prune(runs);
      order = runs.map((r) => r.id);
      dirty = false;
    } else {
      runs = order.map(runOf).filter((r): r is RoutineRun => r !== null);
      const kept = prune(runs);
      if (kept.length !== runs.length) { runs = kept; order = runs.map((r) => r.id); }
    }
    return runs;
  }

  return {
    read() {
      sync();
      sawDeath = false;
      let runs = collect();
      // At most one extra sync per read, and only on a read that saw a run die (spec 2026-11-14-poll-path-probes keeps the poll path cheap).
      if (sawDeath) {
        sawDeath = false;
        sync();
        if (dirty) runs = collect();
      }
      return runs;
    },

    watch(onChange) {
      let timer: NodeJS.Timeout | null = null;
      let watcher: fs.FSWatcher | null = null;
      try {
        watcher = fs.watch(dir, { persistent: false }, () => {
          // One append is often two events (create + change); the poll and the start-up read cover a watcher that never arms.
          if (timer) return;
          timer = setTimeout(() => { timer = null; onChange(); }, WATCH_DEBOUNCE_MS);
          timer.unref();
        });
        watcher.on('error', () => { /* the folder went away; the next poll reads whatever is there */ });
      } catch { /* no runs/ folder yet */ }
      return () => {
        if (timer) clearTimeout(timer);
        timer = null;
        watcher?.close();
      };
    },
  };
}

/** A rotated archive stamped before `oldest` (a `ymd`): rotation renames a live file, so every record in it predates its stamp. */
function pastRetention(file: string, oldest: string): boolean {
  const stamp = ARCHIVE.exec(file)?.[1];
  return stamp !== undefined && stamp < oldest;
}

function ymd(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** Rename every `<machine>.jsonl` over `limitBytes` to `<machine>.<yyyymmdd>.jsonl`, never over an earlier rotation the same day. Owner only. */
export function rotateIfLarge(dir: string, limitBytes = 20 * 1024 * 1024): string[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const stamp = ymd(new Date());
  const moved: string[] = [];
  for (const n of names) {
    const m = /^([^.]+)\.jsonl$/.exec(n);
    if (!m) continue;
    try {
      if (fs.statSync(path.join(dir, n)).size <= limitBytes) continue;
      let target = `${m[1]}.${stamp}.jsonl`;
      for (let i = 2; fs.existsSync(path.join(dir, target)); i++) target = `${m[1]}.${stamp}.${i}.jsonl`;
      fs.renameSync(path.join(dir, n), path.join(dir, target));
      moved.push(target);
    } catch { /* raced with another rotation or a deletion; the next pass looks again */ }
  }
  return moved;
}

/** Delete every rotated archive stamped before the retention cutoff, which the reader no longer reads. Owner only. Returns the names deleted. */
export function pruneArchives(dir: string, now: () => number = Date.now): string[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const oldest = ymd(retainCutoff(now()));
  const gone: string[] = [];
  for (const n of names) {
    if (!pastRetention(n, oldest)) continue;
    try {
      fs.unlinkSync(path.join(dir, n));
      gone.push(n);
    } catch { /* raced with another prune; the next pass looks again */ }
  }
  return gone;
}

function localDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Totals over `days` whole local days ending today (the last entry of `byDay`), and `prev` for the same number of days just before. Built from calendar
 * arithmetic rather than 24 h multiples so a DST change cannot shift a run into the neighbouring day. Refusals are not runs.
 */
export function computeStats(runs: RoutineRun[], days: 7 | 30 | 90, now: Date): RoutineStats {
  const dayStart = (offset: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const from = dayStart(-(days - 1)).getTime();
  const to = dayStart(1).getTime();
  const prevFrom = dayStart(-(2 * days - 1)).getTime();

  const byDay = new Map<string, { day: string; ok: number; failed: number }>();
  for (let i = days - 1; i >= 0; i--) {
    const day = localDay(dayStart(-i));
    byDay.set(day, { day, ok: 0, failed: 0 });
  }
  const byJob = new Map<string, RoutineStats['byJob'][number]>();
  const durations: number[] = [];
  const stats: RoutineStats = {
    runs: 0, ok: 0, failed: 0, lost: 0, costUsd: 0, tokensIn: 0, tokensOut: 0, wallMs: 0, medianMs: null, byDay: [...byDay.values()], byJob: [],
    prev: { costUsd: 0, runs: 0 },
  };

  for (const r of runs) {
    if (r.state === 'refused') continue;
    const t = Date.parse(r.startedAt);
    if (!Number.isFinite(t)) continue;
    const cost = r.steps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
    if (t >= prevFrom && t < from) {
      stats.prev.runs++;
      stats.prev.costUsd += cost;
      continue;
    }
    if (t < from || t >= to) continue;
    stats.runs++;
    stats.costUsd += cost;
    let job = byJob.get(r.job);
    if (!job) byJob.set(r.job, (job = { job: r.job, failed: 0, tokens: 0, ms: 0 }));
    for (const s of r.steps) {
      stats.tokensIn += s.tokensIn ?? 0;
      stats.tokensOut += s.tokensOut ?? 0;
      job.tokens += (s.tokensIn ?? 0) + (s.tokensOut ?? 0);
    }
    stats.wallMs += r.ms ?? 0;
    job.ms += r.ms ?? 0;
    if (r.ms !== null) durations.push(r.ms);
    if (r.state === 'failed' || r.state === 'lost') job.failed++;
    const bucket = byDay.get(localDay(new Date(t)));
    if (r.state === 'ok') { stats.ok++; if (bucket) bucket.ok++; }
    else if (r.state === 'failed') { stats.failed++; if (bucket) bucket.failed++; }
    else if (r.state === 'lost') { stats.lost++; if (bucket) bucket.failed++; }
  }
  stats.byJob = [...byJob.values()];
  stats.medianMs = median(durations);
  return stats;
}

function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The runs that earn a push, with the spec's copy (§Notifications). Dedupe against runs already pushed is the caller's: this only says what qualifies. */
export function pushableEvents(runs: RoutineRun[]): Array<{ run: RoutineRun; title: string; body: string }> {
  const out: Array<{ run: RoutineRun; title: string; body: string }> = [];
  for (const run of runs) {
    if (run.state === 'lost') {
      out.push({ run, title: `${run.job} · lost`, body: `started ${clock(run.startedAt)}, no end record · machine slept?` });
    } else if (run.state === 'refused') {
      out.push({ run, title: `${run.job} · not run`, body: run.why ?? '' });
    } else if (run.state === 'failed') {
      if (run.error) {
        out.push({ run, title: `${run.job} · failed before start`, body: run.error });
        continue;
      }
      const first = run.steps.find((s) => s.outcome !== null && s.outcome !== 'ok' && s.outcome !== 'skipped');
      out.push({ run, title: `${run.job} · ${run.failed} of ${run.total} failed`, body: first?.why ?? first?.outcome ?? '' });
    }
  }
  return out;
}
