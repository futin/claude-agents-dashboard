/**
 * How old a usage reading may be is decided in one function, and every read asks it. #549 put the check only where a fetch had failed, so `state()` went on
 * serving an hours-old reading as `ok` (#861).
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const LIB = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'server', 'lib');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The code lines that use STALE_MAX_MS, its own declaration and imports left out. */
export function staleUses(src: string): string[] {
  return stripComments(src).split('\n').map(l => l.trim())
    .filter(l => /\bSTALE_MAX_MS\b/.test(l) && !/^(?:export )?const STALE_MAX_MS\b/.test(l) && !/^import\b/.test(l));
}

export function run(): number {
  console.log('\n=== usage reading age: one check, asked on every read ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scan skips comments, imports and the declaration', () => {
    const src = "import { STALE_MAX_MS } from './usage.js';\n/** {@link STALE_MAX_MS} */\n"
      + "export const STALE_MAX_MS = 5;\nif (age <= STALE_MAX_MS) go(); // STALE_MAX_MS\n";
    assert.deepStrictEqual(staleUses(src), ['if (age <= STALE_MAX_MS) go();']);
  }));

  r(test('STALE_MAX_MS is compared in one place in server/lib, inside youngEnough', () => {
    const uses = (fs.readdirSync(LIB, { recursive: true }) as string[]).filter(n => n.endsWith('.ts'))
      .flatMap(n => staleUses(fs.readFileSync(path.join(LIB, n), 'utf8')).map(l => `${n}: ${l}`));
    assert.strictEqual(uses.length, 1, `expected one use, found:\n    ${uses.join('\n    ')}`);
    assert.match(stripComments(fs.readFileSync(path.join(LIB, 'usage.ts'), 'utf8')), /function youngEnough\([^)]*\)[^{]*\{[^}]*\bSTALE_MAX_MS\b[^}]*\}/);
  }));

  r(test('state() and missed() both ask youngEnough', () => {
    const code = stripComments(fs.readFileSync(path.join(LIB, 'usage.ts'), 'utf8'));
    const state = /^ {4}state\(\) \{\n([\s\S]*?)^ {4}\},/m.exec(code)?.[1];
    const missed = /^ {2}function missed\(\)[^{]*\{\n([\s\S]*?)^ {2}\}/m.exec(code)?.[1];
    assert.ok(state && missed, 'state() or missed() not found in usage.ts');
    assert.match(state, /\byoungEnough\(/, 'state() serves a reading without asking its age');
    assert.match(missed, /\byoungEnough\(/, 'missed() keeps a reading without asking its age');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
