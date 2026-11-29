/**
 * The Split view's inspector is one element whose `s` prop changes with the selection, so without a key React reuses it, and with it the
 * `SessionStopControl` inside: an armed "Really stop?" (and the last stop error) carried over to the next selected session, and one tap stopped it (#627).
 * The client tests never render, so this pins the key on the source: the inspector must be keyed by the selected session's id.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
function findRepoRoot(from: string): string {
  let dir = from;
  while (!fs.existsSync(path.join(dir, 'package.json'))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error('no package.json above ' + from);
    dir = up;
  }
  return dir;
}

const SPLIT = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), 'client/src/components/sessions/SplitView.tsx');

/** Drop `/* *\/` blocks and `//` line comments, so a key named only in a comment does not count. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The attribute text of every self-closing `<Tag … />` in `src`; up to `/>`, not the first `>`, since an arrow-function prop carries one. */
function openings(src: string, tag: string): string[] {
  return [...src.matchAll(new RegExp(`<${tag}\\b([\\s\\S]*?)\\/>`, 'g'))].map(m => m[1]);
}

export function run(): number {
  console.log('\nsplit inspector');
  let p = 0, f = 0;

  const src = stripComments(fs.readFileSync(SPLIT, 'utf8'));

  if (test('SplitView renders the inspector keyed by the selected session id, so a new selection drops an armed stop', () => {
    const sites = openings(src, 'Inspector');
    assert.ok(sites.length > 0, 'no <Inspector> render site found in SplitView.tsx');
    for (const attrs of sites) assert.match(attrs, /\bkey=\{selected\.id\}/, `<Inspector${attrs}> has no key={selected.id}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
