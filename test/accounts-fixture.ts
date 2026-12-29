/** Accounts as `/api/accounts` answers them, for the client suites: two signed-in ones with limits, each case overriding what it is about. */
import type { AccountInfo, AccountsResponse, UsageLimits } from '../shared/types.js';

/**
 * A reading at these percentages (null = the server could not read that window), its 5-hour window resetting in two hours and its week in two days
 * unless told otherwise.
 */
export function limits(fiveHour: number | null, week: number | null, over: { fiveHourResetMs?: number; weekResetMs?: number } = {}): UsageLimits {
  const at = (ms: number) => new Date(ms).toISOString();
  return {
    fiveHour: { utilization: fiveHour, resetsAt: at(over.fiveHourResetMs ?? Date.now() + 2 * 3_600_000) },
    sevenDay: { utilization: week, resetsAt: at(over.weekResetMs ?? Date.now() + 48 * 3_600_000) }
  } as UsageLimits;
}

export function account(number: number, over: Partial<AccountInfo> = {}): AccountInfo {
  return {
    accountUuid: `acct-${number}`, number, name: `Timify ${number}`, badge: `T${number}`, color: `a${number}` as AccountInfo['color'], nameSet: false,
    badgeSet: false, plan: 'Team', signedIn: true, usage: limits(1, 0), usageStatus: 'ok', readAtMs: Date.now() - 4 * 60_000, ownItems: [],
    removable: number !== 1, ...over
  };
}

export function accountsOf(accounts: AccountInfo[], over: Partial<AccountsResponse> = {}): AccountsResponse {
  return {
    accounts, removed: [], defaultAccountUuid: accounts[0]?.accountUuid ?? null, mainAccountUuid: accounts[0]?.accountUuid ?? null,
    editable: true, usageShown: true, machine: 'Studio', mac: true, signIn: null,
    ...over
  };
}
