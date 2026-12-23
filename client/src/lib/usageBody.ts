import type { AccountTokensResponse, UsageHistoryResponse, UsageProfileResponse, UsageRatesResponse } from '../../../shared/types';

/**
 * The rates, profile and history routes all fail open to a 200 whose body looks like "recording off". These gate on the body's `error` marker first, so
 * a failed read shows as "could not be read" rather than as a statement about the account (#593, #640).
 */

/** The rates body when it can be drawn, else null: no `models` array, or the fit itself threw. */
export function usableRates(body: UsageRatesResponse | null | undefined): UsageRatesResponse | null {
  return body != null && Array.isArray(body.models) && !body.error ? body : null;
}

/** The profile body when it can be drawn, else null: a short grid would render a torn week, and an `error` body is a failed read. */
export function usableProfile(body: UsageProfileResponse | null | undefined): UsageProfileResponse | null {
  return body != null && Array.isArray(body.cells) && body.cells.length === 168 && !body.error ? body : null;
}

/** The history body when it can be drawn, else null: a series or the gaps missing, or an `error` body, which is a failed read. */
export function usableHistory(body: UsageHistoryResponse | null | undefined): UsageHistoryResponse | null {
  return body != null && Array.isArray(body.fiveHour) && Array.isArray(body.weekly) && Array.isArray(body.gaps) && !body.error ? body : null;
}

/** The accounts' token totals when they can be drawn, else null: an `error` body's zeros are not a count. */
export function usableAccountTokens(body: AccountTokensResponse | null): AccountTokensResponse | null {
  return body != null && Array.isArray(body.accounts) && !body.error ? body : null;
}

/**
 * What the history hook keeps on screen when a fetch throws: the body it last applied, but only when that body was asked for with the same `key`. After a
 * change of range or account the old body answers another question, so it is dropped and the "could not be read" note shows. Keyed on what was requested,
 * never on the body's own `days`, so a server that clamps the range cannot make the check lie.
 */
export function historyOnFailure<K>(prev: UsageHistoryResponse | null, prevKey: K | null, key: K): UsageHistoryResponse | null {
  return prevKey === key ? prev : null;
}

/** The address of a usage page: of `account`, or without one of whichever account is the default, as every server answers it. */
export function usageUrl(path: string, account?: string | null, query: Record<string, string> = {}): string {
  const params = new URLSearchParams(account ? { ...query, account } : query).toString();
  return params ? `${path}?${params}` : path;
}
