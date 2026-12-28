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

/**
 * A write's default bound. Longer than a GET's `POLL_TIMEOUT_MS` because a write may wait on server work, still finite: a server that accepts the socket
 * and goes quiet would otherwise hold the caller's busy flag until the page is reloaded.
 */
export const WRITE_TIMEOUT_MS = 60_000;

/** The bound for a write whose route chains subprocess timeouts — transcribe, git fetch, the Sync menu's git steps, removing an account. */
export const LONG_WRITE_TIMEOUT_MS = 5 * 60_000;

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
  /** Bounds the request and its body read; {@link WRITE_TIMEOUT_MS} when left out. A timeout resolves like a network failure. */
  timeoutMs?: number;
  /** Ends the request early, for a caller that is going away. Resolves like a network failure too. */
  signal?: AbortSignal;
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

/** A fresh `status: 0` result each time, so no caller can mutate another's. */
const networkFailure = (): WriteResult => ({ status: 0, ok: false, refusal: null, body: undefined });

/** `work`, or a rejection once `signal` aborts — so a `fetchImpl` or body read that ignores the signal is bounded all the same. */
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // `work` rejects as well when it got the same signal, so it is always listened to.
    if (signal.aborted) { work.catch(() => {}); reject(signal.reason); return; }
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

/** A signal that aborts with whichever of the two aborts first. By hand, because `AbortSignal.any` needs Safari 17.4 and older phones dictate over this path. */
function eitherSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  const joined = new AbortController();
  for (const s of [a, b]) {
    if (s.aborted) joined.abort(s.reason);
    else s.addEventListener('abort', () => joined.abort(s.reason), { once: true, signal: joined.signal });
  }
  return joined.signal;
}

/**
 * Sends one write with the Answer token, bounded by `timeoutMs`. Never throws: a network failure, a timeout or an abort — in the request or in the body read — is
 * `{ status: 0, ok: false, refusal: null, body: undefined }`.
 */
export async function postWrite(
  url: string, { token, body, raw, method = 'POST', fetchImpl = fetch, timeoutMs = WRITE_TIMEOUT_MS, signal: caller }: WriteOptions
): Promise<WriteResult> {
  const limit = AbortSignal.timeout(timeoutMs);
  const signal = caller ? eitherSignal(limit, caller) : limit;
  const init: RequestInit = raw !== undefined
    ? { method, headers: authHeaders(token, { 'Content-Type': raw.contentType }), body: raw.body, signal }
    : body === undefined
      ? { method, headers: authHeaders(token), signal }
      : { method, headers: authHeaders(token, { 'Content-Type': 'application/json' }), body: JSON.stringify(body), signal };
  let res: Response;
  try {
    res = await bounded(fetchImpl(url, init), signal);
  } catch {
    return networkFailure();
  }
  // No API route answers HTML: a 2xx `text/html` is an older server's SPA fall-through for a route it lacks (version skew), never a success. Its status
  // is reported as 0, not 200, because several callers key success on `status === 200` rather than on `ok`.
  if (res.ok && (res.headers?.get?.('content-type') ?? '').includes('text/html')) return networkFailure();
  let reply: unknown;
  try {
    reply = await bounded(res.json() as Promise<unknown>, signal);
  } catch {
    // A body that stalled past the bound is a request that never got its answer; one that merely was not JSON keeps its real status.
    if (signal.aborted) return networkFailure();
    reply = undefined;
  }
  return { status: res.status, ok: res.ok, refusal: refusalKind(res.status, reply), body: reply };
}

/** The server's `{ error }` text from a reply body, if it carried one. */
export function replyError(body: unknown): string | undefined {
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof error === 'string' ? error : undefined;
}

/**
 * What to show for a write that failed: `NETWORK_TEXT` with no answer, else the server's own text, else the status. Null for a success, and for a token or
 * read-only refusal, which the caller draws itself (`refusal`). An empty server text falls through to the status, since it would draw nothing.
 */
export function failedWriteText(result: WriteResult): string | null {
  if (result.ok || result.refusal) return null;
  if (result.status === 0) return NETWORK_TEXT;
  return replyError(result.body) || `Failed (${result.status}).`;
}
