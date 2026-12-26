/**
 * http-reply.ts — read the reply to one request, within a limit that holds (#862).
 *
 * A request's own `timeout` is an idle limit: it counts only while a socket is quiet, so a reply that trickles never reaches it, and a request that never gets a
 * socket never starts it. And a reply that is cut in its body emits no `end`, so a reader that waits for `end` alone waits for ever. {@link readReply} has one
 * deadline, from the request to the last byte, and takes every other ending for the failure it is.
 *
 * Every reply to a request that the server makes is read here; `test/guards/outbound.test.ts` pins it. This module opens no connection of its own.
 */
import type { ClientRequest } from 'node:http';

export type Reply =
  | { status: number; body: string; failed?: undefined }
  /**
   * `cut`: the reply began and closed before its end. `error`: there was no reply. `status` is what the reply had said by then, 0 when it had not begun: a caller
   * for whom the status line is the answer can still use it.
   */
  | { failed: 'timeout' | 'cut' | 'error'; detail: string; status: number };

/**
 * Sends nothing: the caller has made `req` and ends it. Call it in the same turn, since the deadline counts from here. Never rejects, and destroys the request on
 * every failure. Once `keepChars` of the body are in, later pieces of it are dropped.
 */
export function readReply(req: ClientRequest, deadlineMs: number, keepChars = Infinity): Promise<Reply> {
  return new Promise(resolve => {
    let status = 0;
    let settled = false;
    const settle = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reply.failed) req.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => settle({ failed: 'timeout', detail: `timed out after ${deadlineMs / 1000}s`, status }), deadlineMs);
    const cut = (): void => settle({ failed: 'cut', detail: 'the reply was cut short', status });

    req.on('response', res => {
      status = res.statusCode ?? 0;
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (body.length < keepChars) body += chunk; });
      res.on('end', () => settle({ status, body }));
      res.on('error', cut);
      res.on('close', cut);
    });
    // Stays on for the life of the request: destroying it can emit one more, and unheard that ends the server.
    // A name with several addresses, all refused, fails as an AggregateError with an empty message; its code is the reason.
    req.on('error', (err: NodeJS.ErrnoException) => { if (status) cut(); else settle({ failed: 'error', detail: err.message || err.code || 'request failed', status }); });
  });
}
