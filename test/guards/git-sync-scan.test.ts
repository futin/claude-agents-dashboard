/**
 * Pins what the secret scan of git-sync must see: every path it is asked to read (#858) and every commit the engine makes (#850).
 *
 * The defects this file exists to prevent. First: `git diff -- <path>` reads the path as a pathspec, where a leading `:` is magic, so a new file named `:x.txt` holding
 * an AWS key matched nothing and passed stage-scan. The one function that reads staged content passes `--literal-pathspecs`; a second call that takes
 * paths after `'--'` must do the same. Second: "Branch + push" on a stash committed files the engine had staged itself, with the user's hooks off and no
 * scan, and pushed them. So the engine has one commit call, and the function that makes it calls `scanStaged` first; a new commit site does the same.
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

/** The one pattern that is meant as one: every `.gitattributes` in the tree (`usesLfs`). It is fixed text, so no file name can bring magic into it. */
const FIXED_PATTERN = /'--', '\*\.gitattributes'\]/;

const stripComments = (src: string): string => src.replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Each git call in `src` whose command is `commit`: the top-level function that makes it, and whether `scanStaged` is called before it there. */
export function commitCalls(src: string): { fn: string; scanned: boolean }[] {
  const code = stripComments(src);
  const starts = [...code.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)];
  return [...code.matchAll(/\bgit(?:Ok|Raw)?\([^()[\]]*\[(?:[^\][]*,)?\s*'commit'/g)].map(m => {
    const owner = starts.filter(s => s.index < m.index).at(-1);
    return { fn: owner?.[1] ?? '(top level)', scanned: /\bscanStaged\(/.test(code.slice(owner?.index ?? 0, m.index)) };
  });
}

/** Each call in `src` that passes something after `'--'`, as its whole argument text: from the nearest unclosed `(` to its `)`. */
export function pathCalls(src: string): string[] {
  const code = stripComments(src);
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

const readsPathspec = (call: string): boolean => ![...NOT_A_PATHSPEC, FIXED_PATTERN].some(re => re.test(call));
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
      const bad = ["git(r, ['diff', '--', p])", "git(r, ['grep', '--', '*.gitattributes', p])", "args.push('--', f(p))", "gitOk(r, ['add', '--', ...paths], { env: e() })"];
      for (const call of bad) assert.deepStrictEqual(pathCalls(call).filter(readsPathspec).filter(c => !isLiteral(c)).length, 1, call);
      const fine = ["git(r, ['checkout', trunk, '--'])", "git(r, ['worktree', 'remove', '--', wt.path])", "git(r, ['branch', '-D', '--', name])",
        "git(r, ['--literal-pathspecs', 'diff', '--', p])", "git(r, ['grep', '--', '*.gitattributes'])", "// git(r, ['diff', '--', p])"];
      for (const call of fine) assert.deepStrictEqual(pathCalls(call).filter(readsPathspec).filter(c => !isLiteral(c)), [], call);
    }),
    test('the one commit git-sync makes is scanned first, in the function that makes it', () => {
      const calls = commitCalls(src);
      assert.deepStrictEqual(calls.filter(c => !c.scanned).map(c => c.fn), [], 'these functions commit without calling scanStaged first');
      assert.strictEqual(calls.length, 1, `commit calls in: ${calls.map(c => c.fn).join(', ')}`);
    }),
    test('the commit rule sees a spread and a plain argv, and only a scan earlier in the same function counts', () => {
      const scan = 'function a() {\n  scanStaged(c)\n}\n';
      for (const call of ["git(t, [...inTree, 'commit', '-q'], o)", "gitOk(t, ['commit', '-m', m])", "git(t, ['-c', 'x=y', 'commit'])"]) {
        assert.deepStrictEqual(commitCalls(`${scan}function b() {\n  ${call}\n  scanStaged(c)\n}`), [{ fn: 'b', scanned: false }], call);
        assert.deepStrictEqual(commitCalls(`function b() {\n  // scanStaged(c)\n  ${call}\n}`), [{ fn: 'b', scanned: false }], call);
        assert.deepStrictEqual(commitCalls(`function b() {\n  scanStaged(c)\n  ${call}\n}`), [{ fn: 'b', scanned: true }], call);
      }
      assert.deepStrictEqual(commitCalls("function b() {\n  plural(n, 'commit')\n  // git(t, ['commit'])\n}"), []);
    }),
  ];
  return results.filter(ok => !ok).length;
}
