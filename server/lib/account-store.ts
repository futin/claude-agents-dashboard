/**
 * account-store.ts — `~/.claude/dashboard/accounts.json`: every account this machine has seen, with its number, and the name, badge, colour and default the
 * user chose. The server only ever adds an entry, takes the removal mark off one that is signed in again, and takes back `desktopOnly` and `mayBeIn`
 * ({@link renewed}); everything else in the file changes by the user's edit (`docs/subsystems/accounts.md`). No entry is ever dropped: a removed account is one
 * carrying a mark.
 *
 * Several servers share the file (production, a dev server, another checkout), so a write takes a lock file and starts from a fresh read: an atomic rename
 * alone would let two servers each write back the other's old copy. A file that does not parse, or a folder that cannot be written, is never "repaired":
 * the accounts still list, under default names, and cannot be edited.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AccountColor, AccountPatch } from '../../shared/types.js';
import {
  accountDataDir, accountStoreFile, listLoginFolders, onePerAccount, readAccountStore, scanLoginFolders, type LoginFolder, type StoredAccount, type StoredFile
} from './account-folders.js';
import { writeFileAtomic } from './atomic-write.js';

export const ACCOUNT_COLORS: readonly AccountColor[] = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

/** How long a user's edit waits for the lock. A read does not wait: the sessions poll reads the accounts, and a wait blocks the whole server (#862). */
const LOCK_WAIT_MS = 1_000;
/** A lock this old belongs to a process that died holding it: every hold is one read and one small write. */
const LOCK_ABANDONED_MS = 10_000;

export interface KnownAccount {
  accountUuid: string;
  number: number;
  /** When this machine first saw the account; 0 when that could not be written down, which claims nothing about any older record. */
  addedAtMs: number;
  name: string;
  badge: string;
  color: AccountColor;
  /** Whether the user chose the name, or it is the "Account N" default. */
  nameSet: boolean;
  badgeSet: boolean;
  /** First seen in the desktop app's store, with no login here then: never the account that ran what is older than the list. */
  desktopOnly: boolean;
  /** The user removed it and no folder here is signed in to it since. Still listed, so that older records stay its own. */
  removed: boolean;
  /** null: known, but no folder on this machine is signed in to it. */
  folder: LoginFolder | null;
}

export interface AccountStoreOptions {
  /** Test seam: an explicit home instead of `$HOME`. */
  homeDir?: string;
  nowMs?: number;
  /** Accounts the desktop app has sessions of (`desktopAccountUuids`, `archived.ts`), listed even without a login here. */
  desktopUuids?: readonly string[];
}

export interface KnownAccounts {
  accounts: KnownAccount[];
  /** The account of the main login folder; null when none is signed in. */
  mainUuid: string | null;
  /** The account new sessions run on: the user's choice, else the main one. Null when neither is there, and with {@link defaultLost}. */
  defaultUuid: string | null;
  /** The choice cannot be read and there is more than one login it could mean, so nothing may be charged to either by guessing. */
  defaultLost: boolean;
  editable: boolean;
}

export type AccountEdit = { ok: true } | { ok: false; error: string };

const NOT_EDITABLE: AccountEdit = { ok: false, error: 'accounts cannot be edited here' };

/** Whether `p`, or the nearest folder above it that exists, takes a write. */
export function writableHere(p: string): boolean {
  for (let at = p; ; at = path.dirname(at)) {
    if (fs.existsSync(at)) {
      try { fs.accessSync(at, fs.constants.W_OK); return true; } catch { return false; }
    }
    if (path.dirname(at) === at) return false;
  }
}

/** Block this thread for `ms`. Only an edit waits, and the lock is held for a millisecond or two, so a wait is rare and short. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `lstat`: whatever sits in the lock's place is judged itself, not what it points to. */
const abandoned = (file: string): boolean => Date.now() - fs.lstatSync(file).mtimeMs > LOCK_ABANDONED_MS;

/**
 * Take an abandoned lock out of the way; false when there is none, or it does not move. It is renamed first and looked at again, because another server may
 * have taken it over in between: what we hold is then that server's new lock, and goes back.
 */
