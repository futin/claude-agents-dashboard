import assert from 'node:assert';
import fs from 'node:fs';

import { failedWriteText, NETWORK_TEXT, postWrite, replyError, WRITE_TIMEOUT_MS, LONG_WRITE_TIMEOUT_MS } from '../../client/src/lib/postWrite.js';
import { openFolderNote } from '../../client/src/lib/openFolder.js';
import { replyOutcome } from '../../client/src/lib/pendingReply.js';
import { settingsSaveFailure, settingsSaveOutcome } from '../../client/src/lib/serverSettingsSave.js';
import { spawnOutcome } from '../../client/src/lib/spawnResponse.js';
import { stopOutcome } from '../../client/src/lib/stopControl.js';
import { pinWriteOutcome } from '../../client/src/lib/pinWrite.js';
import { pushTestText } from '../../client/src/lib/pushTest.js';
import { writeFailureText } from '../../client/src/lib/routines.js';
import type { RequestGuardError } from '../../shared/types.js';

function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  return fn().then(
    () => { console.log('  ✓ ' + name); return true; },
    e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
  );
}

interface Call { url: string; init: RequestInit }

/** A `fetch` that records its arguments and answers `status` with `json` as the body's parse. */
function stub(status: number, json: () => Promise<unknown>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300, json } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const replying = (status: number, body: unknown) => stub(status, async () => body);

/** Node unrefs `AbortSignal.timeout`'s timer, so with nothing else pending the process would exit before a bound fires; a browser tab has no such exit. */
async function held<T>(work: Promise<T>): Promise<T> {
  const keep = setTimeout(() => {}, 5000);
  try { return await work; } finally { clearTimeout(keep); }
}

