/**
 * Which kind of 403 a write got. The server answers `bad token` when a token is configured and the caller's is wrong or missing, and
 * `read-only from this network` when no token is set, so nothing the caller types can unlock the write — a token prompt would be a dead end there.
 */

import type { OpenFolderError, RequestGuardError, WriteRefusalError } from '../../../shared/types';

/** The read-only 403 body, typed by the shared union so a reworded refusal fails the typecheck here as well as in `refuseWrite`. */
const READ_ONLY_ERROR: WriteRefusalError = 'read-only from this network';

/**
 * The 403 that `POST /api/open-folder` sends after the write gate has passed: the dirName is not a pin, and no token fixes that.
 * Typed by the route's own union, so a reworded server string fails the typecheck here.
 */
const NOT_PINNED: OpenFolderError = 'not a pinned project';

/**
 * The two 403s the request guard sends before any route runs (`server/index.ts` `refuse`). Typed by the shared union, so a reworded guard string fails
 * the typecheck here too. No token fixes either.
 */
const HOST_NOT_ALLOWED: RequestGuardError = 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)';
const CROSS_SITE: RequestGuardError = 'cross-site request refused';

/** The request guard's own text when `body` is one of its two 403 bodies, else null — what a caller shows in place of a token prompt. */
export function guardRefusalText(body: unknown): string | null {
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return error === HOST_NOT_ALLOWED || error === CROSS_SITE ? (error as RequestGuardError) : null;
}

/** Shown wherever a token prompt would be, when the network is read-only. */
export const READ_ONLY_TEXT = 'Read-only from this network: open the dashboard through Tailscale, or set ANSWER_TOKEN.';

/** Where the Answer token is set, as Settings names it. Every sentence that sends the user there builds on this one copy. */
export const TOKEN_SETTING = 'Settings › Local › Connection';

/** `<what> needs the Answer token — set it under Settings › Local › Connection.` — `verb` is `need` for a plural `what`. */
export function needsTokenText(what: string, verb: 'needs' | 'need' = 'needs'): string {
  return `${what} ${verb} the Answer token — set it under ${TOKEN_SETTING}.`;
}

/**
 * `null` for anything but a 403, for the pinned-project 403 (not a refusal: the gate passed) and for the request guard's two 403s ({@link
 * guardRefusalText}: no token fixes a host or a cross-site refusal); `'read-only'` only for the server's exact read-only body; every other 403 — a bad
 * token, an unreadable or unknown body — is a token refusal.
 */
export function refusalKind(status: number, body: unknown): 'token' | 'read-only' | null {
  if (status !== 403) return null;
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (error === READ_ONLY_ERROR) return 'read-only';
  if (error === NOT_PINNED || guardRefusalText(body) !== null) return null;
  return 'token';
}

/** The flags a refusal sets: each kind sets its own and clears the other. */
export function refusalFlags(refusal: 'token' | 'read-only'): { needsToken: boolean; readOnly: boolean } {
  return { needsToken: refusal === 'token', readOnly: refusal === 'read-only' };
}
