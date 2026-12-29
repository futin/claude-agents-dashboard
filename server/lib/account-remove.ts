/**
 * account-remove.ts — remove an account from this machine: `claude auth logout` on every login folder that holds it, a look whether the login is gone, and only
 * then the mark in the store. In that order, so an account the user no longer sees is never one that is still signed in. Nothing in the folder is deleted here.
 *
 * The login plain `claude` runs on is refused, under whatever name its folder is found: signing that out is the one thing this must never do.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { folderAccountUuid, folderEnv, givenFolder, plainFolder, signedInFolders } from './account-folders.js';
import { launchesOf } from './account-launches.js';
import { holdLogins } from './account-login.js';
import { accountContext, machineAccounts } from './account-of.js';
import { markRemoved } from './account-store.js';
import { desktopAccountUuids, desktopStoreReady } from './archived.js';
import { runChild } from './child-run.js';
import type { ProcProbe } from './scan.js';
import { folderSessions } from './session-registry.js';
import { holdRenewals, renewalRunning, SIGTERM_EXIT, withoutApiLogin } from './token-refresh.js';

export interface RemoveDeps {
  /** How long one sign-out may take. */
  timeoutMs: number;
  /** How long `claude` may take to end after its SIGTERM: it may be writing. */
  graceMs: number;
}

const defaultDeps: RemoveDeps = { timeoutMs: 20_000, graceMs: 3_000 };
let deps = defaultDeps;

