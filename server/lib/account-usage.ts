/**
 * account-usage.ts — the limits of every account, and which of them a reader that knows only one gets. One fetch cycle (`usage.ts`) per login folder, so a
 * login that is expired, signed out or slow never hides or delays another's numbers (`docs/subsystems/accounts.md` §Limits and recording).
 */

import { accountAt, accountContext, machineAccounts } from './account-of.js';
import type { LoginFolder } from './account-folders.js';
import { accountStateDir, takenOverBy, takeOverUsageFiles } from './account-state.js';
import type { KnownAccount, KnownAccounts } from './account-store.js';
import { getSettings } from './settings.js';
import { createUsageCycle, plainCycle, type UsageCycle, type UsageReading, type UsageState } from './usage.js';
import { loadProfileState, startUsageRecording, type ProfileState } from './usage-history.js';
import { ledgerStartMs, rawTokens, readLedgerSince, recordLedgerTick, type LedgerOwners } from './usage-ledger.js';
import type { AccountTokensResponse } from '../../shared/types.js';

const cycles = new Map<string, UsageCycle>();

/**
 * Keyed by all three, so a folder signed in to somebody else, or a login that became the main one, starts without the old one's reading. One per account: an
 * older one of the same account would, on its return, save what it still holds over what the newer one has learned in the same files.
 */
function cycleOf(folder: LoginFolder): UsageCycle {
  const key = `${folder.accountUuid}\0${folder.main}\0${folder.dir}`;
  let cycle = cycles.get(key);
  if (!cycle) {
    for (const old of cycles.keys()) if (old.startsWith(`${folder.accountUuid}\0`)) cycles.delete(old);
    // At start it has been done already, unless the machine learned of its first account only now.
    if (folder.main) takeOverUsageFiles(folder.accountUuid);
    cycles.set(key, cycle = createUsageCycle({ folder, dir: accountStateDir(folder.accountUuid) }));
  }
  return cycle;
}

/** One account's last reading, at once; a stale one starts a refresh. An account with no login here has none to give. */
export function accountUsage(uuid: string): UsageReading {
  const folder = machineAccounts().accounts.find(a => a.accountUuid === uuid)?.folder;
  return folder ? cycleOf(folder).state() : { usage: null, status: 'signed-out', readAtMs: null };
}

/** Read one account's limits now, for a login that has just come back: its last reading still says it was gone. Settles once the new one is in. */
export async function refreshAccount(uuid: string): Promise<void> {
  const folder = machineAccounts().accounts.find(a => a.accountUuid === uuid)?.folder;
  if (folder) await cycleOf(folder).refreshNow(true);
}

/**
 * The accounts usage is read and recorded for. None where the list came along without a login ever having been used here, as in a container over the host's
 * `~/.claude`: `claude` runs there on whatever it finds, and its numbers are the plain login's. A machine that is only signed out for now keeps its accounts.
 */
function usageAccounts(): KnownAccounts {
  const known = machineAccounts();
  return known.accounts.some(a => a.folder) || takenOverBy() !== null ? known : { ...known, accounts: [], mainUuid: null, defaultUuid: null };
}

/** The account new sessions run on; null when none can be named, and every reader then sees what it saw before there were accounts. */
export function defaultAccount(): KnownAccount | null {
  const known = usageAccounts();
  return known.accounts.find(a => a.accountUuid === known.defaultUuid) ?? null;
}

/**
 * What `/api/sessions`, `/api/account`, the usage profile and a hub usage tile that names no account report: backlog-manager holds work back on these numbers,
 * so they have to be of the account its sessions will run on. A default account that lost its login answers as signed out, never with another account's
 * numbers; a choice that cannot be read answers with none, as a session that names no account is then refused.
 */
export function defaultUsage(): UsageState {
  if (machineAccounts().defaultLost) return { usage: null, status: 'unavailable' };
  const account = defaultAccount();
  if (account && !account.folder) return { usage: null, status: 'signed-out' };
  const { usage, status } = (account?.folder ? cycleOf(account.folder) : plainCycle).state();
  return { usage, status };
}

/**
 * The folder the default account's history and ledger are in. With none to name, because the main login is gone and no other was chosen, it is the folder the
 * one-account past went to: signing out does not hide what was recorded. Where there never was a main login, it is the only account's. Undefined, the state
 * folder itself, where nothing has been recorded per account, or for several accounts and nothing says which is meant.
 */
export function defaultUsageDir(): string | undefined {
  const { accounts } = usageAccounts();
  const uuid = defaultAccount()?.accountUuid ?? takenOverBy() ?? (accounts.length === 1 ? accounts[0]!.accountUuid : null);
  return uuid ? accountStateDir(uuid) : undefined;
}

