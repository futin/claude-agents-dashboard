/**
 * `missingTools` (test/hook-tools.ts) under a fake probe, and the guard that keeps the old skip-and-pass pattern out of `test/hooks/`: a suite that printed
 * a skip line and returned 0 let `run-all` print `ALL PASS` over hook cases that never ran.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { missingTools, type ToolProbe } from '../hook-tools.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Assembled so this file does not itself contain the text it guards against. */
const OLD_SKIP = '⚠ SKIPPED' + ' —';

export function run(): number {
  console.log('\n=== hook-tools: missingTools, and no skip-and-pass hook suite ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(test('every tool present gives []', () => {
    const allOk: ToolProbe = () => ({ status: 0 });
    assert.deepEqual(missingTools(['jq'], allOk), []);
  }));

  tally(test('a tool whose --version exits non-zero is missing', () => {
    const curlGone: ToolProbe = (tool) => ({ status: tool === 'curl' ? 127 : 0 });
    assert.deepEqual(missingTools(['jq', 'curl'], curlGone), ['curl']);
  }));

  tally(test('a spawn error (status null) counts as missing', () => {
    const spawnError: ToolProbe = () => ({ status: null });
    assert.deepEqual(missingTools(['jq', 'curl'], spawnError), ['jq', 'curl']);
  }));

  tally(test(`no file under test/hooks/ prints the old "${OLD_SKIP}" skip line`, () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const offenders = fs.readdirSync(dir).filter((name) => name.endsWith('.ts') && fs.readFileSync(path.join(dir, name), 'utf8').includes(OLD_SKIP));
    assert.deepEqual(offenders, [], 'a hook suite skips and returns 0 when a tool is missing — use missingTools/failMissingTools from test/hook-tools.ts');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
