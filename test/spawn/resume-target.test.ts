/**
 * `server/lib/resume-target.ts`'s `resumeTarget` — the refusal chain a headless resume and a desktop hand-over share — called directly, one case per
 * refusal in the chain's order, plus `server/lib/spawn.ts`'s `launchRailFull`, the concurrency rail both spawn handlers ask.
 * `test/spawn/spawn-endpoint.test.ts` keeps the same refusals over a real socket; this suite pins each one without the HTTP handler in front of it.
 *
 * No `claude` is spawned: the launch store is filled through `launch()` with a fake spawner, and `ps` is a stub that names nothing.
 */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../../server/lib/config.js';
import { register as registerMessage, resetStore as resetMessages } from '../../server/lib/messages.js';
import { register as registerQuestion, resetStore as resetQuestions } from '../../server/lib/pending.js';
import { register as registerPlan, resetStore as resetPlans } from '../../server/lib/plans.js';
import { copyTarget, FOLDER_GONE, FOLDER_SILENT, resumeTarget, STILL_RUNNING } from '../../server/lib/resume-target.js';
import { setPsRunner } from '../../server/lib/scan.js';
import { MAX_LAUNCHING, RESUME_RAIL_MS, launch, launchRailFull, listLaunching, resetLaunches, setSpawner } from '../../server/lib/spawn.js';
import type { Spawner } from '../../server/lib/spawn.js';
import type { ChildProcess } from 'node:child_process';
import type { ProjectRef } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** The surface `launch()` touches on a child, and an `EventEmitter` so a case can drive it to exit. */
class FakeChild extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: (): boolean => true, end: (): void => undefined });
  stderr = new EventEmitter();
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(): boolean { return true; }
  unref(): this { return this; }
}

function fakeSpawner(children: FakeChild[]): Spawner {
  return () => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  };
}

const RES_ID = '22222222-2222-4222-8222-222222222222';
const LOCAL_ID = '33333333-3333-4333-8333-333333333333';
const NOCWD_ID = '55555555-5555-4555-8555-555555555555';
const GONE_ID = '66666666-6666-4666-8666-666666666666';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

/**
 * A throwaway HOME holding three transcripts: RES_ID a dashboard (`sdk-cli`) session with a cwd, LOCAL_ID a terminal (`cli`) one, NOCWD_ID a dashboard one
 * whose records carry no cwd, GONE_ID a dashboard one whose cwd does not exist. Every store the chain reads is reset around the case.
 */
