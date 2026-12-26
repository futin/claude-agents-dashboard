/**
 * No source file holds a raw NUL byte (#914). One was typed inside a string in `QuestionPanel.tsx`, and `grep` called the whole file binary and hid its
 * lines from every search. Write the byte as the escape `\0` instead: the runtime value is the same.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const DIRS = ['client/src', 'server', 'shared', 'scripts', 'plugin', 'test'];
const SOURCE = /\.(?:tsx?|m?js|mts|css)$/;

export function run(): number {
  console.log('\n=== source bytes ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  if (test('no source file holds a NUL byte', () => {
    let read = 0;
    const holding: string[] = [];
    for (const dir of DIRS) {
      for (const entry of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !SOURCE.test(entry.name)) continue;
        const file = path.join(entry.parentPath, entry.name);
        read++;
        if (fs.readFileSync(file).includes(0)) holding.push(path.relative(root, file).split(path.sep).join('/'));
      }
    }
    assert.ok(read > 100, `read only ${read} files, so the walk looked in the wrong place`);
    assert.deepStrictEqual(holding, [], `write the byte as \\0: ${holding.join(', ')}`);
  })) p++; else f++;

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}
