import { useCallback, useEffect, useRef } from 'react';

import { fontScale, tipGesture, tipPosition, type TipAction, type TipGesture } from '../lib/floatingTip';

/**
 * The one floating explanation panel, and the handlers that drive it.
 *
 * Extracted from `UsageProfile` when the token-value card needed the same
 * panel for its ⓘ glyphs. **No `title` attributes anywhere:** this board is
 * read from a phone, where `title` never fires — a real element is the only
 * tooltip that exists on touch.
 *
 * The panel is written to **directly**, never through state: a pointermove that
 * re-rendered 168 heatmap cells to move one box would be absurd. The consumer
 * mounts `<div className="up-tip" ref={tipRef} role="tooltip" aria-hidden="true" />`
 * itself; this hook renders nothing.
 *
 * Two handler bundles, because the two marks want different gestures:
 * {@link TipHandlers} is hover-only, for a grid of marks a pointer sweeps
 * across; {@link PinHandlers} adds click-to-pin, for a glyph whose panel has to
 * stay open long enough to read.
 */

/**
 * The handler bundle a hoverable mark spreads.
 *
 * Typed against `Element`, not `HTMLElement`: the same bundle is spread onto the
 * heatmap's `<div>` cells and the strip's `<rect>` hit columns.
 */
export interface TipHandlers {
  onPointerEnter: (e: React.PointerEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerLeave: (e: React.PointerEvent) => void;
  onPointerCancel: (e: React.PointerEvent) => void;
  onFocus: (e: React.FocusEvent<Element>) => void;
  onBlur: (e: React.FocusEvent<Element>) => void;
}

/** {@link TipHandlers} plus the click that pins the panel open. */
export interface PinHandlers extends TipHandlers {
  onClick: (e: React.MouseEvent<Element>) => void;
}

export function useFloatingTip(): {
  tipRef: React.RefObject<HTMLDivElement | null>;
  tipHandlers: (text: string) => TipHandlers;
  pinHandlers: (text: string) => PinHandlers;
  hide: () => void;
} {
  const tipRef = useRef<HTMLDivElement>(null);
  /** The mark a *keyboard*-shown or pinned tooltip belongs to; null when pointer-shown. */
  const anchorRef = useRef<Element | null>(null);
  /**
   * The element whose click pinned the panel open, or null.
   *
   * A ref and not state, and `aria-expanded` is set on the DOM node by hand
   * below: pinning must not re-render the rows, and the attribute is rendered
   * once as `false` and never touched by React again, so there is nothing for
   * React to fight over.
   */
  const pinnedRef = useRef<Element | null>(null);

  const placeTip = useCallback((x: number, y: number) => {
    const tip = tipRef.current;
    if (!tip) return;
    // Measure from the origin, never from wherever the panel was last left.
    // It is `position: fixed` with no `right`, so the viewport edge caps its
    // available width: measured while sitting near the right edge it reports a
    // *narrower* box than it will occupy once moved, and the clamp below then
    // lets it hang off the screen by the difference.
    tip.style.left = '0px';
    tip.style.top = '0px';
    tip.style.width = '';
    const w = tip.offsetWidth;
    // Lock the measured width before moving. A fixed box with `left` and no
    // `right` shrink-wraps to whatever room is left of the viewport edge, so a
    // panel that measured 149px at the origin and lands 160px from the edge
    // re-wraps its longest line onto two — which is exactly where the token
    // value strip's current-window cells sit. Cleared again above, or the next
    // text would be measured inside the previous text's box.
    tip.style.width = w + 'px';
    // The zoom and no-vertical-clamp rules live with the maths, in `lib/floatingTip.ts`.
    const scale = fontScale(getComputedStyle(document.documentElement).getPropertyValue('--font-scale'));
    const pos = tipPosition({ x, y, width: w, viewportWidth: window.innerWidth, scale });
    tip.style.left = pos.left + 'px';
    tip.style.top = pos.top + 'px';
  }, []);

  const showTip = useCallback((text: string, x: number, y: number) => {
    const tip = tipRef.current;
    if (!tip) return;
    tip.textContent = text;   // never innerHTML; the CSS keeps the newlines
    tip.style.opacity = '1';
    placeTip(x, y);
  }, [placeTip]);

  const hideTip = useCallback(() => {
    const tip = tipRef.current;
    if (tip) tip.style.opacity = '0';
  }, []);

  /** Drop the pin, restoring the attribute the button rendered with. */
  const unpin = useCallback(() => {
    pinnedRef.current?.setAttribute('aria-expanded', 'false');
    pinnedRef.current = null;
  }, []);

  const hide = useCallback(() => { unpin(); hideTip(); }, [unpin, hideTip]);

  /** Anchor the panel to an element rather than to the pointer. */
  const showAt = useCallback((text: string, el: Element) => {
    const r = el.getBoundingClientRect();
    showTip(text, r.right, r.top);
  }, [showTip]);

  // A shown tooltip is positioned in viewport coordinates, so a scroll would
  // strand it — the panel holding still while the mark slides out from under it.
  // `capture` because the scroller is an ancestor, not the window.
  //
  // A *keyboard*-shown or *pinned* tooltip follows its mark instead of hiding:
  // tabbing to an off-screen cell makes the browser scroll it into view, and
  // hiding on that scroll would blank the tooltip the focus had just opened.
  // A pin has the same claim — it was opened deliberately and is being read.
  useEffect(() => {
    const onScroll = () => {
      const anchor = anchorRef.current;
      if (anchor && (pinnedRef.current === anchor || document.activeElement === anchor)) {
        const r = anchor.getBoundingClientRect();
        placeTip(r.right, r.top);
        return;
      }
      hide();
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions);
      window.removeEventListener('resize', hide);
    };
  }, [hide, placeTip]);

