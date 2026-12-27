/**
 * #617 Part B — `repoIdentity` and `hasOrigin` (`server/lib/git-identity.ts`), the one copy of the repo-identity probe git-quick, git-fetch and git-stats
 * share. Fake runners only: the real-git half (a symlinked pin and a linked worktree landing in one group) is git-fetch.test.ts case 3b.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { currentBranch, hasOrigin, repoIdentity, shortRefName, type IdentityRun } from '../../server/lib/git-identity.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn()
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

/** A runner that answers every call with `code` and `stdout`, recording the argv. */
function fake(code: number, stdout: string, calls: string[][] = []): IdentityRun {
  return async (_cwd, args) => { calls.push(args); return { code, stdout }; };
}

export async function run(): Promise<number> {
  console.log('\n=== git identity (#617) ===\n');
  let p = 0, f = 0;
  const check = (ok: boolean): void => { if (ok) p++; else f++; };

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-identity-')));
  const realCommon = path.join(tmp, 'repo', '.git');
  fs.mkdirSync(realCommon, { recursive: true });
  const linked = path.join(tmp, 'link');
  fs.symlinkSync(path.join(tmp, 'repo'), linked);

  check(await test('repoIdentity: exit 0, three lines → all trimmed, the common and git dirs realpathed through a symlink', async () => {
    const calls: string[][] = [];
    const id = await repoIdentity('/x', fake(0, `  ${linked}  \n  ${path.join(linked, '.git')}  \n  ${path.join(linked, '.git')}  \n`, calls));
    assert.deepStrictEqual(id, { ok: true, toplevel: linked, commonDir: realCommon, gitDir: realCommon });
    assert.deepStrictEqual(calls, [['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']]);
  }));

  check(await test('repoIdentity: a linked worktree → gitDir is its own dir under the common dir', async () => {
    const wtDir = path.join(realCommon, 'worktrees', 'wt');
    fs.mkdirSync(wtDir, { recursive: true });
    const id = await repoIdentity('/x', fake(0, `${tmp}/wt\n${realCommon}\n${wtDir}\n`));
    assert.deepStrictEqual(id, { ok: true, toplevel: `${tmp}/wt`, commonDir: realCommon, gitDir: wtDir });
  }));

  check(await test('repoIdentity: exit 0 with two lines (no git dir) → malformed', async () => {
    assert.deepStrictEqual(await repoIdentity('/x', fake(0, `${linked}\n${path.join(linked, '.git')}\n`)), { ok: false, reason: 'malformed' });
  }));

  check(await test('currentBranch: the full ref without refs/heads/, null when detached, not ok on any other exit', async () => {
    const calls: string[][] = [];
    assert.deepStrictEqual(await currentBranch('/x', fake(0, 'refs/heads/heads/v2\n', calls)), { ok: true, branch: 'heads/v2' });
    assert.deepStrictEqual(calls, [['symbolic-ref', '-q', 'HEAD']]);
    assert.deepStrictEqual(await currentBranch('/x', fake(1, '')), { ok: true, branch: null });
    assert.deepStrictEqual(await currentBranch('/x', fake(128, '')), { ok: false, code: 128 });
  }));

  check(await test('shortRefName: drops refs/remotes/ or refs/heads/ once, whatever follows', async () => {
    assert.deepStrictEqual(['refs/remotes/origin/v2', 'refs/heads/main', 'refs/heads/refs/heads/x', 'refs/tags/v2'].map(shortRefName),
      ['origin/v2', 'main', 'refs/heads/x', 'refs/tags/v2']);
  }));

  check(await test('repoIdentity: exit 128 → not-git', async () => {
    assert.deepStrictEqual(await repoIdentity('/x', fake(128, '')), { ok: false, reason: 'not-git' });
  }));

  check(await test('repoIdentity: exit 0 with one line → malformed', async () => {
    assert.deepStrictEqual(await repoIdentity('/x', fake(0, `${linked}\n`)), { ok: false, reason: 'malformed' });
  }));

  check(await test('repoIdentity: a common dir that does not exist → malformed', async () => {
    assert.deepStrictEqual(await repoIdentity('/x', fake(0, `${linked}\n${path.join(tmp, 'gone', '.git')}\n`)), { ok: false, reason: 'malformed' });
  }));

  check(await test('hasOrigin: origin → true; upstream only → false; padded origin among others → true; exit 1 → null', async () => {
    const calls: string[][] = [];
    assert.strictEqual(await hasOrigin('/x', fake(0, 'origin\n', calls)), true);
    assert.deepStrictEqual(calls, [['remote']]);
    assert.strictEqual(await hasOrigin('/x', fake(0, 'upstream\n')), false);
    assert.strictEqual(await hasOrigin('/x', fake(0, '  origin  \nfork\n')), true);
    assert.strictEqual(await hasOrigin('/x', fake(1, '')), null);
  }));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
