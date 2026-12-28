/**
 * account-login.ts — sign in an account from the Settings card: `claude auth login` on a login folder of its own, which opens Claude's page in the browser of
 * the machine this server runs on. The password goes to that page; what comes back here is the identity Claude writes into the folder
 * (`docs/subsystems/accounts.md` §Signing in).
 *
 * A new account gets a folder of its own, but the first login goes to `~/.claude`: it is what plain `claude` and a session with no account chosen run on. The
 * folder is made and linked before Claude starts, because Claude makes its own `plugins/` and `skills/` on first run and a link can no longer take their
 * place. A folder made for a sign-in that brought no new account is removed again, and only that one.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AccountSignIn } from '../../shared/types.js';
import { folderAccountUuid, folderEnv, plainFolder } from './account-folders.js';
import { ensureLinks } from './account-links.js';
import { machineAccounts } from './account-of.js';
import { withoutApiLogin } from './token-refresh.js';

/** The part of a `ChildProcess` a sign-in uses. */
export interface SignInChild {
  /** Node sends this or `error` for every child, right after it was started; `error` may also come later, about a child that runs. */
  on(event: 'spawn', fn: () => void): unknown;
  on(event: 'exit', fn: (code: number | null) => void): unknown;
  on(event: 'error', fn: (e: Error) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface SignInDeps {
  spawner: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => SignInChild;
  /** How often the folder is asked for an identity. */
  pollMs: number;
  /** How long Claude may go on after the identity is there: it is still saving the login. */
  settleMs: number;
  /** How long a child gets to act on a request to stop. */
  stopMs: number;
  /** How long the browser page may stay unanswered. */
  limitMs: number;
}

const defaultDeps: SignInDeps = {
  spawner: (cmd, args, opts) => spawn(cmd, args, { ...opts, stdio: 'ignore' }),
  pollMs: 1_000,
  settleMs: 5_000,
  stopMs: 3_000,
  limitMs: 10 * 60_000
};
let deps = defaultDeps;

/** Test seam: replace some of what a sign-in stands on; null puts it all back. */
export function setSignInDeps(d: Partial<SignInDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

interface OpenSignIn {
  dir: string;
  /** Made for this sign-in, so it is ours to remove. */
  made: boolean;
  /** Whose login the folder held at the start; null for a new one, and for a `~/.claude` nobody was signed in to. */
  before: string | null;
  /** The account the sign-in was asked for; null for a new one. */
  asked: string | null;
  /** The accounts that had a folder at the start. */
  listed: ReadonlySet<string>;
  child: SignInChild;
  exited: boolean;
  code: number | null;
  cancelled: boolean;
  /** Ends a wait: the child is gone, or the user cancelled. */
  wake: () => void;
  finished: Promise<void>;
}

let open: OpenSignIn | null = null;
let shown: AccountSignIn | null = null;
/** The removal that keeps sign-ins out while it runs; null without one. */
let removal: object | null = null;
let exitHooked = false;

/** The sign-in that is open, or the result of the last one until the next starts; null before the first. */
export function signInState(): AccountSignIn | null {
  return shown;
}

/** Test seam: as at boot. */
export function resetSignIn(): void {
  open = null;
  shown = null;
  removal = null;
}

const REMOVING = 'an account is being removed';

/** Keep every login as it is while an account is removed: no sign-in and no second removal starts until `release`, and none may be under way. */
export function holdLogins(): { ok: true; release: () => void } | { ok: false; error: string } {
  if (open) return { ok: false, error: 'a sign-in is already open' };
  if (removal) return { ok: false, error: REMOVING };
  const mine = removal = {};
  return { ok: true, release: () => { if (removal === mine) removal = null; } };
}

const nameOf = (uuid: string | null): string | null => machineAccounts().accounts.find(a => a.accountUuid === uuid)?.name ?? null;

/**
 * `~/.claude-account2`, or the first number after it that nothing has taken. `mkdir` decides, so two servers cannot both get one. Throws when none can be
 * made.
 */
function makeFolder(): string {
  for (let n = 2; ; n++) {
    const dir = path.join(os.homedir(), `${path.basename(plainFolder())}-account${n}`);
    try {
      fs.mkdirSync(dir, { mode: 0o700 }); // it will hold a login
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/** Remove a folder this module made. `rm` unlinks a symbolic link and never enters it, so `projects/` and the rest of the main setup stay. */
function removeFolder(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`[dashboard] sign-in: ${path.basename(dir)} could not be removed: ${(e as Error).message}`);
  }
}

/** Wait until the child is gone, `ms` at the most. */
async function gone(job: OpenSignIn, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!job.exited && Date.now() < deadline) await pause(job, deadline - Date.now());
}

function pause(job: OpenSignIn, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    job.wake = () => { clearTimeout(timer); resolve(); };
  });
}

async function stop(job: OpenSignIn): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (job.exited) return;
    job.child.kill(signal);
    await gone(job, deps.stopMs);
  }
}

