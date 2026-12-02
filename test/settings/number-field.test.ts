/**
 * `parseNumberDraft` and `commitNumberDraft` (SettingsRow.tsx): a NumberField commits only a number the user actually typed — a blank never becomes 0
 * (#519) — and the number it commits is the one the store keeps, rounded and clamped, so the box never shows a value that was not stored (#680).
 */
import assert from 'node:assert';

import { commitNumberDraft, parseNumberDraft } from '../../client/src/components/settings/SettingsRow.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== parseNumberDraft (SettingsRow.tsx) ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };

  t('a blank or whitespace box is no value', () => {
    assert.strictEqual(parseNumberDraft(''), null);
    assert.strictEqual(parseNumberDraft('   '), null);
  });
  t('unparseable text is no value', () => {
    assert.strictEqual(parseNumberDraft('abc'), null);
    assert.strictEqual(parseNumberDraft('1e'), null);
  });
  t('a non-finite number is no value', () => {
    assert.strictEqual(parseNumberDraft('Infinity'), null);
  });
  t('a typed 0 is still a value (it switches the away check off on purpose)', () => {
    assert.strictEqual(parseNumberDraft('0'), 0);
  });
  t('ordinary numbers parse, surrounding spaces and decimals included', () => {
    assert.strictEqual(parseNumberDraft('60'), 60);
    assert.strictEqual(parseNumberDraft(' 30 '), 30);
    assert.strictEqual(parseNumberDraft('2.5'), 2.5);
  });

  console.log('\n=== commitNumberDraft (SettingsRow.tsx) ===\n');
  t('a number past either bound clamps to it', () => {
    assert.strictEqual(commitNumberDraft('500', 1, 50), 50);
    assert.strictEqual(commitNumberDraft('0', 1, 50), 1);
    assert.strictEqual(commitNumberDraft('-3', 0, 600), 0);
  });
  t('a decimal rounds to the integer the store keeps', () => {
    assert.strictEqual(commitNumberDraft('5.4', 1, 50), 5);
    assert.strictEqual(commitNumberDraft('5.6', 1, 50), 6);
  });
  t('a blank or unreadable box commits nothing', () => {
    assert.strictEqual(commitNumberDraft('', 0, 600), null);
    assert.strictEqual(commitNumberDraft('abc', 0, 600), null);
  });
  t('a typed 0 inside the bounds survives (Away after’s off switch, #519)', () => {
    assert.strictEqual(commitNumberDraft('0', 0, 600), 0);
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
