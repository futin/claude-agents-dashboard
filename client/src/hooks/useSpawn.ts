import { useCallback, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { postWrite } from '../lib/postWrite';
import { spawnOutcome, type SpawnOutcome } from '../lib/spawnResponse';
import type { SpawnRequest, SpawnResponse } from '../../../shared/types';

export interface SpawnControl {
  /**
   * POSTs `req` to `/api/spawn`. Resolves the server's answer on success — `{surface:'dashboard', sessionId}` for a headless launch, `{surface:'desktop'}`
   * (no id: the app mints its own) for one handed to the desktop app — and `null` otherwise. Never throws. Callers branch on `surface`.
   */
  launch: (req: SpawnRequest) => Promise<SpawnResponse | null>;
  /** `launch`, resolving the whole outcome: for a caller that must read a refusal after its component is gone, when the state below reaches nobody. */
  launchOutcome: (req: SpawnRequest) => Promise<SpawnOutcome>;
  pending: boolean;
  /** A reason to show the user — a validation error from the server, a network failure, or a 200 whose reply cannot be read. Cleared on the next attempt. */
  error: string | null;
  /** Set when the server refused the token — same meaning as useRemoteAnswer's flag. */
  needsToken: boolean;
  /** Set when the server says this network is read-only; `error` then carries `READ_ONLY_TEXT`. */
  readOnly: boolean;
  /**
   * Saves a freshly-entered token into the page's one shared copy (`useAnswerToken`), so a retry right after saving actually sends it, and so does every
   * other hook mounted beside this one.
   */
  setToken: (t: string) => void;
  /** Drops the shown `error` — for a caller whose own state change makes it stale (the launch form flipping its target). */
  clearError: () => void;
}

/**
 * Starts a session — headless `claude -p`, or in the desktop app when `req.surface` says so: `POST /api/spawn`, with the same
 * Bearer-token pattern as `useRemoteAnswer`'s `toggle` — the shared `useAnswerToken`
 * copy, and a `403 → needsToken` branch. Unlike `toggle`, a failed
 * launch has a reason worth showing (unknown project, empty prompt, spawn
 * unavailable, …), so every other non-2xx status feeds `error` from the
 * server's JSON body instead of being silently ignored.
 */
export function useSpawn(): SpawnControl {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [token, setToken] = useAnswerToken();

  const launchOutcome = useCallback(async (req: SpawnRequest): Promise<SpawnOutcome> => {
    if (pending) return { response: null, error: null };
    setPending(true);
    setError(null);
    try {
      const outcome = spawnOutcome(await postWrite('/api/spawn', { token, body: req }));
      setError(outcome.error);
      if (outcome.needsToken !== undefined) setNeedsToken(outcome.needsToken);
      if (outcome.readOnly !== undefined) setReadOnly(outcome.readOnly);
      return outcome;
    } finally {
      setPending(false);
    }
  }, [pending, token]);
  const launch = useCallback(async (req: SpawnRequest) => (await launchOutcome(req)).response, [launchOutcome]);

  const clearError = useCallback(() => setError(null), []);

  return { launch, launchOutcome, pending, error, needsToken, readOnly, setToken, clearError };
}
