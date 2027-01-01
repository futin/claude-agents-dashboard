/** Which checkout a proposed task starts in (`server/lib/task-folder.ts`), over real folders and a drive that does not answer. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { askTaskFolder, resetTaskFolders, taskFolders } from '../../server/lib/task-folder.js';
import { hangDrive } from '../hung-drive.js';

async function test(name: string, fn: (base: string) => Promise<void>): Promise<boolean> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-taskdir-'));
  resetTaskFolders();
  try { await fn(base); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const mkdir = (...seg: string[]): string => { const p = path.join(...seg); fs.mkdirSync(p, { recursive: true }); return p; };
const write = (file: string, text = ''): void => { mkdir(path.dirname(file)); fs.writeFileSync(file, text); };

/** `<base>/billing-api` with a `.git` folder, and a linked worktree of it at `at`. */
function repo(base: string, at = '.worktrees/ledger'): { main: string; git: string; wt: string } {
  const main = mkdir(base, 'billing-api');
  const git = mkdir(main, '.git');
  const wt = mkdir(main, at);
  mkdir(git, 'worktrees', 'ledger');
  write(path.join(wt, '.git'), `gitdir: ${path.join(git, 'worktrees', 'ledger')}\n`);
  return { main, git, wt };
}

/** Counts the asynchronous reads at or below `root` while `fn` runs. */
async function readsBelow(root: string, fn: () => Promise<unknown>): Promise<number> {
  const io = fs.promises as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = ['stat', 'lstat', 'readFile', 'readdir', 'access', 'open'];
  const real = Object.fromEntries(names.map(n => [n, io[n]!]));
  let n = 0;
  for (const name of names) io[name] = (...args) => { if (String(args[0]).startsWith(root)) n++; return real[name]!.apply(fs.promises, args); };
  try { await fn(); } finally { Object.assign(io, real); }
  return n;
}

const listed = async (cwd: string) => (await taskFolders([cwd]))(cwd);

