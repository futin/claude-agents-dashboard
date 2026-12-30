/**
 * `server/lib/account-folders.ts` — which config folders on this machine hold a login, whose it is, and the environment a child needs to run on one.
 * Every case plants its own home; none reads the developer's, and none asks the Keychain.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  accountDataDir, folderAccountUuid, folderEnv, keychainService, listLoginFolders, scanLoginFolders, sharesProjects
} from '../../server/lib/account-folders.js';
import { failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const D = 'dddddddd-0000-4000-8000-000000000004';

function newHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'account-folders-'));
}

/** Plant a login folder; `uuid` null writes an identity file that names nobody. Returns the folder. */
function plant(home: string, name: string, uuid: string | null): string {
  const dir = path.isAbsolute(name) ? name : path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = dir === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(dir, '.claude.json');
  fs.writeFileSync(file, JSON.stringify(uuid ? { oauthAccount: { accountUuid: uuid, emailAddress: 'x@example.com' } } : { projects: {} }));
  return dir;
}

export function run(): number {
  console.log('\n=== account folders ===\n');
  let p = 0, f = 0;

  if (test('the main folder and every ~/.claude-* folder with a login are found, and nothing else', () => {
    const home = newHome();
    const a = plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    plant(home, '.claude-c', null);
    fs.mkdirSync(path.join(home, '.claude-empty'));
    fs.writeFileSync(path.join(home, '.claude-x'), 'a plain file');
    assert.deepEqual(listLoginFolders(home, {}), [
      { dir: a, main: true, accountUuid: A },
      { dir: b, main: false, accountUuid: B }
    ]);
  })) p++; else f++;

  if (test('an identity gone between its stat and its read is not kept as signed out: the same file is read again (#949)', () => {
    const home = newHome();
    plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    const gone = failReads(q => q === path.join(b, '.claude.json'), 0, 1, q => Object.assign(new Error(`ENOENT: ${q}`), { code: 'ENOENT' }));
    try {
      const first = scanLoginFolders(home, {});
      assert.deepEqual([first.folders.map(x => x.accountUuid), first.complete, first.passing], [[A], false, [b]]);
      const next = scanLoginFolders(home, {});
      assert.deepEqual([next.folders.map(x => x.accountUuid), next.complete, next.passing], [[A, B], true, []]);
    } finally {
      gone.restore();
    }
    assert.equal(gone.failures(), 1);
  })) p++; else f++;

  if (test("the server's own CLAUDE_CONFIG_DIR does not make its folder the main one", () => {
    const home = newHome();
    plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    assert.deepEqual(listLoginFolders(home, { CLAUDE_CONFIG_DIR: b }).map(x => [x.accountUuid, x.main]), [[A, true], [B, false]]);
  })) p++; else f++;

  if (test('without a login in ~/.claude the CLAUDE_CONFIG_DIR folder is main, wherever it is', () => {
    const home = newHome();
    fs.mkdirSync(path.join(home, '.claude'));
    plant(home, '.claude-b', B);
    const own = plant(home, path.join(home, 'elsewhere', 'claude-config'), D);
    assert.deepEqual(listLoginFolders(home, { CLAUDE_CONFIG_DIR: ` ${own} ` }).map(x => [x.accountUuid, x.main, x.dir]), [
      [D, true, own], [B, false, path.join(home, '.claude-b')]
    ]);
  })) p++; else f++;

  if (test('the same outside folder beside a signed-in ~/.claude is a second account', () => {
    const home = newHome();
    plant(home, '.claude', A);
    const own = plant(home, path.join(home, 'elsewhere', 'claude-config'), D);
    assert.deepEqual(listLoginFolders(home, { CLAUDE_CONFIG_DIR: own }).map(x => [x.accountUuid, x.main]), [[A, true], [D, false]]);
  })) p++; else f++;

  if (test('a given folder that keeps its own sessions is main, signed in or not, because a launch on ~/.claude would write where this process never looks', () => {
    const home = newHome();
    const a = plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    const env = { CLAUDE_CONFIG_DIR: b };
    const main = (): string[] => listLoginFolders(home, env).filter(x => x.main).map(x => x.accountUuid);
    const shares = (): boolean[] => [a, b].map(dir => sharesProjects(dir, home, env));
    fs.mkdirSync(path.join(a, 'projects'));
    assert.deepEqual([main(), shares()], [[A], [true, false]], 'no projects yet: the link is made at the next launch');
    fs.symlinkSync(path.join(a, 'projects'), path.join(b, 'projects'));
    assert.deepEqual([main(), shares()], [[A], [true, true]]);
    fs.rmSync(path.join(b, 'projects'));
    fs.mkdirSync(path.join(b, 'projects'));
    assert.deepEqual([main(), shares()], [[B], [false, true]]);
    assert.deepEqual(listLoginFolders(home, {}).filter(x => x.main).map(x => x.accountUuid), [A], 'for a process that was not given it nothing changes');
    fs.rmSync(path.join(b, '.claude.json'));
    assert.deepEqual([main(), shares()], [[], [false, true]], 'it runs on an API key there');
    fs.rmSync(path.join(b, 'projects'), { recursive: true });
    assert.deepEqual([main(), shares()], [[], [false, true]], 'the same before its first session');
    fs.symlinkSync(path.join(a, 'projects'), path.join(b, 'projects'));
    assert.deepEqual([main(), shares()], [[A], [true, true]], 'signed out of a folder that shares');
  })) p++; else f++;

  if (test('one account in two folders is listed once: the main folder wins, else the first by name', () => {
    const home = newHome();
    const a = plant(home, '.claude', A);
    plant(home, '.claude-a2', A);
    assert.deepEqual(listLoginFolders(home, {}), [{ dir: a, main: true, accountUuid: A }]);

    const other = newHome();
    plant(other, '.claude-b', B);
    const first = plant(other, '.claude-a', B);
    assert.deepEqual(listLoginFolders(other, {}), [{ dir: first, main: false, accountUuid: B }]);
  })) p++; else f++;

  if (test('no login anywhere is an empty list, and so is a home that is not there', () => {
    const home = newHome();
    fs.mkdirSync(path.join(home, '.claude'));
    assert.deepEqual(listLoginFolders(home, {}), []);
    assert.deepEqual(listLoginFolders(path.join(home, 'gone'), {}), []);
  })) p++; else f++;

  if (test('a damaged identity file drops that folder alone', () => {
    const home = newHome();
    plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    plant(home, '.claude-c', C);
    fs.writeFileSync(path.join(b, '.claude.json'), '{"oauthAccount":{"accountU');
    assert.deepEqual(listLoginFolders(home, {}).map(x => x.accountUuid), [A, C]);
  })) p++; else f++;

  if (test('a login that changes under the same folder is seen on the next call', () => {
    const home = newHome();
    plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    assert.deepEqual(listLoginFolders(home, {}).map(x => x.accountUuid), [A, B]);
    assert.equal(folderAccountUuid(b, home), B);
    plant(home, '.claude-b', C);
    // The same length and inode, so on a coarse clock only this tells the two writes apart.
    fs.utimesSync(path.join(b, '.claude.json'), new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(listLoginFolders(home, {}).map(x => x.accountUuid), [A, C]);
    assert.equal(folderAccountUuid(b, home), C);
    assert.equal(folderAccountUuid(path.join(home, '.claude'), home), A, "~/.claude's identity is in ~/.claude.json, beside it");
    assert.equal(folderAccountUuid(path.join(home, 'gone'), home), null);
  })) p++; else f++;

  if (test('the Keychain entry is the plain name for ~/.claude and carries the hash of the path for any other', () => {
    assert.equal(keychainService('/Users/x/.claude', '/Users/x'), 'Claude Code-credentials');
    const dir = '/Users/x/.claude-account2';
    const hash = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
    assert.equal(keychainService(dir, '/Users/x'), `Claude Code-credentials-${hash}`);
    assert.equal(hash, '1ae72996');
  })) p++; else f++;

  if (test("a child's environment drops the variable for ~/.claude and carries the folder for any other", () => {
    const home = newHome();
    const a = plant(home, '.claude', A);
    const b = plant(home, '.claude-b', B);
    const base = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/other' };
    const onA = folderEnv(base, a, home);
    assert.equal('CLAUDE_CONFIG_DIR' in onA, false);
    assert.equal(onA.PATH, '/bin');
    assert.equal(folderEnv(base, b, home).CLAUDE_CONFIG_DIR, b);
    assert.deepEqual(base, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/other' });
  })) p++; else f++;

  if (test('account data lives under the home, whatever CLAUDE_CONFIG_DIR says', () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/somewhere/else';
    try {
      assert.equal(accountDataDir('/Users/x'), '/Users/x/.claude/dashboard');
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
  })) p++; else f++;

  console.log(`\n  Passed: ${p}   Failed: ${f}`);
  return f;
}