/** Follow one sign-in to its end and say what came of it. */
async function follow(job: OpenSignIn): Promise<AccountSignIn> {
  const deadline = Date.now() + deps.limitMs;
  const arrived = (): boolean => {
    const uuid = folderAccountUuid(job.dir);
    return uuid !== null && uuid !== job.before;
  };
  while (!job.exited && !job.cancelled && !arrived() && Date.now() < deadline) await pause(job, deps.pollMs);
  // Cancelled wins over a login that lands while the child is being stopped, but only in a folder made for it, which goes again. In `~/.claude` the login stays.
  const cancelled = job.cancelled;
  if (!cancelled && arrived()) await gone(job, deps.settleMs);
  await stop(job);

  const uuid = folderAccountUuid(job.dir);
  const unfinished: AccountSignIn = { accountUuid: job.before, state: 'unfinished', name: nameOf(job.before) };
  if (job.before !== null) {
    if (uuid && uuid !== job.before) return { accountUuid: uuid, state: 'changed', name: nameOf(uuid) };
    // The identity was there before, so only Claude itself can say that the login behind it is new.
    return !cancelled && job.code === 0 ? { ...unfinished, state: 'done' } : unfinished;
  }
  const stays = uuid !== null && !(cancelled && job.made);
  if (stays && !job.listed.has(uuid)) {
    return { accountUuid: uuid, state: job.asked === null || uuid === job.asked ? 'done' : 'other', name: nameOf(uuid) };
  }
  if (job.made) removeFolder(job.dir);
  return stays ? { accountUuid: uuid, state: 'already', name: nameOf(uuid) } : unfinished;
}

/** A server that stops mid-way would leave a page nobody waits for and a folder nobody asked for. Synchronous: it runs on `exit`. */
function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    if (!open) return;
    if (!open.exited) open.child.kill('SIGTERM');
    if (open.made && !folderAccountUuid(open.dir)) removeFolder(open.dir);
  });
}

/**
 * Open a sign-in: on the account's own folder when it has one, else on `~/.claude` while there is no main login and it is free, else on a new folder. `onSignedIn` hears
 * which account a login came back for, so its limits need not wait for the next read. `command` is the `claude` to run (`claudeCommand`, config.ts).
 *
 * Answers once it is known whether Claude started. Until then the sign-in is open but not shown: a failed start leaves the last result as it was, which may
 * still be waiting for its limits.
 */
export async function startSignIn(
  req: { command: string; accountUuid?: string }, onSignedIn: (uuid: string) => Promise<void> = async () => {}
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (open) return { ok: false, error: 'a sign-in is already open' };
  if (removal) return { ok: false, error: REMOVING };
  const { accounts, mainUuid } = machineAccounts();
  const account = accounts.find(a => a.accountUuid === req.accountUuid);
  if (req.accountUuid !== undefined && !account) return { ok: false, error: 'unknown account' };

  let dir = account?.folder?.dir ?? (mainUuid === null && folderAccountUuid(plainFolder()) === null ? plainFolder() : undefined);
  const made = !dir;
  try {
    dir ??= makeFolder();
  } catch {
    return { ok: false, error: 'a login folder cannot be made here' };
  }
  ensureLinks(dir);

  let child: SignInChild;
  try {
    const { spawner } = deps;
    child = spawner(req.command, ['auth', 'login'], { cwd: os.homedir(), env: folderEnv(withoutApiLogin(process.env), dir) });
  } catch (e) {
    if (made) removeFolder(dir);
    console.error(`[dashboard] sign-in: ${(e as Error).message}`);
    return { ok: false, error: 'claude could not be started' };
  }
  const job: OpenSignIn = {
    dir, made, before: made ? null : folderAccountUuid(dir), asked: account?.accountUuid ?? null,
    listed: new Set(accounts.flatMap(a => (a.folder ? [a.accountUuid] : []))),
    child, exited: false, code: null, cancelled: false, wake: () => {}, finished: Promise.resolve()
  };
  const ended = (code: number | null): void => { job.exited = true; job.code = code; job.wake(); };
  child.on('exit', ended);
  const started = new Promise<boolean>(resolve => {
    child.on('spawn', () => resolve(true));
    child.on('error', e => { console.error(`[dashboard] sign-in: ${e.message}`); ended(null); resolve(false); });
  });

  hookExit();
  open = job;
  job.finished = started.then(async ok => {
    if (!ok) {
      if (made) removeFolder(dir);
      if (open === job) open = null;
      return;
    }
    shown = { accountUuid: account?.accountUuid ?? null, state: 'waiting', name: account?.name ?? null };
    const result = await follow(job);
    if (open !== job) return;
    open = null;
    shown = { ...result, accountUuid: result.accountUuid ?? account?.accountUuid ?? null, name: result.name ?? account?.name ?? null };
    if (!result.accountUuid || result.state === 'already' || result.state === 'unfinished') return;
    const outcome = shown = { ...shown, reading: true };
    const read = (): void => { if (shown === outcome) shown = { accountUuid: outcome.accountUuid, state: outcome.state, name: outcome.name }; };
    void onSignedIn(result.accountUuid).then(read, read);
  });
  if (await started) return { ok: true };
  await job.finished;
  return { ok: false, error: 'claude could not be started' };
}

/** Stop the open sign-in and wait until it is over; false when none was open. */
export async function cancelSignIn(): Promise<boolean> {
  const job = open;
  if (!job) return false;
  job.cancelled = true;
  job.wake();
  await job.finished;
  return true;
}