  // Escape, and a press anywhere outside the pinned button and the panel, close
  // a pinned tip. Registered unconditionally rather than only while pinned: two
  // idle listeners cost nothing, and an effect that re-subscribed on every pin
  // would need the pin in state, which is the re-render this hook avoids.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && pinnedRef.current) hide(); };
    const onDown = (e: PointerEvent) => {
      const pin = pinnedRef.current;
      if (!pin) return;
      const t = e.target as Node | null;
      if (t && (pin.contains(t) || tipRef.current?.contains(t))) return;
      hide();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [hide]);

  /**
   * Runs what {@link tipGesture} decided for one gesture on mark `el` — the decision, a pin outranking a hover included, lives there. `at` is the pointer
   * position for `show` and `place`.
   */
  const act = useCallback((action: TipAction, text: string, el: Element, at?: { x: number; y: number }, blur = false) => {
    switch (action) {
      case 'show':
        anchorRef.current = null;          // pointer-shown: a scroll should hide it
        if (at) showTip(text, at.x, at.y);
        return;
      case 'place':
        if (at) placeTip(at.x, at.y);
        return;
      case 'showAt':
        // Keyboard: anchor to the mark itself, since there is no pointer.
        anchorRef.current = el;
        showAt(text, el);
        return;
      case 'hideTip':
        if (blur) anchorRef.current = null;
        hideTip();
        return;
      case 'hide':
        if (blur) anchorRef.current = null;
        hide();
        return;
      case 'pin':
        unpin();                            // a click on another ⓘ moves the pin
        pinnedRef.current = el;
        anchorRef.current = el;             // so a scroll moves it with the button
        el.setAttribute('aria-expanded', 'true');
        showAt(text, el);
        return;
      case 'ignore':
        return;
    }
  }, [showTip, showAt, placeTip, hideTip, hide, unpin]);

  /** Whether a panel is pinned, and by `el` or another mark. */
  const pinOf = (el: Element): 'none' | 'self' | 'other' =>
    pinnedRef.current === null ? 'none' : pinnedRef.current === el ? 'self' : 'other';

  /** One bundle's handlers: each gesture asks {@link tipGesture} what to do, then {@link act} does it. */
  const handlers = useCallback((bundle: 'tip' | 'pin', text: string): PinHandlers => {
    const on = (gesture: TipGesture, el: Element, at?: { x: number; y: number }) =>
      act(tipGesture(bundle, gesture, pinOf(el)), text, el, at, gesture === 'blur');
    return {
      onPointerEnter: (e: React.PointerEvent) => on('enter', e.currentTarget, { x: e.clientX, y: e.clientY }),
      onPointerMove: (e: React.PointerEvent) => on('move', e.currentTarget, { x: e.clientX, y: e.clientY }),
      onPointerLeave: (e: React.PointerEvent) => on('leave', e.currentTarget),
      onPointerCancel: (e: React.PointerEvent) => on('cancel', e.currentTarget),
      onFocus: (e: React.FocusEvent<Element>) => on('focus', e.currentTarget),
      onBlur: (e: React.FocusEvent<Element>) => on('blur', e.currentTarget),
      onClick: (e: React.MouseEvent<Element>) => on('click', e.currentTarget)
    };
  }, [act]);

  /** Hover / press / focus handlers for one hoverable mark. A pin outranks a hover: see {@link tipGesture}. */
  const tipHandlers = useCallback((text: string): TipHandlers => {
    const { onClick: _click, ...rest } = handlers('tip', text);
    return rest;
  }, [handlers]);

  /** The same gestures plus click-to-pin, for a ⓘ glyph — why it pins at all is on {@link tipGesture}. */
  const pinHandlers = useCallback((text: string): PinHandlers => handlers('pin', text), [handlers]);

  return { tipRef, tipHandlers, pinHandlers, hide };
}
