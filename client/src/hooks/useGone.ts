import { useCallback, useEffect, useRef } from 'react';

/**
 * Whether this component has left the screen, for code that goes on after an `await`. By then another overlay may be open in its place, and `onClose` and
 * the like act on whichever is open, not on the one that asked. `test/guards/late-close.test.ts` finds a component that calls one late without this.
 */
export function useGone(): () => boolean {
  const gone = useRef(false);
  // Set back in the effect too: StrictMode runs the cleanup once on a component that stays.
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  return useCallback(() => gone.current, []);
}
