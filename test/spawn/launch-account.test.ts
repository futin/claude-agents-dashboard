/**
 * Launching on an account: `server/lib/launch-account.ts`, the environment a child gets, the launch log, and the refusals, all through the real
 * `POST /api/spawn` over a socket. Two signed-in accounts per case, A in `~/.claude` and B in `~/.claude-b`. Cases that decide an environment run twice, once
 * with the server's own `CLAUDE_CONFIG_DIR` pointing at B's folder: a dev server started inside a session of B has it, and it must never leak into a child.
 */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

import { launchesOf } from '../../server/lib/account-launches.js';
import { knownAccounts, setDefaultAccount } from '../../server/lib/account-store.js';
import { resetArchivedCache } from '../../server/lib/archived.js';
import { overrideDesktop, resetDesktopProbe, resetDesktopRail } from '../../server/lib/desktop.js';
import { resetHandOvers } from '../../server/lib/handover.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { existingTrimFile, setPluginLister, writeTrimFile } from '../../server/lib/plugin-trim.js';
import { setPsRunner } from '../../server/lib/scan.js';
import { listLaunching, resetLaunches, resetSpawnProbe, setSpawner } from '../../server/lib/spawn.js';
import type { Spawner } from '../../server/lib/spawn.js';
import type { SpawnRequest } from '../../shared/types.js';
import { testAsync, withServer, type Harness, type Reply } from '../api-harness.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const ON_A = '11111111-1111-4111-8111-111111111111';
const ON_B = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '33333333-3333-4333-8333-333333333333';

class FakeChild extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: (): boolean => true, end: (): void => undefined });
  stderr = new EventEmitter();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(): boolean { return true; }
  unref(): this { return this; }
}

interface Call { args: string[]; env: NodeJS.ProcessEnv; child: FakeChild }

interface Bed {
  h: Harness;
  calls: Call[];
  folderB: string;
  signIn(name: string, uuid: string): string;
  /** A `sdk-cli` transcript whose newest record is at `iso`, owned by `owner` when given. */
  session(id: string, owner?: string, iso?: string): string;
  spawn(body: Partial<SpawnRequest>): Promise<Reply>;
}

/** What `spawn` does in place of a child: 'ok' emits `spawn` on the next tick, as Node does; the others are its two ways to fail to start. */
type Start = 'ok' | 'throw' | 'error';

