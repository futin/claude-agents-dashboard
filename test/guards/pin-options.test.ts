/**
 * Pins that no `server/` file but `server/lib/management.ts` calls `pinListOptions(` (#662). The sync builder sweeps the desktop store and reads the cwd
 * cache, so a caller that reaches it without first awaiting the startup warms does their whole pass inline on the event loop. Every other reader goes
 * through `readyPinListOptions` / `pinResolveOptions`, which await `pinWarmsReady()` first.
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

const OWNER = 'server/lib/management.ts';

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The files, among `files` (repo-relative path → text), that call `pinListOptions(` outside a comment, the owner excluded, sorted. */
export function scanCallers(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([rel, text]) => rel !== OWNER && /(?<![\w$.])pinListOptions\s*\(/.test(stripComments(text)))
    .map(([rel]) => rel).sort();
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== pin options ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const cases: [string, Record<string, string>, string[]][] = [
    ['a call outside management.ts counts', { 'server/api.ts': 'const o = pinListOptions(getPinnedProjects());' }, ['server/api.ts']],
    ['a call inside management.ts does not count', { [OWNER]: 'return pinListOptions(pins);' }, []],
    ['a call inside a line comment does not count', { 'server/api.ts': '// was pinListOptions(getPinnedProjects())' }, []],
    ['a call inside a block comment does not count', { 'server/api.ts': '/** builds what pinListOptions(pins) built */' }, []],
    ['the awaited entries do not count', { 'server/api.ts': 'await readyPinListOptions(p); await pinResolveOptions(p);' }, []],
    ['a method of the same name does not count', { 'server/api.ts': 'mgmt.pinListOptions(p);' }, []],
  ];
  for (const [name, files, want] of cases) {
    if (test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanCallers(files), want); })) p++; else f++;
  }

  if (test('under server/, only management.ts calls pinListOptions(', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    const stray = scanCallers(files);
    assert.deepStrictEqual(stray, [], `await readyPinListOptions / pinResolveOptions instead: ${stray.join(', ')}`);
  })) p++; else f++;

  if (test('management.ts still calls it — the guard watches a live name', () => {
    const src = stripComments(fs.readFileSync(path.join(root, OWNER), 'utf8'));
    assert.ok(/(?<![\w$.])pinListOptions\s*\(/.test(src));
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
