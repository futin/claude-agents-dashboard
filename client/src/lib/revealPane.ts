/**
 * revealPane.ts — on a narrow window the detail pane stacks under its list, far enough down that a pick looks like it did nothing; this scrolls it into view.
 * The one copy the Git and CodeGraph inspectors and Claude Configs share. Apart from React so a node test can call it with no `window`.
 */

/** Scrolls `el` to the top when `narrow`, instantly under reduced motion. `reducedMotion` is read only when it is about to scroll. */
export function revealPane(
  el: { scrollIntoView(opts: ScrollIntoViewOptions): void } | null | undefined,
  narrow: boolean,
  reducedMotion: () => boolean = () => matchMedia('(prefers-reduced-motion: reduce)').matches,
): void {
  if (!narrow || !el) return;
  el.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
