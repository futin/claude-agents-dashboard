import { useEffect, useState } from 'react';

import { boundedFetch } from '../lib/pollSeq';
import { usableProfile, usageUrl } from '../lib/usageBody';
import type { UsageProfileResponse } from '../../../shared/types';

/**
 * The learned duty-cycle profile behind the weekly forecast, of `account` or, without one, of the default account.
 *
 * One fetch per mount and account, unpolled — same reasoning as `useGuides`: a bucket's
 * weight only moves when its week folds, so this data changes on a *weekly*
 * cadence. A 3s poll would be absurd; reopening the tab is how you pick up a
 * newly folded week.
 */

export interface UsageProfileState {
  profile: UsageProfileResponse | null;
  loading: boolean;
  error: boolean;
}

export function useUsageProfile(account: string | null = null): UsageProfileState {
  const [state, setState] = useState<UsageProfileState>({
    profile: null,
    loading: true,
    error: false
  });

  useEffect(() => {
    let alive = true;
    boundedFetch(usageUrl('/api/usage/profile', account))
      .then(res => res.json() as Promise<UsageProfileResponse>)
      .then(profile => {
        // A short cell array would render a torn grid, and an `error: true` body is the route's fail-open catch: both read as an error rather than
        // as part of a week or as recording being off.
        const ok = usableProfile(profile);
        if (alive) setState({ profile: ok, loading: false, error: ok === null });
      })
      .catch(() => {
        if (alive) setState({ profile: null, loading: false, error: true });
      });
    return () => { alive = false; };
  }, [account]);

  return state;
}
