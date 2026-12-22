/**
 * account-store.ts — `~/.claude/dashboard/accounts.json`: every account this machine has seen, with its number, and the name, badge, colour and default the
 * user chose. The server only ever adds an entry; everything else in the file changes by the user's edit (`docs/subsystems/accounts.md`).
 *
 * Several servers share the file (production, a dev server, another checkout), so a write takes a lock file and starts from a fresh read: an atomic rename
 * alone would let two servers each write back the other's old copy. A file that does not parse, or a folder that cannot be written, is never "repaired":
 * the accounts still list, under default names, and cannot be edited.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AccountColor, AccountPatch } from '../../shared/types.js';
import { accountDataDir, listLoginFolders, type LoginFolder } from './account-folders.js';
import { writeFileAtomic } from './atomic-write.js';

export const ACCOUNT_COLORS: readonly AccountColor[] = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];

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
  /** The account new sessions run on: the user's choice, else the main one. */
  defaultUuid: string | null;
  editable: boolean;
}

export type AccountEdit = { ok: true } | { ok: false; error: string };

interface StoredAccount {
  accountUuid: string;
  number: number;
  addedAtMs: number;
  name?: string;
  badge?: string;
  color?: string;
}

interface StoredFile {
  version: 1;
  defaultAccountUuid: string | null;
  accounts: StoredAccount[];
}

const NOT_EDITABLE: AccountEdit = { ok: false, error: 'accounts cannot be edited here' };

function storeFile(homeDir?: string): string {
  return path.join(accountDataDir(homeDir), 'accounts.json');
}

function isStoredAccount(a: unknown): a is StoredAccount {
  if (!a || typeof a !== 'object') return false;
  const r = a as Record<string, unknown>;
  const optionalText = (v: unknown): boolean => v === undefined || typeof v === 'string';
  return typeof r.accountUuid === 'string' && r.accountUuid !== '' && Number.isInteger(r.number) && (r.number as number) > 0
    && typeof r.addedAtMs === 'number' && optionalText(r.name) && optionalText(r.badge) && optionalText(r.color);
}

