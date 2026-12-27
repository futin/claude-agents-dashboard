/**
 * Pins which files may start a child in its own process group (`detached: true`), and what bounds each one.
 *
 * The defect this file exists to prevent (#857): git-sync ran its checks and network git calls detached, so that a timeout could kill the whole group, but
 * the timer lived in git-sync itself. Its callers stop it by signalling its group, which a detached child has left, so a hung test suite kept running with
 * no limit at all. #635 and #682 had each added a limit without covering that. In git-sync every detached child is now `bounded-run.mjs`, which ends its
 * group when the engine is gone. The routine wrapper had the same hole (#944): a SIGKILL skips its timers and its signal handlers, so its steps now have a
 * watcher, a second mode of the wrapper itself. A new detached child needs an entry here that says what ends it once its parent is dead.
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

const GIT_SYNC = 'plugin/skills/git-sync/tools/git-sync.mjs';
const WRAPPER = 'plugin/lib/run-routine.mjs';

/** Every file that may hold a `detached: true`, and why that is right. A known defect names the open issue that will remove it. */
const ALLOWED: Record<string, string> = {
  [GIT_SYNC]: 'each one starts bounded-run.mjs, which kills its own group once the engine is gone',
  [WRAPPER]: 'a step: the wrapper stops the group in its signal handler and at the job timeout, and once the wrapper is dead its step watcher does; '
    + 'the watcher itself: ends when its stdin closes, which the death of the wrapper does',
  'server/lib/spawn.ts': 'a session must outlive a server restart',
  'server/lib/routine-run.ts': 'a routine run must outlive a server restart; the wrapper has its own timeout',
  'server/lib/git-fetch.ts': 'its children are stopped when the server exits',
};

/** `src` with comments blanked; `://` inside a URL string is left alone. */
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** The argument text of each call in `src` that holds a `detached: true`: from the nearest unclosed `(` that follows a name, not a grouping one, to its `)`. */
export function detachedCalls(src: string): string[] {
  const code = stripComments(src);
  return [...code.matchAll(/\bdetached['"]?\s*:\s*true\b/g)].map(m => {
    let from = m.index;
    for (let depth = 0; from > 0; from--) {
      if (code[from] === ')') depth++;
      else if (code[from] === '(' && depth-- === 0) { if (/[\w$]\s*$/.test(code.slice(0, from))) break; depth = 0; }
    }
    let to = from + 1;
    for (let depth = 1; to < code.length && depth > 0; to++) {
      if (code[to] === '(') depth++;
      else if (code[to] === ')') depth--;
    }
    return code.slice(from, to);
  });
}

/** Whether a call starts the supervisor: node itself, with the arguments `boundedArgs` builds. */
const startsSupervisor = (call: string): boolean => /^\(\s*process\.execPath\s*,\s*boundedArgs\(/.test(call);

/** Whether a call starts the wrapper's step watcher: node itself on the wrapper's own file, in the watcher mode. */
const startsWatcher = (call: string): boolean => /^\(\s*process\.execPath\s*,\s*\[\s*SELF\s*,\s*`\$\{WATCH_ARG\}/.test(call);

function sources(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== 'test' && entry.name !== 'node_modules') walk(child); }
      else if (/\.(ts|mts|js|mjs)$/.test(entry.name) && !/\.test\.\w+$/.test(entry.name)) out.push(child);
    }
  };
  for (const dir of ['server', 'plugin', 'scripts']) walk(dir);
  return out;
}

export function run(): number {
  console.log('detached-children');
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
  const results = [
    test('only the listed files start a detached child, and no listed file has stopped doing so', () => {
      const found = sources(root).filter(rel => detachedCalls(read(rel)).length > 0);
      assert.deepStrictEqual(found.sort(), Object.keys(ALLOWED).sort());
    }),
    test('every detached child of git-sync is the supervisor, bounded-run.mjs', () => {
      const src = read(GIT_SYNC);
      assert.deepStrictEqual(detachedCalls(src).filter(call => !startsSupervisor(call)), []);
      assert.match(src, /new URL\('\.\/bounded-run\.mjs', import\.meta\.url\)/);
    }),
    test('the routine wrapper starts its step watcher beside its steps, tells it of each one, and has the mode that runs it (#944)', () => {
      const src = stripComments(read(WRAPPER));
      const calls = detachedCalls(src);
      assert.deepStrictEqual(calls.map(startsWatcher).sort(), [false, true], 'one step launch and one watcher');
      assert.ok(startsWatcher("(process.execPath, [SELF, `${WATCH_ARG}5`], { detached: true })") && !startsWatcher("(cmd, args, { detached: true })"));
      assert.match(src, /this\.watchGroup\(child\.pid\)/, 'no step is handed to the watcher');
      assert.match(src, /\.startsWith\(WATCH_ARG\)\)\s*watchSteps\(/, 'nothing runs the watcher mode');
    }),
    test('the scan sees a spread and a quoted key, skips comments and `detached: false`, and tells a direct launch from the supervisor', () => {
      const direct = ["spawnSync('git', args, { ...(timed ? { detached: true } : {}) })", "spawn(bin, f(a), { 'detached': true })"];
      for (const call of direct) assert.deepStrictEqual(detachedCalls(call).map(startsSupervisor), [false], call);
      assert.deepStrictEqual(detachedCalls('spawnSync(process.execPath, boundedArgs(5, "git", a), { detached: true })').map(startsSupervisor), [true]);
      assert.deepStrictEqual(detachedCalls('// { detached: true }\n/* detached: true */\nspawn(a, b, { detached: false })'), []);
    }),
  ];
  return results.filter(ok => !ok).length;
}
