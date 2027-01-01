/**
 * `GET /api/sessions/:id/proposals` and the two writes on one proposal, driven through the real route table with a fake child in place of `claude`.
 *
 * Two mistakes matter most here, and most cases are about one of them: the same task started twice from the dashboard, and a request that chooses the folder
 * or the text that gets launched.
 */
import assert from 'node:assert';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { knownAccounts, setDefaultAccount } from '../../server/lib/account-store.js';
import { appSessionsRoot, desktopSweeps, resetArchivedCache } from '../../server/lib/archived.js';
import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { encodeProjectDir } from '../../server/lib/management.js';
import { resetProposalsCache } from '../../server/lib/proposals.js';
import {
  FAIL_TTL_MS, MAX_LAUNCHING, SUGGEST_MARKER_PROMPT, adoptLaunched, launch, listLaunching, resetLaunches, resetSpawnProbe, setSpawner
} from '../../server/lib/spawn.js';
import { STARTED_TASKS_FILE } from '../../server/lib/started-tasks.js';
import { resetTaskFolders } from '../../server/lib/task-folder.js';
import type { TaskProposal } from '../../shared/types.js';
import { testAsync, withServer, type Harness, type Reply } from '../api-harness.js';
import { failListings, failReads } from '../fs-bytes.js';
import { hangDrive } from '../hung-drive.js';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const A = 'task_1a2b3c4d', B = 'task_5e6f7a8b', C = 'task_0a0b0c0d';
const LOCAL = 'local_33333333-3333-4333-8333-333333333333';
const ENV = 'CLAUDE_BIN=/bin/echo\nSHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SEC = 1000, MIN = 60_000, DAY = 86_400_000;
const START = 'mcp__ccd_session__start_session', DISMISS = 'mcp__ccd_session__dismiss_task';

/* ------------------------------------------------------------- the bed */

class FakeChild extends EventEmitter {
  written = '';
  stdin = Object.assign(new EventEmitter(), { write: (s: string): boolean => { this.written += s; return true; }, end: (): void => undefined });
  stderr = new EventEmitter();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(): boolean { return true; }
  unref(): this { return this; }
  /** Ends the way a real child does: its code is set before `exit` fires. */
  end(code: number, stderr = ''): void {
    if (stderr) this.stderr.emit('data', stderr);
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

interface Call { args: string[]; cwd: string; child: FakeChild }

interface Bed {
  h: Harness;
  calls: Call[];
  /** The proposing session's checkout: `<home>/work/billing-api`, with a `.git` folder. */
  repo: string;
  store: string;
  list(id?: string): Promise<TaskProposal[]>;
  start(taskId?: string, opts?: { id?: string; body?: string; headers?: Record<string, string> }): Promise<Reply>;
  hide(taskId?: string, opts?: { id?: string; headers?: Record<string, string> }): Promise<Reply>;
}

function reset(): void {
  resetLaunches();
  resetSpawnProbe();
  resetArchivedCache();
  resetProposalsCache();
  resetTaskFolders();
}

/** What a restart leaves: every answer held in memory is gone, the files are not. */
const restart = reset;

async function bed(fn: (b: Bed) => Promise<void>, env = ENV, onSpawn: (child: FakeChild) => void = () => undefined): Promise<void> {
  const prevDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  reset();
  try {
    await withServer(env, async h => {
      const calls: Call[] = [];
      setSpawner((_command, args, options) => {
        const child = new FakeChild();
        calls.push({ args: args.slice(), cwd: String(options.cwd), child });
        onSpawn(child);
        return child as unknown as ChildProcess;
      });
      const repo = path.join(h.home, 'work', 'billing-api');
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      const post = (what: string) => (taskId = A, { id = ID, body, headers }: { id?: string; body?: string; headers?: Record<string, string> } = {}) =>
        h.req(`/api/sessions/${id}/proposals/${taskId}/${what}`, { method: 'POST', body, headers });
      await fn({
        h, calls, repo, store: path.join(h.home, STARTED_TASKS_FILE), start: post('start'), hide: post('hide'),
        list: async (id = ID) => {
          const reply = await h.req(`/api/sessions/${id}/proposals`);
          assert.equal(reply.status, 200, reply.raw);
          assert.equal(reply.json?.id, id);
          return reply.json!.proposals as TaskProposal[];
        }
      });
    });
  } finally {
    setSpawner(null);
    reset();
    if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevDir;
  }
}

/* ------------------------------------------------------- transcript records */

let seq = 0;
const iso = (atMs: number): string => new Date(atMs).toISOString();
const ago = (ms: number): number => Date.now() - ms;

function called(name: string, input: Record<string, unknown>, text: string, cwd: string | undefined, atMs: number): unknown[] {
  const id = `toolu_${++seq}`;
  return [
    { type: 'assistant', cwd, timestamp: iso(atMs), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    {
      type: 'user', cwd, timestamp: iso(atMs),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] }
    }
  ];
}

const proposed = (taskId: string, cwd: string | undefined, input: Record<string, unknown> = {}, atMs = ago(MIN)): unknown[] => {
  const full = {
    initiation: 'own_initiative', title: 'Build invoice export', prompt: 'Add the export.', background: 'Asked for in May.', use_worktree: false, ...input
  };
  return called(START, full, `Proposed "${full.title}" (task_id: ${taskId}). The user sees a card.`, cwd, atMs);
};
const withdrawn = (taskId: string, cwd: string): unknown[] =>
  called(DISMISS, { task_id: taskId }, `Task ${taskId} withdrawn — the chip is no longer shown.`, cwd, ago(30 * SEC));
const typed = (text: string, atMs: number): unknown => ({ type: 'user', timestamp: iso(atMs), message: { role: 'user', content: text } });
const startedNote = (taskId: string, local = LOCAL): string =>
  `<system-reminder>\nThe user started your proposal ${taskId} ("Build invoice export") as session ${local}. It runs on its own.\n</system-reminder>`;

const append = (file: string, ...records: unknown[]): void => fs.appendFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''));

