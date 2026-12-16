/**
 * Pins that the safe-session-id regex is spelled once, in `server/lib/session-id.ts` (#834). Six files each held a copy, with a "mirrors …" comment as the
 * only thing keeping them equal. Everything else under `server/` and `scripts/` calls `isSafeSessionId` or imports `SAFE_SESSION_ID_RE`.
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

const OWNER = 'server/lib/session-id.ts';
/** The charset anchored at the end: a wider pattern that merely contains the charset (a plugin name, an argv scan) is another rule, not a copy. */
const LITERAL = '[A-Za-z0-9._-]+$';

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The files, among `files` (repo-relative path → text), that spell the regex outside a comment, the owner excluded, sorted. */
export function scanCopies(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([rel, text]) => rel !== OWNER && stripComments(text).includes(LITERAL)).map(([rel]) => rel).sort();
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
  console.log('\n=== safe session id: one home ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const cases: [string, Record<string, string>, string[]][] = [
    ['a copy outside the owner counts', { 'server/api.ts': 'const ID_RE = /^[A-Za-z0-9._-]+$/;' }, ['server/api.ts']],
    ['an inline copy in a script counts', { 'scripts/x.ts': 'if (!/^[A-Za-z0-9._-]+$/.test(id)) die();' }, ['scripts/x.ts']],
    ['the owner does not count', { [OWNER]: 'export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;' }, []],
    ['a copy inside a comment does not count', { 'server/api.ts': '// was /^[A-Za-z0-9._-]+$/\n/* /^[A-Za-z0-9._-]+$/ */' }, []],
    ['a wider pattern over the same charset does not count', { 'server/api.ts': 'const R = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/;' }, []],
  ];
  for (const [name, files, want] of cases) {
    if (test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanCopies(files), want); })) p++; else f++;
  }

  if (test('under server/ and scripts/, only session-id.ts spells the regex', () => {
    const files: Record<string, string> = {};
    for (const dir of ['server', 'scripts']) {
      for (const abs of tsFiles(path.join(root, dir))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    const copies = scanCopies(files);
    assert.deepStrictEqual(copies, [], `import isSafeSessionId from ${OWNER} instead: ${copies.join(', ')}`);
  })) p++; else f++;

  if (test('the owner still spells it — the guard watches a live literal', () => {
    assert.ok(stripComments(fs.readFileSync(path.join(root, OWNER), 'utf8')).includes(LITERAL));
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
