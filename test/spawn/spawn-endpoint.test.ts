/**
 * The two runtime rails around `POST /api/spawn` — the ones that live in the
 * handler rather than in `server/lib/spawn.ts`, so the store's own tests can't
 * see them:
 *
 *   1. the remote-answer toggle gate (the app's only runtime kill switch —
 *      spawn used to be the one session write path it did not cover), and
 *   2. `MAX_LAUNCHING`, the concurrency cap that answers 429.
 *
 * Both are exercised against the real handler over a real socket. No test here
 * spawns a `claude` binary or runs `open`: the launch store is pre-filled through
 * `launch()` with the `setSpawner` fake, and the desktop app's opener is a recording
 * fake (`overrideDesktop`). The body is read and parsed before the cap is counted
 * (the chosen surface picks the rail), so a cap case posts a well-formed body naming
 * a project that does not exist: past the cap it can only become 400 `unknown project`.
 */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { serveSessionRow, serveSessionStop, serveSpawn, serveSpawnStop } from '../../server/api.js';
import { loadConfig } from '../../server/lib/config.js';
import { register as registerMessage, resetStore as resetMessages } from '../../server/lib/messages.js';
import { cancel as cancelQuestion, register as registerQuestion, resetStore as resetQuestions, unheldResult } from '../../server/lib/pending.js';
import { register as registerPlan, resetStore as resetPlans } from '../../server/lib/plans.js';
import { resetState } from '../../server/lib/remoteState.js';
import {
  LAUNCH_TTL_MS, MAX_LAUNCHING, RESUME_RAIL_MS, adoptLaunched, launch, listLaunching, probeSpawn, resetLaunches,
  SUGGEST_MARKER_PROMPT, resetSpawnProbe, setGroupKiller, setSpawner, stopSession
} from '../../server/lib/spawn.js';
import { FOLDER_GONE, FOLDER_SILENT } from '../../server/lib/resume-target.js';
import { setPsRunner } from '../../server/lib/scan.js';
import { resetArchivedCache } from '../../server/lib/archived.js';
import { DESKTOP_RAIL_MAX, handOverInFlight, overrideDesktop, reserveDesktopLaunch, resetDesktopProbe, resetDesktopRail } from '../../server/lib/desktop.js';
import { handOverFailedIds, markHandOverFailed, resetHandOvers, watchedHandOvers } from '../../server/lib/handover.js';
import { resetSettings, setSettings } from '../../server/lib/settings.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { setPluginLister, trimDir, writeTrimFile } from '../../server/lib/plugin-trim.js';
import { withServer } from '../api-harness.js';
import { hangDrive } from '../hung-drive.js';
import type { Spawner } from '../../server/lib/spawn.js';
import type { ChildProcess } from 'node:child_process';
import type { ProjectRef } from '../../shared/types.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type Reply = { status: number; json: { error?: string; stopped?: boolean; stopping?: boolean } | null };

/**
 * POST `body` to a one-shot server running `handler`, and return the reply.
 * Same shape (and same `settle`-exactly-once guard) as `api-body.test.ts`'s
 * helper: a refused body is answered while the client may still be uploading,
 * so the request stream can legitimately error after the response was read in
 * full, and a bare `http.request` has no default `'error'` listener — that late
 * error would otherwise kill the whole `pnpm test` process.
 */
function post(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  body: string,
  headers: Record<string, string> = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    let done = false;
    const settle = (fn: () => void): void => {
      if (done) return;
      done = true;
      srv.close();
      fn();
    };
    srv.on('error', e => settle(() => reject(e)));
    srv.listen(0, () => {
      const port = (srv.address() as { port: number }).port;
      const req = http.request(
        { port, method: 'POST', path: '/', headers: { 'Content-Type': 'application/json', ...headers } },
        res => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => {
            const json = (() => { try { return JSON.parse(raw); } catch { return null; } })();
            settle(() => resolve({ status: res.statusCode || 0, json }));
          });
          res.on('error', e => settle(() => reject(e)));
        }
      );
      req.on('error', e => settle(() => reject(e)));
      req.end(body);
    });
  });
}

/**
 * Config from a throwaway `.env` (so a developer's real one can't leak in),
 * with cwd moved to a throwaway directory: `remoteState.getState` resolves the
 * toggle from `.remote-answer.json` in cwd, and the repo's own file must not
 * decide the outcome of a test.
 */
