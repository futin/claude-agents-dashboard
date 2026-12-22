/**
 * account-folders.ts — where each Claude login on this machine lives. An account is a config folder holding a signed-in `oauthAccount`: `~/.claude`
 * (whose identity sits beside it, in `~/.claude.json`), every `~/.claude-*`, and the folder in this process's own `CLAUDE_CONFIG_DIR`. This module finds
 * them, names their Keychain entry, and builds the environment a child needs to run on one (`docs/subsystems/accounts.md`).
 *
 * Node built-ins and `paths.ts` only: it is generated into `plugin/lib/account-folders.mjs` (`pnpm plugin:gen`), because launchd starts the routine wrapper
 * without the server and the wrapper has to find the same folders.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeHome, claudeJsonPath } from './paths.js';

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

/** `~/.claude`'s identity is in `~/.claude.json`, beside it; every other folder keeps its own inside. */
export function identityFile(dir: string, homeDir?: string): string {
  return dir === plainFolder(homeDir) ? claudeJsonPath(homeDir) : path.join(dir, '.claude.json');
}

function parseIdentity(file: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { oauthAccount?: { accountUuid?: unknown } } | null;
    const uuid = parsed?.oauthAccount?.accountUuid;
    return typeof uuid === 'string' && uuid.trim() ? uuid.trim() : null;
  } catch {
    return null; // missing, unreadable or mid-write: nobody we can name
  }
}

/** Whose login a folder holds right now. Always a fresh read: a launch checks it so a changed login is never charged to the account it used to be. */
export function folderAccountUuid(dir: string, homeDir?: string): string | null {
  return parseIdentity(identityFile(dir, homeDir));
}

/** Identity per file, kept while its stat stands still. The file runs to hundreds of KB and {@link listLoginFolders} is on the session poll. */
const identities = new Map<string, { key: string; uuid: string | null }>();

function listedIdentity(dir: string, homeDir?: string): string | null {
  const file = identityFile(dir, homeDir);
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    identities.delete(file);
    return null;
  }
  const hit = identities.get(file);
  if (hit && hit.key === key) return hit.uuid;
  const uuid = parseIdentity(file);
  identities.set(file, { key, uuid });
  return uuid;
}

/**
 * Every signed-in folder, the main one first and the rest by folder name, one per account. `~/.claude` is main whenever it holds a login, whatever
 * `CLAUDE_CONFIG_DIR` this process was started with, so a dev server started inside another account's session, production and the routines agree. Only
 * without a login there is it the folder this process was given.
 */
export function listLoginFolders(homeDir?: string, env: NodeJS.ProcessEnv = process.env): LoginFolder[] {
  const home = homeDir || os.homedir();
  const plain = plainFolder(homeDir);
  const given = env.CLAUDE_CONFIG_DIR?.trim();
  const own = given ? path.resolve(given) : null;

  let names: string[] = [];
  try {
    names = fs.readdirSync(home).filter(n => n.startsWith('.claude-'));
  } catch {
    /* no home to list — the two named folders are still worth a look */
  }
  const dirs = new Set([plain, ...names.map(n => path.join(home, n)), ...(own ? [own] : [])]);
  const signedIn = [...dirs].flatMap(dir => {
    const accountUuid = listedIdentity(dir, homeDir);
    return accountUuid ? [{ dir, accountUuid }] : [];
  });

  const mainDir = [plain, own].find(d => signedIn.some(x => x.dir === d));
  const order = (dir: string): string => `${path.basename(dir)}\0${dir}`;
  signedIn.sort((x, y) => Number(y.dir === mainDir) - Number(x.dir === mainDir) || (order(x.dir) < order(y.dir) ? -1 : 1));

  const seen = new Set<string>();
  return signedIn.flatMap(({ dir, accountUuid }) => {
    if (seen.has(accountUuid)) return [];
    seen.add(accountUuid);
    return [{ dir, main: dir === mainDir, accountUuid }];
  });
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

/** Whether `dir/item` and `~/.claude/item` are the same thing on disk, through however many links. */
export function sharesItem(dir: string, item: string, homeDir?: string): boolean {
  try {
    return fs.realpathSync(path.join(dir, item)) === fs.realpathSync(path.join(plainFolder(homeDir), item));
  } catch {
    return false;
  }
}

/** Whether a session run in `dir` lands where the dashboard reads transcripts. Without it a launch would vanish from the board, so it is refused. */
export function sharesProjects(dir: string, homeDir?: string): boolean {
  return dir === plainFolder(homeDir) || sharesItem(dir, 'projects', homeDir);
}
