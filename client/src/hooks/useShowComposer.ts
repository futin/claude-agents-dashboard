import { useLayoutEffect, useState } from 'react';

/**
 * Takes the user to the composer a tap has just filled: the next-step choices, the suggested prompt and "do it here". The focus is in the tap itself, or a
 * phone opens no keyboard. The scroll waits for the re-render: what mounts above the composer with the same tap (the unsent note) pushes it down, out of
 * the pinned layer's view.
 */
export function useShowComposer(find: () => HTMLTextAreaElement | null | undefined): () => void {
  // A new object for every tap, so that one which changes no text scrolls too.
  const [shown, setShown] = useState<{ box: HTMLTextAreaElement } | null>(null);
  // The send row is the panel's last element, and what is typed stands right above it.
  useLayoutEffect(() => { shown?.box.parentElement?.lastElementChild?.scrollIntoView?.({ block: 'nearest' }); }, [shown]);
  return () => {
    const box = find();
    if (!box) return;
    box.focus();
    setShown({ box });
  };
}
