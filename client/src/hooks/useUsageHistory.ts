import { useEffect, useRef, useState } from 'react';

import type { UsageHistoryResponse } from '../../../shared/types';
import { boundedFetch } from '../lib/pollSeq';
import { historyOnFailure, usableHistory, usageUrl } from '../lib/usageBody';

/**
 * Recorded 5-hour and weekly utilization over the last `days` days, of `account` or, without one, of the default account.
 *
 * Unpolled like `useUsageRates`: fetched on mount and whenever `days` or `account` changes. A thrown fetch keeps the previous body only when it was fetched for the same
 * range (`historyOnFailure`) — the endpoint fails open, so a throw means the server is gone, which says nothing about the account; after a range change it
 * drops the old range's body so the error note shows. The per-effect `alive` guard stops a slow 90-day answer from overwriting a newer 7-day one.
 */

export interface UsageHistoryState {
  history: UsageHistoryResponse | null;
  loading: boolean;
  error: boolean;
}

export function useUsageHistory(days: number, account: string | null = null): UsageHistoryState {
  const [state, setState] = useState<UsageHistoryState>({ history: null, loading: true, error: false });
  /** What the body on screen was requested with, so a failure after a change of range or account cannot leave the old one showing. */
  const applied = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    const url = usageUrl('/api/usage/history', account, { days: String(days) });
    setState(prev => ({ ...prev, loading: true }));
    boundedFetch(url)
      .then(res => res.json() as Promise<UsageHistoryResponse>)
      .then(history => {
        // An `error: true` body is the route's fail-open catch, not "recording off" — it reads as could-not-be-read, like a thrown fetch.
        const ok = usableHistory(history);
        if (!alive) return;
        applied.current = url;
        setState({ history: ok, loading: false, error: ok === null });
      })
      .catch(() => {
        if (alive) setState(prev => ({ history: historyOnFailure(prev.history, applied.current, url), loading: false, error: true }));
      });
    return () => { alive = false; };
  }, [days, account]);

  return state;
}
