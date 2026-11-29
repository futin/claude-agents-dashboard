/**
 * The chat drawer's transcript scroll anchoring, apart from React so it can be node-tested. `ChatDrawer` keeps the refs and the DOM writes; this decides
 * what one render does to the scroll position:
 *
 * - **A filter change jumps to the live tail** and re-arms following: the whole list changed, so the old position means nothing.
 * - **A page prepended by "load older" keeps the reader's place**, by adding the height the page added — never yanking to the tail, even for a reader there.
 * - **Otherwise a reader at the tail stays at the tail** as new turns arrive, and a reader scrolled up is left where they are.
 */

/** Distance from the bottom (px) still counted as "following the tail". */
export const FOLLOW_SLACK = 40;

/** Whether the transcript is scrolled to (within `FOLLOW_SLACK` of) its bottom. */
export function atTail(scrollHeight: number, scrollTop: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight < FOLLOW_SLACK;
}

/**
 * What one render does: `tail` sets `scrollTop` to `scrollHeight` (and with `rearm`, marks the reader as following again), `shift` adds `by` to
 * `scrollTop`, `stay` leaves it. `prevFirst` and `first` are the first shown message's id before and after the render; a different one after a known one
 * on the same filter is a prepend.
 */
export type ScrollAnchor = { kind: 'tail'; rearm: boolean } | { kind: 'shift'; by: number } | { kind: 'stay' };

export function scrollAnchor(input: {
  modeChanged: boolean;
  prevFirst: string | null;
  first: string | null;
  atBottom: boolean;
  scrollHeight: number;
  preHeight: number;
}): ScrollAnchor {
  if (input.modeChanged) return { kind: 'tail', rearm: true };
  if (input.prevFirst !== null && input.first !== input.prevFirst) return { kind: 'shift', by: input.scrollHeight - input.preHeight };
  return input.atBottom ? { kind: 'tail', rearm: false } : { kind: 'stay' };
}
