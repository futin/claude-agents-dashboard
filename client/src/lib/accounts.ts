import type { AccountColor, AccountsResponse } from '../../../shared/types';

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
