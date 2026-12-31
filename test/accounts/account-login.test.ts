/** `server/lib/account-login.ts` — signing in an account: the folder is ready before Claude starts, and one made for a sign-in that came to nothing goes. */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { SHARED_ITEMS } from '../../server/lib/account-folders.js';
import {
  cancelSignIn, holdLogins, resetSignIn, setSignInDeps, signInState, startSignIn, type SignInChild, type SignInDeps
} from '../../server/lib/account-login.js';
import { machineAccounts } from '../../server/lib/account-of.js';
import { patchAccount } from '../../server/lib/account-store.js';
import { testAsync } from '../api-harness.js';
import { runTsx } from '../tsx-child.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const LOGIN_MODULE = pathToFileURL(path.resolve(import.meta.dirname, '..', '..', 'server', 'lib', 'account-login.ts')).href;
const DIRS = ['agents', 'commands', 'hooks', 'plugins', 'skills', 'projects'];

class FakeChild extends EventEmitter implements SignInChild {
  signals: string[] = [];
  gone = false;
  /** A process that ignores the first request to stop. */
  stubborn = false;
  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (!this.stubborn || signal === 'SIGKILL') setImmediate(() => this.exit(null));
    return true;
  }
  exit(code: number | null): void {
    if (this.gone) return;
    this.gone = true;
    this.emit('exit', code);
  }
}

interface Start { cmd: string; args: string[]; env: NodeJS.ProcessEnv; child: FakeChild; dir: string; linked: string[] }

interface Bed {
  home: string; starts: Start[];
  /** What a child does right after it was started; one that runs sends `spawn`, as Node does. */
  begin: (c: FakeChild) => void;
  login(dir: string, uuid: string): void; path(name: string): string;
}

