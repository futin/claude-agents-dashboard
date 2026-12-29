/**
 * session-row.ts — one `Session` row for one transcript, built off the event loop's back. `GET /api/sessions/:id/row` and the push label
 * (`resolveSessionLabelAsync`, notify.ts) both want exactly that, for a transcript the sessions poll may never have warmed.
 */

import { readAgentsCachedAsync } from './agents-cache.js';
import { sessionFromRef, warmSubagentVerdicts } from './scan.js';
import type { RowOptions, TranscriptRef } from './scan.js';
import { lookAtFolders } from './session-folder.js';
import { warmSessionTasks } from './tasks.js';
import { readTranscript, warmTranscripts } from './transcript.js';
import { warmRepoNames } from './worktree-repo.js';
import type { Session } from '../../shared/types.js';

/**
 * {@link sessionFromRef} with its four readers — the task fold, the tail memo, the agents fold and the subagent verdicts — warmed over that transcript in
 * slices first (#790, #891), so the synchronous build that follows reads only what was appended since, rather than folding a whole transcript, or parsing
 * every fresh subagent file, inside one request's turn. Its repo's name and its
 * folder are asked for the same way ({@link warmRepoNames}, {@link lookAtFolders}). `null` when the transcript cannot be read.
 */
export async function buildSessionRowAsync(ref: TranscriptRef, opts: RowOptions): Promise<Session | null> {
  await warmSessionTasks([ref.file]);
  await warmTranscripts([ref.file]);
  await readAgentsCachedAsync(ref.file);
  await warmSubagentVerdicts([ref.file], opts.now);
  const parsed = readTranscript(ref.file);
  const cwd = parsed?.cwd;
  const launched = parsed?.originCwd || cwd;
  if (launched) await warmRepoNames([launched]);
  return sessionFromRef(ref, { ...opts, folderStands: await lookAtFolders(cwd ? [cwd] : []) });
}
