/**
 * pushTest.ts — the line Settings › Shared's "send test push" leaves, from its `postWrite` result. Apart from React so a test can pin every case (#436).
 *
 * The write goes through `postWrite` like every other write, so a 403 reads as the shared refusal text, never the server's raw `error` (the request
 * guard's own 403 aside: no token fixes it, so its text is the answer), and a reply that was not JSON (a proxy's HTML 502) still reads as an answer:
 * `postWrite` reports `status: 0` only when nothing answered at all. A 200 whose `ok` is false is a push that was not delivered.
 */
import { replyError, type WriteResult } from './postWrite';
import { READ_ONLY_TEXT, guardRefusalText, needsTokenText } from './writeRefusal';
import type { NotifyTestResponse } from '../../../shared/types';

/** The token hint, in the same shape as `FETCH_NEEDS_TOKEN` and `SYNC_NEEDS_TOKEN`. */
export const PUSH_TEST_NEEDS_TOKEN = needsTokenText('Test push');

/** Leads the outcome of a test push the server says was not delivered, so a failure never reads like a sent one. */
export const PUSH_TEST_FAILED = 'Test push failed: ';

export function pushTestText(result: WriteResult): string {
  if (result.refusal === 'read-only') return READ_ONLY_TEXT;
  if (result.refusal === 'token') return PUSH_TEST_NEEDS_TOKEN;
  if (result.status === 0) return 'the dashboard did not answer';
  const body = result.body;
  const guard = result.status === 403 ? guardRefusalText(body) : null;
  if (guard !== null) return guard;
  const reply = body !== null && typeof body === 'object' ? (body as Partial<Record<keyof NotifyTestResponse, unknown>>) : undefined;
  // `ok: false` is a push that never arrived; an older server sends no `ok`, so its outcome shows unprefixed, as it always did.
  if (typeof reply?.outcome === 'string') return reply.ok === false ? `${PUSH_TEST_FAILED}${reply.outcome}` : reply.outcome;
  const error = replyError(body);
  return `the dashboard answered ${result.status}${error === undefined ? '' : `: ${error}`}`;
}
