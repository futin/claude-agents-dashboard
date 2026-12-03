/**
 * Runs every study guide's and tutor deck's own checker, so a change that moves code a guide or deck quotes fails a suite instead of leaving the excerpt
 * quietly wrong. Discovery, not a list: each `docs/guides/learning/<guide>/tools/{citations,check}.mjs` and every deck `*.html` under
 * `docs/guides/tutor/` outside `tools/` (through `tutor/tools/verify-deck.mjs`), so a new guide or deck is checked with no edit here.
 *
 * The working tree is checked, not each doc's stamped commit: the labels track HEAD (#612, #647 re-pointed them while the stamps stayed), so a stamp-checked
 * gate would be red for good. The fix for a red case never moves a stamp — only a full `/study` or `/tutor` refresh may re-certify a doc at HEAD.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message.split('\n').join('\n    ')); return false; }
}

/** The floor discovery must reach (2026-12-03: 2 guides, 5 decks), so a moved `docs/guides` tree fails loudly instead of checking nothing. */
const MIN_GUIDES = 2;
const MIN_DECKS = 5;

interface Check { name: string; args: string[]; fix: string }

/** Every guide checker and deck verification under `guidesDir`, repo-relative paths in the args. */
export function discover(root: string, guidesDir: string): { guides: string[]; decks: string[]; checks: Check[] } {
  const rel = (p: string): string => path.relative(root, p);
  const learning = path.join(guidesDir, 'learning');
  const guides = fs.existsSync(learning)
    ? fs.readdirSync(learning, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(learning, d.name))
      .filter((g) => fs.existsSync(path.join(g, 'tools'))).sort()
    : [];
  const checks: Check[] = [];
  for (const g of guides) {
    const citations = path.join(g, 'tools', 'citations.mjs');
    const check = path.join(g, 'tools', 'check.mjs');
    if (fs.existsSync(citations)) {
      checks.push({ name: `citations: ${rel(g)}`, args: [rel(citations)], fix: `node ${rel(citations)} --fix, then node ${rel(path.join(g, 'tools', 'build.mjs'))}` });
    }
    if (fs.existsSync(check)) {
      checks.push({ name: `check: ${rel(g)}`, args: [rel(check)], fix: `node ${rel(path.join(g, 'tools', 'build.mjs'))}, then re-run ${rel(check)}` });
    }
  }
  const tutor = path.join(guidesDir, 'tutor');
  const verify = path.join(tutor, 'tools', 'verify-deck.mjs');
  const decks: string[] = [];
  const walk = (dir: string): void => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (d.name !== 'tools') walk(p); } else if (d.name.endsWith('.html')) decks.push(p);
    }
  };
  if (fs.existsSync(tutor)) walk(tutor);
  decks.sort();
  if (fs.existsSync(verify)) {
    for (const deck of decks) {
      checks.push({
        name: `deck: ${rel(deck)}`, args: [rel(verify), rel(deck), root],
        fix: 're-copy each failing <pre> excerpt verbatim from the current source and correct its file:N-M label; never move the deck\'s provenance stamp'
      });
    }
  }
  return { guides, decks, checks };
}

/** The lines of a checker's output that name a problem — its FAIL / stale / MOVED / gone rows — else its last few lines. */
function problemLines(out: string): string {
  const lines = out.split('\n');
  const hits = lines.filter((l) => /\b(FAIL|stale|MOVED|gone|missing)\b|✗/.test(l) && !/\b0 (gone|missing)\b/.test(l));
  return (hits.length > 0 ? hits : lines.filter((l) => l.trim()).slice(-8)).join('\n');
}

export function run(): number {
  console.log('\n=== guide-tools (study guide and tutor deck checkers) ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const { guides, decks, checks } = discover(root, path.join(root, 'docs', 'guides'));

  tally(test(`discovery finds at least ${MIN_GUIDES} guides and ${MIN_DECKS} decks`, () => {
    if (guides.length < MIN_GUIDES || decks.length < MIN_DECKS) {
      throw new Error(`found ${guides.length} guides and ${decks.length} decks under docs/guides — did the tree move?`);
    }
  }));

  for (const c of checks) {
    tally(test(c.name, () => {
      const r = spawnSync(process.execPath, c.args, { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) {
        throw new Error(`exit ${r.status ?? r.signal}:\n${problemLines((r.stdout ?? '') + (r.stderr ?? ''))}\nfix: ${c.fix}`);
      }
    }));
  }

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}
