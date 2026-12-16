/**
 * session-id.ts — the one server-side rule for a session id that came from outside: a path segment, a request body, a log line, a CLI argument.
 *
 * Ids are transcript filenames (UUIDs), so the charset holds no `/`: an id that passes can never become more than one path segment.
 * `test/guards/safe-id.test.ts` fails on a second copy of the pattern under `server/` or `scripts/`.
 */

export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Is `id` a non-empty string inside {@link SAFE_SESSION_ID_RE}'s charset? */
export function isSafeSessionId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_SESSION_ID_RE.test(id);
}
