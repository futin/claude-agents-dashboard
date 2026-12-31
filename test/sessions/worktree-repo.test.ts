import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDriveQueue } from '../../server/lib/drive-queue.js';
import { REPO_NAMES_MAX, clearRepoNameMemo, linkedWorktreeGitdir, repoNameFor, warmRepoNames } from '../../server/lib/worktree-repo.js';
import { failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { clearRepoNameMemo(); fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { clearRepoNameMemo(); await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A tmp folder holding `<repo>/.git/` and a worktree dir elsewhere whose `.git` file says `gitdir: <gitdir>`. */
function layout(gitdirFor: (repoGit: string, wt: string) => string): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
  const repoGit = path.join(base, 'my-repo', '.git');
  fs.mkdirSync(path.join(repoGit, 'worktrees', 'zen'), { recursive: true });
  const wt = path.join(base, 'elsewhere', 'zen');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdirFor(repoGit, wt)}\n`);
  return wt;
}

export async function run(): Promise<number> {
  console.log('\n=== worktree-repo.ts ===\n');
  let p = 0, f = 0;

  if (test('a .git file with an absolute gitdir names the main checkout', () => {
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    assert.strictEqual(repoNameFor(wt), 'my-repo');
  })) p++; else f++;

  if (test('a .git file with a relative gitdir resolves against the worktree', () => {
    const wt = layout((repoGit, w) => path.relative(w, path.join(repoGit, 'worktrees', 'zen')));
    assert.strictEqual(repoNameFor(wt), 'my-repo');
  })) p++; else f++;

  if (test('the .git file wins over the path shape', () => {
    // A worktree that lives under a .claude/worktrees folder of a *different* repo still names its own.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    const repoGit = path.join(base, 'real-repo', '.git');
    fs.mkdirSync(path.join(repoGit, 'worktrees', 'x'), { recursive: true });
    const wt = path.join(base, 'decoy', '.claude', 'worktrees', 'x');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repoGit, 'worktrees', 'x')}\n`);
    assert.strictEqual(repoNameFor(wt), 'real-repo');
  })) p++; else f++;

  if (test('a main checkout (.git is a directory) is null', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    fs.mkdirSync(path.join(base, 'main-repo', '.git'), { recursive: true });
    assert.strictEqual(repoNameFor(path.join(base, 'main-repo')), null);
  })) p++; else f++;

  if (test('a submodule gitdir is not a worktree', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    const sub = path.join(base, 'parent', 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    assert.strictEqual(repoNameFor(sub), null);
  })) p++; else f++;

  /** A worktree dir `<base>/elsewhere/feat` whose `.git` file points at `<base>/<gitdir>`; returns both resolved paths. */
  function linked(gitdirRel: string): { wt: string; gitdir: string } {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    const gitdir = path.join(base, gitdirRel);
    fs.mkdirSync(gitdir, { recursive: true });
    const wt = path.join(base, 'elsewhere', 'feat');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
    return { wt, gitdir };
  }

  if (test('a worktree of a bare repo names the repo without its .git suffix', () => {
    assert.strictEqual(repoNameFor(linked(path.join('proj.git', 'worktrees', 'feat')).wt), 'proj');
  })) p++; else f++;

  if (test('a worktree of a --separate-git-dir checkout names the git dir', () => {
    assert.strictEqual(repoNameFor(linked(path.join('gitdirs', 'proj', 'worktrees', 'feat')).wt), 'proj');
  })) p++; else f++;

  if (test('linkedWorktreeGitdir: the resolved gitdir for all three worktree layouts', () => {
    const layouts = [path.join('proj', '.git', 'worktrees', 'feat'), path.join('proj.git', 'worktrees', 'feat'), path.join('gitdirs', 'proj', 'worktrees', 'feat')];
    for (const rel of layouts) {
      const { wt, gitdir } = linked(rel);
      assert.strictEqual(linkedWorktreeGitdir(wt), gitdir, rel);
    }
  })) p++; else f++;

  if (test('linkedWorktreeGitdir: null for a .git dir, no .git, a .git file without gitdir:, and a submodule', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    const empty = path.join(base, 'empty');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, '.git'), 'not a pointer\n');
    const sub = path.join(base, 'parent', 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    assert.strictEqual(linkedWorktreeGitdir(repo), null, '.git dir');
    assert.strictEqual(linkedWorktreeGitdir(plain), null, 'no .git');
    assert.strictEqual(linkedWorktreeGitdir(empty), null, 'no gitdir: line');
    assert.strictEqual(linkedWorktreeGitdir(sub), null, 'submodule');
  })) p++; else f++;

  if (test('a deleted .claude/worktrees/<name> falls back to the path shape', () => {
    assert.strictEqual(repoNameFor('/nowhere/backlog-manager/.claude/worktrees/zen-joliot-19719c'), 'backlog-manager');
  })) p++; else f++;

  if (test('a deleted .worktrees/<n> falls back to the path shape', () => {
    assert.strictEqual(repoNameFor('/nowhere/backlog-manager/.worktrees/18'), 'backlog-manager');
  })) p++; else f++;

  if (test('a path that only passes through a worktrees folder is not one', () => {
    assert.strictEqual(repoNameFor('/nowhere/repo/.claude/worktrees/x/packages/api'), null);
  })) p++; else f++;

  if (test('a plain folder outside git, and no path, are null', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-'));
    assert.strictEqual(repoNameFor(base), null);
    assert.strictEqual(repoNameFor(null), null);
  })) p++; else f++;

  /** A worktree remembered as `my-repo` whose `.git` file now names `moved`, so the name it answers tells a held answer from a fresh one. */
  const remembered = (): string => {
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    assert.strictEqual(repoNameFor(wt), 'my-repo');
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nowhere/moved/.git/worktrees/zen\n');
    return wt;
  };

  if (test('past the cap the oldest name is dropped and read again on its next use (#948)', () => {
    const wt = remembered();
    for (let i = 0; i < REPO_NAMES_MAX - 1; i++) repoNameFor(`/nowhere/r/.worktrees/${i}`);
    assert.strictEqual(repoNameFor(wt), 'my-repo', 'at the cap it is still held');
    for (let i = 0; i < REPO_NAMES_MAX; i++) repoNameFor(`/nowhere/s/.worktrees/${i}`);
    assert.strictEqual(repoNameFor(wt), 'moved');
  })) p++; else f++;

  if (test('a name asked for on every pass stays, however many others come (#948)', () => {
    const wt = remembered();
    for (let i = 0; i < 2 * REPO_NAMES_MAX; i++) {
      repoNameFor(`/nowhere/r/.worktrees/${i}`);
      if (i % 1000 === 0) assert.strictEqual(repoNameFor(wt), 'my-repo');
    }
    assert.strictEqual(repoNameFor(wt), 'my-repo');
  })) p++; else f++;

  if (test('the null of a main checkout is held like a name, until the memo is cleared', () => {
    const repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-wtrepo-')), 'main-repo');
    const dotGit = path.join(repo, '.git');
    fs.mkdirSync(dotGit, { recursive: true });
    assert.strictEqual(repoNameFor(repo), null);
    fs.rmdirSync(dotGit);
    fs.writeFileSync(dotGit, 'gitdir: /nowhere/moved/.git/worktrees/zen\n');
    assert.strictEqual(repoNameFor(repo), null);
    clearRepoNameMemo();
    assert.strictEqual(repoNameFor(repo), 'moved');
  })) p++; else f++;

  if (await testAsync('the warm answers as the read does, and what it has read is not read again', async () => {
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    const main = path.join(path.dirname(path.dirname(wt)), 'my-repo');
    const deleted = '/nowhere/r/.worktrees/x';
    await warmRepoNames([wt, main, deleted, wt]);
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nowhere/moved/.git/worktrees/zen\n');
    assert.deepStrictEqual([wt, main, deleted].map(repoNameFor), ['my-repo', null, 'r']);
  })) p++; else f++;

  if (await testAsync('a drive that does not answer: the name comes from the path, nothing reads it, and the real one replaces it once heard', async () => {
    // Real folders with a name to read, so a synchronous read of either would show as `my-repo`.
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    const inShape = path.join(path.dirname(wt), '.worktrees', 'zen');
    fs.mkdirSync(inShape, { recursive: true });
    fs.copyFileSync(path.join(wt, '.git'), path.join(inShape, '.git'));
    const answers: ((text: string | null) => void)[] = [];
    const queue = createDriveQueue(40);
    const started = Date.now();
    await warmRepoNames([wt, inShape], queue, () => new Promise(resolve => { answers.push(resolve); }));
    assert.ok(Date.now() - started < 1000, 'gave up');
    assert.deepStrictEqual([wt, inShape].map(repoNameFor), [null, 'elsewhere']);
    assert.strictEqual(answers.length, 1, 'one read at a time');
    answers[0]('gitdir: /nowhere/heard/.git/worktrees/zen\n');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.strictEqual(repoNameFor(wt), 'heard');
  })) p++; else f++;

  if (await testAsync('a read that fails at once for want of a file descriptor is not remembered either (#949)', async () => {
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    const queue = createDriveQueue(20);
    const broken = failReads(q => q === path.join(wt, '.git'));
    try { await warmRepoNames([wt], queue); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    await warmRepoNames([wt], queue);
    assert.strictEqual(repoNameFor(wt), 'my-repo');
  })) p++; else f++;

  if (await testAsync('a read that fails only after the time is up is not remembered: the next warm asks again', async () => {
    const wt = layout(repoGit => path.join(repoGit, 'worktrees', 'zen'));
    const queue = createDriveQueue(40);
    await warmRepoNames([wt], queue, () => new Promise((_, reject) => { setTimeout(() => reject(new Error('ETIMEDOUT')), 60); }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.strictEqual(repoNameFor(wt), null, 'still not read synchronously');
    await warmRepoNames([wt], queue);
    assert.strictEqual(repoNameFor(wt), 'my-repo');
  })) p++; else f++;

  console.log(`\nworktree-repo: ${p} passed, ${f} failed`);
  return f;
}
