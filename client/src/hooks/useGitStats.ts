import { useCallback, useEffect, useRef, useState } from 'react';

import type { GitStatsResponse } from '../../../shared/types';
import { createPollGate } from '../lib/gitClock';
import { gitStatsAnswer, gitStatsUrl, isGitStatsBody, startGitPoll } from '../lib/gitPoll';
import { pollFetch } from '../lib/pollSeq';

export interface GitStatsState {
  /** The last good payload; kept through a later failure (spec §6 copy table, last row). */
  data: GitStatsResponse | null;
  /** The latest fetch failed. With `data` null this is the page-level "Couldn't load"; with data, the chip's SYNC `failed`. */
  error: boolean;
  /** Client clock at the last good answer. */
  updatedAt: number | null;
  /** Poll now (the chip's Local sync key, and what a finished fetch or sync calls). Asked mid-poll, it queues exactly one more. */
  refresh(): void;
  /** Client clock of the next timed poll; null while the page is hidden (no timer) or before the first one is armed. */
  nextPollAtMs: number | null;
  /** A request is out. */
  polling: boolean;
  /** The client clock's lead over the server's at the last good answer (0 until one arrives); a server-stamped time plus this is that time on the client's clock. */
  skewMs: number;
}

/**
 * `GET /api/git-stats` for the Management › Git sub-view. Mounted only while that sub-view is, so switching to Projects or leaving the section stops it. The
 * schedule — on mount (the server's last read first, then a fresh one), every 30s while the page is visible, at once on becoming visible — is `startGitPoll`'s, tested apart from the DOM; the in-flight
 * bookkeeping is `createPollGate`'s: a poll asked for during another runs once after it, because the one in flight may predate what the caller just did.
 * `refresh()` polls ask for `fresh=1`; the timer's do not (`gitStatsUrl`).
 */
export function useGitStats(): GitStatsState {
  const [data, setData] = useState<GitStatsResponse | null>(null);
  const [error, setError] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [nextPollAtMs, setNextPollAtMs] = useState<number | null>(null);
  const [polling, setPolling] = useState(false);
  const [skewMs, setSkewMs] = useState(0);
  const pollRef = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    const gate = createPollGate();
    // The first poll takes the server's last read (`gitStatsUrl`), then polls again straight away for a fresh one (`gitStatsAnswer`).
    let first = true;
    // Set by `refresh()` and spent by the next poll that goes out — the queued one, when `refresh()` lands mid-poll.
    let wantFresh = false;
    const run = () => {
      setPolling(true);
      let followUp = false;
      const url = gitStatsUrl(first, wantFresh);
      first = false;
      wantFresh = false;
      pollFetch(url)
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<unknown>;
        })
        .then(body => {
          if (!isGitStatsBody(body)) throw new Error('bad payload');
          if (!alive) return;
          const answer = gitStatsAnswer(body, Date.now());
          setData(body);
          setError(false);
          followUp = answer.followUp;
          if (answer.stamp) {
            setUpdatedAt(answer.stamp.updatedAt);
            setSkewMs(answer.stamp.skewMs);
          }
        })
        .catch(() => { if (alive) setError(true); })
        .finally(() => {
          const again = gate.end();
          if (!alive) return;
          if (again) run();
          else if (followUp) request();
          else setPolling(false);
        });
    };
    const request = (fresh = false) => {
      if (fresh) wantFresh = true;
      if (gate.request() === 'run') run();
    };
    pollRef.current = () => request(true);
    const stop = startGitPoll({
      poll: () => request(),
      isVisible: () => document.visibilityState === 'visible',
      onVisibilityChange: cb => {
        document.addEventListener('visibilitychange', cb);
        return () => document.removeEventListener('visibilitychange', cb);
      },
      setTimer: (fn, ms) => window.setInterval(fn, ms),
      clearTimer: id => window.clearInterval(id as number),
      onSchedule: setNextPollAtMs,
    });
    return () => {
      alive = false;
      pollRef.current = () => {};
      stop();
    };
  }, []);

  const refresh = useCallback(() => pollRef.current(), []);
  return { data, error, updatedAt, refresh, nextPollAtMs, polling, skewMs };
}
