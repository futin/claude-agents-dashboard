/**
 * Every synchronous `execFileSync` in the routine lock path passes a `timeout` (#721): `bootId()` and the wrapper-alive check run inside the lock step of
 * both `server/lib/routine-store.ts` and the plugin wrapper `plugin/lib/run-routine.mjs`, and a wedged `sysctl` or `ps` without one would hold that step —
 * and, on the server, the event loop — for as long as the child hangs.
 *
 * The same path compares boot ids only through `sameBoot` (shared/routine-file.ts) and never reads the boot time (#853): macOS moves that value with the
 * wall clock, and a hand-written `===` beside it read a live wrapper's lock as another boot's.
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

/** The boot-time sysctl key, split so this file does not name it: a search for the key finds only real uses. */
const BOOT_TIME_KEY = ['kern', 'boottime'].join('.');

/** Every line of `src` that names the boot-time key (comments too) or puts a `bootId` directly beside `===` or `!==`. */
export function bootIdFaults(src: string): string[] {
  const compared = /\bbootId\b(?:\(\))?\s*[!=]==|[!=]==\s*(?:[\w$]+\??\.)*bootId\b/;
  return src.split('\n').filter(l => l.includes(BOOT_TIME_KEY) || compared.test(l)).map(l => l.trim());
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.(ts|mjs|js)$/.test(e.name) ? [full] : [];
  });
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
    const bare = "const out = execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' });";
    assert.deepStrictEqual(untimedExecCalls(bare), ["execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' })"]);
    assert.deepStrictEqual(untimedExecCalls("execFileSync('sysctl', ['-n', String(x)], { encoding: 'utf8', timeout: 2000 });"), []);
    assert.deepStrictEqual(untimedExecCalls("// execFileSync('sysctl', [])\nimport { execFileSync, spawn } from 'node:child_process';"), []);
  })) p++; else f++;

  if (test('server/, shared/ and the wrapper never read the boot time and compare a bootId only through sameBoot (#853)', () => {
    const files = [...sourceFiles(path.join(root, 'server')), ...sourceFiles(path.join(root, 'shared')), path.join(root, 'plugin/lib/run-routine.mjs')];
    const holders = files.filter(file => /\bbootId\b/.test(fs.readFileSync(file, 'utf8')));
    assert.ok(holders.length >= 3, 'bootId is gone from the routine files — retarget this guard');
    assert.deepStrictEqual(files.flatMap(file => bootIdFaults(fs.readFileSync(file, 'utf8')).map(l => `${path.relative(root, file)}: ${l}`)), []);
  })) p++; else f++;

  if (test('mirror: the boot-time key and each hand-written bootId comparison are caught; sameBoot and a null check are not', () => {
    for (const bad of [`execFileSync('sysctl', ['-n', '${BOOT_TIME_KEY}'])`, `// ${BOOT_TIME_KEY}`, 'if (held.bootId !== mine) return null;',
      'mine === held?.bootId', 'x === this.bootId', 'bootId() === held']) assert.deepStrictEqual(bootIdFaults(bad), [bad]);
    for (const good of ['sameBoot(held.bootId, mine)', 'held.bootId != null', 'if (bootMemo !== null) return bootMemo;', 'const mine = bootId();']) {
      assert.deepStrictEqual(bootIdFaults(good), []);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
