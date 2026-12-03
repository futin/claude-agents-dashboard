/**
 * The chat drawer's transcript scroll anchoring, apart from React so it can be node-tested. `ChatDrawer` keeps the refs and the DOM writes; this decides
 * what one render does to the scroll position:
 *
 * - **A filter change jumps to the live tail** and re-arms following: the whole list changed, so the old position means nothing.
 * - **A page prepended by "load older" keeps the reader's place**, by adding the height the page added — never yanking to the tail, even for a reader there.
 *   Only a first-message change while a "load older" is pending (`prependPending`) is a prepend: a re-tail — a reset transcript, or the 500-message cap
 *   (`chatPaging.ts`) — also changes the first message, and it replaced the list, so it lands at the tail and re-arms following.
 * - **Otherwise a reader at the tail stays at the tail** as new turns arrive, and a reader scrolled up is left where they are.
 * - **Only the reader stops following.** A scroll event away from the tail turns following off only when the position moved; one that lands after the box
 *   shrank under a reader who did not move (the phone band above the transcript growing as its cards answer) keeps them following, so the resize re-pin still runs (#695).
 */

/** Distance from the bottom (px) still counted as "following the tail". */
export const FOLLOW_SLACK = 40;

/** Whether the transcript is scrolled to (within `FOLLOW_SLACK` of) its bottom. */
export function atTail(scrollHeight: number, scrollTop: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight < FOLLOW_SLACK;
}

/**
 * Whether the reader still follows the tail after one scroll event. At the tail they do, whatever came before — scrolling back down re-arms. Away from it
 * they keep following only if they already were and `scrollTop` still sits at `lastTop`, the last position the drawer wrote or saw: the box or the content
 * changed under them, they did not scroll. Any move away from the tail, down included, is the reader's — the drawer's own writes are always recorded in
 * `lastTop`, and a box shrinking under the reader never moves `scrollTop`. Within 1px, since `.shell{zoom}` can make the position fractional.
 */
export function followsAfterScroll(input: {
  following: boolean;
  scrollTop: number;
  lastTop: number;
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  if (atTail(input.scrollHeight, input.scrollTop, input.clientHeight)) return true;
  return input.following && Math.abs(input.scrollTop - input.lastTop) < 1;
}

/**
 * What one render does: `tail` sets `scrollTop` to `scrollHeight` (and with `rearm`, marks the reader as following again), `shift` adds `by` to
 * `scrollTop`, `stay` leaves it. `prevFirst` and `first` are the first shown message's id before and after the render; a different one after a known one
 * on the same filter is a prepend when `prependPending` says a "load older" is out, and a replaced list otherwise.
 */
export type ScrollAnchor = { kind: 'tail'; rearm: boolean } | { kind: 'shift'; by: number } | { kind: 'stay' };

export function scrollAnchor(input: {
  modeChanged: boolean;
  prevFirst: string | null;
  first: string | null;
  atBottom: boolean;
  scrollHeight: number;
  preHeight: number;
  prependPending: boolean;
}): ScrollAnchor {
  if (input.modeChanged) return { kind: 'tail', rearm: true };
  if (input.prevFirst !== null && input.first !== input.prevFirst) {
    return input.prependPending ? { kind: 'shift', by: input.scrollHeight - input.preHeight } : { kind: 'tail', rearm: true };
  }
  return input.atBottom ? { kind: 'tail', rearm: false } : { kind: 'stay' };
}
