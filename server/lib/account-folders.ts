/**
 * account-folders.ts — where each Claude login on this machine lives. An account is a config folder holding a signed-in `oauthAccount`: `~/.claude`
 * (whose identity sits beside it, in `~/.claude.json`), every `~/.claude-*`, and the folder in this process's own `CLAUDE_CONFIG_DIR`. This module finds
 * them, names their Keychain entry, and builds the environment a child needs to run on one (`docs/subsystems/accounts.md`).
 *
 * Node built-ins, `paths.ts` and `read-fault.ts` only: it is generated into `plugin/lib/account-folders.mjs` (`pnpm plugin:gen`), because launchd starts the
 * routine wrapper without the server and the wrapper has to find the same folders.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeHome, claudeJsonPath } from './paths.js';
import { readFault, readRefused } from './read-fault.js';

/** One signed-in config folder. `main` is the login the machine's plain `claude` uses. */
export interface LoginFolder {
  dir: string;
  main: boolean;
  accountUuid: string;
}

/**
 * What every other login folder links to in `~/.claude`, so all accounts work with one setup. Not here on purpose: `.claude.json` holds the identity, and
 * `sessions/` is read per folder (`session-registry.ts`).
 */
export const SHARED_ITEMS: readonly string[] = [
  'settings.json', 'CLAUDE.md', 'agents', 'commands', 'hooks', 'plugins', 'skills', 'projects', 'session-analytics-log.md'
];

/** `~/.claude` itself, whatever `CLAUDE_CONFIG_DIR` says (an explicit home beats it): the plain folder is what the other accounts are measured from. */
export function plainFolder(homeDir?: string): string {
  return claudeHome(homeDir || os.homedir());
}

/** Per machine, not per checkout or login, so a production and a dev dashboard agree: `accounts.json` and `account-launches.jsonl`. */
export function accountDataDir(homeDir?: string): string {
  return path.join(plainFolder(homeDir), 'dashboard');
}

/** One account in `accounts.json` as written; `KnownAccount` (`account-store.ts`) is what the rest of the server sees. */
export interface StoredAccount {
  accountUuid: string;
  number: number;
  addedAtMs: number;
  /** Set when the account came into the list from the desktop app alone: with no login here then, it cannot have run what is older. */
  desktopOnly?: true;
  /** With `desktopOnly`: the folders this server had no permission to read then. Its login may have been in one of them, and is looked for there. */
  mayBeIn?: string[];
  /** When the user removed the account. The entry stays: its number and `addedAtMs` decide whose the older records are. */
  removedAtMs?: number;
  name?: string;
  badge?: string;
  color?: string;
}

export interface StoredFile {
  version: 1;
  defaultAccountUuid: string | null;
  accounts: StoredAccount[];
}

export function accountStoreFile(homeDir?: string): string {
  return path.join(accountDataDir(homeDir), 'accounts.json');
}

function isStoredAccount(a: unknown): a is StoredAccount {
  if (!a || typeof a !== 'object') return false;
  const r = a as Record<string, unknown>;
  const optionalText = (v: unknown): boolean => v === undefined || typeof v === 'string';
  return typeof r.accountUuid === 'string' && r.accountUuid !== '' && Number.isInteger(r.number) && (r.number as number) > 0
    && typeof r.addedAtMs === 'number' && (r.removedAtMs === undefined || typeof r.removedAtMs === 'number')
    && (r.mayBeIn === undefined || (Array.isArray(r.mayBeIn) && r.mayBeIn.every(d => typeof d === 'string')))
    && optionalText(r.name) && optionalText(r.badge) && optionalText(r.color);
}

/**
 * The file as stored; an empty one when it does not exist yet; null when it is there and cannot be trusted. Here and not in `account-store.ts`, because the
 * routine wrapper has to reject exactly the files the server rejects, or the two would run on different accounts.
 */
