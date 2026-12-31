import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  AUTO_MODES, failurePhrase, maybeSend, ntfyHeaders, notifyGateOpen, resetNotify, resolveSessionLabelAsync, routineClickUrl, sendRoutineEvent, sendTest, sendTickCappedEvent, sendUsageEvent,
  notifySettled, setIdleSource, setLabelResolver, setRequest, setSender, tickCanSend, tickCappedClickUrl, usageCanSend, usageClickUrl
} from '../../server/lib/notify.js';
import { _agentsCacheSize } from '../../server/lib/agents-cache.js';
import { atDesk } from '../../server/lib/idle.js';
import { DEFAULT_NOTIFY, NOTIFY_EVENTS, resetSettings, setSettings } from '../../server/lib/settings.js';
import { resetState } from '../../server/lib/remoteState.js';
import type { NotifyPayload, PredicateContext } from '../../server/lib/notify.js';
import { resetEnvBaseline } from '../../server/lib/config.js';
import type { Config } from '../../server/lib/config.js';
import type { NotifyPolicy, RoutineRun } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** `test`, but for a case whose body awaits. Same pass/fail contract. */
async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type GateContext = Pick<PredicateContext, 'remoteAnswer' | 'permissionMode'>;

/** A policy with the master on, one event on, and no optional layers. */
function policy(over: Partial<NotifyPolicy> = {}): NotifyPolicy {
  return {
    ...DEFAULT_NOTIFY,
    enabled: true,
    events: { ...DEFAULT_NOTIFY.events, question: true },
    ...over
  };
}

/** What the four free clauses read, satisfying each, so a test can break exactly one. */
function ctx(over: Partial<GateContext> = {}): GateContext {
  return { remoteAnswer: true, permissionMode: 'bypassPermissions', ...over };
}

/** Only the fields notify reads. */
function conf(over: Partial<Config> = {}): Config {
  return {
    remoteAnswer: true,
    ntfyTopic: 'test-topic',
    ntfyServer: 'https://ntfy.example',
    publicUrl: 'https://dash.example',
    ...over
  } as Config;
}

/**
 * Settings and remote state resolve from cwd, so these tests run in a tmpdir
 * with the transport swapped for a recorder. Async so the two `sendTest` cases
 * can await inside it — a sync-only helper would tear the tmpdir down before
 * their assertions ran.
 */
async function inTmpCwd(fn: (sent: NotifyPayload[]) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-notify-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  const sent: NotifyPayload[] = [];
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetSettings();
    resetState();
    resetNotify();
    // Another suite's `loadConfig` on a tmpdir would otherwise leave a baseline
    // pointing at a directory that is gone, making `staleEnvKeys` report every
    // key as changed and every "sent" outcome carry a warning.
    resetEnvBaseline();
    setSender(payload => { sent.push(payload); });
    // Otherwise every delivery test scans the developer's real ~/.claude/projects.
    setLabelResolver(() => ({ repo: 'demo-project', name: null }));
    await fn(sent);
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetNotify();
    resetSettings();
    resetState();
  }
}