export async function run(): Promise<number> {
  console.log('\n=== task-folder.ts ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(await test('a cwd in a subfolder is lifted to the checkout root, in the list and for a start', async base => {
    const { main } = repo(base);
    const cwd = mkdir(main, 'server', 'lib');
    const want = { answer: 'stands', root: main, project: 'billing-api', folder: null, linked: false, hasOrigin: false };
    assert.deepStrictEqual(await listed(cwd), want);
    assert.deepStrictEqual(await askTaskFolder(cwd), want);
  }));

  tally(await test('a linked worktree is its own root, named after its repository, with its path inside the main checkout', async base => {
    const { wt } = repo(base);
    const want = { answer: 'stands', root: wt, project: 'billing-api', folder: '.worktrees/ledger', linked: true, hasOrigin: false };
    assert.deepStrictEqual(await askTaskFolder(mkdir(wt, 'client')), want);
  }));

  tally(await test('a worktree outside its main checkout is named by its last segment', async base => {
    const { wt } = repo(base, '../elsewhere/ledger-side');
    assert.strictEqual((await askTaskFolder(wt)).folder, 'ledger-side');
  }));

  tally(await test('a submodule is a checkout of its own, not a worktree', async base => {
    const { main } = repo(base);
    const sub = mkdir(main, 'vendor', 'reports');
    write(path.join(sub, '.git'), 'gitdir: ../../.git/modules/reports\n');
    const got = await askTaskFolder(sub);
    assert.deepStrictEqual([got.root, got.project, got.folder, got.linked], [sub, 'reports', null, false]);
  }));

  tally(await test('no .git anywhere gives the cwd itself', async base => {
    const cwd = mkdir(base, 'notes', 'may');
    assert.deepStrictEqual(await askTaskFolder(cwd), { answer: 'stands', root: cwd, project: 'may', folder: null, linked: false, hasOrigin: false });
  }));

  tally(await test('origin: a loose ref, a packed ref, and neither', async base => {
    const loose = repo(path.join(base, 'a')), packed = repo(path.join(base, 'b')), none = repo(path.join(base, 'c'));
    write(path.join(loose.git, 'refs', 'remotes', 'origin', 'feat', 'x'), 'abc\n');
    write(path.join(packed.git, 'packed-refs'), '# pack-refs with: peeled\nabc refs/heads/main\nabc refs/remotes/origin/main\n');
    write(path.join(none.git, 'packed-refs'), 'abc refs/heads/main\nabc refs/remotes/upstream/main\n');
    mkdir(none.git, 'refs', 'remotes', 'origin', 'feat');
    assert.strictEqual((await askTaskFolder(loose.wt)).hasOrigin, true);
    assert.strictEqual((await askTaskFolder(packed.wt)).hasOrigin, true);
    assert.strictEqual((await askTaskFolder(none.wt)).hasOrigin, false, 'an empty folder left behind is no ref');
  }));

  tally(await test('a second list asks no disk again', async base => {
    const { wt } = repo(base);
    const gone = path.join(base, 'billing-api', '.worktrees', 'removed');
    assert.ok(await readsBelow(base, () => taskFolders([wt, gone])) > 0);
    assert.strictEqual(await readsBelow(base, () => taskFolders([wt, gone])), 0);
  }));

  tally(await test('a gone folder is named by its path, and a start sees it when it is back', async base => {
    const main = path.join(base, 'billing-api');
    const wt = path.join(main, '.claude', 'worktrees', 'ledger');
    const cwd = path.join(wt, 'server');
    const want = { answer: 'gone', root: wt, project: 'billing-api', folder: '.claude/worktrees/ledger', linked: true, hasOrigin: false };
    assert.deepStrictEqual(await listed(cwd), want);
    assert.deepStrictEqual(await askTaskFolder(cwd), want);
    assert.strictEqual((await askTaskFolder(path.join(base, 'ledger-web'))).project, 'ledger-web');
    repo(base, '.claude/worktrees/ledger');
    mkdir(cwd);
    assert.strictEqual((await askTaskFolder(cwd)).answer, 'stands');
    assert.strictEqual((await listed(cwd)).answer, 'stands', 'and the list hears of it');
  }));

  tally(await test('one failed read is no answer: nothing is kept and no outer checkout is taken instead', async base => {
    const { main, wt } = repo(base);
    const io = fs.promises as unknown as { stat: (...a: unknown[]) => Promise<unknown> };
    const real = io.stat;
    const failAt = (target: string): void => {
      io.stat = async (...a) => {
        if (String(a[0]) === target) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        return real.apply(fs.promises, a);
      };
    };
    try {
      failAt(path.join(wt, '.git'));
      const asked = await askTaskFolder(wt);
      assert.strictEqual(asked.answer, 'silent');
      assert.notStrictEqual(asked.root, main);
      assert.strictEqual((await listed(wt)).answer, 'silent');
      failAt(wt);
      assert.strictEqual((await listed(wt)).answer, 'silent');
    } finally { io.stat = real; }
    assert.strictEqual((await listed(wt)).answer, 'stands');
  }));

  tally(await test('a drive that does not answer: silent, no synchronous read, no second ask, and heard once it answers', async base => {
    const { wt } = repo(base);
    const drive = hangDrive(base);
    try {
      const first = await listed(wt);
      assert.deepStrictEqual([first.answer, first.project, first.folder], ['silent', 'billing-api', '.worktrees/ledger']);
      assert.strictEqual(await readsBelow(base, () => taskFolders([wt])), 0);
      assert.strictEqual((await askTaskFolder(wt)).answer, 'silent');
      assert.deepStrictEqual(drive.touched, []);
      await drive.answer();
    } finally { await drive.answer(); drive.restore(); }
    assert.strictEqual(await readsBelow(base, async () => assert.strictEqual((await listed(wt)).answer, 'stands')), 0);
  }));

  resetTaskFolders();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(n => process.exit(n > 0 ? 1 : 0));
