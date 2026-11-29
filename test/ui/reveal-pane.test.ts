import assert from 'node:assert';

import { revealPane } from '../../client/src/lib/revealPane.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** An element that records each `scrollIntoView` call, and a `reducedMotion` stub that counts its reads. */
function fixture(reduced: boolean) {
  const scrolls: ScrollIntoViewOptions[] = [];
  const el = { scrollIntoView(opts: ScrollIntoViewOptions) { scrolls.push(opts); } };
  const motion = { reads: 0 };
  const reducedMotion = () => { motion.reads++; return reduced; };
  return { el, scrolls, motion, reducedMotion };
}

export function run(): number {
  console.log('\n=== client/lib/revealPane.ts ===\n');
  let p = 0, f = 0;

  if (test('narrow false → no scroll, and reduced motion is never read', () => {
    const { el, scrolls, motion, reducedMotion } = fixture(false);
    revealPane(el, false, reducedMotion);
    assert.strictEqual(scrolls.length, 0);
    assert.strictEqual(motion.reads, 0);
  })) p++; else f++;

  if (test('narrow, motion allowed → one smooth scroll to the start', () => {
    const { el, scrolls, reducedMotion } = fixture(false);
    revealPane(el, true, reducedMotion);
    assert.deepStrictEqual(scrolls, [{ block: 'start', behavior: 'smooth' }]);
  })) p++; else f++;

  if (test('narrow, reduced motion → one instant scroll to the start', () => {
    const { el, scrolls, reducedMotion } = fixture(true);
    revealPane(el, true, reducedMotion);
    assert.deepStrictEqual(scrolls, [{ block: 'start', behavior: 'auto' }]);
  })) p++; else f++;

  if (test('narrow with no element (null, undefined) → no throw, reduced motion never read', () => {
    const { motion, reducedMotion } = fixture(false);
    revealPane(null, true, reducedMotion);
    revealPane(undefined, true, reducedMotion);
    assert.strictEqual(motion.reads, 0);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
