/**
 * account-usage.ts — the limits of every account, and which of them a reader that knows only one gets. One fetch cycle (`usage.ts`) per login folder, so a
 * login that is expired, signed out or slow never hides or delays another's numbers (`docs/subsystems/accounts.md` §Limits).
 */

import { machineAccounts } from './account-of.js';
import type { LoginFolder } from './account-folders.js';
import type { KnownAccount } from './account-store.js';
import { createUsageCycle, plainCycle, type UsageCycle, type UsageReading, type UsageState } from './usage.js';

const cycles = new Map<string, UsageCycle>();

/** Keyed by all three, so a folder signed in to somebody else, or a login that became the main one, starts without the old one's reading. */
function cycleOf(folder: LoginFolder): UsageCycle {
  const key = `${folder.accountUuid}\0${folder.main}\0${folder.dir}`;
  let cycle = cycles.get(key);
  if (!cycle) cycles.set(key, cycle = createUsageCycle({ folder }));
  return cycle;
}

/** One account's last reading, at once; a stale one starts a refresh. An account with no login here has none to give. */
export function accountUsage(uuid: string): UsageReading {
  const folder = machineAccounts().accounts.find(a => a.accountUuid === uuid)?.folder;
  return folder ? cycleOf(folder).state() : { usage: null, status: 'signed-out', readAtMs: null };
}

/** The account new sessions run on; null when none can be named, and every reader then sees what it saw before there were accounts. */
export function defaultAccount(): KnownAccount | null {
  const known = machineAccounts();
  return known.accounts.find(a => a.accountUuid === known.defaultUuid) ?? null;
}

/**
 * What `/api/sessions`, `/api/account`, the usage profile and the hub widget report: backlog-manager holds work back on these numbers, so they have to be of
 * the account its sessions will run on. A default account that lost its login answers as an expired one, never with another account's numbers.
 */
export function defaultUsage(): UsageState {
  const account = defaultAccount();
  if (account && !account.folder) return { usage: null, status: 'token-expired' };
  const { usage, status } = (account?.folder ? cycleOf(account.folder) : plainCycle).state();
  return { usage, status };
}

/**
 * One fetch for every login. The recorder's timer passes `force`: it runs at the same 60 s as the cache's TTL, and gated on that TTL every second tick would
 * find the cache still fresh and skip, halving the profile's resolution. A forced fetch stamps the cache too, so the browser's polls stay quiet for the next
 * 60 s and the request rate is unchanged.
 */
export function refreshAllAccounts(force = false): void {
  const folders = machineAccounts().accounts.flatMap(a => (a.folder ? [a.folder] : []));
  const all = folders.map(cycleOf);
  if (!folders.some(f => f.main)) all.push(plainCycle);
  for (const cycle of all) void cycle.refreshNow(force);
}

/** Test seam: every account's cycle as at boot. */
export function resetAccountUsage(): void {
  cycles.clear();
}
