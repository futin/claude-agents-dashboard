/**
 * The Lookout hub routes mounted in the real route table (hub-widgets spec §4): catalog and data served by `lookout-widgets`, the POST action paths
 * answering 404 whatever the body under the cap (no actions are declared), an over-cap POST body answered 400 with the connection closed before the hub
 * is asked, a POST the write gate refuses never reaching the hub, and every path the hub declines falling through to the table unchanged.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { serveHub } from '../../server/api.js';
import { loadConfig } from '../../server/lib/config.js';
import { resetSettings } from '../../server/lib/settings.js';
import { patchAccount } from '../../server/lib/account-store.js';
import { refreshAllAccounts } from '../../server/lib/account-usage.js';
import { A, B, bed, settled } from '../account-bed.js';
import { request, testAsync, userRecord, withServer } from '../api-harness.js';
import type { HubHandler } from 'lookout-widgets';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

export async function run(): Promise<number> {
  console.log('\n=== hub routes (index.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('GET /api/hub/widgets serves contract 1 with sessions and git when usage is off', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/hub/widgets');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.contract, 1);
      assert.deepStrictEqual((reply.json?.widgets as { id: string }[]).map(w => w.id), ['sessions', 'git']);
    });
  }));

  check(await testAsync('GET /api/hub/widgets/git with no pins serves no rows and a parseable updatedAt', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/hub/widgets/git');
      assert.equal(reply.status, 200);
      assert.deepStrictEqual(reply.json?.rows, []);
      assert.ok(!Number.isNaN(Date.parse(String(reply.json?.updatedAt))));
    });
  }));

  check(await testAsync('GET /api/hub/widgets/sessions serves the one planted row with a parseable updatedAt', async () => {
    await withServer(ENV, async h => {
      h.plant('hub-1');
      const reply = await h.req('/api/hub/widgets/sessions');
      assert.equal(reply.status, 200);
      assert.ok(Array.isArray(reply.json?.rows));
      assert.equal((reply.json?.rows as unknown[]).length, 1);
      assert.ok(!Number.isNaN(Date.parse(String(reply.json?.updatedAt))));
    });
  }));

  check(await testAsync('an unknown widget and the switched-off usage widget are 404 with an error', async () => {
    await withServer(ENV, async h => {
      for (const p of ['/api/hub/widgets/nope', '/api/hub/widgets/usage']) {
        const reply = await h.req(p);
        assert.equal(reply.status, 404, p);
        assert.equal(typeof reply.json?.error, 'string', p);
      }
    });
  }));

  for (const [name, body] of [['a non-JSON body', 'not json'], ['an empty body', '']] as const) {
    check(await testAsync(`POST to an action path with ${name} is 404 and the server keeps answering`, async () => {
      await withServer(ENV, async h => {
        const reply = await h.req('/api/hub/widgets/sessions/actions/x', { method: 'POST', body });
        assert.equal(reply.status, 404);
        assert.equal((await h.req('/api/sessions')).status, 200);
      });
    }));
  }

  check(await testAsync('the usage tile serves the account it names, the default without one, and never another for a signed-out one', () => bed(async b => {
    void refreshAllAccounts();
    await settled(A, B);
    const usage = (query = '') => b.h.req(`/api/hub/widgets/usage${query}`);
    const percents = async (query = '') => ((await usage(query)).json?.bars as { percent: number }[]).map(x => x.percent);
    const options = async () => (await b.h.req('/api/hub/widgets/usage/params/account/options')).json?.options;
    const listed = [{ value: A, label: 'Account 1' }, { value: B, label: 'Account 2' }];
    assert.deepStrictEqual(await percents(), [10, 42]);
    assert.deepStrictEqual(await percents(`?account=${A}`), [10, 42]);
    assert.deepStrictEqual(await percents(`?account=${B}`), [1, 0]);
    assert.deepStrictEqual(await options(), listed);
    patchAccount(B, { name: 'Work' });
    listed[1]!.label = 'Work';
    assert.deepStrictEqual(await options(), listed, 'a rename is offered without a restart');
    b.signOut('.claude-b');
    const gone = await usage(`?account=${B}`);
    assert.deepStrictEqual([gone.status, gone.json], [500, { error: 'usage signed-out' }]);
    assert.deepStrictEqual(await options(), listed, 'an account without a login is still offered');
  })));

  check(await testAsync('the sessions tile serves the account it names, and names the account on each row without one', async () => {
    await withServer(ENV, async h => {
      const identity = (dir: string): string => path.join(h.home, dir, '.claude.json');
      const signIn = (dir: string, uuid: string): void => {
        fs.mkdirSync(path.dirname(identity(dir)), { recursive: true });
        fs.writeFileSync(identity(dir), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
      };
      const own = (id: string, uuid: string) => h.plant(id, [{ type: 'session-owner', accountUuid: uuid }, userRecord(`${id}-u1`, 'hello', '/x/alpha')]);
      const read = (query = '') => h.req(`/api/hub/widgets/sessions${query}`);
      const rows = async (query = '') => ((await read(query)).json?.rows as { id: string; subtitle: string }[]).sort((x, y) => x.id.localeCompare(y.id));
      const ids = async (query = '') => (await rows(query)).map(r => r.id);
      signIn('', A);
      own('acc-a', A);
      assert.deepStrictEqual(await ids(`?account=${A}`), ['acc-a'], 'the only account of this machine');
      signIn('.claude-b', B);
      own('acc-b', B);
      assert.deepStrictEqual((await rows()).map(r => [r.id, r.subtitle.split(' · ')[0]]), [['acc-a', 'Account 1'], ['acc-b', 'Account 2']]);
      assert.deepStrictEqual(await ids(`?account=${A}`), ['acc-a']);
      assert.deepStrictEqual(await ids(`?account=${B}`), ['acc-b']);
      const unlisted = await read('?account=cccccccc-3333-4333-8333-333333333333');
      assert.deepStrictEqual([unlisted.status, unlisted.json], [500, { error: 'unknown account' }]);
      fs.rmSync(identity('.claude-b'));
      assert.deepStrictEqual(await ids(`?account=${B}`), ['acc-b'], 'an account without a login here keeps its sessions');
    });
  }));

  check(await testAsync('POST with a body over the cap is 400 and closes the connection, like every other bad-body route, and the server keeps answering', async () => {
    await withServer(ENV, async h => {
      for (const p of ['/api/hub/widgets/sessions/actions/x', '/api/hub/other']) {
        const reply = await h.req(p, { method: 'POST', body: 'x'.repeat(64 * 1024 + 1) });
        assert.deepStrictEqual([reply.status, reply.headers.connection], [400, 'close'], p);
      }
      assert.equal((await h.req('/api/sessions')).status, 200);
    });
  }));

  // api-write-trust.test.ts sends this route a lan peer through the router, but today's hub answers every POST 404 either way, so only a counting
  // hub tells "refused first" from "asked".
  check(await testAsync('serveHub refuses a lan POST before the hub is asked, and asks it for a GET from the same peer', async () => {
    resetSettings();
    const asked: string[] = [];
    const hub = { handle: async (r: { method: string }) => { asked.push(r.method); return { status: 404, json: { error: 'none' } }; } } as unknown as HubHandler;
    const cfg = loadConfig({ envPath: '/nonexistent/.env' });
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      void serveHub(cfg, hub, u, req, res).catch(() => res.destroy());
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const lan = { 'X-Forwarded-For': '192.168.1.5' };
      const refused = await request(base, '/api/hub/widgets/sessions/actions/x', { method: 'POST', body: '{}', headers: lan });
      assert.equal(refused.status, 403);
      assert.deepStrictEqual(asked, [], 'the hub ran for a refused write');
      assert.equal((await request(base, '/api/hub/widgets/x', { headers: lan })).status, 404);
      assert.deepStrictEqual(asked, ['GET'], 'a read from the same peer is not gated');
    } finally {
      await new Promise<void>(r => srv.close(() => r()));
      resetSettings();
    }
  }));

  check(await testAsync('paths the hub declines reach the old table: /api/sessions, and /api/hub/other answers as /api/nonexistent does', async () => {
    await withServer(ENV, async h => {
      const sessions = await h.req('/api/sessions');
      assert.equal(sessions.status, 200);
      assert.ok(Array.isArray(sessions.json?.sessions));
      const other = await h.req('/api/hub/other');
      const none = await h.req('/api/nonexistent');
      assert.deepStrictEqual([other.status, other.headers['content-type']], [none.status, none.headers['content-type']]);
    });
  }));

  console.log(`\nhub routes: ${ok}/${total} passed`);
  return total - ok;
}
