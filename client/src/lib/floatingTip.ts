/**
 * Where the floating tip panel lands, client side: the arithmetic `useFloatingTip`'s `placeTip` runs once it has measured the panel and read the text scale.
 * Pure — no React, no DOM — so the zoom and edge rules are plain tests; the hook keeps every DOM read and write.
 *
 * Zoom: `.shell{zoom:var(--font-scale)}` puts this fixed-positioned panel in a *zoomed* coordinate space: its left/top are multiplied by the text scale, while
 * clientX/Y (and getBoundingClientRect) stay in visual viewport px. At scale 100% the two spaces coincide and the bug is invisible; at 125% the panel lands
 * 25% further down-right than the pointer, an error that grows with page position. So the visual coords — and the viewport width the clamp compares
 * against — are divided back into the panel's own space.
 *
 * Vertical: beside the pointer at a constant offset — never above it, and with no vertical clamp. The panel used to sit above the mark and clamp against the
 * viewport, but a clamp has an engage point, and crossing it reads as the panel drifting around the pointer mid-sweep: walking down the grid, the tip held
 * still near the top edge and then started moving. A constant offset keeps the pointer→panel distance identical on every cell. The price is that the last
 * ~60px above the bottom edge can shave the panel's final lines — accepted; that is the very trade the clamp reversed.
 */

/** The `--font-scale` custom property's value as a number; empty, unparseable or `0` reads as 1, so the division below never meets zero. */
export function fontScale(raw: string): number {
  return parseFloat(raw) || 1;
}

/** The panel's `left`/`top` in its own (zoomed) px: 14px right of and above the pointer, clamped 8px inside both side edges, never clamped vertically. */
export function tipPosition(s: { x: number; y: number; width: number; viewportWidth: number; scale: number }): { left: number; top: number } {
  const vx = s.x / s.scale, vy = s.y / s.scale;
  return { left: Math.max(8, Math.min(vx + 14, s.viewportWidth / s.scale - s.width - 8)), top: vy - 14 };
}
