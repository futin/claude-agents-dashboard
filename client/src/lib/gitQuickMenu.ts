/**
 * The Sync caret menu's maths (`GitQuickMenu`), apart from the DOM so `test/git/git-quick-menu.test.ts` drives it: where the menu sits, and which item a key
 * moves focus to. The component measures the rects and calls `.focus()`; these only decide.
 */

/** The gap between the caret and the menu, and the menu's least distance from a viewport edge. */
export const GAP = 4;
export const EDGE = 8;

export type MenuFocusKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';

/** Under the caret, right edges aligned; above it only when below would leave the viewport and above fits. Clamped to `EDGE` from either side. */
export function placeQuickMenu(
  anchor: { top: number; bottom: number; right: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - menu.height;
  const top = below + menu.height > viewport.height - EDGE && above >= EDGE ? above : below;
  const left = Math.min(Math.max(EDGE, anchor.right - menu.width), viewport.width - EDGE - menu.width);
  return { left, top };
}

/**
 * The index a key moves focus to, over enabled items only. The arrows cycle and wrap; from no enabled item (`at` -1, or a disabled one) Down goes to the
 * first and Up to the last. Home and End go to the first and last. Null when nothing is enabled.
 */
export function menuFocusTarget(enabled: readonly boolean[], at: number, key: MenuFocusKey): number | null {
  const idx = enabled.flatMap((on, i) => (on ? [i] : []));
  if (idx.length === 0) return null;
  if (key === 'Home') return idx[0];
  if (key === 'End') return idx[idx.length - 1];
  const pos = idx.indexOf(at);
  const step = key === 'ArrowDown' ? 1 : -1;
  return idx[pos === -1 ? (step === 1 ? 0 : idx.length - 1) : (pos + step + idx.length) % idx.length];
}

/** The item focused when the menu opens: the first enabled one, else the first. */
export function menuInitialFocus(enabled: readonly boolean[]): number {
  const first = enabled.indexOf(true);
  return first === -1 ? 0 : first;
}
