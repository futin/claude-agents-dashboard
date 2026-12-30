/**
 * The error floor under every route (`answerFailure` in `server/index.ts`): a handler that throws, before its first await or after it, still answers. Each route
 * case runs the real listener on a socket with the response's own `writeHead` made to throw, which stands for any throw a handler does not answer itself.
 */

import assert from 'node:assert';
import http from 'node:http';
import os from 'node:os';

import { answerFailure } from '../../server/index.js';
import { testAsync, withServer, type Harness, type Reply } from '../api-harness.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
const LIMIT_MS = 3000;

/** `p`, or a failure once the time limit passes: without the floor the request is never answered. */
async function within<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer`)), LIMIT_MS); })]);
  } finally { clearTimeout(timer); }
}

/**
 * Breaks `writeHead` on the first request only: for its first call, or for all of them. A throw that escapes the listener would end this process, so it
 * is caught here, and the request then gets no answer.
 */
function breakFirst(calls: 'once' | 'always'): (listener: http.RequestListener) => http.RequestListener {
  let broken = false;
  return listener => (req, res) => {
    if (!broken) {
      broken = true;
      const real = res.writeHead;
      res.writeHead = (() => {
        if (calls === 'once') res.writeHead = real;
        throw new Error('planted at /secret/path');
      }) as typeof res.writeHead;
    }
    try { listener(req, res); } catch { /* the case fails on its time limit */ }
  };
}

/** What `fn` writes to `console.error`, one string per call. */
async function errorsOf(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { await fn(); } finally { console.error = real; }
  return lines;
}

function assertFloor(reply: Reply): void {
  assert.deepStrictEqual([reply.status, reply.json, reply.headers['cache-control']], [500, { error: 'internal error' }, 'no-store']);
  assert.equal(reply.headers['x-frame-options'], 'DENY');
}

/** Just enough of a response for `answerFailure`, recording what was done to it. */
function fakeResponse(state: { headersSent: boolean; writableEnded: boolean }): { res: http.ServerResponse; did: string[] } {
  const did: string[] = [];
  const res = {
    ...state, writeHead: () => { did.push('writeHead'); }, end: () => { did.push('end'); }, destroy: () => { did.push('destroy'); }
  } as unknown as http.ServerResponse;
  return { res, did };
}

export async function run(): Promise<number> {
  console.log('\n=== the error floor (index.ts answerFailure) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  for (const [kind, pathname] of [
    ['an async handler', '/api/releases'], ['a synchronous handler', '/api/settings'], ['a route the hub declined', '/api/hub/other']
  ] as const) {
    check(await testAsync(`${kind} that throws answers 500 and logs the path without its query, and the server answers on: GET ${pathname}`, async () => {
      await withServer(ENV, async h => {
        const lines = await errorsOf(async () => { assertFloor(await within(h.req(`${pathname}?token=hush`), pathname)); });
        assert.equal(lines.length, 1, lines.join('\n'));
        assert.ok(lines[0]!.startsWith(`[dashboard] GET ${pathname} failed: Error: planted at /secret/path\n`), lines[0]);
        assert.ok(!lines[0]!.includes('hush'), lines[0]);
        assert.equal((await within(h.req('/api/settings'), 'the next request')).status, 200);
      }, breakFirst('once'));
    }));
  }

  check(await testAsync('when the 500 cannot be written either, the connection closes and the server answers the next request', async () => {
    await withServer(ENV, async h => {
      await errorsOf(async () => {
        await assert.rejects(within(h.req('/api/settings'), 'the broken request'), /socket hang up|ECONNRESET/);
      });
      assert.equal((await within(h.req('/api/settings'), 'the next request')).status, 200);
    }, breakFirst('always'));
  }));

  check(await testAsync('POST /api/spawn answers 500 when pinResolveOptions fails', async () => {
    await withServer(ENV, async (h: Harness) => {
      const real = os.homedir;
      let thrown = 0;
      os.homedir = () => {
        if (new Error().stack?.includes('pinResolveOptions')) { thrown++; throw new Error('no home'); }
        return real();
      };
      try {
        await errorsOf(async () => {
          assertFloor(await within(h.req('/api/spawn', { method: 'POST', body: JSON.stringify({ prompt: 'go', project: 'p' }) }), 'spawn'));
        });
      } finally { os.homedir = real; }
      assert.equal(thrown, 1, 'the fault was never reached');
    });
  }));

  check(await testAsync('answerFailure cuts a half-sent answer off, and leaves a finished one alone', async () => {
    const req = { method: 'GET', url: '/api/x?y=1' } as http.IncomingMessage;
    const half = fakeResponse({ headersSent: true, writableEnded: false });
    const done = fakeResponse({ headersSent: true, writableEnded: true });
    const lines = await errorsOf(async () => {
      answerFailure(req, half.res, new Error('half'));
      answerFailure(req, done.res, 'done');
    });
    assert.deepStrictEqual([half.did, done.did], [['destroy'], []]);
    assert.equal(lines.length, 2);
    assert.equal(lines[1], '[dashboard] GET /api/x failed: done');
  }));

  console.log(`\nerror floor: ${ok}/${total} passed`);
  return total - ok;
}
