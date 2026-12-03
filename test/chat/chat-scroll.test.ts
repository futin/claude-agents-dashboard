/** The chat drawer's transcript scroll anchoring (`client/src/lib/chatScroll.ts`): the follow-the-tail test and what a re-render does to the scroll. */
import assert from 'node:assert';

import { atTail, followsAfterScroll, scrollAnchor } from '../../client/src/lib/chatScroll.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A same-filter render; each case overrides what it is about. */
const base = { modeChanged: false, prevFirst: 'a', first: 'a', atBottom: false, scrollHeight: 1800, preHeight: 1200, prependPending: false };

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
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'a', atBottom: false, prependPending: true }), { kind: 'shift', by: 600 });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'a', atBottom: true, prependPending: true }), { kind: 'shift', by: 600 });
  })) p++; else f++;

  if (test('scrollAnchor: first id changed with a load-older pending, scrollHeight 1500, preHeight 1000 → shift by 500', () => {
    assert.deepStrictEqual(
      scrollAnchor({ ...base, prevFirst: 'b', first: 'a', scrollHeight: 1500, preHeight: 1000, prependPending: true }), { kind: 'shift', by: 500 });
  })) p++; else f++;

  if (test('scrollAnchor: first id changed with no load-older pending (a re-tail) → tail and re-arm, for a reader at the tail and one scrolled up', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'z', atBottom: true }), { kind: 'tail', rearm: true });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'b', first: 'z', atBottom: false }), { kind: 'tail', rearm: true });
  })) p++; else f++;

  if (test('scrollAnchor: a filter change wins over a pending load-older → tail and re-arm', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, modeChanged: true, prevFirst: 'b', first: 'a', prependPending: true }), { kind: 'tail', rearm: true });
  })) p++; else f++;

  if (test('scrollAnchor: the first render goes to the tail only for a reader following it', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: null, first: 'a', atBottom: true }), { kind: 'tail', rearm: false });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: null, first: 'a', atBottom: false }), { kind: 'stay' });
  })) p++; else f++;

  if (test('scrollAnchor: new turns keep a reader at the tail there, and leave a scrolled-up reader where they are', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, atBottom: true }), { kind: 'tail', rearm: false });
    assert.deepStrictEqual(scrollAnchor({ ...base, atBottom: false }), { kind: 'stay' });
  })) p++; else f++;

  if (test('scrollAnchor: a list emptied on the same filter lands at the tail, unless a load-older is pending (then it still shifts)', () => {
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'a', first: null }), { kind: 'tail', rearm: true });
    assert.deepStrictEqual(scrollAnchor({ ...base, prevFirst: 'a', first: null, prependPending: true }), { kind: 'shift', by: 600 });
  })) p++; else f++;

  // The phone band above the transcript growing under a reader at the tail (#695): clientHeight 557 → 492 → 456 in the fixture's terms.
  const still = { scrollTop: 130, lastTop: 130, scrollHeight: 651 };

  if (test('followsAfterScroll: at the tail re-arms following — scrolling back down', () => {
    assert.strictEqual(followsAfterScroll({ following: false, scrollTop: 159, lastTop: 100, scrollHeight: 651, clientHeight: 492 }), true);
  })) p++; else f++;

  if (test('followsAfterScroll: gap 29, position unchanged, following → still at the tail', () => {
    assert.strictEqual(followsAfterScroll({ ...still, following: true, clientHeight: 492 }), true);
  })) p++; else f++;

  if (test('followsAfterScroll: gap 65, position unchanged, following → keeps following (the box shrank, nobody scrolled)', () => {
    assert.strictEqual(followsAfterScroll({ ...still, following: true, clientHeight: 456 }), true);
  })) p++; else f++;

  if (test('followsAfterScroll: the reader scrolled up (60 < 130, gap 135) → stops following', () => {
    assert.strictEqual(followsAfterScroll({ following: true, scrollTop: 60, lastTop: 130, scrollHeight: 651, clientHeight: 456 }), false);
  })) p++; else f++;

  if (test('followsAfterScroll: the reader scrolled down but stopped off the tail (200 > 130, gap 66) → stops following', () => {
    assert.strictEqual(followsAfterScroll({ following: true, scrollTop: 200, lastTop: 130, scrollHeight: 758, clientHeight: 492 }), false);
  })) p++; else f++;

  if (test('followsAfterScroll: not following, position unchanged, gap 65 → a resize does not re-arm a reader in history', () => {
    assert.strictEqual(followsAfterScroll({ ...still, following: false, clientHeight: 456 }), false);
  })) p++; else f++;

  if (test('followsAfterScroll: the 40px boundary when not following — gap 40 is off the tail, gap 39 on it', () => {
    assert.strictEqual(followsAfterScroll({ following: false, scrollTop: 560, lastTop: 560, scrollHeight: 1000, clientHeight: 400 }), false);
    assert.strictEqual(followsAfterScroll({ following: false, scrollTop: 561, lastTop: 561, scrollHeight: 1000, clientHeight: 400 }), true);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
