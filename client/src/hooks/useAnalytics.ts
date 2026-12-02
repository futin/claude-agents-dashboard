import { useCallback, useEffect, useState } from 'react';

import { boundedFetch } from '../lib/pollSeq';
import type { AnalyticsResponse } from '../../../shared/types';

/**
 * Analytics data hook. Like the configs hooks, it does NOT poll — the list is
 * driven by `/kaizen` (which changes rarely), so it's fetched on mount and on
 * manual refresh only.
 */
export interface AnalyticsState {
  data: AnalyticsResponse | null;
  loading: boolean;
  error: boolean;
}

/**
 * The state a settled fetch leaves. The server answers a failed listing with `{ reports: [], error: true }`; over a list already loaded that answer
 * keeps the old data and only raises `error`, so a failed ↻ never blanks reports still in memory (#519).
 */
export function settleAnalytics(prev: AnalyticsResponse | null, data: AnalyticsResponse): AnalyticsState {
  if (data.error === true) return { data: prev ?? data, loading: false, error: true };
  return { data, loading: false, error: false };
}

export function useAnalytics() {
  const [state, setState] = useState<AnalyticsState>({ data: null, loading: true, error: false });
  const [refreshKey, setRefreshKey] = useState(0);

  const refresh = useCallback(() => setRefreshKey(n => n + 1), []);

  useEffect(() => {
    let alive = true;
    setState(prev => ({ data: prev.data, loading: true, error: false }));
    boundedFetch('/api/analytics')
      .then(res => res.json() as Promise<AnalyticsResponse>)
      .then(data => {
        if (alive) setState(prev => settleAnalytics(prev.data, data));
      })
      .catch(() => {
        if (alive) setState(prev => ({ data: prev.data, loading: false, error: true }));
      });
    return () => { alive = false; };
  }, [refreshKey]);

  return { ...state, refresh };
}
