import type { Session } from '../../../shared/types';
import { useAccounts } from '../hooks/useAccounts';
import { accountFill, accountTagOf } from '../lib/accounts';

/** Which account a session runs on, before its name. Draws nothing while the machine knows one account. */
export function AccountTag({ s }: { s: Session }) {
  const { data } = useAccounts();
  const tag = accountTagOf(data, s.accountUuid);
  if (!tag) return null;
  return <span className="atag" role="img" aria-label={tag.label}><i style={{ background: accountFill(tag.color) }}>{tag.badge}</i></span>;
}
