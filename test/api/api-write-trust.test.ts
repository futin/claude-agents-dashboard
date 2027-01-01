/**
 * The write gate: loopback and (behind `trustTailnet`) tailnet peers write with no token; `ANSWER_TOKEN` is a pass from any address; anyone else is
 * refused, with a body that says whether a token would help. See docs/superpowers/specs/2026-10-16-tailnet-write-trust-design.md.
 *
 * The harness listens on 127.0.0.1, so every request here has a loopback socket. A remote peer is played the way a local proxy delivers one, with an
 * `X-Forwarded-For` the proxy would have appended. The one case a loopback harness cannot produce, a non-loopback socket, calls `refuseWrite` directly.
 */

import assert from 'node:assert';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';

import { refuseWrite, serveHealth, writeAccessFor } from '../../server/api.js';
import { loadConfig } from '../../server/lib/config.js';
import { resetSettings } from '../../server/lib/settings.js';
import type { ConnectionOrigin, WriteAccess } from '../../shared/types.js';
import { testAsync, withServer } from '../api-harness.js';
import { GATE_ONLY_WRITES, SESSION_WRITE_PATHS } from '../guards/write-paths.test.js';
import type { Harness, Reply } from '../api-harness.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
const TOKEN = 'tok-123';
const WITH_TOKEN = `${ENV}ANSWER_TOKEN=${TOKEN}\n`;
const LAN = { 'X-Forwarded-For': '192.168.1.5' };
const TAILNET = { 'X-Forwarded-For': '100.101.102.103' };

const READ_ONLY = 'read-only from this network';
const TUNNEL = { 'X-Forwarded-For': '203.0.113.7' };

const SID = '11111111-1111-4111-8111-111111111111';
/**
 * How the router reaches every handler that runs the write gate, keyed by the names `write-paths.test.ts` lists — so a handler that joins either list
 * fails the key check below until it gets a row here, and with it a test that it refuses an untrusted caller (#592).
 */
const GATED_ROUTES: Record<string, [method: string, path: string]> = {
  serveAccountDefault: ['POST', '/api/accounts/default'],
  serveAccountPatch: ['POST', '/api/accounts/nobody'],
  serveAccountRemove: ['POST', '/api/accounts/nobody/remove'],
  serveAccountSignIn: ['POST', '/api/accounts/sign-in'],
  serveAccountSignInCancel: ['POST', '/api/accounts/sign-in/cancel'],
  serveGitFetch: ['POST', '/api/git-fetch'],
  serveGitQuick: ['POST', '/api/git-quick'],
  serveHub: ['POST', '/api/hub/widgets/sessions/actions/x'],
  serveMessageWait: ['POST', '/api/messages/wait'],
  serveNotifyEvent: ['POST', '/api/notify/event'],
  serveNotifyTest: ['POST', '/api/notify/test'],
  serveOpenFolder: ['POST', '/api/open-folder'],
  servePermissionNotify: ['POST', '/api/permissions/notify'],
  servePinsOrder: ['POST', '/api/pins/order'],
  servePinsWrite: ['POST', '/api/pins'],
  servePlanWait: ['POST', '/api/plans/wait'],
  serveProposalHide: ['POST', `/api/sessions/${SID}/proposals/task_1a2b3c4d/hide`],
  serveProposalStart: ['POST', `/api/sessions/${SID}/proposals/task_1a2b3c4d/start`],
  serveQuestionWait: ['POST', '/api/questions/wait'],
  serveRemoteAnswerToggle: ['POST', '/api/remote-answer'],
  serveRoutineCreate: ['POST', '/api/routines'],
  serveRoutineDelete: ['DELETE', '/api/routines/nightly'],
  serveRoutinePatch: ['PATCH', '/api/routines/nightly'],
  serveRoutineReconcile: ['POST', '/api/routines/reconcile'],
  serveRoutineReveal: ['POST', '/api/routines/reveal'],
  serveRoutineRun: ['POST', '/api/routines/nightly/run'],
  serveRoutineStop: ['POST', '/api/routines/nightly/stop'],
  serveRoutineWrite: ['PUT', '/api/routines/nightly'],
  serveSessionAnswer: ['POST', `/api/sessions/${SID}/answer`],
  serveSessionMessageAnswer: ['POST', `/api/sessions/${SID}/message-answer`],
  serveSessionPlanAnswer: ['POST', `/api/sessions/${SID}/plan-answer`],
  serveSessionStop: ['POST', `/api/sessions/${SID}/stop`],
  serveSettingsWrite: ['POST', '/api/settings'],
  serveSpawn: ['POST', '/api/spawn'],
  serveSpawnStop: ['POST', `/api/spawn/${SID}/stop`],
  serveTranscribe: ['POST', '/api/transcribe'],
};

function write(h: Harness, headers: Record<string, string> = {}): Promise<Reply> {
  return h.req('/api/remote-answer', { method: 'POST', body: JSON.stringify({ enabled: true }), headers });
}