async function withEnv(body: string, fn: (cfg: ReturnType<typeof loadConfig>) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-spawn-ep-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, body);
  const prevCwd = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  const prevHome = process.env.HOME;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    // HOME too: a request past the gates resolves projects under `os.homedir()`, and the developer's real transcripts must not decide a case.
    process.env.HOME = dir;
    resetState();
    resetLaunches();
    resetSpawnProbe();
    await fn(loadConfig({ envPath }));
  } finally {
    process.chdir(prevCwd);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    resetState();
    resetLaunches();
    resetSpawnProbe();
    setSpawner(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A child that never exits on its own — enough to hold a store slot, to be
 * `kill`ed by `stopSession`, and (being an `EventEmitter`) to be *told* to exit
 * so a test can drive an entry into the `failed` state. Exactly the surface
 * `launch`/`stopSession` touch; `spawn.test.ts` owns the fuller fake.
 */
class FakeChild extends EventEmitter {
  stdin = new EventEmitter() as EventEmitter & { write(c: string): boolean; end(): void };
  stderr = new EventEmitter();
  /** The three fields the store's signal guard reads; see `spawn.test.ts`'s fuller fake. */
  pid: number | undefined = FAKE_PID;
  exitCode: number | null = null;
  signalCode: string | null = null;
  constructor() {
    super();
    this.stdin.write = (): boolean => true;
    this.stdin.end = (): void => undefined;
  }
  kill(): boolean { return true; }
  unref(): this { return this; }
}

/** A plausible pid for a fake child. Never reaches the real `process.kill` — every stop test installs `setGroupKiller`. */
const FAKE_PID = 4242;

/** One recorded group signal: pid as `process.kill` would receive it (negated), and the signal. */
interface KillCall { pid: number; signal: string; }

/** A `Spawner` handing back a fresh {@link FakeChild}, appended to `children`. */
function fakeSpawner(children: FakeChild[] = []): Spawner {
  return () => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  };
}

const REF: ProjectRef = {
  dirName: 'enc-demo', name: 'demo-project', path: os.tmpdir(), lastActiveMs: Date.now()
};

/** Malformed on purpose: the toggle cases must be decided before the body matters. */
const BAD_BODY = '{not json';

/** Well-formed, naming no project: a request that gets past the cap ends in 400 `unknown project`, one that doesn't in 429. */
const CAP_BODY = JSON.stringify({ prompt: 'x', project: 'no-such-project' });

export async function run(): Promise<number> {
  // Every fixture cwd sits under os.tmpdir(), a Claude root the API now drops from every project list; lifted for the suite, restored at its end.
  overrideClaudeRoots([]);
  console.log('\n=== spawn endpoints (api.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  /* ------------------------------------------------- the remote-answer toggle */

  check(await testAsync('POST /api/spawn is 404 "remote answers disabled" when the toggle is off', async () => {
    // CLAUDE_BIN is deliberately a working binary here: the feature is fully
    // configured, so the only thing that can produce this answer is the gate.
    await withEnv('CLAUDE_BIN=/bin/echo\nREMOTE_ANSWER=false\n', async cfg => {
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), BAD_BODY);
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'remote answers disabled');
    });
  }));

  check(await testAsync('POST /api/spawn/:id/stop is 404 "remote answers disabled" when the toggle is off', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\nREMOTE_ANSWER=false\n', async cfg => {
      const reply = await post((req, res) => serveSpawnStop(cfg, 'no-such-id', req, res), '');
      assert.equal(reply.status, 404);
      // Not the "no live launch" 404 the same request gets with the toggle on —
      // the two are distinguishable, which is what makes this discriminating.
      assert.equal(reply.json?.error, 'remote answers disabled');
    });
  }));

  check(await testAsync('with the toggle on, the same stop request reaches the store (404 "no live launch")', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const reply = await post((req, res) => serveSpawnStop(cfg, 'no-such-id', req, res), '');
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'no live launch');
    });
  }));

  check(await testAsync('with the toggle on, a live launch is stopped: 200 {stopped:true}', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const id = launch(cfg, REF, { prompt: 'hold a slot', permissionMode: 'auto' });
      const reply = await post((req, res) => serveSpawnStop(cfg, id, req, res), '');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.stopped, true);
      assert.equal(listLaunching().length, 0);
    });
  }));

  /* --------------------------------------------------------- MAX_LAUNCHING cap */

  check(await testAsync('the cap is 4 — the number the ruling fixed, not whatever the code drifts to', async () => {
    assert.equal(MAX_LAUNCHING, 4);
  }));

  check(await testAsync(`${MAX_LAUNCHING - 1} launches in flight: the request is NOT capped`, async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      for (let i = 0; i < MAX_LAUNCHING - 1; i++) {
        launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
      }
      assert.equal(listLaunching().length, MAX_LAUNCHING - 1);

      const reply = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      // It fails on the unknown project instead — i.e. it got past the cap.
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'unknown project: no-such-project');
    });
  }));

  check(await testAsync(`${MAX_LAUNCHING} launches in flight: 429 "too many launches in flight"`, async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      for (let i = 0; i < MAX_LAUNCHING; i++) {
        launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
      }
      assert.equal(listLaunching().length, MAX_LAUNCHING);

      const reply = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(reply.status, 429);
      assert.equal(reply.json?.error, 'too many launches in flight');
    });
  }));

  // #764: a resume leaves 'launching' only on exit, failure, stop or the 60 s TTL, so counting it for its whole life locked fresh launches out.
  check(await testAsync(`${MAX_LAUNCHING} resumes in flight: 429 at once, NOT capped once RESUME_RAIL_MS has passed`, async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      for (let i = 0; i < MAX_LAUNCHING; i++) {
        launch(cfg, REF, { prompt: `resume ${i}`, permissionMode: 'auto', resume: true }, `6666666${i}-6666-4666-8666-666666666666`);
      }
      const early = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(early.status, 429, 'a burst of resumes still trips the rail');

      const realNow = Date.now;
      const offset = RESUME_RAIL_MS + 1;
      Date.now = (): number => realNow() + offset;
      try {
        const reply = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
        assert.equal(reply.status, 400);
        assert.equal(reply.json?.error, 'unknown project: no-such-project');
      } finally {
        Date.now = realNow;
      }
      assert.equal(listLaunching().filter(e => e.state === 'launching').length, MAX_LAUNCHING, 'the resume entries live on');
    });
  }));

  // The correction to the cap's first cut: `listLaunching()` also returns
  // `failed` rows, which linger for FAIL_TTL_MS (5 min) purely so the UI can
  // explain itself and hold no process at all. Counting them would lock a user
  // out of launching for five minutes after four transient failures, behind a
  // 429 that explains nothing.
  check(await testAsync(`${MAX_LAUNCHING} entries but one has failed: NOT capped — a failed row holds no process`, async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      for (let i = 0; i < MAX_LAUNCHING; i++) {
        launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
      }
      children[0].emit('exit', 1, null);

      // Still four rows in the store — the failed one is retained for display.
      assert.equal(listLaunching().length, MAX_LAUNCHING);
      assert.equal(listLaunching().filter(e => e.state === 'failed').length, 1);

      const reply = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(reply.status, 400, 'the failed row must not hold a slot');
      assert.equal(reply.json?.error, 'unknown project: no-such-project');
    });
  }));

  check(await testAsync(`all ${MAX_LAUNCHING} failing frees the cap entirely`, async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      for (let i = 0; i < MAX_LAUNCHING; i++) {
        launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
      }
      const capped = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(capped.status, 429, 'four live children do cap it');

      for (const child of children) child.emit('exit', 1, null);
      assert.equal(listLaunching().filter(e => e.state === 'launching').length, 0);

      const reply = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(reply.status, 400, 'no live launches left, so nothing to cap');
    });
  }));

  /* --------------------------------------------------------------- resume */

  // A fixed uuid pair for the resume fixtures below.
  const RES_ID = '22222222-2222-4222-8222-222222222222';
  const LOCAL_ID = '33333333-3333-4333-8333-333333333333';

  /**
   * Point `projectsRoot()` (which reads `os.homedir()`, and POSIX node reads
   * `$HOME`) at a throwaway home containing exactly the transcripts a test
   * plants: RES_ID as a dashboard (`sdk-cli`) session whose cwd is the fake
   * home itself, LOCAL_ID as a terminal (`cli`) one.
   */
  async function withResumeHome(
    envBody: string, fn: (cfg: ReturnType<typeof loadConfig>) => Promise<void>
  ): Promise<void> {
    await withEnv(envBody, async cfg => {
      const home = process.cwd(); // withEnv already chdir'd to a fresh tmpdir
      const proj = path.join(home, '.claude', 'projects', '-fake-proj');
      fs.mkdirSync(proj, { recursive: true });
      const rec = (entrypoint: string): string => JSON.stringify({
        entrypoint, cwd: home, timestamp: '2026-08-22T10:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }
      }) + '\n';
      fs.writeFileSync(path.join(proj, `${RES_ID}.jsonl`), rec('sdk-cli'));
      fs.writeFileSync(path.join(proj, `${LOCAL_ID}.jsonl`), rec('cli'));
      const prevHome = process.env.HOME;
      try {
        process.env.HOME = home;
        resetMessages();
        await fn(cfg);
      } finally {
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        resetMessages();
      }
    });
  }

  check(await testAsync('resume of an unknown session id is 400 — never a fresh launch in disguise', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const body = JSON.stringify({ prompt: 'continue', resume: '44444444-4444-4444-8444-444444444444' });
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'unknown session');
      assert.equal(listLaunching().length, 0, 'nothing may have spawned');
    });
  }));

  check(await testAsync('resume of a terminal (non-dashboard) session is 400 — terminal sessions stay terminal-owned', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const body = JSON.stringify({ prompt: 'continue', resume: LOCAL_ID });
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'only dashboard sessions can be resumed');
      assert.equal(listLaunching().length, 0);
    });
  }));

  check(await testAsync('resume while the session still holds a reply window is 409 — it is alive, not stale', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      registerMessage(RES_ID, 60_000, () => undefined);
      const body = JSON.stringify({ prompt: 'continue', resume: RES_ID });
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(reply.status, 409);
      assert.equal(reply.json?.error, 'session is still running');
      assert.equal(listLaunching().length, 0);
    });
  }));

  check(await testAsync('a resume lifts the one-wait cap: someone is there again, so the session\'s next question is held', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      resetQuestions();
      cancelQuestion(RES_ID, registerQuestion(RES_ID, [], 60_000, () => undefined, true));
      assert.equal(unheldResult(RES_ID)?.status, 'timeout', 'capped before the resume');
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify({ prompt: 'continue', resume: RES_ID }));
      assert.equal(reply.status, 200);
      assert.equal(unheldResult(RES_ID), null);
    });
  }));

  // The reply window above is one of three held-socket stores the alive check reads; a held question and a held plan are the other two.
  for (const [what, hold] of [
    ['question', () => void registerQuestion(RES_ID, [], 60_000, () => undefined)],
    ['plan', () => void registerPlan(RES_ID, 'the plan', 60_000, () => undefined)]
  ] as const) {
    check(await testAsync(`resume while the session holds a ${what} is 409 — it is alive, not stale`, async () => {
      await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
        setSpawner(fakeSpawner());
        try {
          hold();
          const reply = await post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify({ prompt: 'continue', resume: RES_ID }));
          assert.equal(reply.status, 409);
          assert.equal(reply.json?.error, 'session is still running');
          assert.equal(listLaunching().length, 0, 'nothing may have spawned');
        } finally {
          resetQuestions();
          resetPlans();
        }
      });
    }));
  }

  /** A dashboard-surface transcript for `NOCWD_ID` whose records carry no `cwd` at all, planted beside withResumeHome's two. */
  const NOCWD_ID = '55555555-5555-4555-8555-555555555555';
  function plantNoCwd(): void {
    const rec = { entrypoint: 'sdk-cli', timestamp: '2026-08-22T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
    fs.writeFileSync(path.join(process.cwd(), '.claude', 'projects', '-fake-proj', `${NOCWD_ID}.jsonl`), JSON.stringify(rec) + '\n');
  }

  check(await testAsync('a headless resume of a dashboard session with no cwd is 400 "session has no working directory" and launches nothing', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: unknown[] = [];
      setSpawner(((...args: unknown[]) => { calls.push(args); return fakeSpawner()(...(args as Parameters<Spawner>)); }) as Spawner);
      plantNoCwd();
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify({ prompt: 'continue', resume: NOCWD_ID }));
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'session has no working directory');
      assert.equal(calls.length, 0, 'no child may be spawned without a folder to run it in');
      assert.equal(listLaunching().length, 0);
    });
  }));

  check(await testAsync('a resume into a folder that is gone is 400 and launches nothing; on a drive that hangs it is 503, with nothing on it read synchronously; once back it launches', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const gone = path.join(process.cwd(), 'deleted-worktree');
      const file = path.join(process.cwd(), '.claude', 'projects', '-fake-proj', `${RES_ID}.jsonl`);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"cwd":"[^"]*"/, `"cwd":${JSON.stringify(gone)}`));
      const send = () => post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify({ prompt: 'continue', resume: RES_ID }));
      const drive = hangDrive(gone);
      try {
        const silent = await send();
        assert.deepEqual([silent.status, silent.json?.error], [503, FOLDER_SILENT]);
        assert.deepEqual(drive.touched, []);
        await drive.answer();
        const missing = await send();
        assert.deepEqual([missing.status, missing.json?.error], [400, FOLDER_GONE]);
        assert.equal(listLaunching().length, 0, 'nothing may have spawned');
        fs.mkdirSync(gone);
        assert.equal((await send()).status, 200);
      } finally { await drive.answer(); drive.restore(); }
    });
  }));

  check(await testAsync('a second resume of the same session while one is launching is 409', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const body = JSON.stringify({ prompt: 'continue', resume: RES_ID });
      const first = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(first.status, 200);
      const second = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(second.status, 409);
      assert.equal(second.json?.error, 'already resuming');
    });
  }));

  // #675: a clean resume exit settles the entry at once, so the next resume of that session is not refused for the rest of LAUNCH_TTL_MS.
  check(await testAsync('a resume after the previous resume exited 0 is NOT 409 — the clean exit left nothing in flight', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      const body = JSON.stringify({ prompt: 'continue', resume: RES_ID });
      const first = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(first.status, 200);
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);

      const again = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(again.status, 200, 'a finished resume must not read as one in flight');
      assert.equal(children.length, 2);
    });
  }));

  // The mirror of the case above: a `failed` row lingers for FAIL_TTL_MS so the
  // UI can explain itself, but it holds no process, so it must not block a retry.
  check(await testAsync('a resume retried after the previous resume failed is NOT 409 — a failed row holds no process', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      const body = JSON.stringify({ prompt: 'continue', resume: RES_ID });
      const first = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(first.status, 200);
      children[0].emit('exit', 1, null);
      assert.equal(listLaunching().find(e => e.sessionId === RES_ID)?.state, 'failed');

      const retry = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(retry.status, 200, 'the failed row must not read as a resume in flight');
      assert.equal(children.length, 2);
      assert.equal(listLaunching().find(e => e.sessionId === RES_ID)?.state, 'launching');
    });
  }));

  check(await testAsync('resume of an adopted, still-live session is 409 — a held socket is not the only way to be alive', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      // Drive the session to exactly the state the UI offers resume in: adopted,
      // holding no question/plan/reply socket, but with a live child — a session
      // mid-tool-call, or lingering after its turn (measured at 90s+), which the
      // row shows as `incomplete` and `resumeEligible` accepts.
      const id = launch(cfg, REF, { prompt: 'a long job', permissionMode: 'auto' }, RES_ID);
      assert.equal(id, RES_ID);
      listLaunching(Date.now() + LAUNCH_TTL_MS + 1);   // resumes reach `running` via the TTL
      assert.equal(children.length, 1);

      const reply = await post(
        (req, res) => void serveSpawn(cfg, req, res),
        JSON.stringify({ prompt: 'continue', resume: RES_ID })
      );
      assert.equal(reply.status, 409);
      assert.equal(reply.json?.error, 'session is still running');
      // The refusal has to actually stop the work: a second child would both put
      // two writers on one transcript and replace the store entry, dropping the
      // first child's kill handle.
      assert.equal(children.length, 1, 'no second child may be spawned');
    });
  }));

  check(await testAsync('resume of a live session this server never spawned is 409 — the ps probe, not the store', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      // The empty store is load-bearing: `hasLiveChild` answers false for a
      // session spawned before the last restart or by any other launcher, so a
      // 409 here can only have come from the argv probe.
      assert.equal(listLaunching().length, 0, 'the store must know nothing about this id');
      setPsRunner(() => `  4242 /usr/local/bin/claude -p --resume ${RES_ID}\n`);
      try {
        const reply = await post(
          (req, res) => void serveSpawn(cfg, req, res),
          JSON.stringify({ prompt: 'continue', resume: RES_ID })
        );
        assert.equal(reply.status, 409);
        assert.equal(reply.json?.error, 'session is still running');
        assert.equal(children.length, 0, 'no second child may be spawned');
      } finally { setPsRunner(null); }
    });
  }));

  check(await testAsync('a probe naming other sessions still lets this one resume — "always refuse" is not a fix', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      setPsRunner(() => '  4242 /usr/local/bin/claude -p --resume 99999999-9999-4999-8999-999999999999\n');
      try {
        const reply = await post(
          (req, res) => void serveSpawn(cfg, req, res),
          JSON.stringify({ prompt: 'continue', resume: RES_ID })
        );
        assert.equal(reply.status, 200);
        assert.equal((reply.json as { sessionId?: string })?.sessionId, RES_ID);
      } finally { setPsRunner(null); }
    });
  }));

  check(await testAsync('a probe that cannot run does not refuse a legal resume — null means "no answer", not "alive"', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      setPsRunner(() => { throw new Error('ps: command not found'); });
      try {
        const reply = await post(
          (req, res) => void serveSpawn(cfg, req, res),
          JSON.stringify({ prompt: 'continue', resume: RES_ID })
        );
        assert.equal(reply.status, 200);
        assert.equal((reply.json as { sessionId?: string })?.sessionId, RES_ID);
      } finally { setPsRunner(null); }
    });
  }));

  check(await testAsync('resume happy path: 200 with the SAME session id, child spawned with --resume in the session cwd', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: Array<{ args: string[]; options: Record<string, unknown> }> = [];
      setSpawner(((command: string, args: string[], options: object) => {
        calls.push({ args: args.slice(), options: { ...options } });
        const child = new FakeChild();
        return child as unknown as ChildProcess;
      }) as Spawner);
      const body = JSON.stringify({ prompt: 'pick it back up', resume: RES_ID });
      const reply = await post((req, res) => void serveSpawn(cfg, req, res), body);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.json, { surface: 'dashboard', sessionId: RES_ID });
      assert.deepEqual(calls[0].args.slice(0, 3), ['-p', '--resume', RES_ID]);
      assert.equal(calls[0].options.cwd, process.cwd(), "child cwd is the session transcript's cwd");
      assert.ok(!calls[0].args.includes('--effort'), 'a transcript with no recorded effort adds no flag');
      assert.ok(!calls[0].args.includes('--append-system-prompt'), 'a headless resume never carries the desktop kickoff');
    });
  }));

  /**
   * Append assistant records to RES_ID's planted transcript, oldest first, and
   * resume it with `body` — returning the argv the child was spawned with.
   */
  async function resumeArgsAfter(
    cfg: ReturnType<typeof loadConfig>, records: object[], body: object = {}
  ): Promise<string[]> {
    const file = path.join(process.cwd(), '.claude', 'projects', '-fake-proj', `${RES_ID}.jsonl`);
    for (const r of records) {
      fs.appendFileSync(file, JSON.stringify({
        type: 'assistant', entrypoint: 'sdk-cli', cwd: process.cwd(), timestamp: '2026-08-22T10:01:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }, ...r
      }) + '\n');
    }
    const calls: string[][] = [];
    setSpawner(((_command: string, args: string[]) => {
      calls.push(args.slice());
      return new FakeChild() as unknown as ChildProcess;
    }) as Spawner);
    const reply = await post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify({ prompt: 'go on', resume: RES_ID, ...body }));
    assert.equal(reply.status, 200);
    return calls[0];
  }
  const effortFlag = (args: string[]): string | undefined => {
    const i = args.indexOf('--effort');
    return i === -1 ? undefined : args[i + 1];
  };

  check(await testAsync('a resume with no effort keeps the effort the session last ran at — not the CLI default', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const args = await resumeArgsAfter(cfg, [{ effort: 'xhigh' }, { effort: 'high' }]);
      assert.equal(effortFlag(args), 'high', 'the newest record wins over an older one');
    });
  }));

  check(await testAsync('an effort the resume request names wins over the transcript', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const args = await resumeArgsAfter(cfg, [{ effort: 'high' }], { effort: 'low' });
      assert.equal(effortFlag(args), 'low');
    });
  }));

  check(await testAsync('a subagent record or an unknown effort value is ignored, never passed to the CLI', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const args = await resumeArgsAfter(cfg, [{ effort: 'medium' }, { effort: 'max', isSidechain: true }]);
      assert.equal(effortFlag(args), 'medium', 'a sidechain record is a subagent turn, not the session');
    });
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const args = await resumeArgsAfter(cfg, [{ effort: 'turbo' }]);
      assert.equal(effortFlag(args), undefined);
    });
  }));

  // #674: the permission mode the session was launched under, from the CLI's `permissionMode` on its user records.
  const modeRec = (permissionMode: string): object => ({ type: 'user', permissionMode, message: { role: 'user', content: 'go' } });
  const modeFlag = (args: string[]): string | undefined => {
    const i = args.indexOf('--permission-mode');
    return i === -1 ? undefined : args[i + 1];
  };

  check(await testAsync('a resume with no mode keeps plan — not auto', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('plan')])), 'plan');
    });
  }));

  check(await testAsync('a resume with no mode keeps acceptEdits, the newest record winning', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('plan'), modeRec('acceptEdits')])), 'acceptEdits');
    });
  }));

  check(await testAsync('a mode the resume request names wins over the transcript', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('auto')], { permissionMode: 'plan' })), 'plan');
    });
  }));

  check(await testAsync('a recorded bypassPermissions resumes at the ceiling, never above it', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('bypassPermissions')])), 'auto', 'the default ceiling is auto');
    });
    await withResumeHome('CLAUDE_BIN=/bin/echo\nSPAWN_MAX_PERMISSION=bypassPermissions\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('bypassPermissions')])), 'bypassPermissions');
    });
  }));

  // #764: `default` and `dontAsk` sessions ran with every tool call approved by a person, so resuming them at `auto` was an escalation.
  for (const mode of ['default', 'dontAsk']) {
    check(await testAsync(`a recorded ${mode} resumes at plan, never auto — under any ceiling`, async () => {
      await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
        assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec(mode)])), 'plan');
      });
      await withResumeHome('CLAUDE_BIN=/bin/echo\nSPAWN_MAX_PERMISSION=bypassPermissions\n', async cfg => {
        assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec(mode)])), 'plan');
      });
    }));
  }

  check(await testAsync('a mode the resume request names wins over a recorded default', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      assert.equal(modeFlag(await resumeArgsAfter(cfg, [modeRec('default')], { permissionMode: 'auto' })), 'auto');
    });
  }));

  check(await testAsync('an unknown mode, or none, resumes at auto as before', async () => {
    for (const records of [[modeRec('turbo')], []]) {
      await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
        assert.equal(modeFlag(await resumeArgsAfter(cfg, records)), 'auto');
      });
    }
  }));

  /* ---------------------------------------------------------- surface: desktop */

  /** What the fake opener saw, and a switch that makes its next calls reject. */
  interface DesktopSeam { calls: Array<{ cmd: string; args: string[] }>; reject: boolean; }

  /**
   * {@link withResumeHome} plus the desktop app's seams: a recording opener in place of `open`, the given platform, and an app path that exists (the
   * fixture HOME itself), so `desktopAvailable` answers from `platform` alone. Rail, probe memo and registry cache start empty and are put back after.
   */
  async function withDesktop(
    envBody: string, platform: string, fn: (cfg: ReturnType<typeof loadConfig>, d: DesktopSeam) => Promise<void>
  ): Promise<void> {
    await withResumeHome(envBody, async cfg => {
      const d: DesktopSeam = { calls: [], reject: false };
      overrideDesktop({
        run: async (cmd, args) => {
          d.calls.push({ cmd, args: args.slice() });
          if (d.reject) throw new Error('LSOpenURLsWithRole() failed');
        },
        platform,
        appPath: process.cwd()
      });
      resetDesktopRail();
      resetDesktopProbe();
      resetArchivedCache();
      resetHandOvers();
      try { await fn(cfg, d); } finally {
        overrideDesktop({ run: null, platform: null, appPath: null });
        resetDesktopRail();
        resetDesktopProbe();
        resetArchivedCache();
        resetHandOvers();
      }
    });
  }

  /** A non-archived desktop-app registry record naming `id`, where `appSessionsRoot()` looks under the fixture HOME. */
  function plantRegistry(id: string): void {
    const dir = path.join(process.cwd(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'inst', 'acct');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'local_aaaa.json'), JSON.stringify({ cliSessionId: id, isArchived: false }));
  }

  const spawnReq = (cfg: ReturnType<typeof loadConfig>, body: object): Promise<Reply> =>
    post((req, res) => void serveSpawn(cfg, req, res), JSON.stringify(body));
  const HAND_OVER = { resume: RES_ID, surface: 'desktop' };

  check(await testAsync('desktop fresh launch runs headless first: 200 {surface, sessionId}, a one-shot child, a hand-over watch, nothing opened yet', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined; cwd: unknown }> = [];
      setSpawner(((_command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: unknown }) => {
        calls.push({ args: args.slice(), env: options.env, cwd: options.cwd });
        return new FakeChild() as unknown as ChildProcess;
      }) as Spawner);
      // remoteControl on and oneShot off are what the form would send for a headless launch; the desktop path overrides both.
      const reply = await spawnReq(cfg, {
        project: '-fake-proj', prompt: 'build the thing', surface: 'desktop', name: 'my-run', model: 'opus', effort: 'high', remoteControl: true, oneShot: false
      });
      assert.equal(reply.status, 200);
      const json = reply.json as { surface?: string; sessionId?: string } | null;
      assert.equal(json?.surface, 'desktop');
      assert.equal(typeof json?.sessionId, 'string');
      assert.equal(calls.length, 1, 'one headless child');
      assert.equal(calls[0].cwd, process.cwd(), 'in the picked project');
      assert.equal(calls[0].env?.CLAUDE_DASHBOARD_ONESHOT, '1', 'one-shot forced on, so the first turn ends');
      assert.equal(calls[0].env?.CLAUDE_DASHBOARD_HANDOVER, json?.sessionId, 'marked with its own id, so an away first turn holds for a phone reply');
      assert.ok(!calls[0].args.includes('--remote-control'), 'remote control forced off');
      assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'opus', 'the model applies');
      assert.equal(calls[0].args[calls[0].args.indexOf('--effort') + 1], 'high', 'the effort applies');
      const sp = calls[0].args.indexOf('--append-system-prompt');
      assert.ok(sp > 0 && calls[0].args[sp + 1].includes('desktop app'), 'the kickoff prompt keeps the first turn short');
      assert.equal(calls[0].args[calls[0].args.indexOf('--system-prompt-snapshot') + 1], 'off', 'so the resumed desktop session does not inherit it');
      assert.equal(d.calls.length, 0, 'the resume link waits for the first turn to end');
      assert.deepEqual(watchedHandOvers(), [json?.sessionId]);
      assert.equal(listLaunching().length, 1, 'the launch store holds it like any headless launch');
    });
  }));

  check(await testAsync('suggestionSource marker never reaches a desktop fresh launch: the only --append-system-prompt is the kickoff', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      const calls: string[][] = [];
      setSpawner(((_c: string, args: string[]) => { calls.push(args.slice()); return new FakeChild() as unknown as ChildProcess; }) as Spawner);
      try {
        setSettings({ suggestionSource: 'marker' });
        assert.equal((await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', surface: 'desktop' })).status, 200);
        assert.equal(calls[0].filter(a => a === '--append-system-prompt').length, 1);
        assert.ok(!calls[0].includes(SUGGEST_MARKER_PROMPT));
      } finally { resetSettings(); }
    });
  }));

  check(await testAsync('desktop off macOS is 501 "desktop app unavailable", and nothing is opened', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'linux', async (cfg, d) => {
      const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', surface: 'desktop' });
      assert.equal(reply.status, 501);
      assert.equal(reply.json?.error, 'desktop app unavailable');
      assert.equal(d.calls.length, 0);
    });
  }));

  check(await testAsync('with no claude CLI a fresh desktop launch is 404 "spawn unavailable", while a hand-over still opens', async () => {
    await withDesktop('', 'darwin', async (cfg, d) => {
      assert.equal(await probeSpawn(cfg), false, 'the fixture must have no spawnable CLI');
      const desk = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', surface: 'desktop' });
      assert.equal(desk.status, 404);
      assert.equal(desk.json?.error, 'spawn unavailable');
      assert.equal(d.calls.length, 0);
      const over = await spawnReq(cfg, HAND_OVER);
      assert.equal(over.status, 200, 'the hand-over is the link alone');
      assert.equal(d.calls.length, 1);
    });
  }));

  check(await testAsync('headless while the desktop app is unavailable is unaffected: 200 {surface:"dashboard", sessionId}', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'linux', async (cfg, d) => {
      setSpawner(fakeSpawner());
      const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x' });
      assert.equal(reply.status, 200);
      const json = reply.json as { surface?: string; sessionId?: string } | null;
      assert.equal(json?.surface, 'dashboard');
      assert.equal(typeof json?.sessionId, 'string');
      assert.equal(d.calls.length, 0);
    });
  }));

  check(await testAsync('fresh desktop launches share the headless cap: four back to back are 200, the fifth 429 "too many launches in flight"', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      setSpawner(fakeSpawner());
      const statuses: number[] = [];
      let last: Reply | null = null;
      for (let i = 0; i < 5; i++) {
        last = await spawnReq(cfg, { project: '-fake-proj', prompt: `go ${i}`, surface: 'desktop' });
        statuses.push(last.status);
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 429]);
      assert.equal(last?.json?.error, 'too many launches in flight');
      assert.equal(d.calls.length, 0, 'nothing is opened before a first turn ends');
      assert.equal(watchedHandOvers().length, 4, 'the refused launch is not watched');
    });
  }));

  check(await testAsync('hand-over twice back to back: 200, then 409 "already resuming"; one `open` of the resume link', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const first = await spawnReq(cfg, HAND_OVER);
      assert.equal(first.status, 200);
      assert.deepEqual(first.json, { surface: 'desktop' });
      const second = await spawnReq(cfg, HAND_OVER);
      assert.equal(second.status, 409);
      assert.equal(second.json?.error, 'already resuming');
      assert.deepEqual(d.calls.map(c => c.args), [[`claude://resume?session=${RES_ID}`]]);
    });
  }));

  check(await testAsync('a hand-over of a session with no cwd is 200 — the resume link names the session, not a folder', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      plantNoCwd();
      const reply = await spawnReq(cfg, { resume: NOCWD_ID, surface: 'desktop' });
      assert.equal(reply.status, 200);
      assert.deepEqual(d.calls.map(c => c.args), [[`claude://resume?session=${NOCWD_ID}`]]);
    });
  }));

  check(await testAsync('a hand-over on a full rail is 429 "too many launches in flight", opens nothing, and leaves no mark behind', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      for (let i = 0; i < DESKTOP_RAIL_MAX; i++) assert.equal(reserveDesktopLaunch(null).status, 'ok');
      const refused = await spawnReq(cfg, HAND_OVER);
      assert.equal(refused.status, 429);
      assert.equal(refused.json?.error, 'too many launches in flight');
      assert.deepEqual(d.calls, []);
      assert.equal(handOverInFlight(RES_ID), false);
      resetDesktopRail();
      assert.equal((await spawnReq(cfg, HAND_OVER)).status, 200);
    });
  }));

  check(await testAsync('a headless resume of a session just handed over is 409 "already resuming" — the mark, not the launch store', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      assert.equal((await spawnReq(cfg, HAND_OVER)).status, 200);
      const reply = await spawnReq(cfg, { prompt: 'continue', resume: RES_ID });
      assert.equal(reply.status, 409);
      assert.equal(reply.json?.error, 'already resuming');
      assert.equal(children.length, 0, 'no second writer');
    });
  }));

  check(await testAsync('a failed `open` is 500 "open failed" and gives back its slot and mark: the retry is 200', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      d.reject = true;
      const prevError = console.error;
      const logged: unknown[][] = [];
      console.error = (...a: unknown[]) => { logged.push(a); };
      const failed = await spawnReq(cfg, HAND_OVER).finally(() => { console.error = prevError; });
      assert.equal(failed.status, 500);
      assert.equal(failed.json?.error, 'open failed');
      assert.equal(logged.length, 1, 'one log line');
      d.reject = false;
      const retry = await spawnReq(cfg, HAND_OVER);
      assert.equal(retry.status, 200, 'the failed attempt must not hold the mark');
      assert.equal(d.calls.length, 2);
    });
  }));

  check(await testAsync('a successful hand-over clears the failed mark (clearHandOverFailed, api.ts spawnDesktop)', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      markHandOverFailed(RES_ID);
      assert.equal((await spawnReq(cfg, HAND_OVER)).status, 200);
      assert.equal(handOverFailedIds().has(RES_ID), false);
    });
  }));

  check(await testAsync('a hand-over answering 500 "open failed" keeps the failed mark: the retry failed too', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      markHandOverFailed(RES_ID);
      d.reject = true;
      const prevError = console.error;
      console.error = () => undefined;
      const failed = await spawnReq(cfg, HAND_OVER).finally(() => { console.error = prevError; });
      assert.equal(failed.status, 500);
      assert.equal(handOverFailedIds().has(RES_ID), true);
    });
  }));

  check(await testAsync('a headless resume clears the failed mark (clearHandOverFailed, api.ts serveSpawn): the user chose to carry on here', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      setSpawner(fakeSpawner([]));
      markHandOverFailed(RES_ID);
      assert.equal((await spawnReq(cfg, { prompt: 'continue', resume: RES_ID })).status, 200);
      assert.equal(handOverFailedIds().has(RES_ID), false);
    });
  }));

  check(await testAsync('a refused headless resume keeps the failed mark: the user got nothing', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      plantRegistry(RES_ID);
      resetArchivedCache();
      markHandOverFailed(RES_ID);
      assert.equal((await spawnReq(cfg, { prompt: 'continue', resume: RES_ID })).status, 409);
      assert.equal(handOverFailedIds().has(RES_ID), true);
    });
  }));

  check(await testAsync('GET of one session row carries handOverFailed: the row-by-id producer passes the set too', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      const rowOf = async (): Promise<Record<string, unknown>> =>
        (await post((_req, res) => serveSessionRow(cfg, RES_ID, res), '')).json as unknown as Record<string, unknown>;
      assert.equal('handOverFailed' in await rowOf(), false);
      markHandOverFailed(RES_ID);
      assert.equal((await rowOf()).handOverFailed, true);
    });
  }));

  check(await testAsync('GET of one session row reads a session this server stopped as idle, though its turn is recent and unfinished', async () => {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const proj = path.join(process.cwd(), '.claude', 'projects', '-fake-proj');
      fs.writeFileSync(path.join(proj, `${RES_ID}.jsonl`), JSON.stringify({
        entrypoint: 'sdk-cli', cwd: process.cwd(), timestamp: new Date(Date.now() - 10_000).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }
      }) + '\n');
      const rowOf = async (): Promise<Record<string, unknown>> =>
        (await post((_req, res) => serveSessionRow(cfg, RES_ID, res), '')).json as unknown as Record<string, unknown>;
      assert.equal((await rowOf()).status, 'working');
      setSpawner(fakeSpawner([]));
      launch(cfg, REF, { prompt: 'continue', permissionMode: 'auto' }, RES_ID);
      assert.equal(stopSession(RES_ID), 'stopped');
      assert.equal((await rowOf()).status, 'idle');
    });
  }));

  check(await testAsync('a session the desktop app holds is 409 "session is open in the desktop app", for a hand-over and a headless resume', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      plantRegistry(RES_ID);
      resetArchivedCache();
      const over = await spawnReq(cfg, HAND_OVER);
      assert.equal(over.status, 409);
      assert.equal(over.json?.error, 'session is open in the desktop app');
      const head = await spawnReq(cfg, { prompt: 'continue', resume: RES_ID });
      assert.equal(head.status, 409);
      assert.equal(head.json?.error, 'session is open in the desktop app');
      assert.equal(d.calls.length, 0);
      assert.equal(children.length, 0);
    });
  }));

  check(await testAsync('a hand-over keeps the resume validation: a terminal session is 400, an unknown one 400', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const term = await spawnReq(cfg, { resume: LOCAL_ID, surface: 'desktop' });
      assert.equal(term.status, 400);
      assert.equal(term.json?.error, 'only dashboard sessions can be resumed');
      const unknown = await spawnReq(cfg, { resume: '44444444-4444-4444-8444-444444444444', surface: 'desktop' });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.json?.error, 'unknown session');
      assert.equal(d.calls.length, 0);
    });
  }));

  /* ----------------------------------------------------------- plugin trim */

  /** An inventory with one plugin the default allowlist keeps and one it switches off. */
  const TRIM_INVENTORY = JSON.stringify([
    { id: 'superpowers@official', scope: 'user', enabled: true }, { id: 'caveman@caveman', scope: 'user', enabled: true }
  ]);

  /**
   * `withResumeHome` plus a stubbed lister (counted) and every launch's argv recorded. The state dir and the headless file sit in the fixture home,
   * so neither the developer's real trim files nor their `headless.json` decide a case.
   */
  async function withTrim(
    fn: (cfg: ReturnType<typeof loadConfig>, t: { calls: string[][]; listed: () => number; gate: (p: Promise<void>) => void }) => Promise<void>
  ): Promise<void> {
    await withResumeHome('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const prev = { state: process.env.DASHBOARD_STATE_DIR, headless: process.env.BM_HEADLESS_FILE };
      process.env.DASHBOARD_STATE_DIR = process.cwd();
      process.env.BM_HEADLESS_FILE = path.join(process.cwd(), 'no-headless.json');
      let listed = 0;
      let wait: Promise<void> = Promise.resolve();
      setPluginLister(async () => { listed++; await wait; return TRIM_INVENTORY; });
      const calls: string[][] = [];
      setSpawner(((_command: string, args: string[]) => {
        calls.push(args.slice());
        return new FakeChild() as unknown as ChildProcess;
      }) as Spawner);
      try {
        await fn(cfg, { calls, listed: () => listed, gate: p => { wait = p; } });
      } finally {
        setPluginLister(null);
        if (prev.state === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prev.state;
        if (prev.headless === undefined) delete process.env.BM_HEADLESS_FILE; else process.env.BM_HEADLESS_FILE = prev.headless;
      }
    });
  }
  const settingsOf = (args: string[]): string | undefined => {
    const i = args.indexOf('--settings');
    return i === -1 ? undefined : args[i + 1];
  };

  check(await testAsync('a trimmed fresh launch passes --settings naming the returned session id, and that file exists', async () => {
    await withTrim(async (cfg, t) => {
      const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', trimPlugins: true });
      assert.equal(reply.status, 200);
      const id = (reply.json as { sessionId?: string } | null)?.sessionId;
      const file = path.join(trimDir(), `${id}.json`);
      assert.equal(settingsOf(t.calls[0]), file);
      assert.deepEqual(t.calls[0].slice(0, 3), ['-p', '--session-id', id], 'the child runs under the id the file is named by');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { enabledPlugins: { 'caveman@caveman': false } });
    });
  }));

  check(await testAsync('a fresh launch without trimPlugins carries no --settings and never lists plugins', async () => {
    await withTrim(async (cfg, t) => {
      const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', keepPlugins: ['caveman'] });
      assert.equal(reply.status, 200);
      assert.ok(!t.calls[0].includes('--settings'));
      assert.equal(t.listed(), 0);
    });
  }));

  check(await testAsync('suggestionSource marker puts the marker prompt on untrimmed fresh, trimmed fresh (--settings last) and resume launches; echo and off never', async () => {
    await withTrim(async (cfg, t) => {
      const has = (a: string[]): boolean => a.includes('--append-system-prompt') && a[a.indexOf('--append-system-prompt') + 1] === SUGGEST_MARKER_PROMPT;
      try {
        setSettings({ suggestionSource: 'marker' });
        assert.equal((await spawnReq(cfg, { project: '-fake-proj', prompt: 'x' })).status, 200);
        assert.equal((await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', trimPlugins: true })).status, 200);
        assert.equal((await spawnReq(cfg, { prompt: 'go on', resume: RES_ID })).status, 200);
        assert.equal(t.calls.length, 3);
        for (const c of t.calls) assert.ok(has(c), c.join(' '));
        assert.equal(t.calls[1][t.calls[1].length - 2], '--settings', 'the trimmed launch keeps --settings last');
        for (const mode of ['echo', 'off'] as const) {
          resetLaunches();
          t.calls.length = 0;
          setSettings({ suggestionSource: mode });
          assert.equal((await spawnReq(cfg, { project: '-fake-proj', prompt: 'x' })).status, 200);
          assert.ok(!t.calls[0].includes('--append-system-prompt'), mode);
        }
      } finally { resetSettings(); }
    });
  }));

  check(await testAsync('a resume keeps its trim file whatever the request says, and never gains one', async () => {
    await withTrim(async (cfg, t) => {
      const file = writeTrimFile(RES_ID, { 'caveman@caveman': false }) as string;
      const kept = await spawnReq(cfg, { prompt: 'go on', resume: RES_ID });
      assert.equal(kept.status, 200);
      assert.equal(settingsOf(t.calls[0]), file, 'no trimPlugins on the resume, the file is passed again');
      resetLaunches();
      fs.rmSync(file);
      const asked = await spawnReq(cfg, { prompt: 'go on', resume: RES_ID, trimPlugins: true });
      assert.equal(asked.status, 200);
      assert.ok(!t.calls[1].includes('--settings'), 'a session launched untrimmed stays untrimmed');
      assert.ok(!fs.existsSync(file), 'and no file is created for it');
      assert.equal(t.listed(), 0);
    });
  }));

  check(await testAsync('a desktop launch with trimPlugins carries no --settings and never lists plugins', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async cfg => {
      let listed = 0;
      setPluginLister(async () => { listed++; return TRIM_INVENTORY; });
      const calls: string[][] = [];
      setSpawner(((_command: string, args: string[]) => {
        calls.push(args.slice());
        return new FakeChild() as unknown as ChildProcess;
      }) as Spawner);
      try {
        const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', surface: 'desktop', trimPlugins: true });
        assert.equal(reply.status, 200);
        assert.ok(!calls[0].includes('--settings'));
        assert.equal(listed, 0);
      } finally {
        setPluginLister(null);
      }
    });
  }));

  check(await testAsync('two trimmed POSTs racing on the last slot while the inventory is pending: exactly one 200 and one 429', async () => {
    await withTrim(async (cfg, t) => {
      for (let i = 0; i < MAX_LAUNCHING - 1; i++) launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' });
      let release!: () => void;
      t.gate(new Promise<void>(r => { release = r; }));
      const body = { project: '-fake-proj', prompt: 'x', trimPlugins: true };
      const both = Promise.all([spawnReq(cfg, body), spawnReq(cfg, body)]);
      const t0 = Date.now();
      while (t.listed() === 0 && Date.now() - t0 < 2000) await new Promise(r => setTimeout(r, 10));
      await new Promise(r => setTimeout(r, 150)); // the second POST reaches the same pending inventory
      release();
      const statuses = (await both).map(r => r.status).sort();
      assert.deepEqual(statuses, [200, 429]);
      assert.equal(t.listed(), 1, 'the two shared one plugin list');
    });
  }));

  /* ------------------------------------------------- an unexpected throw is a 500 */

  /**
   * `cfg` with a `spawnOwnEntrypoint` that throws when read. `spawnEnv` reads it inside `launch()` ahead of the spawner's own catch, and for the trimmed
   * launch's inventory call, so the throw stands in for any unexpected launcher failure; nothing on the request path reads it earlier.
   */
  const throwingLaunch = (cfg: ReturnType<typeof loadConfig>): ReturnType<typeof loadConfig> =>
    Object.defineProperty({ ...cfg }, 'spawnOwnEntrypoint', { get(): never { throw new Error('launcher blew up'); } });
  /**
   * {@link spawnReq}, but a rejection escaping the handler hangs the socket up: in production index.ts only logs it and the request never gets an answer,
   * which here would hang the suite instead of failing the case.
   */
  const guardedReq = (cfg: ReturnType<typeof loadConfig>, body: object): Promise<Reply> =>
    post((req, res) => { serveSpawn(cfg, req, res).catch(() => res.destroy()); }, JSON.stringify(body));

  check(await testAsync('a trimmed fresh launch whose inventory step throws is 500 "spawn failed": no plugin list, no child', async () => {
    await withTrim(async (cfg, t) => {
      const reply = await guardedReq(throwingLaunch(cfg), { project: '-fake-proj', prompt: 'x', trimPlugins: true });
      assert.deepStrictEqual([reply.status, reply.json?.error], [500, 'spawn failed']);
      assert.equal(t.listed(), 0);
      assert.equal(t.calls.length, 0);
      assert.equal(listLaunching().length, 0, 'the throw came before the store was touched');
    });
  }));

  check(await testAsync('a headless fresh launch whose launcher throws is 500 "spawn failed" and spawns no child', async () => {
    await withTrim(async (cfg, t) => {
      const reply = await guardedReq(throwingLaunch(cfg), { project: '-fake-proj', prompt: 'x' });
      assert.deepStrictEqual([reply.status, reply.json?.error], [500, 'spawn failed']);
      assert.equal(t.calls.length, 0);
    });
  }));

  check(await testAsync('a fresh desktop launch whose launcher throws is 500 "spawn failed": no child, no hand-over watch, nothing opened', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      const reply = await guardedReq(throwingLaunch(cfg), { project: '-fake-proj', prompt: 'x', surface: 'desktop' });
      assert.deepStrictEqual([reply.status, reply.json?.error], [500, 'spawn failed']);
      assert.equal(children.length, 0);
      assert.deepStrictEqual(watchedHandOvers(), []);
      assert.equal(d.calls.length, 0);
    });
  }));

  check(await testAsync('a hand-over whose resume checks throw is 500 "spawn failed": nothing opened, no rail slot or mark taken', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const children: FakeChild[] = [];
      setSpawner(fakeSpawner(children));
      // A running store entry for the session: the liveness check reads its child's pid, and a pid read that throws stands in for a broken handle.
      launch(cfg, REF, { prompt: 'hold it', permissionMode: 'auto' }, undefined, RES_ID);
      assert.equal(adoptLaunched([RES_ID]), 1);
      Object.defineProperty(children[0], 'pid', { configurable: true, get(): never { throw new Error('handle gone'); } });
      try {
        const reply = await guardedReq(cfg, HAND_OVER);
        assert.deepStrictEqual([reply.status, reply.json?.error], [500, 'spawn failed']);
        assert.equal(d.calls.length, 0);
        assert.equal(handOverInFlight(RES_ID), false);
      } finally {
        Object.defineProperty(children[0], 'pid', { configurable: true, writable: true, value: FAKE_PID });
      }
    });
  }));

  check(await testAsync('an unknown surface is 400 "bad surface"', async () => {
    await withDesktop('CLAUDE_BIN=/bin/echo\n', 'darwin', async (cfg, d) => {
      const reply = await spawnReq(cfg, { project: '-fake-proj', prompt: 'x', surface: 'nope' });
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'bad surface');
      assert.equal(d.calls.length, 0);
    });
  }));

  check(await testAsync('the cap frees up as entries leave the store (adopted or stopped)', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      setSpawner(fakeSpawner());
      const ids: string[] = [];
      for (let i = 0; i < MAX_LAUNCHING; i++) {
        ids.push(launch(cfg, REF, { prompt: `slot ${i}`, permissionMode: 'auto' }));
      }
      const capped = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(capped.status, 429);

      // One session shows up on disk — the ordinary way an entry leaves.
      assert.equal(listLaunching().length, MAX_LAUNCHING);
      const freed = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(freed.status, 429, 'still capped until something is adopted');

      assert.equal(adoptLaunched([ids[0]]), 1);
      const after = await post((req, res) => void serveSpawn(cfg, req, res), CAP_BODY);
      assert.equal(after.status, 400, 'a freed slot lets the next launch through');
    });
  }));

  /* ------------------------------------------------ the write gate (#592) */

  // Two untrusted callers, the way a local proxy delivers each: a LAN peer with no token configured, and a public tunnel caller presenting a wrong
  // bearer while a token is set. Each refusal must leave the launch store exactly as it was — the gate is only worth anything if nothing behind it ran.
  const UNTRUSTED: Array<{ who: string; env: string; headers: Record<string, string>; error: string }> = [
    { who: 'a LAN peer', env: 'CLAUDE_BIN=/bin/echo\n', headers: { 'X-Forwarded-For': '192.168.1.5' }, error: 'read-only from this network' },
    {
      who: 'a tunnel caller with a bad token', env: 'CLAUDE_BIN=/bin/echo\nANSWER_TOKEN=the-real-token\n',
      headers: { 'X-Forwarded-For': '203.0.113.7', Authorization: 'Bearer wrong-token' }, error: 'bad token'
    }
  ];

  for (const u of UNTRUSTED) {
    check(await testAsync(`POST /api/spawn from ${u.who} is 403 and spawns nothing`, async () => {
      await withResumeHome(u.env, async cfg => {
        const children: FakeChild[] = [];
        setSpawner(fakeSpawner(children));
        // A body that launches when nothing refuses it: `-fake-proj` is planted, so only the gate stands between this request and the spawner.
        const body = JSON.stringify({ project: '-fake-proj', prompt: 'x' });
        const reply = await post((req, res) => void serveSpawn(cfg, req, res), body, u.headers);
        assert.equal(reply.status, 403);
        assert.equal(reply.json?.error, u.error);
        assert.equal(children.length, 0, 'a refused request must never reach the spawner');
        assert.equal(listLaunching().length, 0, 'a refused request must write no launch record');
      });
    }));

    check(await testAsync(`POST /api/spawn/:id/stop from ${u.who} is 403 and the launch keeps running`, async () => {
      await withEnv(u.env, async cfg => {
        setSpawner(fakeSpawner());
        const id = launch(cfg, REF, { prompt: 'hold a slot', permissionMode: 'auto' });
        const reply = await post((req, res) => serveSpawnStop(cfg, id, req, res), '', u.headers);
        assert.equal(reply.status, 403);
        assert.equal(reply.json?.error, u.error);
        // The mirror of the 200 {stopped:true} case above, which empties the store: here the record must survive untouched.
        assert.deepEqual(listLaunching().map(e => [e.sessionId, e.state]), [[id, 'launching']], 'a refused stop must not remove or fail the launch');
      });
    }));
  }

  /* ------------------------------------- POST /api/sessions/:id/stop (task-19) */

  /** Launch a fake session and adopt it, so the store holds a `running` entry with a live handle. */
  function adoptedSession(cfg: ReturnType<typeof loadConfig>, calls: KillCall[]): string {
    setSpawner(fakeSpawner());
    setGroupKiller((pid, signal) => { calls.push({ pid, signal }); });
    const id = launch(cfg, REF, { prompt: 'a long job', permissionMode: 'auto' });
    assert.equal(adoptLaunched([id]), 1);
    return id;
  }

  check(await testAsync('POST /api/sessions/:id/stop is 404 "remote answers disabled" when the toggle is off', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\nREMOTE_ANSWER=false\n', async cfg => {
      const reply = await post((req, res) => void serveSessionStop(cfg, 'no-such-id', req, res), '');
      assert.equal(reply.status, 404);
      // Distinguishable from the "no live session" 404 the same request gets
      // with the toggle on — which is what makes this discriminating.
      assert.equal(reply.json?.error, 'remote answers disabled');
    });
  }));

  check(await testAsync('POST /api/sessions/:id/stop is 403 for a wrong bearer token', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\nANSWER_TOKEN=the-real-token\n', async cfg => {
      const calls: KillCall[] = [];
      const id = adoptedSession(cfg, calls);
      try {
        const reply = await post(
          (req, res) => void serveSessionStop(cfg, id, req, res), '', { Authorization: 'Bearer wrong-token', 'X-Forwarded-For': '192.168.1.5' }
        );
        assert.equal(reply.status, 403);
        assert.equal(reply.json?.error, 'bad token');
        // The gate is only worth anything if nothing behind it ran.
        assert.equal(calls.length, 0, 'a refused request must not signal anything');
      } finally { setGroupKiller(null); }
    });
  }));

  check(await testAsync('an id the server never spawned is 404 "no live session"', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const reply = await post((req, res) => void serveSessionStop(cfg, 'never-spawned', req, res), '');
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, 'no live session');
    });
  }));

  check(await testAsync('a bare POST with no body at all is a graceful stop, not a 400', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: KillCall[] = [];
      const id = adoptedSession(cfg, calls);
      try {
        // The common request from the row button. An empty body must not 400.
        const reply = await post((req, res) => void serveSessionStop(cfg, id, req, res), '');
        assert.equal(reply.status, 200);
        assert.equal(reply.json?.stopping, true);
        assert.deepEqual(calls, [{ pid: -FAKE_PID, signal: 'SIGTERM' }]);
      } finally { setGroupKiller(null); }
    });
  }));

  check(await testAsync('{"force":true} SIGKILLs; {"force":"yes"} does not — the flag is strict === true', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: KillCall[] = [];
      const id = adoptedSession(cfg, calls);
      try {
        const forced = await post((req, res) => void serveSessionStop(cfg, id, req, res), '{"force":true}');
        assert.equal(forced.status, 200);
        assert.equal(forced.json?.stopped, true);
        assert.deepEqual(calls[0], { pid: -FAKE_PID, signal: 'SIGKILL' });
      } finally { setGroupKiller(null); }
    });

    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: KillCall[] = [];
      const id = adoptedSession(cfg, calls);
      try {
        // A truthy string is not evidence the caller meant to skip the grace
        // window and SIGKILL, so it routes to the graceful path.
        const soft = await post((req, res) => void serveSessionStop(cfg, id, req, res), '{"force":"yes"}');
        assert.equal(soft.status, 200);
        assert.equal(soft.json?.stopping, true);
        assert.deepEqual(calls[0], { pid: -FAKE_PID, signal: 'SIGTERM' });
      } finally { setGroupKiller(null); }
    });
  }));

  check(await testAsync('a present-but-unparseable body IS a 400 — only an absent one is forgiven', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      const calls: KillCall[] = [];
      const id = adoptedSession(cfg, calls);
      try {
        const reply = await post((req, res) => void serveSessionStop(cfg, id, req, res), BAD_BODY);
        assert.equal(reply.status, 400);
        assert.equal(reply.json?.error, 'bad body');
        assert.equal(calls.length, 0);
      } finally { setGroupKiller(null); }
    });
  }));

  check(await testAsync('POST /api/spawn/:id/stop still answers 200 {stopped:true} for a launching entry', async () => {
    await withEnv('CLAUDE_BIN=/bin/echo\n', async cfg => {
      // Unchanged from before task-19: the two handlers now share one store
      // operation, and this route's documented behaviour is part of that.
      setSpawner(fakeSpawner());
      const id = launch(cfg, REF, { prompt: 'hold a slot', permissionMode: 'auto' });
      const reply = await post((req, res) => serveSpawnStop(cfg, id, req, res), '');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.stopped, true);
      assert.equal(listLaunching().length, 0);
    });
  }));

  /* ------------------------------------ the same route through the real router */

  /** The route table, the method guard and `decodePath` only exist above the handler. */
  const ROUTER_ENV = 'SKIP_PROC_SCAN=true\nSHOW_USAGE=false\nCLAUDE_BIN=/bin/echo\n';

  check(await testAsync('GET /api/sessions/:id/stop is 405 with an Allow: POST header', async () => {
    await withServer(ROUTER_ENV, async h => {
      const reply = await h.req('/api/sessions/some-id/stop');
      assert.equal(reply.status, 405);
      assert.equal(reply.headers['allow'], 'POST');
    });
  }));

  /**
   * A fresh launch into a project the `?project=` filter leaves out, through the real router (#471). `plant` false leaves the transcript off disk;
   * returns the launch id and what the filtered poll reported as `launching`.
   */
  async function filteredPoll(plant: boolean): Promise<{ id: string; launching: string[]; stored: string[] }> {
    let out = { id: '', launching: [] as string[], stored: [] as string[] };
    await withServer(ROUTER_ENV, async h => {
      resetLaunches();
      setSpawner(fakeSpawner());
      try {
        const id = launch(h.cfg, REF, { prompt: 'filtered out', permissionMode: 'auto' });
        if (plant) {
          h.plant(id, [
            { type: 'user', entrypoint: 'sdk-cli', cwd: h.home, timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } },
            { type: 'assistant', entrypoint: 'sdk-cli', cwd: h.home, timestamp: new Date().toISOString(),
              message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }
          ]);
        }
        const reply = await h.req('/api/sessions?project=no-such-filter-project');
        assert.equal(reply.status, 200);
        assert.deepEqual((reply.json?.sessions as unknown[]).length, 0, 'the filter hides the launched project');
        const launching = (reply.json?.launching as { sessionId: string }[]).map(e => e.sessionId);
        const stored = listLaunching().filter(e => e.state === 'launching').map(e => e.sessionId);
        out = { id, launching, stored };
      } finally {
        resetLaunches();
        setSpawner(null);
      }
    });
    return out;
  }

  check(await testAsync('a filtered poll adopts a launch whose transcript makes a row, though the filter hides that row', async () => {
    const { id, launching, stored } = await filteredPoll(true);
    assert.ok(!launching.includes(id), 'no launching phantom once the transcript makes a row');
    assert.ok(!stored.includes(id), 'the store moved it out of launching');
  }));

  check(await testAsync('a filtered poll still reports a launch with no transcript yet as launching', async () => {
    const { id, launching, stored } = await filteredPoll(false);
    assert.ok(launching.includes(id));
    assert.ok(stored.includes(id));
  }));

  check(await testAsync('POST /api/sessions/%ZZ/stop is 400 and the server keeps answering', async () => {
    await withServer(ROUTER_ENV, async h => {
      // `decodeURIComponent` throws a URIError on a lone `%ZZ`, synchronously
      // inside the request listener — `decodePath` is what keeps that from
      // taking the whole dashboard down.
      const reply = await h.req('/api/sessions/%ZZ/stop', { method: 'POST', body: '' });
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'bad path encoding');
      const after = await h.req('/api/sessions/some-id/stop', { method: 'POST', body: '' });
      assert.equal(after.status, 404, 'the process survived the malformed path');
    });
  }));

  check(await testAsync('GET /api/sessions carries stopState on the adopted spawned row and omits it elsewhere', async () => {
    await withServer(ROUTER_ENV, async h => {
      resetLaunches();
      setSpawner(fakeSpawner());
      try {
        const spawned = launch(h.cfg, REF, { prompt: 'a long job', permissionMode: 'auto' });
        h.plant(spawned);
        h.plant('11111111-2222-4333-8444-555555555555');

        // Poll 1 scans, *then* adopts — so the field is not there yet. This
        // ordering is deliberate (a launch must not be reported as both a
        // `launching` row and a real one in the same response), and the one
        // poll of latency it costs is worth pinning rather than rediscovering.
        const first = await h.req('/api/sessions');
        assert.equal(first.status, 200);
        const firstRows = first.json?.sessions as { id: string; stopState?: string }[];
        assert.equal(firstRows.find(r => r.id === spawned)?.stopState, undefined);

        const second = await h.req('/api/sessions');
        const rows = second.json?.sessions as { id: string; stopState?: string }[];
        assert.equal(rows.length, 2);
        assert.equal(rows.find(r => r.id === spawned)?.stopState, 'ready');
        // Absent, not false: a row nothing here can signal carries no field.
        const other = rows.find(r => r.id !== spawned)!;
        assert.equal('stopState' in other, false, 'a non-spawned row must omit the field entirely');
      } finally { setSpawner(null); resetLaunches(); }
    });
  }));

  /* ------------------------------------ SYNC_PERMISSION_MODE on /api/health */

  const syncMode = async (env: string): Promise<unknown> => {
    let mode: unknown;
    await withServer(ROUTER_ENV + env, async h => {
      const reply = await h.req('/api/health');
      assert.equal(reply.status, 200);
      mode = reply.json?.syncPermissionMode;
    });
    return mode;
  };

  check(await testAsync('health reports syncPermissionMode auto when SYNC_PERMISSION_MODE is unset', async () => {
    assert.equal(await syncMode(''), 'auto');
  }));

  check(await testAsync('SYNC_PERMISSION_MODE=plan is reported as plan', async () => {
    assert.equal(await syncMode('SYNC_PERMISSION_MODE=plan\n'), 'plan');
  }));

  check(await testAsync('SYNC_PERMISSION_MODE above the default auto ceiling is reported as auto', async () => {
    assert.equal(await syncMode('SYNC_PERMISSION_MODE=bypassPermissions\n'), 'auto');
  }));

  check(await testAsync('SYNC_PERMISSION_MODE=bypassPermissions under a bypassPermissions ceiling is kept', async () => {
    assert.equal(await syncMode('SYNC_PERMISSION_MODE=bypassPermissions\nSPAWN_MAX_PERMISSION=bypassPermissions\n'), 'bypassPermissions');
  }));

  check(await testAsync('an unrecognized SYNC_PERMISSION_MODE falls back to auto', async () => {
    assert.equal(await syncMode('SYNC_PERMISSION_MODE=Plan\n'), 'auto');
  }));

  console.log(`\n  ${ok}/${total} passed`);
  overrideClaudeRoots(null);
  return total - ok;
}