/**
 * The folder a route reads `uuid`'s past from, {@link defaultUsageDir} for null. With usage reading off nothing hands the one-account files over at start, and
 * the first to look would find none.
 */
export function servedUsageDir(uuid: string | null = null): string | undefined {
  handOverPast();
  return uuid ? accountStateDir(uuid) : defaultUsageDir();
}

/** The week one account's recorder has learned; without a login here, the one it saved last. */
export function accountProfile(uuid: string): ProfileState {
  const folder = machineAccounts().accounts.find(a => a.accountUuid === uuid)?.folder;
  return folder ? cycleOf(folder).profile() : loadProfileState(accountStateDir(uuid));
}

/** The week the default account's recorder has learned. */
export function defaultProfile(): ProfileState {
  const account = defaultAccount();
  if (account) return accountProfile(account.accountUuid);
  const dir = defaultUsageDir();
  return dir ? loadProfileState(dir) : plainCycle.profile();
}

const TOKEN_SPAN_MS = 7 * 24 * 3_600_000;

/** What each account's ledger holds of the last 7 days. A line that reaches back past them counts whole: it is one minute, or one gap of the recorder. */
export function accountTokens(nowMs: number): Omit<AccountTokensResponse, 'recording' | 'error'> {
  handOverPast();
  const sinceT = nowMs - TOKEN_SPAN_MS;
  const starts: (number | null)[] = [];
  const sum = (uuid: string | null): number => {
    const dir = accountStateDir(uuid);
    const lines = readLedgerSince(sinceT, dir);
    if (lines.length > 0) starts.push(ledgerStartMs(dir));
    return lines.reduce((all, line) => Object.values(line.tok).reduce((n, tok) => n + rawTokens(tok), all), 0);
  };
  const accounts = machineAccounts().accounts.map(({ accountUuid }) => ({ accountUuid, tokens: sum(accountUuid) }));
  const unknown = sum(null);
  // One ledger that cannot prove when it began may hold the whole span, and then nothing is missing from the total.
  const began = starts.length > 0 && !starts.includes(null) ? Math.min(...starts as number[]) : null;
  return { sinceT, nowT: nowMs, fromT: began !== null && began > sinceT ? began : null, accounts, unknown };
}

/** Who the tokens of a tick belong to; undefined with no known account, where the ledger is the one-account file. */
function ledgerOwners(): LedgerOwners | undefined {
  const known = usageAccounts();
  const ctx = accountContext({ known });
  if (!ctx) return undefined;
  return {
    accounts: known.accounts.map(a => a.accountUuid),
    dirOf: accountStateDir,
    accountAt: rec => accountAt(ctx, rec),
    copied: (id, atMs) => {
      const first = ctx.launches(id)[0];
      return first?.copyOf !== undefined && atMs < first.atMs;
    },
    ownerOf: id => ctx.ownerOf(id)
  };
}

/**
 * One fetch for every login, then one ledger tick for all of them: the transcripts are walked once however many accounts there are, and also when none of
 * them has a usable login, because the tokens were still spent. After the fetches, so the line reaches past the samples it is joined with, but no longer than
 * `waitMs`: a login whose token source hangs must not cost the others their minute.
 *
 * The recorder's timer passes `force`: it runs at the same 60 s as the cache's TTL, and gated on that TTL every second tick would find the cache still fresh
 * and skip, halving the profile's resolution. A forced fetch stamps the cache too, so the browser's polls stay quiet for the next 60 s and the request rate is
 * unchanged. Never rejects.
 */
export async function refreshAllAccounts(force = false, waitMs = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const folders = machineAccounts().accounts.flatMap(a => (a.folder ? [a.folder] : []));
    const all = folders.map(cycleOf);
    for (const [key, cycle] of cycles) if (!all.includes(cycle)) cycles.delete(key);
    if (!folders.some(f => f.main)) all.push(plainCycle);
    await Promise.race([Promise.all(all.map(cycle => cycle.refreshNow(force))), new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
    if (getSettings().recordUsageHistory) await recordLedgerTick({ owners: ledgerOwners() });
  } catch {
    /* recording is best-effort */
  } finally {
    clearTimeout(timer);
  }
}

/** Hand the files of a one-account past to the main account, once. */
function handOverPast(): void {
  const { mainUuid } = machineAccounts();
  if (mainUuid) takeOverUsageFiles(mainUuid);
}

/** Start sampling, on the timer of `usage-history.ts`. */
export function startAccountRecording(): void {
  handOverPast();
  startUsageRecording(() => { void refreshAllAccounts(true); });
}

/** Test seam: every account's cycle as at boot. */
export function resetAccountUsage(): void {
  cycles.clear();
}
