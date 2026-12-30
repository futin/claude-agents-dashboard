import { useCallback, useEffect, useRef, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { postWrite } from '../lib/postWrite';
import { pinChange, pinWriteOutcome, settleReorder, type PinChange } from '../lib/pinWrite';
import { applyPinOrder } from '../lib/pins';
import { boundedFetch } from '../lib/pollSeq';
import type { PinOrderRequest, PinWriteRequest, PinsResponse } from '../../../shared/types';

export interface PinsControl {
  /** null until `GET /api/pins` answers, or if it never does. */
  pins: PinsResponse | null;
  /** The last read brought no list: an error status, a body without `pinned`, or no answer. Any list that arrives, also from a write, clears it. */
  failed: boolean;
  /** Read the list again; clears `failed` while it runs. */
  reload: () => void;
  /** The dirName whose pin/unpin is in flight, `'order'` while a reorder is, else null. Real dirNames start with `-`, so the two never collide. */
  busy: string | null;
  /**
   * Pin or unpin one project. Never throws. `text` is what to show inline, null when all went well: the server's own message, or a fixed one for a network
   * failure. A text does not mean the change was refused; `stands` says that. It stands with a text when it is not on disk, the rows then showing it, or when
   * the list could not be re-read, and then the rows lag until a reload.
   */
  setPin: (dirName: string, pinned: boolean) => Promise<PinChange>;
  /**
   * Save the whole pin list in a new order. The rows take that order at once, before the request, and roll back if it is refused; a write that saved but
   * could not re-read the list keeps them. Resolves with the text to show, null when the order is on disk. Never throws.
   */
  reorder: (order: string[]) => Promise<string | null>;
}

/**
 * Pinned projects (#161) over `GET/POST /api/pins` and `POST /api/pins/order`, for the launch sheet and
 * Management › Projects. Fetched once on mount and on `reload`, not polled — the pin list changes
 * only through this tab's own Pin/Unpin or reorder; another tab's change surfaces
 * as the reorder's 409. A successful POST answers with the fresh payload,
 * so no second request follows it. Same `dashboard.answerToken` Bearer pattern
 * as `useServerSettings`.
 */
export function usePins(): PinsControl {
  const [pins, setPins] = useState<PinsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [token] = useAnswerToken();

  // Only the newest read may land; an unmount retires it too.
  const readSeq = useRef(0);
  const reload = useCallback((): void => {
    const mine = ++readSeq.current;
    setFailed(false);
    boundedFetch('/api/pins')
      .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json() as Promise<PinsResponse>; })
      .then(body => {
        if (!Array.isArray(body?.pinned)) throw new Error('no pinned list');
        if (mine === readSeq.current) setPins(body);
      })
      .catch(() => { if (mine === readSeq.current) setFailed(true); }); // pins stay as they were; Projects offers a retry, the rest hide what needs them
  }, []);
  useEffect(() => {
    reload();
    return () => { readSeq.current++; };
  }, [reload]);

  const setPin = useCallback(async (dirName: string, pinned: boolean): Promise<PinChange> => {
    setBusy(dirName);
    try {
      const outcome = pinWriteOutcome(await postWrite('/api/pins', { token, body: { dirName, pinned } satisfies PinWriteRequest }));
      if (outcome.kind === 'fresh') {
        setPins(outcome.pins);
        setFailed(false);
      }
      return pinChange(outcome);
    } finally {
      setBusy(null);
    }
  }, [token]);

  const pinsRef = useRef(pins);
  pinsRef.current = pins;

  const reorder = useCallback(async (order: string[]): Promise<string | null> => {
    // Synchronous, before the first await: usePinReorder ends its drag right after calling this and relies on the rows already holding `order`.
    const before = pinsRef.current;
    setBusy('order');
    if (before) setPins({ ...before, pinned: applyPinOrder(before.pinned, order) });
    try {
      const outcome = pinWriteOutcome(await postWrite('/api/pins/order', { token, body: { order } satisfies PinOrderRequest }));
      const settled = await settleReorder(outcome, before, () => boundedFetch('/api/pins'));
      if ('pins' in settled) setPins(settled.pins ?? null);
      if (settled.pins) setFailed(false);
      return settled.text;
    } finally {
      setBusy(null);
    }
  }, [token]);

  return { pins, failed, reload, busy, setPin, reorder };
}
