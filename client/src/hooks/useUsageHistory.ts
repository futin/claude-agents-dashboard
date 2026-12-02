import { useEffect, useRef, useState } from 'react';

import type { UsageHistoryResponse } from '../../../shared/types';
import { boundedFetch } from '../lib/pollSeq';
import { historyOnFailure, usableHistory } from '../lib/usageBody';

/**
 * Recorded 5-hour and weekly utilization over the last `days` days.
 *
 * Unpolled like `useUsageRates`: fetched on mount and whenever `days` changes. A thrown fetch keeps the previous body only when it was fetched for the same
 * range (`historyOnFailure`) — the endpoint fails open, so a throw means the server is gone, which says nothing about the account; after a range change it
 * drops the old range's body so the error note shows. The per-effect `alive` guard stops a slow 90-day answer from overwriting a newer 7-day one.
 */

export interface UsageHistoryState {
  history: UsageHistoryResponse | null;
  loading: boolean;
  error: boolean;
}

export function useUsageHistory(days: number): UsageHistoryState {
  const [state, setState] = useState<UsageHistoryState>({ history: null, loading: true, error: false });
  /** The `days` the body on screen was requested for, so a failure after a range change cannot leave the old range showing. */
  const appliedDays = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    setState(prev => ({ ...prev, loading: true }));
    boundedFetch(`/api/usage/history?days=${days}`)
      .then(res => res.json() as Promise<UsageHistoryResponse>)
      .then(history => {
        // An `error: true` body is the route's fail-open catch, not "recording off" — it reads as could-not-be-read, like a thrown fetch.
        const ok = usableHistory(history);
        if (!alive) return;
        appliedDays.current = days;
        setState({ history: ok, loading: false, error: ok === null });
      })
      .catch(() => {
        if (alive) setState(prev => ({ history: historyOnFailure(prev.history, appliedDays.current, days), loading: false, error: true }));
      });
    return () => { alive = false; };
  }, [days]);

  return state;
}
