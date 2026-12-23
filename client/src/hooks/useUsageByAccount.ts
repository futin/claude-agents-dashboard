import { useEffect, useState } from 'react';

import type { AccountTokensResponse } from '../../../shared/types';
import { boundedFetch } from '../lib/pollSeq';
import { usableAccountTokens } from '../lib/usageBody';

export interface UsageByAccountState { tokens: AccountTokensResponse | null; loading: boolean; error: boolean }

/** Each account's tokens of the last 7 days. One fetch per mount, unpolled: a total over a week does not move while it is looked at. */
export function useUsageByAccount(): UsageByAccountState {
  const [state, setState] = useState<UsageByAccountState>({ tokens: null, loading: true, error: false });

  useEffect(() => {
    let alive = true;
    boundedFetch('/api/usage/accounts')
      .then(res => res.json() as Promise<AccountTokensResponse>)
      .catch(() => null)
      .then(body => {
        const tokens = usableAccountTokens(body);
        if (alive) setState({ tokens, loading: false, error: tokens === null });
      });
    return () => { alive = false; };
  }, []);

  return state;
}
