/**
 * The six account colours (`--a1` … `--a6`) in every theme of `THEMES`, computed off `client/src/styles.css`: a badge is `--strip` text on the colour, so each
 * pair clears WCAG AA (4.5:1), and so does the `--ink2` an unknown account's badge is filled with. The visual suite sees two accounts in one theme at a time.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { THEMES } from '../../client/src/lib/settings.js';
import { test } from '../client-dom.js';

const CSS = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/styles.css'), 'utf8');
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

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** The text colour the rule for `selector` ends up with in a theme: a token, or two of them mixed. */
function textColor(selector: string, t: Record<string, string>): string {
  const rules = [...CSS.matchAll(/(?:^|\n)([^\n{}]+)\{([^}]*)\}/g)].filter(m => m[1].trim() === selector);
  const value = rules.map(m => /(?:^|;)color:([^;]+)/.exec(m[2])?.[1]).filter(Boolean).at(-1);
  assert.ok(value, `no colour on ${selector}`);
  const mix = /^color-mix\(in srgb,var\(--([\w-]+)\) (\d+)%,var\(--([\w-]+)\)\)$/.exec(value);
  if (!mix) return t[/^var\(--([\w-]+)\)$/.exec(value)![1]];
  const channels = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const [a, b, share] = [channels(t[mix[1]]), channels(t[mix[3]]), Number(mix[2]) / 100];
  return `#${a.map((c, i) => Math.round(c * share + b[i] * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

export async function run(): Promise<number> {
  console.log('\n=== account colours (WCAG AA) ===\n');
  let p = 0, f = 0;
  for (const { id: theme } of THEMES) {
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
    if (await test(`${theme}: the control's and the card's small text reads at 4.5:1`, () => {
      const t = tokens(theme);
      // The list's open row is --strip-hi; everything else here stands on a card.
      const pairs = [['.cont-list .hint', 'strip'], ['.cont-list .hint', 'strip-hi'], ['.cont-err', 'strip'], ['.cont-err', 'strip-hi'], ['.sacc-err', 'strip'],
        ['.sacc-err', 'board']];
      const fails = pairs.map(([sel, bg]) => [sel, bg, contrast(textColor(sel, t), t[bg])] as const).filter(([, , r]) => r < 4.5);
      assert.deepStrictEqual(fails.map(([sel, bg, r]) => `${sel} on --${bg}: ${r.toFixed(2)}:1`), []);
    })) p++; else f++;
  }
  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
