/**
 * Pins the one home of the user-correction rule: `createCorrectionCounter` in `server/lib/transcript-text.ts`, which `/kaizen` runs as the generated
 * `plugin/lib/transcript-text.mjs`. The rule used to be written once in analyze.ts and once in kaizen.mjs, and a fix for counting a compaction's replayed
 * records twice missed it two times (#174, #751) while the parity tests agreed on the wrong number (#869). No other file may declare its patterns.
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

const HOMES = ['plugin/lib/transcript-text.mjs', 'server/lib/transcript-text.ts'];
const DECLARES = /\b(?:const|let|var)\s+(?:CORRECTION_RE|HARNESS_TURN_RE)\b/;

/** The files, among `files` (repo-relative path → text), that declare one of the rule's patterns, sorted. */
function declarers(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([, text]) => DECLARES.test(text)).map(([rel]) => rel).sort();
}

function sources(root: string, dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sources(root, rel, out);
    else if (/\.(?:ts|mjs)$/.test(entry.name)) out[rel] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

export function run(): number {
  console.log('\n=== correction counter ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  if (test('scanner: a declaration of either pattern counts, a use does not', () => {
    assert.deepStrictEqual(declarers({
      'a.ts': 'const CORRECTION_RE = /no/;', 'b.mjs': 'export const HARNESS_TURN_RE = /x/;', 'c.ts': 'if (CORRECTION_RE.test(t)) n++;', 'd.ts': 'const MY_CORRECTION_RE = /x/;'
    }), ['a.ts', 'b.mjs']);
  })) p++; else f++;

  if (test('only transcript-text declares the correction patterns under server/, plugin/ and scripts/', () => {
    const files = Object.assign({}, ...['server', 'plugin', 'scripts'].map(dir => sources(root, dir))) as Record<string, string>;
    assert.deepStrictEqual(declarers(files), HOMES, 'count corrections with createCorrectionCounter (server/lib/transcript-text.ts) instead of a second copy of the rule');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
