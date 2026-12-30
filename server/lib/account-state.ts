/**
 * account-state.ts — where the usage recorder keeps each account's files: `accounts/<uuid>/` in the state folder, and `accounts/unknown/` for tokens nobody
 * on this machine can place. A machine with no known account keeps using the state folder itself.
 */

import fs from 'node:fs';
import path from 'node:path';

import { scanLoginFolders } from './account-folders.js';
import { writeFileAtomic } from './atomic-write.js';
import { dashboardStateDir } from './paths.js';
import { readFault } from './read-fault.js';
import { HISTORY_FILE, PROFILE_FILE } from './usage-history.js';
import { LEDGER_FILE } from './usage-ledger.js';

const FILES = [HISTORY_FILE, PROFILE_FILE, LEDGER_FILE];

const accountsDir = (stateDir = dashboardStateDir()): string => path.join(stateDir, 'accounts');

/** An account id comes out of files other programs write, so one that is not shaped like an id never becomes part of a path. */
export function accountStateDir(uuid: string | null): string {
  return path.join(accountsDir(), uuid !== null && /^[\w-]+$/.test(uuid) ? uuid : 'unknown');
}

/** Who took the one-account files over, and whether all of them have moved. */
interface TakeOver { accountUuid: string; done: boolean }

/** Null when nobody has. Throws when there is a marker that could not be read; the `stat` tells, because a full descriptor table fails any `open`. */
function readMarker(file: string): TakeOver | null {
  try {
    fs.statSync(file);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TakeOver> | null;
    return typeof raw?.accountUuid === 'string' ? { accountUuid: raw.accountUuid, done: raw.done === true } : null;
  } catch (e) {
    if (readFault(e) === 'failed') throw e;
    return null;
  }
}

/** The account the files of a one-account past went to: the main one when this state folder began to record per account; null while it has not. */
export function takenOverBy(stateDir?: string): string | null {
  try {
    return readMarker(path.join(accountsDir(stateDir), 'taken-over.json'))?.accountUuid ?? null;
  } catch {
    return null;
  }
}

/** The one-account files still in the state folder. */
const inOldPlace = (): string[] => FILES.filter(name => fs.existsSync(path.join(dashboardStateDir(), name)));

/**
 * Whether the files have moved, or none is left to move, when the marker cannot say to whom. That account's folder was made before the marker, so it is one of
 * those here; each records under the same names, so a file in another account's folder proves nothing, and only all of them having every file does. Throws when
 * `accounts/` cannot be looked through. `unknown` is nobody's, and never took anything over.
 */
function movedToSomebody(): boolean {
  const waiting = inOldPlace();
  if (waiting.length === 0) return true;
  const folders = fs.readdirSync(accountsDir()).filter(n => n !== 'unknown').map(n => path.join(accountsDir(), n)).filter(p => fs.statSync(p).isDirectory());
  return folders.length > 0 && folders.every(dir => waiting.every(name => fs.existsSync(path.join(dir, name))));
}

/** Move the old files to `to`, all or none: half of them there and half here would leave whoever records without a right place. A file `to` has already stays. */
function moveFiles(to: string): void {
  const moved: string[] = [];
  const move = (name: string, from: string, into: string): void => fs.renameSync(path.join(from, name), path.join(into, name));
  try {
    for (const name of inOldPlace()) {
      if (fs.existsSync(path.join(to, name))) continue;
      move(name, dashboardStateDir(), to);
      moved.push(name);
    }
  } catch (e) {
    for (const name of moved) move(name, to, dashboardStateDir());
    throw e;
  }
}

/**
 * Move the files recorded before there were accounts to the main account, once: they are its past. The marker goes first, so a start cut short is finished by
 * the next one for the same account, and files an older server writes again later are nobody's.
 *
 * False while files still wait to be moved: the main login could not be read, so `mainUuid` may be missing or another login's, or the move failed (#949).
 * Whoever records goes on using them where they are until then, because a file started in the account's folder would keep the old one out for good. The next
 * call may finish the move, so ask at each use and do not hold the answer over an `await`.
 */
export function takeOverUsageFiles(mainUuid: string | null): boolean {
  const marker = path.join(accountsDir(), 'taken-over.json');
  let before: TakeOver | null;
  try {
    before = readMarker(marker);
  } catch {
    // There is a marker, so the files have gone, unless that move is the one that failed. Files that are still here and accounts that cannot be listed either,
    // as with no descriptor left, prove no move.
    try { return movedToSomebody(); } catch { return false; }
  }
  if (before?.done) return true;
  if (!before) {
    const { folders, mainSure } = scanLoginFolders();
    const main = folders.find(f => f.main)?.accountUuid ?? mainUuid;
    if (!mainSure || main !== mainUuid) return inOldPlace().length === 0;
  }
  const accountUuid = before?.accountUuid ?? mainUuid;
  if (accountUuid === null) return true;
  const to = accountStateDir(accountUuid);
  try {
    fs.mkdirSync(to, { recursive: true });
    if (!before) writeFileAtomic(marker, JSON.stringify({ accountUuid, done: false }) + '\n');
    moveFiles(to);
    writeFileAtomic(marker, JSON.stringify({ accountUuid, done: true }) + '\n');
  } catch {
    // A full disk, or a state folder that takes no write. The next call tries again.
    return inOldPlace().every(name => fs.existsSync(path.join(to, name)));
  }
  return true;
}

/** Where the one-account files are at this moment: the folder of the account that took them over, or undefined, the state folder itself, while they wait. */
export function oneAccountDir(mainUuid: string | null): string | undefined {
  const by = takeOverUsageFiles(mainUuid) ? takenOverBy() : null;
  return by === null ? undefined : accountStateDir(by);
}
