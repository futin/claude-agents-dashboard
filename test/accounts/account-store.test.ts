/** `server/lib/account-store.ts` — `accounts.json`: who gets which number, what the user may change, and what happens when the file cannot be trusted. */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { knownAccounts, markRemoved, patchAccount, setDefaultAccount } from '../../server/lib/account-store.js';
import { failListings, failReads } from '../fs-bytes.js';
import type { AccountPatch } from '../../shared/types.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const uuid = (c: string): string => `${c.repeat(8)}-0000-4000-8000-000000000000`;
const A = uuid('a');
const B = uuid('b');
const C = uuid('c');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function plant(home: string, name: string, id: string): string {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = name === '.claude' ? path.join(home, '.claude.json') : path.join(dir, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: id } }));
  return dir;
}

/** A home signed in to A (main) and B. */
function twoAccounts(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-'));
  plant(home, '.claude', A);
  plant(home, '.claude-b', B);
  return home;
}

const fileOf = (home: string): string => path.join(home, '.claude', 'dashboard', 'accounts.json');

/** What `claude auth logout` leaves behind: the folder and its identity file, with nobody named in it. */
const signOut = (home: string, name: string): void => fs.writeFileSync(path.join(home, name, '.claude.json'), '{}');

const accountOf = (home: string, id: string) => knownAccounts({ homeDir: home }).accounts.find(a => a.accountUuid === id)!;
const storedOf = (home: string, id: string): Record<string, unknown> =>
  (JSON.parse(fs.readFileSync(fileOf(home), 'utf8')) as { accounts: Record<string, unknown>[] }).accounts.find(a => a.accountUuid === id)!;
const storedDefault = (home: string): unknown => (JSON.parse(fs.readFileSync(fileOf(home), 'utf8')) as { defaultAccountUuid: unknown }).defaultAccountUuid;

/** {@link twoAccounts} with B signed out and removed. */
function removedB(): string {
  const home = twoAccounts();
  signOut(home, '.claude-b');
  knownAccounts({ homeDir: home, nowMs: 1000, desktopUuids: [B] });
  assert.deepEqual(markRemoved(B, { homeDir: home, nowMs: 2000 }), { ok: true });
  return home;
}

/** `accounts.json` as this machine's first run would write it, with whatever the case wants on top. */
function brief(home: string, nowMs = 1000, desktopUuids: string[] = []): unknown[] {
  return knownAccounts({ homeDir: home, nowMs, desktopUuids }).accounts.map(a => [a.accountUuid, a.number, a.name, a.badge, a.color, a.addedAtMs]);
}

const nameOf = (home: string, id: string): string | undefined => knownAccounts({ homeDir: home }).accounts.find(a => a.accountUuid === id)?.name;