/** A home with A in `~/.claude`, B in `~/.claude-b`, and an empty folder at two of the numbered places. */
async function bed(fn: (b: Bed) => Promise<void>, deps: Partial<SignInDeps> = {}): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-login-'));
  const at = (name: string): string => path.join(home, name);
  const login = (dir: string, uuid: string): void =>
    fs.writeFileSync(dir === at('.claude') ? at('.claude.json') : path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
  fs.mkdirSync(at('.claude'));
  for (const item of SHARED_ITEMS) {
    if (DIRS.includes(item)) fs.mkdirSync(path.join(at('.claude'), item));
    else fs.writeFileSync(path.join(at('.claude'), item), item);
  }
  fs.writeFileSync(path.join(at('.claude'), 'projects', 'keep.jsonl'), 'a transcript');
  for (const name of ['.claude-b', '.claude-account2', '.claude-account4']) fs.mkdirSync(at(name));
  login(at('.claude'), A);
  login(at('.claude-b'), B);

  const saved: Record<string, string | undefined> = {};
  const env: Record<string, string | undefined> = {
    HOME: home, CLAUDE_CONFIG_DIR: undefined,
    ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'http://x', CLAUDE_CODE_API_BASE_URL: 'http://x'
  };
  const put = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; put(k, v); }

  const starts: Start[] = [];
  const b: Bed = { home, starts, login, path: at, begin: c => c.emit('spawn') };
  resetSignIn();
  setSignInDeps({
    spawner: (cmd, args, o) => {
      const child = new FakeChild();
      const dir = o.env.CLAUDE_CONFIG_DIR ?? at('.claude');
      starts.push({ cmd, args, env: o.env, child, dir, linked: fs.readdirSync(dir).filter(n => fs.lstatSync(path.join(dir, n)).isSymbolicLink()).sort() });
      process.nextTick(() => b.begin(child));
      return child;
    },
    pollMs: 5, settleMs: 30, stopMs: 30, limitMs: 60_000, ...deps
  });
  try {
    await fn(b);
  } finally {
    await cancelSignIn();
    setSignInDeps(null);
    resetSignIn();
    for (const [k, v] of Object.entries(saved)) put(k, v);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const start = (req: { accountUuid?: string }, onSignedIn?: (uuid: string) => Promise<void>): ReturnType<typeof startSignIn> =>
  startSignIn({ command: 'claude', ...req }, onSignedIn);

const refuses = (c: FakeChild): void => { c.emit('error', new Error('spawn claude ENOENT')); };
const NOT_STARTED = { ok: false, error: 'claude could not be started' };

async function over(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (signInState()?.state !== 'waiting') return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('the sign-in never ended');
}

const mainIsWhole = (b: Bed): void => {
  assert.equal(fs.readFileSync(path.join(b.home, '.claude', 'projects', 'keep.jsonl'), 'utf8'), 'a transcript');
  assert.equal(fs.readFileSync(path.join(b.home, '.claude', 'CLAUDE.md'), 'utf8'), 'CLAUDE.md');
};

export async function run(): Promise<number> {
  console.log('\n=== account login ===\n');
  let p = 0, f = 0;

  if (await testAsync('a new account gets the first free folder, linked before Claude starts, and none of the API-key variables', () => bed(async b => {
    assert.deepEqual(await start({}), { ok: true });
    assert.equal(b.starts.length, 1);
    const [s] = b.starts;
    assert.equal(s!.cmd, 'claude');
    assert.deepEqual(s!.args, ['auth', 'login']);
    assert.equal(s!.env.CLAUDE_CONFIG_DIR, b.path('.claude-account3'));
    assert.deepEqual(s!.linked, [...SHARED_ITEMS].sort());
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_API_BASE_URL']) assert.ok(!(k in s!.env), k);
    assert.deepEqual(signInState(), { accountUuid: null, state: 'waiting', name: null });
  }))) p++; else f++;

  if (await testAsync('an identity in the folder ends it as done, under the account\'s name, and tells the caller', () => bed(async b => {
    const told: string[] = [];
    await start({}, async uuid => { told.push(uuid); });
    b.login(b.starts[0]!.dir, C);
    await over();
    assert.deepEqual(signInState(), { accountUuid: C, state: 'done', name: 'Account 3' });
    assert.ok(fs.existsSync(b.path('.claude-account3')));
    assert.deepEqual(told, [C]);
    assert.deepEqual(b.starts[0]!.child.signals, ['SIGTERM'], 'a child that stays open after the login is stopped');
  }))) p++; else f++;

  if (await testAsync('a child that ends by itself after the login is not signalled', () => bed(async b => {
    await start({});
    b.login(b.starts[0]!.dir, C);
    b.starts[0]!.child.exit(0);
    await over();
    assert.equal(signInState()?.state, 'done');
    assert.deepEqual(b.starts[0]!.child.signals, []);
  }))) p++; else f++;

  if (await testAsync('an account that has a folder already: its name, the new folder gone, and nothing behind the links touched', () => bed(async b => {
    patchAccount(B, { name: 'Work' });
    await start({});
    b.login(b.starts[0]!.dir, B);
    await over();
    assert.deepEqual(signInState(), { accountUuid: B, state: 'already', name: 'Work' });
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    assert.ok(fs.existsSync(b.path('.claude-b')));
    mainIsWhole(b);
  }))) p++; else f++;

  if (await testAsync('signing in again uses the account\'s own folder, and is done once Claude says so', () => bed(async b => {
    assert.deepEqual(await start({ accountUuid: B }), { ok: true });
    assert.equal(b.starts[0]!.env.CLAUDE_CONFIG_DIR, b.path('.claude-b'));
    assert.deepEqual(signInState(), { accountUuid: B, state: 'waiting', name: 'Account 2' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(signInState()?.state, 'waiting', 'the identity that was there before proves nothing');
    b.starts[0]!.child.exit(0);
    await over();
    assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Account 2' });
  }))) p++; else f++;

  if (await testAsync('signing in again on the main login runs without the variable, as its Keychain entry needs', () => bed(async b => {
    await start({ accountUuid: A });
    assert.ok(!('CLAUDE_CONFIG_DIR' in b.starts[0]!.env));
  }))) p++; else f++;

  if (await testAsync('signing in again and getting another account says whose login it is now', () => bed(async b => {
    await start({ accountUuid: B });
    b.login(b.path('.claude-b'), C);
    await over();
    assert.deepEqual(signInState(), { accountUuid: C, state: 'changed', name: 'Account 3' });
    assert.ok(fs.existsSync(b.path('.claude-b')));
  }))) p++; else f++;

  if (await testAsync('Cancel stops the child and removes the folder made for it, never what it links to', () => bed(async b => {
    await start({});
    assert.equal(await cancelSignIn(), true);
    assert.deepEqual(signInState(), { accountUuid: null, state: 'unfinished', name: null });
    assert.deepEqual(b.starts[0]!.child.signals, ['SIGTERM']);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    mainIsWhole(b);
    assert.equal(await cancelSignIn(), false, 'nothing is open any more');
  }))) p++; else f++;

  if (await testAsync('a login that lands while a cancelled sign-in is being stopped comes to nothing too', () => bed(async b => {
    await start({});
    const { child, dir } = b.starts[0]!;
    child.stubborn = true;
    const cancelled = cancelSignIn();
    b.login(dir, C);
    await cancelled;
    assert.deepEqual(signInState(), { accountUuid: null, state: 'unfinished', name: null });
    assert.ok(!fs.existsSync(dir));
  }))) p++; else f++;

  if (await testAsync('the same on ~/.claude, where the login stays: it says so, and the caller hears of it', () => bed(async b => {
    fs.rmSync(b.path('.claude.json'));
    const told: string[] = [];
    await start({}, async uuid => { told.push(uuid); });
    const { child, dir } = b.starts[0]!;
    assert.equal(dir, b.path('.claude'));
    child.stubborn = true;
    const cancelled = cancelSignIn();
    b.login(dir, C);
    await cancelled;
    assert.deepEqual([signInState()?.accountUuid, signInState()?.state, told], [C, 'done', [C]]);
  }))) p++; else f++;

  if (await testAsync('a login that came back is `reading` until the caller has read it, also when that fails, and not after a newer sign-in', () => bed(async b => {
    for (const end of ['resolve', 'reject'] as const) {
      let settle = (): void => {};
      await start({ accountUuid: B }, () => new Promise<void>((resolve, reject) => { settle = end === 'resolve' ? resolve : () => reject(new Error('no')); }));
      b.starts.at(-1)!.child.exit(0);
      await over();
      assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Account 2', reading: true });
      settle();
      await new Promise(r => setImmediate(r));
      assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Account 2' });
    }
    let late = (): void => {};
    await start({ accountUuid: B }, () => new Promise<void>(resolve => { late = resolve; }));
    b.starts.at(-1)!.child.exit(0);
    await over();
    await start({ accountUuid: A });
    late();
    await new Promise(r => setImmediate(r));
    assert.equal(signInState()?.state, 'waiting');
  }))) p++; else f++;

  if (await testAsync('a server that keeps its sessions apart, on an API key: Add account never signs in over the login in ~/.claude', () => bed(async b => {
    const apart = b.path('apart');
    fs.mkdirSync(path.join(apart, 'projects'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = apart;
    await start({});
    assert.equal(b.starts[0]!.dir, b.path('.claude-account3'));
  }))) p++; else f++;

  if (await testAsync('a child that ignores the request is killed before its folder goes', () => bed(async b => {
    await start({});
    b.starts[0]!.child.stubborn = true;
    await cancelSignIn();
    assert.deepEqual(b.starts[0]!.child.signals, ['SIGTERM', 'SIGKILL']);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
  }))) p++; else f++;

  if (await testAsync('Cancel while signing in again leaves the folder alone', () => bed(async b => {
    await start({ accountUuid: B });
    await cancelSignIn();
    assert.deepEqual(signInState(), { accountUuid: B, state: 'unfinished', name: 'Account 2' });
    assert.ok(fs.existsSync(path.join(b.path('.claude-b'), '.claude.json')));
  }))) p++; else f++;

  if (await testAsync('a failed attempt to sign in again is unfinished, although the old identity is still there', () => bed(async b => {
    await start({ accountUuid: B });
    b.starts[0]!.child.exit(1);
    await over();
    assert.deepEqual(signInState(), { accountUuid: B, state: 'unfinished', name: 'Account 2' });
  }))) p++; else f++;

  if (await testAsync('the time limit ends it like Cancel', () => bed(async b => {
    await start({});
    await over();
    assert.equal(signInState()?.state, 'unfinished');
    assert.deepEqual(b.starts[0]!.child.signals, ['SIGTERM']);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
  }, { limitMs: 40 }))) p++; else f++;

  for (const [what, end] of [
    ['an early exit', (c: FakeChild) => c.exit(1)],
    ['an exit that claims success without a login', (c: FakeChild) => c.exit(0)],
    ['an error after it had started', (c: FakeChild) => c.emit('error', new Error('kill EPERM'))]
  ] as const) {
    if (await testAsync(`${what} is unfinished`, () => bed(async b => {
      await start({});
      end(b.starts[0]!.child);
      await over();
      assert.equal(signInState()?.state, 'unfinished');
      assert.ok(!fs.existsSync(b.path('.claude-account3')));
      assert.deepEqual(b.starts[0]!.child.signals, []);
    }))) p++; else f++;
  }

  if (await testAsync('it starts the command it was given', () => bed(async b => {
    await startSignIn({ command: '/opt/claude' });
    assert.deepEqual([b.starts[0]!.cmd, b.starts[0]!.args], ['/opt/claude', ['auth', 'login']]);
  }))) p++; else f++;

  if (await testAsync('a claude that cannot be started is said at once, leaves nothing behind, and the next start works', () => bed(async b => {
    b.begin = refuses;
    assert.deepEqual(await start({}), NOT_STARTED);
    assert.equal(signInState(), null);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    mainIsWhole(b);
    assert.deepEqual(b.starts[0]!.child.signals, []);
    assert.equal(await cancelSignIn(), false, 'none is open');
    b.begin = c => c.emit('spawn');
    assert.deepEqual(await start({}), { ok: true });
    assert.equal(signInState()?.state, 'waiting');
  }))) p++; else f++;

  if (await testAsync('a failed start leaves the last result as it was, one whose limits are still being read included', () => bed(async b => {
    let settle = (): void => {};
    await start({ accountUuid: B }, () => new Promise<void>(resolve => { settle = resolve; }));
    b.starts[0]!.child.exit(0);
    await over();
    b.begin = refuses;
    assert.deepEqual(await start({ accountUuid: A }), NOT_STARTED);
    assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Account 2', reading: true });
    settle();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Account 2' });
  }))) p++; else f++;

  if (await testAsync('a failed start on an account with a folder of its own leaves the folder and its files', () => bed(async b => {
    b.begin = refuses;
    assert.deepEqual(await start({ accountUuid: B }), NOT_STARTED);
    assert.equal(JSON.parse(fs.readFileSync(path.join(b.path('.claude-b'), '.claude.json'), 'utf8')).oauthAccount.accountUuid, B);
  }))) p++; else f++;

  if (await testAsync('a sign-in is open from the first request on, before Claude has started', () => bed(async b => {
    const first = start({});
    assert.equal(signInState(), null, 'not waiting before Claude runs');
    assert.deepEqual(await start({ accountUuid: B }), { ok: false, error: 'a sign-in is already open' });
    assert.deepEqual(await first, { ok: true });
    assert.equal(b.starts.length, 1);
  }))) p++; else f++;

  for (const [what, begin, answer, state] of [
    ['starts after all', (c: FakeChild) => c.emit('spawn'), { ok: true }, 'unfinished'],
    ['turns out not to start', refuses, NOT_STARTED, undefined]
  ] as const) {
    if (await testAsync(`Cancel before it is known whether Claude starts, and it ${what}`, () => bed(async b => {
      b.begin = () => {};
      const first = start({});
      const cancelled = cancelSignIn();
      begin(b.starts[0]!.child);
      assert.equal(await cancelled, true);
      assert.deepEqual(await first, answer);
      assert.equal(signInState()?.state, state);
      assert.equal(await cancelSignIn(), false, 'none is open after it');
      assert.ok(!fs.existsSync(b.path('.claude-account3')));
    }))) p++; else f++;
  }

  // What the fake child cannot prove: that Node sends one of the two events. HOME is the bed's, so this can never open a real sign-in.
  if (await testAsync('the real spawner and a program that is not there', () => bed(async b => {
    setSignInDeps({ pollMs: 5, settleMs: 30, stopMs: 30 });
    assert.deepEqual(await startSignIn({ command: '/nonexistent/claude' }), NOT_STARTED);
    assert.equal(signInState(), null);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
  }))) p++; else f++;

  if (await testAsync('one at a time; the last result stays until the next start', () => bed(async b => {
    await start({});
    assert.deepEqual(await start({ accountUuid: B }), { ok: false, error: 'a sign-in is already open' });
    assert.equal(b.starts.length, 1);
    await cancelSignIn();
    assert.equal(signInState()?.state, 'unfinished');
    assert.deepEqual(await start({}), { ok: true });
    assert.equal(signInState()?.state, 'waiting');
  }))) p++; else f++;

  if (await testAsync('while a removal holds the logins no sign-in starts and no second removal does; its end lets both', () => bed(async b => {
    const removing = { ok: false, error: 'an account is being removed' };
    const first = holdLogins();
    assert.ok(first.ok);
    assert.deepEqual(holdLogins(), removing);
    assert.deepEqual(await start({}), removing);
    assert.equal(b.starts.length, 0);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    assert.equal(signInState(), null);
    first.release();
    const second = holdLogins();
    assert.ok(second.ok);
    first.release();
    assert.deepEqual(await start({}), removing, 'a hold ends only its own');
    second.release();
    assert.deepEqual(await start({}), { ok: true });
  }))) p++; else f++;

  if (await testAsync('an open sign-in keeps a removal out, from the first request on until it is over', () => bed(async () => {
    const opening = start({});
    assert.deepEqual(holdLogins(), { ok: false, error: 'a sign-in is already open' });
    await opening;
    assert.deepEqual(holdLogins(), { ok: false, error: 'a sign-in is already open' });
    await cancelSignIn();
    const hold = holdLogins();
    assert.ok(hold.ok);
    hold.release();
  }))) p++; else f++;

  if (await testAsync('an account nobody knows is refused and makes no folder', () => bed(async b => {
    assert.deepEqual(await start({ accountUuid: C }), { ok: false, error: 'unknown account' });
    assert.equal(b.starts.length, 0);
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    assert.equal(signInState(), null);
  }))) p++; else f++;

  if (await testAsync('a known account without a folder gets a new one', () => bed(async b => {
    patchAccount(B, { name: 'Work' });
    fs.rmSync(path.join(b.path('.claude-b'), '.claude.json'));
    await start({ accountUuid: B });
    assert.equal(b.starts[0]!.dir, b.path('.claude-account3'));
    b.login(b.starts[0]!.dir, B);
    await over();
    assert.deepEqual(signInState(), { accountUuid: B, state: 'done', name: 'Work' });
    assert.ok(fs.existsSync(b.path('.claude-account3')));
  }))) p++; else f++;

  if (await testAsync('a known account without a folder, and another one comes back: it says so', () => bed(async b => {
    fs.rmSync(path.join(b.path('.claude-b'), '.claude.json'));
    patchAccount(A, { name: 'Main' }); // writes the list down, B included
    b.login(b.path('.claude-b'), B);
    patchAccount(B, { name: 'Work' });
    fs.rmSync(path.join(b.path('.claude-b'), '.claude.json'));
    const told: string[] = [];
    await start({ accountUuid: B }, async uuid => { told.push(uuid); });
    b.login(b.starts[0]!.dir, C);
    await over();
    assert.deepEqual(signInState(), { accountUuid: C, state: 'other', name: 'Account 3' });
    assert.ok(fs.existsSync(b.path('.claude-account3')), 'it is a login all the same');
    assert.deepEqual(told, [C]);
  }))) p++; else f++;

  if (await testAsync('nobody signed in to ~/.claude: the sign-in goes there, so plain claude and new sessions have a login', () => bed(async b => {
    fs.rmSync(b.path('.claude.json'));
    fs.rmSync(path.join(b.path('.claude-b'), '.claude.json'));
    const told: string[] = [];
    await start({}, async uuid => { told.push(uuid); });
    assert.ok(!('CLAUDE_CONFIG_DIR' in b.starts[0]!.env));
    assert.ok(!fs.existsSync(b.path('.claude-account3')));
    b.login(b.path('.claude'), C);
    await over();
    assert.deepEqual([signInState()?.accountUuid, signInState()?.state], [C, 'done']);
    assert.deepEqual(told, [C]);
    const { mainUuid, defaultUuid } = machineAccounts();
    assert.deepEqual([mainUuid, defaultUuid], [C, C]);
    mainIsWhole(b);
  }))) p++; else f++;

  if (await testAsync('a sign-in to ~/.claude that comes to nothing leaves the folder, whoever it was for', () => bed(async b => {
    fs.rmSync(b.path('.claude.json'));
    await start({});
    await cancelSignIn();
    assert.equal(signInState()?.state, 'unfinished');
    mainIsWhole(b);
    await start({});
    b.login(b.path('.claude'), B);
    await over();
    assert.deepEqual([signInState()?.accountUuid, signInState()?.state], [B, 'already']);
    mainIsWhole(b);
  }))) p++; else f++;

  // In a process of its own: `process.emit('exit')` here would run every other exit hook of the test run too.
  if (await testAsync('a server that exits while a sign-in is open stops Claude and removes the folder it made', () => bed(async b => {
    const signals = b.path('signals'), made = b.path('.claude-account3'), script = b.path('exits.mts');
    fs.writeFileSync(script, `
      import { EventEmitter } from 'node:events';
      import fs from 'node:fs';
      const { setSignInDeps, signInState, startSignIn } = await import(${JSON.stringify(LOGIN_MODULE)});
      setSignInDeps({ spawner: () => {
        const child = Object.assign(new EventEmitter(), { kill: (s: string) => { fs.appendFileSync(${JSON.stringify(signals)}, s); return true; } });
        process.nextTick(() => child.emit('spawn'));
        return child;
      } });
      const started = await startSignIn({ command: 'claude' });
      console.log(JSON.stringify([started, signInState()?.state, fs.existsSync(${JSON.stringify(made)})]));
      process.exit(0);
    `);
    const r = runTsx([script]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [{ ok: true }, 'waiting', true]);
    assert.equal(fs.readFileSync(signals, 'utf8'), 'SIGTERM');
    assert.ok(!fs.existsSync(made));
    mainIsWhole(b);
  }))) p++; else f++;

  if (await testAsync('a home where no login folder can be made says so, starts nothing, and is asked again by the next start', () => bed(async b => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    fs.chmodSync(b.home, 0o555);
    try {
      assert.deepEqual(await start({}), { ok: false, error: 'a login folder cannot be made here' });
      assert.deepEqual([b.starts.length, signInState(), await cancelSignIn()], [0, null, false]);
    } finally {
      fs.chmodSync(b.home, 0o755);
    }
    assert.deepEqual(await start({}), { ok: true });
    assert.equal(b.starts[0]!.dir, b.path('.claude-account3'));
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(n => process.exit(n > 0 ? 1 : 0));
