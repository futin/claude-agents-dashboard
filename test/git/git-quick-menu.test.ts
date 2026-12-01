/** The Sync caret menu's maths (`client/src/lib/gitQuickMenu.ts`): where it sits, and where the arrow, Home and End keys move focus. */
import assert from 'node:assert';

import { EDGE, GAP, menuFocusTarget, menuInitialFocus, placeQuickMenu, type MenuFocusKey } from '../../client/src/lib/gitQuickMenu.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const MENU = { width: 200, height: 120 };
const VIEW = { width: 1000, height: 800 };
const KEYS: MenuFocusKey[] = ['ArrowDown', 'ArrowUp', 'Home', 'End'];

export function run(): number {
  console.log('\n=== gitQuickMenu.ts ===\n');
  let p = 0, f = 0;

  if (test('placeQuickMenu: room below → under the caret, right edges aligned', () => {
    assert.deepStrictEqual(placeQuickMenu({ top: 100, bottom: 130, right: 600 }, MENU, VIEW), { left: 400, top: 130 + GAP });
  })) p++; else f++;

  if (test('placeQuickMenu: near the bottom with room above → above the caret', () => {
    assert.strictEqual(placeQuickMenu({ top: 730, bottom: 760, right: 600 }, MENU, VIEW).top, 730 - GAP - 120);
  })) p++; else f++;

  if (test('placeQuickMenu: no room below or above → stays below', () => {
    assert.strictEqual(placeQuickMenu({ top: 100, bottom: 130, right: 600 }, MENU, { width: 1000, height: 150 }).top, 130 + GAP);
  })) p++; else f++;

  if (test('placeQuickMenu: clamped to EDGE from the left and the right', () => {
    assert.strictEqual(placeQuickMenu({ top: 100, bottom: 130, right: 150 }, MENU, VIEW).left, EDGE);
    assert.strictEqual(placeQuickMenu({ top: 100, bottom: 130, right: 1200 }, MENU, VIEW).left, 1000 - EDGE - 200);
  })) p++; else f++;

  const on = [true, false, true];
  if (test('menuFocusTarget: the arrows cycle through enabled items only, wrapping', () => {
    assert.strictEqual(menuFocusTarget(on, 0, 'ArrowDown'), 2);
    assert.strictEqual(menuFocusTarget(on, 2, 'ArrowDown'), 0);
    assert.strictEqual(menuFocusTarget(on, 0, 'ArrowUp'), 2);
  })) p++; else f++;

  if (test('menuFocusTarget: from no enabled item, Down → first enabled and Up → last enabled', () => {
    assert.strictEqual(menuFocusTarget(on, -1, 'ArrowDown'), 0);
    assert.strictEqual(menuFocusTarget(on, -1, 'ArrowUp'), 2);
    assert.strictEqual(menuFocusTarget(on, 1, 'ArrowDown'), 0, 'a disabled index counts as no enabled item');
  })) p++; else f++;

  if (test('menuFocusTarget: Home and End → first and last enabled', () => {
    assert.strictEqual(menuFocusTarget(on, 2, 'Home'), 0);
    assert.strictEqual(menuFocusTarget(on, 0, 'End'), 2);
    assert.strictEqual(menuFocusTarget([false, true, true, false], 1, 'End'), 2);
  })) p++; else f++;

  if (test('menuFocusTarget: nothing enabled → null for every key', () => {
    for (const k of KEYS) assert.strictEqual(menuFocusTarget([false, false, false], 0, k), null, k);
  })) p++; else f++;

  if (test('menuInitialFocus: the first enabled item, else 0', () => {
    assert.strictEqual(menuInitialFocus([false, true, true]), 1);
    assert.strictEqual(menuInitialFocus([false, false, false]), 0);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
