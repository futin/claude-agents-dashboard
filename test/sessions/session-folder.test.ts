import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFolderAsk, createFolderLook, folderGoneOf, isFolder } from '../../server/lib/session-folder.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A `stat` whose answer for `hung` is held back until `release`; every other path answers at once. `asked` lists the calls in order. */
function heldStat(hung: string) {
  const asked: string[] = [];
  let release: (answer: 'folder' | 'error') => void = () => {};
  const stat = (p: string): Promise<{ isDirectory(): boolean }> => {
    asked.push(p);
    if (p !== hung) return p.endsWith('missing') ? Promise.reject(new Error('ENOENT')) : Promise.resolve({ isDirectory: () => true });
    return new Promise((resolve, reject) => { release = a => (a === 'folder' ? resolve({ isDirectory: () => true }) : reject(new Error('ETIMEDOUT'))); });
  };
  return { asked, stat, release: (a: 'folder' | 'error') => release(a) };
}

export async function run(): Promise<number> {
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

  if (await testAsync('the look answers as isFolder does, and asks again each time', async () => {
    const look = createFolderLook();
    const dir = at('looked');
    fs.writeFileSync(at('looked-file'), '');
    const before = await look([tmp, dir, at('looked-file'), dir]);
    assert.deepStrictEqual([tmp, dir, at('looked-file')].map(before), [true, false, false]);
    fs.mkdirSync(dir);
    assert.strictEqual((await look([dir]))(dir), true);
    assert.deepStrictEqual(folderGoneOf({ cwd: dir, projectPath: dir, repo: null }, () => false), { path: dir, worktree: false }, 'the row takes the look\'s answer');
  })) p++; else f++;

  if (await testAsync('a drive that does not answer: the look gives up in its time, marks nothing it did not hear about, and holds one stat', async () => {
    const s = heldStat('/dead/a');
    const look = createFolderLook(s.stat, 40);
    const started = Date.now();
    const first = await look(['/ok/missing', '/dead/a', '/dead/b/missing']);
    assert.ok(Date.now() - started < 1000, 'gave up');
    assert.deepStrictEqual(['/ok/missing', '/dead/a', '/dead/b/missing'].map(first), [false, true, true]);
    const again = Date.now();
    await look(['/dead/a', '/dead/b/missing', '/ok/missing']);
    assert.ok(Date.now() - again < 30, 'a look already known to hang is not waited for again');
    assert.deepStrictEqual(s.asked, ['/ok/missing', '/dead/a'], 'one stat at a time, never a second for a path still asked about');
    s.release('folder');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual((await look(['/ok/missing']))('/ok/missing'), false, 'it hears again once the drive answers');
  })) p++; else f++;

  if (await testAsync('a failure that comes after the time is up is a drive going away, not a folder that is gone', async () => {
    const s = heldStat('/dead/a');
    const look = createFolderLook(s.stat, 40);
    setTimeout(() => s.release('error'), 70);
    assert.strictEqual((await look(['/dead/a']))('/dead/a'), true);
    await new Promise(resolve => setTimeout(resolve, 60));
    const next = look(['/dead/a']);
    setTimeout(() => s.release('error'), 5);
    assert.strictEqual((await next)('/dead/a'), false, 'a quick failure is an answer');
  })) p++; else f++;

  if (await testAsync('a resume\'s ask: there, gone or silent, and a hung folder keeps no other one waiting', async () => {
    const s = heldStat('/dead/a');
    const ask = createFolderAsk(s.stat, 40);
    const hung = ask('/dead/a');
    const started = Date.now();
    assert.deepStrictEqual([await ask('/ok'), await ask('/ok/missing')], ['stands', 'gone']);
    assert.ok(Date.now() - started < 30, 'the others are not queued behind it');
    assert.strictEqual(await hung, 'silent');
    assert.strictEqual(await ask('/dead/a'), 'silent');
    assert.deepStrictEqual(s.asked.filter(p => p === '/dead/a').length, 1, 'pressing again starts no second stat');
    s.release('folder');
    await new Promise(resolve => setTimeout(resolve, 5));
    const again = ask('/dead/a');
    s.release('folder');
    assert.strictEqual(await again, 'stands', 'asked anew once the first has ended');
  })) p++; else f++;

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await run() > 0 ? 1 : 0);
