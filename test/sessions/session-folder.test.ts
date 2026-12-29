import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { folderGoneOf, isFolder } from '../../server/lib/session-folder.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== session-folder.ts ===\n');
  let p = 0, f = 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-folder-'));
  const at = (...seg: string[]) => path.join(tmp, ...seg);
  /** A session launched where it now runs, in no known repo. */
  const plain = (cwd: string | null) => folderGoneOf({ cwd, projectPath: cwd, repo: null });

  if (test('no cwd and a present folder answer null; a file at the path is not a folder', () => {
    fs.writeFileSync(at('file'), '');
    assert.strictEqual(plain(null), null);
    assert.strictEqual(plain(tmp), null);
    assert.deepStrictEqual(plain(at('file')), { path: at('file'), worktree: false });
    assert.strictEqual(isFolder(tmp), true);
    assert.strictEqual(isFolder(at('file')), false);
    assert.strictEqual(isFolder(at('missing')), false);
  })) p++; else f++;

  if (test('a missing path inside a worktrees folder is a worktree, below its root too', () => {
    for (const dir of [
      at('repo', '.claude', 'worktrees', 'x'), at('repo', '.worktrees', 'x'), at('ab', 'worktrees', 'v1', 'repo'), at('repo', '.claude', 'worktrees', 'x', 'client'),
    ]) assert.deepStrictEqual(plain(dir), { path: dir, worktree: true }, dir);
  })) p++; else f++;

  if (test('a missing plain folder, and one itself named worktrees, are folders', () => {
    for (const dir of [at('plain'), at('worktrees')]) assert.deepStrictEqual(plain(dir), { path: dir, worktree: false }, dir);
  })) p++; else f++;

  if (test('a worktree kept elsewhere is one when the session was launched in it, and only at or below that path', () => {
    const launched = (cwd: string) => folderGoneOf({ cwd, projectPath: at('side'), repo: 'main-repo' })?.worktree;
    assert.strictEqual(launched(at('side')), true);
    assert.strictEqual(launched(at('side', 'client')), true);
    assert.strictEqual(launched(at('side-two')), false);
    assert.strictEqual(folderGoneOf({ cwd: at('side'), projectPath: at('side'), repo: null })!.worktree, false);
  })) p++; else f++;

  if (test('a subfolder removed from a worktree that still stands is a folder, not a worktree', () => {
    fs.mkdirSync(at('repo', '.worktrees', 'alive'), { recursive: true });
    fs.writeFileSync(at('repo', '.worktrees', 'alive', '.git'), 'gitdir: elsewhere');
    fs.mkdirSync(at('side-alive'));
    const inside = at('repo', '.worktrees', 'alive', 'build', 'out');
    assert.deepStrictEqual(plain(inside), { path: inside, worktree: false });
    assert.strictEqual(folderGoneOf({ cwd: at('side-alive', 'build'), projectPath: at('side-alive'), repo: 'main-repo' })!.worktree, false);
    // Launched one level down, with that level gone too: the worktree above still decides.
    assert.strictEqual(folderGoneOf({ cwd: inside, projectPath: at('repo', '.worktrees', 'alive', 'build'), repo: 'repo' })!.worktree, false);
  })) p++; else f++;

  if (test('an emptied parent that outlives its worktree does not hide that the worktree is gone', () => {
    fs.mkdirSync(at('repo', '.git'), { recursive: true });
    fs.mkdirSync(at('repo', 'worktrees', 'v1'), { recursive: true });
    assert.strictEqual(plain(at('repo', 'worktrees', 'v1', 'app'))!.worktree, true);
  })) p++; else f++;

  if (test('a folder that comes back clears the answer: nothing is cached', () => {
    const dir = at('.worktrees', 'back');
    assert.deepStrictEqual(plain(dir), { path: dir, worktree: true });
    fs.mkdirSync(dir, { recursive: true });
    assert.strictEqual(plain(dir), null);
  })) p++; else f++;

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
