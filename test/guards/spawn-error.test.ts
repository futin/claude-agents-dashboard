/**
 * Every `spawnSync(` reads `.error` (#954). `spawnSync` does not throw when a program cannot start: it returns `status: null` and puts the reason in `.error`, so
 * a caller that reads only `status` reports the wrong failure, or none at all. `scripts/tailnet.ts` told people to log in to Tailscale when its CLI had never run.
 *
 * The rule is textual: the word `error` in the line of the call or the {@link WINDOW} lines after it, comment lines aside. It finds a call that forgot, and
 * does not prove that one which mentions the word handles it well.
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

const FOLDERS = ['scripts', 'server', 'shared', 'plugin'];
const WINDOW = 19;

/** Calls that are right without `.error`, found by the text of their line, so that an edit above them moves nothing here. */
const EXCEPTIONS: { file: string; call: string; why: string }[] = [
  {
    file: 'plugin/skills/git-sync/tools/git-sync.mjs',
    call: "spawnSync('node', ['--version']",
    why: 'a `node` that does not start gives no version to compare with .nvmrc, so there is nothing to warn about'
  }
];

const isComment = (line: string): boolean => /^\s*(\/\/|\/?\*)/.test(line);

/** The calls in `src` that never mention `error`: 1-based line number and the line's text. */
export function silentSpawns(src: string): { line: number; text: string }[] {
  const lines = src.split('\n').map(line => (isComment(line) ? '' : line));
  return lines.flatMap((text, i) =>
    text.includes('spawnSync(') && !/\berror\b/.test(lines.slice(i, i + 1 + WINDOW).join('\n')) ? [{ line: i + 1, text: text.trim() }] : []);
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'test' ? [] : sourceFiles(full);
    return /\.(ts|mjs|js)$/.test(e.name) ? [full] : [];
  });
}

export function run(): number {
  console.log('\n=== spawnSync callers read .error ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const sources = FOLDERS.flatMap(dir => sourceFiles(path.join(root, dir)))
    .map(abs => ({ rel: path.relative(root, abs).split(path.sep).join('/'), src: fs.readFileSync(abs, 'utf8') }));
  const silent = sources.flatMap(({ rel, src }) => silentSpawns(src).map(call => ({ rel, ...call })));
  const excepted = (call: { rel: string; text: string }): boolean => EXCEPTIONS.some(e => e.file === call.rel && call.text.includes(e.call));

  if (test('every spawnSync( under scripts/, server/, shared/ and plugin/ reads .error, or is excepted with a reason', () => {
    assert.ok(sources.some(({ src }) => src.includes('spawnSync(')), 'no spawnSync( found at all — retarget this guard');
    assert.deepStrictEqual(silent.filter(call => !excepted(call)).map(call => `${call.rel}:${call.line}`), [],
      'read `.error` too: a program that cannot start leaves `status` null and its reason only there');
  })) p++; else f++;

  if (test('every exception still names a call that needs it', () => {
    assert.deepStrictEqual(EXCEPTIONS.filter(e => !silent.some(call => call.rel === e.file && call.text.includes(e.call))).map(e => `${e.file}: ${e.call}`), []);
  })) p++; else f++;

  if (test('mirror: a call that reads only status is caught by line; one that reads error, and one in a comment, are not', () => {
    const caught = (src: string): number[] => silentSpawns(src).map(call => call.line);
    assert.deepStrictEqual(caught("const x = 1;\nconst { status } = spawnSync('ls');\nif (status !== 0) fail();"), [2]);
    assert.deepStrictEqual(caught("const { status, error } = spawnSync('ls');"), []);
    assert.deepStrictEqual(caught("const r = spawnSync('ls');\nif (r.error) throw r.error;"), []);
    assert.deepStrictEqual(caught("// spawnSync('ls')\n/** spawnSync('ls') */\n * spawnSync('ls')"), []);
    assert.deepStrictEqual(caught("const r = spawnSync('ls');\n// an error is not read here"), [1], 'a comment is no reading of .error');
    assert.deepStrictEqual(caught("const r = spawnSync('ls');\nconst errors = [];"), [1], 'another word that holds "error"');
    const apart = (lines: number): string => `const r = spawnSync('ls');${'\n'.repeat(lines)}if (r.error) throw r.error;`;
    assert.deepStrictEqual([caught(apart(WINDOW)), caught(apart(WINDOW + 1))], [[], [1]]);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