function setTrust(h: Harness, on: boolean, headers: Record<string, string> = {}): Promise<Reply> {
  return h.req('/api/settings', { method: 'POST', body: JSON.stringify({ trustTailnet: on }), headers });
}

/** A fresh settings cache per server: the harness runs in this process, so the cache would otherwise leak across modules. */
async function serve(env: string, fn: (h: Harness) => Promise<void>): Promise<void> {
  resetSettings();
  try { await withServer(env, fn); } finally { resetSettings(); }
}

/** Run `fn` as if this machine held exactly one non-loopback address. `origin.ts` reads the interfaces per request, so the swap is seen at once. */
async function withInterface(address: string, netmask: string, prefix: number, fn: () => void | Promise<void>): Promise<void> {
  const real = os.networkInterfaces;
  os.networkInterfaces = () => ({ if0: [{ address, netmask, cidr: `${address}/${prefix}`, family: 'IPv4', mac: '00:00:00:00:00:00', internal: false }] });
  try { await fn(); } finally { os.networkInterfaces = real; }
}

/** A request on a non-loopback socket, which the harness cannot open, with a response that records what was sent. */
function direct(remoteAddress: string, localAddress: string | undefined, headers: Record<string, string> = {}):
{ req: IncomingMessage; res: ServerResponse; sent: () => { status: number; json: Record<string, unknown> } } {
  let status = 0, body = '';
  const res = {
    writeHead(code: number) { status = code; return this; },
    end(chunk?: string) { body = chunk ?? ''; return this; }
  } as unknown as ServerResponse;
  const req = { method: 'POST', url: '/api/remote-answer', socket: { remoteAddress, localAddress }, headers } as unknown as IncomingMessage;
  return { req, res, sent: () => ({ status, json: body ? JSON.parse(body) : {} }) };
}

