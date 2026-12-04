/**
 * #747 — `gitFingerprint` (`server/lib/git-fingerprint.ts`): a stat-only print of a repo's `.git` that moves whenever anything the Git view reads from
 * refs, config, HEAD, the index or the worktree list moves, and stays put for working-tree edits (which only `git status` can see). Real repos from
 * `test/git-fixture.ts`; no git runs inside the code under test.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { gitFingerprint } from '../../server/lib/git-fingerprint.js';
import { GitFixture } from '../git-fixture.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

/** The three dirs `repoIdentity` reports, asked of git itself. */
function where(fx: GitFixture, cwd: string): { toplevel: string; gitDir: string; commonDir: string } {
  const [toplevel, commonDir, gitDir] = fx.git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']).split('\n');
  return { toplevel, commonDir: fs.realpathSync(commonDir), gitDir: fs.realpathSync(gitDir) };
}

/** A clone of a bare origin with `main` and `feat/x`, a local `feat/x` and one commit on main. */
function repo(fx: GitFixture): { origin: string; dir: string } {
  const origin = fx.bare('origin.git', ['main', 'feat/x']);
  const dir = fx.clone(origin, 'repo');
  fx.git(dir, ['branch', 'feat/x', 'origin/feat/x']);
  fx.commit(dir, 'local one');
  return { origin, dir };
}

