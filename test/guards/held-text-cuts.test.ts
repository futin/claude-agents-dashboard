/**
 * The remote-answer stores hold text for a browser that cannot see the rest of it, so a cut must be news: `cutText` (`server/lib/wait-store.ts`) returns
 * whether anything was lost, and the caller says so — a plan by `truncated`, a question by its last `…`. A bare `.slice(0, <cap>)` says nothing, which is how
 * a plan over 20,000 characters was offered for judgement as if it were whole (#865). So one in a store fails here, unless the list below says why nobody is
 * misled by it.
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

const STORES = ['plans', 'pending', 'messages', 'permissions'].map(name => `server/lib/${name}.ts`);

const TYPED = 'text typed in the browser, whose box has the same limit (test/guards/client-server-caps.test.ts), so only a forged request is cut';
/** `<file>: <cap>` → why the silent cut is right. */
const ALLOWED: Record<string, string> = {
  'server/lib/plans.ts: FEEDBACK_CAP': TYPED,
  'server/lib/messages.ts: TEXT_CAP': TYPED,
  'server/lib/permissions.ts: MESSAGE_CAP': 'a one-line notice from the hook, not text a person is asked to judge'
};

/** The end of every cut from the start of a string (`slice`, `substring`, `substr`) in `src`, comments left out. */
export function silentCuts(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return [...code.matchAll(/\.(?:slice|substring|substr)\(\s*0\s*,\s*([^)]+?)\s*\)/g)].map(m => m[1]);
}

export function run(): number {
  console.log('\n=== guard: a store never shortens held text in silence ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const found = STORES.flatMap(rel => silentCuts(fs.readFileSync(path.join(root, rel), 'utf8')).map(cap => `${rel}: ${cap}`));

  if (test('scanner: finds a cut by constant, number or expression, and leaves comments, other slices and cutText alone', () => {
    assert.deepStrictEqual(silentCuts('a.slice(0, PLAN_CAP); b?.substring( 0 , 200 ); c.trim().slice(0, CAP - 1)'), ['PLAN_CAP', '200', 'CAP - 1']);
    assert.deepStrictEqual(silentCuts('// a.slice(0, CAP)\n/* b.slice(0, CAP) */ c.slice(1); d.slice(1, CAP); cutText(e, CAP);'), []);
  })) p++; else f++;

  if (test('every cut in the four stores goes through cutText, or is listed with its reason', () => {
    const stray = found.filter(cut => !(cut in ALLOWED));
    assert.deepStrictEqual(stray, [], `use cutText and tell the reader, or list the cut with a reason:\n    ${stray.join('\n    ')}`);
  })) p++; else f++;

  if (test('every listed cut still exists', () => {
    assert.deepStrictEqual(Object.keys(ALLOWED).filter(cut => !found.includes(cut)), []);
  })) p++; else f++;

  console.log(`\nheld-text-cuts: ${p} passed, ${f} failed`);
  return f;
}