/** The app's record of the session `local`; `more` adds fields, or is the whole text of a broken one. */
function appRecord(h: Harness, local: string, cliSessionId?: string, more: Record<string, unknown> | string = {}): string {
  const file = path.join(appSessionsRoot(h.home), 'account-1', 'org-1', `${local}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof more === 'string' ? more : JSON.stringify({ sessionId: local, cliSessionId, isArchived: false, ...more }));
  return file;
}

/** What the app writes the moment a proposal is started there, long before the reminder reaches the transcript. */
const startedFrom = (taskId: string, createdAt = ago(0)): Record<string, unknown> =>
  ({ createdAt, spawnedFrom: { sessionId: 'local_00000000-0000-4000-8000-000000000000', taskId, title: 'Build invoice export', sideSession: true } });

/** The app's records that `fn` opens, by any way of opening a file. */
async function recordsOpened(fn: () => Promise<unknown>): Promise<string[]> {
  const opened: string[] = [];
  const watch = failReads(p => { if (path.basename(p).startsWith('local_')) opened.push(path.basename(p, '.json')); return false; });
  try { await fn(); } finally { watch.restore(); }
  return opened.sort();
}

/** A transcript in the project folder of a session that ran in `cwd`. */
function plantIn(h: Harness, cwd: string, id: string): string {
  const file = path.join(h.home, '.claude', 'projects', encodeProjectDir(cwd), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd, timestamp: iso(ago(0)), message: { role: 'user', content: 'Add the export.' } }) + '\n');
  return file;
}

const putStore = (b: Bed, tasks: Record<string, unknown>): void => fs.writeFileSync(b.store, JSON.stringify({ tasks }));
const readStore = (b: Bed): Record<string, Record<string, unknown>> => JSON.parse(fs.readFileSync(b.store, 'utf8')).tasks;

const answer = (r: Reply): [number, unknown] => [r.status, r.json?.error];
const LATE = 'The session did not start.';
const NO_STORE = 'The dashboard can’t read its list of started tasks. Start it in the desktop app.';

/** A linked worktree of `b.repo`. */
function worktree(b: Bed): string {
  const wt = path.join(b.repo, '.worktrees', 'ledger');
  const gitdir = path.join(b.repo, '.git', 'worktrees', 'ledger');
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
  return wt;
}

/* --------------------------------------------------------------- the cases */

export async function run(): Promise<number> {
  console.log('\n=== /api/sessions/:id/proposals ===\n');
  let ok = 0, total = 0;
  const it = async (name: string, fn: () => Promise<void>): Promise<void> => { total++; if (await testAsync(name, fn)) ok++; };

  /* ---- the list */

  await it('an open proposal lists every field of the contract, and nothing else', () => bed(async b => {
    const atMs = ago(MIN);
    b.h.plant(ID, proposed(A, b.repo, {}, atMs));
    assert.deepStrictEqual(await b.list(), [{
      taskId: A, title: 'Build invoice export', brief: 'Add the export.\n\nBackground (from the session that proposed this one):\nAsked for in May.',
      proposedAt: iso(atMs), project: 'billing-api', folder: null, newWorktree: false, baseNote: null, state: 'open', startedIn: null, sessionId: null,
      startError: null, blocked: null
    }]);
  }));

  await it('a session with no proposal is an empty list; a bad id is 400 and an unknown session 404, both marked as errors', () => bed(async b => {
    b.h.plant(ID);
    assert.deepStrictEqual(await b.list(), []);
    for (const [id, status] of [['bad%20id', 400], [OTHER_ID, 404]] as const) {
      const r = await b.h.req(`/api/sessions/${id}/proposals`);
      assert.equal(r.status, status);
      assert.deepStrictEqual([r.json?.error, r.json?.proposals], [true, []]);
    }
  }));

  await it('newest first; seven days and a second old is gone, closed is gone', () => bed(async b => {
    b.h.plant(ID, [
      ...proposed(C, b.repo, {}, ago(7 * DAY + SEC)), ...proposed(A, b.repo, {}, ago(7 * DAY - MIN)), ...proposed(B, b.repo, {}, ago(MIN)),
      ...proposed('task_ffffffff', b.repo), ...withdrawn('task_ffffffff', b.repo)
    ]);
    assert.deepStrictEqual((await b.list()).map(t => t.taskId), [B, A]);
  }));

  await it('a worktree: named after its repository, a new one by default, and the note when there is an origin', () => bed(async b => {
    const wt = worktree(b);
    b.h.plant(ID, [
      ...proposed(A, wt, { use_worktree: undefined }, ago(3 * MIN)), ...proposed(B, wt, { use_worktree: true, source_branch: 'release/2' }, ago(2 * MIN)),
      ...proposed(C, wt)
    ]);
    const shape = (t: TaskProposal) => [t.taskId, t.project, t.folder, t.newWorktree, t.baseNote];
    const ASKED = 'asked to start from release/2, which the dashboard can’t choose';
    assert.deepStrictEqual((await b.list()).map(shape), [
      [C, 'billing-api', '.worktrees/ledger', false, null], [B, 'billing-api', '.worktrees/ledger', true, ASKED],
      [A, 'billing-api', '.worktrees/ledger', true, null]
    ]);
    fs.writeFileSync(path.join(b.repo, '.git', 'packed-refs'), 'abc refs/remotes/origin/main\n');
    resetTaskFolders();
    assert.equal((await b.list())[2]!.baseNote, 'starts from the default branch, not from this session’s branch');
  }));

  await it('started in the app: the app’s id becomes the transcript’s, or null when no record knows it', () => bed(async b => {
    b.h.plant(ID, [...proposed(A, b.repo), typed(`${startedNote(A)}\nthanks`, ago(30 * SEC))]);
    const line = async () => (await b.list()).map(t => [t.state, t.startedIn, t.sessionId]);
    assert.deepStrictEqual(await line(), [['started', 'app', null]]);
    appRecord(b.h, LOCAL, OTHER_ID);
    assert.deepStrictEqual(await line(), [['started', 'app', OTHER_ID]], 'text typed in the record that carries the reminder does not end the line');
  }));

  await it('a started one leaves the list with the next typed message, and after seven days', () => bed(async b => {
    const file = b.h.plant(ID, [...proposed(A, b.repo, {}, ago(6 * DAY)), ...proposed(B, b.repo, {}, ago(6 * DAY))]);
    putStore(b, {
      [A]: { state: 'started', sessionId: OTHER_ID, atMs: ago(7 * DAY + SEC) }, [B]: { state: 'started', sessionId: OTHER_ID, atMs: ago(MIN) }
    });
    b.h.plant(OTHER_ID);
    assert.deepStrictEqual((await b.list()).map(t => [t.taskId, t.state, t.startedIn, t.sessionId]), [[B, 'started', 'dashboard', OTHER_ID]]);
    append(file, { type: 'user', timestamp: iso(ago(20 * SEC)), message: { role: 'user', content: '<system-reminder>\na note\n</system-reminder>' } });
    assert.equal((await b.list()).length, 1, 'a reminder is not typed');
    append(file, typed('next', ago(10 * SEC)));
    assert.deepStrictEqual(await b.list(), []);
  }));

  await it('each blocked reason in the list, what a start of it answers, and that it can be hidden', async () => {
    const FORK = 'This task needs the whole conversation. Start it in the desktop app.';
    const PLACE = 'This task runs somewhere else. Start it in the desktop app.';
    const LONG = 'This task’s text is over 16,000 characters. Start it in the desktop app.';
    const NO_FOLDER = 'This task’s folder is unknown. Start it in the desktop app.';
    const own: [string, Record<string, unknown>, boolean][] = [
      [FORK, { context: 'fork' }, true], [PLACE, { cwd: '/elsewhere' }, true], [PLACE, { target: 'cloud' }, true], [LONG, { prompt: 'x'.repeat(16_001) }, true],
      [NO_FOLDER, {}, false]
    ];
    for (const [why, input, hasCwd] of own) await bed(async b => {
      b.h.plant(ID, proposed(A, hasCwd ? b.repo : undefined, input));
      const [t] = await b.list();
      assert.equal(t!.blocked, why);
      assert.ok(t!.brief.length <= 16_000);
      assert.deepStrictEqual(answer(await b.start()), [400, why]);
      assert.equal(b.calls.length, 0);
      assert.equal((await b.hide()).status, 204);
      assert.deepStrictEqual(await b.list(), []);
    });
    await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      assert.equal((await b.list())[0]!.blocked, 'This dashboard can’t start sessions. Start it in the desktop app.');
      assert.deepStrictEqual(answer(await b.start()), [404, 'spawn unavailable']);
      assert.equal((await b.hide()).status, 204);
    }, ENV.replace('/bin/echo', '/no/such/claude'));
    await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      assert.equal((await b.list())[0]!.blocked, 'Remote answers are off, so nothing can be started here.');
      assert.deepStrictEqual(answer(await b.start()), [404, 'remote answers disabled']);
      assert.deepStrictEqual(answer(await b.hide()), [404, 'remote answers disabled']);
      assert.ok(!fs.existsSync(b.store));
    }, `${ENV}REMOTE_ANSWER=false\n`);
  });

  /* ---- a start */

  await it('a start launches exactly the recorded brief in the recorded checkout, and answers the new id', () => bed(async b => {
    const sub = path.join(b.repo, 'server', 'lib');
    fs.mkdirSync(sub, { recursive: true });
    b.h.plant(ID, proposed(A, sub));
    const r = await b.start();
    assert.equal(r.status, 200, r.raw);
    assert.deepStrictEqual(Object.keys(r.json!), ['sessionId']);
    const id = String(r.json!.sessionId);
    assert.match(id, UUID_RE);
    assert.equal(b.calls.length, 1);
    const { args, cwd, child } = b.calls[0]!;
    assert.equal(cwd, b.repo, 'the checkout root, not the subfolder');
    assert.equal(child.written, 'Add the export.\n\nBackground (from the session that proposed this one):\nAsked for in May.');
    assert.deepStrictEqual(args, [
      '-p', '--session-id', id, '--permission-mode', 'auto', '--permission-prompt-tool', 'stdio', '--disallowedTools', 'EnterPlanMode,ExitPlanMode',
      '-n', 'Build invoice export', '--remote-control', 'Build invoice export'
    ]);
    assert.deepStrictEqual((await b.list()).map(t => [t.state, t.startedIn, t.sessionId, t.startError]), [['started', 'dashboard', id, null]]);
  }));

  await it('a worktree of its own: launched in the linked worktree, --worktree last, the mode clamped, the marker setting followed', () => bed(async b => {
    const wt = worktree(b);
    const ignored = { model: 'opus', effort: 'max', permission_mode: 'bypassPermissions', name: 'x', branch_name: 'y' };
    b.h.plant(ID, proposed(A, wt, { use_worktree: true, title: '修正', ...ignored }));
    assert.equal((await b.h.req('/api/settings', { method: 'POST', body: JSON.stringify({ suggestionSource: 'marker' }) })).status, 200);
    const r = await b.start();
    assert.equal(r.status, 200, r.raw);
    const { args, cwd } = b.calls[0]!;
    assert.equal(cwd, wt);
    const name = args.at(-1)!;
    assert.match(name, /^task-[a-z0-9]{4}$/);
    assert.deepStrictEqual(args, [
      '-p', '--session-id', r.json!.sessionId, '--permission-mode', 'plan', '--permission-prompt-tool', 'stdio',
      '--disallowedTools', 'EnterPlanMode,ExitPlanMode', '--remote-control', '--append-system-prompt', SUGGEST_MARKER_PROMPT,
      '--system-prompt-snapshot', 'off', '--worktree', name
    ]);
  }, `${ENV}SPAWN_MAX_PERMISSION=plan\n`));

  await it('a body that names a project, a prompt, a folder or a model changes nothing, and neither does one that is no JSON', async () => {
    const evil = { project: 'x', prompt: 'evil', background: 'z', cwd: '/', path: '/', model: 'opus', worktree: 'w', permissionMode: 'bypassPermissions' };
    const bodies = [JSON.stringify(evil), '{nope'];
    for (const body of bodies) await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      const r = await b.start(A, { body });
      assert.equal(r.status, 200, r.raw);
      const { args, cwd, child } = b.calls[0]!;
      assert.equal(cwd, b.repo);
      assert.equal(child.written, 'Add the export.\n\nBackground (from the session that proposed this one):\nAsked for in May.');
      assert.ok(!args.some(a => ['opus', '--model', '--worktree', 'bypassPermissions'].includes(a)), args.join(' '));
    });
  });

  await it('a second start is 409 with the first session’s id, after a restart too; so is a hide', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const sessionId = (await b.start()).json!.sessionId;
    const conflict = { error: 'already started', startedIn: 'dashboard', sessionId };
    for (const again of [() => b.start(), () => b.hide(), () => { restart(); return b.start(); }, () => b.hide()]) {
      const r = await again();
      assert.equal(r.status, 409);
      assert.deepStrictEqual(r.json, conflict);
    }
    assert.equal(b.calls.length, 1);
  }));

  await it('starts sent together launch once', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const replies = await Promise.all(Array.from({ length: 5 }, () => b.start()));
    assert.deepStrictEqual(replies.map(r => r.status).sort(), [200, 409, 409, 409, 409]);
    assert.equal(b.calls.length, 1);
    const id = replies.find(r => r.status === 200)!.json!.sessionId;
    for (const r of replies) assert.equal(r.json!.sessionId, id);
  }));

  await it('started in the app, in a record written just before the start: 409 app, whether or not the record knows the session', () => bed(async b => {
    const file = b.h.plant(ID, proposed(A, b.repo));
    assert.equal((await b.list())[0]!.state, 'open');
    append(file, typed(startedNote(A), ago(0)));
    assert.deepStrictEqual((await b.start()).json, { error: 'already started', startedIn: 'app', sessionId: null });
    appRecord(b.h, LOCAL, OTHER_ID);
    for (const r of [await b.start(), await b.hide()]) {
      assert.equal(r.status, 409);
      assert.deepStrictEqual(r.json, { error: 'already started', startedIn: 'app', sessionId: OTHER_ID });
    }
    assert.equal(b.calls.length, 0);
  }));

  await it('a start made in the app while the folder is being asked is still seen', () => bed(async b => {
    const file = b.h.plant(ID, proposed(A, b.repo));
    const drive = hangDrive(b.repo);
    try {
      const reply = b.start();
      await new Promise(r => setTimeout(r, 300));
      append(file, typed(startedNote(A), ago(0)));
      await drive.answer();
      assert.deepStrictEqual(answer(await reply), [409, 'already started']);
    } finally { drive.restore(); }
    assert.equal(b.calls.length, 0);
  }));

  /* ---- started in the app, known from the app's own record */

  const line = async (b: Bed): Promise<unknown[]> => (await b.list()).map(t => [t.taskId, t.state, t.startedIn, t.sessionId]);
  const inApp = { error: 'already started', startedIn: 'app', sessionId: OTHER_ID };

  await it('a record of the app names the task and no reminder has come: started in the app, and 409 for a start and a hide', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    appRecord(b.h, LOCAL, undefined, startedFrom(A));
    assert.deepStrictEqual(await line(b), [[A, 'started', 'app', null]], 'before the session has a transcript');
    appRecord(b.h, LOCAL, OTHER_ID, startedFrom(A));
    assert.deepStrictEqual(await line(b), [[A, 'started', 'app', OTHER_ID]]);
    restart();
    for (const r of [await b.start(), await b.hide()]) assert.deepStrictEqual([r.status, r.json], [409, inApp]);
    assert.equal(b.calls.length, 0);
    assert.ok(!fs.existsSync(b.store));
  }));

  await it('a record that appears between the list and the start, or while the folder is being asked, is 409', async () => {
    await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      assert.equal((await b.list())[0]!.state, 'open');
      appRecord(b.h, LOCAL, OTHER_ID, startedFrom(A));
      assert.deepStrictEqual((await b.start()).json, inApp);
      assert.equal(b.calls.length, 0);
    });
    await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      const drive = hangDrive(b.repo);
      try {
        const reply = b.start();
        await new Promise(r => setTimeout(r, 300));
        appRecord(b.h, LOCAL, OTHER_ID, startedFrom(A));
        await drive.answer();
        assert.deepStrictEqual((await reply).json, inApp);
      } finally { drive.restore(); }
      assert.equal(b.calls.length, 0);
    });
  });

  await it('the record’s time is when it was started, until a reminder gives its own', () => bed(async b => {
    const file = b.h.plant(ID, [...proposed(A, b.repo, {}, ago(10 * MIN)), typed('meanwhile', ago(8 * MIN))]);
    appRecord(b.h, LOCAL, OTHER_ID, startedFrom(A, ago(5 * MIN)));
    assert.deepStrictEqual(await line(b), [[A, 'started', 'app', OTHER_ID]], 'typed before the start');
    append(file, typed('and this', ago(2 * MIN)));
    assert.deepStrictEqual(await line(b), [], 'typed after it');
    append(file, typed(`${startedNote(A)}\nthanks`, ago(MIN)));
    assert.deepStrictEqual(await line(b), [[A, 'started', 'app', OTHER_ID]], 'the reminder’s time');
  }));

  await it('a record of another task, or one that cannot be used, changes nothing', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    appRecord(b.h, 'local_1', OTHER_ID, startedFrom(B));
    appRecord(b.h, 'local_2', OTHER_ID, `{"isArchived":false,"spawnedFrom":{"taskId":"${A}"`);
    appRecord(b.h, 'local_3', OTHER_ID, { spawnedFrom: A });
    fs.mkdirSync(path.join(appSessionsRoot(b.h.home), 'account-1', 'org-1', 'local_4.json'));
    assert.deepStrictEqual(await line(b), [[A, 'open', null, null]]);
    assert.equal((await b.start()).status, 200);
  }));

  await it('opens the records touched since the oldest open proposal, once, and none when no proposal is open', () => bed(async b => {
    const file = b.h.plant(ID, [
      ...proposed(C, b.repo, {}, ago(8 * DAY)), ...proposed(A, b.repo, {}, ago(2 * DAY)), ...proposed(B, b.repo, {}, ago(MIN))
    ]);
    const old = appRecord(b.h, 'local_1', OTHER_ID, startedFrom(A)), since = appRecord(b.h, 'local_2', OTHER_ID);
    fs.utimesSync(old, new Date(ago(3 * DAY)), new Date(ago(3 * DAY)));
    fs.utimesSync(since, new Date(ago(DAY)), new Date(ago(DAY)));
    let seen: TaskProposal[] = [];
    const list = () => recordsOpened(async () => { seen = await b.list(); });
    assert.deepStrictEqual(await list(), ['local_2']);
    assert.deepStrictEqual(seen.map(t => t.state), ['open', 'open']);
    assert.deepStrictEqual(await list(), []);
    append(file, ...withdrawn(A, b.repo), ...withdrawn(B, b.repo));
    resetArchivedCache();
    assert.deepStrictEqual(await list(), []);
    assert.deepStrictEqual(seen, []);
  }));

  await it('a start from here that left nothing, and then one in the app: started in the app', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    putStore(b, { [A]: { state: 'started', sessionId: ID.replaceAll('1', '9'), atMs: ago(61 * SEC) } });
    appRecord(b.h, LOCAL, OTHER_ID, startedFrom(A));
    assert.deepStrictEqual(await line(b), [[A, 'started', 'app', OTHER_ID]]);
    assert.deepStrictEqual((await b.start()).json, inApp);
  }));

  await it('ids no record knows cost one look at the app’s store for all of them, and none for a proposal over seven days old', () => bed(async b => {
    const noted = (taskId: string, n: number, atMs: number): unknown[] =>
      [...proposed(taskId, b.repo, {}, atMs), typed(startedNote(taskId, `local_0000000${n}-0000-4000-8000-000000000000`), atMs + SEC)];
    b.h.plant(ID, [A, B, C].flatMap((id, n) => noted(id, n, ago(MIN))));
    b.h.plant(OTHER_ID, [...noted(A, 1, ago(8 * DAY)), ...noted(B, 2, ago(20 * DAY))]);
    assert.equal((await b.list()).length, 3);
    assert.equal(desktopSweeps(), 1);
    resetArchivedCache();
    assert.deepStrictEqual(await b.list(OTHER_ID), []);
    for (const act of [b.start, b.hide]) assert.deepStrictEqual(answer(await act(A, { id: OTHER_ID })), [409, 'already started']);
    assert.equal(desktopSweeps(), 0);
    assert.deepStrictEqual(answer(await b.start()), [409, 'already started']);
    assert.equal(desktopSweeps(), 1);
  }));

  await it('the gates: each refuses alone', () => bed(async b => {
    b.h.plant(ID, [...proposed(A, b.repo), ...proposed(B, b.repo), ...withdrawn(B, b.repo), ...proposed(C, b.repo, {}, ago(7 * DAY + SEC))]);
    b.h.plant(OTHER_ID);
    const away = { 'X-Forwarded-For': '203.0.113.7' };
    for (const act of [b.start, b.hide]) {
      assert.deepStrictEqual(answer(await act(A, { headers: away })), [403, 'read-only from this network']);
      assert.deepStrictEqual(answer(await act(A, { id: 'bad%20id' })), [400, 'bad id']);
      for (const bad of ['task_1A2B3C4D', 'task_1a2b3c4', 'task_1a2b3c4dd', '__proto__', 'x']) {
        assert.deepStrictEqual(answer(await act(bad)), [400, 'bad task id'], bad);
      }
      assert.deepStrictEqual(answer(await act(A, { id: '99999999-9999-4999-8999-999999999999' })), [404, 'unknown session']);
      assert.deepStrictEqual(answer(await act(A, { id: OTHER_ID })), [404, 'unknown task'], 'proposed by another session');
      for (const over of [B, C]) assert.deepStrictEqual(answer(await act(over)), [409, 'no longer open']);
    }
    assert.equal((await b.h.req(`/api/sessions/${ID}/proposals/${A}/start`)).status, 405);
    assert.equal(b.calls.length, 0);
    assert.ok(!fs.existsSync(b.store));
    assert.equal((await b.start()).status, 200, 'the same request with every gate open');
  }));

  await it('the launch rail is 429 and nothing is written down', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const busy = { dirName: 'd', name: 'd', path: b.h.home, lastActiveMs: 0 };
    for (let i = 0; i < MAX_LAUNCHING; i++) launch(b.h.cfg, busy, { prompt: 'x', permissionMode: 'auto' });
    b.calls.length = 0;
    assert.deepStrictEqual(answer(await b.start()), [429, 'too many launches in flight']);
    assert.equal(b.calls.length, 0);
    assert.equal((await b.list())[0]!.state, 'open');
    resetLaunches();
    assert.equal((await b.start()).status, 200);
  }));

  await it('the account check refuses a start, and nothing is written down', () => bed(async b => {
    const uuids = ['aaaaaaaa-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
    fs.writeFileSync(path.join(b.h.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuids[0] } }));
    fs.mkdirSync(path.join(b.h.home, '.claude-b'));
    fs.writeFileSync(path.join(b.h.home, '.claude-b', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuids[1] } }));
    knownAccounts();
    setDefaultAccount(uuids[1]!);
    fs.writeFileSync(path.join(b.h.home, '.claude', 'dashboard', 'accounts.json'), '{nope');
    b.h.plant(ID, proposed(A, b.repo));
    const [status, error] = answer(await b.start());
    assert.equal(status, 409);
    assert.match(String(error), /^the default account cannot be read/);
    assert.equal(b.calls.length, 0);
    assert.equal((await b.list())[0]!.state, 'open');
  }));

  await it('no .git anywhere launches in the cwd; a folder that is gone lists and is 400', () => bed(async b => {
    const plain = path.join(b.h.home, 'notes');
    fs.mkdirSync(plain);
    const gone = path.join(b.repo, '.worktrees', 'removed', 'client');
    b.h.plant(ID, [...proposed(A, plain, {}, ago(2 * MIN)), ...proposed(B, gone)]);
    assert.deepStrictEqual((await b.list()).map(t => [t.project, t.folder, t.blocked]), [['billing-api', '.worktrees/removed', null], ['notes', null, null]]);
    assert.deepStrictEqual(answer(await b.start(B)), [400, 'The folder this task was proposed in can’t be found.']);
    assert.ok(!fs.existsSync(b.store));
    assert.equal((await b.start(A)).status, 200);
    assert.equal(b.calls[0]!.cwd, plain);
  }));

  await it('a folder whose drive does not answer lists and is 503, with no synchronous read of it', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const drive = hangDrive(b.repo);
    try {
      const [t] = await b.list();
      assert.deepStrictEqual([t!.project, t!.blocked], ['billing-api', null]);
      assert.deepStrictEqual(answer(await b.start()), [503, 'The folder this task was proposed in did not answer. Try again in a moment.']);
      assert.deepStrictEqual(drive.touched, []);
    } finally { await drive.answer(); drive.restore(); }
    assert.equal(b.calls.length, 0);
    assert.equal((await b.start()).status, 200);
  }));

  /* ---- hide */

  await it('hide takes it off the list, twice is 204, and a start after it works and replaces it', () => bed(async b => {
    b.h.plant(ID, [...proposed(A, b.repo, {}, ago(2 * MIN)), ...proposed(B, b.repo)]);
    const first = await b.hide();
    assert.deepStrictEqual([first.status, first.raw], [204, '']);
    assert.deepStrictEqual((await b.list()).map(t => t.taskId), [B]);
    assert.equal((await b.hide()).status, 204);
    restart();
    assert.deepStrictEqual((await b.list()).map(t => t.taskId), [B]);
    assert.equal((await b.start()).status, 200);
    assert.deepStrictEqual((await b.list()).map(t => [t.taskId, t.state]), [[B, 'open'], [A, 'started']]);
  }));

  await it('a hidden one that was then started in the app stays off the list, and is 409 for both', () => bed(async b => {
    const file = b.h.plant(ID, proposed(A, b.repo));
    assert.equal((await b.hide()).status, 204);
    append(file, typed(startedNote(A), ago(0)));
    assert.deepStrictEqual(await b.list(), []);
    for (const act of [b.start, b.hide]) assert.deepStrictEqual(answer(await act()), [409, 'already started']);
    assert.equal(b.calls.length, 0);
  }));

  /* ---- a launch that fails */

  const open = async (b: Bed): Promise<unknown[]> => (await b.list()).map(t => [t.state, t.startedIn, t.sessionId, t.startError]);

  await it('a launch that fails at once is 500, lists open with the reason, still does after a restart, and can be started again', async () => {
    let broken = true;
    await bed(async b => {
      b.h.plant(ID, proposed(A, b.repo));
      assert.deepStrictEqual(answer(await b.start()), [500, LATE]);
      assert.deepStrictEqual(await open(b), [['open', null, null, 'spawn E2BIG']]);
      restart();
      assert.deepStrictEqual(await open(b), [['open', null, null, 'spawn E2BIG']]);
      broken = false;
      const r = await b.start();
      assert.equal(r.status, 200);
      assert.deepStrictEqual(await open(b), [['started', 'dashboard', r.json!.sessionId, null]], 'the new start clears the old reason');
    }, ENV, () => { if (broken) throw new Error('spawn E2BIG'); });
  });

  await it('a launch that fails later: the same, noticed by the next start alone as well', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const first = (await b.start()).json!.sessionId;
    b.calls[0]!.child.end(1, 'Invalid API key');
    assert.deepStrictEqual(await open(b), [['open', null, null, 'Invalid API key']]);
    assert.equal(readStore(b)[A]!.state, 'failed');
    restart();
    assert.deepStrictEqual(await open(b), [['open', null, null, 'Invalid API key']]);
    const second = (await b.start()).json!.sessionId;
    assert.notEqual(second, first);
    b.calls[1]!.child.end(1, 'again');
    const third = await b.start();
    assert.equal(third.status, 200, 'no list in between');
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', third.json!.sessionId, null]]);
    b.calls[2]!.child.end(1, 'once more');
    assert.equal((await b.hide()).status, 204);
    assert.deepStrictEqual(await b.list(), []);
  }));

  await it('a launch lost to a restart: started for a minute, then open with the plain reason unless a transcript has its id', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const at = (ms: number): void => putStore(b, { [A]: { state: 'started', sessionId: OTHER_ID, atMs: ago(ms) } });
    at(59 * SEC);
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', OTHER_ID, null]]);
    assert.equal((await b.start()).status, 409);
    at(61 * SEC);
    assert.deepStrictEqual(await open(b), [['open', null, null, LATE]]);
    restart();
    assert.deepStrictEqual(await open(b), [['open', null, null, LATE]]);
    b.h.plant(OTHER_ID);
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', OTHER_ID, null]], 'a transcript that came late is a session that runs');
    assert.equal((await b.start()).status, 409);
    fs.rmSync(path.join(b.h.home, '.claude', 'projects', '-fake-proj', `${OTHER_ID}.jsonl`));
    assert.equal((await b.start()).status, 200);
  }));

  await it('a projects folder that could not be read is no proof that the session left nothing', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const ran = path.dirname(plantIn(b.h, '/work/ledger-web', OTHER_ID));
    putStore(b, { [A]: { state: 'started', sessionId: OTHER_ID, atMs: ago(2 * MIN) } });
    const broken = failListings(p => p === ran);
    try {
      assert.deepStrictEqual(await open(b), [['started', 'dashboard', OTHER_ID, null]]);
      assert.equal((await b.start()).status, 409);
      assert.ok(broken.failures() > 0);
    } finally { broken.restore(); }
    assert.equal(b.calls.length, 0);
    fs.rmSync(ran, { recursive: true });
    assert.deepStrictEqual(await open(b), [['open', null, null, LATE]], 'a folder that is gone is an answer');
  }));

  await it('a session in a worktree of its own still reads as started after a restart: its transcript is in that worktree’s folder', () => bed(async b => {
    b.h.plant(ID, proposed(A, worktree(b), { use_worktree: true }));
    const id = String((await b.start()).json!.sessionId);
    const name = b.calls[0]!.args.at(-1)!;
    plantIn(b.h, path.join(b.repo, '.claude', 'worktrees', name), id);
    putStore(b, { [A]: { ...readStore(b)[A], atMs: ago(2 * MIN) } });
    restart();
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', id, null]]);
    assert.equal((await b.start()).status, 409);
    assert.equal(b.calls.length, 1);
  }));

  await it('a session that ran and then ended badly stays started', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const id = String((await b.start()).json!.sessionId);
    b.h.plant(id);
    adoptLaunched([id]);
    b.calls[0]!.child.end(1, 'killed');
    assert.equal(listLaunching(Date.now() + FAIL_TTL_MS).length, 0);
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', id, null]]);
  }));

  await it('the same with no sessions poll in between, so that the launch reads as failed: its transcript says it ran', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    const id = String((await b.start()).json!.sessionId);
    b.h.plant(id);
    b.calls[0]!.child.end(1, 'killed');
    assert.equal(listLaunching().find(l => l.sessionId === id)?.state, 'failed', 'the launch store saw it fail');
    assert.deepStrictEqual(await open(b), [['started', 'dashboard', id, null]]);
    assert.equal(readStore(b)[A]!.state, 'started');
    assert.deepStrictEqual(answer(await b.start()), [409, 'already started']);
    assert.equal(b.calls.length, 1);
  }));

  /* ---- the store */

  await it('a malformed store blocks the list and answers 500 on start and hide, with nothing launched and the file left alone', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    fs.writeFileSync(b.store, '{"tasks":');
    assert.deepStrictEqual((await b.list()).map(t => [t.state, t.blocked]), [['open', NO_STORE]]);
    assert.deepStrictEqual(answer(await b.start()), [500, NO_STORE]);
    assert.deepStrictEqual(answer(await b.hide()), [500, NO_STORE]);
    assert.equal(b.calls.length, 0);
    assert.equal(fs.readFileSync(b.store, 'utf8'), '{"tasks":');
  }));

  await it('a failed write answers 500 with nothing launched', () => bed(async b => {
    b.h.plant(ID, proposed(A, b.repo));
    overrideAtomicRename(() => { throw new Error('disk full'); });
    try {
      assert.deepStrictEqual(answer(await b.start()), [500, LATE]);
      assert.equal((await b.hide()).status, 500);
    } finally { overrideAtomicRename(null); }
    assert.equal(b.calls.length, 0);
    assert.deepStrictEqual(await open(b), [['open', null, null, null]]);
  }));

  await it('the entry is on disk before the child is started', async () => {
    let seen: unknown = null, store = '';
    await bed(async b => {
      store = b.store;
      b.h.plant(ID, proposed(A, b.repo));
      const r = await b.start();
      assert.deepStrictEqual(seen, r.json!.sessionId);
    }, ENV, () => { seen = JSON.parse(fs.readFileSync(store, 'utf8')).tasks[A].sessionId; });
  });

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then((f) => process.exit(f > 0 ? 1 : 0));
