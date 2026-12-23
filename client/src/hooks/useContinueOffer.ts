import { useAccounts } from './useAccounts';
import { continueOffer, type ContinueOffer, type Holds } from '../lib/continueOn';
import { serverNow } from '../lib/serverClock';
import type { Session } from '../../../shared/types';

/** `continueOffer` for one row. `holds` is the chat's own reading, fresher than the row's flags; a card has only those. */
export function useContinueOffer(s: Session, spawnAvailable: boolean | undefined, holds?: Holds): ContinueOffer | null {
  const { data } = useAccounts();
  return continueOffer(s, data, holds ?? { question: s.remoteQuestion, plan: s.remotePlan, message: s.remoteReply }, spawnAvailable, serverNow());
}
