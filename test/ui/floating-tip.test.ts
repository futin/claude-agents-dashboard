/** The floating tip's placement maths (`client/src/lib/floatingTip.ts`): the text-scale read, the zoom division and the side-edge clamp. */
import assert from 'node:assert';

import { fontScale, tipGesture, tipPosition, type TipAction, type TipGesture } from '../../client/src/lib/floatingTip.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== floatingTip.ts ===\n');
  let p = 0, f = 0;

  if (test('fontScale: a number reads as itself; empty, unparseable and zero read as 1', () => {
    assert.strictEqual(fontScale('1.25'), 1.25);
    assert.strictEqual(fontScale(''), 1);
    assert.strictEqual(fontScale('abc'), 1);
    assert.strictEqual(fontScale('0'), 1);
  })) p++; else f++;

  if (test('tipPosition: at scale 1 the panel sits 14px right of and above the pointer', () => {
    assert.deepStrictEqual(tipPosition({ x: 100, y: 200, width: 150, viewportWidth: 1000, scale: 1 }), { left: 114, top: 186 });
  })) p++; else f++;

  if (test('tipPosition: at scale 1.25 the pointer and the viewport are divided back into the panel\'s own space', () => {
    assert.deepStrictEqual(tipPosition({ x: 500, y: 500, width: 100, viewportWidth: 1000, scale: 1.25 }), { left: 414, top: 386 });
  })) p++; else f++;

  if (test('tipPosition: clamped 8px inside the right edge', () => {
    assert.strictEqual(tipPosition({ x: 950, y: 0, width: 150, viewportWidth: 1000, scale: 1 }).left, 842);
  })) p++; else f++;

  if (test('tipPosition: a tip wider than the viewport is held 8px inside the left edge', () => {
    assert.strictEqual(tipPosition({ x: 500, y: 0, width: 1200, viewportWidth: 1000, scale: 1 }).left, 8);
  })) p++; else f++;

  if (test('tipPosition: the right-edge clamp compares against the zoomed viewport width', () => {
    assert.strictEqual(tipPosition({ x: 1200, y: 0, width: 100, viewportWidth: 1000, scale: 1.25 }).left, 692);
  })) p++; else f++;

  if (test('tipPosition: no vertical clamp — near the bottom edge the top is still y/scale - 14', () => {
    assert.strictEqual(tipPosition({ x: 100, y: 990, width: 150, viewportWidth: 1000, scale: 1 }).top, 976);
    assert.strictEqual(tipPosition({ x: 100, y: 990, width: 150, viewportWidth: 1000, scale: 1.25 }).top, 990 / 1.25 - 14);
  })) p++; else f++;

  // tipGesture: a pin outranks a hover. One row per bundle × gesture × pin state; `self` only where it differs from `other`.
  type Row = [bundle: 'tip' | 'pin', gesture: TipGesture, pin: 'none' | 'other' | 'self', want: TipAction];
  const rows: Row[] = [
    ['tip', 'enter', 'none', 'show'], ['tip', 'enter', 'other', 'ignore'],
    ['tip', 'move', 'none', 'place'], ['tip', 'move', 'other', 'ignore'],
    ['tip', 'leave', 'none', 'hideTip'], ['tip', 'leave', 'other', 'ignore'],
    ['tip', 'cancel', 'none', 'hideTip'], ['tip', 'cancel', 'other', 'ignore'],
    // Focus is not guarded: reaching a mark by keyboard means the pin's own blur already fired.
    ['tip', 'focus', 'none', 'showAt'], ['tip', 'focus', 'other', 'showAt'],
    ['tip', 'blur', 'none', 'hideTip'], ['tip', 'blur', 'other', 'hideTip'],
    ['pin', 'enter', 'none', 'show'], ['pin', 'enter', 'other', 'ignore'],
    ['pin', 'move', 'none', 'place'], ['pin', 'move', 'other', 'ignore'],
    ['pin', 'leave', 'none', 'hideTip'], ['pin', 'leave', 'other', 'ignore'],
    ['pin', 'cancel', 'none', 'hideTip'], ['pin', 'cancel', 'other', 'ignore'],
    ['pin', 'focus', 'none', 'showAt'], ['pin', 'focus', 'other', 'ignore'],
    ['pin', 'blur', 'none', 'hide'], ['pin', 'blur', 'other', 'hide'],
    ['pin', 'click', 'none', 'pin'], ['pin', 'click', 'other', 'pin'], ['pin', 'click', 'self', 'hide']
  ];

  if (test('tipGesture: every bundle × gesture × pin row of the table', () => {
    assert.strictEqual(rows.length, 27);
    for (const [bundle, gesture, pin, want] of rows) {
      assert.strictEqual(tipGesture(bundle, gesture, pin), want, `${bundle}/${gesture}/${pin}`);
    }
  })) p++; else f++;

  if (test('tipGesture: the mirror pair the fix exists for — an unpinned hover shows, a pinned one does not', () => {
    assert.strictEqual(tipGesture('tip', 'enter', 'none'), 'show');
    assert.strictEqual(tipGesture('tip', 'enter', 'other'), 'ignore');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