/** The file as stored; an empty one when it does not exist yet; null when it is there and cannot be trusted. */
function readStore(homeDir?: string): StoredFile | null {
  let text: string;
  try {
    text = fs.readFileSync(storeFile(homeDir), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { version: 1, defaultAccountUuid: null, accounts: [] } : null;
  }
  try {
    const parsed = JSON.parse(text) as StoredFile;
    const def = parsed?.defaultAccountUuid ?? null;
    if (parsed?.version !== 1 || (def !== null && typeof def !== 'string')) return null;
    if (!Array.isArray(parsed.accounts) || !parsed.accounts.every(isStoredAccount)) return null;
    return { ...parsed, defaultAccountUuid: def };
  } catch {
    return null;
  }
}

/** Whether `p`, or the nearest folder above it that exists, takes a write. */
export function writableHere(p: string): boolean {
  for (let at = p; ; at = path.dirname(at)) {
    if (fs.existsSync(at)) {
      try { fs.accessSync(at, fs.constants.W_OK); return true; } catch { return false; }
    }
    if (path.dirname(at) === at) return false;
  }
}

/** Block this thread for `ms`. The lock is held for a millisecond or two, so a wait is rare and short; an async one would make every reader async. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` while holding `accounts.json.lock`. False when the lock could not be had: the folder is not writable, or another process kept it for a second.
 * The file holds a token of ours, so a holder whose lock was taken over as abandoned does not remove the new holder's.
 */
function withLock(homeDir: string | undefined, fn: () => void): boolean {
  const lock = `${storeFile(homeDir)}.lock`;
  const token = `${process.pid}.${Date.now()}.${Math.random()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
  } catch {
    return false;
  }
  for (;;) {
    try {
      fs.writeFileSync(lock, token, { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_ABANDONED_MS) {
        fs.unlinkSync(lock);
        continue;
      }
    } catch {
      continue; // released between the two calls
    }
    if (Date.now() >= deadline) return false;
    pause(10);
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
  writeFileAtomic(storeFile(homeDir), `${JSON.stringify(store, null, 2)}\n`);
}

/** Append an entry for each uuid the store lacks, numbered one above the highest there is. Returns whether anything was added. */
function addMissing(store: StoredFile, uuids: readonly string[], nowMs: number): boolean {
  const before = store.accounts.length;
  for (const accountUuid of uuids) {
    if (store.accounts.some(a => a.accountUuid === accountUuid)) continue;
    const number = Math.max(0, ...store.accounts.map(a => a.number)) + 1;
    store.accounts.push({ accountUuid, number, addedAtMs: nowMs });
  }
  return store.accounts.length > before;
}

const defaultName = (number: number): string => `Account ${number}`;

/** Every account this machine knows, by number, adding an entry for any it sees for the first time. Never throws. */
export function knownAccounts(opts: AccountStoreOptions = {}): KnownAccounts {
  const { homeDir, desktopUuids = [] } = opts;
  const folders = listLoginFolders(homeDir);
  const uuids = [...folders.map(f => f.accountUuid), ...desktopUuids];
  let store = readStore(homeDir);
  let editable = store !== null && writableHere(accountDataDir(homeDir));

  if (editable && uuids.some(u => !store!.accounts.some(a => a.accountUuid === u))) {
    try {
      withLock(homeDir, () => {
        const fresh = readStore(homeDir);
        if (!fresh) return;
        if (addMissing(fresh, uuids, opts.nowMs ?? Date.now())) write(fresh, homeDir);
        store = fresh;
      });
    } catch {
      editable = false;
    }
  }
  const shown: StoredFile = store ?? { version: 1, defaultAccountUuid: null, accounts: [] };
  addMissing(shown, uuids, 0); // whatever could not be written down still lists

  const accounts = shown.accounts.map((a): KnownAccount => ({
    accountUuid: a.accountUuid,
    number: a.number,
    addedAtMs: a.addedAtMs,
    name: a.name || defaultName(a.number),
    badge: a.badge || String(a.number),
    color: ACCOUNT_COLORS.find(c => c === a.color) ?? ACCOUNT_COLORS[(a.number - 1) % ACCOUNT_COLORS.length]!,
    nameSet: !!a.name,
    badgeSet: !!a.badge,
    folder: folders.find(f => f.accountUuid === a.accountUuid) ?? null
  })).sort((x, y) => x.number - y.number);
  const mainUuid = folders.find(f => f.main)?.accountUuid ?? null;
  return { accounts, mainUuid, defaultUuid: shown.defaultAccountUuid ?? mainUuid, editable };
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
    const others = store.accounts.filter(a => a !== entry).flatMap(a => [a.name ?? '', defaultName(a.number)]);
    if (others.some(n => n.toLowerCase() === wanted)) return { ok: false, error: 'name is taken' };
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

/** One user edit: lock, fresh read, change, write. `edit` sees the store as it is on disk at that moment. */
function editStore(opts: AccountStoreOptions, edit: (store: StoredFile) => AccountEdit): AccountEdit {
  if (!knownAccounts(opts).editable) return NOT_EDITABLE; // also writes the first entries, so there is something to edit
  let result: AccountEdit = NOT_EDITABLE;
  try {
    const held = withLock(opts.homeDir, () => {
      const store = readStore(opts.homeDir);
      if (!store) return;
      result = edit(store);
      if (result.ok) write(store, opts.homeDir);
    });
    return held ? result : { ok: false, error: 'accounts are being edited elsewhere, try again' };
  } catch {
    return NOT_EDITABLE;
  }
}

/** Change an account's name, badge or colour. */
export function patchAccount(uuid: string, patch: AccountPatch, opts: AccountStoreOptions = {}): AccountEdit {
  return editStore(opts, store => {
    const entry = store.accounts.find(a => a.accountUuid === uuid);
    return entry ? applyPatch(store, entry, patch) : { ok: false, error: 'unknown account' };
  });
}

/** Choose the account new sessions run on. It has to be signed in here now; it stays the choice if that login later goes away. */
export function setDefaultAccount(uuid: string, opts: AccountStoreOptions = {}): AccountEdit {
  return editStore(opts, store => {
    if (!store.accounts.some(a => a.accountUuid === uuid)) return { ok: false, error: 'unknown account' };
    if (!listLoginFolders(opts.homeDir).some(f => f.accountUuid === uuid)) return { ok: false, error: 'account is not signed in' };
    store.defaultAccountUuid = uuid;
    return { ok: true };
  });
}