/** Test seam: replace some of the limits; null puts them back. */
export function setRemoveDeps(d: Partial<RemoveDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

type Removal = { ok: true } | { ok: false; error: string };

const refused = (error: string): Removal => ({ ok: false, error });

/** Every folder that holds the account, not only the one its sessions run in: a login left in the second one would bring the account back. */
const foldersOf = (uuid: string): { dir: string; main: boolean }[] => signedInFolders().filter(f => f.accountUuid === uuid);

/**
 * What tells one folder on disk from another: the same through a link, and in other letters where the disk ignores case, which a real path misses. Null when
 * there is no such folder; throws when that cannot be told.
 */
function onDisk(dir: string): string | null {
  try {
    const { dev, ino } = fs.statSync(dir, { bigint: true });
    return `${dev}:${ino}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Whether `dir` is a folder plain `claude` may run on: `~/.claude`, or the one in this server's own `CLAUDE_CONFIG_DIR`, which the shell that started it has
 * set too. The main folder is always one of the two (`signedInFolders`). A folder that cannot be looked at may be either, so it counts.
 */
function plainClaudeRunsOn(dir: string): boolean {
  try {
    const it = onDisk(dir);
    return it === null || [plainFolder(), givenFolder()].some(d => d !== null && onDisk(d) === it);
  } catch {
    return true;
  }
}

/** Whether the account may be removed: not when one of its folders is one that plain `claude` may run on. */
export function removable(uuid: string): boolean {
  return !foldersOf(uuid).some(f => plainClaudeRunsOn(f.dir));
}

/**
 * How many live sessions a sign-out of the account would break, each counted once. A session is the account's when it is in the registry of one of its folders,
 * or when the process list names it and its newest launch, else its transcript, says so. Not `currentAccount`: that also names accounts from the desktop app's
 * store, and the app's sessions run on the app's own login.
 */
export function runningOn(uuid: string, probe: ProcProbe | null): number {
  const folders = foldersOf(uuid);
  if (!probe || folders.length === 0) return 0;
  const running = new Set<string>();
  for (const { dir } of folders) {
    for (const [id, pids] of folderSessions(dir)) if (pids.some(p => probe.claudePids?.has(p))) running.add(id);
  }
  const ctx = accountContext();
  for (const id of probe.liveSessionIds ?? []) {
    const newest = launchesOf(id).at(-1);
    const on = newest ? newest.accountUuid : ctx && !ctx.desktopAccount(id) ? ctx.ownerOf(id) : null;
    if (on === uuid) running.add(id);
  }
  return running.size;
}

function runningError(count: number, name: string): string {
  return count === 1 ? `1 session is running on ${name}. Stop it first, then remove the account.`
    : `${count} sessions are running on ${name}. Stop them first, then remove it.`;
}

/** How a sign-out ended: `how` is for the log. */
interface SignedOut { how: string; notStarted?: true }

/**
 * Sign one folder out, or answer null without running anything when the account must stay after all. Whether the login is gone is for the caller to look at: no
 * exit code proves it.
 */
async function signOut(command: string, dir: string, uuid: string): Promise<SignedOut | null> {
  // Read again right before: the folder may be gone, which `claude` would make anew, or somebody else may have signed in to it.
  if (folderAccountUuid(dir) !== uuid) return { how: 'not run, the login was gone before' };
  // And looked at again: the sign-out of the folder before this one took a while, in which this one may have become a link to `~/.claude`.
  if (plainClaudeRunsOn(dir) || !removable(uuid)) return null;
  const r = await runChild(command, ['auth', 'logout'], {
    cwd: os.homedir(), env: folderEnv(withoutApiLogin(process.env), dir), input: '', signal: 'SIGTERM', ...deps
  });
  // Never what `claude` printed: it may name the login's e-mail address.
  if (r.timedOut || r.code === SIGTERM_EXIT) return { how: 'timed out' };
  // The other error there can be is of a program that ran, and printed too much.
  if (r.error) return { how: r.error.message, ...(r.error instanceof RangeError ? {} : { notStarted: true }) };
  return { how: r.code === null ? `ended by ${r.signal}` : `exit code ${r.code}` };
}

/**
 * Remove an account, or say why not. `command` is the `claude` to run (`claudeCommand`, config.ts), `probe` the process list; one that cannot be read holds
 * nothing up. A mark that cannot be written leaves the account signed out, and the next call only has to mark it.
 */
export async function removeAccount(uuid: string, opts: { command: string; probe: () => Promise<ProcProbe | null> }): Promise<Removal> {
  const known = machineAccounts();
  if (!known.editable) return refused('accounts cannot be edited here');
  const account = known.accounts.find(a => a.accountUuid === uuid && !a.removed);
  if (!account) return refused('unknown account');
  const main = refused('the main account cannot be removed');
  if (!removable(uuid)) return main;
  const hold = holdLogins();
  if (!hold.ok) return hold;
  let releaseRenewals = (): void => {};
  try {
    const readProbe = async (): Promise<ProcProbe | null> => opts.probe();
    const [probe] = await Promise.all([readProbe().catch(() => null), desktopStoreReady()]);
    // Everything from here to the first sign-out is one turn, so nothing of this server can start in between. The main login is looked at again, because a
    // terminal may have signed in to `~/.claude` during the wait.
    if (!removable(uuid)) return main;
    const folders = foldersOf(uuid);
    if (folders.some(f => renewalRunning(f.dir))) return refused(`the login of ${account.name} is being renewed. Try again in a minute.`);
    releaseRenewals = holdRenewals();
    const running = runningOn(uuid, probe);
    if (running > 0) return refused(runningError(running, account.name));

    const ended = new Map<string, SignedOut>();
    for (const { dir } of folders) {
      const end = await signOut(opts.command, dir, uuid);
      if (!end) return main;
      ended.set(dir, end);
    }
    // All of them after the last one: a terminal may have signed in to the first again meanwhile.
    const still = [...ended].filter(([dir]) => folderAccountUuid(dir) === uuid);
    for (const [dir, { how }] of still) console.error(`[dashboard] remove account: ${path.basename(dir)} still holds the login after claude auth logout: ${how}`);
    if (still.length === 0) return markRemoved(uuid, { desktopUuids: desktopAccountUuids() });
    const why = still.some(([, end]) => end.notStarted) ? ': claude could not be started.' : '. Try again.';
    return refused(`${account.name} could not be signed out${why}`);
  } finally {
    releaseRenewals();
    hold.release();
  }
}
