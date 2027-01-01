import { useCallback, useEffect, useRef, useState } from 'react';

import { useSettings } from './useSettings';
import { NAMED_CHAT_MS } from '../lib/chatRow';
import { createPollSeq, pollFetch } from '../lib/pollSeq';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import type { Session } from '../../../shared/types';

/** A chat asked for from another chat: waited for, or given up because nothing came. */
export interface SessionOpening {
  id: string;
  state: 'waiting' | 'none';
}

/**
 * The wait between a tap on a link to another session and that session's chat. The chat on screen, `shownId`, stays until the other one's row is there: a
 * session started a moment ago has no transcript yet, and closing this chat for it would leave the reader with nothing. The row is asked for at once, then
 * on every refresh, for {@link NAMED_CHAT_MS}. A change of `shownId` ends the wait, and so does `cancel`.
 *
 * `open`'s `mayLeave` is asked again when the row arrives: text typed meanwhile keeps this chat (#889), and the wait ends, since a switch at some later
 * moment would come out of nowhere.
 */
export function useSessionOpening(shownId: string | null, onRow: (row: Session) => void): {
  opening: SessionOpening | null;
  open(id: string, mayLeave: () => boolean): void;
  cancel(): void;
} {
  const [opening, setOpening] = useState<SessionOpening | null>(null);
  const { settings: { refreshMs } } = useSettings();
  const mayLeave = useRef<() => boolean>(() => true);
  const onRowRef = useRef(onRow);
  onRowRef.current = onRow;

  const cancel = useCallback(() => setOpening(null), []);
  const open = useCallback((id: string, may: () => boolean) => {
    mayLeave.current = may;
    setOpening({ id, state: 'waiting' });
  }, []);
  useEffect(() => cancel, [shownId, cancel]);

  const id = opening?.state === 'waiting' ? opening.id : null;
  // Apart from the poll below: a changed refresh rate restarts that one, and must not restart the two minutes.
  useEffect(() => {
    if (id === null) return;
    const timer = setTimeout(() => setOpening({ id, state: 'none' }), NAMED_CHAT_MS);
    return () => clearTimeout(timer);
  }, [id]);

  useEffect(() => {
    if (id === null) return;
    let alive = true;
    const seq = createPollSeq();
    const poll = async (): Promise<void> => {
      const mine = seq.next(false);
      if (mine === null) return;
      let row: Session | null = null;
      try {
        const res = await pollFetch(`/api/sessions/${encodeURIComponent(id)}/row`);
        if (res.ok) row = await res.json() as Session;
      } catch {
        // The next tick asks again, as after a 404.
      }
      if (!seq.settle(mine) || !alive || row?.id !== id) return;
      setOpening(null);
      if (mayLeave.current()) onRowRef.current(row);
    };
    const stop = startVisiblePoll({ ...documentVisibility(), poll: () => void poll(), intervalMs: refreshMs });
    return () => {
      alive = false;
      stop();
    };
  }, [id, refreshMs]);

  return { opening, open, cancel };
}
