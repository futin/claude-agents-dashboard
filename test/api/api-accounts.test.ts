/** The `/api/accounts` routes: what they answer, what they refuse, and that no folder path or e-mail address leaves the machine through them. */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cancelSignIn, resetSignIn, setSignInDeps, signInState, type SignInChild } from '../../server/lib/account-login.js';
import { accountStateDir } from '../../server/lib/account-state.js';
import { LEDGER_FILE } from '../../server/lib/usage-ledger.js';
import type { AccountsResponse, AccountTokensResponse } from '../../shared/types.js';
import { A, B, bed, settled, until, type Bed } from '../account-bed.js';
import { testAsync, type Reply } from '../api-harness.js';

const C = 'cccccccc-3333-4333-8333-333333333333';

const post = (b: Bed, at: string, body?: unknown): Promise<Reply> =>
  b.h.req(at, { method: 'POST', body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
const list = async (b: Bed): Promise<AccountsResponse> => (await b.h.req('/api/accounts')).json as unknown as AccountsResponse;

/** What must never be in an answer: a folder, or any of the fixture's addresses. */
function assertPrivate(b: Bed, r: Reply): void {
  assert.ok(!r.raw.includes(b.h.home), `a path left: ${r.raw}`);
  assert.ok(!r.raw.includes('@'), `an address left: ${r.raw}`);
}

/**
 * The bed with a `claude` that only signs the folder it is given out, named by its absolute path in `CLAUDE_BIN`. Removing runs `claude auth logout`: with the
 * real program or the real home a mistake here would sign the user out, so both are checked before any case can ask for a removal.
 */
async function removalBed(fn: (b: Bed, calls: () => string[]) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-fake-claude-'));
  const program = path.join(dir, 'claude');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho '{}' > "\${CLAUDE_CONFIG_DIR:?}/.claude.json"\n`, { mode: 0o755 });
  const saved = process.env.CLAUDE_BIN; // it beats the bed's file
  delete process.env.CLAUDE_BIN;
  try {
    await bed(async b => {
      assert.ok(b.h.home.startsWith(path.join(os.tmpdir(), 'cad-api-')), `not a temporary home: ${b.h.home}`);
      assert.equal(os.homedir(), b.h.home);
      assert.equal(b.h.cfg.claudeBin, program);
      await fn(b, () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []));
    }, { env: `SHOW_USAGE=true\nSKIP_PROC_SCAN=true\nCLAUDE_BIN=${program}\n` });
  } finally {
    if (saved !== undefined) process.env.CLAUDE_BIN = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A `claude auth login` that waits until it is stopped, or one that cannot be started. */
function fakeLogin(starts = true): { dirs: (string | undefined)[]; cmds: string[] } {
  const dirs: (string | undefined)[] = [];
  const cmds: string[] = [];
  resetSignIn();
  setSignInDeps({
    spawner: (cmd, _args, o) => {
      cmds.push(cmd);
      dirs.push(o.env.CLAUDE_CONFIG_DIR);
      const child = new EventEmitter() as EventEmitter & SignInChild;
      child.kill = () => { setImmediate(() => child.emit('exit', null)); return true; };
      process.nextTick(() => { if (starts) child.emit('spawn'); else child.emit('error', new Error('spawn claude ENOENT')); });
      return child;
    },
    pollMs: 5, settleMs: 20, stopMs: 20
  });
  return { dirs, cmds };
}

export async function run(): Promise<number> {
  console.log('\n=== api: accounts ===\n');
  let p = 0, f = 0;

  if (await testAsync('GET lists every account with its limits, the default and the machine', () => bed(async b => {
    await settled(A, B);
    const r = await b.h.req('/api/accounts');
    assert.equal(r.status, 200);
    assertPrivate(b, r);
    const body = r.json as unknown as AccountsResponse;
    assert.deepEqual(body.accounts.map(a => [a.accountUuid, a.number, a.name, a.badge, a.color, a.nameSet, a.badgeSet, a.signedIn]), [
      [A, 1, 'Account 1', '1', 'a1', false, false, true], [B, 2, 'Account 2', '2', 'a2', false, false, true]
    ]);
    assert.deepEqual(body.accounts.map(a => a.usage?.sevenDay.utilization), [42, 0]);
    assert.deepEqual(body.accounts.map(a => a.usageStatus), ['ok', 'ok']);
    assert.ok(body.accounts.every(a => typeof a.readAtMs === 'number'));
    assert.equal(body.defaultAccountUuid, A);
    assert.deepEqual([body.editable, body.usageShown], [true, true]);
    assert.equal(body.machine, os.hostname().replace(/\.local$/, ''));
    assert.equal(body.mac, process.platform === 'darwin');
    assert.equal(body.signIn, null);
  }))) p++; else f++;

  if (await testAsync('GET names the plan, and the files a login folder keeps for itself without linking anything', () => bed(async b => {
    fs.writeFileSync(path.join(b.h.home, '.claude', 'CLAUDE.md'), 'main');
    fs.writeFileSync(path.join(b.h.home, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(b.folderB, 'CLAUDE.md'), 'own');
    fs.writeFileSync(path.join(b.folderB, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: B, fullName: 'Ben', emailAddress: 'Ben@example.com', userRateLimitTier: 'default_claude_max_20x' } }));
    const { accounts } = await list(b);
    assert.deepEqual(accounts.map(a => a.ownItems), [[], ['CLAUDE.md']]);
    assert.deepEqual(accounts.map(a => a.plan), [null, 'Max 20×']);
    assert.ok(!fs.existsSync(path.join(b.folderB, 'settings.json')), 'a read makes no links');
  }))) p++; else f++;

  if (await testAsync('GET lists an account whose login is gone as not signed in', () => bed(async b => {
    await list(b);
    b.signOut('.claude-b');
    const account = (await list(b)).accounts[1]!;
    assert.deepEqual([account.signedIn, account.usage, account.usageStatus, account.plan, account.ownItems], [false, null, 'signed-out', null, []]);
  }))) p++; else f++;

  if (await testAsync('GET says when the names cannot be edited: an accounts.json that does not parse', () => bed(async b => {
    await list(b);
    fs.writeFileSync(path.join(b.h.home, '.claude', 'dashboard', 'accounts.json'), '{');
    const body = await list(b);
    assert.deepEqual([body.editable, body.accounts.map(a => a.name)], [false, ['Account 1', 'Account 2']]);
  }))) p++; else f++;

  if (await testAsync('with SHOW_USAGE off nothing about limits is read or answered', () => bed(async b => {
    let asked = 0;
    b.tokens[A] = b.tokens[B] = { get state() { asked++; return 'expired' as const; } } as never;
    const { accounts, usageShown } = await list(b);
    assert.deepEqual(accounts.map(a => [a.usage, a.readAtMs, a.usageStatus]), [[null, null, 'unavailable'], [null, null, 'unavailable']]);
    assert.equal(usageShown, false);
    assert.equal(asked, 0);
  }, { env: 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n' }))) p++; else f++;

  if (await testAsync('no account: an empty list and no default', () => bed(async b => {
    const r = await b.h.req('/api/accounts');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json!.accounts, r.json!.defaultAccountUuid], [[], null]);
  }, { accounts: 0 }))) p++; else f++;

  if (await testAsync('POST /:uuid edits, answers the new list, and says why not', () => bed(async b => {
    const ok = await post(b, `/api/accounts/${B}`, { name: 'Work', badge: 'W', color: 'a5' });
    assert.equal(ok.status, 200);
    assertPrivate(b, ok);
    const body = ok.json as unknown as AccountsResponse;
    assert.deepEqual([body.accounts[1]!.name, body.accounts[1]!.badge, body.accounts[1]!.color], ['Work', 'W', 'a5']);
    for (const [at, patch, error] of [
      [A, { name: 'work' }, 'name is taken'], [A, { badge: 'abc' }, 'badge must be 1 or 2 characters'], [A, { color: 'red' }, 'unknown colour'],
      ['nobody', { name: 'x' }, 'unknown account']
    ] as const) {
      const r = await post(b, `/api/accounts/${at}`, patch);
      assert.deepEqual([r.status, r.json], [400, { error }]);
    }
    for (const bad of ['{not json', '[]', 'null', '"x"']) assert.equal((await post(b, `/api/accounts/${A}`, bad)).status, 400, bad);
    assert.equal((await list(b)).accounts[0]!.name, 'Account 1');
  }))) p++; else f++;

  if (await testAsync('a name and a badge are each said to be set on their own', () => bed(async b => {
    const set = async (patch: object): Promise<boolean[]> => {
      const { accounts } = (await post(b, `/api/accounts/${B}`, patch)).json as unknown as AccountsResponse;
      return [accounts[1]!.nameSet, accounts[1]!.badgeSet];
    };
    assert.deepEqual(await set({ name: 'Work' }), [true, false]);
    assert.deepEqual(await set({ name: null, badge: 'W' }), [false, true]);
  }))) p++; else f++;

  if (await testAsync('POST /default changes the default, and refuses an account that cannot be one', () => bed(async b => {
    const ok = await post(b, '/api/accounts/default', { accountUuid: B });
    assert.deepEqual([ok.status, ok.json!.defaultAccountUuid, ok.json!.mainAccountUuid], [200, B, A]);
    assertPrivate(b, ok);
    assert.equal((await post(b, '/api/accounts/default', {})).status, 400);
    assert.deepEqual((await post(b, '/api/accounts/default', { accountUuid: 'nobody' })).json, { error: 'unknown account' });
    b.signOut('.claude-b');
    const gone = await post(b, '/api/accounts/default', { accountUuid: B });
    assert.deepEqual([gone.status, gone.json], [409, { error: 'account is not signed in' }]);
  }))) p++; else f++;

  if (await testAsync('POST /sign-in and /cancel: one at a time, reported by GET, no path in any answer', () => bed(async b => {
    const { dirs } = fakeLogin();
    try {
      const open = await post(b, '/api/accounts/sign-in', {});
      assert.equal(open.status, 200);
      assert.deepEqual(open.json!.signIn, { accountUuid: null, state: 'waiting', name: null });
      assertPrivate(b, open);
      assert.deepEqual(dirs, [path.join(b.h.home, '.claude-account2')]);
      assert.deepEqual((await list(b)).signIn?.state, 'waiting');
      const second = await post(b, '/api/accounts/sign-in', { accountUuid: B });
      assert.deepEqual([second.status, second.json], [409, { error: 'a sign-in is already open' }]);
      const stop = await post(b, '/api/accounts/sign-in/cancel');
      assert.deepEqual([stop.status, (stop.json as unknown as AccountsResponse).signIn?.state], [200, 'unfinished']);
      assert.ok(!fs.existsSync(path.join(b.h.home, '.claude-account2')));
      assert.equal((await list(b)).signIn?.state, 'unfinished', 'the result stays');
      assert.equal((await post(b, '/api/accounts/sign-in/cancel')).status, 200, 'cancelling nothing is not an error');
      assert.equal((await post(b, '/api/accounts/sign-in', { accountUuid: 'nobody' })).status, 409);
      for (const bad of ['{not json', '[]', '{"accountUuid":5}']) assert.equal((await post(b, '/api/accounts/sign-in', bad)).status, 400, bad);
      assert.equal(dirs.length, 1);
    } finally {
      await cancelSignIn();
      setSignInDeps(null);
      resetSignIn();
    }
  }))) p++; else f++;

  for (const shown of [true, false]) {
    if (await testAsync(`a login that came back is ${shown ? 'read at once' : 'not read'} with SHOW_USAGE=${shown}`, () => bed(async b => {
      const { dirs } = fakeLogin();
      try {
        let asked = 0;
        Object.defineProperty(b.tokens, C, { get: () => { asked++; return { state: 'expired' }; } });
        await post(b, '/api/accounts/sign-in', {});
        fs.writeFileSync(path.join(dirs[0]!, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: C, fullName: 'Cy', emailAddress: 'cy@example.com' } }));
        await until('the sign-in ends', () => signInState()?.state === 'done');
        // Nothing has asked for the list since, so only the sign-in itself can have read the limits.
        if (shown) await until('the new login is read', () => asked > 0);
        else await new Promise(r => setTimeout(r, 50));
        assert.equal(asked > 0, shown);
        assert.equal((await list(b)).accounts[2]!.accountUuid, C);
      } finally {
        await cancelSignIn();
        setSignInDeps(null);
        resetSignIn();
      }
    }, { env: `SHOW_USAGE=${shown}\nSKIP_PROC_SCAN=true\n` }))) p++; else f++;
  }

  if (await testAsync('POST /sign-in when Claude cannot be started: a 409 at once, and no sign-in in the list', () => bed(async b => {
    fakeLogin(false);
    try {
      const r = await post(b, '/api/accounts/sign-in', {});
      assert.deepEqual([r.status, r.json], [409, { error: 'claude could not be started' }]);
      assert.equal((await list(b)).signIn, null);
    } finally {
      await cancelSignIn();
      setSignInDeps(null);
      resetSignIn();
    }
  }))) p++; else f++;

  for (const [bin, want] of [['/opt/claude', '/opt/claude'], ['', 'claude']] as const) {
    if (await testAsync(`POST /sign-in starts ${want} with CLAUDE_BIN=${bin}, whatever the body says`, async () => {
      const saved = process.env.CLAUDE_BIN; // it beats the bed's file
      delete process.env.CLAUDE_BIN;
      try {
        await bed(async b => {
          const { cmds } = fakeLogin();
          try {
            for (const body of [{}, { command: '/bin/other' }]) {
              assert.equal((await post(b, '/api/accounts/sign-in', body)).status, 200);
              await cancelSignIn();
            }
            assert.deepEqual(cmds, [want, want]);
          } finally {
            await cancelSignIn();
            setSignInDeps(null);
            resetSignIn();
          }
        }, { env: `SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nCLAUDE_BIN=${bin}\n` });
      } finally {
        if (saved !== undefined) process.env.CLAUDE_BIN = saved;
      }
    })) p++; else f++;
  }

  if (await testAsync('GET says which account can be removed, and that none has been', () => removalBed(async b => {
    const body = await list(b);
    assert.deepEqual(body.accounts.map(a => [a.accountUuid, a.removable]), [[A, false], [B, true]]);
    assert.deepEqual(body.removed, []);
  }))) p++; else f++;

  if (await testAsync('POST /:uuid/remove signs the account out and answers the list without it', () => removalBed(async (b, calls) => {
    await settled(A, B);
    await post(b, `/api/accounts/${B}`, { name: 'Work', badge: 'W', color: 'a5' });
    const r = await post(b, `/api/accounts/${B}/remove`, {});
    assert.equal(r.status, 200, r.raw);
    assertPrivate(b, r);
    const body = r.json as unknown as AccountsResponse;
    assert.deepEqual(body.accounts.map(a => a.accountUuid), [A]);
    assert.deepEqual(body.removed, [{ accountUuid: B, name: 'Work', badge: 'W', color: 'a5' }]);
    assert.deepEqual(calls(), ['auth logout']);
    assert.deepEqual(await list(b), body);
  }))) p++; else f++;

  if (await testAsync('removing the default account leaves the main one the default', () => removalBed(async b => {
    assert.equal((await post(b, '/api/accounts/default', { accountUuid: B })).status, 200);
    const r = await post(b, `/api/accounts/${B}/remove`, {});
    assert.deepEqual([r.status, r.json!.defaultAccountUuid], [200, A]);
  }))) p++; else f++;

  if (await testAsync('POST /remove refuses with a 409 and the reason, signing nobody out', () => removalBed(async (b, calls) => {
    for (const [at, error] of [
      [A, 'the main account cannot be removed'], ['nobody', 'unknown account'], ['default', 'unknown account'], ['remove', 'unknown account'],
      ['sign-in', 'unknown account']
    ] as const) {
      const r = await post(b, `/api/accounts/${at}/remove`, {});
      assert.deepEqual([r.status, r.json], [409, { error }], at);
    }
    for (const bad of ['{not json', '[]', 'null', '"x"', undefined]) {
      const r = await post(b, `/api/accounts/${B}/remove`, bad);
      assert.deepEqual([r.status, r.json], [400, { error: 'expected {}' }], String(bad));
    }
    const outside = await b.h.req(`/api/accounts/${B}/remove`, { method: 'POST', body: '{}', headers: { 'X-Forwarded-For': '203.0.113.7' } });
    assert.equal(outside.status, 403);
    assert.deepEqual(calls(), []);
    assert.deepEqual((await list(b)).accounts.map(a => a.accountUuid), [A, B]);
  }))) p++; else f++;

  if (await testAsync('a removed account cannot be renamed, and its tokens are still counted', () => removalBed(async b => {
    await list(b);
    const state = accountStateDir(B);
    fs.mkdirSync(state, { recursive: true });
    const tick = { t: Date.now() - 3_600_000, prevT: Date.now() - 3_660_000, tok: { 'claude-opus-5': { in: 0, out: 500, cc: 0, cr: 0 } } };
    fs.writeFileSync(path.join(state, LEDGER_FILE), JSON.stringify(tick) + '\n');
    assert.equal((await post(b, `/api/accounts/${B}/remove`, {})).status, 200);
    const rename = await post(b, `/api/accounts/${B}`, { name: 'x' });
    assert.deepEqual([rename.status, rename.json], [400, { error: 'unknown account' }]);
    const tokens = (await b.h.req('/api/usage/accounts')).json as unknown as AccountTokensResponse;
    assert.deepEqual(tokens.accounts, [{ accountUuid: A, tokens: 0 }, { accountUuid: B, tokens: 500 }]);
  }))) p++; else f++;

  if (await testAsync('only POST writes, and an undecodable id is a 400', () => bed(async b => {
    for (const at of [`/api/accounts/${A}`, '/api/accounts/default', '/api/accounts/sign-in', '/api/accounts/sign-in/cancel', `/api/accounts/${B}/remove`]) {
      assert.equal((await b.h.req(at)).status, 405, at);
    }
    assert.equal((await post(b, '/api/accounts/%ZZ', {})).status, 400);
    assert.equal((await post(b, '/api/accounts/%ZZ/remove', {})).status, 400);
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(n => process.exit(n > 0 ? 1 : 0));
