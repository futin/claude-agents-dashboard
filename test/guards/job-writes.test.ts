/**
 * Pins that a routine save says which version of the file it replaces (#860). `writeJob` checks that right before its rename; `'present'` is the one
 * expectation that overwrites whatever is there, so a caller that picks it loses an edit made since it read the file. Only `serveRoutineWrite` may, for a
 * request that names no mtime (an older client). The last argument must be spelled out at the call, so an expectation held in a variable fails too.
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

/** The one unchecked write: its function, and the exact argument that makes it unchecked only when the request names no mtime. */
const UNCHECKED = { fn: 'serveRoutineWrite', arg: "body.mtimeMs === undefined ? 'present' : { mtimeMs: body.mtimeMs }" };
const CHECKED = /^('absent'|\{ mtimeMs: [\w.]+ \})$/;

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The last top-level argument of the call whose `(` is at `open`. Quotes are not parsed: a bracket or comma inside a string argument would misread. */
function lastArg(src: string, open: number): string {
  let depth = 0, from = open + 1;
  for (let i = open; i < src.length; i++) {
    if ('([{'.includes(src[i])) depth++;
    else if (')]}'.includes(src[i]) && --depth === 0) return src.slice(from, i).trim();
    else if (src[i] === ',' && depth === 1) from = i + 1;
  }
  return '';
}

/** Every `writeJob(` call among `files` (path → text) whose expectation is neither checked nor the allowed one, as `file fn: argument`. */
function strayWrites(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    const src = stripComments(text);
    for (const m of src.matchAll(/(?<!function\s+)(?<![\w$.])writeJob\s*\(/g)) {
      const arg = lastArg(src, m.index + m[0].length - 1).replace(/\s+/g, ' ');
      const fn = [...src.slice(0, m.index).matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].at(-1)?.[1] ?? '(top level)';
      if (CHECKED.test(arg) || (fn === UNCHECKED.fn && arg === UNCHECKED.arg)) continue;
      out.push(`${file} ${fn}: ${arg}`);
    }
  }
  return out;
}

export function run(): number {
  console.log('\n=== job writes: every save says which version it replaces ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files: Record<string, string> = {};
  for (const rel of fs.readdirSync(path.join(root, 'server'), { recursive: true }) as string[]) {
    if (rel.endsWith('.ts')) files[`server/${rel.split(path.sep).join('/')}`] = fs.readFileSync(path.join(root, 'server', rel), 'utf8');
  }

  tally(test("under server/, only serveRoutineWrite writes 'present', and only for a request without mtimeMs", () => {
    assert.deepStrictEqual(strayWrites(files), []);
  }));

  tally(test('the guard watches a live name: server/api.ts still holds the allowed write', () => {
    assert.ok(files['server/api.ts'].includes(`writeJob(dir, name, body.text, ${UNCHECKED.arg})`));
  }));

  tally(test("'present' elsewhere, unconditional in the allowed function, or behind a variable is reported; a checked write or a comment is not", () => {
    const at = (fn: string, call: string) => strayWrites({ 'server/x.ts': `export async function ${fn}(): Promise<void> {\n  ${call}\n}` });
    assert.deepStrictEqual(at('serveNew', "writeJob(dir, f(a, b), text, 'present');"), ["server/x.ts serveNew: 'present'"]);
    assert.deepStrictEqual(at('serveNew', `writeJob(dir, name, text, ${UNCHECKED.arg});`), [`server/x.ts serveNew: ${UNCHECKED.arg}`]);
    assert.deepStrictEqual(at(UNCHECKED.fn, "writeJob(dir, name, text, 'present');"), [`server/x.ts ${UNCHECKED.fn}: 'present'`]);
    assert.deepStrictEqual(at('serveNew', 'writeJob(dir, name, text, expect);'), ['server/x.ts serveNew: expect']);
    for (const ok of ["writeJob(dir, name, text, 'absent');", 'writeJob(dir, name, text, { mtimeMs: stored.mtimeMs });', "// writeJob(dir, name, text, 'present')"]) {
      assert.deepStrictEqual(at('serveNew', ok), [], ok);
    }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
