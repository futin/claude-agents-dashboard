import { useEffect, useRef, useState } from 'react';

import { useBackClose } from './useBackClose';

const NEVER = (): boolean => false;

/**
 * The stray exits of an overlay, for as long as it is mounted: Escape, the browser's Back, and the scrim, whose click handler is what this returns. Each
 * asks `mustStay` at the moment of the gesture and does nothing while it says yes, so typed text survives a stray key, tap or swipe; a refused Back spent
 * the history entry, so it arms itself again. ✕ and Cancel are the overlay's own, because what they may drop differs. The one copy of the rule:
 * `test/guards/overlay-exit.test.ts` refuses a second. It refuses in silence, with no `window.confirm`: on a phone a dialog is worse than an overlay that
 * stays open.
 */
export function useOverlayExit(onClose: () => void, mustStay: () => boolean = NEVER): () => void {
  // The latest render's pair, so fresh closures from the caller re-run no effect.
  const latest = useRef({ onClose, mustStay });
  latest.current = { onClose, mustStay };
  const [rearm, setRearm] = useState(0);
  /** Closes unless the overlay must stay; says whether it did. */
  const [leave] = useState(() => (): boolean => {
    if (latest.current.mustStay()) return false;
    latest.current.onClose();
    return true;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') leave(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [leave]);

  useBackClose(() => { if (!leave()) setRearm(n => n + 1); }, rearm);

  return leave;
}
