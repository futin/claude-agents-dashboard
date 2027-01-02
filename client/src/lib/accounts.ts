import type { AccountColor, AccountInfo, AccountsResponse, RateLimit, RemovedAccount, UsageLimits } from '../../../shared/types';
import { ageAt } from './format';
import { clampPct } from './usageGauge';

/** What stands before a session's name when several accounts share the board. `color` is null for a session no known account claims. */
export interface AccountTagFacts { badge: string; color: AccountColor | null; label: string }

/** The accounts the user took off this machine. None from a server that predates them, which answers until it is restarted after an update. */
export function removedAccounts(data: AccountsResponse): RemovedAccount[] {
  return data.removed ?? [];
}

/**
 * null draws nothing: with fewer than two accounts listed a session is on the one there is, unless its account was removed, and a row without the field
 * comes from a server that knows of one. An account neither list holds reads as unknown, rather than as no account at all.
 */
export function accountTagOf(data: AccountsResponse | null, accountUuid: string | null | undefined): AccountTagFacts | null {
  if (!data || accountUuid === undefined) return null;
  const gone = removedAccounts(data).find(x => x.accountUuid === accountUuid);
  if (!gone && !severalAccounts(data)) return null;
  const a = gone ?? data.accounts.find(x => x.accountUuid === accountUuid);
  return a ? { badge: a.badge, color: a.color, label: `Account ${a.name}` } : { badge: '?', color: null, label: 'Unknown account' };
}

/** The fill behind a badge, whose text is `--strip` (`test/guards/account-contrast.test.ts`). */
export function accountFill(color: AccountColor | null): string {
  return color ? `var(--${color})` : 'var(--ink2)';
}

/** Whether a session can be started on the account here: some folder holds it, and that folder's login was not emptied by a sign-out. */
export function hasLogin(a: AccountInfo): boolean {
  return a.signedIn && a.usageStatus !== 'signed-out';
}

/** Whether any account has a login on this machine. In a container over the host's `~/.claude` the list is there and none has: sessions start as without one. */
export function anySignedIn(data: AccountsResponse): boolean {
  return data.accounts.some(a => a.signedIn);
}

/** Whether there is anything to switch between. With one account the dashboard looks as it did before accounts. */
export function severalAccounts(data: AccountsResponse | null): boolean {
  return data !== null && data.accounts.length > 1;
}

/**
 * Whether the header offers the switcher. Not where no account has a login (a container over the host's `~/.claude`): the only limits there are the ones
 * `/api/account` reads, which the plain chip shows.
 */
export function switchable(data: AccountsResponse | null): data is AccountsResponse {
  return data !== null && severalAccounts(data) && anySignedIn(data);
}

/** The account picked in the header, null for *All accounts*: also when the stored pick is no longer listed, or there is no switcher to pick with.
 * The stored pick is left alone, so it is back when its account is. */
export function pickedAccount(data: AccountsResponse | null, picked: string | null): AccountInfo | null {
  if (!switchable(data)) return null;
  return data.accounts.find(a => a.accountUuid === picked) ?? null;
}

/** What the sessions poll asks for. Before the list is known it is the stored pick, unchecked, so the first board is already the picked account's. */
export function filterAccount(data: AccountsResponse | null, picked: string | null): string | null {
  if (data) return pickedAccount(data, picked)?.accountUuid ?? null;
  return typeof picked === 'string' ? picked : null;
}

/** The rows on one account, all of them for null. A row without the field comes from a server that knows no accounts, so there is nothing to judge it by. */
export function onAccount<S extends { accountUuid?: string | null }>(rows: S[], accountUuid: string | null): S[] {
  return accountUuid === null ? rows : rows.filter(s => s.accountUuid === undefined || s.accountUuid === accountUuid);
}

/** A reading can outlive its window, which then stands at 0% until it is read again: no reset is known for the new one, and the old pace is not its pace. */
function windowNow(rl: RateLimit, nowMs: number): RateLimit {
  const resetMs = rl.resetsAt ? Date.parse(rl.resetsAt) : NaN;
  return rl.utilization !== null && resetMs <= nowMs ? { utilization: 0, resetsAt: null } : rl;
}

/** An account's limits as they stand now; null when it was never read. */
export function currentUsage(a: AccountInfo, nowMs: number): UsageLimits | null {
  return a.usage && { fiveHour: windowNow(a.usage.fiveHour, nowMs), sevenDay: windowNow(a.usage.sevenDay, nowMs) };
}

