/**
 * The client's poll schedule: a forgotten or backgrounded tab must not cost the server a scan every 3s, so polls pause while the page is hidden. Kept apart
 * from React and the DOM so it can be node-tested with fake timers. Each poll hook hands it `documentVisibility()` and its own tick; a test hands it counters.
 *
 * - one poll on start, whatever the visibility (`pollOnStart`, default on): a tab opened in the background has data the moment it is first looked at
 * - a timer every `intervalMs` that runs only while the page is visible
 * - going visible polls at once and re-arms the timer, so a returning reader never looks at a stale board; going hidden drops the timer
 * - `whileHidden` keeps the plain interval: the timer runs whatever the visibility, and a visibility change neither polls nor re-arms (browser notifications
 *   ride the Sessions poll, `docs/subsystems/push-notify.md`)
 * - re-arming never stacks a second timer, and the returned stop function unsubscribes and drops the timer, so nothing fires after the hook unmounts
 *
 * The Git view's own 30s schedule (`gitPoll.ts`) follows the same visibility rules with schedule reporting on top; it is not built on this module.
 */

export interface VisiblePollDeps {
  /** One tick; the hook keeps its own skip-while-busy rules. */
  poll(): void;
  intervalMs: number;
  isVisible(): boolean;
  /** Subscribe to visibility changes; returns the unsubscribe. */
  onVisibilityChange(cb: () => void): () => void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  /** Poll once at start. Default `true`; a hook whose start is a fetch of its own passes `false`. */
  pollOnStart?: boolean;
  /** Keep the timer running while the page is hidden. Default `false`. */
  whileHidden?: boolean;
}

export function startVisiblePoll(d: VisiblePollDeps): () => void {
  let timer: unknown = null;
  const arm = () => {
    if (timer !== null) return;
    timer = d.setTimer(() => d.poll(), d.intervalMs);
  };
  const disarm = () => {
    if (timer === null) return;
    d.clearTimer(timer);
    timer = null;
  };

  if (d.pollOnStart ?? true) d.poll();
  if (d.whileHidden || d.isVisible()) arm();
  if (d.whileHidden) return disarm;
  const off = d.onVisibilityChange(() => {
    disarm();
    if (d.isVisible()) { d.poll(); arm(); }
  });
  return () => { off(); disarm(); };
}

/** The real `document` / `window` pieces, so a hook spreads one call into `startVisiblePoll`. */
export function documentVisibility(): Pick<VisiblePollDeps, 'isVisible' | 'onVisibilityChange' | 'setTimer' | 'clearTimer'> {
  return {
    isVisible: () => document.visibilityState === 'visible',
    onVisibilityChange: cb => {
      document.addEventListener('visibilitychange', cb);
      return () => document.removeEventListener('visibilitychange', cb);
    },
    setTimer: (fn, ms) => window.setInterval(fn, ms),
    clearTimer: id => window.clearInterval(id as number),
  };
}
