/**
 * Pins that only `server/lib/install-record.ts` compares an install record's scope with `user` (#1011). The rule "the user record, else the first" had three
 * hand-written copies, and one that forgets it reads the wrong install folder of a plugin installed at two scopes. Everything else calls `pickInstallRecord`.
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

const OWNER = 'server/lib/install-record.ts';
const ROOTS = ['server', 'scripts', 'plugin'];
/** `x.scope === 'user'`, `x['scope'] == "user"`, a bare destructured `scope`, their negations, and each with the literal first. */
const SCOPE = String.raw`\bscope(?:['"]\])?`;
const COMPARES = new RegExp(String.raw`${SCOPE}\s*[!=]==?\s*(['"\x60])user\1|(['"\x60])user\2\s*[!=]==?\s*[\w$.?()\s[\]'"]*${SCOPE}`);

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The files, among `files` (repo-relative path → text), that compare a scope with `user` outside a comment, sorted. */
export function scanScopeCompares(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([, text]) => COMPARES.test(stripComments(text))).map(([rel]) => rel).sort();
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(abs, out);
    else if (/\.(?:ts|mts|js|mjs|cjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== install record scope ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const cases: [string, string, boolean][] = [
    ['a member compare counts', "entries.find(e => e?.scope === 'user')", true],
    ['a cast member compare counts', "(e as any).scope === 'user'", true],
    ['double quotes and == count', 'e.scope == "user"', true],
    ['a bracket access counts', "e['scope'] === 'user'", true],
    ['a destructured scope counts', "entries.find(({ scope }) => scope === 'user')", true],
    ['a negation counts', "entries.filter(e => e.scope !== 'user')", true],
    ['the literal first counts', "entries.find(e => 'user' === e.scope)", true],
    ['another scope value does not count', "opts.scope === 'main'", false],
    ['another field does not count', "rec.type === 'user'", false],
    ['a comment does not count', "// e.scope === 'user'", false],
  ];
  for (const [name, text, want] of cases) {
    if (test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanScopeCompares({ 'server/x.ts': text }), want ? ['server/x.ts'] : []); })) p++; else f++;
  }

  if (test(`under ${ROOTS.join(', ')}, only ${OWNER} compares a scope with 'user'`, () => {
    const files: Record<string, string> = {};
    for (const dir of ROOTS) {
      for (const abs of sourceFiles(path.join(root, dir))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    // The owner itself must be found, so the guard is seen to watch a live rule.
    assert.deepStrictEqual(scanScopeCompares(files), [OWNER], 'call pickInstallRecord instead');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
