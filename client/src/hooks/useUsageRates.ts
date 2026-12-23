import { useEffect, useState } from 'react';

import { boundedFetch } from '../lib/pollSeq';
import { usableRates, usageUrl } from '../lib/usageBody';
import type { UsageRatesResponse } from '../../../shared/types';

/**
 * What a percent of the 5-hour window costs in tokens, per model, on `account` or, without one, on the default account.
 *
 * One fetch per mount and account, unpolled, like `useUsageProfile` — the baseline is 14
 * days, so nothing here moves within a session. A failed one leaves nothing on screen: what was there belongs to another account.
 */

export interface UsageRatesState {
  rates: UsageRatesResponse | null;
  loading: boolean;
  error: boolean;
}

export function useUsageRates(account: string | null = null): UsageRatesState {
  const [state, setState] = useState<UsageRatesState>({
    rates: null,
    loading: true,
    error: false
  });

  useEffect(() => {
    let alive = true;
    boundedFetch(usageUrl('/api/usage/rates', account))
      .then(res => res.json() as Promise<UsageRatesResponse>)
      .then(rates => {
        // An `error: true` body is the route's fail-open catch, not "recording off" — it reads as could-not-be-read, like a thrown fetch.
        const ok = usableRates(rates);
        if (alive) setState({ rates: ok, loading: false, error: ok === null });
      })
      .catch(() => {
        if (alive) setState({ rates: null, loading: false, error: true });
      });
    return () => { alive = false; };
  }, [account]);

  return state;
}
