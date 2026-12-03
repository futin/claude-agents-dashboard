import { useEffect, useState } from 'react';

import { boundedFetch } from '../lib/pollSeq';
import type { HealthResponse } from '../../../shared/types';

/**
 * Is dictation available on the server?
 *
 * Fetched on mount and shared at module scope, not polled. Only a `true` answer is memoised: the server caches its probe's success for its
 * process lifetime, so a `true` cannot change without a restart. A `false` can — the server re-probes a failure at most once a minute, so a slow
 * cold start of the engine heals by itself — and so is dropped once read, and the next composer to mount asks again. Same read-then-share shape
 * as lib/deepLink.ts.
 *
 * A request that never arrived (dropped tailnet packet, phone walking out of range) says nothing about whether the engine exists, so it is not
 * remembered either — same "keep the last snapshot; the next tick retries" rule useRemoteAnswer.ts applies to its poll, just applied to a single
 * retry instead of an interval.
 */
let cached: Promise<boolean> | null = null;

export function readTranscribeAvailable(): Promise<boolean> {
  if (!cached) {
    const attempt = boundedFetch('/api/health')
      .then(res => {
        // A non-2xx with a parseable JSON body would otherwise resolve (not
        // reject) below as a `false` — indistinguishable from "no engine
        // installed". Throwing here routes it through the same `.catch`
        // eviction as a dropped request.
        if (!res.ok) throw new Error(`health check failed: ${res.status}`);
        return res.json();
      })
      .then((body: HealthResponse) => body?.transcribe === true);
    const settled: Promise<boolean> = attempt.then(
      available => {
        // Only `true` is final; a `false` is the server's answer for now, so the next call asks again.
        if (!available && cached === settled) cached = null;
        return available;
      },
      () => {
        // Nothing was learned — evict so the next call (next mount, or a later
        // tap) starts a fresh fetch instead of being stuck on this failure.
        if (cached === settled) cached = null;
        return false;
      }
    );
    cached = settled;
  }
  return cached;
}

/** Drop the memoised answer. Tests only. */
export function resetTranscribeCache(): void {
  cached = null;
}

export function useTranscribeAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    void readTranscribeAvailable().then(v => { if (live) setAvailable(v); });
    return () => { live = false; };
  }, []);
  return available;
}
