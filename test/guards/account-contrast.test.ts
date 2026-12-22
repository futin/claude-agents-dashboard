/**
 * The six account colours (`--a1` … `--a6`) in every theme, computed off `client/src/styles.css`: a badge is `--strip` text on the colour, so each pair clears
 * WCAG AA (4.5:1), and so does the `--ink2` an unknown account's badge is filled with. The visual suite sees two accounts in one theme at a time.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { test } from '../client-dom.js';

const CSS = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/styles.css'), 'utf8');
const THEMES = ['midnight', 'graphite', 'amber', 'nightshift', 'daylight'];
const COLORS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

/** The `--name:#hex` tokens the block of `theme` declares itself; `midnight` is the `:root` block. */
function tokens(theme: string): Record<string, string> {
  const block = new RegExp(`(?:^|\\n)(?::root,)?\\[data-theme="${theme}"\\]\\{([^}]*)\\}`).exec(CSS);
  assert.ok(block, `no ${theme} block`);
  return Object.fromEntries([...block[1].matchAll(/--([\w-]+):(#[0-9a-fA-F]{6})\b/g)].map(m => [m[1], m[2].toLowerCase()]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export async function run(): Promise<number> {
  console.log('\n=== account colours (WCAG AA) ===\n');
  let p = 0, f = 0;
  for (const theme of THEMES) {
    if (await test(`${theme}: six distinct colours, each with --strip text at 4.5:1`, () => {
      const t = tokens(theme);
      const missing = COLORS.filter(c => !t[c]);
      assert.deepStrictEqual(missing, [], 'not declared in this theme');
      assert.strictEqual(new Set(COLORS.map(c => t[c])).size, COLORS.length);
      const fails: string[] = [];
      for (const c of [...COLORS, 'ink2']) {
        const [hi, lo] = [luminance(t[c]), luminance(t.strip)].sort((x, y) => y - x);
        const ratio = (hi + 0.05) / (lo + 0.05);
        if (ratio < 4.5) fails.push(`--strip ${t.strip} on --${c} ${t[c]}: ${ratio.toFixed(2)}:1`);
      }
      assert.deepStrictEqual(fails, []);
    })) p++; else f++;
  }
  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
