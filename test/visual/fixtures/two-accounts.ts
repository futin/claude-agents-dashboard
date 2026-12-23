/**
 * Three accounts with a login and one without: every session carries a badge, one stopped at its account's limit offers *Continue* with a second account to
 * pick instead, and one of an account the list no longer holds reads `?`. Passed through `StageOpts.fixtures`, so the other shots keep their single account.
 */
import type { AccountInfo, AccountsResponse, SessionsResponse } from '../../../shared/types.js';

import { accounts } from './accounts.js';
import { EPOCH, HOUR, MIN } from './epoch.js';
import { SESSION_IDS, sessions } from './sessions.js';

const [first] = accounts.accounts;
const window5h = (utilization: number, week: number): AccountInfo['usage'] => first.usage && {
  fiveHour: { ...first.usage.fiveHour, utilization },
  sevenDay: { ...first.usage.sevenDay, utilization: week }
};
const full: AccountInfo = { ...first, name: 'Example Labs', nameSet: true, badge: 'EL', badgeSet: true, usage: window5h(100, 64), readAtMs: EPOCH - 4 * MIN };
const roomy: AccountInfo = {
  ...first, accountUuid: '22222222-2222-4222-8222-222222222222', number: 2, name: 'Personal subscription', nameSet: true, badge: 'PS', badgeSet: true, color: 'a2',
  plan: 'Max 20×', usage: window5h(12, 30), readAtMs: EPOCH - MIN, ownItems: ['CLAUDE.md']
};
const third: AccountInfo = {
  ...roomy, accountUuid: '44444444-4444-4444-8444-444444444444', number: 4, name: 'Side projects', badge: 'SP', color: 'a4', usage: window5h(48, 71), ownItems: []
};
const out: AccountInfo = {
  ...first, accountUuid: '33333333-3333-4333-8333-333333333333', number: 3, name: 'Account 3', badge: '3', color: 'a3', plan: null, signedIn: false, usage: null,
  readAtMs: null
};

const accountOf: Record<string, string | null> = {
  [SESSION_IDS.working]: roomy.accountUuid, [SESSION_IDS.idle]: full.accountUuid, [SESSION_IDS.question]: null, [SESSION_IDS.incomplete]: full.accountUuid
};
const twoAccountSessions: SessionsResponse = {
  ...sessions,
  sessions: sessions.sessions.map((s) => ({
    ...s,
    accountUuid: accountOf[s.id],
    ...((s.id === SESSION_IDS.incomplete || s.id === SESSION_IDS.idle) && { apiError: { kind: 'rate_limit' as const, resetsAtMs: EPOCH + 2 * HOUR, text: '' } })
  }))
};

/** The one the pick shots store as `dashboard.account`. */
export const SECOND_ACCOUNT = roomy.accountUuid;

export const twoAccounts = {
  '/api/accounts': { ...accounts, accounts: [full, roomy, out, third] } satisfies AccountsResponse,
  '/api/sessions': twoAccountSessions
};
