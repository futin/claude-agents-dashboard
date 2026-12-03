/**
 * Every synchronous `execFileSync` in the routine lock path passes a `timeout` (#721): `bootId()` and the wrapper-alive check run inside the lock step of
 * both `server/lib/routine-store.ts` and the plugin wrapper `plugin/lib/run-routine.mjs`, and a wedged `sysctl` or `ps` without one would hold that step —
 * and, on the server, the event loop — for as long as the child hangs.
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

const FILES = ['server/lib/routine-store.ts', 'plugin/lib/run-routine.mjs'];

/**
 * The text of every `execFileSync(...)` call in `src` that passes no `timeout`, each as written up to its balanced closing paren. Comments are blanked
 * first, so a call named in prose is not a call.
 */
export function untimedExecCalls(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: string[] = [];
  for (let at = code.indexOf('execFileSync('); at !== -1; at = code.indexOf('execFileSync(', at + 1)) {
    // An import or a type reference names it without calling it.
    if (/import\s*\{[^}]*$/.test(code.slice(Math.max(0, at - 200), at))) continue;
    let depth = 0, end = at + 'execFileSync'.length;
    for (; end < code.length; end++) {
      if (code[end] === '(') depth++;
      else if (code[end] === ')' && --depth === 0) break;
    }
    const call = code.slice(at, end + 1);
    if (!/\btimeout\s*:/.test(call)) out.push(call);
  }
  return out;
}

export function run(): number {
  console.log('\n=== exec timeouts (routine lock path) ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  for (const rel of FILES) {
    if (test(`${rel}: every execFileSync call passes a timeout`, () => {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(src.includes('execFileSync('), `${rel} no longer calls execFileSync — retarget this guard`);
      assert.deepStrictEqual(untimedExecCalls(src), []);
    })) p++; else f++;
  }

  if (test('mirror: a sysctl call without a timeout is caught; one with it, and one only in a comment, are not', () => {
    const bare = "const out = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' });";
    assert.deepStrictEqual(untimedExecCalls(bare), ["execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' })"]);
    assert.deepStrictEqual(untimedExecCalls("execFileSync('sysctl', ['-n', String(x)], { encoding: 'utf8', timeout: 2000 });"), []);
    assert.deepStrictEqual(untimedExecCalls("// execFileSync('sysctl', [])\nimport { execFileSync, spawn } from 'node:child_process';"), []);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
