import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { usePersistedState } from './usePersistedState';
import { createPollSeq, pollFetch } from '../lib/pollSeq';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import type { AccountsResponse } from '../../../shared/types';

/** The server reads each account's limits at most once a minute, so a faster poll would return the same numbers. */
export const ACCOUNTS_POLL_MS = 30_000;

export interface AccountsState {
  /** The last good answer; null before the first one, and outside the provider. */
  data: AccountsResponse | null;
  /** The first read has ended, well or not: from here on a null `data` means there is no list to wait for. True outside the provider, where none is read. */
  asked: boolean;
  /** Read again now, for a change this page did not make itself (a sign-in finishing in a browser). Skipped while a read is out: called on a timer, it would
   * otherwise turn away every answer slower than the timer. */
  reload(): void;
  /** Take the list a `POST /api/accounts/…` answered with, over any poll already out. */
  apply(next: AccountsResponse): void;
  /** The account picked in the header, null for all of them. As stored in this browser: read it through `pickedAccount`, which knows whether it is listed. */
  picked: string | null;
  pick(accountUuid: string | null): void;
}

const Ctx = createContext<AccountsState>({ data: null, asked: true, reload: () => {}, apply: () => {}, picked: null, pick: () => {} });

/** The one poll of `/api/accounts`, held by `App`: the badges, the start panel, *Continue* and the Settings card all read the same answer. */
export function AccountsProvider({ children }: { children?: ReactNode }) {
  const [data, setData] = useState<AccountsResponse | null>(null);
  const [asked, setAsked] = useState(false);
  const [picked, pick] = usePersistedState<string | null>('dashboard.account', null);
  const [seq] = useState(createPollSeq);
  const alive = useRef(true);

  const { poll, state } = useMemo(() => {
    const poll = async (): Promise<void> => {
      const n = seq.next(false);
      if (n === null) return;
      try {
        const res = await pollFetch('/api/accounts');
        const body = res.ok ? await res.json() as AccountsResponse : null;
        if (seq.settle(n) && alive.current && body) setData(body);
      } catch {
        seq.settle(n); // keep what is on screen
      }
      if (alive.current) setAsked(true);
    };
    const apply = (next: AccountsResponse): void => {
      const n = seq.next(true);
      if (n !== null) seq.settle(n);
      setData(next);
      setAsked(true);
    };
    return { poll, state: { reload: () => void poll(), apply } };
  }, [seq]);

  useEffect(() => {
    alive.current = true;
    const stop = startVisiblePoll({ ...documentVisibility(), poll: () => void poll(), intervalMs: ACCOUNTS_POLL_MS });
    return () => { alive.current = false; stop(); };
  }, [poll]);

  const value = useMemo<AccountsState>(() => ({ data, asked, ...state, picked, pick }), [data, asked, state, picked, pick]);
  return createElement(Ctx.Provider, { value }, children);
}

export function useAccounts(): AccountsState {
  return useContext(Ctx);
}
