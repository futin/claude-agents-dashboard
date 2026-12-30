/**
 * pins.ts — the pure pieces of the pinned-projects UI (#161): the picker's
 * filter, `~` path shortening, the split a picker row sets its path from, and
 * the reorder helpers behind `usePins.reorder`, `dropIndex`, the drop rule Management › Projects' grip drags by, and `dropMark`, where that drag draws its
 * drop line. Shared by the launch sheet and Management › Projects; unit-tested server-side.
 */

/**
 * Case-insensitive substring match over name and path. A blank query matches
 * everything; a dead pin has no path and matches by name alone.
 */
export function matchesPinFilter(ref: { name: string; path: string | null }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  return ref.name.toLowerCase().includes(q) || (ref.path !== null && ref.path.toLowerCase().includes(q));
}

/** `~/…` for a path under `home`; anything else, or no home known, unchanged. */
export function shortenHome(p: string, home: string): string {
  if (!home) return p;
  if (p === home) return '~';
  return p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}

/**
 * A path as a picker row sets it: the parent segments, each with its slash so
 * the row can wrap only between them, and the basename on its own — it is the
 * row's title, so the row carries no second name line.
 */
export function splitPath(p: string): { dirs: string[]; name: string } {
  const i = p.lastIndexOf('/');
  if (i < 0) return { dirs: [], name: p };
  return { dirs: p.slice(0, i + 1).match(/[^/]*\//g) ?? [], name: p.slice(i + 1) };
}

/**
 * `order` with `name` moved so it sits at `toIndex` in the result (clamped to the list). An unknown name, or a move to where it already is, returns `order`
 * itself, so a caller can skip the write by reference comparison.
 */
export function movePin(order: readonly string[], name: string, toIndex: number): string[] {
  const from = order.indexOf(name);
  if (from < 0) return order as string[];
  const to = Math.min(Math.max(toIndex, 0), order.length - 1);
  if (to === from) return order as string[];
  const next = order.filter(d => d !== name);
  next.splice(to, 0, name);
  return next;
}

/** A grip key's move: -1 one place earlier, +1 one later, 0 for any other key. ← and → too: on a grid, one place earlier is to the left. Neither key ever jumps a row. */
export function gripStep(key: string): -1 | 0 | 1 {
  if (key === 'ArrowUp' || key === 'ArrowLeft') return -1;
  if (key === 'ArrowDown' || key === 'ArrowRight') return 1;
  return 0;
}

/** Where a write's note shows: under its project, or beside the Pinned heading once that project is on none of the rows (a reorder's 409, a gone pin's unpin). */
export function reorderErrorSpot(error: { dirName: string } | null, dirNames: readonly string[]): 'head' | 'pin' | null {
  if (!error) return null;
  return dirNames.includes(error.dirName) ? 'pin' : 'head';
}

/** The reorder's spoken and shown labels: the heading's "Moving …" line and the ghost while a pin is dragged, and each grip's aria-label. */
export function reorderLabels(pinned: readonly { dirName: string; name: string }[], drag: { name: string; dropAt: number | null } | null): {
  headLabel: string | null; ghost: { name: string; pos: string } | null; gripLabel(dirName: string): string;
} {
  const total = pinned.length;
  const nameOf = (dirName: string): string => pinned.find(r => r.dirName === dirName)?.name ?? dirName;
  const gripLabel = (dirName: string): string => `Move ${nameOf(dirName)}, position ${pinned.findIndex(r => r.dirName === dirName) + 1} of ${total}`;
  if (!drag) return { headLabel: null, ghost: null, gripLabel };
  const at = pinned.findIndex(r => r.dirName === drag.name);
  const n = drag.dropAt != null ? drag.dropAt + 1 : at + 1;
  return {
    headLabel: `Moving ${nameOf(drag.name)} · ${n} of ${total}`,
    ghost: { name: nameOf(drag.name), pos: drag.dropAt != null ? `→ ${drag.dropAt + 1} of ${total}` : `${at + 1} of ${total}` },
    gripLabel
  };
}

/**
 * `rows` re-sorted into `order` — the optimistic list a reorder shows before the server answers. A row `order` does not name keeps its relative place
 * after the named ones, and a name with no row is skipped, so a stale order can never drop or duplicate a row.
 */
export function applyPinOrder<T extends { dirName: string }>(rows: readonly T[], order: readonly string[]): T[] {
  const byName = new Map(rows.map(r => [r.dirName, r]));
  const named = order.flatMap(d => {
    const r = byName.get(d);
    byName.delete(d);
    return r ? [r] : [];
  });
  return [...named, ...rows.filter(r => byName.has(r.dirName))];
}

/** An item's box in viewport pixels — the fields of a `DOMRect` that `dropIndex` reads. */
export interface PinRect { left: number; top: number; right: number; bottom: number }

/**
 * Where a dragged pin belongs with the pointer at `pointer`: its index in the result, for `movePin`. `items` are the pins in their rendered order, the
 * dragged one still in its slot. One column (every `left` within 1px of the first's) counts the other items whose vertical midpoint is above the pointer —
 * where #191's swap-past-the-neighbour's-midpoint loop settled. A multi-column grid goes by reading order: an item counts when its row is wholly above the
 * pointer, or the pointer is within its row band and right of its horizontal midpoint. -1 for a `dragged` name not in `items`.
 */
export function dropIndex(items: readonly { name: string; rect: PinRect }[], dragged: string, pointer: { x: number; y: number }): number {
  if (!items.some(it => it.name === dragged)) return -1;
  const others = items.filter(it => it.name !== dragged);
  const left0 = items[0].rect.left;
  if (items.every(it => Math.abs(it.rect.left - left0) <= 1)) {
    return others.filter(({ rect: r }) => (r.top + r.bottom) / 2 < pointer.y).length;
  }
  return others.filter(({ rect: r }) =>
    pointer.y > r.bottom || (r.top <= pointer.y && pointer.y <= r.bottom && pointer.x > (r.left + r.right) / 2)).length;
}

/** The drop line's box in viewport pixels: a 3px bar, horizontal between list rows, vertical between grid tiles. */
export interface DropMark { orient: 'h' | 'v'; left: number; top: number; width: number; height: number }

/**
 * Where to draw the drop line for a drag `dropIndex` put at `to`: centred in the `gap` before the item the pin would land ahead of, or after the last one
 * for an end drop. The bar sits in the gap rather than over an item's edge so it never covers a neighbour's text. Same one-column test as `dropIndex`. Null
 * for a `dragged` name not in `items`, or when no other item exists to mark against.
 */
export function dropMark(items: readonly { name: string; rect: PinRect }[], dragged: string, to: number, gap: number): DropMark | null {
  if (!items.some(it => it.name === dragged)) return null;
  const others = items.filter(it => it.name !== dragged);
  if (others.length === 0) return null;
  const left0 = items[0].rect.left;
  const column = items.every(it => Math.abs(it.rect.left - left0) <= 1);
  const end = to >= others.length;
  const r = end ? others[others.length - 1].rect : others[to].rect;
  if (column) return { orient: 'h', left: r.left, width: r.right - r.left, height: 3, top: (end ? r.bottom + gap : r.top - gap) - 1.5 };
  return { orient: 'v', top: r.top, height: r.bottom - r.top, width: 3, left: (end ? r.right + gap : r.left - gap) - 1.5 };
}
