/**
 * Escape, the scrim and Back leave an overlay by one rule, and `client/src/hooks/useOverlayExit.ts` is its only copy (#945). It was written out by hand in
 * each overlay before: #376 fixed one copy, and the two others lost typed text for two weeks more until #484. So nothing else may call `useBackClose`, the
 * half of the rule that owns the browser history. An overlay that needs Back takes the whole hook, and with it the question whether it must stay open.
 *
 * Source text, not behaviour: the mounted suites of the overlays test what the exits do.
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

const HOME = 'client/src';
const HOOK = 'hooks/useOverlayExit.ts';

/** Files that call `useBackClose` themselves and are right to, each with why. */
const ALLOWED: Record<string, string> = {
  'components/ReleasesDrawer.tsx': 'its Escape and scrim belong to ui-kit, and it holds no text'
};

/** A call, not the hook's own definition. */
const CALL = /(?<!function\s+)\buseBackClose\s*\(/;

/** What is wrong with `files` (path under client/src → source), one line each. */
export function problems(files: Map<string, string>, allowed: Record<string, string> = ALLOWED): string[] {
  const out: string[] = [];
  for (const [file, src] of files) {
    if (!CALL.test(src) || file === HOOK || file in allowed) continue;
    out.push(`${file}: calls useBackClose — use useOverlayExit, which owns Escape, the scrim and Back together`);
  }
  if (!CALL.test(files.get(HOOK) ?? '')) out.push(`${HOOK}: does not call useBackClose — this guard is looking in the wrong place`);
  for (const file of Object.keys(allowed)) if (!CALL.test(files.get(file) ?? '')) out.push(`${file}: is allowed but does not call useBackClose — drop it`);
  return out;
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sources(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

export function run(): number {
  console.log('\n=== guard: one copy of the overlay exit rule ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(test('only useOverlayExit calls useBackClose', () => {
    const root = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), HOME);
    const files = new Map(sources(root).map(file => [path.relative(root, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]));
    assert.ok(files.size > 100, `only ${files.size} files found: looking in the wrong place`);
    const wrong = problems(files);
    assert.strictEqual(wrong.length, 0, `\n    ${wrong.join('\n    ')}`);
  }));

  tally(test('scanner: reports a new caller, a hook that calls nothing and an exception without a call; the definition is no call', () => {
    const files = new Map([
      ['hooks/useBackClose.ts', 'export function useBackClose(onClose: () => void): void {}'],
      [HOOK, 'export const x = 1;'],
      ['components/New.tsx', 'useBackClose(onClose);'],
      ['components/Old.tsx', '<p />'],
      ['components/Fine.tsx', 'useBackClose (onClose);']
    ]);
    const found = problems(files, { 'components/Old.tsx': 'why', 'components/Fine.tsx': 'why' });
    assert.deepStrictEqual(found.map(l => l.split(':')[0]), ['components/New.tsx', HOOK, 'components/Old.tsx']);
  }));

  console.log(`\noverlay-exit: ${p} passed, ${f} failed`);
  return f;
}
