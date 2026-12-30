/** All accounts side by side on the Usage page: what a row says of its account's weekly forecast, and each account's share of the tokens. */
import type { AccountColor, AccountInfo, AccountTokensResponse, RemovedAccount } from '../../../shared/types';
import { currentUsage } from './accounts';
import { formatResetTime } from './format';
import { paceView, SEVEN_DAY_MS } from './pace';

/** `out`: the week is full, or will be before it resets. */
export interface ForecastText { head: string; sub: string; out: boolean }

/** Reads the week through the header strip's own `paceView`, so a row and the strip cannot disagree about one account's week. */
export function forecastOf(a: AccountInfo, usageShown: boolean, nowMs: number): ForecastText {
  if (!usageShown) return { head: 'No forecast', sub: 'limits turned off', out: false };
  const week = currentUsage(a, nowMs)?.sevenDay;
  if (!week || week.utilization === null) return { head: 'No forecast', sub: 'limits not read', out: false };
  const reset = week.resetsAt && formatResetTime(week.resetsAt, nowMs);
  if (week.utilization >= 100) return { head: 'Used up', sub: reset ? `until the ${reset} reset` : 'until it resets', out: true };
  const view = paceView(week, SEVEN_DAY_MS, nowMs);
  if (reset && view?.verdict === 'wall' && view.wallMs !== null) {
    return { head: `Runs out ${formatResetTime(new Date(view.wallMs).toISOString(), nowMs)}`, sub: `before the ${reset} reset`, out: true };
  }
  if (reset && view?.verdict === 'lasts') return { head: 'Lasts to the reset', sub: reset, out: false };
  return { head: 'No forecast yet', sub: 'still learning this account', out: false };
}

/** `tag` is null for the tokens of sessions no known account claims. */
export interface TokenShare { key: string; name: string; tag: { badge: string; color: AccountColor } | null; tokens: number; pct: number }

/** A removed account has a share only while it has tokens: without it the others' shares would be wrong. */
export function tokenShare(t: AccountTokensResponse, accounts: readonly AccountInfo[], removed: readonly RemovedAccount[]): TokenShare[] {
  const counted = new Map(t.accounts.map(a => [a.accountUuid, a.tokens]));
  const row = (a: AccountInfo | RemovedAccount, name: string): Omit<TokenShare, 'pct'> =>
    ({ key: a.accountUuid, name, tag: { badge: a.badge, color: a.color }, tokens: counted.get(a.accountUuid) ?? 0 });
  const rows = [...accounts.map(a => row(a, a.name)), ...removed.map(a => row(a, `${a.name} (removed)`)).filter(r => r.tokens > 0)];
  if (t.unknown > 0) rows.push({ key: 'unknown', name: 'Unknown', tag: null, tokens: t.unknown });
  const total = rows.reduce((sum, r) => sum + r.tokens, 0);
  return rows.map(r => ({ ...r, pct: total > 0 ? (r.tokens / total) * 100 : 0 }));
}
