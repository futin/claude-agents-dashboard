/**
 * The row that warns of a gone folder and the resume that is refused for one must ask one module (`server/lib/session-folder.ts`). With a second check of its
 * own, either could change its rule and every suite would stay green, while the board promised a resume the server refuses. Both must also ask it without a
 * synchronous stat, which never returns on a dead network drive and stops the server.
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
  if (/\bisFolder\b/.test(src)) return 'uses isFolder, which is synchronous';
  if (!/import \{[^}]*\baskFolder\b[^}]*\} from '\.\/session-folder\.js'/.test(src)) return 'does not import askFolder from session-folder.js';
  return /function askResumeFolder\b[\s\S]*?\baskFolder\(cwd\)[\s\S]*?\n\}/.test(src) ? null : 'askResumeFolder does not call askFolder(cwd)';
}

/** Why `scan.ts` (its text) does not take the row's mark from the shared check, or null. */
export function rowStray(src: string): string | null {
  if (!/import \{[^}]*\bfolderGoneOf\b[^}]*\} from '\.\/session-folder\.js'/.test(src)) return 'does not import folderGoneOf from session-folder.js';
  const sets = src.match(/\bfolderGone\s*[=:](?!=).*/g) ?? [];
  return sets.length === 1 && /=\s*folderGoneOf\(/.test(sets[0]) ? null : `sets folderGone from: ${sets.join(' | ') || 'nothing'}`;
}

/** The files under `server/` that run a scan or build a row, and so must hand it `folderStands`: without it the row stats the folder itself. */
const ROW_CALLERS = ['scan-snapshot.ts', 'session-row.ts'];

export function run(): number {
  console.log('\n=== one folder check for the row and the refusal ===\n');
  let p = 0, f = 0;
  const lib = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), 'server', 'lib');
  const read = (name: string) => fs.readFileSync(path.join(lib, name), 'utf8');

  if (test('scanner: a check of its own is found in either file', () => {
    const imp = "import { askFolder } from './session-folder.js';\n";
    const body = "async function askResumeFolder(rid) {\n  return cwd ? askFolder(cwd) : 'gone';\n}";
    assert.strictEqual(refusalStray(imp + body), null);
    assert.match(refusalStray("import { statSync } from 'node:fs';\n" + imp + body)!, /disk itself/);
    assert.match(refusalStray(body)!, /does not import/);
    assert.match(refusalStray(imp + body.replace('askFolder(cwd)', 'known.has(cwd)'))!, /does not call/);
    assert.match(refusalStray(imp + body + '\nisFolder(cwd);')!, /synchronous/);
    const row = "import { folderGoneOf } from './session-folder.js';\n";
    assert.strictEqual(rowStray(row + 'const folderGone = folderGoneOf({ cwd });'), null);
    assert.match(rowStray(row + 'const folderGone = exists(cwd) ? null : { path: cwd };')!, /sets folderGone from/);
    assert.match(rowStray(row)!, /nothing/);
  })) p++; else f++;

  if (test('resume-target.ts refuses through askFolder', () => assert.strictEqual(refusalStray(read('resume-target.ts')), null))) p++; else f++;
  if (test('scan.ts marks through folderGoneOf', () => assert.strictEqual(rowStray(read('scan.ts')), null))) p++; else f++;

  if (test('every caller of the scan or the row hands it the answer', () => {
    const callers = fs.readdirSync(lib).filter(n => n.endsWith('.ts') && n !== 'scan.ts' && /\b(scanSessions|sessionFromRef)\(/.test(read(n)));
    assert.deepStrictEqual(callers.sort(), ROW_CALLERS);
    for (const n of ROW_CALLERS) assert.match(read(n), /\bfolderStands\b/, n);
    assert.doesNotMatch(fs.readFileSync(path.join(lib, '..', 'api.ts'), 'utf8'), /\b(scanSessions|sessionFromRef)\(/, 'api.ts goes through one of them');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