function withHome(fn: (ctx: { home: string; cfg: ReturnType<typeof loadConfig>; children: FakeChild[]; file: (id: string) => string }) => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-resume-target-'));
  const proj = path.join(home, '.claude', 'projects', '-fake-proj');
  fs.mkdirSync(proj, { recursive: true });
  const rec = (entrypoint: string, cwd?: string): string => JSON.stringify({
    entrypoint, ...(cwd ? { cwd } : {}), timestamp: '2026-08-22T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }
  }) + '\n';
  const file = (id: string): string => path.join(proj, `${id}.jsonl`);
  fs.writeFileSync(file(RES_ID), rec('sdk-cli', home));
  fs.writeFileSync(file(LOCAL_ID), rec('cli', home));
  fs.writeFileSync(file(NOCWD_ID), rec('sdk-cli'));
  fs.writeFileSync(file(GONE_ID), rec('sdk-cli', path.join(home, 'deleted-worktree')));
  const envPath = path.join(home, '.env');
  fs.writeFileSync(envPath, 'CLAUDE_BIN=/bin/echo\n');

  const prev = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, DASHBOARD_STATE_DIR: process.env.DASHBOARD_STATE_DIR };
  const children: FakeChild[] = [];
  const reset = (): void => { resetLaunches(); resetMessages(); resetQuestions(); resetPlans(); };
  try {
    process.env.HOME = home;
    process.env.DASHBOARD_STATE_DIR = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    reset();
    setSpawner(fakeSpawner(children));
    setPsRunner(() => '');
    fn({ home, cfg: loadConfig({ envPath }), children, file });
  } finally {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    reset();
    setSpawner(null);
    setPsRunner(null);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const REF: ProjectRef = { dirName: 'enc-demo', name: 'demo-project', path: os.tmpdir(), lastActiveMs: Date.now() };

function refusal(r: ReturnType<typeof resumeTarget>): { status: number; error: string } | null {
  return 'refuse' in r ? r.refuse : null;
}

export function run(): number {
  console.log('\n=== resume-target.ts / launchRailFull ===\n');
  let p = 0, f = 0;

  if (test('unknown id → 400 unknown session', () => withHome(() => {
    assert.deepEqual(refusal(resumeTarget(UNKNOWN_ID, 'stands')), { status: 400, error: 'unknown session' });
  }))) p++; else f++;

  if (test('a terminal-surface transcript → 400 only dashboard sessions can be resumed', () => withHome(() => {
    assert.deepEqual(refusal(resumeTarget(LOCAL_ID, 'stands')), { status: 400, error: 'only dashboard sessions can be resumed' });
  }))) p++; else f++;

  if (test('no cwd: refused under requireCwd, not refused for it without', () => withHome(({ file }) => {
    assert.deepEqual(refusal(resumeTarget(NOCWD_ID, 'stands')), { status: 400, error: 'session has no working directory' });
    const r = resumeTarget(NOCWD_ID, null);
    assert.equal(refusal(r), null, JSON.stringify(refusal(r)));
    if (!('refuse' in r)) assert.equal(r.t.file, file(NOCWD_ID));
  }))) p++; else f++;

  if (test('cwd recorded but gone from disk: refused under requireCwd, not refused for it without (a hand-over needs no folder)', () => withHome(({ file, home }) => {
    assert.deepEqual(refusal(resumeTarget(GONE_ID, 'gone')), { status: 400, error: FOLDER_GONE });
    const r = resumeTarget(GONE_ID, null);
    assert.equal(refusal(r), null, JSON.stringify(refusal(r)));
    if (!('refuse' in r)) assert.equal(r.t.file, file(GONE_ID));
    // The mirror case: the same transcript resumes once its folder is back.
    fs.mkdirSync(path.join(home, 'deleted-worktree'));
    assert.equal(refusal(resumeTarget(GONE_ID, 'stands')), null);
  }))) p++; else f++;

  for (const [what, hold] of [
    ['reply window', () => void registerMessage(RES_ID, 60_000, () => undefined)],
    ['question', () => void registerQuestion(RES_ID, [], 60_000, () => undefined)],
    ['plan', () => void registerPlan(RES_ID, 'the plan', 60_000, () => undefined)]
  ] as const) {
    if (test(`a held ${what} → 409 ${STILL_RUNNING}`, () => withHome(() => {
      hold();
      assert.deepEqual(refusal(resumeTarget(RES_ID, 'stands')), { status: 409, error: 'session is still running' });
    }))) p++; else f++;
  }

  if (test(`a session another process resumed with -r → 409 ${STILL_RUNNING}; another id on that line does not refuse it`, () => withHome(() => {
    setPsRunner(() => `1 claude -p -r ${RES_ID}`);
    assert.deepEqual(refusal(resumeTarget(RES_ID, 'stands')), { status: 409, error: STILL_RUNNING });
    setPsRunner(() => `1 claude -p -r ${UNKNOWN_ID}`);
    assert.equal(refusal(resumeTarget(RES_ID, 'stands')), null);
  }))) p++; else f++;

  if (test('a launching entry for the id → 409 already resuming; a failed one → not refused', () => withHome(({ cfg, children }) => {
    // A resume launch reaches `running` (and `hasLiveChild`) only via the TTL; before that it is the store's `launching` row the chain reads.
    launch(cfg, REF, { prompt: 'continue', permissionMode: 'auto' }, RES_ID);
    assert.deepEqual(refusal(resumeTarget(RES_ID, 'stands')), { status: 409, error: 'already resuming' });
    children[0].emit('exit', 1, null);
    assert.equal(refusal(resumeTarget(RES_ID, 'stands')), null, 'a failed row holds no process and must not refuse a retry');
  }))) p++; else f++;

  // #764: the rail lets a resume go after RESUME_RAIL_MS, but its entry stays 'launching', so a second resume of the same id is still refused.
  if (test('a resume past RESUME_RAIL_MS no longer fills the rail, and still 409s a second resume of its id', () => withHome(({ cfg }) => {
    launch(cfg, REF, { prompt: 'continue', permissionMode: 'auto', resume: true }, RES_ID);
    const startedAtMs = listLaunching().find(e => e.sessionId === RES_ID)!.startedAtMs;
    const realNow = Date.now;
    Date.now = (): number => startedAtMs + RESUME_RAIL_MS + 1;
    try {
      assert.equal(launchRailFull(), false);
      assert.deepEqual(refusal(resumeTarget(RES_ID, 'stands')), { status: 409, error: 'already resuming' });
    } finally {
      Date.now = realNow;
    }
  }))) p++; else f++;

  if (test('a clean dashboard transcript → { t, tr } with t.file the planted path', () => withHome(({ home, file }) => {
    const r = resumeTarget(RES_ID, 'stands');
    assert.ok(!('refuse' in r), JSON.stringify(r));
    assert.equal(r.t.file, file(RES_ID));
    assert.equal(r.tr.cwd, home);
  }))) p++; else f++;

  const railName = `launchRailFull: false at ${MAX_LAUNCHING - 1} launching, true at ${MAX_LAUNCHING}, false when the extra entries failed`;
  if (test('copyTarget: an idle or finished session of any surface is copyable, launched here or not', () => withHome(({ cfg, file, home }) => {
    for (const status of ['idle', 'incomplete'] as const) {
      const got = copyTarget(LOCAL_ID, status, 'stands');
      assert.ok('t' in got, JSON.stringify(got));
      assert.equal(got.t.file, file(LOCAL_ID));
    }
    launch(cfg, { dirName: 'd', name: 'n', path: home, lastActiveMs: 0 }, { prompt: 'x', permissionMode: 'auto', resume: true }, RES_ID);
    assert.ok('t' in copyTarget(RES_ID, 'incomplete', 'stands'), 'the checks of the live process are the status alone');
  }))) p++; else f++;

  if (test('copyTarget: refused while the session works or asks, or its status is not known', () => withHome(() => {
    for (const status of ['working', 'question', null] as const) {
      assert.deepEqual(copyTarget(LOCAL_ID, status, 'stands'), { refuse: { status: 409, error: STILL_RUNNING } }, String(status));
    }
  }))) p++; else f++;

  if (test('a folder that did not answer: refused for a reply and a copy, since starting in it would block, and in words that do not say it is gone', () => withHome(() => {
    assert.deepEqual(refusal(resumeTarget(RES_ID, 'silent')), { status: 503, error: FOLDER_SILENT });
    assert.deepEqual(copyTarget(LOCAL_ID, 'idle', 'silent'), { refuse: { status: 503, error: FOLDER_SILENT } });
    assert.notEqual(FOLDER_SILENT, FOLDER_GONE);
  }))) p++; else f++;

  if (test('copyTarget: unknown session, no working directory, folder gone and a held wait refuse as for a reply', () => withHome(() => {
    assert.deepEqual(copyTarget(UNKNOWN_ID, null, 'gone'), { refuse: { status: 400, error: 'unknown session' } });
    assert.deepEqual(copyTarget(NOCWD_ID, 'idle', 'gone'), { refuse: { status: 400, error: 'session has no working directory' } });
    assert.deepEqual(copyTarget(GONE_ID, 'idle', 'gone'), { refuse: { status: 400, error: FOLDER_GONE } });
    const holds: Array<() => unknown> = [
      () => registerQuestion(LOCAL_ID, [], 60_000, () => undefined),
      () => registerPlan(LOCAL_ID, 'the plan', 60_000, () => undefined),
      () => registerMessage(LOCAL_ID, 60_000, () => undefined)
    ];
    for (const hold of holds) {
      hold();
      assert.deepEqual(copyTarget(LOCAL_ID, 'idle', 'stands'), { refuse: { status: 409, error: STILL_RUNNING } });
      resetQuestions(); resetPlans(); resetMessages();
    }
  }))) p++; else f++;

  if (test(railName, () => withHome(({ cfg, children }) => {
    for (let i = 0; i < MAX_LAUNCHING - 1; i++) launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
    assert.equal(launchRailFull(), false);
    launch(cfg, REF, { prompt: 'last slot', permissionMode: 'auto' });
    assert.equal(launchRailFull(), true);
    children[children.length - 1].emit('exit', 1, null);
    assert.equal(launchRailFull(), false, 'a failed row holds no process');
    launch(cfg, REF, { prompt: 'refill', permissionMode: 'auto' });
    children[children.length - 1].emit('exit', 1, null);
    assert.equal(launchRailFull(), false, 'two failed rows beside three launching still leave room');
  }))) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
