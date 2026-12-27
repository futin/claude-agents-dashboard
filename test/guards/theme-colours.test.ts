/**
 * Guards the one home of a theme's colours: the `[data-theme]` blocks in `client/src/styles.css`. The Theme picker's swatches were a second copy in
 * TypeScript, and three of the five had drifted from the theme they previewed (#952). So no `.ts` or `.tsx` file under `client/src` may hold a six or
 * eight digit hex colour, and every theme the picker offers must have a block that sets the three tokens a swatch paints.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { THEMES } from '../../client/src/lib/settings.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
function findRepoRoot(from: string): string {
  let dir = from;
  while (!fs.existsSync(path.join(dir, 'package.json'))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error('no package.json above ' + from);
    dir = up;
  }
  return dir;
}

const ROOT = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
const CSS = fs.readFileSync(path.join(ROOT, 'client/src/styles.css'), 'utf8');
/** What `.set-swatch` paints. `--cyan` and not `--accent`: only the first block declares `--accent`, so a nested theme inherits the page's. */
const SWATCH_TOKENS = ['--board', '--strip', '--cyan'];

/** Six or eight digits. Three and four are left out: an issue number in a comment (`#952`) reads the same. */
function hexColours(src: string): string[] {
  return src.match(/#(?:[0-9a-f]{8}|[0-9a-f]{6})\b/gi) ?? [];
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

function themeBlock(id: string): string | null {
  return new RegExp(`(?:^|\\n)(?::root,)?\\[data-theme="${id}"\\]\\{([^}]*)\\}`).exec(CSS)?.[1] ?? null;
}

export function run(): number {
  console.log('\n=== theme colours ===\n');
  let pass = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) pass++; };

  check(test('the scan sees a six and an eight digit colour, and not an issue number', () => {
    assert.deepStrictEqual(hexColours("a: ['#ffb03a', '#FFB03A80'] // #952, #1234"), ['#ffb03a', '#FFB03A80']);
  }));

  check(test('no .ts or .tsx file under client/src holds a six or eight digit hex colour', () => {
    const files = sources(path.join(ROOT, 'client/src'));
    assert.ok(files.length > 100, `only ${files.length} files found`);
    const hits = files.flatMap(f => hexColours(fs.readFileSync(f, 'utf8')).map(c => `${path.relative(ROOT, f)}: ${c}`));
    assert.deepStrictEqual(hits, [], 'use a theme token from styles.css');
  }));

  for (const { id } of THEMES) {
    check(test(`${id} has a [data-theme] block that sets ${SWATCH_TOKENS.join(', ')}`, () => {
      const block = themeBlock(id);
      assert.ok(block !== null, `no [data-theme="${id}"] block in styles.css`);
      for (const token of SWATCH_TOKENS) assert.ok(new RegExp(`(?:^|[;\\s])${token}:#[0-9a-f]{6}\\b`, 'i').test(block), `${token} is not set`);
    }));
  }

  check(test('the picker swatch paints exactly those three tokens', () => {
    const painted = [...CSS.matchAll(/\.set-swatch i:nth-child\((\d)\)\{background:var\((--[\w-]+)\)\}/g)].map(m => [m[1], m[2]]);
    assert.deepStrictEqual(painted, SWATCH_TOKENS.map((t, i) => [String(i + 1), t]));
  }));

  console.log(`\ntheme-colours: ${pass}/${total} passed`);
  return total - pass;
}