async function bed(fn: (b: Bed) => Promise<void>, opts: { serverOnB?: boolean; start?: Start; accounts?: 0 | 1 | 2 } = {}): Promise<void> {
  const prevDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  await withServer('CLAUDE_BIN=/bin/echo\nSHOW_USAGE=false\nSKIP_PROC_SCAN=true\n', async h => {
    const signIn = (name: string, uuid: string): string => {
      const dir = path.join(h.home, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(name === '.claude' ? path.join(h.home, '.claude.json') : path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
      return dir;
    };
    const accounts = opts.accounts ?? 2;
    if (accounts > 0) signIn('.claude', A);
    const folderB = path.join(h.home, '.claude-b');
    if (accounts > 1) {
      signIn('.claude-b', B);
      fs.symlinkSync(path.join(h.home, '.claude', 'projects'), path.join(folderB, 'projects'));
      knownAccounts({ nowMs: Date.parse('2026-01-01T00:00:00Z') }); // everything planted below is newer than the second account, so no rule 5
    }
    if (opts.serverOnB) process.env.CLAUDE_CONFIG_DIR = folderB;
    const calls: Call[] = [];
    resetLaunches();
    resetSpawnProbe();
    resetArchivedCache();
    overrideClaudeRoots([]);
    setPsRunner(() => '');
    setSpawner(((_cmd: string, args: string[], o: { env: NodeJS.ProcessEnv }) => {
      if (opts.start === 'throw') throw new Error('spawn EACCES');
      const child = new FakeChild();
      calls.push({ args: args.slice(), env: o.env, child });
      setImmediate(() => (opts.start === 'error' ? child.emit('error', new Error('spawn ENOENT')) : child.emit('spawn')));
      return child as unknown as ChildProcess;
    }) as unknown as Spawner);
    const session = (id: string, owner?: string, iso = '2026-07-01T10:00:00Z'): string => h.plant(id, [
      ...(owner ? [{ type: 'session-owner', accountUuid: owner, sessionId: id }] : []),
      { uuid: `${id}-u`, type: 'user', entrypoint: 'sdk-cli', cwd: h.home, timestamp: iso, message: { role: 'user', content: 'hello' } }
    ]);
    session(ON_A, A);
    session(ON_B, B);
    session(UNKNOWN);
    try {
      await fn({
        h, calls, folderB, signIn, session,
        spawn: async body => {
          const reply = await h.req('/api/spawn', { method: 'POST', body: JSON.stringify({ prompt: 'go', ...body }) });
          await new Promise(r => setImmediate(() => setImmediate(r)));
          return reply;
        }
      });
    } finally {
      setSpawner(null);
      setPsRunner(null);
      setPluginLister(null);
      overrideClaudeRoots(null);
      resetLaunches();
      resetSpawnProbe();
      resetArchivedCache();
    }
  }).finally(() => { if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevDir; });
}

const FRESH = { project: '-fake-proj' };
const logLines = (h: Harness): string[] => {
  try { return fs.readFileSync(path.join(h.home, '.claude', 'dashboard', 'account-launches.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
};

/** Refused with `status` and `error`, nothing spawned, nothing written down. */
async function refused(b: Bed, body: Partial<SpawnRequest>, error: string, status = 409): Promise<void> {
  const before = logLines(b.h).length;
  const reply = await b.spawn(body);
  assert.deepEqual([reply.status, reply.json?.error], [status, error]);
  assert.equal(b.calls.length, 0, 'nothing may have spawned');
  assert.equal(logLines(b.h).length, before);
}

export async function run(): Promise<number> {
  console.log('\n=== launch on an account ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  for (const serverOnB of [false, true]) {
    const where = serverOnB ? "server's own CLAUDE_CONFIG_DIR = B" : 'no CLAUDE_CONFIG_DIR';
    /** The folder the one child got, null when the key is absent. */
    const folderOf = async (b: Bed, body: Partial<SpawnRequest>): Promise<string | null> => {
      resetLaunches();
      b.calls.length = 0;
      const reply = await b.spawn(body);
      assert.equal(reply.status, 200, String(reply.json?.error));
      assert.equal(b.calls.length, 1);
      return 'CLAUDE_CONFIG_DIR' in b.calls[0]!.env ? b.calls[0]!.env.CLAUDE_CONFIG_DIR! : null;
    };

    check(await testAsync(`new session: the account asked for, else the default (${where})`, () => bed(async b => {
      assert.equal(await folderOf(b, { ...FRESH, account: B }), b.folderB);
      assert.equal(await folderOf(b, { ...FRESH, account: A }), null);
      assert.equal(await folderOf(b, FRESH), null);
      assert.deepEqual(setDefaultAccount(B), { ok: true });
      assert.equal(await folderOf(b, FRESH), b.folderB);
    }, { serverOnB })));

    check(await testAsync(`reply: the session's own account, never the default (${where})`, () => bed(async b => {
      assert.equal(await folderOf(b, { resume: ON_B }), b.folderB);
      setDefaultAccount(B);
      assert.equal(await folderOf(b, { resume: ON_A }), null);
    }, { serverOnB })));

    check(await testAsync(`continue on B: same session id, B's folder; a reply after a restart stays there (${where})`, () => bed(async b => {
      assert.equal(await folderOf(b, { resume: ON_A, account: B }), b.folderB);
      const args = b.calls[0]!.args;
      assert.equal(args[args.indexOf('--resume') + 1], ON_A);
      assert.ok(!args.includes('--session-id'));
      assert.deepEqual(launchesOf(ON_A).map(l => l.accountUuid), [B]);
      assert.equal(await folderOf(b, { resume: ON_A }), b.folderB);
    }, { serverOnB })));

    check(await testAsync(`desktop launch: the first turn runs on the account asked for (${where})`, () => bed(async b => {
      overrideDesktop({ run: async () => undefined, platform: 'darwin', appPath: b.h.home });
      resetDesktopRail();
      resetDesktopProbe();
      try {
        assert.equal(await folderOf(b, { ...FRESH, surface: 'desktop', account: B }), b.folderB);
        assert.equal(await folderOf(b, { ...FRESH, surface: 'desktop', account: A }), null);
      } finally {
        overrideDesktop({ run: null, platform: null, appPath: null });
        resetDesktopRail();
        resetDesktopProbe();
        resetHandOvers();
      }
    }, { serverOnB })));
  }

  check(await testAsync('refused: an account nobody knows, and one without a folder here', () => bed(async b => {
    await refused(b, { ...FRESH, account: C }, 'unknown account');
    fs.rmSync(path.join(b.folderB, '.claude.json'));
    await refused(b, { ...FRESH, account: B }, 'account is not signed in');
    await refused(b, { resume: ON_B }, 'account is not signed in');
  })));

  check(await testAsync('refused: a default account that is signed out, instead of running on another one', () => bed(async b => {
    setDefaultAccount(B);
    fs.rmSync(path.join(b.folderB, '.claude.json'));
    await refused(b, FRESH, 'account is not signed in');
  })));

  check(await testAsync('refused: a folder that holds another account by the time of the launch', () => bed(async b => {
    // Same size, mtime and inode: the listing's cached identity still says B, and only a fresh read of the file can tell.
    const file = path.join(b.folderB, '.claude.json');
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    knownAccounts();
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(B, C));
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    await refused(b, { ...FRESH, account: B }, 'account folder holds another account');
  })));

  check(await testAsync('refused: a folder with a projects folder of its own; a missing link is made first', () => bed(async b => {
    fs.rmSync(path.join(b.folderB, 'projects'));
    assert.equal((await b.spawn({ ...FRESH, account: B })).status, 200);
    assert.equal(fs.realpathSync(path.join(b.folderB, 'projects')), fs.realpathSync(path.join(b.h.home, '.claude', 'projects')));
    b.calls.length = 0;
    resetLaunches();
    fs.rmSync(path.join(b.folderB, 'projects'));
    fs.mkdirSync(path.join(b.folderB, 'projects'));
    await refused(b, { ...FRESH, account: B }, 'account does not share its sessions');
  })));

  check(await testAsync('refused: a reply on a session no source can place, while continuing it on a named account works', () => bed(async b => {
    await refused(b, { resume: UNKNOWN }, 'unknown account');
    assert.equal((await b.spawn({ resume: UNKNOWN, account: B })).status, 200);
  })));

  // The CLI refuses to send a session's history through another login than the one it began on unless told so (2.1.354).
  check(await testAsync("the CLI's account switch: for an account the user named and the replies that follow, for nothing else", () => bed(async b => {
    const switched = async (body: Partial<SpawnRequest>): Promise<boolean> => {
      const { status, json } = await b.spawn(body);
      assert.equal(status, 200, String(json?.error));
      const { args, child } = b.calls.at(-1)!;
      child.exitCode = 0;
      child.emit('exit', 0, null);
      resetLaunches();
      return args.includes('--allow-account-switch');
    };
    assert.equal(await switched(FRESH), false, 'a new session');
    assert.equal(await switched({ ...FRESH, account: B }), false, 'a new session on a named account');
    assert.equal(await switched({ resume: ON_A }), false, 'a reply on its own account');
    assert.equal(await switched({ resume: ON_B }), false, 'a reply on its own account, the second one');
    assert.equal(await switched({ resume: ON_B, account: B }), false, 'continued where it is');
    assert.equal(await switched({ resume: ON_A, account: B, copy: true }), false, 'a copy is a new session');
    assert.equal(await switched({ resume: ON_A, account: B }), true, 'continued on another account');
    assert.equal(await switched({ resume: ON_A }), true, 'a reply after the move');
    assert.equal(await switched({ resume: ON_A, account: A }), true, 'continued back');
    assert.equal(await switched({ resume: UNKNOWN, account: B }), true, 'nobody knows where it began');
  })));

  check(await testAsync('one account known: a transcript naming a former one is left to the CLI to refuse', () => bed(async b => {
    assert.equal((await b.spawn({ resume: ON_B })).status, 200);
    assert.ok(!b.calls[0]!.args.includes('--allow-account-switch'));
  }, { accounts: 1 })));

  // Every launch is in the log, so being there says nothing about consent: only a move the user asked for does.
  for (const accounts of [1, 2] as const) {
    check(await testAsync(`the CLI's account switch: never for a session the dashboard started and nobody moved (${accounts} known)`, () => bed(async b => {
      const reply = async (id: string): Promise<boolean> => {
        resetLaunches();
        assert.equal((await b.spawn({ resume: id })).status, 200);
        return b.calls.at(-1)!.args.includes('--allow-account-switch');
      };
      const log = path.join(b.h.home, '.claude', 'dashboard', 'account-launches.jsonl');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      // UNKNOWN names no owner; ON_B, started here on A, was taken up on B somewhere else since.
      fs.writeFileSync(log, [UNKNOWN, ON_B].map(id => `${JSON.stringify({ sessionId: id, accountUuid: A, atMs: Date.parse('2026-06-30T00:00:00Z') })}\n`).join(''));
      for (const id of [UNKNOWN, UNKNOWN, ON_B, ON_B]) assert.equal(await reply(id), false, id);
    }, { accounts })));
  }

  check(await testAsync('the log says which launches the user moved, and a failed move leaves no leave behind', () => bed(async b => {
    assert.equal((await b.spawn({ resume: ON_A, account: B })).status, 200);
    assert.deepEqual(launchesOf(ON_A).map(l => l.switched), [true]);
    const { child } = b.calls.at(-1)!;
    child.exitCode = 1;
    child.emit('exit', 1, null);
    resetLaunches();
    assert.equal((await b.spawn({ resume: ON_A })).status, 200);
    assert.ok(!b.calls.at(-1)!.args.includes('--allow-account-switch'));
    assert.deepEqual(launchesOf(ON_A).map(l => l.switched), [undefined]);
  })));

  check(await testAsync('refused: any account but the main one while the launch log cannot be written', () => bed(async b => {
    fs.mkdirSync(path.join(b.h.home, '.claude', 'dashboard', 'account-launches.jsonl'), { recursive: true });
    fs.chmodSync(path.join(b.h.home, '.claude', 'dashboard', 'account-launches.jsonl'), 0o555);
    try {
      await refused(b, { ...FRESH, account: B }, 'launches cannot be recorded');
      assert.equal((await b.spawn({ ...FRESH, account: A })).status, 200);
    } finally {
      fs.chmodSync(path.join(b.h.home, '.claude', 'dashboard', 'account-launches.jsonl'), 0o755);
    }
  })));

  check(await testAsync('a damaged accounts.json refuses nothing: B when asked, the main account otherwise', () => bed(async b => {
    fs.writeFileSync(path.join(b.h.home, '.claude', 'dashboard', 'accounts.json'), '{nope');
    assert.equal((await b.spawn({ ...FRESH, account: B })).status, 200);
    assert.equal(b.calls[0]!.env.CLAUDE_CONFIG_DIR, b.folderB);
    resetLaunches();
    assert.equal((await b.spawn(FRESH)).status, 200);
    assert.ok(!('CLAUDE_CONFIG_DIR' in b.calls[1]!.env));
  })));

  check(await testAsync('no account known: the environment is passed on as it is and nothing is written down', () => bed(async b => {
    process.env.CLAUDE_CONFIG_DIR = path.join(b.h.home, '.claude');
    assert.equal((await b.spawn(FRESH)).status, 200);
    assert.equal((await b.spawn({ resume: UNKNOWN })).status, 200);
    assert.deepEqual(b.calls.map(c => c.env.CLAUDE_CONFIG_DIR), [process.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR]);
    assert.deepEqual(logLines(b.h), []);
  }, { accounts: 0 })));

  check(await testAsync('accounts known from the desktop app alone, nobody signed in here: launches go on as they do without any', () => bed(async b => {
    for (const uuid of [A, B]) {
      const dir = path.join(b.h.home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', uuid, 'org');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'local_x.json'), JSON.stringify({ cliSessionId: `x-${uuid}`, isArchived: false }));
    }
    resetArchivedCache();
    assert.equal((await b.spawn(FRESH)).status, 200);
    assert.deepEqual(logLines(b.h), []);
    resetLaunches();
    b.calls.length = 0;
    await refused(b, { ...FRESH, account: B }, 'account is not signed in');
  }, { accounts: 0 })));

  check(await testAsync('one account known: a reply is never refused for the account, whoever the transcript names', () => bed(async b => {
    for (const id of [ON_A, ON_B, UNKNOWN]) assert.equal((await b.spawn({ resume: id })).status, 200);
  }, { accounts: 1 })));

  /* ----------------------------------------------------------- the launch log */

  check(await testAsync('one line per launch, continue and desktop launch, stamped with the launch time', () => bed(async b => {
    overrideDesktop({ run: async () => undefined, platform: 'darwin', appPath: b.h.home });
    resetDesktopRail();
    resetDesktopProbe();
    try {
      const fresh = await b.spawn({ ...FRESH, account: B });
      const desk = await b.spawn({ ...FRESH, surface: 'desktop', account: A });
      const cont = await b.spawn({ resume: ON_A, account: B });
      const startedAt = new Map(listLaunching().map(l => [l.sessionId, l.startedAtMs]));
      const want = [[fresh, B], [desk, A], [cont, B]].map(([r, accountUuid]) => {
        const sessionId = (r as Reply).json?.sessionId as string;
        return { sessionId, accountUuid, atMs: startedAt.get(sessionId), ...(r === cont ? { switched: true } : {}) };
      });
      assert.deepEqual(logLines(b.h).map(l => JSON.parse(l)), want);
    } finally {
      overrideDesktop({ run: null, platform: null, appPath: null });
      resetDesktopRail();
      resetDesktopProbe();
      resetHandOvers();
    }
  })));

  for (const start of ['throw', 'error'] as const) {
    check(await testAsync(`a child that never started (${start}) leaves no line`, () => bed(async b => {
      await b.spawn({ resume: ON_A, account: B });
      assert.deepEqual(logLines(b.h), []);
      assert.deepEqual(launchesOf(ON_A), []);
    }, { start })));
  }

  check(await testAsync('a child that dies while launching takes its line back, unless the transcript grew', () => bed(async b => {
    const die = (code: number | null): void => { const c = b.calls.at(-1)!.child; c.exitCode = code; c.emit('exit', code, code === null ? 'SIGTERM' : null); };
    // Fresh, no transcript yet.
    const id = (await b.spawn({ ...FRESH, account: B })).json?.sessionId as string;
    assert.equal(launchesOf(id).length, 1);
    die(1);
    assert.deepEqual(launchesOf(id), []);
    // Continued, nothing written.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(b.session(ON_A, A), old, old);
    await b.spawn({ resume: ON_A, account: B });
    assert.equal(launchesOf(ON_A).length, 1);
    die(1);
    assert.deepEqual(launchesOf(ON_A), []);
    // Continued, and the turn ran into a limit: `claude -p` exits nonzero after writing it.
    await b.spawn({ resume: ON_A, account: B });
    const file = b.session(ON_A, A);
    const later = new Date(Date.now() + 1_000);
    fs.utimesSync(file, later, later);
    die(1);
    assert.deepEqual(launchesOf(ON_A).map(l => l.accountUuid), [B]);
    // A clean exit is never taken back.
    resetLaunches();
    const clean = (await b.spawn({ ...FRESH, account: B })).json?.sessionId as string;
    die(0);
    assert.equal(launchesOf(clean).length, 1);
  })));

  /* --------------------------------------------------------------- neighbours */

  check(await testAsync('two continues of one session at once, for B and for A: one child, the other 409', () => bed(async b => {
    const both = await Promise.all([b.spawn({ resume: ON_A, account: B }), b.spawn({ resume: ON_A, account: A })]);
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
    assert.equal(b.calls.length, 1);
  })));

  check(await testAsync('a trimmed launch lists the plugins in the environment of its own account', () => bed(async b => {
    const listed: Array<string | undefined> = [];
    setPluginLister(async (_bin, _cwd, env) => { listed.push(env.CLAUDE_CONFIG_DIR); return '[]'; });
    assert.equal((await b.spawn({ ...FRESH, account: B, trimPlugins: true })).status, 200);
    assert.equal((await b.spawn({ ...FRESH, account: A, trimPlugins: true })).status, 200);
    assert.deepEqual(listed, [b.folderB, undefined]);
  })));

  /* ------------------------------------------------------------------ copies */

  /** A finished terminal session named "Fix it" on A. */
  const TERM = '44444444-4444-4444-8444-444444444444';
  const plantTerm = (b: Bed, iso = '2026-07-01T10:00:00Z', entrypoint = 'cli'): string => b.h.plant(TERM, [
    { type: 'session-owner', accountUuid: A, sessionId: TERM },
    { uuid: 'u1', type: 'user', entrypoint, cwd: b.h.home, permissionMode: 'plan', timestamp: iso, message: { role: 'user', content: 'hello' } },
    { type: 'custom-title', customTitle: 'Fix it', sessionId: TERM }
  ]);

  for (const serverOnB of [false, true]) {
    check(await testAsync(`copy: a new session of its own on the account asked for (server on ${serverOnB ? 'B' : 'the main one'})`, () => bed(async b => {
      const file = plantTerm(b);
      const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
      const onB = await b.spawn({ resume: TERM, account: B, copy: true });
      const onA = await b.spawn({ resume: TERM, account: A, copy: true });
      assert.deepEqual([onB.status, onA.status], [200, 200], JSON.stringify([onB.json, onA.json]));
      const id = onB.json?.sessionId as string;
      assert.notEqual(id, TERM);
      assert.deepEqual(b.calls[0]!.args.slice(0, 9), ['-p', '--resume', TERM, '--fork-session', '--session-id', id, '--permission-mode', 'plan', '-n']);
      assert.equal(b.calls[0]!.args[9], 'Copy of Fix it');
      assert.equal(b.calls[0]!.env.CLAUDE_CONFIG_DIR, b.folderB);
      assert.ok(!('CLAUDE_CONFIG_DIR' in b.calls[1]!.env));
      const entry = listLaunching().find(l => l.sessionId === id);
      assert.ok(entry && !entry.resume, 'followed like a new session');
      assert.deepEqual(JSON.parse(logLines(b.h)[0]!), { sessionId: id, accountUuid: B, atMs: entry.startedAtMs, copyOf: TERM });
      assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs], before, 'the original is only read');
    }, { serverOnB })));
  }

  check(await testAsync('copy: refused while the original is working, whatever the request says', () => bed(async b => {
    plantTerm(b, new Date().toISOString());
    await refused(b, { resume: TERM, account: B, copy: true }, 'session is still running');
    await refused(b, { resume: '55555555-5555-4555-8555-555555555555', account: B, copy: true }, 'unknown session', 400);
    plantTerm(b);
    await refused(b, { resume: TERM, account: C, copy: true }, 'unknown account');
  })));

  check(await testAsync('copy: a session the desktop app holds can be copied, not continued', () => bed(async b => {
    plantTerm(b, undefined, 'claude-desktop');
    const dir = path.join(b.h.home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', A, 'org');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'local_x.json'), JSON.stringify({ cliSessionId: TERM, isArchived: false }));
    resetArchivedCache();
    await refused(b, { resume: TERM, account: B }, 'only dashboard sessions can be resumed', 400);
    assert.equal((await b.spawn({ resume: TERM, account: B, copy: true })).status, 200);
  })));

  check(await testAsync('copy: two clicks at once make one copy per account', () => bed(async b => {
    plantTerm(b);
    const both = await Promise.all([1, 2].map(() => b.spawn({ resume: TERM, account: B, copy: true })));
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
    assert.equal(both.find(r => r.status === 409)?.json?.error, 'already resuming');
    assert.equal((await b.spawn({ resume: TERM, account: A, copy: true })).status, 200);
  })));

  check(await testAsync('copy: keeps the plugin set of the original, also for the replies that follow', () => bed(async b => {
    plantTerm(b);
    writeTrimFile(TERM, { 'caveman@caveman': false });
    const id = (await b.spawn({ resume: TERM, account: B, copy: true })).json?.sessionId as string;
    const args = b.calls[0]!.args;
    const file = args[args.indexOf('--settings') + 1]!;
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { enabledPlugins: { 'caveman@caveman': false } });
    assert.equal(file, existingTrimFile(id));
  })));

  check(await testAsync('copy: its spend starts at the copy, on both routes', () => bed(async b => {
    plantTerm(b);
    const id = (await b.spawn({ resume: TERM, account: B, copy: true })).json?.sessionId as string;
    const atMs = launchesOf(id)[0]!.atMs;
    const turn = (n: number, ms: number): object => ({
      uuid: `t${n}`, type: 'assistant', entrypoint: 'sdk-cli', cwd: b.h.home, timestamp: new Date(ms).toISOString(),
      message: { id: `m${n}`, role: 'assistant', model: 'claude-opus-5-6', content: [], usage: { input_tokens: 10 ** n, output_tokens: 0 } }
    });
    b.h.plant(id, [turn(3, atMs - 5000), turn(2, atMs - 1000), turn(1, atMs + 1000)]);
    b.h.plant(ON_A, [turn(3, atMs - 5000), turn(1, atMs + 1000)]);
    assert.equal((await b.h.req(`/api/sessions/${id}/spend`)).json?.main, 10);
    assert.equal((await b.h.req(`/api/sessions/${ON_A}/spend`)).json?.main, 1010);
  })));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