/** Run one `.mts` child under tsx to its end. It lives outside the repo, hence the suffix (c8 would otherwise see two transforms of one file). */
function child(file: string, args: string[], timeout?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, file, ...args],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout, killSignal: 'SIGKILL' });
    let err = '';
    p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err.slice(0, 400)}`)));
  });
}

export async function run(): Promise<number> {
  console.log('\n=== account store ===\n');
  let p = 0, f = 0;

  if (await test('the first run numbers the accounts, main first, and writes them down', () => {
    const home = twoAccounts();
    assert.deepEqual(brief(home), [[A, 1, 'Account 1', '1', 'a1', 1000], [B, 2, 'Account 2', '2', 'a2', 1000]]);
    assert.deepEqual(JSON.parse(fs.readFileSync(fileOf(home), 'utf8')), {
      version: 1, defaultAccountUuid: null,
      accounts: [{ accountUuid: A, number: 1, addedAtMs: 1000 }, { accountUuid: B, number: 2, addedAtMs: 1000 }]
    });
    const known = knownAccounts({ homeDir: home });
    assert.equal(known.mainUuid, A);
    assert.equal(known.defaultUuid, A);
    assert.equal(known.editable, true);
    assert.deepEqual(known.accounts.map(a => [a.nameSet, a.badgeSet, a.folder?.main]), [[false, false, true], [false, false, false]]);
  })) p++; else f++;

  if (await test('the seventh account starts the colours over', () => {
    const home = twoAccounts();
    for (const c of ['c', 'd', 'e', 'f', '9']) plant(home, `.claude-${c}`, uuid(c));
    const colors = knownAccounts({ homeDir: home }).accounts.map(a => a.color);
    assert.deepEqual(colors, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a1']);
  })) p++; else f++;

  if (await test('a vanished login keeps its entry, and its number is never given out again', () => {
    const home = twoAccounts();
    brief(home, 1000);
    fs.rmSync(path.join(home, '.claude-b'), { recursive: true });
    assert.deepEqual(brief(home, 2000), [[A, 1, 'Account 1', '1', 'a1', 1000], [B, 2, 'Account 2', '2', 'a2', 1000]]);
    assert.equal(knownAccounts({ homeDir: home }).accounts[1].folder, null);
    plant(home, '.claude-c', C);
    assert.deepEqual(brief(home, 3000), [
      [A, 1, 'Account 1', '1', 'a1', 1000], [B, 2, 'Account 2', '2', 'a2', 1000], [C, 3, 'Account 3', '3', 'a3', 3000]
    ]);
  })) p++; else f++;

  if (await test('an account only the desktop app knows is listed without a folder', () => {
    const home = twoAccounts();
    const known = knownAccounts({ homeDir: home, nowMs: 5, desktopUuids: [B, C] });
    assert.deepEqual(known.accounts.map(a => [a.accountUuid, a.number, a.folder === null]), [[A, 1, false], [B, 2, false], [C, 3, true]]);
    assert.deepEqual(knownAccounts({ homeDir: home }).accounts.map(a => [a.accountUuid, a.number]), [[A, 1], [B, 2], [C, 3]], 'its number is written down');
  })) p++; else f++;

  if (await test('the main account is the login of ~/.claude, whatever its number', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    plant(home, '.claude', C);
    const known = knownAccounts({ homeDir: home });
    assert.deepEqual(known.accounts.map(a => [a.accountUuid, a.number]), [[A, 1], [B, 2], [C, 3]]);
    assert.deepEqual([known.mainUuid, known.defaultUuid], [C, C]);
  })) p++; else f++;

  if (await test('names, badges and colours follow the rules, and null goes back to the default', () => {
    const home = twoAccounts();
    const opts = { homeDir: home };
    const patch = (id: string, body: AccountPatch): string => { const r = patchAccount(id, body, opts); return r.ok ? 'ok' : r.error; };
    assert.equal(patch(A, { name: '  Timify 1 ', badge: 'T', color: 'a5' }), 'ok');
    let a = knownAccounts(opts).accounts[0];
    assert.deepEqual([a.name, a.badge, a.color, a.nameSet, a.badgeSet], ['Timify 1', 'T', 'a5', true, true]);

    assert.equal(patch(B, { name: 'x'.repeat(24) }), 'ok');
    assert.equal(patch(B, { name: 'x'.repeat(25) }), 'name must be 1 to 24 characters');
    assert.equal(patch(B, { name: '   ' }), 'name must be 1 to 24 characters');
    assert.equal(patch(B, { name: 5 as unknown as string }), 'name must be 1 to 24 characters');
    assert.equal(patch(B, { name: 'TIMIFY 1' }), 'name is taken');
    assert.equal(patch(B, { name: 'account 1' }), 'name is taken', "another account's default is taken too, for it returns when the name is cleared");
    assert.equal(patch(B, { name: 'Account 2' }), 'ok', 'its own default is free');
    assert.equal(patch(B, { badge: 'T' }), 'ok', 'badges may repeat');
    assert.equal(patch(B, { badge: 'T2' }), 'ok');
    assert.equal(patch(B, { badge: 'T23' }), 'badge must be 1 or 2 characters');
    assert.equal(patch(B, { badge: ' ' }), 'badge must be 1 or 2 characters');
    assert.equal(patch(B, { badge: '👨‍👩‍👧🚀' }), 'ok', 'a character is what a reader counts as one');
    assert.equal(patch(B, { badge: '👨‍👩‍👧🚀x' }), 'badge must be 1 or 2 characters');
    assert.equal(patch(B, { badge: 'T2' }), 'ok');
    assert.equal(patch(B, { name: ' Two\n lines\u0007 here ' }), 'ok');
    assert.equal(nameOf(home, B), 'Two lines here');
    assert.equal(patch(B, { name: null }), 'ok');
    assert.equal(patch(B, { color: 'a7' as 'a1' }), 'unknown colour');
    assert.equal(patch(C, { name: 'Free' }), 'unknown account');

    assert.equal(patch(B, { name: 'Kept', badge: 'T23' }), 'badge must be 1 or 2 characters');
    assert.equal(nameOf(home, B), 'Account 2', 'a refused patch changes nothing at all');

    assert.equal(patch(A, { name: null, badge: null, color: null }), 'ok');
    a = knownAccounts(opts).accounts[0];
    assert.deepEqual([a.name, a.badge, a.color, a.nameSet, a.badgeSet], ['Account 1', '1', 'a1', false, false]);
  })) p++; else f++;

  if (await test('the default is the main account until set, and only a signed-in account can be it', () => {
    const home = twoAccounts();
    const opts = { homeDir: home, desktopUuids: [C] };
    assert.deepEqual(setDefaultAccount(B, opts), { ok: true });
    assert.equal(knownAccounts(opts).defaultUuid, B);
    assert.equal(knownAccounts(opts).mainUuid, A);
    assert.deepEqual(setDefaultAccount(C, opts), { ok: false, error: 'account is not signed in' });
    assert.deepEqual(setDefaultAccount(uuid('e'), opts), { ok: false, error: 'unknown account' });
    assert.equal(knownAccounts(opts).defaultUuid, B);
    fs.rmSync(path.join(home, '.claude-b'), { recursive: true });
    assert.equal(knownAccounts(opts).defaultUuid, B, 'a default that signed out stays the default: nothing switches by itself');
  })) p++; else f++;

  if (await test('two processes editing at once lose neither edit', async () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-child-')), 'edit.mts');
    // Both wait for each other before the first edit, and each looks for its last edit before the next: one the other wrote over is gone by then.
    // On a slow machine an edit can wait past LOCK_WAIT_MS and be refused. That loses nothing, so the child does what the message says and tries again, after
    // the same look: a refused edit must have left the last one in place. Any other error, and a lock nobody lets go of, still fails the case.
    fs.writeFileSync(script, `
      import fs from 'node:fs';
      const { knownAccounts, patchAccount } = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'server', 'lib', 'account-store.ts')).href)});
      const [home, uuid, tag, other] = process.argv.slice(2);
      fs.writeFileSync(home + '/' + tag, '');
      while (!fs.existsSync(home + '/' + other)) await new Promise(r => setTimeout(r, 1));
      for (let i = 1; i <= 40;) {
        const name = knownAccounts({ homeDir: home }).accounts.find(a => a.accountUuid === uuid).name;
        if (i > 1 && name !== tag + ' ' + (i - 1)) throw new Error('edit ' + (i - 1) + ' was lost: ' + name);
        const r = patchAccount(uuid, { name: tag + ' ' + i }, { homeDir: home });
        if (r.ok) i++;
        else if (r.error !== 'accounts are being edited elsewhere, try again') throw new Error(r.error);
      }
    `);
    // Bounded: one that dies before its first edit would leave the other waiting for it, and one that is always refused would try for ever.
    await Promise.all([child(script, [home, A, 'left', 'right'], 60_000), child(script, [home, B, 'right', 'left'], 60_000)]);
    assert.equal(nameOf(home, A), 'left 40');
    assert.equal(nameOf(home, B), 'right 40');
    assert.deepEqual(fs.readdirSync(path.dirname(fileOf(home))), ['accounts.json'], 'no lock and no temp file is left');
  })) p++; else f++;

  if (await test('a lock left by a crashed process is taken over, a fresh one is respected', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const lock = `${fileOf(home)}.lock`;
    fs.writeFileSync(lock, 'someone');
    const started = Date.now();
    const busy = patchAccount(A, { name: 'No' }, { homeDir: home });
    assert.deepEqual(busy, { ok: false, error: 'accounts are being edited elsewhere, try again' });
    assert.ok(Date.now() - started >= 900, 'it waited for the holder');
    assert.equal(fs.readFileSync(lock, 'utf8'), 'someone', "another process's lock is not removed");
    const old = new Date(Date.now() - 11_000);
    fs.utimesSync(lock, old, old);
    assert.deepEqual(patchAccount(A, { name: 'Yes' }, { homeDir: home }), { ok: true });
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), ['accounts.json'], 'nor is anything left of the old one');
  })) p++; else f++;

  // #862: the sessions poll reads the accounts, so a wait here stops every request of the server.
  if (await test("a read never waits for another process's lock: the new account lists unsaved, and is saved once the lock is gone", () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    plant(home, '.claude-c', C);
    const saved = (): boolean => fs.readFileSync(fileOf(home), 'utf8').includes(C);
    const lock = `${fileOf(home)}.lock`;
    fs.writeFileSync(lock, 'someone');
    const started = Date.now();
    const listed = knownAccounts({ homeDir: home, nowMs: 5000 });
    assert.ok(Date.now() - started < 100, `took ${Date.now() - started} ms`);
    assert.deepEqual(listed.accounts.map(a => [a.accountUuid, a.number, a.addedAtMs]).at(-1), [C, 3, 0]);
    assert.equal(listed.editable, true);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'someone');
    assert.equal(saved(), false);
    fs.unlinkSync(lock);
    assert.deepEqual(knownAccounts({ homeDir: home, nowMs: 6000 }).accounts.map(a => [a.number, a.addedAtMs]).at(-1), [3, 6000]);
    assert.equal(saved(), true);
  })) p++; else f++;

  if (await test('an account that is listed but not saved yet can be edited and made the default, a desktop one included', async () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    plant(home, '.claude-c', C);
    const D = uuid('d');
    const lock = `${fileOf(home)}.lock`;
    // The holder is another process, so it can let go while the edit blocks this one: the edit's own read finds the lock taken, and its wait gets it.
    const holder = async (): Promise<void> => {
      fs.writeFileSync(lock, 'someone');
      const free = spawn('sh', ['-c', 'echo up; sleep 0.3; rm -f "$1"', 'sh', lock], { stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise(resolve => free.stdout.once('data', resolve));
    };
    await holder();
    assert.deepEqual(patchAccount(C, { name: 'Third' }, { homeDir: home }), { ok: true });
    assert.equal(nameOf(home, C), 'Third');
    await holder();
    assert.deepEqual(patchAccount(D, { name: 'Desk' }, { homeDir: home, desktopUuids: [D] }), { ok: true });
    assert.equal(nameOf(home, D), 'Desk');
    fs.writeFileSync(fileOf(home), '{"version":1,"defaultAccountUuid":null,"accounts":[]}');
    await holder();
    assert.deepEqual(setDefaultAccount(C, { homeDir: home }), { ok: true });
    assert.equal(knownAccounts({ homeDir: home }).defaultUuid, C);
  })) p++; else f++;

  if (await test('a lock whose token cannot be written, as on a full disk, is not left behind', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const lock = `${fileOf(home)}.lock`;
    const real = fs.writeFileSync;
    // A full disk makes the file and then refuses its bytes. The write may name the lock by its path or by a descriptor.
    fs.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: [string, fs.WriteFileOptions?]) => {
      if (file !== lock && typeof file !== 'number') return real(file, ...rest);
      if (file === lock) fs.closeSync(fs.openSync(lock, 'wx'));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }) as typeof fs.writeFileSync;
    let r;
    try { r = patchAccount(A, { name: 'No' }, { homeDir: home }); } finally { fs.writeFileSync = real; }
    assert.equal(r.ok, false);
    assert.equal(fs.existsSync(lock), false, 'the lock is still there');
    assert.deepEqual(patchAccount(A, { name: 'Yes' }, { homeDir: home }), { ok: true });
  })) p++; else f++;

  if (await test('something else in the place of the lock ends in a refusal or a takeover, never in a wait without end', async () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const lock = `${fileOf(home)}.lock`;
    fs.symlinkSync(path.join(home, 'nowhere'), lock);
    // In a child, so a loop that never ends fails the case instead of hanging the run.
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-child-')), 'busy.mts');
    fs.writeFileSync(script, `
      const { patchAccount } = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'server', 'lib', 'account-store.ts')).href)});
      const r = patchAccount(process.argv[3], { name: 'No' }, { homeDir: process.argv[2] });
      if (r.ok || !/elsewhere/.test(r.error)) throw new Error(JSON.stringify(r));
    `);
    await child(script, [home, A], 8_000);
    assert.ok(fs.lstatSync(lock).isSymbolicLink());
    fs.unlinkSync(lock);
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 11_000);
    fs.utimesSync(lock, old, old);
    assert.deepEqual(patchAccount(A, { name: 'Yes' }, { homeDir: home }), { ok: true });
  })) p++; else f++;

  if (await test('a lock that turns out to be new once it was moved aside goes back to its holder', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const lock = `${fileOf(home)}.lock`;
    fs.writeFileSync(lock, 'dead');
    const old = new Date(Date.now() - 11_000);
    fs.utimesSync(lock, old, old);
    const rename = fs.renameSync;
    // Another server takes the old lock over between our look at it and our move.
    fs.renameSync = (from, to) => { if (from === lock) { fs.unlinkSync(lock); fs.writeFileSync(lock, 'theirs'); } rename(from, to); };
    try {
      assert.deepEqual(patchAccount(A, { name: 'No' }, { homeDir: home }), { ok: false, error: 'accounts are being edited elsewhere, try again' });
    } finally {
      fs.renameSync = rename;
    }
    assert.equal(fs.readFileSync(lock, 'utf8'), 'theirs');
    assert.deepEqual(fs.readdirSync(path.dirname(lock)).sort(), ['accounts.json', 'accounts.json.lock']);
  })) p++; else f++;

  if (await test('a damaged file is left byte for byte, and the accounts still list under default names', () => {
    for (const body of ['{"version":1,', '{"version":2,"accounts":[]}', '{"version":1,"defaultAccountUuid":null,"accounts":[{"accountUuid":7}]}', '']) {
      const home = twoAccounts();
      fs.mkdirSync(path.dirname(fileOf(home)), { recursive: true });
      fs.writeFileSync(fileOf(home), body);
      const known = knownAccounts({ homeDir: home });
      assert.deepEqual(known.accounts.map(a => [a.accountUuid, a.name, a.folder !== null]), [[A, 'Account 1', true], [B, 'Account 2', true]], body);
      assert.deepEqual(known.accounts.map(a => a.addedAtMs), [0, 0], 'when they were first seen could not be written down');
      assert.equal(known.editable, false);
      assert.deepEqual([known.defaultUuid, known.mainUuid, known.defaultLost], [null, A, true], 'who was chosen cannot be told, and is not guessed');
      assert.deepEqual(patchAccount(A, { name: 'X' }, { homeDir: home }), { ok: false, error: 'accounts cannot be edited here' });
      assert.deepEqual(setDefaultAccount(B, { homeDir: home }), { ok: false, error: 'accounts cannot be edited here' });
      assert.equal(fs.readFileSync(fileOf(home), 'utf8'), body);
    }
  })) p++; else f++;

  if (await test('a read-only folder cannot be edited either, and names already saved still show', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const home = twoAccounts();
    patchAccount(A, { name: 'Timify 1' }, { homeDir: home });
    const dir = path.dirname(fileOf(home));
    const before = fs.readFileSync(fileOf(home), 'utf8');
    plant(home, '.claude-c', C);
    fs.chmodSync(dir, 0o555);
    try {
      const known = knownAccounts({ homeDir: home });
      assert.deepEqual(known.accounts.map(a => a.name), ['Timify 1', 'Account 2', 'Account 3']);
      assert.deepEqual(known.accounts.map(a => a.addedAtMs > 0), [true, true, false]);
      assert.equal(known.editable, false);
      assert.deepEqual(patchAccount(A, { name: 'X' }, { homeDir: home }), { ok: false, error: 'accounts cannot be edited here' });
      assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  })) p++; else f++;

  if (await test('with no login and no desktop account nothing is written', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-'));
    fs.mkdirSync(path.join(home, '.claude'));
    assert.deepEqual(knownAccounts({ homeDir: home, desktopUuids: [] }), { accounts: [], mainUuid: null, defaultUuid: null, defaultLost: false, editable: true });
    assert.deepEqual(fs.readdirSync(path.join(home, '.claude')), []);
  })) p++; else f++;

  if (await test('a damaged file with one login here: the choice can only have been that one', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-'));
    plant(home, '.claude', A);
    fs.mkdirSync(path.dirname(fileOf(home)), { recursive: true });
    fs.writeFileSync(fileOf(home), '{');
    const known = knownAccounts({ homeDir: home, desktopUuids: [B] });
    assert.deepEqual([known.defaultUuid, known.defaultLost, known.editable], [A, false, false]);
  })) p++; else f++;

  if (await test('an account that came in from the desktop app says so, also once it has a login', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-'));
    plant(home, '.claude', B);
    const flags = (): unknown[] => knownAccounts({ homeDir: home, desktopUuids: [A, B] }).accounts.map(a => [a.accountUuid, a.desktopOnly]);
    assert.deepEqual(flags(), [[B, false], [A, true]]);
    plant(home, '.claude-a', A);
    assert.deepEqual(flags(), [[B, false], [A, true]]);
  })) p++; else f++;

  if (await test('a removed account says so and keeps its number, date, name, badge and colour', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home, nowMs: 1000 });
    assert.deepEqual(patchAccount(B, { name: 'Work', badge: 'W', color: 'a5' }, { homeDir: home }), { ok: true });
    signOut(home, '.claude-b');
    assert.deepEqual(markRemoved(B, { homeDir: home, nowMs: 7000 }), { ok: true });
    const [a, b] = knownAccounts({ homeDir: home }).accounts;
    assert.deepEqual([b.removed, b.number, b.addedAtMs, b.name, b.badge, b.color, b.folder], [true, 2, 1000, 'Work', 'W', 'a5', null]);
    assert.equal(a.removed, false);
    assert.equal(storedOf(home, B).removedAtMs, 7000);
  })) p++; else f++;

  if (await test('removing the default leaves the main account as default, and removing another one leaves the choice', () => {
    const home = twoAccounts();
    assert.deepEqual(setDefaultAccount(B, { homeDir: home }), { ok: true });
    signOut(home, '.claude-b');
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: true });
    assert.equal(storedDefault(home), null);
    assert.equal(knownAccounts({ homeDir: home }).defaultUuid, A);

    const other = twoAccounts();
    plant(other, '.claude-c', C);
    assert.deepEqual(setDefaultAccount(C, { homeDir: other }), { ok: true });
    signOut(other, '.claude-b');
    assert.deepEqual(markRemoved(B, { homeDir: other }), { ok: true });
    assert.equal(knownAccounts({ homeDir: other }).defaultUuid, C);
  })) p++; else f++;

  if (await test('removing the default with no main login leaves no default', () => {
    const home = twoAccounts();
    assert.deepEqual(setDefaultAccount(B, { homeDir: home }), { ok: true });
    signOut(home, '.claude-b');
    fs.rmSync(path.join(home, '.claude.json'));
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: true });
    assert.equal(knownAccounts({ homeDir: home }).defaultUuid, null);
  })) p++; else f++;

  if (await test('an account still signed in, an unknown one and a removed one cannot be removed', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    const before = fs.readFileSync(fileOf(home), 'utf8');
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: false, error: 'Account 2 was signed in again meanwhile. Try again.' });
    assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
    assert.deepEqual(markRemoved(uuid('e'), { homeDir: home }), { ok: false, error: 'unknown account' });
    signOut(home, '.claude-b');
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: true });
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: false, error: 'unknown account' });
  })) p++; else f++;

  if (await test('a new sign-in brings a removed account back for good, in its old folder or in another', () => {
    for (const folder of ['.claude-b', '.claude-b2']) {
      const home = removedB();
      plant(home, folder, B);
      assert.equal(accountOf(home, B).removed, false, folder);
      assert.ok(!('removedAtMs' in storedOf(home, B)), `${folder}: the mark is gone from the file`);
      signOut(home, folder);
      assert.equal(accountOf(home, B).removed, false, `${folder}: signing out again does not hide it`);
    }
  })) p++; else f++;

  /** {@link knownAccounts}, with `meanwhile` run by another process between its first look at the folders and the moment it has the lock. */
  const racing = (home: string, meanwhile: () => void) => {
    const real = fs.mkdirSync;
    let due = true;
    fs.mkdirSync = ((...a: Parameters<typeof fs.mkdirSync>) => {
      if (due) { due = false; fs.mkdirSync = real; meanwhile(); }
      return real(...a);
    }) as typeof fs.mkdirSync;
    try { return knownAccounts({ homeDir: home, nowMs: 9000 }); } finally { fs.mkdirSync = real; assert.equal(due, false, 'it took the lock'); }
  };

  if (await test('an account that another process signs out again before the lock is had reads as removed', () => {
    const home = removedB();
    plant(home, '.claude-b', B);
    const known = racing(home, () => signOut(home, '.claude-b'));
    assert.deepEqual(known.accounts.map(a => [a.accountUuid, a.removed, a.folder !== null]), [[A, false, true], [B, true, false]]);
    assert.equal(storedOf(home, B).removedAtMs, 2000, 'as the file says');
  })) p++; else f++;

  if (await test('accounts that another process signs in before the lock is had are in the answer with their folders, and saved', () => {
    const home = removedB();
    const D = uuid('d');
    plant(home, '.claude-c', C); // what makes this read take the lock
    const known = racing(home, () => { plant(home, '.claude-b', B); plant(home, '.claude-d', D); });
    assert.deepEqual(known.accounts.map(a => [a.accountUuid, a.removed, a.folder && path.basename(a.folder.dir)]),
      [[A, false, '.claude'], [B, false, '.claude-b'], [C, false, '.claude-c'], [D, false, '.claude-d']]);
    assert.ok(!('removedAtMs' in storedOf(home, B)));
    assert.deepEqual([storedOf(home, D).number, storedOf(home, D).addedAtMs], [4, 9000]);
  })) p++; else f++;

  if (await test("a return that cannot be written down, for another's lock or a read-only folder, still reads as not removed", () => {
    const home = removedB();
    plant(home, '.claude-b', B);
    const before = fs.readFileSync(fileOf(home), 'utf8');
    const lock = `${fileOf(home)}.lock`;
    fs.writeFileSync(lock, 'someone');
    assert.equal(accountOf(home, B).removed, false);
    assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
    fs.unlinkSync(lock);
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const dir = path.dirname(fileOf(home));
    fs.chmodSync(dir, 0o555);
    try {
      assert.equal(accountOf(home, B).removed, false);
      assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  })) p++; else f++;

  if (await test('the desktop app naming a removed account does not bring it back, and its number is not given out again', () => {
    const home = removedB();
    const before = fs.readFileSync(fileOf(home), 'utf8');
    assert.equal(knownAccounts({ homeDir: home, desktopUuids: [B] }).accounts[1].removed, true);
    assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
    plant(home, '.claude-c', C);
    assert.equal(accountOf(home, C).number, 3);
  })) p++; else f++;

  if (await test('a removed account can be neither changed nor made the default', () => {
    const home = removedB();
    const unknown = { ok: false, error: 'unknown account' };
    assert.deepEqual(patchAccount(B, { name: 'Back' }, { homeDir: home }), unknown);
    assert.deepEqual(setDefaultAccount(B, { homeDir: home }), unknown);
  })) p++; else f++;

  if (await test("a removed account's names stay taken, and the refusal says by whom", () => {
    const home = twoAccounts();
    plant(home, '.claude-c', C);
    const rename = (name: string): string => { const r = patchAccount(A, { name }, { homeDir: home }); return r.ok ? 'ok' : r.error; };
    assert.deepEqual(patchAccount(B, { name: 'Work' }, { homeDir: home }), { ok: true });
    assert.deepEqual(patchAccount(C, { name: 'Side' }, { homeDir: home }), { ok: true });
    signOut(home, '.claude-b');
    assert.deepEqual(markRemoved(B, { homeDir: home }), { ok: true });
    assert.equal(rename('WORK'), 'name is taken by a removed account');
    assert.equal(rename('Account 2'), 'name is taken by a removed account');
    assert.equal(rename('side'), 'name is taken');
  })) p++; else f++;

  if (await test('a removal date that is not a number makes the file untrusted', () => {
    const home = twoAccounts();
    fs.mkdirSync(path.dirname(fileOf(home)), { recursive: true });
    const entry = { accountUuid: A, number: 1, addedAtMs: 1, removedAtMs: '5' };
    fs.writeFileSync(fileOf(home), JSON.stringify({ version: 1, defaultAccountUuid: null, accounts: [entry] }));
    assert.equal(knownAccounts({ homeDir: home }).editable, false);
  })) p++; else f++;

  if (await test('while a login folder cannot be read no new account is saved: neither its number nor "desktop only" may come from a list that lacks a login (#949)', () => {
    for (const [breaks, named] of [
      [(home: string) => failReads(q => q === path.join(home, '.claude.json')), '.claude'],
      [(home: string) => failListings(q => q === home), '']
    ] as const) {
      const home = twoAccounts();
      const opts = { homeDir: home, nowMs: 1000, desktopUuids: [A, B] };
      const broken = breaks(home);
      try {
        assert.equal(knownAccounts(opts).accounts.length, 2, 'both still list');
        assert.deepEqual(patchAccount(B, { name: 'Work' }, opts), { ok: false, error: `cannot read ${path.join(home, named)}, try again` });
        assert.deepEqual(patchAccount(C, { name: 'Work' }, opts), { ok: false, error: 'unknown account' });
      } finally {
        broken.restore();
      }
      assert.ok(broken.failures() > 0);
      assert.equal(fs.existsSync(fileOf(home)), false);
      assert.deepEqual(knownAccounts(opts).accounts.map(a => [a.accountUuid, a.number, a.addedAtMs, a.desktopOnly]), [[A, 1, 1000, false], [B, 2, 1000, false]]);
    }
  })) p++; else f++;

  if (await test('a folder this server may not enter, or whose identity it may not read, holds no new account back (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    for (const locked of ['.claude-old', '.claude-old/.claude.json']) {
      const home = twoAccounts();
      const old = path.join(home, '.claude-old');
      fs.mkdirSync(old);
      fs.writeFileSync(path.join(old, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: C } }));
      const mode = fs.statSync(path.join(home, locked)).mode;
      fs.chmodSync(path.join(home, locked), 0);
      const opts = { homeDir: home, nowMs: 1000 };
      try {
        assert.deepEqual(knownAccounts(opts).accounts.map(a => [a.accountUuid, a.number, a.addedAtMs]), [[A, 1, 1000], [B, 2, 1000]], locked);
        assert.deepEqual(patchAccount(B, { name: 'Work' }, opts), { ok: true });
        assert.deepEqual(setDefaultAccount(B, opts), { ok: true });
      } finally {
        fs.chmodSync(path.join(home, locked), mode);
      }
      // The permission is back with the file's mtime unmoved: the login is found all the same.
      const after = knownAccounts({ ...opts, nowMs: 2000 });
      assert.deepEqual(after.accounts.map(a => [a.accountUuid, a.number, a.addedAtMs]), [[A, 1, 1000], [B, 2, 1000], [C, 3, 2000]], locked);
      assert.deepEqual([after.accounts[1]!.name, after.defaultUuid], ['Work', B]);
    }
  })) p++; else f++;

  if (await test('an account of the desktop app whose login may be in a folder we may not read is "desktop only" until it turns up there (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const entryOf = (home: string, id: string): any => JSON.parse(fs.readFileSync(fileOf(home), 'utf8')).accounts.find((a: any) => a.accountUuid === id);
    /** B's identity is locked and C is in no folder at all; `then` is what B's file holds once it can be read. */
    const unlock = (then: string): { home: string; opts: { homeDir: string; nowMs: number; desktopUuids: string[] } } => {
      const home = twoAccounts();
      const opts = { homeDir: home, nowMs: 1000, desktopUuids: [B, C] };
      const identity = path.join(home, '.claude-b', '.claude.json');
      fs.chmodSync(identity, 0);
      try {
        assert.deepEqual(knownAccounts(opts).accounts.map(a => [a.accountUuid, a.number, a.desktopOnly]), [[A, 1, false], [B, 2, true], [C, 3, true]]);
        assert.deepEqual(entryOf(home, B).mayBeIn, [path.join(home, '.claude-b')]);
        const before = fs.readFileSync(fileOf(home), 'utf8');
        knownAccounts(opts);
        assert.equal(fs.readFileSync(fileOf(home), 'utf8'), before);
      } finally {
        fs.chmodSync(identity, 0o644);
      }
      plant(home, '.claude-b', then);
      return { home, opts };
    };

    const found = unlock(B);
    assert.deepEqual(knownAccounts(found.opts).accounts.map(a => [a.accountUuid, a.number, a.addedAtMs, a.desktopOnly]), [[A, 1, 1000, false], [B, 2, 1000, false], [C, 3, 1000, true]]);
    assert.deepEqual([entryOf(found.home, B).mayBeIn, entryOf(found.home, C).mayBeIn], [undefined, undefined], 'nothing is left to look in');

    const other = unlock('dddddddd-0000-4000-8000-000000000004');
    knownAccounts(other.opts);
    plant(other.home, '.claude-b', B);
    assert.equal(knownAccounts(other.opts).accounts.find(a => a.accountUuid === B)?.desktopOnly, true, 'the folder held another login, so this one is new');
  })) p++; else f++;

  if (await test('the login that made an account "desktop only" is still looked for when the home or its folder can be seen one after the other (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const entryOf = (home: string): any => JSON.parse(fs.readFileSync(fileOf(home), 'utf8')).accounts.find((a: any) => a.accountUuid === B);
    const start = (homeLocked: boolean): { home: string; dir: string; identity: string; opts: { homeDir: string; nowMs: number; desktopUuids: string[] } } => {
      const home = twoAccounts();
      const dir = path.join(home, '.claude-b');
      const identity = path.join(dir, '.claude.json');
      const opts = { homeDir: home, nowMs: 1000, desktopUuids: [B] };
      fs.chmodSync(identity, 0);
      if (homeLocked) fs.chmodSync(home, 0o311);
      try { knownAccounts(opts); } finally { fs.chmodSync(home, 0o755); }
      assert.deepEqual([entryOf(home).desktopOnly, entryOf(home).mayBeIn], [true, [homeLocked ? home : dir]]);
      return { home, dir, identity, opts };
    };

    // The home can be listed again, and the folder in it turns up unread: refused, or by a failure that passes.
    for (const how of ['refused', 'passing']) {
      const { home, dir, identity, opts } = start(true);
      if (how === 'passing') fs.chmodSync(identity, 0o644);
      const broken = failReads(q => how === 'passing' && q === identity);
      try { knownAccounts(opts); } finally { broken.restore(); }
      assert.deepEqual([entryOf(home).desktopOnly, entryOf(home).mayBeIn], [true, [dir]], how);
      fs.chmodSync(identity, 0o644);
      assert.equal(knownAccounts(opts).accounts.find(a => a.accountUuid === B)?.desktopOnly, false, how);
      assert.equal(entryOf(home).mayBeIn, undefined, how);
    }

    // The folder is named, and one listing of the home fails: nobody looked at the folder, so it stays.
    const { home, dir, identity, opts } = start(false);
    const unlisted = failListings(q => q === home);
    try { knownAccounts(opts); } finally { unlisted.restore(); }
    assert.ok(unlisted.failures() > 0);
    assert.deepEqual(entryOf(home).mayBeIn, [dir]);
    fs.chmodSync(identity, 0o644);
    assert.equal(knownAccounts(opts).accounts.find(a => a.accountUuid === B)?.desktopOnly, false);
  })) p++; else f++;

  if (await test('a folder another server was given in CLAUDE_CONFIG_DIR stays one to look in for a server that does not know of it (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      // Outside the home, and in it under a name the listing does not take for a login folder.
      for (const outside of [true, false]) {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-store-'));
        plant(home, '.claude', A);
        const own = plant(outside ? fs.mkdtempSync(path.join(os.tmpdir(), 'account-ext-')) : home, 'claude', B);
        const identity = path.join(own, '.claude.json');
        const opts = { homeDir: home, nowMs: 1000, desktopUuids: [B] };
        const entry = (): any => storedOf(home, B);
        fs.chmodSync(identity, 0);
        process.env.CLAUDE_CONFIG_DIR = own;
        knownAccounts(opts);
        assert.deepEqual([entry().desktopOnly, entry().mayBeIn], [true, [own]]);
        delete process.env.CLAUDE_CONFIG_DIR;
        knownAccounts(opts);
        assert.deepEqual([entry().desktopOnly, entry().mayBeIn], [true, [own]], 'this server never looked at it');
        fs.chmodSync(identity, 0o644);
        process.env.CLAUDE_CONFIG_DIR = own;
        knownAccounts(opts);
        assert.deepEqual([entry().desktopOnly, entry().mayBeIn], [undefined, undefined]);
      }
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  })) p++; else f++;

  if (await test('a folder to look in stays while its identity is half-written, and goes when the folder is gone (#949)', () => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const home = twoAccounts();
    const dir = path.join(home, '.claude-b');
    const identity = path.join(dir, '.claude.json');
    const opts = { homeDir: home, nowMs: 1000, desktopUuids: [B] };
    fs.chmodSync(identity, 0);
    knownAccounts(opts);
    fs.chmodSync(identity, 0o644);
    fs.writeFileSync(identity, '{"oauthAccount":');
    knownAccounts(opts);
    assert.deepEqual(storedOf(home, B).mayBeIn, [dir]);
    fs.rmSync(dir, { recursive: true });
    knownAccounts(opts);
    assert.deepEqual([storedOf(home, B).desktopOnly, storedOf(home, B).mayBeIn], [true, undefined]);
  })) p++; else f++;

  if (await test('a home that may not be listed and turns out to hold another login leaves the account "desktop only" (#949)', () => {
    const home = twoAccounts();
    const opts = { homeDir: home, nowMs: 1000, desktopUuids: [C] };
    fs.chmodSync(home, 0o311);
    try { knownAccounts(opts); } finally { fs.chmodSync(home, 0o755); }
    knownAccounts(opts);
    const entry = JSON.parse(fs.readFileSync(fileOf(home), 'utf8')).accounts.find((a: any) => a.accountUuid === C);
    assert.deepEqual([entry.desktopOnly, entry.mayBeIn], [true, undefined]);
  })) p++; else f++;

  if (await test('an account already in the file can be edited while another login folder cannot be read (#949)', () => {
    const home = twoAccounts();
    knownAccounts({ homeDir: home });
    fs.appendFileSync(path.join(home, '.claude.json'), '\n'); // changed, so the identity held for it no longer answers
    const broken = failReads(q => q === path.join(home, '.claude.json'));
    try { assert.deepEqual(patchAccount(B, { name: 'Work' }, { homeDir: home }), { ok: true }); } finally { broken.restore(); }
    assert.ok(broken.failures() > 0);
    assert.equal(nameOf(home, B), 'Work');
  })) p++; else f++;

  console.log(`\n  Passed: ${p}   Failed: ${f}`);
  return f;
}
