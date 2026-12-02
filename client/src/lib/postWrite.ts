/**
 * postWrite.ts — the one way client code sends a write that carries the Answer token, and reads its 403. Apart from React so a node test can drive it with
 * a stub `fetch`.
 *
 * Every write used to copy the same block: send with the Answer token, then on a 403 re-read the body and ask `refusalKind` which refusal it was. Here the
 * reply is read once, for every status, and the refusal is classified from that one read. The body goes out as JSON, or as given with its own content type
 * (`raw`, dictation's audio).
 */

import { authHeaders } from './answerToken';
import { refusalKind } from './writeRefusal';

/** What every write shows when the request never got an answer (`status: 0`) — the one copy pins, spawn and stop all read. */
export const NETWORK_TEXT = 'Could not reach the server.';

export interface WriteResult {
  /** The HTTP status, or 0 when the request never got an API answer: a network failure, or an older server's 2xx SPA shell. */
  status: number;
  ok: boolean;
  /** Which kind of 403 this was (`refusalKind`); null for any other status, and for the pinned-project 403, which no token fixes. */
  refusal: 'token' | 'read-only' | null;
  /** The parsed reply, or `undefined` when there was none or it was not JSON. */
  body: unknown;
}

interface WriteBase {
  token: string;
  method?: string;
  fetchImpl?: typeof fetch;
}

/** A call sends the JSON `body` or the `raw` one, never both. */
export type WriteOptions = WriteBase & (
  | {
    /** Sent as JSON with a `Content-Type` header; left out, the request has neither. */
    body?: unknown;
    raw?: never;
  }
  | {
    /** Sent as is, not stringified, under its own `Content-Type`. */
    raw: { body: BodyInit; contentType: string };
    body?: never;
  }
);

/** Sends one write with the Answer token. Never throws: a network failure is `{ status: 0, ok: false, refusal: null, body: undefined }`. */
export async function postWrite(url: string, { token, body, raw, method = 'POST', fetchImpl = fetch }: WriteOptions): Promise<WriteResult> {
  const init: RequestInit = raw !== undefined
    ? { method, headers: authHeaders(token, { 'Content-Type': raw.contentType }), body: raw.body }
    : body === undefined
      ? { method, headers: authHeaders(token) }
      : { method, headers: authHeaders(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) };
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch {
    return { status: 0, ok: false, refusal: null, body: undefined };
  }
  // No API route answers HTML: a 2xx `text/html` is an older server's SPA fall-through for a route it lacks (version skew), never a success. Its status
  // is reported as 0, not 200, because several callers key success on `status === 200` rather than on `ok`.
  if (res.ok && (res.headers?.get?.('content-type') ?? '').includes('text/html')) return { status: 0, ok: false, refusal: null, body: undefined };
  const reply: unknown = await res.json().catch(() => undefined);
  return { status: res.status, ok: res.ok, refusal: refusalKind(res.status, reply), body: reply };
}

/** The server's `{ error }` text from a reply body, if it carried one. */
export function replyError(body: unknown): string | undefined {
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof error === 'string' ? error : undefined;
}
