/**
 * `server/lib/account-remove.ts` — removing an account signs its folders out first, checks that the login is gone, and only then marks it. Every case runs a
 * fake `claude` by absolute path in a temporary home: the real one would sign the user out.
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordLaunch } from '../../server/lib/account-launches.js';
import { cancelSignIn, holdLogins, resetSignIn, setSignInDeps, startSignIn, type SignInChild } from '../../server/lib/account-login.js';
import { machineAccounts } from '../../server/lib/account-of.js';
import { removable, removeAccount, runningOn, setRemoveDeps } from '../../server/lib/account-remove.js';
import { patchAccount, setDefaultAccount } from '../../server/lib/account-store.js';
import { resetArchivedCache } from '../../server/lib/archived.js';
import type { ProcProbe } from '../../server/lib/scan.js';
import { autoRenew, autoRenewGate, resetAutoRenew, runTokenRefresh, type RefreshOutcome, type SpawnResult } from '../../server/lib/token-refresh.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { testAsync } from '../api-harness.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const API_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_API_BASE_URL'];

type Result = Awaited<ReturnType<typeof removeAccount>>;
const OK: Result = { ok: true };
const no = (error: string): Result => ({ ok: false, error });
const MAIN = no('the main account cannot be removed');
const OPEN = no('a sign-in is already open');
const REMOVING = no('an account is being removed');
const RENEWING = no('the login of Account 2 is being renewed. Try again in a minute.');
const STILL_IN = no('Account 2 could not be signed out. Try again.');
const NOT_STARTED = no('Account 2 could not be signed out: claude could not be started.');
const READ_ONLY = no('accounts cannot be edited here');

/** What the fake does after it wrote its call down. `${CLAUDE_CONFIG_DIR:?}` ends the script rather than write to `/`. */
const SIGNS_OUT = 'echo \'{}\' > "${CLAUDE_CONFIG_DIR:?}/.claude.json"';

interface Call { args: string; dir: string; cwd: string; api: string }

interface Bed {
  home: string; at(name: string): string; login(dir: string, uuid: string): void;
  claude(body: string): void; calls(): Call[];
  remove(uuid: string, probe?: () => Promise<ProcProbe | null>, command?: string): Promise<Result>;
  registry(folder: string, pid: number, sessionId: string): void;
  removed(uuid: string): boolean | undefined;
}

const probeOf = (liveSessionIds: string[] | null, claudePids: string[] | null): ProcProbe => ({
  runningClaudeProcs: claudePids?.length ?? null, liveCwds: null,
  liveSessionIds: liveSessionIds && new Set(liveSessionIds), claudePids: claudePids && new Set(claudePids)
});

/** The bed must be a temporary home before anything is signed out in it: with the real one, a mistake in a case would reach a real login. */
function assertTemporary(home: string): void {
  assert.ok(home.startsWith(path.join(os.tmpdir(), 'account-remove-')), `not a temporary home: ${home}`);
  assert.equal(os.homedir(), home);
  for (const f of machineAccounts().accounts) if (f.folder) assert.ok(f.folder.dir.startsWith(home + path.sep), `outside the bed: ${f.folder.dir}`);
}

