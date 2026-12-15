import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { createPollSeq, pollFetch } from '../lib/pollSeq';
import { acceptSpend } from '../lib/sessionSpend';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import { useSettings } from './useSettings';
import type { SessionSpend, SpendBatch } from '../../../shared/types';

/*
 * One spend poll for the whole page. Every mounted figure (a Sessions row, a tile, the drawer's card) subscribes its id here, and a single
 * `GET /api/spend?ids=…` per tick answers all of them: one per-row poll each held one of the browser's six connections per host, so with a full list
 * the sessions poll queued behind them (#826 → this). The store follows the `pollSeq` rule: a tick is skipped while the batch is out, and an id
 * subscribed meanwhile is fetched as soon as it settles.
 */

/** Mounted figures per id. */
const subs = new Map<string, number>();
/** Last good answer per id, kept past unmount so a view switch (List → Tiles) shows the figure at once; trimmed to {@link KEEP} unsubscribed ids. */
const values = new Map<string, SessionSpend>();
const listeners = new Set<() => void>();
const KEEP = 128;

let seq = createPollSeq();
let again = false;
let kickQueued = false;
let intervalMs = 3000;
let stop: (() => void) | null = null;

function notify(): void {
  for (const l of listeners) l();
}

async function poll(kicked = false): Promise<void> {
  const ids = [...subs.keys()];
  if (ids.length === 0) return;
  const n = seq.next(false);
  if (n === null) { if (kicked) again = true; return; } // a skipped timed tick waits for the next; a skipped kick runs once this settles
  let changed = false;
  try {
    const res = await pollFetch(`/api/spend?ids=${ids.map(encodeURIComponent).join(',')}`);
    // Settled on every path below: one that returned without settling would keep every later tick skipped.
    if (res.ok) {
      const data: SpendBatch = await res.json();
      if (seq.settle(n)) {
        for (const s of data.spends ?? []) {
          if (s.pending) continue; // still folding: keep what is shown, the next tick answers
          const prev = values.get(s.id) ?? null;
          const next = acceptSpend(prev, s);
          if (next && next !== prev) { values.set(s.id, next); changed = true; }
        }
      }
    } else {
      seq.settle(n);
    }
  } catch {
    seq.settle(n); // keep the last snapshot
  }
  if (changed) notify();
  if (again) { again = false; void poll(true); }
}

/** Fetch now for a newly mounted id, coalesced so a list mounting thirty rows in one commit sends one request. */
function kick(): void {
  if (kickQueued) return;
  kickQueued = true;
  queueMicrotask(() => { kickQueued = false; void poll(true); });
}

function restart(): void {
  stop?.();
  stop = startVisiblePoll({ ...documentVisibility(), poll: () => void poll(), intervalMs, pollOnStart: false });
}

function trim(): void {
  for (const id of values.keys()) {
    if (values.size <= KEEP) return;
    if (!subs.has(id)) values.delete(id);
  }
}

function subscribe(id: string, listener: () => void): () => void {
  listeners.add(listener);
  const count = subs.get(id) ?? 0;
  subs.set(id, count + 1);
  if (!stop) restart();
  if (count === 0) kick();
  return () => {
    listeners.delete(listener);
    const left = (subs.get(id) ?? 1) - 1;
    if (left > 0) { subs.set(id, left); return; }
    subs.delete(id);
    trim();
    if (subs.size === 0 && stop) { stop(); stop = null; }
  };
}

function setIntervalMs(ms: number): void {
  if (ms === intervalMs) return;
  intervalMs = ms;
  if (stop) restart();
}

/** Test seam: forget every subscription, value and in-flight mark, so one test's store cannot leak into the next. */
export function resetSpendStore(): void {
  stop?.();
  stop = null;
  subs.clear();
  values.clear();
  listeners.clear();
  seq = createPollSeq();
  again = false;
  kickQueued = false;
  intervalMs = 3000;
}

/**
 * The session's spend, polled on the Settings page's interval (3s by default) through the page's one batched spend poll. Null before the first good
 * answer, and while the server reports the fold still pending; a failed poll keeps the last good snapshot, so the figure never steps back.
 */
export function useSessionSpend(id: string): SessionSpend | null {
  const { settings: { refreshMs } } = useSettings();
  useEffect(() => setIntervalMs(refreshMs), [refreshMs]);
  const sub = useCallback((listener: () => void) => subscribe(id, listener), [id]);
  return useSyncExternalStore(sub, () => values.get(id) ?? null);
}
