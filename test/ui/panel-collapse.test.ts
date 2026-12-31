import assert from 'node:assert';

import { collapsedSummary, fmtLeft, replyDeadlineMs, secsLeftAt } from '../../client/src/lib/panelCollapse.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== panelCollapse.ts ===\n');
  let p = 0, f = 0;

  if (test('one question reads singular', () => {
    assert.strictEqual(collapsedSummary({ kind: 'question', questions: 1 }), '1 question · tap to answer');
  })) p++; else f++;

  if (test('several questions read plural, with the count', () => {
    assert.strictEqual(collapsedSummary({ kind: 'question', questions: 3 }), '3 questions · tap to answer');
  })) p++; else f++;

  if (test('a count of zero clamps to the singular form', () => {
    // The store never holds an empty question set, but a stub reading
    // "0 questions" would be worse than one that under-promises.
    assert.strictEqual(collapsedSummary({ kind: 'question', questions: 0 }), '1 question · tap to answer');
  })) p++; else f++;

  if (test('a plan says how it can be acted on', () => {
    assert.strictEqual(collapsedSummary({ kind: 'plan' }), 'plan waiting · revise from here');
  })) p++; else f++;

  if (test('a reply window carries its countdown', () => {
    assert.strictEqual(collapsedSummary({ kind: 'message', secsLeft: 42 }), 'closes in 42s');
  })) p++; else f++;

  if (test('an ended session says what expanding is for', () => {
    assert.strictEqual(collapsedSummary({ kind: 'resume' }), 'tap to send a follow-up');
  })) p++; else f++;

  if (test('a long window counts down in minutes', () => {
    assert.strictEqual(collapsedSummary({ kind: 'message', secsLeft: 180 }), 'closes in 3m');
  })) p++; else f++;

  if (test('fmtLeft switches to minutes at two minutes', () => {
    assert.strictEqual(fmtLeft(119), '119s');
    assert.strictEqual(fmtLeft(120), '2m');
  })) p++; else f++;

  if (test('fmtLeft floors at zero', () => {
    assert.strictEqual(fmtLeft(0), '0s');
    assert.strictEqual(fmtLeft(-5), '0s');
  })) p++; else f++;

  if (test('secsLeftAt rounds up to whole seconds: 1500 ms left reads 2', () => {
    assert.strictEqual(secsLeftAt(10_000, 8_500), 2);
    assert.strictEqual(secsLeftAt(10_000, 9_999), 1);
  })) p++; else f++;

  if (test('secsLeftAt is 0 at and past the deadline', () => {
    assert.strictEqual(secsLeftAt(10_000, 10_000), 0);
    assert.strictEqual(secsLeftAt(10_000, 70_000), 0);
  })) p++; else f++;

  if (test('replyDeadlineMs anchors the server\'s remainingMs to the browser clock, whatever expiresAt says', () => {
    // A browser clock 60 s ahead of the server: expiresAt is already "past" locally, yet 30 s are left.
    const now = Date.parse('2026-12-15T12:01:00Z');
    const pending = { expiresAt: '2026-12-15T12:00:30Z', remainingMs: 30_000 };
    assert.strictEqual(replyDeadlineMs(pending, now), now + 30_000);
    assert.strictEqual(secsLeftAt(replyDeadlineMs(pending, now), now), 30);
  })) p++; else f++;

  if (test('replyDeadlineMs falls back to expiresAt when an older server sends no remainingMs', () => {
    assert.strictEqual(replyDeadlineMs({ expiresAt: '2026-12-15T12:00:30Z' }, 0), Date.parse('2026-12-15T12:00:30Z'));
  })) p++; else f++;

  console.log(`\npanelCollapse: ${p} passed, ${f} failed`);
  return f;
}