/** What the loopback ntfy stand-in received for one publish. */
interface Received { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

/**
 * Run `fn` against a plain-HTTP loopback server standing in for ntfy — a loopback HTTPS server would need a certificate. `respond` answers each publish;
 * one that never ends the response is the no-answer case. `closeAllConnections` first, so a held request cannot keep `close` waiting.
 */
async function withNtfy(
  respond: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (server: string, got: Received[]) => Promise<void>
): Promise<void> {
  const got: Received[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => { body += c; });
    req.on('end', () => { got.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body }); respond(req, res); });
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as { port: number }).port}`, got);
  } finally {
    srv.closeAllConnections();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
}

/** `inTmpCwd`, but with the default transport live instead of the recorder, choosing `node:http` or `node:https` by the address as it does in production. */
function withRealTransport(fn: () => Promise<void>): Promise<void> {
  return inTmpCwd(async () => {
    setSender(null);
    await fn();
  });
}

/** Run `fn` with `console.error` recorded instead of printed: the lines a push that was not delivered leaves in the server's output. */
async function withErrorLines(fn: (lines: string[]) => Promise<void>): Promise<void> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await fn(lines); } finally { console.error = real; }
}

/** Wait for a send on the synchronous fast path, which `notifySettled` does not track. Gives up after 3s, so the assertion that follows names what is missing. */
async function until(done: () => boolean): Promise<void> {
  for (const start = Date.now(); !done() && Date.now() - start < 3000;) await new Promise(r => setTimeout(r, 5));
}

/** A loopback address nothing listens on: a port the OS just handed out and took back. */
async function closedPort(): Promise<string> {
  const srv = http.createServer();
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as { port: number };
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function schedRun(over: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'run-1', job: 'nightly', machine: 'mac', trigger: 'schedule', startedAt: '2026-10-19T20:00:00.000Z', endedAt: '2026-10-19T20:01:00.000Z', ms: 60000,
    late: false, state: 'failed', ok: 1, failed: 2, skipped: 0, total: 3, stopped: false, error: null, why: null, steps: [], ...over
  };
}

const SCHED = { run: schedRun(), title: 'nightly · 2 of 3 failed', body: 'exit 1' };

export async function run(): Promise<number> {
  console.log('\n=== notify.ts ===\n');
  let p = 0, f = 0;

  if (test('the free clauses: open when every one passes', () => {
    assert.strictEqual(notifyGateOpen('question', policy(), ctx()), true);
  })) p++; else f++;

  if (test('master off blocks everything', () => {
    assert.strictEqual(notifyGateOpen('question', policy({ enabled: false }), ctx()), false);
  })) p++; else f++;

  if (test('an unselected event is never sent', () => {
    assert.strictEqual(notifyGateOpen('stop', policy(), ctx()), false);
    assert.strictEqual(notifyGateOpen('plan', policy(), ctx()), false);
    assert.strictEqual(notifyGateOpen('permission', policy(), ctx()), false);
  })) p++; else f++;

  if (test('requireRemoteAnswer honours the toggle', () => {
    const pol = policy({ requireRemoteAnswer: true });
    assert.strictEqual(notifyGateOpen('question', pol, ctx({ remoteAnswer: true })), true);
    assert.strictEqual(notifyGateOpen('question', pol, ctx({ remoteAnswer: false })), false);
  })) p++; else f++;

  if (test('requireRemoteAnswer off ignores the toggle', () => {
    assert.strictEqual(notifyGateOpen('question', policy(), ctx({ remoteAnswer: false })), true);
  })) p++; else f++;

  if (test('requireAutoMode accepts only auto-ish modes', () => {
    const pol = policy({ requireAutoMode: true });
    for (const mode of AUTO_MODES) {
      assert.strictEqual(notifyGateOpen('question', pol, ctx({ permissionMode: mode })), true, mode);
    }
    assert.strictEqual(notifyGateOpen('question', pol, ctx({ permissionMode: 'default' })), false);
    assert.strictEqual(notifyGateOpen('question', pol, ctx({ permissionMode: 'plan' })), false);
  })) p++; else f++;

  if (test('a missing permission mode is not auto-ish', () => {
    const pol = policy({ requireAutoMode: true });
    assert.strictEqual(notifyGateOpen('question', pol, ctx({ permissionMode: undefined })), false);
  })) p++; else f++;

  if (test('requireAutoMode off ignores the mode', () => {
    assert.strictEqual(notifyGateOpen('question', policy(), ctx({ permissionMode: undefined })), true);
  })) p++; else f++;

  const SID = 'abc12345-0000-0000-0000-000000000000';

  /** Ask for one question push under `policy(over)` with a 60 s threshold and `idle` as the reading; what was sent, and how often idle was read. */
  const ask = async (
    sent: NotifyPayload[], idle: number | null, over: Partial<NotifyPolicy>, { mode = 'bypassPermissions', remoteAnswer = true } = {}
  ): Promise<{ sent: number; reads: number }> => {
    let reads = 0;
    sent.length = 0;
    setSettings({ idleSecs: 60, notify: policy(over) });
    setIdleSource(() => { reads++; return idle; });
    maybeSend(conf({ remoteAnswer }), 'question', { sessionId: SID, permissionMode: mode });
    await notifySettled();
    return { sent: sent.length, reads };
  };

  if (await testAsync('requireAfk compares idle against the threshold', () => inTmpCwd(async sent => {
    assert.strictEqual((await ask(sent, 61, { requireAfk: true })).sent, 1);
    assert.strictEqual((await ask(sent, 60, { requireAfk: true })).sent, 1, 'equal counts as away');
    assert.strictEqual((await ask(sent, 59, { requireAfk: true })).sent, 0);
  }))) p++; else f++;

  if (await testAsync('requireAfk: unreadable idle pushes anyway', () => inTmpCwd(async sent => {
    assert.strictEqual((await ask(sent, null, { requireAfk: true })).sent, 1);
  }))) p++; else f++;

  if (await testAsync('requireAfk off and no desk topic never reads idle', () => inTmpCwd(async sent => {
    assert.deepStrictEqual(await ask(sent, 0, {}), { sent: 1, reads: 0 }, 'the ioreg spawn must be skipped entirely');
  }))) p++; else f++;

  if (await testAsync('requireAfk: a failing free clause short-circuits before idle', () => inTmpCwd(async sent => {
    assert.deepStrictEqual(await ask(sent, 300, { enabled: false, requireAfk: true }), { sent: 0, reads: 0 });
  }))) p++; else f++;

  const LAYERS = { requireRemoteAnswer: true, requireAfk: true, requireAutoMode: true };

  if (await testAsync('all three layers on, all satisfied', () => inTmpCwd(async sent => {
    assert.strictEqual((await ask(sent, 300, LAYERS)).sent, 1);
  }))) p++; else f++;

  if (await testAsync('all three layers on, any one violated blocks', () => inTmpCwd(async sent => {
    assert.strictEqual((await ask(sent, 300, LAYERS, { remoteAnswer: false })).sent, 0, 'remote answers off');
    assert.strictEqual((await ask(sent, 5, LAYERS)).sent, 0, 'at the desk');
    assert.strictEqual((await ask(sent, 300, LAYERS, { mode: 'default' })).sent, 0, 'not an auto mode');
  }))) p++; else f++;

  if (await testAsync('maybeSend delivers when the policy passes', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].title, 'demo-project');
    assert.strictEqual(sent[0].body, 'Task finished');
  }))) p++; else f++;

  if (await testAsync('maybeSend is silent when the policy fails', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: false, events: { stop: true } } });
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('no topic configured means nothing is sent', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    maybeSend(conf({ ntfyTopic: '' }), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('the visible payload carries no work content', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { question: true } } });
    maybeSend(conf(), 'question', { sessionId: SID, permissionMode: 'bypassPermissions' });
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    // The click URL legitimately holds the id; nothing the user reads may.
    const visible = `${sent[0].title} ${sent[0].body} ${sent[0].tags}`;
    for (const leak of ['bypassPermissions', SID]) {
      assert.ok(!visible.includes(leak), `visible payload must not contain ${leak}`);
    }
  }))) p++; else f++;

  /* ------------------------------------------------ a failed turn (#735) */

  if (test('failurePhrase: rate_limit, server_error and oauth_org_not_allowed name their kind', () => {
    assert.strictEqual(failurePhrase('rate_limit'), 'Turn failed — rate limit');
    assert.strictEqual(failurePhrase('server_error'), 'Turn failed — API server error');
    assert.strictEqual(failurePhrase('oauth_org_not_allowed'), 'Turn failed — auth failed');
  })) p++; else f++;

  if (test('failurePhrase: unknown, empty, prototype keys and arbitrary text all fall to API error and never echo the input', () => {
    for (const kind of ['unknown', '', '__proto__', 'constructor', 'toString', 'Bearer sk-ant-secret']) {
      assert.strictEqual(failurePhrase(kind), 'Turn failed — API error', `kind ${JSON.stringify(kind)}`);
    }
    assert.ok(!failurePhrase('Bearer sk-ant-secret').includes('sk-ant'));
  })) p++; else f++;

  if (test('failurePhrase: every row of the label table maps to its label', () => {
    const table: Array<[string, string]> = [
      ['rate_limit', 'rate limit'], ['overloaded', 'API overloaded'], ['server_error', 'API server error'],
      ['authentication_failed', 'auth failed'], ['oauth_org_not_allowed', 'auth failed'], ['account_on_hold', 'account on hold'],
      ['verification_required', 'verification required'], ['billing_error', 'billing error'], ['invalid_request', 'invalid request'],
      ['model_not_found', 'model not found'], ['max_output_tokens', 'output token limit'], ['cloud_credential_error', 'cloud credentials'],
      ['unknown', 'API error']
    ];
    for (const [kind, label] of table) assert.strictEqual(failurePhrase(kind), `Turn failed — ${label}`, kind);
  })) p++; else f++;

  if (await testAsync('maybeSend: ctx.tags and ctx.phrase replace the stop push’s tags and body line', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    maybeSend(conf(), 'stop', { sessionId: SID, phrase: 'Turn failed — rate limit', tags: 'warning' });
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].body.split('\n')[0], 'Turn failed — rate limit');
    assert.strictEqual(sent[0].tags, 'warning');
  }))) p++; else f++;

  if (await testAsync('maybeSend: without ctx.tags a stop push keeps white_check_mark', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].tags, 'white_check_mark');
  }))) p++; else f++;

  if (await testAsync('the click URL deep-links to the session', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { question: true } } });
    maybeSend(conf(), 'question', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent[0].click, `https://dash.example/?session=${SID}`);
  }))) p++; else f++;

  if (await testAsync('no public URL means no click header', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { question: true } } });
    maybeSend(conf({ publicUrl: '' }), 'question', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 1, 'the push still goes out');
    assert.strictEqual(sent[0].click, '');
  }))) p++; else f++;

  // The title is the repo, never a fixed 'Claude Code': Lookout's icon and the OS's "from Lookout" line already say where the push came from, and on a
  // watch the title is most of what fits.
  if (await testAsync('the repo is the title and the event alone is the body of an unnamed session', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { question: true } } });
    maybeSend(conf(), 'question', { sessionId: SID });
    await notifySettled();
    assert.deepStrictEqual([sent[0].title, sent[0].body], ['demo-project', 'Question waiting']);
  }))) p++; else f++;

  if (await testAsync('a named session puts its name on the body\'s second line', () => inTmpCwd(async sent => {
    setLabelResolver(() => ({ repo: 'demo-project', name: 'fix lookout push' }));
    setSettings({ notify: { enabled: true, events: { plan: true } } });
    maybeSend(conf(), 'plan', { sessionId: SID });
    await notifySettled();
    assert.deepStrictEqual([sent[0].title, sent[0].body], ['demo-project', 'Plan waiting for review\nfix lookout push']);
  }))) p++; else f++;

  if (await testAsync('a session named after its repo does not repeat the name', () => inTmpCwd(async sent => {
    setLabelResolver(() => ({ repo: 'demo-project', name: 'demo-project' }));
    setSettings({ notify: { enabled: true, events: { permission: true } } });
    maybeSend(conf(), 'permission', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent[0].body, 'Permission dialog open');
  }))) p++; else f++;

  if (await testAsync('a phrase override replaces the stock event phrase', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    maybeSend(conf(), 'stop', { sessionId: SID, phrase: 'Finished — reply window open' });
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual([sent[0].title, sent[0].body], ['demo-project', 'Finished — reply window open']);
  }))) p++; else f++;

  // The one case that exercises the real lookup, so the fallback is covered
  // rather than stubbed. Reads one listing; no id this shaped can ever match.
  if (await testAsync('an unknown session falls back to a short id', async () => {
    resetNotify();
    assert.deepStrictEqual(await resolveSessionLabelAsync(conf(), 'deadbeef-0000-0000-0000-000000000000'), { repo: 'deadbeef', name: null });
  })) p++; else f++;

  if (await testAsync('a label seam that throws or rejects resolves to the short-id fallback', async () => {
    const id = 'feedface-0000-0000-0000-000000000000';
    try {
      setLabelResolver(() => { throw new Error('boom'); });
      assert.deepStrictEqual(await resolveSessionLabelAsync(conf(), id), { repo: 'feedface', name: null });
      setLabelResolver(() => Promise.reject(new Error('boom')));
      assert.deepStrictEqual(await resolveSessionLabelAsync(conf(), id), { repo: 'feedface', name: null });
    } finally {
      resetNotify();
    }
  })) p++; else f++;

  // #312: the label is read from the one transcript, not from a scan's top rows — a named session past the
  // lookback, behind more than `maxSessions` newer ones, used to come back as its id prefix.
  if (await testAsync('a named session outside the scan window still gets its name', async () => {
    resetNotify();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-label-'));
    const dir = path.join(root, '-x-proj');
    fs.mkdirSync(dir);
    const id = 'abcdef12-0000-0000-0000-000000000000';
    const write = (name: string, records: unknown[], mtimeSec?: number): void => {
      const file = path.join(dir, `${name}.jsonl`);
      fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
      if (mtimeSec !== undefined) fs.utimesSync(file, mtimeSec, mtimeSec);
    };
    const user = (cwd: string) => ({ type: 'user', cwd, timestamp: '2026-07-01T10:00:00Z', message: { role: 'user', content: 'hi' } });
    write(id, [user('/x/proj'), { type: 'custom-title', customTitle: 'my-name', sessionId: id }], (Date.now() - 100 * 3600_000) / 1000);
    for (let i = 0; i < 3; i++) write(`newer-${i}`, [user('/x/proj')]);
    const c = conf({ lookbackHours: 48, maxSessions: 2 });
    // Not a git checkout, so the repo falls back to the folder name.
    const agentsBefore = _agentsCacheSize();
    assert.deepStrictEqual(await resolveSessionLabelAsync(c, id, root), { repo: 'proj', name: 'my-name' });
    assert.strictEqual(_agentsCacheSize(), agentsBefore + 1, 'the label warms the transcript\'s agents fold before building the row');
  })) p++; else f++;

  if (await testAsync('a throwing sender never escapes maybeSend', () => inTmpCwd(async () => {
    let calls = 0;
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    setSender(() => { calls++; throw new Error('network down'); });
    await withErrorLines(async lines => {
      assert.doesNotThrow(() => maybeSend(conf(), 'stop', { sessionId: SID }));
      await notifySettled();
      assert.deepStrictEqual(lines, ['[dashboard] push not delivered to https://ntfy.example: network down']);
    });
    assert.strictEqual(calls, 1, 'the sender must actually run, or nothing here was tested');
  }))) p++; else f++;

  if (await testAsync('sendTest fires regardless of the policy', () => inTmpCwd(async sent => {
    // Master switch left off — the test button must still send.
    const { ok, outcome } = await sendTest(conf());
    assert.strictEqual(sent.length, 1);
    assert.match(outcome, /sent/);
    assert.strictEqual(ok, true, 'a 2xx delivery is ok');
  }))) p++; else f++;

  if (await testAsync('sendTest reports a missing topic instead of throwing', () => inTmpCwd(async () => {
    const { ok, outcome } = await sendTest(conf({ ntfyTopic: '' }));
    assert.match(outcome, /NTFY_TOPIC/);
    assert.strictEqual(ok, false);
  }))) p++; else f++;

  // The whole point of the test button: a refused or undelivered push must not
  // read like a delivered one. Before the transport reported back, all three of
  // these cases returned the same "sent to …" string.
  if (await testAsync('sendTest reports a refusal from ntfy', () => inTmpCwd(async () => {
    setSender(() => Promise.resolve({ ok: false, status: 404, detail: 'topic not found' }));
    const { ok, outcome } = await sendTest(conf());
    assert.strictEqual(ok, false);
    assert.match(outcome, /404/);
    assert.match(outcome, /topic not found/);
    assert.doesNotMatch(outcome, /^sent/);
  }))) p++; else f++;

  if (await testAsync('sendTest reports a server it could not reach', () => inTmpCwd(async () => {
    setSender(() => Promise.resolve({ ok: false, status: 0, detail: 'getaddrinfo ENOTFOUND' }));
    const { ok, outcome } = await sendTest(conf());
    assert.strictEqual(ok, false);
    assert.match(outcome, /couldn't reach/);
    assert.match(outcome, /ENOTFOUND/);
  }))) p++; else f++;

  if (await testAsync('sendTest still reports a transport that says nothing', () => inTmpCwd(async () => {
    setSender(() => { /* the fire-and-forget contract */ });
    assert.match((await sendTest(conf())).outcome, /^sent to/);
  }))) p++; else f++;

  // A delivered push whose tap opens nothing is the failure this button exists
  // to expose, so "sent" alone is not an honest answer without a public URL.
  if (await testAsync('sendTest says so when there is no public URL to tap through to', () =>
    inTmpCwd(async () => {
      const { outcome } = await sendTest(conf({ publicUrl: '' }));
      assert.match(outcome, /^sent to/);
      assert.match(outcome, /DASHBOARD_PUBLIC_URL/);
    }))) p++; else f++;

  // The cases above swap the whole transport out, so none of them checks what the real one hands the Settings test button. These run `ntfySend` itself —
  // the choice of module, status mapping, body cap, timeout, URL parse — against a loopback server.
  if (await testAsync('the real transport: a 2xx from ntfy is reported as sent, with the publish it made', () => withRealTransport(() =>
    withNtfy((_req, res) => { res.writeHead(200); res.end('{"id":"x"}'); }, async (server, got) => {
      const { outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(outcome, `sent to ${server} (phone topic) · taps open https://dash.example`);
      assert.strictEqual(got.length, 1);
      assert.strictEqual(got[0].method, 'POST');
      assert.strictEqual(got[0].url, '/test-topic');
      assert.strictEqual(got[0].headers.title, 'Test push');
      assert.strictEqual(got[0].headers.tags, 'robot');
      assert.strictEqual(got[0].body, 'Notifications are working');
    })))) p++; else f++;

  if (await testAsync('the real transport: a refusal reports the first line of ntfy\'s body', () => withRealTransport(() =>
    withNtfy((_req, res) => { res.writeHead(429); res.end('limit reached, retry later\n{"code":42901}\n'); }, async server => {
      const { outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(outcome, `${server} refused it (HTTP 429): limit reached, retry later — check NTFY_TOPIC`);
    })))) p++; else f++;

  if (await testAsync('the real transport: a refusal with an empty body falls back to the status', () => withRealTransport(() =>
    withNtfy((_req, res) => { res.writeHead(403); res.end(); }, async server => {
      const { outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(outcome, `${server} refused it (HTTP 403): HTTP 403 — check NTFY_TOPIC`);
    })))) p++; else f++;

  // The body read stops at 500 chars, because a broken server could answer with anything and the detail ends up in the UI. The pause between the two
  // writes keeps them two chunks on the client side; the cap is per chunk, so the second one is the one it drops.
  if (await testAsync('the real transport: a refusal body past 500 chars is not read further', () => withRealTransport(() =>
    withNtfy((_req, res) => {
      res.writeHead(500);
      res.write('a'.repeat(600));
      setTimeout(() => res.end('TAIL'), 100);
    }, async server => {
      const { outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(outcome, `${server} refused it (HTTP 500): ${'a'.repeat(600)} — check NTFY_TOPIC`);
    })))) p++; else f++;

  if (await testAsync('the real transport: a server that never answers times out after 2s', () => withRealTransport(() =>
    withNtfy(() => { /* never answers */ }, async server => {
      const started = Date.now();
      const { outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(outcome, `couldn't reach ${server}: timed out after 2s`);
      assert.ok(Date.now() - started >= 1900, 'the 2s timeout, not an early give-up');
    })))) p++; else f++;

  // #862: `timeout` on a request is an idle limit, and every byte starts it again.
  if (await testAsync('the real transport: a reply that trickles without end times out after 2s all the same', () => withRealTransport(() =>
    withNtfy((_req, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write('.'), 100);
      res.on('close', () => clearInterval(drip));
    }, async server => {
      const sent = sendTest(conf({ ntfyServer: server })).then(r => r.outcome);
      const outcome = await Promise.race([sent, new Promise<string>(resolve => setTimeout(resolve, 4000, 'hung'))]);
      assert.strictEqual(outcome, `couldn't reach ${server}: timed out after 2s`);
    })))) p++; else f++;

  if (await testAsync('the real transport: a reply cut in its body keeps the status that ntfy gave', () => withRealTransport(async () => {
    for (const [status, want] of [[200, 'sent to'], [429, 'refused it (HTTP 429): HTTP 429']] as const) {
      await withNtfy((_req, res) => { res.writeHead(status); res.write('half a li'); setTimeout(() => res.destroy(), 20); }, async server => {
        const { outcome } = await sendTest(conf({ ntfyServer: server }));
        assert.ok(outcome.includes(want), outcome);
      });
    }
  }))) p++; else f++;

  if (await testAsync('the real transport: a malformed NTFY_SERVER is reported, not thrown', () => withRealTransport(async () => {
    const { outcome } = await sendTest(conf({ ntfyServer: 'not a url' }));
    assert.strictEqual(outcome, "couldn't reach not a url: Invalid URL");
  }))) p++; else f++;

  if (await testAsync('a rejecting sender never escapes maybeSend', () => inTmpCwd(async () => {
    let calls = 0;
    setSettings({ notify: { enabled: true, events: { stop: true } } });
    setSender(() => { calls++; return Promise.reject(new Error('socket hang up')); });
    await withErrorLines(async lines => {
      assert.doesNotThrow(() => maybeSend(conf(), 'stop', { sessionId: SID }));
      await notifySettled();
      assert.deepStrictEqual(lines, ['[dashboard] push not delivered to https://ntfy.example: socket hang up']);
    });
    assert.strictEqual(calls, 1, 'the sender must actually run, or nothing here was tested');
    // An un-awaited rejection surfaces a tick later, so give it one before the
    // process gets the chance to die on it.
    await new Promise(r => setTimeout(r, 0));
  }))) p++; else f++;

  // --- atDesk: the one "are they at the keyboard" rule, shared by backAtDesk,
  // the requireAfk clause and the desk routing.

  if (test('atDesk is true only below the threshold, exclusive at the boundary', () => {
    assert.strictEqual(atDesk(10, 60), true);
    assert.strictEqual(atDesk(60, 60), false, 'equal counts as away, matching backAtDesk');
    assert.strictEqual(atDesk(61, 60), false);
  })) p++; else f++;

  if (test('atDesk treats an unreadable idle as away', () => {
    assert.strictEqual(atDesk(null, 60), false);
  })) p++; else f++;

  if (test('atDesk treats a zero threshold as away', () => {
    assert.strictEqual(atDesk(0, 0), false, 'zero disables the idle gate everywhere');
    assert.strictEqual(atDesk(10, 0), false);
  })) p++; else f++;

  // Asserted rather than guarded: a negative reading is nonsense the caller
  // should never produce, and pinning today's answer means a future guard has to
  // change this line on purpose rather than by accident.
  if (test('atDesk does not special-case a negative reading', () => {
    assert.strictEqual(atDesk(-1, 60), true);
  })) p++; else f++;

  // --- the idle reading is a thunk so an uninterested policy never spawns
  // `ioreg`, and memoised so an interested one spawns exactly once.

  if (await testAsync('maybeSend never reads idle when no clause wants it', () => inTmpCwd(async () => {
    let calls = 0;
    setSettings({ idleSecs: 60, notify: { enabled: true, events: { stop: true } } });
    setIdleSource(() => { calls++; return 300; });
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(calls, 0, 'requireAfk off and no desk topic must cost no ioreg spawn');
  }))) p++; else f++;

  if (await testAsync('maybeSend reads idle exactly once for requireAfk', () => inTmpCwd(async () => {
    let calls = 0;
    setSettings({
      idleSecs: 60,
      notify: { enabled: true, events: { stop: true }, requireAfk: true }
    });
    setIdleSource(() => { calls++; return 300; });
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(calls, 1);
  }))) p++; else f++;

  // --- desk routing. Exclusive: exactly one publish, to exactly one topic.

  /** A config with both topics set, so routing has a real choice to make. */
  const twoTopic = (over: Partial<Config> = {}): Config => conf({
    ntfyTopicDesk: 'desk-topic',
    localUrl: 'http://localhost:4173',
    ...over
  } as Partial<Config>);

  if (await testAsync('at the desk, a push goes to the desk topic and taps only dismiss', () =>
    inTmpCwd(async sent => {
      setSettings({ idleSecs: 60, notify: { enabled: true, events: { stop: true } } });
      setIdleSource(() => 10);
      maybeSend(twoTopic(), 'stop', { sessionId: SID });
      await notifySettled();
      assert.strictEqual(sent.length, 1, 'exclusive — never both topics');
      assert.strictEqual(sent[0].topic, 'desk-topic');
      assert.strictEqual(sent[0].click, 'http://localhost:4173/api/dismiss',
        'the desk push carries no deep link — tapping only dismisses');
    }))) p++; else f++;

  if (await testAsync('away from the desk, a push goes to the phone topic and the public URL', () =>
    inTmpCwd(async sent => {
      setSettings({ idleSecs: 60, notify: { enabled: true, events: { stop: true } } });
      setIdleSource(() => 120);
      maybeSend(twoTopic(), 'stop', { sessionId: SID });
      await notifySettled();
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].topic, 'test-topic');
      assert.strictEqual(sent[0].click, `https://dash.example/?session=${SID}`);
    }))) p++; else f++;

  if (await testAsync('an unreadable idle routes to the phone', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 60, notify: { enabled: true, events: { stop: true } } });
    setIdleSource(() => null);
    maybeSend(twoTopic(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent[0].topic, 'test-topic', 'cannot tell → the channel that always works');
  }))) p++; else f++;

  if (await testAsync('a zero idle threshold routes to the phone', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 0, notify: { enabled: true, events: { stop: true } } });
    setIdleSource(() => 0);
    maybeSend(twoTopic(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent[0].topic, 'test-topic', 'zero disables the idle gate everywhere');
  }))) p++; else f++;

  // The mirror case, and the one that would otherwise ship broken: proving the
  // desk path works says nothing about the path everyone who never sets a desk
  // topic is still on.
  if (await testAsync('with no desk topic, sitting at the desk changes nothing', () =>
    inTmpCwd(async sent => {
      setSettings({ idleSecs: 60, notify: { enabled: true, events: { stop: true } } });
      setIdleSource(() => 10);
      maybeSend(conf(), 'stop', { sessionId: SID });
      await notifySettled();
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].topic, 'test-topic');
      assert.strictEqual(sent[0].click, `https://dash.example/?session=${SID}`);
    }))) p++; else f++;

  // Delete the memoisation in `maybeSend` and this goes to 2 — the requireAfk
  // clause reads once, then `routePush` reads again.
  if (await testAsync('routing and requireAfk share one idle reading', () => inTmpCwd(async () => {
    let calls = 0;
    setSettings({
      idleSecs: 60,
      notify: { enabled: true, events: { stop: true }, requireAfk: true }
    });
    setIdleSource(() => { calls++; return 300; });
    maybeSend(twoTopic(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(calls, 1, 'two consumers, one ioreg spawn');
  }))) p++; else f++;

  // --- the idle reading is async (spec 2026-11-14-poll-path-probes A1): a send that needs it defers, one that does not stays in the caller's tick.

  /** A reader whose answer the test releases by hand, counting its calls. */
  const heldReader = () => {
    let release: (v: number | null) => void = () => {};
    const reader = { calls: 0, release: (v: number | null) => release(v), fn: () => { reader.calls++; return new Promise<number | null>(r => { release = r; }); } };
    return reader;
  };

  if (await testAsync('maybeSend returns before the idle reading resolves, and sends once it does', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 300, notify: { enabled: true, events: { stop: true }, requireAfk: true } });
    const r = heldReader();
    setIdleSource(r.fn);
    maybeSend(conf(), 'stop', { sessionId: SID });
    assert.strictEqual(sent.length, 0, 'nothing sent while the reading is pending');
    r.release(600);
    await notifySettled();
    assert.strictEqual(sent.length, 1);
  }))) p++; else f++;

  // #790: the session label reads the transcript, so even with no idle reading wanted the push is deferred — never sent inside the handler's turn.
  if (await testAsync('no requireAfk and no desk topic: nothing sent when maybeSend returns, exactly one push once settled', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 300, notify: { enabled: true, events: { stop: true } } });
    setLabelResolver(() => ({ repo: 'demo-project', name: 'fix lookout push' }));
    const r = heldReader();
    setIdleSource(r.fn);
    maybeSend(conf(), 'stop', { sessionId: SID });
    assert.strictEqual(sent.length, 0, 'no request before maybeSend returns');
    await notifySettled();
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual([sent[0].title, sent[0].body, sent[0].topic, sent[0].click],
      ['demo-project', 'Task finished\nfix lookout push', 'test-topic', `https://dash.example/?session=${SID}`]);
    assert.strictEqual(r.calls, 0);
  }))) p++; else f++;

  if (await testAsync('requireAfk with an async reading: at the desk sends nothing, unreadable sends', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 300, notify: { enabled: true, events: { stop: true }, requireAfk: true } });
    setIdleSource(async () => 10);
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 0);
    setIdleSource(async () => null);
    maybeSend(conf(), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(sent.length, 1, 'unreadable → push anyway, as before');
  }))) p++; else f++;

  if (await testAsync('usageCanSend and tickCanSend answer a plain boolean with requireAfk on, and never read idle', () => inTmpCwd(async () => {
    setSettings({ idleSecs: 300, notify: { enabled: true, events: { 'usage-limit': true, 'tick-capped': true }, requireAfk: true } });
    let calls = 0;
    setIdleSource(async () => { calls++; return 10; });
    assert.strictEqual(usageCanSend('reached', conf()), true);
    assert.strictEqual(tickCanSend(conf()), true);
    assert.strictEqual(calls, 0);
  }))) p++; else f++;

  if (await testAsync('sendUsageEvent with a desk topic decides synchronously and routes once the reading lands', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 300, notify: { enabled: true, events: { 'usage-limit': true } } });
    const usage = { kind: 'usage-limit' as const, title: '5-hour limit reached', body: 'Resets at 14:30.' };
    setIdleSource(async () => 5);
    assert.strictEqual(sendUsageEvent(usage, twoTopic()), true);
    await notifySettled();
    assert.strictEqual(sent[0].topic, 'desk-topic');
    setIdleSource(async () => 600);
    assert.strictEqual(sendUsageEvent(usage, twoTopic()), true);
    await notifySettled();
    assert.strictEqual(sent[1].topic, 'test-topic');
    assert.strictEqual(sent.length, 2);
  }))) p++; else f++;

  // The test button's whole claim is that it routes as a real push does, so the
  // payload is asserted and not only the sentence it reports.
  if (await testAsync('sendTest sends the desk push the desk topic routes to', () =>
    inTmpCwd(async sent => {
      setIdleSource(() => 10);
      const { outcome } = await sendTest(twoTopic());
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].topic, 'desk-topic');
      assert.strictEqual(sent[0].click, 'http://localhost:4173/api/dismiss',
        'the test push must tap through where a real desk push does — nowhere');
      assert.match(outcome, /desk topic/);
      assert.match(outcome, /taps only dismiss/);
    }))) p++; else f++;

  if (await testAsync('sendTest names the phone topic when away', () => inTmpCwd(async sent => {
    setIdleSource(() => 300);
    const { outcome } = await sendTest(twoTopic());
    assert.strictEqual(sent[0].topic, 'test-topic');
    assert.match(sent[0].click, /^https:\/\/dash\.example\//,
      'the phone test push taps through to the dashboard, as a real one does');
    assert.match(outcome, /phone topic/);
    assert.match(outcome, /dash\.example/);
  }))) p++; else f++;

  if (await testAsync('sendTest: a refusal names the topic the push went to — NTFY_TOPIC_DESK at the desk, NTFY_TOPIC away from it (#952)', () =>
    withRealTransport(() => withNtfy((_req, res) => { res.writeHead(403); res.end(); }, async (server, got) => {
      for (const [idle, url, key] of [[10, '/desk-topic', 'NTFY_TOPIC_DESK'], [300, '/test-topic', 'NTFY_TOPIC']] as const) {
        setIdleSource(() => idle);
        const { ok, outcome } = await sendTest(twoTopic({ ntfyServer: server } as Partial<Config>));
        assert.strictEqual(got.at(-1)?.url, url);
        assert.deepStrictEqual([ok, outcome], [false, `${server} refused it (HTTP 403): HTTP 403 — check ${key}`]);
      }
    })))) p++; else f++;

  const LOGIN_SERVER = { ntfyServer: 'https://bob:hunter2@ntfy.lan/secret-path' } as Partial<Config>;
  const loginCases: Array<[string, { ok: boolean; status: number; detail: string } | null, number, RegExp]> = [
    ['not reached', { ok: false, status: 0, detail: 'getaddrinfo ENOTFOUND ntfy.lan' }, 300, /^couldn't reach https:\/\/ntfy\.lan: getaddrinfo/],
    ['refused', { ok: false, status: 403, detail: 'forbidden' }, 300, /^https:\/\/ntfy\.lan refused it \(HTTP 403\)/],
    ['sent to the desk', null, 10, /^sent to https:\/\/ntfy\.lan \(desk topic\)/],
    ['sent to the phone', null, 300, /^sent to https:\/\/ntfy\.lan \(phone topic\)/]
  ];
  for (const [name, result, idle, want] of loginCases) {
    if (await testAsync(`sendTest names the server without its login or path: ${name} (#1009)`, () => inTmpCwd(async () => {
      setIdleSource(() => idle);
      if (result) setSender(() => Promise.resolve(result));
      for (const publicUrl of ['https://dash.example', '']) {
        const { outcome } = await sendTest(twoTopic({ ...LOGIN_SERVER, publicUrl }));
        assert.match(outcome, want);
        assert.doesNotMatch(outcome, /hunter2|bob|secret-path/);
      }
    }))) p++; else f++;
  }

  // A desk topic with no phone topic behind it is a misconfiguration, not a mode.
  if (await testAsync('sendTest still refuses when only the desk topic is set', () =>
    inTmpCwd(async () => {
      setIdleSource(() => 10);
      const { outcome } = await sendTest(twoTopic({ ntfyTopic: '' } as Partial<Config>));
      assert.match(outcome, /no NTFY_TOPIC set/);
    }))) p++; else f++;

  if (test('routine-failed is the fifth event, and only it passes a policy that selects only it', () => {
    assert.strictEqual(NOTIFY_EVENTS[4], 'routine-failed');
    const pol = policy({ events: { ...DEFAULT_NOTIFY.events, 'routine-failed': true } });
    assert.strictEqual(notifyGateOpen('routine-failed', pol, ctx()), true);
    assert.strictEqual(notifyGateOpen('question', pol, ctx()), false);
  })) p++; else f++;

  if (await testAsync('sendRoutineEvent: master off sends nothing, even with the event ticked', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: false, events: { 'routine-failed': true } } });
    assert.strictEqual(sendRoutineEvent(SCHED, conf()), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('sendRoutineEvent: an unticked routine-failed sends nothing while the other four are on', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { question: true, stop: true, permission: true, plan: true } } });
    assert.strictEqual(sendRoutineEvent(SCHED, conf()), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('sendRoutineEvent: no NTFY_TOPIC sends nothing', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'routine-failed': true } } });
    assert.strictEqual(sendRoutineEvent(SCHED, conf({ ntfyTopic: '' })), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  // Delete the three `false` overrides in sendRoutineEvent and this sends nothing: no remote-answer toggle, no auto mode, and a user at the keyboard.
  if (await testAsync('sendRoutineEvent is exempt from requireAfk, requireRemoteAnswer and requireAutoMode', () => inTmpCwd(async sent => {
    setSettings({
      idleSecs: 60,
      notify: { enabled: true, events: { 'routine-failed': true }, requireAfk: true, requireRemoteAnswer: true, requireAutoMode: true }
    });
    setIdleSource(() => 1);
    assert.strictEqual(sendRoutineEvent(SCHED, conf({ remoteAnswer: false })), true);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(
      { title: sent[0].title, body: sent[0].body, topic: sent[0].topic, tags: sent[0].tags },
      { title: 'nightly · 2 of 3 failed', body: 'exit 1', topic: 'test-topic', tags: 'warning' }
    );
  }))) p++; else f++;

  if (await testAsync('sendRoutineEvent: the click is publicUrl + /?view=routines&run=<id>, and empty without a publicUrl', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'routine-failed': true } } });
    sendRoutineEvent(SCHED, conf());
    sendRoutineEvent(SCHED, conf({ publicUrl: '' } as Partial<Config>));
    assert.strictEqual(sent[0].click, 'https://dash.example/?view=routines&run=run-1');
    assert.strictEqual(sent[1].click, '');
    assert.strictEqual(routineClickUrl(conf(), 'refused-mac-a b-1'), 'https://dash.example/?view=routines&run=refused-mac-a%20b-1');
  }))) p++; else f++;

  const USAGE = { kind: 'usage-limit' as const, title: '5-hour limit reached', body: 'Resets at 14:30.' };

  if (await testAsync('sendUsageEvent is exempt from requireAfk, requireRemoteAnswer and requireAutoMode', () => inTmpCwd(async sent => {
    setSettings({
      idleSecs: 60,
      notify: { enabled: true, events: { 'usage-limit': true }, requireAfk: true, requireRemoteAnswer: true, requireAutoMode: true }
    });
    setIdleSource(() => 1);
    assert.strictEqual(sendUsageEvent(USAGE, conf({ remoteAnswer: false })), true);
    assert.deepStrictEqual(
      { title: sent[0].title, body: sent[0].body, topic: sent[0].topic, tags: sent[0].tags, click: sent[0].click },
      { title: '5-hour limit reached', body: 'Resets at 14:30.', topic: 'test-topic', tags: 'no_entry', click: 'https://dash.example/?view=usage' }
    );
  }))) p++; else f++;

  if (await testAsync('sendUsageEvent: unticked, master off or no NTFY_TOPIC sends nothing', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'usage-limit': true } } });
    assert.strictEqual(sendUsageEvent({ ...USAGE, kind: 'usage-reset' }, conf()), false);
    assert.strictEqual(sendUsageEvent(USAGE, conf({ ntfyTopic: '' })), false);
    setSettings({ notify: { enabled: false } });
    assert.strictEqual(sendUsageEvent(USAGE, conf()), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('usageCanSend answers the same gate without sending', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'usage-limit': true }, requireAfk: true } });
    setIdleSource(() => 1);
    assert.strictEqual(usageCanSend('reached', conf()), true);
    assert.strictEqual(usageCanSend('reset', conf()), false);
    assert.strictEqual(usageCanSend('reached', conf({ ntfyTopic: '' })), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  const TICK = { title: 'proj · backlog tick blocked', body: '3/3 plans awaiting review — approve one to resume grooming' };

  if (await testAsync('sendTickCappedEvent is exempt from requireAfk, requireRemoteAnswer and requireAutoMode', () => inTmpCwd(async sent => {
    setSettings({
      idleSecs: 60,
      notify: { enabled: true, events: { 'tick-capped': true }, requireAfk: true, requireRemoteAnswer: true, requireAutoMode: true }
    });
    setIdleSource(() => 1);
    assert.strictEqual(tickCanSend(conf({ remoteAnswer: false })), true);
    assert.strictEqual(sendTickCappedEvent(TICK, conf({ remoteAnswer: false })), true);
    assert.deepStrictEqual(
      { title: sent[0].title, body: sent[0].body, topic: sent[0].topic, tags: sent[0].tags, click: sent[0].click },
      { ...TICK, topic: 'test-topic', tags: 'hourglass', click: 'https://dash.example/?view=routines' }
    );
  }))) p++; else f++;

  if (await testAsync('sendTickCappedEvent: unticked, master off or no NTFY_TOPIC sends nothing', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'usage-limit': true } } });
    assert.strictEqual(tickCanSend(conf()), false);
    assert.strictEqual(sendTickCappedEvent(TICK, conf()), false);
    setSettings({ notify: { events: { 'tick-capped': true } } });
    assert.strictEqual(sendTickCappedEvent(TICK, conf({ ntfyTopic: '' })), false);
    setSettings({ notify: { enabled: false } });
    assert.strictEqual(sendTickCappedEvent(TICK, conf()), false);
    assert.strictEqual(sent.length, 0);
  }))) p++; else f++;

  if (await testAsync('sendTickCappedEvent: the click is BACKLOG_BOARD_URL/ when set, else the Routines view, else none', () => inTmpCwd(async sent => {
    setSettings({ notify: { enabled: true, events: { 'tick-capped': true } } });
    sendTickCappedEvent(TICK, conf({ backlogBoardUrl: 'http://localhost:4300' } as Partial<Config>));
    assert.strictEqual(sent[0].click, 'http://localhost:4300/');
    assert.strictEqual(tickCappedClickUrl(conf()), 'https://dash.example/?view=routines');
    assert.strictEqual(tickCappedClickUrl(conf({ publicUrl: '' } as Partial<Config>)), '');
    assert.strictEqual(tickCappedClickUrl(conf({ publicUrl: '', backlogBoardUrl: 'http://board.example' } as Partial<Config>)), 'http://board.example/');
  }))) p++; else f++;

  if (test('usageClickUrl is publicUrl + /?view=usage, and empty without a publicUrl', () => {
    assert.strictEqual(usageClickUrl(conf()), 'https://dash.example/?view=usage');
    assert.strictEqual(usageClickUrl(conf({ publicUrl: '' } as Partial<Config>)), '');
  })) p++; else f++;

  if (await testAsync('sendRoutineEvent honours desk routing like a session push', () => inTmpCwd(async sent => {
    setSettings({ idleSecs: 60, notify: { enabled: true, events: { 'routine-failed': true } } });
    setIdleSource(() => 10);
    sendRoutineEvent(SCHED, twoTopic());
    await notifySettled();
    setIdleSource(() => 300);
    sendRoutineEvent(SCHED, twoTopic());
    await notifySettled();
    assert.strictEqual(sent[0].topic, 'desk-topic');
    assert.strictEqual(sent[0].click, 'http://localhost:4173/api/dismiss');
    assert.strictEqual(sent[1].topic, 'test-topic');
    assert.strictEqual(sent[1].click, 'https://dash.example/?view=routines&run=run-1');
  }))) p++; else f++;

  if (await testAsync('sendRoutineEvent never throws when the transport does', () => inTmpCwd(async () => {
    setSettings({ notify: { enabled: true, events: { 'routine-failed': true } } });
    setSender(() => { throw new Error('socket'); });
    await withErrorLines(async lines => {
      assert.strictEqual(sendRoutineEvent(SCHED, conf()), false);
      assert.deepStrictEqual(lines, ['[dashboard] push not delivered to https://ntfy.example: socket']);
    });
  }))) p++; else f++;

  if (test('ntfyHeaders: an ASCII title goes out as is', () => {
    const h = ntfyHeaders({ title: 'Claude Code', body: 'b', tags: 'bell', click: '' });
    assert.strictEqual(h.Title, 'Claude Code');
    assert.strictEqual(h.Tags, 'bell');
    assert.strictEqual(h.Click, undefined);
  })) p++; else f++;

  if (test('ntfyHeaders: a non-ASCII title is RFC 2047 encoded, so every byte on the wire is ASCII', () => {
    const title = 'nightly \u00b7 lost';
    const h = ntfyHeaders({ title, body: 'b', tags: 'x', click: 'https://h/?r=1' });
    assert.strictEqual(h.Title, '=?UTF-8?B?' + Buffer.from(title, 'utf8').toString('base64') + '?=');
    assert.ok(/^[\x20-\x7e]*$/.test(h.Title));
    assert.strictEqual(Buffer.from(h.Title.slice(10, -2), 'base64').toString('utf8'), title);
    assert.strictEqual(h.Click, 'https://h/?r=1');
  })) p++; else f++;

  /* ------------------------------------------------ http:// servers, and the line a lost push leaves (#856) */

  const ALL_ON = { notify: { enabled: true, events: { question: true, plan: true, permission: true, stop: true, 'routine-failed': true, 'usage-limit': true, 'tick-capped': true } } };
  const ok200 = (_req: http.IncomingMessage, res: http.ServerResponse): void => { res.writeHead(200); res.end('{"id":"x"}'); };

  if (await testAsync('an http:// NTFY_SERVER gets every real session push, and a delivered push prints nothing', () => withRealTransport(() =>
    withNtfy(ok200, (server, got) => withErrorLines(async lines => {
      setSettings(ALL_ON);
      for (const event of ['question', 'plan', 'permission', 'stop'] as const) {
        maybeSend(conf({ ntfyServer: server }), event, { sessionId: SID });
        await notifySettled();
      }
      assert.deepStrictEqual(got.map(r => `${r.method} ${r.url} ${r.body}`), [
        'POST /test-topic Question waiting', 'POST /test-topic Plan waiting for review', 'POST /test-topic Permission dialog open', 'POST /test-topic Task finished'
      ]);
      assert.deepStrictEqual(lines, []);
    }))))) p++; else f++;

  if (await testAsync('the scheme of NTFY_SERVER is case-insensitive', () => withRealTransport(() =>
    withNtfy(ok200, async (server, got) => {
      const { ok } = await sendTest(conf({ ntfyServer: server.replace('http:', 'HTTP:') }));
      assert.strictEqual(ok, true);
      assert.strictEqual(got.length, 1);
    })))) p++; else f++;

  if (await testAsync('an https:// NTFY_SERVER is spoken to over TLS, never downgraded to plain HTTP', () => withRealTransport(() =>
    withNtfy(ok200, async (server, got) => {
      const { ok, outcome } = await sendTest(conf({ ntfyServer: server.replace('http:', 'https:') }));
      assert.strictEqual(ok, false);
      assert.match(outcome, /^couldn't reach /);
      assert.strictEqual(got.length, 0);
    })))) p++; else f++;

  if (await testAsync('an NTFY_SERVER that is not http or https says which schemes work', () => withRealTransport(async () => {
    for (const server of ['ftp://ntfy.lan', 'ntfy.lan:8080']) {
      const { ok, outcome } = await sendTest(conf({ ntfyServer: server }));
      assert.strictEqual(ok, false);
      assert.strictEqual(outcome, `couldn't reach ${server}: NTFY_SERVER must start with http:// or https://`);
    }
  }))) p++; else f++;

  if (await testAsync('setRequest replaces the call for both schemes, and null goes back to choosing by the address', () => withRealTransport(() =>
    withNtfy(ok200, async (server, got) => {
      const seen: string[] = [];
      setRequest((url, options) => { seen.push(url.protocol); return http.request(new URL(url.pathname, server), options); });
      assert.strictEqual((await sendTest(conf({ ntfyServer: 'http://ntfy.example' }))).ok, true);
      assert.strictEqual((await sendTest(conf({ ntfyServer: 'https://ntfy.example' }))).ok, true);
      assert.deepStrictEqual(seen, ['http:', 'https:']);
      setRequest(null);
      assert.strictEqual((await sendTest(conf({ ntfyServer: server }))).ok, true);
      assert.strictEqual(seen.length, 2, 'the replaced call is gone');
      assert.strictEqual(got.length, 3);
    })))) p++; else f++;

  if (await testAsync('a real push to a server that is down leaves one line with the reason', () => withRealTransport(() => withErrorLines(async lines => {
    const server = await closedPort();
    setSettings(ALL_ON);
    maybeSend(conf({ ntfyServer: server }), 'stop', { sessionId: SID });
    await notifySettled();
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].startsWith(`[dashboard] push not delivered to ${server}: `), lines[0]);
    assert.match(lines[0], /ECONNREFUSED/);
  })))) p++; else f++;

  if (await testAsync('sendTest reports a server that is down to the page and prints nothing', () => withRealTransport(() => withErrorLines(async lines => {
    assert.strictEqual((await sendTest(conf({ ntfyServer: await closedPort() }))).ok, false);
    assert.deepStrictEqual(lines, []);
  })))) p++; else f++;

  // The server repeats the topic in its answer, and the address carries a login and a path: exact equality is what keeps all of them out of the line.
  // One case per send in notify.ts, because each used to drop the outcome by itself.
  const refusedSends: Array<[string, Partial<Config>, Partial<NotifyPolicy>, (c: Config) => void]> = [
    ['a session push', {}, {}, c => maybeSend(c, 'stop', { sessionId: SID })],
    ['a session push with a desk topic', { ntfyTopicDesk: 'desk-topic', localUrl: 'http://localhost:4173' }, {}, c => maybeSend(c, 'stop', { sessionId: SID })],
    ['a session push under requireAfk', {}, { requireAfk: true }, c => maybeSend(c, 'stop', { sessionId: SID })],
    ['sendRoutineEvent', {}, {}, c => { assert.strictEqual(sendRoutineEvent(SCHED, c), true); }],
    ['sendUsageEvent', {}, {}, c => { assert.strictEqual(sendUsageEvent(USAGE, c), true); }],
    ['sendTickCappedEvent', {}, {}, c => { assert.strictEqual(sendTickCappedEvent(TICK, c), true); }]
  ];
  for (const [name, over, pol, send] of refusedSends) {
    if (await testAsync(`a refused push leaves one line without topic, login, path or the server's answer: ${name}`, () => withRealTransport(() =>
      withNtfy((req, res) => { res.writeHead(403); res.end(`forbidden: ${req.url}`); }, (server, got) => withErrorLines(async lines => {
        setSettings({ idleSecs: 60, notify: { ...ALL_ON.notify, ...pol } });
        setIdleSource(() => 300);
        send(conf({ ntfyServer: `${server.replace('http://', 'http://user:pw@')}/base`, ...over }));
        await until(() => lines.length > 0);
        await notifySettled();
        assert.deepStrictEqual(got.map(r => r.url), ['/base/test-topic']);
        assert.deepStrictEqual(lines, [`[dashboard] push not delivered to ${server}: HTTP 403`]);
      }))))) p++; else f++;
  }

  // `URL` gives such an address no usable origin (or none at all), so the line falls back to the setting — still without a login or a path in it.
  if (await testAsync('the line names an NTFY_SERVER that has no origin, without its login or path', () => withRealTransport(() => withErrorLines(async lines => {
    setSettings(ALL_ON);
    const scheme = 'NTFY_SERVER must start with http:// or https://';
    const want: Array<[string, string]> = [
      ['ntfy.lan:8080', `ntfy.lan:8080: ${scheme}`],
      ['user:pw@ntfy.lan/base', `ntfy.lan: ${scheme}`],
      ['not a url', 'not a url: Invalid URL'],
      ['http://user:pw@ntfy.lan:99999/base', 'ntfy.lan:99999: Invalid URL']
    ];
    for (const [server] of want) {
      maybeSend(conf({ ntfyServer: server }), 'stop', { sessionId: SID });
      await notifySettled();
    }
    assert.deepStrictEqual(lines, want.map(([, line]) => `[dashboard] push not delivered to ${line}`));
  })))) p++; else f++;

  // An `@` after the first `/`, `?` or `#` can sit in a path or close a password that holds that character. The two cannot be told apart, so the line names
  // the setting and no part of the address.
  const noScheme = 'NTFY_SERVER must start with http:// or https://';
  const unnamed: Array<[string, string, string]> = [
    ['an @ in the path, no scheme', 'ntfy.lan:8080/hooks/a@secretpart', noScheme],
    ['an @ in the query, no scheme', 'ntfy.lan:8080?auth=a@secretpart', noScheme],
    ['an @ in the path of an address URL cannot parse', 'http://ntfy.lan:99999/hooks/a@secretpart', 'Invalid URL'],
    ['a login and an @ in the path', 'http://user:pw@ntfy.lan:99999/hooks/a@secretpart', 'Invalid URL'],
    ['a password with a /', 'http://user:p/w@host:99999', 'Invalid URL'],
    ['a password with a ?', 'http://user:p?w@host:99999', 'Invalid URL'],
    ['a password with a #', 'http://user:p#w@host:99999', 'Invalid URL'],
    ['a password with a backslash', 'http://user:p\\w@host:99999', 'Invalid URL'],
    ['a password with an @ and then a /, no scheme', 'user:p@s/w@ntfy.lan', noScheme],
    ['a password with a /, no scheme', 'user:p/w@ntfy.lan', noScheme],
    ['nothing before the path', '/hooks/secretpart', 'Invalid URL']
  ];
  const named: Array<[string, string, string]> = [
    ['a password with an @', 'http://user:p@w@ntfy.lan:99999/base', 'ntfy.lan:99999: Invalid URL'],
    ['a path after a backslash', 'http://ntfy.lan:99999\\hooks', 'http://ntfy.lan:99999: Invalid URL'],
    ['a path and no @', 'ntfy.lan:8080/hooks', `ntfy.lan:8080: ${noScheme}`]
  ];
  for (const [name, server, line] of [...unnamed.map(([n, s, why]): [string, string, string] => [n, s, `NTFY_SERVER: ${why}`]), ...named]) {
    if (await testAsync(`the line keeps the login and the path of an NTFY_SERVER without an origin out: ${name}`, () => withRealTransport(() =>
      withErrorLines(async lines => {
        setSettings(ALL_ON);
        maybeSend(conf({ ntfyServer: server }), 'stop', { sessionId: SID });
        await notifySettled();
        assert.deepStrictEqual(lines, [`[dashboard] push not delivered to ${line}`]);
      })))) p++; else f++;
  }

  // Node reports a name with several addresses, all refused (`localhost` as ::1 and 127.0.0.1), as an AggregateError whose message is empty.
  if (await testAsync('a connection error without a message is reported by its code', () => withRealTransport(async () => {
    setRequest((_url, options) => {
      const req = http.request('http://127.0.0.1:9', options);
      req.destroy(Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }));
      return req;
    });
    assert.strictEqual((await sendTest(conf({ ntfyServer: 'http://localhost:9' }))).outcome, "couldn't reach http://localhost:9: ECONNREFUSED");
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(f => process.exit(f > 0 ? 1 : 0));