const pctOf = (rl: RateLimit): number | null => rl.utilization === null ? null : clampPct(rl.utilization);

export interface AccountLimits { fiveHour: number | null; week: number | null }

/** null when neither window has a reading. */
export function limitsOf(a: AccountInfo, nowMs: number): AccountLimits | null {
  const usage = currentUsage(a, nowMs);
  if (!usage) return null;
  const l = { fiveHour: pctOf(usage.fiveHour), week: pctOf(usage.sevenDay) };
  return l.fiveHour === null && l.week === null ? null : l;
}

export interface FullerLimit { window: keyof AccountLimits; pct: number }

/** The window that stops this account first: the one with more of it used, the week on a tie because it takes longer to reset. Null when neither was read. */
export function fullerLimit(a: AccountInfo, nowMs: number): FullerLimit | null {
  const l = limitsOf(a, nowMs);
  if (!l) return null;
  return l.week === null || (l.fiveHour !== null && l.fiveHour > l.week) ? { window: 'fiveHour', pct: l.fiveHour! } : { window: 'week', pct: l.week };
}

export interface ChipAccount { account: AccountInfo; limit: FullerLimit | null }

/**
 * What the header chip meters while all accounts are shown: each account by its own fuller limit, never one window of one beside another window of another.
 * The phone bar has room for two, so from three accounts on it gets the fullest and the one with most room, and `more` counts the rest. Empty when nothing
 * was read.
 */
export function chipAccounts(accounts: readonly AccountInfo[], narrow: boolean, nowMs: number): { shown: ChipAccount[]; more: number } {
  const all = accounts.map(account => ({ account, limit: fullerLimit(account, nowMs) }));
  const read = all.filter(a => a.limit).sort((x, y) => y.limit!.pct - x.limit!.pct);
  if (read.length === 0) return { shown: [], more: 0 };
  if (!narrow || all.length < 3) return { shown: all, more: 0 };
  const other = read.length > 1 ? read[read.length - 1] : all.find(a => !a.limit)!;
  return { shown: [read[0], other], more: all.length - 2 };
}

/** The small line under an account's name in the header's list. */
export function accountLine(a: AccountInfo, usageShown: boolean, nowMs: number): string {
  if (!a.signedIn) return 'Not signed in here';
  if (a.usageStatus === 'signed-out') return 'Signed out';
  if (a.usageStatus === 'token-expired') return 'Token expired';
  const read = a.readAtMs === null ? 'limits not read yet' : `read ${ageAt(a.readAtMs, nowMs)} ago`;
  return [a.plan, usageShown && read].filter(Boolean).join(' · ');
}

/** "5h 42% · week 41%", as the start panel and the *Continue* menu write an account's limits. */
export function limitsText(a: AccountInfo, nowMs: number): string {
  const l = limitsOf(a, nowMs);
  if (!l) return 'limits unknown';
  return [l.fiveHour !== null && `5h ${l.fiveHour}%`, l.week !== null && `week ${l.week}%`].filter(Boolean).join(' · ');
}

/** Why an account's limits cannot be read and what brings them back, null when nothing is wrong that the reader can act on. */
export function signInNote(a: AccountInfo): string | null {
  if (!a.signedIn) return `${a.name} has no login here. Sign in under Settings › Shared › Accounts.`;
  if (a.usageStatus === 'signed-out') return `${a.name} is signed out. Sign in again under Settings › Shared › Accounts.`;
  if (a.usageStatus === 'token-expired') return `${a.name}'s token expired. The dashboard renews it on one of the next polls.`;
  return null;
}

/** The start panel's account field. `selected` is null when the account meant has no login: `missing` then names it, and nothing else is chosen instead. */
export interface AccountChoice { options: AccountInfo[]; selected: string | null; missing: string }

/** null hides the field: with one account, or none signed in here, there is nothing to pick. `picked` is what the user chose, null while they have not. */
export function accountChoice(data: AccountsResponse | null, picked: string | null): AccountChoice | null {
  if (!data || !severalAccounts(data) || !anySignedIn(data)) return null;
  const options = data.accounts.filter(hasLogin);
  const meant = data.accounts.find(a => a.accountUuid === (picked ?? data.defaultAccountUuid));
  return {
    options,
    selected: meant && options.includes(meant) ? meant.accountUuid : null,
    missing: meant ? `${meant.name} is not signed in` : 'Pick an account'
  };
}
