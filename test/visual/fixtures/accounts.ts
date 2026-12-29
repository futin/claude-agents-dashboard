/** `GET /api/accounts` — the one account of `account.ts`: with a single one, no view but the Settings card may say anything about accounts. */
import type { AccountsResponse } from '../../../shared/types.js';

import { account } from './account.js';
import { EPOCH } from './epoch.js';

const UUID = '11111111-1111-4111-8111-111111111111';

export const accounts: AccountsResponse = {
  accounts: [
    {
      accountUuid: UUID,
      number: 1,
      name: 'Account 1',
      badge: '1',
      color: 'a1',
      nameSet: false,
      badgeSet: false,
      plan: 'Max 5×',
      signedIn: true,
      usage: account.usage ?? null,
      usageStatus: 'ok',
      readAtMs: EPOCH,
      ownItems: [],
      removable: false
    }
  ],
  defaultAccountUuid: UUID,
  mainAccountUuid: UUID,
  editable: true,
  removed: [],
  usageShown: true,
  machine: 'example-mac',
  mac: true,
  signIn: null
};