export async function run(): Promise<number> {
  console.log('\n=== write gate: loopback, tailnet, token ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('local with no token set writes', () => serve(ENV, async h => {
    assert.equal((await write(h)).status, 200);
  })));

  check(await testAsync('local with a token set writes without sending it', () => serve(WITH_TOKEN, async h => {
    assert.equal((await write(h)).status, 200);
  })));

  check(await testAsync('tailnet with the switch on (default) and no token set writes', () => serve(ENV, async h => {
    assert.equal((await write(h, TAILNET)).status, 200);
  })));

  check(await testAsync('tailnet with the switch off: bad token without a bearer, 200 with the right one', () => serve(WITH_TOKEN, async h => {
    assert.equal((await setTrust(h, false)).status, 200);
    const refused = await write(h, TAILNET);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.error, 'bad token');
    assert.equal((await write(h, { ...TAILNET, Authorization: `Bearer ${TOKEN}` })).status, 200);
  })));

  check(await testAsync('tailnet with the switch off and no token set is read-only', () => serve(ENV, async h => {
    assert.equal((await setTrust(h, false)).status, 200);
    const refused = await write(h, TAILNET);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.error, READ_ONLY);
  })));

  check(await testAsync('lan with a token set: the right bearer writes, a wrong or missing one is bad token', () => serve(WITH_TOKEN, async h => {
    assert.equal((await write(h, { ...LAN, Authorization: `Bearer ${TOKEN}` })).status, 200);
    for (const headers of [{ ...LAN, Authorization: 'Bearer wrong' }, LAN]) {
      const refused = await write(h, headers);
      assert.equal(refused.status, 403);
      assert.equal(refused.json?.error, 'bad token');
    }
  })));

  check(await testAsync('lan with no token set is read-only (the behaviour change)', () => serve(ENV, async h => {
    const refused = await write(h, LAN);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.error, READ_ONLY);
  })));

  check(await testAsync('POST /api/settings from lan with no token set is refused and changes nothing', () => serve(ENV, async h => {
    const refused = await setTrust(h, false, LAN);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.error, READ_ONLY);
    assert.equal((await h.req('/api/settings')).json?.trustTailnet, true);
  })));

  check(await testAsync('a tailnet device that turns the switch off is refused from its next write on', () => serve(ENV, async h => {
    assert.equal((await setTrust(h, false, TAILNET)).status, 200, 'the request that turns it off was allowed when it arrived');
    const refused = await write(h, TAILNET);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.error, READ_ONLY);
    assert.equal((await setTrust(h, true)).status, 200, 'this machine can always turn it back on');
    assert.equal((await write(h, TAILNET)).status, 200);
  })));

  check(await testAsync('GET /api/health reports writeAccess and tokenRequired for the calling peer', async () => {
    const health = async (h: Harness, headers: Record<string, string> = {}): Promise<unknown> => {
      const j = (await h.req('/api/health', { headers })).json as Record<string, unknown>;
      return [j.writeAccess, j.tokenRequired, j.origin];
    };
    await serve(WITH_TOKEN, async h => {
      assert.deepStrictEqual(await health(h), ['open', false, 'local']);
      assert.deepStrictEqual(await health(h, TAILNET), ['open', false, 'tailnet']);
      assert.deepStrictEqual(await health(h, LAN), ['token', true, 'lan']);
      assert.deepStrictEqual(await health(h, { ...LAN, Authorization: `Bearer ${TOKEN}` }), ['token', true, 'lan'], 'health never checks the bearer');
      assert.equal((await setTrust(h, false)).status, 200);
      assert.deepStrictEqual(await health(h, TAILNET), ['token', true, 'tailnet']);
    });
    await serve(ENV, async h => {
      assert.deepStrictEqual(await health(h, TAILNET), ['open', false, 'tailnet']);
      assert.deepStrictEqual(await health(h, LAN), ['none', false, 'lan']);
    });
  }));

  check(await testAsync('a non-loopback socket ignores a forged tailnet X-Forwarded-For', async () => {
    resetSettings();
    const { req, res, sent } = direct('192.168.1.5', undefined, { 'x-forwarded-for': '100.101.102.103' });
    assert.equal(refuseWrite(loadConfig({ envPath: '/nonexistent/.env' }), req, res), true);
    assert.deepStrictEqual(sent(), { status: 403, json: { error: READ_ONLY } });
  }));

  check(await testAsync('a direct CGNAT peer on a non-/32 interface is read-only; on this machine\'s Tailscale address it writes (#804)', async () => {
    resetSettings();
    const cfg = { ...loadConfig({ envPath: '/nonexistent/.env' }), answerToken: '' };
    await withInterface('100.70.0.9', '255.255.0.0', 16, () => {
      const { req, res, sent } = direct('100.70.1.2', '100.70.0.9');
      assert.equal(refuseWrite(cfg, req, res), true);
      assert.deepStrictEqual(sent(), { status: 403, json: { error: READ_ONLY } });
    });
    await withInterface('100.100.5.5', '255.255.255.255', 32, () => {
      const { req, res } = direct('100.101.1.2', '::ffff:100.100.5.5');
      assert.equal(refuseWrite(cfg, req, res), false);
    });
  }));

  check(await testAsync('GET /api/health gives a direct CGNAT peer the same verdict as the gate (#804)', async () => {
    resetSettings();
    const cfg = { ...loadConfig({ envPath: '/nonexistent/.env' }), answerToken: '' };
    const health = async (peer: string, local: string): Promise<unknown> => {
      const { req, res, sent } = direct(peer, local);
      await serveHealth(cfg, res, req);
      return [sent().json.origin, sent().json.writeAccess];
    };
    await withInterface('100.70.0.9', '255.255.0.0', 16, async () => {
      assert.deepStrictEqual(await health('100.70.1.2', '100.70.0.9'), ['unknown', 'none']);
    });
    await withInterface('100.100.5.5', '255.255.255.255', 32, async () => {
      assert.deepStrictEqual(await health('100.101.1.2', '100.100.5.5'), ['tailnet', 'open']);
    });
  }));

  check(await testAsync('writeAccessFor follows the rule table; unknown behaves as lan', async () => {
    const rows: [ConnectionOrigin, boolean, boolean, WriteAccess][] = [
      ['local', false, false, 'open'], ['local', true, true, 'open'],
      ['tailnet', true, false, 'open'], ['tailnet', true, true, 'open'],
      ['tailnet', false, true, 'token'], ['tailnet', false, false, 'none'],
      ['lan', true, true, 'token'], ['lan', true, false, 'none'],
      ['unknown', true, true, 'token'], ['unknown', true, false, 'none']
    ];
    for (const [peer, trust, tokenSet, want] of rows) {
      assert.equal(writeAccessFor(peer, trust, tokenSet), want, `${peer} trust=${trust} token=${tokenSet}`);
    }
  }));

  check(await testAsync('every gated handler has a route row here: the keys are exactly write-paths.test.ts\'s two lists', async () => {
    assert.deepStrictEqual(Object.keys(GATED_ROUTES).sort(), [...SESSION_WRITE_PATHS, ...GATE_ONLY_WRITES].sort());
  }));

  // A wrong answer here names the route, so a gate that went missing from one handler reads as that handler, not as "the suite".
  check(await testAsync('every gated route refuses a lan peer (read-only) and a tunnel caller with a bad token (bad token)', async () => {
    const callers: Array<[string, string, Record<string, string>, string]> = [
      ['lan peer', ENV, LAN, READ_ONLY],
      ['tunnel caller, bad token', WITH_TOKEN, { ...TUNNEL, Authorization: 'Bearer wrong' }, 'bad token'],
    ];
    for (const [who, env, headers, error] of callers) {
      await serve(env, async h => {
        for (const [name, [method, pathname]] of Object.entries(GATED_ROUTES)) {
          // Bodiless: the gate answers before any body is read, and a DELETE whose body the server never drains leaves the harness's kept-alive
          // socket unusable, so the next request on it hangs up.
          const reply = await h.req(pathname, { method, headers });
          assert.equal(reply.status, 403, `${name} (${method} ${pathname}) from a ${who} answered ${reply.status} ${reply.raw}`);
          assert.equal(reply.json?.error, error, `${name} from a ${who}`);
        }
      });
    }
  }));

  console.log(`\nwrite gate: ${ok}/${total} passed`);
  return total - ok;
}
