/** Counts event-loop turns from the call until `stop`: an immediate that re-queues itself runs once per turn. Always call `stop`, in a `finally`. */
export function countTurns(): { turns: () => number; stop: () => void } {
  let n = 0;
  let on = true;
  const tick = (): void => { if (!on) return; n++; setImmediate(tick); };
  setImmediate(tick);
  return { turns: () => n, stop: () => { on = false; } };
}

/**
 * The turns `fn` takes. To prove a yield per item, run it over items that are all cached already: a pass that opens a file waits for that open too, and then
 * counts turns with no yield in the code.
 */
export async function turnsDuring(fn: () => Promise<unknown>): Promise<number> {
  const clock = countTurns();
  try { await fn(); return clock.turns(); } finally { clock.stop(); }
}