export async function run(): Promise<number> {
  console.log('\n=== postWrite.ts (client) ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(await test('200 → ok, no refusal, the parsed body', async () => {
    const { fetchImpl } = replying(200, { sessionId: 's1' });
    assert.deepStrictEqual(await postWrite('/api/x', { token: '', body: {}, fetchImpl }),
      { status: 200, ok: true, refusal: null, body: { sessionId: 's1' } });
  }));

  tally(await test('403 read-only body → refusal read-only', async () => {
    const { fetchImpl } = replying(403, { error: 'read-only from this network' });
    assert.strictEqual((await postWrite('/api/x', { token: '', body: {}, fetchImpl })).refusal, 'read-only');
  }));

  tally(await test('403 bad token → refusal token', async () => {
    const { fetchImpl } = replying(403, { error: 'bad token' });
    assert.strictEqual((await postWrite('/api/x', { token: '', body: {}, fetchImpl })).refusal, 'token');
  }));

  tally(await test('403 whose json() rejects → refusal token, body undefined, no throw', async () => {
    const { fetchImpl } = stub(403, () => Promise.reject(new SyntaxError('not json')));
    const result = await postWrite('/api/x', { token: '', body: {}, fetchImpl });
    assert.strictEqual(result.refusal, 'token');
    assert.strictEqual(result.body, undefined);
    assert.ok(!('error' in result));
  }));

  tally(await test('500 → not ok, no refusal, body carries the error', async () => {
    const { fetchImpl } = replying(500, { error: 'boom' });
    const result = await postWrite('/api/x', { token: '', body: {}, fetchImpl });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.refusal, null);
    assert.strictEqual((result.body as { error: string }).error, 'boom');
  }));

  tally(await test('fetch rejects → status 0, the network shape', async () => {
    const fetchImpl = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;
    assert.deepStrictEqual(await postWrite('/api/x', { token: 't', body: {}, fetchImpl }),
      { status: 0, ok: false, refusal: null, body: undefined });
  }));

  tally(await test('headers: token and body → exact JSON headers, POST, stringified body; no token → no Authorization; no body → no Content-Type', async () => {
    const withBoth = replying(200, {});
    await postWrite('/api/x', { token: 't', body: { a: 1 }, fetchImpl: withBoth.fetchImpl });
    assert.strictEqual(withBoth.calls[0].url, '/api/x');
    assert.deepStrictEqual(withBoth.calls[0].init.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer t' });
    assert.strictEqual(withBoth.calls[0].init.method, 'POST');
    assert.strictEqual(withBoth.calls[0].init.body, JSON.stringify({ a: 1 }));

    const noToken = replying(200, {});
    await postWrite('/api/x', { token: '', body: { a: 1 }, fetchImpl: noToken.fetchImpl });
    assert.deepStrictEqual(noToken.calls[0].init.headers, { 'Content-Type': 'application/json' });

    const noBody = replying(200, {});
    await postWrite('/api/x', { token: 't', fetchImpl: noBody.fetchImpl });
    assert.deepStrictEqual(noBody.calls[0].init.headers, { Authorization: 'Bearer t' });
    assert.strictEqual(noBody.calls[0].init.body, undefined);
  }));

  tally(await test('raw body → sent as the same object, its own Content-Type plus the token header, POST', async () => {
    const sent = replying(200, {});
    const audio = new Blob(['clip'], { type: 'audio/webm' });
    await postWrite('/x', { token: 't', raw: { body: audio, contentType: 'audio/webm' }, fetchImpl: sent.fetchImpl });
    assert.strictEqual(sent.calls[0].init.body, audio);
    assert.deepStrictEqual(sent.calls[0].init.headers, { 'Content-Type': 'audio/webm', Authorization: 'Bearer t' });
    assert.strictEqual(sent.calls[0].init.method, 'POST');
  }));

  tally(await test('raw body, 200 reply → ok, no refusal, the parsed body', async () => {
    const { fetchImpl } = replying(200, { text: 'hi' });
    assert.deepStrictEqual(await postWrite('/x', { token: 't', raw: { body: 'clip', contentType: 'audio/webm' }, fetchImpl }),
      { status: 200, ok: true, refusal: null, body: { text: 'hi' } });
  }));

  tally(await test('raw body, fetch rejects → status 0, the network shape', async () => {
    const fetchImpl = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;
    assert.deepStrictEqual(await postWrite('/x', { token: 't', raw: { body: 'clip', contentType: 'audio/webm' }, fetchImpl }),
      { status: 0, ok: false, refusal: null, body: undefined });
  }));

  tally(await test("a 2xx text/html reply (an older server's SPA fall-through) is not ok, never a success", async () => {
    const fetchImpl = (async () => ({
      status: 200, ok: true, headers: new Headers({ 'content-type': 'text/html' }),
      json: () => Promise.reject(new SyntaxError('Unexpected token <'))
    }) as unknown as Response) as unknown as typeof fetch;
    assert.deepStrictEqual(await postWrite('/api/sessions/s1/stop', { token: '', fetchImpl }),
      { status: 0, ok: false, refusal: null, body: undefined });
  }));

  tally(await test('the html guard\'s result is a failure to every caller that keys success on status, not ok', async () => {
    const fetchImpl = (async () => ({
      status: 200, ok: true, headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      json: () => Promise.reject(new SyntaxError('Unexpected token <'))
    }) as unknown as Response) as unknown as typeof fetch;
    const r = await postWrite('/api/open-folder', { token: '', body: {}, fetchImpl });
    assert.notStrictEqual(openFolderNote(r.status, r.body ?? null), null);
    assert.notStrictEqual(replyOutcome(r), 'ok');
    assert.notStrictEqual(settingsSaveFailure(r.status), null);
  }));

  tally(await test('a 2xx application/json reply is unchanged by the html guard', async () => {
    const fetchImpl = (async () => ({
      status: 200, ok: true, headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ stopped: true })
    }) as unknown as Response) as unknown as typeof fetch;
    assert.deepStrictEqual(await postWrite('/api/x', { token: '', body: {}, fetchImpl }),
      { status: 200, ok: true, refusal: null, body: { stopped: true } });
  }));

  tally(await test('a fetch that never resolves but honours init.signal → status 0 within the timeoutMs bound', async () => {
    const fetchImpl = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
    const started = Date.now();
    assert.deepStrictEqual(await held(postWrite('/api/x', { token: '', body: {}, fetchImpl, timeoutMs: 50 })),
      { status: 0, ok: false, refusal: null, body: undefined });
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  }));

  tally(await test('a fetch that ignores the signal and never resolves is still bounded → status 0', async () => {
    const fetchImpl = (() => new Promise(() => {})) as unknown as typeof fetch;
    assert.deepStrictEqual(await held(postWrite('/api/x', { token: '', fetchImpl, timeoutMs: 50 })),
      { status: 0, ok: false, refusal: null, body: undefined });
  }));

  tally(await test('init.signal is set on every call: JSON body, no body and raw body', async () => {
    const json = replying(200, {});
    await postWrite('/api/x', { token: '', body: {}, fetchImpl: json.fetchImpl });
    const none = replying(200, {});
    await postWrite('/api/x', { token: '', fetchImpl: none.fetchImpl });
    const raw = replying(200, {});
    await postWrite('/api/x', { token: '', raw: { body: 'clip', contentType: 'audio/webm' }, fetchImpl: raw.fetchImpl });
    for (const c of [json.calls[0], none.calls[0], raw.calls[0]]) assert.ok(c.init.signal instanceof AbortSignal);
  }));

  tally(await test('a body read that stalls past the bound → status 0, not the real status', async () => {
    const { fetchImpl } = stub(200, () => new Promise(() => {}));
    assert.deepStrictEqual(await held(postWrite('/api/x', { token: '', body: {}, fetchImpl, timeoutMs: 50 })),
      { status: 0, ok: false, refusal: null, body: undefined });
  }));

  tally(await test("a caller's signal ends the call at once → status 0, in the request, in the body read, and before either", async () => {
    const dead = { status: 0, ok: false, refusal: null, body: undefined };
    const never = (() => new Promise(() => {})) as unknown as typeof fetch;
    for (const fetchImpl of [never, stub(200, () => new Promise(() => {})).fetchImpl]) {
      const gone = new AbortController();
      const started = Date.now();
      const call = postWrite('/api/x', { token: '', body: {}, fetchImpl, signal: gone.signal });
      setTimeout(() => gone.abort(), 20);
      assert.deepStrictEqual(await Promise.race([held(call), new Promise(resolve => setTimeout(resolve, 1000, 'hung'))]), dead);
      assert.ok(Date.now() - started < 900, `took ${Date.now() - started} ms`);
    }
    // As the real fetch has it: an aborted signal rejects, and nobody else hears that rejection.
    const refusing = ((_url: string, init: RequestInit) => init.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {})) as unknown as typeof fetch;
    assert.deepStrictEqual(await postWrite('/api/x', { token: '', fetchImpl: refusing, signal: AbortSignal.abort() }), dead);
    await new Promise(resolve => setImmediate(resolve));
  }));

  tally(await test("the timeout still ends a call that also has a caller's signal, and an unused signal changes nothing", async () => {
    const never = (() => new Promise(() => {})) as unknown as typeof fetch;
    const { signal } = new AbortController();
    assert.deepStrictEqual(await Promise.race([held(postWrite('/api/x', { token: '', fetchImpl: never, timeoutMs: 50, signal })), new Promise(resolve => setTimeout(resolve, 1000, 'hung'))]),
      { status: 0, ok: false, refusal: null, body: undefined });
    assert.deepStrictEqual(await postWrite('/api/x', { token: '', fetchImpl: replying(200, { a: 1 }).fetchImpl, signal }), { status: 200, ok: true, refusal: null, body: { a: 1 } });
  }));

  // `AbortSignal.any` needs Safari 17.4, Chrome 116 or Firefox 124; the phones that dictate over this path are not all that new.
  tally(await test("a caller's signal works in a browser without AbortSignal.any: the call is sent, and either signal ends it", async () => {
    const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    try {
      const dead = { status: 0, ok: false, refusal: null, body: undefined };
      const never = (() => new Promise(() => {})) as unknown as typeof fetch;
      const hung = () => new Promise(resolve => setTimeout(resolve, 1000, 'hung'));
      const { signal } = new AbortController();
      assert.deepStrictEqual(await postWrite('/api/x', { token: '', fetchImpl: replying(200, { a: 1 }).fetchImpl, signal }), { status: 200, ok: true, refusal: null, body: { a: 1 } });
      assert.deepStrictEqual(await Promise.race([held(postWrite('/api/x', { token: '', fetchImpl: never, timeoutMs: 50, signal })), hung()]), dead);
      const gone = new AbortController();
      const call = postWrite('/api/x', { token: '', fetchImpl: never, signal: gone.signal });
      gone.abort();
      assert.deepStrictEqual(await Promise.race([held(call), hung()]), dead);
      assert.deepStrictEqual(await Promise.race([held(postWrite('/api/x', { token: '', fetchImpl: never, signal: AbortSignal.abort() })), hung()]), dead);
    } finally {
      Object.defineProperty(AbortSignal, 'any', any);
    }
  }));

  tally(await test('a call without timeoutMs is bounded by WRITE_TIMEOUT_MS', async () => {
    const original = AbortSignal.timeout;
    const asked: number[] = [];
    AbortSignal.timeout = (ms: number) => { asked.push(ms); return original.call(AbortSignal, ms); };
    try {
      await postWrite('/api/x', { token: '', fetchImpl: replying(200, {}).fetchImpl });
      await postWrite('/api/x', { token: '', fetchImpl: replying(200, {}).fetchImpl, timeoutMs: LONG_WRITE_TIMEOUT_MS });
    } finally {
      AbortSignal.timeout = original;
    }
    assert.deepStrictEqual(asked, [WRITE_TIMEOUT_MS, LONG_WRITE_TIMEOUT_MS]);
    assert.strictEqual(WRITE_TIMEOUT_MS, 60_000);
    assert.strictEqual(LONG_WRITE_TIMEOUT_MS, 300_000);
  }));

  tally(await test('a request-guard 403 reaches every postWrite consumer as the guard text, never a token prompt', async () => {
    const guards: RequestGuardError[] = ['host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)', 'cross-site request refused'];
    for (const error of guards) {
      const r = await postWrite('/api/x', { token: '', body: {}, fetchImpl: replying(403, { error }).fetchImpl });
      assert.strictEqual(r.refusal, null, error);
      const spawn = spawnOutcome(r);
      assert.strictEqual(spawn.error, error);
      assert.ok(!spawn.needsToken);
      const stop = stopOutcome(r);
      assert.strictEqual(stop.error, error);
      assert.strictEqual(stop.needsToken, false);
      assert.ok(JSON.stringify(pinWriteOutcome(r)).includes(error), JSON.stringify(pinWriteOutcome(r)));
      assert.deepStrictEqual(settingsSaveOutcome(r), { refusal: { kind: 'guard', text: error }, state: null });
      assert.strictEqual(pushTestText(r), error);
      assert.strictEqual(writeFailureText('Run now', r.status, r.body), `Run now failed: ${error}`);
      assert.strictEqual(replyOutcome(r), 'error');
    }
  }));

  tally(await test('the three writes whose routes chain subprocess timeouts pass LONG_WRITE_TIMEOUT_MS; useGitQuick hands the reply to the failure line', async () => {
    const src = (hook: string) => fs.readFileSync(new URL(`../../client/src/hooks/${hook}.ts`, import.meta.url), 'utf8');
    assert.match(src('useDictation'), /postWrite\('\/api\/transcribe', \{[^}]*\}, timeoutMs: LONG_WRITE_TIMEOUT_MS, signal: \w+\.signal \}\)/);
    assert.match(src('useGitFetch'), /postWrite\('\/api\/git-fetch', \{ token, timeoutMs: LONG_WRITE_TIMEOUT_MS \}\)/);
    assert.match(src('useGitQuick'), /postWrite\('\/api\/git-quick', \{ token, body, timeoutMs: LONG_WRITE_TIMEOUT_MS \}\)/);
    assert.match(src('useGitQuick'), /quickFailureLine\(repo\.name, quickFailureKind\(status, json\), json\)/);
  }));

  const written = (status: number, body?: unknown, refusal: 'token' | 'read-only' | null = null) =>
    failedWriteText({ status, ok: status >= 200 && status < 300, refusal, body });

  tally(await test('failedWriteText: a success and a token or read-only refusal are null — the caller draws the refusal', async () => {
    assert.strictEqual(written(200, { error: 'ignored' }), null);
    assert.strictEqual(written(403, { error: 'bad token' }, 'token'), null);
    assert.strictEqual(written(403, { error: 'read-only from this network' }, 'read-only'), null);
  }));

  tally(await test('failedWriteText: no answer is the network text', async () => {
    assert.strictEqual(NETWORK_TEXT, 'Could not reach the server.');
    assert.strictEqual(written(0), 'Could not reach the server.');
  }));

  tally(await test('failedWriteText: a string error in the body is the text, a request-guard 403 included', async () => {
    assert.strictEqual(written(400, { error: 'bad answer' }), 'bad answer');
    assert.strictEqual(written(403, { error: 'cross-site request refused' }), 'cross-site request refused');
    assert.strictEqual(written(403, { error: 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)' }),
      'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)');
  }));

  tally(await test('failedWriteText: anything else names the status, an empty error string included', async () => {
    assert.strictEqual(written(500), 'Failed (500).');
    assert.strictEqual(written(502, { error: 42 }), 'Failed (502).');
    assert.strictEqual(written(500, { error: '' }), 'Failed (500).', 'an empty text would draw no note at all');
  }));

  tally(await test('replyError reads a string error, the empty one included', async () => {
    assert.strictEqual(replyError({ error: 'x' }), 'x');
    assert.strictEqual(replyError({ error: '' }), '');
  }));

  tally(await test('replyError is undefined for anything but a string error on an object', async () => {
    for (const body of [{ error: 42 }, { error: null }, {}, null, undefined, 'text', []]) {
      assert.strictEqual(replyError(body), undefined, JSON.stringify(body));
    }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
