import { useCallback, useEffect, useRef, useState } from 'react';

import type { RoutineRunsQuery, RoutineRunsResponse } from '../../../shared/types';
import { pollFetch } from '../lib/pollSeq';
import { createPollSeq, runsQueryString } from '../lib/routines';
import { useSettings } from './useSettings';

export interface RoutineRunsState {
  /**
   * The last good payload for the current filters; kept through a later failure, and null while a changed filter has no answer yet so a stale list never
   * shows under new ones. A changed `limit` keeps it until the new one lands: it is the same list, shorter or longer.
   */
  data: RoutineRunsResponse | null;
  error: boolean;
  refresh(): void;
}

/**
 * `GET /api/routines/runs` for the Runs screen, the Jobs band and a row's fold, polled like `useRoutines` (same gate: a tick is skipped while a fetch is
 * out, `refresh()` supersedes). `enabled: false` — the Jobs page is showing and nothing reads the list — stops the timer and hides the payload, so the server
 * does not fold the whole log every 3s for a screen nobody is on.
 */
export function useRoutineRuns(q: RoutineRunsQuery, enabled = true): RoutineRunsState {
  const { settings } = useSettings();
  const { refreshMs } = settings;
  const query = runsQueryString(q);
  // Keyed by the query it answers, so the render after a filter change already reads null instead of the old filter's list for one frame. Without `limit`, so
  // "Show 100 more" does not drop to the loading line and lose the scroll position.
  const key = runsQueryString({ ...q, limit: 0 });
  const [got, setGot] = useState<{ key: string; body: RoutineRunsResponse } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const pollRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const seq = createPollSeq();
    const poll = (force: boolean) => {
      const mine = seq.next(force);
      if (mine === null) return;
      pollFetch(`/api/routines/runs${query}`)
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<RoutineRunsResponse>;
        })
        .then(body => {
          if (!body || !Array.isArray(body.runs)) throw new Error('bad payload');
          if (alive && seq.settle(mine)) { setGot({ key, body }); setFailed(null); }
        })
        .catch(() => { if (alive && seq.settle(mine)) setFailed(key); });
    };
    const tick = () => { if (document.visibilityState === 'visible') poll(false); };
    pollRef.current = () => poll(true);
    poll(true);
    const timer = window.setInterval(tick, refreshMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      alive = false;
      pollRef.current = () => {};
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [query, key, refreshMs, enabled]);

  const refresh = useCallback(() => pollRef.current(), []);
  return { data: enabled && got?.key === key ? got.body : null, error: enabled && failed === key, refresh };
}
