/**
 * session-row.ts — one `Session` row for one transcript, built off the event loop's back. `GET /api/sessions/:id/row` and the push label
 * (`resolveSessionLabelAsync`, notify.ts) both want exactly that, for a transcript the sessions poll may never have warmed.
 */

import { readAgentsCachedAsync } from './agents-cache.js';
import { sessionFromRef } from './scan.js';
import type { RowOptions, TranscriptRef } from './scan.js';
import { warmSessionTasks } from './tasks.js';
import { warmTranscripts } from './transcript.js';
import type { Session } from '../../shared/types.js';

/**
 * {@link sessionFromRef} with its three readers — the task fold, the tail memo and the agents fold — warmed over that transcript in slices first (#790), so
 * the synchronous build that follows reads only what was appended since, rather than folding a whole transcript inside one request's turn. `null` when the
 * transcript cannot be read.
 */
export async function buildSessionRowAsync(ref: TranscriptRef, opts: RowOptions): Promise<Session | null> {
  await warmSessionTasks([ref.file]);
  await warmTranscripts([ref.file]);
  await readAgentsCachedAsync(ref.file);
  return sessionFromRef(ref, opts);
}
