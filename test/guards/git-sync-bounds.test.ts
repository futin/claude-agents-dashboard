/**
 * Pins what keeps one step of git-sync from taking minutes or forever (#1003): each child it waits for has a limit, file content is never read one git
 * process per file, and `gh` is never asked one branch at a time.
 *
 * The defects this file exists to prevent. #635, #682 and #857 each added a limit to one kind of child, and local git calls were left without one: in a
 * partial clone they download, so a stalled network hung them. #858 batched the scan's reads, and the merge proof still read three blobs per file. The
 * survey made one `gh pr list` call per branch. A new site of any of the three fails here.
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

const TOOLS = 'plugin/skills/git-sync/tools';

/** The calls that wait with no limit, by how their arguments start, and why that is right. Each must match exactly one call. */
const NO_TIMEOUT: Record<string, { file: string; why: string }> = {
  "'git', argv,": { file: 'git-sync.mjs', why: 'in `git()`: a full clone, or a partial one with no transport allowed, so nothing in it waits for a network' },
  "'node', ['--version'],": { file: 'git-sync.mjs', why: 'reads no repo and no network' },
  "cmd, args, { stdio: 'inherit' }": { file: 'bounded-run.mjs', why: 'the `--run` copy: the supervisor and the engine both hold the limit for its group' },
};

/** The two places that ask `gh` inside a loop over branches, each for a branch whose group gave no answer: its own PRs (R62), and the ones based on it (R83). */
const FALLBACKS = ['prs.get(name) ?? prList(repo, name)', 'basedOn.has(name) ? basedOn.get(name) : openBasePr(repo, name)'];

const stripComments = (src: string): string => src.replace(/(^|[^:\\])\/\/.*$/gm, '$1');

/** From the opening bracket at `from` to the one that closes it, both left out. */
function inside(code: string, from: number): string {
  let to = from + 1;
  for (let depth = 1; to < code.length && depth > 0; to++) {
    if ('([{'.includes(code[to])) depth++;
    else if (')]}'.includes(code[to])) depth--;
  }
  return code.slice(from + 1, to - 1);
}

/** The arguments of each `spawnSync(` in `src` that passes no `timeout`. */
export function unbounded(src: string): string[] {
  const code = stripComments(src);
  return [...code.matchAll(/\bspawnSync\(/g)].map(m => inside(code, m.index + m[0].length - 1).trim()).filter(args => !/\btimeout\b\s*[:,}]/.test(args));
}

/** Each git call in `src` that prints one blob. */
export const blobReads = (src: string): string[] => stripComments(src).match(/'cat-file',\s*'(?:blob|-p)'/g) ?? [];

/** The body of each loop in `src`: a `for` or `while`, and the callback of an array method. A `for` over groups counts too; it holds no per-branch call. */
function loopBodies(code: string): string[] {
  const bodies: string[] = [];
  for (const m of code.matchAll(/\b(?:for|while) \(/g)) {
    const head = m.index + m[0].length - 1;
    const after = head + inside(code, head).length + 2;
    const open = /^\s*\{/.exec(code.slice(after));
    bodies.push(open ? inside(code, after + open[0].length - 1) : code.slice(after, code.indexOf('\n', after)));
  }
  for (const m of code.matchAll(/\.(?:map|flatMap|forEach|filter|find|some|every|reduce)\(/g)) bodies.push(inside(code, m.index + m[0].length - 1));
  return bodies;
}

/** Each call in a loop of `src` that asks `gh` about one branch, the fallbacks left out. */
export function ghInLoops(src: string): string[] {
  const code = FALLBACKS.reduce((rest, fallback) => rest.replaceAll(fallback, ''), stripComments(src));
  const calls = loopBodies(code).flatMap(body => body.match(/\b(?:prList|prLookup|openBasePr|runGhPrList|runGhQuery)\([^)]*\)|\bspawnSync\('gh'[^)]*\)/g) ?? []);
  return [...new Set(calls)];
}

export function run(): number {
  console.log('git-sync-bounds');
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const read = (file: string): string => fs.readFileSync(path.join(root, TOOLS, file), 'utf8');
  const engine = read('git-sync.mjs');
  const results = [
    test('every child git-sync waits for has a timeout, but for the listed ones', () => {
      const open = ['git-sync.mjs', 'bounded-run.mjs'].flatMap(file => unbounded(read(file)).map(args => ({ file, args })));
      const listed = Object.entries(NO_TIMEOUT);
      const unlisted = open.filter(({ file, args }) => !listed.some(([start, entry]) => entry.file === file && args.startsWith(start)));
      assert.deepStrictEqual(unlisted, [], 'pass a `timeout`, or list the call in NO_TIMEOUT with the reason it cannot hang');
      for (const [start, entry] of listed) {
        assert.strictEqual(open.filter(({ file, args }) => entry.file === file && args.startsWith(start)).length, 1, `NO_TIMEOUT entry ${start}`);
      }
    }),
    test('the timeout rule sees a call without one, and not a limit that is only in a comment', () => {
      for (const bad of ["spawnSync('git', ['x'], { env })", "spawnSync('git', ['x'], {\n  env, // timeout: 5\n})", "spawnSync(cmd, f('timeout'))"]) {
        assert.strictEqual(unbounded(bad).length, 1, bad);
      }
      for (const fine of ["spawnSync('git', ['x'], { env, timeout: 5 })", "spawnSync('git', a(b), { timeout })", "// spawnSync('git', [])"]) {
        assert.deepStrictEqual(unbounded(fine), [], fine);
      }
    }),
    test('no git call reads one blob per process', () => {
      assert.deepStrictEqual(blobReads(engine), [], 'read them through `blobContents`, one `cat-file --batch` per batch');
      assert.strictEqual(blobReads("gitRaw(r, ['cat-file', 'blob', id])\ngit(r, ['cat-file', '-p', id])\n// ['cat-file', 'blob', id]").length, 2);
    }),
    test('no loop asks gh about one branch at a time, but for the two fallbacks', () => {
      for (const fallback of FALLBACKS) assert.strictEqual(engine.split(fallback).length - 1, 1, `the fallback moved, or there is a second one: ${fallback}`);
      assert.deepStrictEqual(ghInLoops(engine), [], 'ask for all the branches at once, through `prLists`');
    }),
    test('the gh rule sees every kind of loop, and not a call outside one', () => {
      const bad = ['for (const n of names) {\n  const pr = prList(r, n)\n}', 'for (const n of names) prLookup(r, n, tip)\n', 'names.map((n) => prList(r, n))',
        'names.map((n) => openBasePr(r, n))', "while (names.length) {\n  spawnSync('gh', ['pr', names.pop()])\n}",
        `for (const n of names) {\n  ${FALLBACKS[0]}\n  if (x) { prList(repo, name) }\n}`];
      for (const src of bad) assert.strictEqual(ghInLoops(src).length, 1, src);
      const fine = [...FALLBACKS.map(fallback => `for (const name of names) {\n  ${fallback}\n}`), 'for (const n of names) {\n  f(n)\n}\nprList(r, n)', 'for (const g of groups) {\n  runGhPrGroup(r, g)\n}'];
      for (const src of fine) assert.deepStrictEqual(ghInLoops(src), [], src);
    }),
  ];
  return results.filter(ok => !ok).length;
}
