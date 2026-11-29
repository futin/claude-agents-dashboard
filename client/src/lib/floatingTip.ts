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

/** A gesture one of `useFloatingTip`'s handler bundles receives. */
export type TipGesture = 'enter' | 'move' | 'leave' | 'cancel' | 'focus' | 'blur' | 'click';

/**
 * What the hook does for a gesture: `show` at the pointer, `place` it there, `showAt` the mark, `hideTip` the panel, `hide` it and drop any pin, `pin` it
 * open on the mark, or `ignore` the gesture.
 */
export type TipAction = 'show' | 'place' | 'showAt' | 'hideTip' | 'hide' | 'pin' | 'ignore';

/**
 * The action for one gesture on one mark. `bundle` is `tip` for a hoverable mark and `pin` for a click-to-pin ⓘ; `pin` says whether a panel is pinned and,
 * if so, whether by this mark (`self`) or another (`other`).
 *
 * **A pin outranks a hover, on every pointer gesture.** The two bundles share one panel, and the Forecast tab is the first consumer to spread both — hover
 * on 168 grid cells and 118 hit columns, pin on seven ⓘ that sit among them. Unguarded, the pointer on its way to anywhere overwrites a definition the
 * reader deliberately opened and then hides it on the way out, while the pin and the button's `aria-expanded="true"` survive: the ⓘ stays
 * accent-highlighted with no panel under it, a screen reader is told a collapsed control is expanded, and the next click on that same ⓘ takes the
 * toggle-*off* branch and appears to do nothing. So enter, move, leave and cancel are ignored while anything is pinned, in both bundles. A pin is dropped
 * by a click, Escape, or a press outside — deliberate acts, never an incidental sweep.
 *
 * A hoverable mark's focus is deliberately *not* guarded: reaching it by keyboard means the pin's own blur has already fired `hide`, so there is no pin
 * left to outrank by the time it runs. A ⓘ's focus keeps the guard.
 *
 * Why a ⓘ pins at all: on touch the sequence is pointerenter → pointerleave → click, so hover alone shows the panel on touch-down and hides it on lift —
 * far too fast to read a definition. The click makes one tap open it and the next tap close it (`self` → `hide`), while a mouse still gets plain hover; a
 * click on another ⓘ moves the pin.
 */
export function tipGesture(bundle: 'tip' | 'pin', gesture: TipGesture, pin: 'none' | 'self' | 'other'): TipAction {
  const pinned = pin !== 'none';
  switch (gesture) {
    case 'enter': return pinned ? 'ignore' : 'show';
    case 'move': return pinned ? 'ignore' : 'place';
    case 'leave':
    case 'cancel': return pinned ? 'ignore' : 'hideTip';
    case 'focus': return bundle === 'pin' && pinned ? 'ignore' : 'showAt';
    case 'blur': return bundle === 'pin' ? 'hide' : 'hideTip';
    case 'click': return bundle === 'tip' ? 'ignore' : pin === 'self' ? 'hide' : 'pin';
  }
}