function clearAbandoned(lock: string): boolean {
  const aside = `${lock}.${process.pid}.${Math.random()}`;
  try {
    if (!abandoned(lock)) return false;
    fs.renameSync(lock, aside);
  } catch {
    return false; // released, or not ours to move
  }
  try {
    const cleared = abandoned(aside);
    if (!cleared) fs.linkSync(aside, lock);
    fs.unlinkSync(aside);
    return cleared;
  } catch {
    return false;
  }
}

/** Make the lock file with our `token` in it. False when somebody has it; throws, leaving no file, when it cannot be written: a full disk makes one, then fails. */
function takeLock(lock: string, token: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeFileSync(fd, token);
  } catch (e) {
    fs.unlinkSync(lock);
    throw e;
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Run `fn` while holding `accounts.json.lock`. False when the lock could not be had: the folder is not writable, or another process kept it for `waitMs`, which
 * is 0 for a caller that must not block. The file holds a token of ours, so a holder whose lock was taken over as abandoned does not remove the new holder's.
 */
function withLock(homeDir: string | undefined, waitMs: number, fn: () => void): boolean {
  const lock = `${accountStoreFile(homeDir)}.lock`;
  const token = `${process.pid}.${Date.now()}.${Math.random()}`;
  const deadline = Date.now() + waitMs;
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    while (!takeLock(lock, token)) {
      if (clearAbandoned(lock)) continue;
      if (Date.now() >= deadline) return false;
      pause(10);
    }
  } catch {
    return false;
  }
  try {
    fn();
    return true;
  } finally {
    try {
      if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
    } catch { /* already gone */ }
  }
}