export async function run(): Promise<number> {
  console.log('\n=== git fingerprint (#747) ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { if (ok) p++; else f++; };

  check(await test('case 1: same repo, nothing changed → identical print, twice', async () => {
    const fx = new GitFixture();
    try {
      const { dir } = repo(fx);
      const a = await gitFingerprint(where(fx, dir));
      const b = await gitFingerprint(where(fx, dir));
      assert.ok(a !== null);
      assert.strictEqual(a, b);
    } finally { fx.cleanup(); }
  }));

  /** Each mutation must move the print. Fresh fixture per case so one cannot mask another. */
  const moves: [string, (fx: GitFixture, dir: string, origin: string) => void][] = [
    ['commit on the checked-out branch', (fx, dir) => fx.commit(dir, 'two')],
    ['commit on feat/x while on main (nested ref dir)', (fx, dir) => {
      const sha = fx.git(dir, ['commit-tree', '-p', 'feat/x', '-m', 'x2', 'feat/x^{tree}']);
      fx.git(dir, ['update-ref', 'refs/heads/feat/x', sha]);
    }],
    ['branch -D feat/x', (fx, dir) => fx.git(dir, ['branch', '-D', 'feat/x'])],
    ['pack-refs --all, then a packed-only branch deleted', (fx, dir) => {
      fx.git(dir, ['branch', 'packed-only']);
      fx.git(dir, ['pack-refs', '--all']);
      // The print is taken by the caller before this runs, so re-take it: deleting a packed-only ref rewrites packed-refs alone.
    }],
    ['fetch that moves origin/main', (fx, _dir, origin) => {
      const other = fx.clone(origin, 'other');
      fx.commit(other, 'upstream');
      fx.git(other, ['push', '-q', 'origin', 'main']);
      fx.git(fx.p('repo'), ['fetch', '-q', 'origin']);
    }],
    ['checkout another branch', (fx, dir) => fx.git(dir, ['checkout', '-q', 'feat/x'])],
    ['config remote.origin.url', (fx, dir) => fx.git(dir, ['config', 'remote.origin.url', 'https://example.invalid/r.git'])],
    ['worktree add', (fx, dir) => fx.git(dir, ['worktree', 'add', '-q', fx.p('wt'), 'feat/x'])],
    ['git add <file> (the index)', (fx, dir) => { fs.writeFileSync(path.join(dir, 'staged.txt'), 's'); fx.git(dir, ['add', 'staged.txt']); }],
  ];
  for (const [name, mutate] of moves) {
    check(await test(`case 2: moves on ${name}`, async () => {
      const fx = new GitFixture();
      try {
        const { dir, origin } = repo(fx);
        if (name.startsWith('pack-refs')) {
          mutate(fx, dir, origin);
          const before = await gitFingerprint(where(fx, dir));
          fx.git(dir, ['branch', '-D', 'packed-only']);
          assert.ok(!fs.existsSync(path.join(dir, '.git', 'refs', 'heads', 'packed-only')), 'the ref is packed only');
          assert.notStrictEqual(await gitFingerprint(where(fx, dir)), before);
          return;
        }
        const before = await gitFingerprint(where(fx, dir));
        mutate(fx, dir, origin);
        assert.notStrictEqual(await gitFingerprint(where(fx, dir)), before);
      } finally { fx.cleanup(); }
    }));
  }

  check(await test('case 2: moves on worktree remove, and on a checkout inside a linked worktree', async () => {
    const fx = new GitFixture();
    try {
      const { dir } = repo(fx);
      fx.git(dir, ['worktree', 'add', '-q', fx.p('wt'), 'feat/x']);
      const a = await gitFingerprint(where(fx, dir));
      fx.git(fx.p('wt'), ['checkout', '-q', '-b', 'other']);
      const b = await gitFingerprint(where(fx, dir));
      assert.notStrictEqual(b, a, 'another worktree checked out a branch');
      fx.git(dir, ['worktree', 'remove', fx.p('wt')]);
      assert.notStrictEqual(await gitFingerprint(where(fx, dir)), b, 'worktree removed');
    } finally { fx.cleanup(); }
  }));

  check(await test('case 3: unstaged edit, untracked files, `git status` with optional locks off, a lock file and FETCH_HEAD in .git → print unchanged', async () => {
    const fx = new GitFixture();
    try {
      const { dir } = repo(fx);
      const before = await gitFingerprint(where(fx, dir));
      fs.appendFileSync(path.join(dir, 'local-one.txt'), ' edited');
      fs.writeFileSync(path.join(dir, 'untracked.txt'), 'u');
      fs.mkdirSync(path.join(dir, 'deep', 'er'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'deep', 'er', 'f.txt'), 'f');
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['status', '--porcelain=v1'], { cwd: dir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
      // A lock file come and gone, and a new FETCH_HEAD, bump `.git`'s own mtime: neither is a fact the view reads.
      fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');
      fs.rmSync(path.join(dir, '.git', 'index.lock'));
      fs.writeFileSync(path.join(dir, '.git', 'FETCH_HEAD'), '');
      assert.strictEqual(await gitFingerprint(where(fx, dir)), before);
    } finally { fx.cleanup(); }
  }));

  check(await test('case 4: a linked-worktree pin reads its own HEAD and index', async () => {
    const fx = new GitFixture();
    try {
      const { dir } = repo(fx);
      fx.git(dir, ['worktree', 'add', '-q', fx.p('wt'), 'feat/x']);
      const wt = fx.p('wt');
      const w = where(fx, wt);
      assert.ok(w.gitDir.startsWith(path.join(w.commonDir, 'worktrees')), 'gitDir is the per-worktree dir');
      const a = await gitFingerprint(w);
      fs.writeFileSync(path.join(dir, 'main-staged.txt'), 'm');
      fx.git(dir, ['add', 'main-staged.txt']);
      assert.strictEqual(await gitFingerprint(w), a, "the main worktree's index is not the linked pin's");
      fx.commit(wt, 'in the linked worktree');
      const b = await gitFingerprint(w);
      assert.notStrictEqual(b, a, 'a commit in the linked worktree');
      fx.commit(dir, 'on main, a shared branch');
      assert.notStrictEqual(await gitFingerprint(w), b, 'a shared branch moved from the main worktree');
    } finally { fx.cleanup(); }
  }));

  check(await test('I2: a reftable repo — a linked worktree\'s HEAD and a switch to a same-commit branch move the prints', async () => {
    const fx = new GitFixture();
    try {
      const dir = fx.p('rt');
      fx.git(fx.root, ['init', '-q', '--ref-format=reftable', '-b', 'main', dir]);
      fx.commit(dir, 'root');
      fx.git(dir, ['branch', 'feat']);
      fx.git(dir, ['branch', 'other']);
      fx.git(dir, ['worktree', 'add', '-q', fx.p('wt'), 'feat']);
      const wt = fx.p('wt');
      const w = where(fx, wt);
      const m = where(fx, dir);
      const a = await gitFingerprint(w);
      const mainA = await gitFingerprint(m);
      // `other` and `feat` point at the same commit: only the linked worktree's own HEAD moves.
      fx.git(wt, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
      assert.notStrictEqual(await gitFingerprint(w), a, "the linked pin's HEAD moved");
      assert.notStrictEqual(await gitFingerprint(m), mainA, "another worktree's checkout moved for the main pin");
    } finally { fx.cleanup(); }
  }));

  check(await test('case 5: toplevel deleted → null', async () => {
    const fx = new GitFixture();
    try {
      const { dir } = repo(fx);
      const w = where(fx, dir);
      fs.rmSync(dir, { recursive: true, force: true });
      assert.strictEqual(await gitFingerprint(w), null);
    } finally { fx.cleanup(); }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
