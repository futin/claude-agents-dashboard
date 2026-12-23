import type { AccountColor, AccountInfo, AccountsResponse, RateLimit } from '../../../shared/types';
import { clampPct } from './usageGauge';

/** What stands before a session's name when several accounts share the board. `color` is null for a session no known account claims. */
export interface AccountTagFacts { badge: string; color: AccountColor | null; label: string }

/**
 * null draws nothing: with fewer than two accounts every session is on the same one, and a row without the field comes from a server that knows of one.
 * An account the list does not hold reads as unknown too, rather than as no account at all.
 */
export function accountTagOf(data: AccountsResponse | null, accountUuid: string | null | undefined): AccountTagFacts | null {
  if (!data || data.accounts.length < 2 || accountUuid === undefined) return null;
  const a = data.accounts.find(x => x.accountUuid === accountUuid);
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

/** How full a window is now, null when it was never read. A reading can outlive its window, which then stands at 0%. */
function windowPct(rl: RateLimit, nowMs: number): number | null {
  if (rl.utilization === null) return null;
  const resetMs = rl.resetsAt ? Date.parse(rl.resetsAt) : NaN;
  return resetMs <= nowMs ? 0 : clampPct(rl.utilization);
}

export interface AccountLimits { fiveHour: number | null; week: number | null }

/** null when neither window has a reading. */
export function limitsOf(a: AccountInfo, nowMs: number): AccountLimits | null {
  if (!a.usage) return null;
  const l = { fiveHour: windowPct(a.usage.fiveHour, nowMs), week: windowPct(a.usage.sevenDay, nowMs) };
  return l.fiveHour === null && l.week === null ? null : l;
}

/** "5h 42% · week 41%", as the start panel and the *Continue* menu write an account's limits. */
export function limitsText(a: AccountInfo, nowMs: number): string {
  const l = limitsOf(a, nowMs);
  if (!l) return 'limits unknown';
  return [l.fiveHour !== null && `5h ${l.fiveHour}%`, l.week !== null && `week ${l.week}%`].filter(Boolean).join(' · ');
}

/** The start panel's account field. `selected` is null when the account meant has no login: `missing` then names it, and nothing else is chosen instead. */
export interface AccountChoice { options: AccountInfo[]; selected: string | null; missing: string }

/** null hides the field: with one account, or none signed in here, there is nothing to pick. `picked` is what the user chose, null while they have not. */
export function accountChoice(data: AccountsResponse | null, picked: string | null): AccountChoice | null {
  if (!data || data.accounts.length < 2 || !anySignedIn(data)) return null;
  const options = data.accounts.filter(hasLogin);
  const meant = data.accounts.find(a => a.accountUuid === (picked ?? data.defaultAccountUuid));
  return {
    options,
    selected: meant && options.includes(meant) ? meant.accountUuid : null,
    missing: meant ? `${meant.name} is not signed in` : 'Pick an account'
  };
}
