/** The chat drawer's transcript scroll anchoring (`client/src/lib/chatScroll.ts`): the follow-the-tail test and what a re-render does to the scroll. */
import assert from 'node:assert';

import { atTail, scrollAnchor } from '../../client/src/lib/chatScroll.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A same-filter render; each case overrides what it is about. */
const base = { modeChanged: false, prevFirst: 'a', first: 'a', atBottom: false, scrollHeight: 1800, preHeight: 1200 };

export function run(): number {
  console.log('\n=== chatScroll.ts ===\n');
  let p = 0, f = 0;

  if (test('atTail: a gap under 40px follows the tail; exactly 40 does not (strict <)', () => {
    assert.strictEqual(atTail(1000, 560, 400), false, 'a gap of exactly 40 is not at the tail');
    assert.strictEqual(atTail(1000, 561, 400), true);
    assert.strictEqual(atTail(1000, 0, 400), false);
  })) p++; else f++;

  if (test('scrollAnchor: a filter change jumps to the tail and re-arms following — never read as a prepend', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, modeChanged: true, prevFirst: 'b', first: 'a', atBottom: false }), { kind: 'tail', rearm: true });
  })) p++; else f++;

  if (test('scrollAnchor: a prepended page shifts by the height it added, even for a reader at the tail', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'a', atBottom: false }), { kind: 'shift', by: 600 });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'a', atBottom: true }), { kind: 'shift', by: 600 });
  })) p++; else f++;

  if (test('scrollAnchor: the first render goes to the tail only for a reader following it', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: null, first: 'a', atBottom: true }), { kind: 'tail', rearm: false });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: null, first: 'a', atBottom: false }), { kind: 'stay' });
  })) p++; else f++;

  if (test('scrollAnchor: new turns keep a reader at the tail there, and leave a scrolled-up reader where they are', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, atBottom: true }), { kind: 'tail', rearm: false });
    assert.deepStrictEqual(scrollAnchor({ ...base, atBottom: false }), { kind: 'stay' });
  })) p++; else f++;

  if (test('scrollAnchor: a list emptied on the same filter reads as a prepend (today\'s behaviour, pinned)', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'a', first: null }), { kind: 'shift', by: 600 });
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
