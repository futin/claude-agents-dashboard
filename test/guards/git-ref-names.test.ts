/**
 * A branch name is cut from the full ref by our own code (`currentBranch` and `shortRefName` in `server/lib/git-identity.ts`, `headBranch` and `shortRef` in
 * git-sync's engine), never shortened by git. Git prints the shortest name that is not ambiguous, so beside a tag `v2` the branch `v2` reads `heads/v2`, and a
 * comparison with a name cut from a full ref misses (#946). Read from the source of `server/`, `scripts/` and `plugin/`, tests left out.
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

/** Every way git is asked for a shortened ref name. `rev-parse --short` is not one: it shortens a commit id. */
const SHORTENED = /symbolic-ref[^\]);]{0,120}--short|--abbrev-ref|%\((?:refname|upstream|push):short\)/g;

/** Files that ask for one on purpose: how many times, and why it is right. */
const ALLOWED: Record<string, { asks: number; why: string }> = {
  'plugin/skills/git-sync/tools/git-sync.mjs': { asks: 1, why: 'sync asks whether the trunk has an upstream at all: it reads the exit code, never the name' },
};

/** The 1-based lines of `src` that ask git for a shortened ref name. Lines that are only a comment, and a trailing `// …`, are blanked first. */
export function shortenedRefLines(src: string): number[] {
  const code = src.split('\n').map(l => (/^\s*(\/\/|\/?\*|#)/.test(l) ? '' : l.replace(/\s\/\/ .*$/, ''))).join('\n');
  return [...code.matchAll(SHORTENED)].map(m => code.slice(0, m.index).split('\n').length);
}

function sources(root: string): string[] {
  return ['server', 'scripts', 'plugin'].flatMap(dir =>
    (fs.readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })).map(n => path.join(dir, n).split(path.sep).join('/')))
    .filter(n => /\.(ts|mjs|js|sh)$/.test(n) && !/(^|\/)(test|node_modules)\//.test(n)).sort();
}

export function run(): number {
  console.log('\n=== git ref names are shortened by our own code ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner finds each way to ask, over two lines too, and passes full refs, commit ids and comments', () => {
    const cases: [string, number[]][] = [
      ["git(root, ['symbolic-ref', '-q', '--short', 'HEAD'])", [1]],
      ["git(root, [\n  'symbolic-ref',\n  '--short', 'HEAD'])", [2]],
      ['b=$(git symbolic-ref --short HEAD)', [1]],
      ["x;\ngit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])", [2]],
      ["'%(refname)%00%(upstream:short)'", [1]],
      ["'%(refname:short)'", [1]],
      ["git(root, ['symbolic-ref', '-q', 'HEAD']); git(root, ['rev-parse', '--short', 'HEAD'])", []],
      ["// '--abbrev-ref'\n * %(refname:short)\n# --abbrev-ref\nconst a = 1; // --abbrev-ref", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(shortenedRefLines(src), want, src);
  }));

  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const found = new Map(sources(root).map(n => [n, shortenedRefLines(fs.readFileSync(path.join(root, n), 'utf8'))]));

  r(test('the scan reaches the server and the git-sync engine', () => {
    for (const n of ['server/lib/git-stats.ts', 'server/lib/git-quick.ts', ...Object.keys(ALLOWED)]) assert.ok(found.has(n), n);
  }));

  r(test('no file asks git for a shortened ref name, unless it is listed with its reason and its number of asks', () => {
    const bad = [...found].filter(([n, lines]) => lines.length !== (ALLOWED[n]?.asks ?? 0)).map(([n, lines]) => `${n}:${lines.join(',')}`);
    assert.deepStrictEqual(bad, [],
      `${bad.join(' ')}: read the full ref and cut the prefix (currentBranch and shortRefName in server/lib/git-identity.ts, headBranch and shortRef in ` +
      'git-sync.mjs) — or, when only the exit code is read, correct ALLOWED in test/guards/git-ref-names.test.ts');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
