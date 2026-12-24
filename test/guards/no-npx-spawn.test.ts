/**
 * No suite launches a child through `npx`. npm writes its own notices to the child's stderr, and under `pnpm test` it always looks for one, because
 * `test/tmp-root.ts` hands the run a fresh `$HOME`: on a machine whose npm is behind, every `npx` child printed "New major version of npm available!" and
 * the cases that pin stderr byte for byte failed there while CI stayed green. `test/tsx-child.ts`'s `runTsx` runs a script with Node and tsx's loader
 * instead. Derived from the source: every `.ts`/`.mts`/`.mjs`/`.js` file under `test/` and `plugin/` is read, so a new copy fails here by file name.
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
const SELF = 'test/guards/no-npx-spawn.test.ts';

/** How many calls in `src` launch `npx`: `spawn`, `spawnSync`, `execFile`, `execFileSync` with `'npx'` as the program, and `exec`/`execSync` with a
 * command line that starts with `npx `. Comments are stripped first; `npx` as data (an MCP server's `command`, an argv element) is not a launch. */
export function npxSpawns(src: string): number {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const program = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*(['"`])npx\1/g;
  const line = /\b(?:exec|execSync)\s*\(\s*(['"`])npx\s/g;
  return [...code.matchAll(program)].length + [...code.matchAll(line)].length;
}

/** Every script file under `root` (repo-relative), node_modules skipped, sorted. */
function sources(root: string): string[] {
  return (fs.readdirSync(path.join(ROOT, root), { recursive: true }) as string[])
    .map(n => n.split(path.sep).join('/'))
    .filter(n => !n.split('/').includes('node_modules') && /\.(?:ts|mts|mjs|js)$/.test(n))
    .map(n => `${root}/${n}`)
    .sort();
}

export function run(): number {
  console.log('\n=== no suite launches a child through npx ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner counts each way of launching npx', () => {
    assert.strictEqual(npxSpawns("spawnSync('npx', ['tsx', file]);"), 1);
    assert.strictEqual(npxSpawns('spawn("npx", args); execFileSync(`npx`, []); execFile(\'npx\', [], cb);'), 3);
    assert.strictEqual(npxSpawns("execSync('npx tsx scripts/a.ts'); exec(\"npx vite\", cb);"), 2);
  }));

  r(test('the scanner passes npx as data, other programs and comments', () => {
    assert.strictEqual(npxSpawns("const server = { command: 'npx', args: ['-y', 'pkg'] };"), 0);
    assert.strictEqual(npxSpawns("for (const a of [['npx', '-y', 'x']]) spawnSync(process.execPath, a);"), 0);
    assert.strictEqual(npxSpawns("spawnSync('npxx', []); execSync('npm test'); runTsx([file]);"), 0);
    assert.strictEqual(npxSpawns("// spawnSync('npx', ['tsx'])\n/* execSync('npx tsx') */"), 0);
  }));

  const files = [...sources('test'), ...sources('plugin')].filter(n => n !== SELF);

  r(test('the scan reaches the suites that used to launch npx', () => {
    for (const n of ['test/usage/cli-args.test.ts', 'test/usage/rates-audit.test.ts', 'test/tsx-child.ts']) assert.ok(files.includes(n), `${n} is not scanned`);
  }));

  r(test('no file under test/ or plugin/ launches npx', () => {
    const bad = files.map(n => [n, npxSpawns(fs.readFileSync(path.join(ROOT, n), 'utf8'))] as const).filter(([, c]) => c > 0).map(([n, c]) => `${n} (${c})`);
    assert.deepStrictEqual(bad, [], `${bad.join(', ')}: run the script with runTsx from test/tsx-child.ts — npx puts npm's notices on the child's stderr`);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