function write(store: StoredFile, homeDir?: string): void {
  writeFileAtomic(accountStoreFile(homeDir), `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * Every login folder; those whose read failed and may work at the next call (`passing`); those this server has no permission to read (`refused`); those whose
 * identity is no JSON (`malformed`); and whether a given folder was looked at.
 */
type Logins = Pick<ReturnType<typeof scanLoginFolders>, 'folders' | 'passing' | 'refused' | 'malformed' | 'lookedAt'>;

/**
 * Append an entry for each uuid the store lacks, numbered one above the highest there is. Returns whether anything was added. Not to be written down while a
 * read may pass; a refused folder would hold every new account back for good, so it does not, and an entry it may matter to remembers it.
 */
function addMissing(store: StoredFile, uuids: readonly string[], { folders, refused }: Logins, nowMs: number): boolean {
  const before = store.accounts.length;
  for (const accountUuid of uuids) {
    if (store.accounts.some(a => a.accountUuid === accountUuid)) continue;
    const number = Math.max(0, ...store.accounts.map(a => a.number)) + 1;
    const signedIn = folders.some(f => f.accountUuid === accountUuid);
    store.accounts.push({ accountUuid, number, addedAtMs: nowMs, ...(signedIn ? {} : { desktopOnly: true, ...(refused.length ? { mayBeIn: refused } : {}) }) });
  }
  return store.accounts.length > before;
}

const signedInAgain = (a: StoredAccount, { folders }: Logins): boolean => a.removedAtMs !== undefined && folders.some(f => f.accountUuid === a.accountUuid);

/**
 * `a` by what the login folders say now; `a` itself when nothing changed. A new sign-in undoes a removal for good, or a later sign-out in a terminal would hide
 * the account again. `desktopOnly` goes once the login turns up in a folder that could not be read when it was set, or in one of a home that could not be
 * listed; a folder that has been read since and holds another login is no longer one to look in. One that this scan did not look at stays: the home may be listed
 * by now and the folder in it still unread, or the other way round, or the folder is the `CLAUDE_CONFIG_DIR` of another server.
 */
function renewed(a: StoredAccount, logins: Logins): StoredAccount {
  const next = { ...a };
  if (signedInAgain(a, logins)) delete next.removedAtMs;
  if (a.mayBeIn) {
    const { folders, passing, refused, malformed, lookedAt } = logins;
    const there = (f: LoginFolder): boolean => f.accountUuid === a.accountUuid && [f.dir, path.dirname(f.dir)].some(d => a.mayBeIn!.includes(d));
    const found = [...passing, ...refused, ...malformed].filter(d => !a.mayBeIn!.includes(d) && a.mayBeIn!.includes(path.dirname(d)));
    const left = [...a.mayBeIn.filter(d => !lookedAt(d)), ...found];
    if (folders.some(there)) delete next.desktopOnly;
    if (folders.some(there) || left.length === 0) delete next.mayBeIn;
    else next.mayBeIn = left;
  }
  return JSON.stringify(next) === JSON.stringify(a) ? a : next;
}

/** {@link renewed} for every account. Returns whether anything changed. */
function renew(store: StoredFile, logins: Logins): boolean {
  const before = store.accounts;
  store.accounts = before.map(a => renewed(a, logins));
  return store.accounts.some((a, i) => a !== before[i]);
}

const defaultName = (number: number): string => `Account ${number}`;

/**
 * Every account this machine knows, by number, adding an entry for any it sees for the first time and unmarking any removed one that is signed in again. Never
 * throws and never waits: while another process has the lock, a new account is listed unsaved, and a later call saves it. The same while a login folder cannot
 * be read, unless for want of permission ({@link addMissing}): the number and `desktopOnly` of a new entry are for good, and both would come from a list that
 * lacks a login (#949).
 */
export function knownAccounts(opts: AccountStoreOptions = {}): KnownAccounts {
  const { homeDir, desktopUuids = [] } = opts;
  let logins: Logins = scanLoginFolders(homeDir);
  const listed = (): string[] => [...logins.folders.map(f => f.accountUuid), ...desktopUuids];
  let store = readAccountStore(homeDir);
  let editable = store !== null && writableHere(accountDataDir(homeDir));

  const isNew = logins.passing.length === 0 && store !== null && listed().some(u => !store!.accounts.some(a => a.accountUuid === u));
  if (editable && (isNew || store!.accounts.some(a => renewed(a, logins) !== a))) {
    try {
      withLock(homeDir, 0, () => {
        const fresh = readAccountStore(homeDir);
        if (!fresh) return;
        // Listed again under the lock, and the answer below goes by it too: another server may have signed an account out and marked it since the first look.
        logins = scanLoginFolders(homeDir);
        const added = logins.passing.length === 0 && addMissing(fresh, listed(), logins, opts.nowMs ?? Date.now());
        const changed = renew(fresh, logins);
        if (added || changed) write(fresh, homeDir);
        store = fresh;
      });
    } catch {
      editable = false;
    }
  }
  const shown: StoredFile = store ?? { version: 1, defaultAccountUuid: null, accounts: [] };
  addMissing(shown, listed(), logins, 0); // whatever could not be written down still lists
  const folders = onePerAccount(logins.folders);

  const accounts = shown.accounts.map((a): KnownAccount => ({
    accountUuid: a.accountUuid,
    number: a.number,
    addedAtMs: a.addedAtMs,
    name: a.name || defaultName(a.number),
    badge: a.badge || String(a.number),
    color: ACCOUNT_COLORS.find(c => c === a.color) ?? ACCOUNT_COLORS[(a.number - 1) % ACCOUNT_COLORS.length]!,
    nameSet: !!a.name,
    badgeSet: !!a.badge,
    desktopOnly: a.desktopOnly === true,
    removed: a.removedAtMs !== undefined && !folders.some(f => f.accountUuid === a.accountUuid),
    folder: folders.find(f => f.accountUuid === a.accountUuid) ?? null
  })).sort((x, y) => x.number - y.number);
  const mainUuid = folders.find(f => f.main)?.accountUuid ?? null;
  const defaultLost = store === null && folders.length > 1;
  return { accounts, mainUuid, defaultUuid: defaultLost ? null : shown.defaultAccountUuid ?? mainUuid, defaultLost, editable };
}

/** Text as the user meant it: one line, no control characters, no space at the ends; null when it is not text at all. */
function cleaned(v: unknown): string | null {
  return typeof v === 'string' ? v.replace(/[\s\p{Cc}]+/gu, ' ').trim() : null;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** Characters as a reader counts them, so one emoji is one, however many code points it takes. */
function length(s: string): number {
  return [...graphemes.segment(s)].length;
}

/** Apply `patch` to `entry`, or say why not. Everything is checked before anything is set, so a refused patch changes nothing. */
function applyPatch(store: StoredFile, entry: StoredAccount, patch: AccountPatch): AccountEdit {
  const next: StoredAccount = { ...entry };
  if (patch.name === null) delete next.name;
  else if (patch.name !== undefined) {
    const name = cleaned(patch.name);
    if (!name || length(name) > 24) return { ok: false, error: 'name must be 1 to 24 characters' };
    const wanted = name.toLowerCase();
    const holders = store.accounts.filter(a => a !== entry && [a.name ?? '', defaultName(a.number)].some(n => n.toLowerCase() === wanted));
    // A removed account is on no list, so the user has to be told where the name went.
    if (holders.length) return { ok: false, error: holders.every(a => a.removedAtMs !== undefined) ? 'name is taken by a removed account' : 'name is taken' };
    next.name = name;
  }
  if (patch.badge === null) delete next.badge;
  else if (patch.badge !== undefined) {
    const badge = cleaned(patch.badge);
    if (!badge || length(badge) > 2) return { ok: false, error: 'badge must be 1 or 2 characters' };
    next.badge = badge;
  }
  if (patch.color === null) delete next.color;
  else if (patch.color !== undefined) {
    if (!ACCOUNT_COLORS.includes(patch.color)) return { ok: false, error: 'unknown colour' };
    next.color = patch.color;
  }
  store.accounts[store.accounts.indexOf(entry)] = next;
  return { ok: true };
}

/**
 * One user edit of account `uuid`: lock, fresh read, change, write. `edit` sees the store as it is on disk at that moment, with every account that is listed but
 * not saved yet. While a login folder cannot be read those stay unsaved ({@link knownAccounts}), so an edit of one is refused, by the folder's name.
 */
function editStore(uuid: string, opts: AccountStoreOptions, edit: (store: StoredFile) => AccountEdit): AccountEdit {
  if (!knownAccounts(opts).editable) return NOT_EDITABLE;
  let result: AccountEdit = NOT_EDITABLE;
  try {
    const held = withLock(opts.homeDir, LOCK_WAIT_MS, () => {
      const store = readAccountStore(opts.homeDir);
      if (!store) return;
      const logins = scanLoginFolders(opts.homeDir);
      const uuids = [...logins.folders.map(f => f.accountUuid), ...opts.desktopUuids ?? []];
      if (logins.passing.length === 0) addMissing(store, uuids, logins, opts.nowMs ?? Date.now());
      else if (uuids.includes(uuid) && !store.accounts.some(a => a.accountUuid === uuid)) {
        result = { ok: false, error: `cannot read ${logins.passing[0]}, try again` };
        return;
      }
      renew(store, logins);
      result = edit(store);
      if (result.ok) write(store, opts.homeDir);
    });
    return held ? result : { ok: false, error: 'accounts are being edited elsewhere, try again' };
  } catch {
    return NOT_EDITABLE;
  }
}

/** The entry of an account the user still has. In an edit a mark means removed, for {@link editStore} has taken off the stale ones. */
const kept = (store: StoredFile, uuid: string): StoredAccount | undefined =>
  store.accounts.find(a => a.accountUuid === uuid && a.removedAtMs === undefined);

/** Change an account's name, badge or colour. */
export function patchAccount(uuid: string, patch: AccountPatch, opts: AccountStoreOptions = {}): AccountEdit {
  return editStore(uuid, opts, store => {
    const entry = kept(store, uuid);
    return entry ? applyPatch(store, entry, patch) : { ok: false, error: 'unknown account' };
  });
}

/** Choose the account new sessions run on. It has to be signed in here now; it stays the choice if that login later goes away. */
export function setDefaultAccount(uuid: string, opts: AccountStoreOptions = {}): AccountEdit {
  return editStore(uuid, opts, store => {
    if (!kept(store, uuid)) return { ok: false, error: 'unknown account' };
    if (!listLoginFolders(opts.homeDir).some(f => f.accountUuid === uuid)) return { ok: false, error: 'account is not signed in' };
    store.defaultAccountUuid = uuid;
    return { ok: true };
  });
}

/** Mark a signed-out account as removed. A default choice naming it goes back to "the main account". */
export function markRemoved(uuid: string, opts: AccountStoreOptions = {}): AccountEdit {
  return editStore(uuid, opts, store => {
    const entry = kept(store, uuid);
    if (!entry) return { ok: false, error: 'unknown account' };
    if (listLoginFolders(opts.homeDir).some(f => f.accountUuid === uuid)) {
      return { ok: false, error: `${entry.name || defaultName(entry.number)} was signed in again meanwhile. Try again.` };
    }
    entry.removedAtMs = opts.nowMs ?? Date.now();
    if (store.defaultAccountUuid === uuid) store.defaultAccountUuid = null;
    return { ok: true };
  });
}