/** A home with A in `~/.claude` and B in `~/.claude-b`, both in the store, and a `claude` that signs out. */
async function bed(fn: (b: Bed) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-remove-'));
  const at = (name: string): string => path.join(home, name);
  const saved: Record<string, string | undefined> = {};
  const put = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  const env: Record<string, string | undefined> = {
    HOME: home, CLAUDE_CONFIG_DIR: undefined, DASHBOARD_STATE_DIR: at('state'), ...Object.fromEntries(API_VARS.map(k => [k, 'http://parent']))
  };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; put(k, v); }

  const program = at('fake-claude');
  const log = at('calls.log');
  const b: Bed = {
    home, at,
    login: (dir, uuid) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dir === at('.claude') ? at('.claude.json') : path.join(dir, '.claude.json'),
        JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: 'secret@example.com' } }));
    },
    claude: body => {
      const api = API_VARS.map(k => `\${${k}-}`).join('');
      fs.writeFileSync(program, `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$*" "$CLAUDE_CONFIG_DIR" "$(pwd -P)" "${api}" >> '${log}'\n${body}\n`, { mode: 0o755 });
    },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []).map(line => {
      const [args, dir, cwd, api] = line.split('|') as [string, string, string, string];
      return { args, dir, cwd, api };
    }),
    remove: (uuid, probe = async () => null, command = program) => {
      assertTemporary(home);
      assert.ok(path.isAbsolute(command) && (command === program || !fs.existsSync(command)), 'only the fake, or nothing at all');
      return removeAccount(uuid, { command, probe });
    },
    registry: (folder, pid, sessionId) => {
      fs.mkdirSync(path.join(folder, 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId }));
    },
    removed: uuid => machineAccounts().accounts.find(a => a.accountUuid === uuid)?.removed
  };
  resetSignIn();
  resetAutoRenew();
  resetArchivedCache();
  resetListingCache();
  try {
    fs.mkdirSync(at('.claude/projects/-p'), { recursive: true });
    b.login(at('.claude'), A);
    b.login(at('.claude-b'), B);
    b.claude(SIGNS_OUT);
    assert.deepEqual(machineAccounts().accounts.map(a => a.name), ['Account 1', 'Account 2']);
    await fn(b);
  } finally {
    await cancelSignIn();
    setSignInDeps(null);
    setRemoveDeps(null);
    resetSignIn();
    for (const [k, v] of Object.entries(saved)) put(k, v);
    resetArchivedCache();
    resetListingCache();
    if (fs.existsSync(at('.claude/dashboard'))) fs.chmodSync(at('.claude/dashboard'), 0o755);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Sign-ins that start nothing: the child stays until it is told to stop. */
function fakeSignIns(): void {
  setSignInDeps({
    pollMs: 5, settleMs: 5, stopMs: 5,
    spawner: () => {
      const child = Object.assign(new EventEmitter(), { kill: () => { setImmediate(() => child.emit('exit', null)); return true; } });
      process.nextTick(() => child.emit('spawn'));
      return child as SignInChild;
    }
  });
}

/** A renewal of `dir` whose `claude` runs until `end`. With `renewed`, the token turns good while that `claude` is still running. */
function renewal(b: Bed, dir: string, renewed = false): { done: Promise<RefreshOutcome>; end(): Promise<void> } {
  let settle!: (r: SpawnResult) => void;
  const child = new Promise<SpawnResult>(resolve => { settle = resolve; });
  let asked = 0;
  const done = runTokenRefresh({
    command: b.at('fake-claude'), folder: { dir, main: false, accountUuid: B }, cwd: b.at('refresh'), probePollMs: 5,
    spawner: () => child, probe: () => renewed && asked++ > 0
  });
  return { done, end: async () => { settle({ code: 0 }); await done; await new Promise(r => setImmediate(r)); } };
}

/** Renewals of `dir` whose `claude` signs B in there again, as one that outlived the sign-out could. */
function signsInAgain(b: Bed, dir: string) {
  const folder = { dir, main: false, accountUuid: B };
  let launched = 0;
  const opts = (): Parameters<typeof runTokenRefresh>[0] => {
    const had = launched;
    return {
      command: b.at('fake-claude'), folder, cwd: b.at('refresh'), probePollMs: 5, probe: () => launched > had,
      spawner: async () => { launched++; b.login(dir, B); return { code: 0 }; }
    };
  };
  return {
    folder, launched: () => launched,
    direct: () => runTokenRefresh(opts()),
    /** Long after {@link failOnce}, so its backoff is over. */
    auto: () => autoRenew({ ...opts(), now: 10_000_000 }),
    failOnce: () => autoRenew({ ...opts(), now: 1_000, run: async () => ({ ok: false, httpStatus: 502, error: 'no' }) })
  };
}

async function logged(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.error = real; }
  return lines.join('\n');
}

