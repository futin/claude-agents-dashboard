import type { AccountInfo, AccountsResponse, Session } from '../../../shared/types';
import { hasLogin, limitsOf, removedAccounts } from './accounts';
import { oursToDrive, resumeEligible, turnOver } from './resume';

/** What the session is told when it moves: it has the conversation, so it needs no more than a nudge. */
export const CONTINUE_PROMPT = 'Continue where you stopped.';

export interface ContinueOffer {
  /** The conversation is copied into a new session, because another program may still write to this one. */
  copy: boolean;
  /** Most room first. Empty when every other account signed in here is full. */
  targets: AccountInfo[];
}

export interface Holds { question: boolean; plan: boolean; message: boolean }

type Row = Pick<Session, 'surface' | 'status' | 'stopState' | 'processLive' | 'desktopOwned' | 'permissionWait' | 'apiError' | 'accountUuid' | 'folderGone'>;

/** A terminal or app session, or one the app holds, whose turn is over. `processLive` says nothing here: on a handed-over session it is the app's process. */
function copyable(s: Row): boolean {
  return !oursToDrive(s) && s.surface !== 'cloud' && !s.stopState && turnOver(s);
}

/**
 * Whether a session can go on under another account, and which ones. Offered after a usage limit, and where the session's own account cannot be used here
 * at all (`docs/subsystems/accounts.md` §Starting and continuing). The session's own account is never a target, whatever its limits read: a spend limit
 * stops it with both windows nearly empty. Beside a removed account one listed account is enough to move to, for the sessions of the removed one and of any
 * this machine never held: a plain reply to the first is refused by the server, to the second by `claude`.
 */
export function continueOffer(
  s: Row, accounts: AccountsResponse | null, holds: Holds, spawnAvailable: boolean | undefined, nowMs: number
): ContinueOffer | null {
  if (!accounts || spawnAvailable !== true || s.accountUuid === undefined) return null;
  const own = accounts.accounts.find(a => a.accountUuid === s.accountUuid);
  // Not for a session nobody can be named for: the server runs a plain reply to it on the one account.
  const elsewhere = s.accountUuid !== null && !own && removedAccounts(accounts).length > 0;
  if (accounts.accounts.length < 2 && !elsewhere) return null;
  const others = accounts.accounts.filter(a => a !== own && hasLogin(a));
  // What is missing then is a sign-in, which "no room" would not say.
  if (!others.length) return null;
  if (s.apiError?.kind !== 'rate_limit' && own && hasLogin(own)) return null;
  // A continue and a copy both run in the session's own folder.
  if (s.folderGone) return null;
  if (s.permissionWait || holds.question || holds.plan || holds.message) return null;
  const here = resumeEligible(s, holds, spawnAvailable);
  if (!here && !copyable(s)) return null;

  const fullest = (a: AccountInfo): number => {
    const l = limitsOf(a, nowMs);
    return l ? Math.max(l.fiveHour ?? 0, l.week ?? 0) : Infinity;
  };
  const isDefault = (a: AccountInfo): number => (a.accountUuid === accounts.defaultAccountUuid ? 0 : 1);
  const targets = others
    .map(a => ({ a, full: fullest(a) }))
    .filter(t => t.full < 100 || t.full === Infinity)
    // Two unread accounts are Infinity apart from nothing: subtracting them would give NaN.
    .sort((x, y) => (x.full === y.full ? isDefault(x.a) - isDefault(y.a) || x.a.number - y.a.number : x.full - y.full))
    .map(t => t.a);
  return { copy: !here, targets };
}
