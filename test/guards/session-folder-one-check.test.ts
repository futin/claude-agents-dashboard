/**
 * The row that warns of a gone folder and the resume that is refused for one must ask one function (`server/lib/session-folder.ts`). With a second check of its
 * own, either could change its rule and every suite would stay green, while the board promised a resume the server refuses.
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

/** Why `resume-target.ts` (its text) does not ask the shared check, or null. */
export function refusalStray(src: string): string | null {
  if (/\bfrom 'node:fs|\bimport\('node:fs/.test(src)) return 'reads the disk itself';
  if (!/import \{[^}]*\bisFolder\b[^}]*\} from '\.\/session-folder\.js'/.test(src)) return 'does not import isFolder from session-folder.js';
  return /function folderRefusal\b[\s\S]*?\bisFolder\(cwd\)[\s\S]*?\n\}/.test(src) ? null : 'folderRefusal does not call isFolder(cwd)';
}

/** Why `scan.ts` (its text) does not take the row's mark from the shared check, or null. */
export function rowStray(src: string): string | null {
  if (!/import \{[^}]*\bfolderGoneOf\b[^}]*\} from '\.\/session-folder\.js'/.test(src)) return 'does not import folderGoneOf from session-folder.js';
  const sets = src.match(/\bfolderGone\s*[=:](?!=).*/g) ?? [];
  return sets.length === 1 && /=\s*folderGoneOf\(/.test(sets[0]) ? null : `sets folderGone from: ${sets.join(' | ') || 'nothing'}`;
}

export function run(): number {
  console.log('\n=== one folder check for the row and the refusal ===\n');
  let p = 0, f = 0;
  const lib = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), 'server', 'lib');
  const read = (name: string) => fs.readFileSync(path.join(lib, name), 'utf8');

  if (test('scanner: a check of its own is found in either file', () => {
    const imp = "import { isFolder } from './session-folder.js';\n";
    const body = 'function folderRefusal(cwd) {\n  return isFolder(cwd) ? null : no;\n}';
    assert.strictEqual(refusalStray(imp + body), null);
    assert.match(refusalStray("import { statSync } from 'node:fs';\n" + imp + body)!, /disk itself/);
    assert.match(refusalStray(body)!, /does not import/);
    assert.match(refusalStray(imp + body.replace('isFolder(cwd)', 'known.has(cwd)'))!, /does not call/);
    const row = "import { folderGoneOf } from './session-folder.js';\n";
    assert.strictEqual(rowStray(row + 'const folderGone = folderGoneOf({ cwd });'), null);
    assert.match(rowStray(row + 'const folderGone = exists(cwd) ? null : { path: cwd };')!, /sets folderGone from/);
    assert.match(rowStray(row)!, /nothing/);
  })) p++; else f++;

  if (test('resume-target.ts refuses through isFolder', () => assert.strictEqual(refusalStray(read('resume-target.ts')), null))) p++; else f++;
  if (test('scan.ts marks through folderGoneOf', () => assert.strictEqual(rowStray(read('scan.ts')), null))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
