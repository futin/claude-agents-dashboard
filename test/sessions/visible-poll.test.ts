/**
 * The Sessions-side poll schedule (`client/src/lib/visiblePoll.ts`): a poll on start, a timer only while visible, an immediate poll on return, never two
 * timers, `whileHidden` as the plain interval, and nothing after stop.
 */
import assert from 'node:assert';

import { startVisiblePoll, type VisiblePollDeps } from '../../client/src/lib/visiblePoll.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Fake deps: a poll counter, a settable visibility, the captured visibility callback and a timer table that records arms and clears and can fire. */
function harness(visible: boolean) {
  const h = {
    polls: 0,
    visible,
    cb: null as (() => void) | null,
    unsubscribed: 0,
    timers: new Map<number, { fn: () => void; ms: number }>(),
    armed: 0,
    nextId: 1,
    deps(over: Partial<VisiblePollDeps> = {}): VisiblePollDeps {
      return {
        poll: () => { h.polls++; },
        intervalMs: 3000,
        isVisible: () => h.visible,
        onVisibilityChange: cb => { h.cb = cb; return () => { h.unsubscribed++; h.cb = null; }; },
        setTimer: (fn, ms) => { const id = h.nextId++; h.timers.set(id, { fn, ms }); h.armed++; return id; },
        clearTimer: id => { h.timers.delete(id as number); },
        ...over,
      };
    },
    /** Fire every live timer once. */
    fire() { for (const t of [...h.timers.values()]) t.fn(); },
    /** Flip visibility and dispatch the event, when anyone listens. */
    setVisible(v: boolean) { h.visible = v; h.cb?.(); },
  };
  return h;
}

export function run(): number {
  console.log('\n=== visiblePoll.ts ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('1. start while visible → one poll, one timer armed with intervalMs', () => {
    const h = harness(true);
    startVisiblePoll(h.deps());
    assert.strictEqual(h.polls, 1);
    assert.strictEqual(h.timers.size, 1);
    assert.strictEqual([...h.timers.values()][0].ms, 3000);
  }));

  r(test('2. start while hidden → one poll, no timer armed', () => {
    const h = harness(false);
    startVisiblePoll(h.deps());
    assert.strictEqual(h.polls, 1);
    assert.strictEqual(h.timers.size, 0);
    assert.strictEqual(h.armed, 0);
  }));

  r(test('3. pollOnStart: false while visible → no poll, one timer armed', () => {
    const h = harness(true);
    startVisiblePoll(h.deps({ pollOnStart: false }));
    assert.strictEqual(h.polls, 0);
    assert.strictEqual(h.timers.size, 1);
  }));

  r(test('4. firing the timer polls (1 → 2 → 3 over two fires)', () => {
    const h = harness(true);
    startVisiblePoll(h.deps());
    assert.strictEqual(h.polls, 1);
    h.fire();
    assert.strictEqual(h.polls, 2);
    h.fire();
    assert.strictEqual(h.polls, 3);
  }));

  r(test('5. going hidden clears the timer; firing then polls nothing', () => {
    const h = harness(true);
    startVisiblePoll(h.deps());
    h.setVisible(false);
    assert.strictEqual(h.timers.size, 0);
    h.fire();
    assert.strictEqual(h.polls, 1);
  }));

  r(test('6. going visible after hidden polls once at once and leaves exactly one live timer', () => {
    const h = harness(true);
    startVisiblePoll(h.deps());
    h.setVisible(false);
    h.setVisible(true);
    assert.strictEqual(h.polls, 2);
    assert.strictEqual(h.timers.size, 1);
  }));

  r(test('7. a visibility event that leaves the page visible never stacks a second timer', () => {
    const h = harness(true);
    startVisiblePoll(h.deps());
    h.setVisible(true);
    h.setVisible(true);
    assert.strictEqual(h.timers.size, 1);
  }));

  r(test('8. whileHidden: start hidden → one poll, one timer; a visibility change neither polls nor clears it', () => {
    const h = harness(false);
    startVisiblePoll(h.deps({ whileHidden: true }));
    assert.strictEqual(h.polls, 1);
    assert.strictEqual(h.timers.size, 1);
    const id = [...h.timers.keys()][0];
    h.setVisible(true);
    h.setVisible(false);
    assert.strictEqual(h.polls, 1);
    assert.deepStrictEqual([...h.timers.keys()], [id]);
  }));

  r(test('9. stop unsubscribes and drops the timer; a later visibility event calls nothing', () => {
    const h = harness(true);
    const stop = startVisiblePoll(h.deps());
    stop();
    assert.strictEqual(h.unsubscribed, 1);
    assert.strictEqual(h.cb, null);
    assert.strictEqual(h.timers.size, 0);
    const before = h.armed;
    h.setVisible(true);
    assert.strictEqual(h.polls, 1);
    assert.strictEqual(h.armed, before);
  }));

  r(test('9b. stop under whileHidden drops the timer', () => {
    const h = harness(false);
    const stop = startVisiblePoll(h.deps({ whileHidden: true }));
    stop();
    assert.strictEqual(h.timers.size, 0);
    h.fire();
    assert.strictEqual(h.polls, 1);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
