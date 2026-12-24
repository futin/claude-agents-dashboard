/**
 * Pins how git-sync hands repo paths to git (#858).
 *
 * The defect this file exists to prevent: `git diff -- <path>` reads the path as a pathspec, where a leading `:` is magic, so a new file named `:x.txt` holding
 * an AWS key matched nothing and passed stage-scan. The one function that reads staged content passes `--literal-pathspecs`; a second call that takes
 * paths after `'--'` must do the same.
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

/** Calls where what follows `'--'` is a worktree directory or a branch name, never a pathspec. `checkout <trunk> --` passes nothing after it. */
const NOT_A_PATHSPEC = [/'worktree', 'remove'/, /'branch', '(?:-D|--no-track)'/];

/** Each call in `src` that passes something after `'--'`, as its whole argument text: from the nearest unclosed `(` to its `)`. */
export function pathCalls(src: string): string[] {
  const code = src.replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: string[] = [];
  for (const m of code.matchAll(/'--'\s*,\s*[^\s\])]/g)) {
    let from = m.index;
    for (let depth = 0; from > 0; from--) {
      if (code[from] === ')') depth++;
      else if (code[from] === '(' && depth-- === 0) break;
    }
    let to = from + 1;
    for (let depth = 1; to < code.length && depth > 0; to++) {
      if (code[to] === '(') depth++;
      else if (code[to] === ')') depth--;
    }
    out.push(code.slice(from, to));
  }
  return out;
}

const readsPathspec = (call: string): boolean => !NOT_A_PATHSPEC.some(re => re.test(call));
const isLiteral = (call: string): boolean => call.includes("'--literal-pathspecs'");

export function run(): number {
  console.log('git-sync-scan');
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const src = fs.readFileSync(path.join(root, 'plugin/skills/git-sync/tools/git-sync.mjs'), 'utf8');
  const results = [
    test('every git call that passes file paths after `--` passes --literal-pathspecs', () => {
      const calls = pathCalls(src).filter(readsPathspec);
      assert.ok(calls.length > 0, 'the staged content read is gone from git-sync.mjs, or this guard no longer sees it');
      assert.deepStrictEqual(calls.filter(c => !isLiteral(c)), []);
    }),
    test('the scan sees an inline call, a pushed argument and a spread, and skips the calls that take no pathspec', () => {
      const bad = ["git(r, ['diff', '--', p])", "args.push('--', f(p))", "gitOk(r, ['add', '--', ...paths], { env: e() })"];
      for (const call of bad) assert.deepStrictEqual(pathCalls(call).filter(readsPathspec).filter(c => !isLiteral(c)).length, 1, call);
      const fine = ["git(r, ['checkout', trunk, '--'])", "git(r, ['worktree', 'remove', '--', wt.path])", "git(r, ['branch', '-D', '--', name])",
        "git(r, ['--literal-pathspecs', 'diff', '--', p])", "// git(r, ['diff', '--', p])"];
      for (const call of fine) assert.deepStrictEqual(pathCalls(call).filter(readsPathspec).filter(c => !isLiteral(c)), [], call);
    }),
  ];
  return results.filter(ok => !ok).length;
}
