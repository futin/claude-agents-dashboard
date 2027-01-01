/** `GET /api/sessions/:id/proposals` — no proposed task, whichever session is asked for. Only a `local` session's drawer asks at all. */
import type { SessionProposals } from '../../../shared/types.js';

export const sessionProposals = (url: URL): SessionProposals => ({ id: url.pathname.split('/')[3] ?? '', proposals: [] });
