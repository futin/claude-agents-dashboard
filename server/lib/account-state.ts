/**
 * account-state.ts — where the usage recorder keeps each account's files: `accounts/<uuid>/` in the state folder, and `accounts/unknown/` for tokens nobody
 * on this machine can place. A machine with no known account keeps using the state folder itself.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic-write.js';
import { dashboardStateDir } from './paths.js';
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

function readMarker(file: string): TakeOver | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TakeOver> | null;
    return typeof raw?.accountUuid === 'string' ? { accountUuid: raw.accountUuid, done: raw.done === true } : null;
  } catch {
    return null;
  }
}

/** The account the files of a one-account past went to: the main one when this state folder began to record per account; null while it has not. */
export function takenOverBy(stateDir?: string): string | null {
  return readMarker(path.join(accountsDir(stateDir), 'taken-over.json'))?.accountUuid ?? null;
}

/**
 * Move the files recorded before there were accounts to the main account, once: they are its past. The marker goes first, so a start cut short is finished by
 * the next one for the same account, and files an older server writes again later are nobody's.
 */
export function takeOverUsageFiles(mainUuid: string): void {
  try {
    const marker = path.join(accountsDir(), 'taken-over.json');
    const before = readMarker(marker);
    if (before?.done) return;
    const accountUuid = before?.accountUuid ?? mainUuid;
    const to = accountStateDir(accountUuid);
    fs.mkdirSync(to, { recursive: true });
    if (!before) writeFileAtomic(marker, JSON.stringify({ accountUuid, done: false }) + '\n');
    for (const name of FILES) {
      const from = path.join(dashboardStateDir(), name);
      if (fs.existsSync(from) && !fs.existsSync(path.join(to, name))) fs.renameSync(from, path.join(to, name));
    }
    writeFileAtomic(marker, JSON.stringify({ accountUuid, done: true }) + '\n');
  } catch {
    /* a read-only state folder: recording is best-effort, and the next start tries again */
  }
}
