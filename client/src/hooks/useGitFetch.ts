import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchFailureOf, fetchStartBlocked } from '../lib/gitClock';
import type { FetchFailure } from '../lib/gitClock';
import type { WriteAccess } from '../../../shared/types';
import { useAnswerToken } from './useAnswerToken';
import { LONG_WRITE_TIMEOUT_MS, postWrite } from '../lib/postWrite';

export interface GitFetchControl {
  /** Fetch all now: `POST /api/git-fetch`. A no-op while this tab's own POST is out, while a token the server wants is not stored, on a read-only network, and after a token refusal (`fetchStartBlocked`). */
  start(): void;
  /** This tab's own POST is out; a fetch another tab or the timer started is the payload's `runningSinceMs`, not this. */
  pending: boolean;
  /** Why the last press launched nothing: the server refused the token, said this network is read-only, or the request failed any other way. Null after a success. */
  failure: FetchFailure | null;
  /** An Answer token is stored on this device (the `dashboard.answerToken` key `useSpawn` and `useRemoteAnswer` share). */
  tokenStored: boolean;
}

/**
 * Management › Git's Fetch all key (git-fetch spec §4). `onDone` is the stats poll, run after every answer — a refusal included, so the chip re-reads the
 * clock either way. The POST answers once the fetch has *finished* (the server awaits `fetchAll`), so the poll after it already sees the new refs.
 */
export function useGitFetch(tokenRequired: boolean | undefined, writeAccess: WriteAccess | undefined, onDone: () => void): GitFetchControl {
  const [token] = useAnswerToken();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  const pendingRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const tokenStored = token !== '';
  const nowRef = useRef({ token, writeAccess });
  nowRef.current = { token, writeAccess };

  // A refusal is about the token and the network the press was sent with; once either changes, nothing has been refused. It lives in this mount alone, so
  // opening the Git view anew forgets it too (#436).
  useEffect(() => setFailure(f => (f === 'refused' || f === 'read-only' ? null : f)), [token, writeAccess]);

  const start = useCallback((): void => {
    if (fetchStartBlocked({ pending: pendingRef.current, writeAccess, tokenRequired, tokenStored, failure })) return;
    pendingRef.current = true;
    setPending(true);
    postWrite('/api/git-fetch', { token, timeoutMs: LONG_WRITE_TIMEOUT_MS })
      .then(result => {
        const why = result.ok ? null : fetchFailureOf(result.status === 0 ? 'network' : result.status, result.body);
        // The same rule for a change made while the POST was out: a refusal of the old token must not block the new one. Health's first answer is no change.
        const changed = nowRef.current.token !== token || (writeAccess !== undefined && nowRef.current.writeAccess !== writeAccess);
        setFailure(changed && why !== 'failed' ? null : why);
      })
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
        onDoneRef.current();
      });
  }, [tokenRequired, writeAccess, tokenStored, token, failure]);

  return { start, pending, failure, tokenStored };
}
