/**
 * A held directory listing is dropped together with every listing below it (#863): the walks hold `<project>/<session>/subagents` and never
 * `<project>/<session>`, so a delete of one key leaves the listings under a deleted folder held until the server restarts. `dropTree` is the one place in
 * `server/lib/dir-cache.ts` that may delete from the map, and the test reset the one that may clear it. Derived from the source.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'server', 'lib', 'dir-cache.ts');

/** Every `held.delete(` and `held.clear(` in the source, as `<top-level function>: <method>`. Comments are stripped first. */
export function drops(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: string[] = [];
  let fn = '(module)';
  for (const line of code.split('\n')) {
    fn = /^(?:export )?(?:async )?function (\w+)/.exec(line)?.[1] ?? fn;
    for (const m of line.matchAll(/\bheld\s*\.\s*(delete|clear)\s*\(/g)) out.push(`${fn}: ${m[1]}`);
    if (line.startsWith('}')) fn = '(module)';
  }
  return out;
}

export function run(): number {
  console.log('\n=== dir-cache.ts drops a listing only through dropTree ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner names the function around a delete or a clear, and passes comments and other maps', () => {
    assert.deepStrictEqual(drops('function a(): void {\n  held.delete(x);\n}\nheld.clear();'), ['a: delete', '(module): clear']);
    assert.deepStrictEqual(drops('// held.delete(x)\n/* held.clear() */\nother.delete(x);'), []);
  }));

  r(test('held.delete stands only in dropTree, held.clear only in resetDirCache', () => {
    const allowed = ['dropTree: delete', 'resetDirCache: clear'];
    const found = drops(fs.readFileSync(FILE, 'utf8'));
    assert.deepStrictEqual(found.filter(d => !allowed.includes(d)), [], 'drop a listing with dropTree(dir), which takes the listings below it along');
    for (const a of allowed) assert.ok(found.includes(a), `${a} not found: the guard no longer reads the code it is about`);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
