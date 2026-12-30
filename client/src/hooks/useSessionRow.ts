import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import type { Session } from '../../../shared/types';
import { nextSessionRow } from '../lib/chatRow';
import { createLatest, createPollSeq, pollFetch } from '../lib/pollSeq';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import { useSettings } from './useSettings';

const url = (id: string): string => `/api/sessions/${encodeURIComponent(id)}/row`;

/**
 * Keeps a drawer's fetched session row live: while `id` is set, re-fetches its row every `refreshMs` and applies each answer through `nextSessionRow`,
 * so a turn ending reaches the drawer's Resume composer. A Stop control and a permission banner never show here: `serveSessionRow` builds the row without
 * `stopStates` or the permission waits. Same `pollSeq` rule as the other polls; a failed tick keeps the last row. Null `id` polls nothing. Shared by
 * Routines' `useSessionRow` and the Sessions drawer's fallback row (`liveFallbackId`). Scheduled by `startVisiblePoll` like the other drawer polls, so a
 * hidden tab stops it and a returning one polls at once; no poll on start, since both callers fetched the row themselves first.
 */
export function useLiveSessionRow(id: string | null, setRow: Dispatch<SetStateAction<Session | null>>): void {
  const { settings: { refreshMs } } = useSettings();

  useEffect(() => {
    if (!id) return;
    let alive = true;
    const seq = createPollSeq();
    const poll = () => {
      const mine = seq.next(false);
      if (mine === null) return;
      pollFetch(url(id))
        .then(async res => ({ ok: res.ok, body: await res.json().catch(() => null) as unknown }))
        .catch(() => ({ ok: false, body: null as unknown }))
        .then(({ ok, body }) => {
          if (alive && seq.settle(mine)) setRow(prev => nextSessionRow(prev, id, ok, body));
        });
    };
    const stop = startVisiblePoll({ ...documentVisibility(), poll, intervalMs: refreshMs, pollOnStart: false });
    return () => {
      alive = false;
      stop();
    };
  }, [id, refreshMs, setRow]);
}

/**
 * The session a Routines `session →` link opens in the ChatDrawer, kept live: `open` fetches its row once and resolves to a one-line failure for the
 * link to show in place (null on success), then `useLiveSessionRow` re-fetches it while the drawer is open. Only the newest `open` may set the row, and
 * `close` supersedes any still in flight (`createLatest`), so two quick clicks end on the second session and a close is never undone by a late answer; a
 * superseded `open` resolves to null, since the link that started it is no longer what the user is looking at.
 */
export function useSessionRow(): { row: Session | null; open(id: string): Promise<string | null>; close(): void } {
  const [row, setRow] = useState<Session | null>(null);
  const [latest] = useState(createLatest);

  const open = useCallback(async (next: string): Promise<string | null> => {
    const mine = latest.next();
    try {
      const res = await pollFetch(url(next));
      if (!latest.isLatest(mine)) return null;
      if (res.status === 404) return 'session transcript not found';
      if (!res.ok) return 'could not open the session';
      const body = await res.json() as Session;
      if (!latest.isLatest(mine)) return null;
      setRow(body);
      return null;
    } catch {
      return latest.isLatest(mine) ? 'could not open the session' : null;
    }
  }, [latest]);
  const close = useCallback(() => {
    latest.cancel();
    setRow(null);
  }, [latest]);

  useLiveSessionRow(row?.id ?? null, setRow);

  return { row, open, close };
}
