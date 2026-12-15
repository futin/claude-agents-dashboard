/**
 * openFolder.ts — the status → note mapping behind the Open folder key, kept out of `hooks/useOpenFolder.ts` so a node test can reach it.
 *
 * The server's 403s mean different things — a missing token versus a folder the pin list no longer shows — and `refusalKind` tells them apart: the
 * pinned-project 403 is no refusal at all, so it comes back `null`. The request guard's 403 (a host or cross-site refusal) shows its own text.
 */

import { READ_ONLY_TEXT, guardRefusalText, needsTokenText, refusalKind } from './writeRefusal';

/** Why `POST /api/open-folder` did nothing, in words for the user, or `null` for a 200. `reply` is the parsed body, read only on a 403. */
export function openFolderNote(status: number, reply: unknown): string | null {
  if (status === 200) return null;
  if (status === 403) {
    const guard = guardRefusalText(reply);
    if (guard !== null) return guard;
    const refusal = refusalKind(status, reply);
    if (refusal === 'read-only') return READ_ONLY_TEXT;
    return refusal === 'token' ? needsTokenText('Open folder') : 'That folder is no longer pinned.';
  }
  if (status === 501) return 'Open folder works only when the dashboard server runs on macOS.';
  return "Couldn't open the folder.";
}
