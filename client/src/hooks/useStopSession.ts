import { useCallback, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { postWrite } from '../lib/postWrite';
import { stopOutcome } from '../lib/stopControl';
import type { SessionStopRequest } from '../../../shared/types';

export interface StopControl {
  /**
   * `POST /api/sessions/:id/stop`. Resolves true when the server accepted the
   * stop (graceful or forced), false otherwise — never throws.
   */
  stop: (sessionId: string, force?: boolean) => Promise<boolean>;
  pending: boolean;
  /** A reason to show the user — the server's own message, or a network failure. Cleared on the next attempt. */
  error: string | null;
  /** Set when the server refused the token — same meaning as `useSpawn`'s flag. */
  needsToken: boolean;
}

/**
 * Stops a session this dashboard spawned, with the same Bearer-token pattern as
 * {@link useSpawn}: the page's one shared `useAnswerToken` copy, so a token saved
 * in any other panel is sent here without a remount, and a `403 → needsToken` branch.
 * What each reply does to the state is `stopOutcome` (`lib/stopControl.ts`).
 */
export function useStopSession(): StopControl {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false);
  const [token] = useAnswerToken();

  const stop = useCallback(async (sessionId: string, force = false): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError(null);
    try {
      const result = await postWrite(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { token, body: { force } satisfies SessionStopRequest });
      const out = stopOutcome(result);
      setError(out.error);
      if (out.needsToken !== undefined) setNeedsToken(out.needsToken);
      return out.stopped;
    } finally {
      setPending(false);
    }
  }, [pending, token]);

  return { stop, pending, error, needsToken };
}
