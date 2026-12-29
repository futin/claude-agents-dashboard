/**
 * git-sync's `buildPlan` writes the `remove-worktree` action in one place, `worktreeRemoval`, which adds the `merged` basis that makes `apply` prove the merge on
 * origin first. A second hand-written copy left that basis out twice, and the second time it deleted files nobody had committed (#1001). Read from the
 * engine's source with comments blanked.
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

const ENGINE = 'plugin/skills/git-sync/tools/git-sync.mjs';

/** An action literal, however it is quoted or broken over lines. A map key (`'remove-worktree': 1`) and a comparison (`kind === '…'`) are not one. */
const ACTION = /\bkind['"]?\s*:\s*(['"`])remove-worktree\1/g;

/** The statement that defines the one builder, up to the line that closes it at its own indent. */
const BUILDER = /^([ \t]*)const worktreeRemoval = [\s\S]*?\n\1\}/m;

/** Where `src` writes a `remove-worktree` action: its 1-based line, and whether that is inside `worktreeRemoval`. */
export function removalSites(src: string): { line: number; inBuilder: boolean }[] {
  const code = src.split('\n').map(l => (/^\s*(\/\/|\/?\*)/.test(l) ? '' : l.replace(/\s\/\/ .*$/, ''))).join('\n');
  const builder = BUILDER.exec(code);
  const [from, to] = builder ? [builder.index, builder.index + builder[0].length] : [-1, -1];
  return [...code.matchAll(ACTION)].map(m => ({ line: code.slice(0, m.index).split('\n').length, inBuilder: m.index >= from && m.index < to }));
}

export function run(): number {
  console.log('\n=== git-sync writes remove-worktree in one place ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  const builder = "  const worktreeRemoval = (wt) => {\n    return { kind: 'remove-worktree', target: wt.path }\n  }\n";

  r(test('the scanner finds a second site beside the builder, in any quotes and over two lines, and passes keys, comparisons and comments', () => {
    const one = { line: 2, inBuilder: true };
    const cases: [string, { line: number; inBuilder: boolean }[]][] = [
      [builder, [one]],
      [`${builder}  actions.push({ kind: 'remove-worktree', target })`, [one, { line: 4, inBuilder: false }]],
      [`${builder}  actions.push({ "kind":\n    "remove-worktree" })`, [one, { line: 4, inBuilder: false }]],
      ["actions.push({ kind: 'remove-worktree' })", [{ line: 1, inBuilder: false }]],
      ["const RANK = { 'remove-worktree': 1 }\nxs.filter((r) => r.kind === 'remove-worktree')\n// kind: 'remove-worktree'\nf() // kind: 'remove-worktree'", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(removalSites(src), want, src);
  }));

  r(test('the engine writes the action exactly once, inside worktreeRemoval', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const sites = removalSites(fs.readFileSync(path.join(root, ENGINE), 'utf8'));
    assert.ok(sites.length === 1 && sites[0].inBuilder,
      `${ENGINE}:${sites.map(s => s.line).join(',')}: build every remove-worktree action with worktreeRemoval in buildPlan, or it misses the re-proof on origin`);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