export async function run(): Promise<number> {
  console.log('\n=== account remove ===\n');
  let p = 0, f = 0;

  if (await testAsync('it signs the folder out without the API-login variables, then marks it; its files and the other account stay', () => bed(async b => {
    fs.writeFileSync(path.join(b.at('.claude-b'), 'keep.txt'), 'kept');
    assert.deepEqual(setDefaultAccount(B), OK);
    b.claude(`cat > /dev/null\n${SIGNS_OUT}`); // an open stdin would keep `cat`, and so the call, waiting
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(b.calls(), [{ args: 'auth logout', dir: b.at('.claude-b'), cwd: fs.realpathSync(b.home), api: '' }]);
    assert.ok(API_VARS.every(k => process.env[k] === 'http://parent'), 'the parent had them');
    assert.deepEqual([b.removed(A), b.removed(B)], [false, true]);
    assert.deepEqual([machineAccounts().mainUuid, machineAccounts().defaultUuid], [A, A]);
    assert.equal(JSON.parse(fs.readFileSync(b.at('.claude.json'), 'utf8')).oauthAccount.accountUuid, A);
    assert.equal(fs.readFileSync(path.join(b.at('.claude-b'), 'keep.txt'), 'utf8'), 'kept');
  }))) p++; else f++;

  if (await testAsync('an account in two folders is signed out of both', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(b.calls().map(c => c.dir), [b.at('.claude-b'), b.at('.claude-b2')]);
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  for (const keeps of ['.claude-b', '.claude-b2']) {
    if (await testAsync(`${keeps}, one of the two, keeps its login: both were tried, it fails, and nothing is marked`, () => bed(async b => {
      b.login(b.at('.claude-b2'), B);
      b.claude(`case "$CLAUDE_CONFIG_DIR" in */${keeps}) exit 0;; esac\n${SIGNS_OUT}`);
      const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
      assert.ok(log.includes(`${keeps} still holds the login`), log);
      assert.equal(b.calls().length, 2);
      assert.equal(b.removed(B), false);
    }))) p++; else f++;
  }

  if (await testAsync('a folder that is gone, or that somebody else signed in to, by the time it is its turn is left alone', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    b.login(b.at('.claude-b3'), B);
    b.claude(`${SIGNS_OUT}\nrm -r "$HOME/.claude-b2"\necho '{"oauthAccount":{"accountUuid":"${C}"}}' > "$HOME/.claude-b3/.claude.json"`);
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(b.calls().map(c => c.dir), [b.at('.claude-b')]);
    assert.ok(!fs.existsSync(b.at('.claude-b2')), 'nor made again');
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('what counts is that the login is gone, not the exit code; the log says why, without the e-mail address', () => bed(async b => {
    b.claude('echo "signed in as secret@example.com"; echo secret@example.com >&2; exit 0');
    const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    assert.match(log, /exit code 0/);
    assert.doesNotMatch(log, /secret/);
    assert.equal(b.removed(B), false);
    b.claude(`${SIGNS_OUT}\nexit 1`);
    assert.deepEqual(await b.remove(B), OK, 'the hold of the failed one was released');
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('a claude that ignores the request to stop is given up on in time', () => bed(async b => {
    setRemoveDeps({ timeoutMs: 500, graceMs: 200 });
    b.claude("trap '' TERM\nwhile :; do sleep 0.05; done");
    const from = Date.now();
    const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    const took = Date.now() - from;
    assert.ok(took >= 690 && took < 1_700, `the limit and the grace, not a kill at once: ${took} ms`);
    assert.match(log, /timed out/);
    assert.equal(b.calls().length, 1);
    assert.equal(b.removed(B), false);
  }))) p++; else f++;

  if (await testAsync('a claude that ends itself when told to stop timed out too, and the log says so', () => bed(async b => {
    setRemoveDeps({ timeoutMs: 500, graceMs: 2_000 });
    b.claude("trap 'exit 143' TERM\nwhile :; do sleep 0.05; done");
    const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    assert.match(log, /timed out/);
  }))) p++; else f++;

  if (await testAsync('a first folder that is signed in again while the second is signed out', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    b.claude(`cp "$CLAUDE_CONFIG_DIR/.claude.json" "$HOME/login"\n${SIGNS_OUT}
      case "$CLAUDE_CONFIG_DIR" in *-b2) cp "$HOME/login" "$HOME/.claude-b/.claude.json";; esac`);
    const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    assert.match(log, /\.claude-b still holds the login/);
    assert.equal(b.removed(B), false);
  }))) p++; else f++;

  if (await testAsync('a claude that is not there', () => bed(async b => {
    const log = await logged(async () => assert.deepEqual(await b.remove(B, undefined, b.at('nowhere/claude')), NOT_STARTED));
    assert.match(log, /ENOENT/);
    assert.equal(b.removed(B), false);
  }))) p++; else f++;

  if (await testAsync('a claude that ran and printed without end did start', () => bed(async b => {
    b.claude('head -c 1200000 /dev/zero');
    const log = await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    assert.match(log, /maxBuffer/);
  }))) p++; else f++;

  if (await testAsync('an account that is signed in to a new folder during the sign-out is not marked, and the answer says so', () => bed(async b => {
    patchAccount(B, { name: 'Work' });
    b.claude(`mkdir "$HOME/.claude-new"\ncp "$CLAUDE_CONFIG_DIR/.claude.json" "$HOME/.claude-new/.claude.json"\n${SIGNS_OUT}`);
    assert.deepEqual(await b.remove(B), no('Work was signed in again meanwhile. Try again.'));
    assert.equal(b.removed(B), false);
  }))) p++; else f++;

  if (await testAsync('an account without a folder is only marked', () => bed(async b => {
    fs.rmSync(b.at('.claude-b'), { recursive: true });
    assert.equal(removable(B), true);
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(b.calls(), []);
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('a store that cannot be written refuses before anybody is signed out', () => bed(async b => {
    const store = b.at('.claude/dashboard/accounts.json');
    const text = fs.readFileSync(store, 'utf8');
    fs.writeFileSync(store, '{broken');
    assert.deepEqual(await b.remove(B), READ_ONLY);
    assert.deepEqual(await b.remove(A), READ_ONLY, 'said before anything about the account');
    assert.equal(fs.readFileSync(store, 'utf8'), '{broken');
    fs.writeFileSync(store, text);
    assert.deepEqual(b.calls(), []);
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    fs.chmodSync(path.dirname(store), 0o555);
    assert.deepEqual(await b.remove(B), READ_ONLY);
    fs.chmodSync(path.dirname(store), 0o755);
    assert.deepEqual(b.calls(), []);
    assert.equal(fs.readFileSync(store, 'utf8'), text);
  }))) p++; else f++;

  if (await testAsync('an account nobody knows, and one removed before', () => bed(async b => {
    assert.deepEqual(await b.remove(C), no('unknown account'));
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(await b.remove(B), no('unknown account'));
    fakeSignIns();
    assert.deepEqual(await startSignIn({ command: b.at('fake-claude') }), OK);
    assert.deepEqual(await b.remove(B), no('unknown account'), 'said before the open sign-in');
    assert.equal(b.calls().length, 1);
  }))) p++; else f++;

  if (await testAsync('the main account stays, also while a sign-in is open', () => bed(async b => {
    assert.deepEqual([removable(A), removable(B)], [false, true]);
    assert.deepEqual(await b.remove(A), MAIN);
    fakeSignIns();
    assert.deepEqual(await startSignIn({ command: b.at('fake-claude') }), OK);
    assert.deepEqual(await b.remove(A), MAIN);
    assert.deepEqual([b.calls(), b.removed(A)], [[], false]);
  }))) p++; else f++;

  if (await testAsync('an account that is in ~/.claude as well stays when this server keeps its sessions apart: plain claude runs on it', () => bed(async b => {
    b.login(b.at('.claude'), B);
    b.login(b.at('apart'), C);
    fs.mkdirSync(b.at('apart/projects'));
    process.env.CLAUDE_CONFIG_DIR = b.at('apart');
    assert.equal(machineAccounts().mainUuid, C);
    assert.deepEqual([removable(B), removable(C)], [false, false]);
    assert.deepEqual(await b.remove(B), MAIN);
    assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
  }))) p++; else f++;

  if (await testAsync('an account that became the main one while the process list was read is not signed out', () => bed(async b => {
    assert.deepEqual(await b.remove(B, async () => { b.login(b.at('.claude'), B); return null; }), MAIN);
    assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
  }))) p++; else f++;

  if (await testAsync('a link to ~/.claude is the main login under another name: its account stays', () => bed(async b => {
    fs.writeFileSync(b.at('.claude/.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: C } }));
    fs.symlinkSync(b.at('.claude'), b.at('.claude-x'));
    assert.deepEqual([removable(C), removable(B)], [false, true]);
    assert.deepEqual(await b.remove(C), MAIN);
    assert.deepEqual([b.calls(), b.removed(C)], [[], false]);
  }))) p++; else f++;

  if (await testAsync('~/.claude itself a link to the account\'s folder', () => bed(async b => {
    fs.renameSync(b.at('.claude'), b.at('.claude-real'));
    fs.symlinkSync(b.at('.claude-real'), b.at('.claude'));
    fs.writeFileSync(b.at('.claude-real/.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: C } }));
    assert.equal(removable(C), false);
    assert.deepEqual(await b.remove(C), MAIN);
    assert.deepEqual(b.calls(), []);
  }))) p++; else f++;

  // `~/.claude` has a login too, so it is main and the variable's folder is not; plain `claude` still runs on it in the shell the server was started from.
  const spellings: [string, (b: Bed) => string][] = [
    ['as it is', b => b.at('.claude-b')],
    ['with a slash at the end', b => `${b.at('.claude-b')}/`],
    ['relative', b => path.relative(process.cwd(), b.at('.claude-b'))],
    ['through a link', b => { fs.symlinkSync(b.at('.claude-b'), b.at('work')); return b.at('work'); }],
    ['in other letters', b => (fs.existsSync(b.at('.CLAUDE-B')) ? b.at('.CLAUDE-B') : b.at('.claude-b'))]
  ];
  for (const [how, value] of spellings) {
    if (await testAsync(`the account of this server's own CLAUDE_CONFIG_DIR stays, the variable given ${how}`, () => bed(async b => {
      b.login(b.at('.claude-c'), C);
      process.env.CLAUDE_CONFIG_DIR = value(b);
      assert.equal(machineAccounts().mainUuid, A);
      assert.deepEqual([removable(A), removable(B), removable(C)], [false, false, true]);
      assert.deepEqual(await b.remove(B), MAIN);
      assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
      assert.deepEqual(await b.remove(C), OK, 'any other one can go');
    }))) p++; else f++;
  }

  if (await testAsync('a CLAUDE_CONFIG_DIR that is not there holds nobody', () => bed(async b => {
    process.env.CLAUDE_CONFIG_DIR = b.at('nowhere');
    assert.deepEqual([removable(A), removable(B)], [false, true]);
  }))) p++; else f++;

  if (await testAsync('a folder that cannot be looked at may be the main one, so its account stays', () => bed(async b => {
    const real = fs.statSync;
    for (const hidden of ['.claude-b', '.claude']) {
      const statSync = (at: fs.PathLike, ...rest: []): unknown => {
        if (at === b.at(hidden)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return real(at, ...rest);
      };
      Object.assign(fs, { statSync });
      try {
        assert.equal(removable(B), false, hidden);
        assert.deepEqual(await b.remove(B), MAIN, hidden);
      } finally {
        Object.assign(fs, { statSync: real });
      }
    }
    assert.deepEqual(b.calls(), []);
    assert.equal(removable(B), true);
  }))) p++; else f++;

  /** What turns `name` into a link to `~/.claude` that still reads as signed in to B. */
  const linksToMain = (home: string, name: string): string =>
    `cp "${home}/${name}/.claude.json" "${home}/.claude/.claude.json" && rm -r "${home}/${name}" && ln -s "${home}/.claude" "${home}/${name}"`;

  if (await testAsync('a folder that became a link to ~/.claude while the process list was read is not signed out', () => bed(async b => {
    assert.deepEqual(await b.remove(B, async () => { execFileSync('/bin/sh', ['-c', linksToMain(b.home, '.claude-b')]); return null; }), MAIN);
    assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
  }))) p++; else f++;

  if (await testAsync('nor is a second folder that became one during the first sign-out', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    b.claude(`${linksToMain(b.home, '.claude-b2')}\n${SIGNS_OUT}`);
    assert.deepEqual(await b.remove(B), MAIN);
    assert.deepEqual(b.calls().map(c => c.dir), [b.at('.claude-b')]);
    assert.equal(JSON.parse(fs.readFileSync(b.at('.claude/.claude.json'), 'utf8')).oauthAccount.accountUuid, B);
    assert.equal(b.removed(B), false);
    const free = holdLogins();
    assert.equal(free.ok, true, 'the hold was released');
    if (free.ok) free.release();
  }))) p++; else f++;

  if (await testAsync('nor is a second folder of an account that became the main one during the first sign-out', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    b.claude(`cp "$CLAUDE_CONFIG_DIR/.claude.json" "$HOME/.claude.json"\n${SIGNS_OUT}`);
    assert.deepEqual(await b.remove(B), MAIN);
    assert.deepEqual(b.calls().map(c => c.dir), [b.at('.claude-b')]);
    assert.equal(b.removed(B), false);
  }))) p++; else f++;

  if (await testAsync('a link to another ordinary folder can go with it: one sign-out empties both', () => bed(async b => {
    fs.symlinkSync(b.at('.claude-b'), b.at('.claude-b2'));
    assert.equal(removable(B), true);
    assert.deepEqual(await b.remove(B), OK);
    assert.deepEqual(b.calls().map(c => c.dir), [b.at('.claude-b')]);
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('an open sign-in refuses it, before a running session does, and goes on', () => bed(async b => {
    fakeSignIns();
    assert.deepEqual(await startSignIn({ command: b.at('fake-claude') }), OK);
    b.registry(b.at('.claude-b'), 71, 's1');
    assert.deepEqual(await b.remove(B, async () => probeOf([], ['71'])), OPEN);
    assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
    assert.equal(await cancelSignIn(), true, 'still open');
    assert.deepEqual(await b.remove(B), OK);
  }))) p++; else f++;

  for (const name of ['.claude-b', '.claude-b2']) {
    if (await testAsync(`a renewal in ${name}, one of the account's two folders, refuses it, before a running session does`, () => bed(async b => {
      b.login(b.at('.claude-b2'), B);
      b.registry(b.at('.claude-b'), 71, 's1');
      const r = renewal(b, b.at(name));
      assert.deepEqual(await b.remove(B, async () => probeOf([], ['71'])), RENEWING);
      assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
      await r.end();
      assert.deepEqual(await b.remove(B), OK);
    }))) p++; else f++;
  }

  if (await testAsync('a renewal that has its token still counts while its claude runs; one of another account does not', () => bed(async b => {
    const other = renewal(b, b.at('.claude'));
    const r = renewal(b, b.at('.claude-b'), true);
    assert.equal((await r.done).ok, true);
    assert.deepEqual(await b.remove(B), RENEWING);
    await r.end();
    assert.deepEqual(await b.remove(B), OK);
    await other.end();
  }))) p++; else f++;

  if (await testAsync('a renewal that has not started its claude yet counts', () => bed(async b => {
    let answer!: (ok: boolean) => void;
    const done = runTokenRefresh({
      command: b.at('fake-claude'), folder: { dir: b.at('.claude-b'), main: false, accountUuid: B }, cwd: b.at('refresh'),
      spawner: async () => ({ code: 0 }), probe: () => new Promise<boolean>(resolve => { answer = resolve; })
    });
    assert.deepEqual(await b.remove(B), RENEWING);
    answer(true);
    await done;
    assert.deepEqual(await b.remove(B), OK);
  }))) p++; else f++;

  if (await testAsync('a renewal that starts while the process list is read refuses it too', () => bed(async b => {
    let r: ReturnType<typeof renewal> | undefined;
    assert.deepEqual(await b.remove(B, async () => { r = renewal(b, b.at('.claude-b')); return null; }), RENEWING);
    assert.deepEqual(b.calls(), []);
    await r!.end();
  }))) p++; else f++;

  if (await testAsync('no renewal starts in the second folder while the first is signed out: it would sign the account in again', () => bed(async b => {
    b.login(b.at('.claude-b2'), B);
    const r = signsInAgain(b, b.at('.claude-b2'));
    await r.failOnce();
    const before = autoRenewGate(r.folder);
    assert.deepEqual([before.failures, before.lastAttempt], [1, 1_000]);
    b.claude(`${SIGNS_OUT}
      case "$CLAUDE_CONFIG_DIR" in *-b) : > "$HOME/first-is-out"; i=0; while [ ! -e "$HOME/go-on" ] && [ $i -lt 500 ]; do i=$((i+1)); sleep 0.02; done;; esac`);
    const removal = b.remove(B);
    for (let i = 0; i < 500 && !fs.existsSync(b.at('first-is-out')); i++) await new Promise(res => setTimeout(res, 10));
    assert.equal(machineAccounts().accounts[1]!.folder?.dir, b.at('.claude-b2'), 'now the folder its limits are read in');
    await r.auto();
    const direct = await r.direct();
    fs.writeFileSync(b.at('go-on'), '');
    assert.deepEqual(await removal, OK);
    assert.equal(r.launched(), 0);
    assert.deepEqual(direct, { ok: false, httpStatus: 409, error: 'an account is being removed' });
    assert.deepEqual(autoRenewGate(r.folder), before);
    assert.equal(b.removed(B), true);
    await r.auto();
    assert.equal(r.launched(), 1, 'the next poll tries again');
    assert.equal(autoRenewGate(r.folder).failures, 0);
  }))) p++; else f++;

  if (await testAsync('renewals go on after a removal that was refused, and after one that failed', () => bed(async b => {
    const r = signsInAgain(b, b.at('.claude-b'));
    b.registry(b.at('.claude-b'), 71, 's1');
    assert.equal((await b.remove(B, async () => probeOf([], ['71']))).ok, false);
    assert.equal((await r.direct()).ok, true);
    assert.equal(r.launched(), 1);
    b.claude('exit 0');
    await logged(async () => assert.deepEqual(await b.remove(B), STILL_IN));
    assert.equal((await r.direct()).ok, true);
    assert.equal(r.launched(), 2);
  }))) p++; else f++;

  if (await testAsync('two at once: one removes it, the other is told so', () => bed(async b => {
    assert.deepEqual(await Promise.all([b.remove(B), b.remove(B)]), [OK, REMOVING]);
    assert.equal(b.calls().length, 1);
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('no sign-in starts during a removal, and one can after it', () => bed(async b => {
    fakeSignIns();
    let during: Result | undefined;
    assert.deepEqual(await b.remove(B, async () => { during = await startSignIn({ command: b.at('fake-claude') }); return null; }), OK);
    assert.deepEqual(during, REMOVING);
    assert.deepEqual(await startSignIn({ command: b.at('fake-claude') }), OK);
  }))) p++; else f++;

  if (await testAsync('a process list that cannot be read holds nothing up, however it fails', () => bed(async b => {
    assert.deepEqual(await b.remove(B, () => Promise.reject(new Error('no ps'))), OK);
    b.login(b.at('.claude-b'), B);
    assert.equal(b.removed(B), false, 'signed in again');
    assert.deepEqual(await b.remove(B, () => { throw new Error('no ps'); }), OK);
    const free = holdLogins();
    assert.equal(free.ok, true);
    if (free.ok) free.release();
  }))) p++; else f++;

  if (await testAsync('a store that becomes read-only during the sign-out says so, and the second time only marks', () => bed(async b => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    b.claude(`${SIGNS_OUT}\nchmod 555 "$HOME/.claude/dashboard"`);
    assert.deepEqual(await b.remove(B), READ_ONLY);
    assert.equal(b.calls().length, 1);
    fs.chmodSync(b.at('.claude/dashboard'), 0o755);
    assert.equal(b.removed(B), false);
    assert.deepEqual(await b.remove(B), OK);
    assert.equal(b.calls().length, 1);
    assert.equal(b.removed(B), true);
  }))) p++; else f++;

  if (await testAsync('running: a live pid in the registry of the account\'s own folder, not a dead one and not another account\'s', () => bed(async b => {
    b.registry(b.at('.claude-b'), 71, 's1');
    b.registry(b.at('.claude-b'), 72, 's2');
    assert.equal(runningOn(B, probeOf([], ['71'])), 1);
    b.registry(b.at('.claude'), 73, 's3');
    assert.equal(runningOn(B, probeOf([], ['73'])), 0);
    assert.equal(runningOn(B, probeOf(null, ['71'])), 1, 'the ids could not be read');
    b.login(b.at('.claude-b2'), B);
    b.registry(b.at('.claude-b2'), 74, 's4');
    assert.equal(runningOn(B, probeOf([], ['71', '74'])), 2, 'over both folders');
  }))) p++; else f++;

  if (await testAsync('running: a listed id goes by its newest launch', () => bed(async b => {
    recordLaunch({ sessionId: 's1', accountUuid: B, atMs: 1_000 });
    assert.equal(runningOn(B, probeOf(['s1'], [])), 1);
    assert.equal(runningOn(B, probeOf(['s1'], null)), 1, 'the pids could not be read');
    assert.equal(runningOn(B, probeOf(['other'], [])), 0);
    recordLaunch({ sessionId: 's1', accountUuid: A, atMs: 2_000 });
    assert.equal(runningOn(B, probeOf(['s1'], [])), 0);
    b.registry(b.at('.claude-b'), 71, 's1');
    assert.equal(runningOn(B, probeOf(['s1'], ['99'])), 0, 'the dead process it left behind on B changes nothing');
  }))) p++; else f++;

  if (await testAsync('running: without a launch it goes by the owner in the transcript, unless the desktop app has the session', () => bed(async b => {
    const owned = (id: string, uuid: string): void =>
      fs.writeFileSync(b.at(`.claude/projects/-p/${id}.jsonl`), `${JSON.stringify({ type: 'session-owner', accountUuid: uuid })}\n`);
    owned('s1', B);
    owned('s2', A);
    assert.equal(runningOn(B, probeOf(['s1', 's2', 'no-transcript'], [])), 1);
    const store = b.at(`Library/Application Support/Claude/claude-code-sessions/${B}/org-1`);
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'local_1.json'), JSON.stringify({ isArchived: false, cliSessionId: 's1' }));
    assert.equal(runningOn(B, probeOf(['s1'], [])), 0);
  }))) p++; else f++;

  if (await testAsync('running: once per session, and none without a process list or without a folder', () => bed(async b => {
    recordLaunch({ sessionId: 's1', accountUuid: B, atMs: 1_000 });
    b.registry(b.at('.claude-b'), 71, 's1');
    assert.equal(runningOn(B, probeOf(['s1'], ['71'])), 1);
    b.registry(b.at('.claude-b'), 72, 's2');
    assert.equal(runningOn(B, probeOf(['s1'], ['71', '72'])), 2);
    assert.equal(runningOn(B, null), 0);
    assert.equal(runningOn(B, probeOf(null, null)), 0);
    fs.rmSync(path.join(b.at('.claude-b'), '.claude.json'));
    assert.equal(runningOn(B, probeOf(['s1'], ['71'])), 0);
  }))) p++; else f++;

  if (await testAsync('running sessions refuse the removal under the account\'s name, and stopping them lets it through', () => bed(async b => {
    b.registry(b.at('.claude-b'), 71, 's1');
    b.registry(b.at('.claude-b'), 72, 's2');
    assert.deepEqual(await b.remove(B, async () => probeOf([], ['71'])), no('1 session is running on Account 2. Stop it first, then remove the account.'));
    assert.deepEqual(await b.remove(B, async () => probeOf([], ['71', '72'])), no('2 sessions are running on Account 2. Stop them first, then remove it.'));
    patchAccount(B, { name: 'Work' });
    assert.deepEqual(await b.remove(B, async () => probeOf([], ['71'])), no('1 session is running on Work. Stop it first, then remove the account.'));
    assert.deepEqual([b.calls(), b.removed(B)], [[], false]);
    assert.deepEqual(await b.remove(B, async () => probeOf([], [])), OK);
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(n => process.exit(n > 0 ? 1 : 0));
