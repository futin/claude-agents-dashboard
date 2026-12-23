/** `server/lib/account-links.ts` — a second login folder shares the main setup through links, and never loses a file of its own to one. */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SHARED_ITEMS, sharesProjects } from '../../server/lib/account-folders.js';
import { ensureLinks, linkLoginFolders } from '../../server/lib/account-links.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const DIRS = ['agents', 'commands', 'hooks', 'plugins', 'skills', 'projects'];

/** A home whose `~/.claude` holds every shared item but those in `without`, and an empty second folder. */
function fixture(without: string[] = []): { home: string; main: string; dir: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-links-'));
  const main = path.join(home, '.claude');
  const dir = path.join(home, '.claude-b');
  fs.mkdirSync(main);
  fs.mkdirSync(dir);
  for (const item of SHARED_ITEMS) {
    if (without.includes(item)) continue;
    if (DIRS.includes(item)) fs.mkdirSync(path.join(main, item));
    else fs.writeFileSync(path.join(main, item), `main ${item}`);
  }
  return { home, main, dir };
}

/** Every entry of a folder with what it is, so two listings compare link targets and not only names. */
function listing(dir: string): string[] {
  return fs.readdirSync(dir).sort().map(n => {
    const at = path.join(dir, n);
    const st = fs.lstatSync(at);
    return `${n} ${st.isSymbolicLink() ? `-> ${fs.readlinkSync(at)}` : st.isDirectory() ? 'dir' : fs.readFileSync(at, 'utf8')} ${st.ino}`;
  });
}

export function run(): number {
  console.log('\n=== account links ===\n');
  let p = 0, f = 0;

  if (test('the shared items are the nine of the design', () => {
    assert.deepEqual([...SHARED_ITEMS], [
      'settings.json', 'CLAUDE.md', 'agents', 'commands', 'hooks', 'plugins', 'skills', 'projects', 'session-analytics-log.md'
    ]);
  })) p++; else f++;

  if (test('every missing item is linked to the main folder', () => {
    const { home, main, dir } = fixture();
    assert.deepEqual(ensureLinks(dir, home), { ownItems: [], sharesProjects: true });
    for (const item of SHARED_ITEMS) assert.equal(fs.readlinkSync(path.join(dir, item)), path.join(main, item));
  })) p++; else f++;

  if (test('an item the main folder lacks is skipped and not reported', () => {
    const { home, dir } = fixture(['commands', 'session-analytics-log.md']);
    fs.writeFileSync(path.join(dir, 'session-analytics-log.md'), 'only here');
    assert.deepEqual(ensureLinks(dir, home), { ownItems: [], sharesProjects: true });
    assert.equal(fs.existsSync(path.join(dir, 'commands')), false);
    assert.equal(fs.readFileSync(path.join(dir, 'session-analytics-log.md'), 'utf8'), 'only here');
  })) p++; else f++;

  if (test("a real file in a link's place stays as it is and is reported", () => {
    const { home, main, dir } = fixture();
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'my own rules\n');
    assert.deepEqual(ensureLinks(dir, home).ownItems, ['CLAUDE.md']);
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'my own rules\n');
    assert.equal(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(main, 'CLAUDE.md'), 'utf8'), 'main CLAUDE.md');
  })) p++; else f++;

  if (test('a link that points somewhere else is the account\'s own, dangling or not', () => {
    const { home, dir } = fixture();
    const elsewhere = path.join(home, 'my-skills');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(dir, 'skills'));
    fs.symlinkSync(path.join(home, 'gone'), path.join(dir, 'agents'));
    assert.deepEqual(ensureLinks(dir, home).ownItems, ['agents', 'skills']);
    assert.equal(fs.readlinkSync(path.join(dir, 'skills')), elsewhere);
    assert.equal(fs.readlinkSync(path.join(dir, 'agents')), path.join(home, 'gone'));
  })) p++; else f++;

  if (test('projects count as shared for the main folder and through a link, not for a real or missing folder', () => {
    const { home, main, dir } = fixture();
    assert.equal(sharesProjects(main, home), true);
    assert.equal(sharesProjects(dir, home), false, 'missing');
    fs.mkdirSync(path.join(dir, 'projects'));
    assert.equal(sharesProjects(dir, home), false, 'a real folder');
    assert.deepEqual(ensureLinks(dir, home), { ownItems: ['projects'], sharesProjects: false });
    fs.rmdirSync(path.join(dir, 'projects'));
    fs.symlinkSync(path.join(main, 'projects'), path.join(dir, 'projects'));
    assert.equal(sharesProjects(dir, home), true);
  })) p++; else f++;

  if (test('an item that is itself a link in the main folder still counts as shared', () => {
    const { home, main, dir } = fixture(['agents']);
    const real = path.join(home, 'claude-global', 'agents');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, path.join(main, 'agents'));
    fs.symlinkSync(real, path.join(dir, 'agents'));
    assert.deepEqual(ensureLinks(dir, home).ownItems, []);
  })) p++; else f++;

  if (test('a second run changes nothing', () => {
    const { home, dir } = fixture();
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'mine');
    const first = ensureLinks(dir, home);
    const before = listing(dir);
    assert.deepEqual(ensureLinks(dir, home), first);
    assert.deepEqual(listing(dir), before);
  })) p++; else f++;

  if (test('at boot every signed-in folder but the main one gets its links; one without a login is left alone', () => {
    const { home, main, dir } = fixture(['agents']);
    fs.mkdirSync(path.join(main, 'agents'), { recursive: true });
    const signedOut = path.join(home, '.claude-old');
    fs.mkdirSync(signedOut);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'a' } }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'b' } }));
    linkLoginFolders(home, {});
    assert.equal(fs.realpathSync(path.join(dir, 'agents')), fs.realpathSync(path.join(main, 'agents')));
    assert.deepEqual(fs.readdirSync(signedOut), []);
  })) p++; else f++;

  if (test('the main folder is never touched, not even where it lacks an item', () => {
    const { home, main } = fixture(['commands']);
    const before = listing(main);
    assert.deepEqual(ensureLinks(main, home), { ownItems: [], sharesProjects: true });
    assert.deepEqual(listing(main), before);
  })) p++; else f++;

  console.log(`\n  Passed: ${p}   Failed: ${f}`);
  return f;
}