export function readAccountStore(homeDir?: string): StoredFile | null {
  let text: string;
  try {
    text = fs.readFileSync(accountStoreFile(homeDir), 'utf8');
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

/** `~/.claude`'s identity is in `~/.claude.json`, beside it; every other folder keeps its own inside. */
export function identityFile(dir: string, homeDir?: string): string {
  return dir === plainFolder(homeDir) ? claudeJsonPath(homeDir) : path.join(dir, '.claude.json');
}

/**
 * An identity that names nobody and does not say "signed out" either. `passing`: the read failed and may work at the next call. `refused`: it failed for want
 * of permission, so waiting does not help ({@link readRefused}). `malformed`: it was read and is no JSON, as a file caught half-written is not.
 */
interface Untold { why: 'passing' | 'refused' | 'malformed' }

const failedRead = (e: unknown): Untold => ({ why: readRefused(e) ? 'refused' : 'passing' });

/** The account a file names: null for nobody we can name. */
function parseIdentity(file: string): string | null | Untold {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { oauthAccount?: { accountUuid?: unknown } } | null;
    const uuid = parsed?.oauthAccount?.accountUuid;
    return typeof uuid === 'string' && uuid.trim() ? uuid.trim() : null;
  } catch (e) {
    if (e instanceof SyntaxError) return { why: 'malformed' };
    // A folder in the file's place names nobody. A missing file is no answer here, for the caller's stat has just found it.
    return readFault(e) === 'unusable' ? null : failedRead(e);
  }
}

/** Whose login a folder holds right now. Always a fresh read: a launch checks it so a changed login is never charged to the account it used to be. */
export function folderAccountUuid(dir: string, homeDir?: string): string | null {
  const read = parseIdentity(identityFile(dir, homeDir));
  return typeof read === 'string' ? read : null;
}

/** Identity per file, kept while its stat stands still. The file runs to hundreds of KB and {@link listLoginFolders} is on the session poll. */
const identities = new Map<string, { key: string; read: string | null | Untold }>();

/** {@link parseIdentity} of a folder, through {@link identities}; a failed read is not kept, malformed content is. */
function listedIdentity(dir: string, homeDir?: string): string | null | Untold {
  const file = identityFile(dir, homeDir);
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch (e) {
    identities.delete(file);
    return readFault(e) === 'missing' ? null : failedRead(e);
  }
  const hit = identities.get(file);
  if (hit && hit.key === key) return hit.read;
  const read = parseIdentity(file);
  if (read === null || typeof read === 'string' || read.why === 'malformed') identities.set(file, { key, read });
  return read;
}

/** The folder in `CLAUDE_CONFIG_DIR`; null when that is unset. */
export function givenFolder(env: NodeJS.ProcessEnv = process.env): string | null {
  const given = env.CLAUDE_CONFIG_DIR?.trim();
  return given ? path.resolve(given) : null;
}

/**
 * The folder whose `projects/` this process reads (`projectsRoot`, `scan.ts`, follows `CLAUDE_CONFIG_DIR`): `~/.claude`, unless the given folder keeps its
 * sessions apart. A login folder that merely lacks the link is not apart, because it gets one at the next start or launch.
 */
function sessionsFolder(homeDir: string | undefined, env: NodeJS.ProcessEnv): string {
  const plain = plainFolder(homeDir);
  const given = givenFolder(env);
  if (!given || given === plain || sharesItem(given, 'projects', homeDir)) return plain;
  return fs.existsSync(path.join(given, 'projects')) || typeof listedIdentity(given, homeDir) !== 'string' ? given : plain;
}

/**
 * Every signed-in folder, the main one first and the rest by folder name, also when two hold the same account. `~/.claude` is main whenever it holds a
 * login, whatever `CLAUDE_CONFIG_DIR` this process was started with, so a dev server started inside another account's session, production and the routines
 * agree. The folder this process was given is main without a login there, and whenever it keeps its sessions apart: a launch on `~/.claude` would then write
 * where this process never looks. Apart and not signed in, it leaves no main at all.
 */
export function signedInFolders(homeDir?: string, env: NodeJS.ProcessEnv = process.env): LoginFolder[] {
  return scanLoginFolders(homeDir, env).folders;
}

/**
 * {@link signedInFolders}, with `complete` false when the home or an identity could not be read: a folder missing from the list may then be signed in all the
 * same, so a caller that keeps what it concludes from an absence must not keep it. `passing` names those of them that may be readable at the next call, `refused`
 * those there was no permission for: a caller that waits for these waits for good. `mainSure` is the narrower question, whether the main one is right: only the
 * folders it is chosen from can hide it, `~/.claude` and, where that holds no login or the sessions are kept apart, the one in `CLAUDE_CONFIG_DIR`.
 * `malformed` names the folders whose identity was read and is no JSON. They count as signed out, also in `complete`, until the file changes; only `mainSure`
 * takes one for a login that may be there, because a half-written `~/.claude.json` would make another login the main one. `lookedAt` says whether this scan can
 * tell what is in a folder: its identity was read, or the listing of the home shows that it is gone. For the home itself: whether it was listed. False for a
 * folder this process does not know of, such as another server's `CLAUDE_CONFIG_DIR`.
 */
export function scanLoginFolders(
  homeDir?: string, env: NodeJS.ProcessEnv = process.env
): {
  folders: LoginFolder[]; complete: boolean; passing: string[]; refused: string[]; malformed: string[]; mainSure: boolean; lookedAt: (dir: string) => boolean;
} {
  const home = homeDir || os.homedir();
  const plain = plainFolder(homeDir);
  const own = givenFolder(env);

  let names: string[] = [];
  let listed = true;
  const passing: string[] = [], refused: string[] = [], malformed: string[] = [];
  try {
    names = fs.readdirSync(home).filter(n => n.startsWith('.claude-'));
  } catch (e) {
    if (readFault(e) !== 'missing') {
      listed = false;
      (readRefused(e) ? refused : passing).push(home);
    }
    /* no home to list — the two named folders are still worth a look */
  }
  const dirs = new Set([plain, ...names.map(n => path.join(home, n)), ...(own ? [own] : [])]);
  const unread = new Set<string>();
  const signedIn = [...dirs].flatMap(dir => {
    const read = listedIdentity(dir, homeDir);
    if (read === null) return [];
    if (typeof read === 'string') return [{ dir, accountUuid: read }];
    unread.add(dir);
    ({ passing, refused, malformed })[read.why].push(dir);
    return [];
  });

  const apart = sessionsFolder(homeDir, env) !== plain;
  const candidates = (apart ? [own] : [plain, own]).filter(d => d !== null);
  const mainDir = candidates.find(d => signedIn.some(x => x.dir === d));
  // The first of them that is signed in, or may be.
  const first = candidates.find(d => d === mainDir || unread.has(d));
  const order = (dir: string): string => `${path.basename(dir)}\0${dir}`;
  signedIn.sort((x, y) => Number(y.dir === mainDir) - Number(x.dir === mainDir) || (order(x.dir) < order(y.dir) ? -1 : 1));
  const folders = signedIn.map(({ dir, accountUuid }) => ({ dir, main: dir === mainDir, accountUuid }));
  const lookedAt = (dir: string): boolean => {
    if (dir === home) return listed;
    if (dirs.has(dir)) return !unread.has(dir);
    return listed && path.dirname(dir) === home && path.basename(dir).startsWith('.claude-');
  };
  return { folders, complete: passing.length + refused.length === 0, passing, refused, malformed, mainSure: first === mainDir, lookedAt };
}

/** The first of `folders` for each account: the one a session on that account runs in. */
export function onePerAccount(folders: readonly LoginFolder[]): LoginFolder[] {
  const seen = new Set<string>();
  return folders.filter(({ accountUuid }) => !seen.has(accountUuid) && seen.add(accountUuid));
}

/** {@link signedInFolders}, {@link onePerAccount}. */
export function listLoginFolders(homeDir?: string, env: NodeJS.ProcessEnv = process.env): LoginFolder[] {
  return onePerAccount(signedInFolders(homeDir, env));
}

/** The macOS Keychain entry Claude Code keeps a folder's login under: the plain name for `~/.claude`, a hash of the path behind it for any other. */
export function keychainService(dir: string, homeDir?: string): string {
  const base = 'Claude Code-credentials';
  return dir === plainFolder(homeDir) ? base : `${base}-${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8)}`;
}

/**
 * A copy of `base` that runs a child on `dir`. For `~/.claude` the variable is removed, not set to that path: with it set, Claude Code would look for the
 * identity and the Keychain entry of a folder that has neither.
 */
export function folderEnv(base: NodeJS.ProcessEnv, dir: string, homeDir?: string): NodeJS.ProcessEnv {
  const env = { ...base };
  if (dir === plainFolder(homeDir)) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

/** Through however many links; false when either is missing. */
function sameOnDisk(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** Whether `dir/item` and `~/.claude/item` are the same thing on disk. */
export function sharesItem(dir: string, item: string, homeDir?: string): boolean {
  return sameOnDisk(path.join(dir, item), path.join(plainFolder(homeDir), item));
}

/** Whether a session run in `dir` lands where the dashboard reads transcripts. Without it a launch would vanish from the board, so it is refused. */
export function sharesProjects(dir: string, homeDir?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const read = sessionsFolder(homeDir, env);
  return dir === read || sameOnDisk(path.join(dir, 'projects'), path.join(read, 'projects'));
}
