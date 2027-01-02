/**
 * The routines routes and `GET /api/sessions/:id/row`, driven through the real route table (spec §HTTP). Nothing here reaches the OS: the
 * reconcile runner is a recorder that fails the case if anything calls it, the liveness probe is a table, the plugin is never installed (so Run now
 * answers `no-plugin` before any spawn), and Finder is `overrideOpenFolder`.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, userRecord, withServer } from '../api-harness.js';
import type { Harness, Reply } from '../api-harness.js';
import { installedFrom, overridePinRows, resetRejectedWriteLog } from '../../server/api.js';
import { encodeProjectDir, holdCwdWarm } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { overrideOpenFolder } from '../../server/lib/open-folder.js';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resetRoutineBoot, setRoutineProbe } from '../../server/lib/routine-boot.js';
import { PLUGIN_ID, scheduled, setReconcileHost, setRoutineRunner } from '../../server/lib/routine-reconcile.js';
import { claimOwner, releaseOwner } from '../../server/lib/routine-store.js';
import type { Probe } from '../../server/lib/routine-store.js';
import { resetSettings, setPinned } from '../../server/lib/settings.js';
import { setSpawner } from '../../server/lib/spawn.js';
import { nextAfter, parseCron } from '../../shared/cron.js';
import { parseJob } from '../../shared/routine-file.js';
import { runsQueryString } from '../../client/src/lib/routines.js';
import type { ReconcileChange, ReconcileReport, RoutineFile, RoutineRunsResponse, RoutinesResponse, Session } from '../../shared/types.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nROUTINES_DIR=~/routines\nROUTINE_MACHINE=mac\nNTFY_TOPIC=\n';
const OWNER = 'ROUTINES_OWNER=true\n';
const UNTRUSTED = { 'X-Forwarded-For': '192.168.1.5' };
const DAY = 24 * 3600_000;
const LIVE_PID = 4343;

const NO_PROBE: Probe = { alive: () => false, command: () => null };
/** `LIVE_PID` is a live wrapper for job `x`; nothing else is alive. */
const RUN_PROBE: Probe = {
  alive: (pid) => pid === LIVE_PID,
  command: (pid) => (pid === LIVE_PID ? '/usr/local/bin/node /p/lib/run-routine.mjs x' : null)
};

const job = (o: { run?: 'claude' | 'shell'; enabled?: boolean; extra?: string[] } = {}): string => [
  '---', 'cron: "0 9 * * *"', `run: ${o.run ?? 'claude'}`, `enabled: ${o.enabled ?? true}`, ...(o.extra ?? []), '---',
  ...(o.run === 'shell' ? ['```bash', 'echo hi', '```'] : ['/git-sync']), ''
].join('\n');

interface Ctx {
  h: Harness;
  routines: string;
  runs: string;
  /** Every reconcile launch; a case that reaches one fails at the end. */
  launches: string[];
}

const dirsOf = (h: Harness) => ({ routines: path.join(h.home, 'routines'), runs: path.join(h.home, '.claude', 'routines', 'runs') });

/** A server with a fresh routines folder; owner when `owner`, released after. */
async function withRoutines(env: string, owner: boolean, fn: (c: Ctx) => Promise<void>): Promise<void> {
  overrideClaudeRoots([]);
  try {
    await withServer(ENV + (owner ? OWNER : '') + env, async h => {
      resetSettings();
      resetRoutineBoot();
      setRoutineProbe(NO_PROBE);
      setReconcileHost({ probe: NO_PROBE });
      const launches: string[] = [];
      setRoutineRunner(async (cmd, args) => { launches.push([cmd, ...args].join(' ')); return { code: 1, stdout: '', stderr: 'fake' }; });
      const { routines, runs } = dirsOf(h);
      fs.mkdirSync(routines, { recursive: true });
      fs.mkdirSync(runs, { recursive: true });
      if (owner) assert.strictEqual(claimOwner(h.cfg, NO_PROBE), 'owner');
      try {
        await fn({ h, routines, runs, launches });
        assert.deepStrictEqual(launches, [], 'no launchctl / crontab / pgrep from these routes without a plugin');
      } finally {
        releaseOwner();
        setRoutineRunner(null);
        setReconcileHost(null);
        setRoutineProbe(null);
        resetRoutineBoot();
        overrideOpenFolder({ run: null, platform: null });
        resetSettings();
      }
    });
  } finally {
    overrideClaudeRoots(null);
  }
}

/** `p`, or a rejection once `ms` pass: a handler that never answers fails the case instead of hanging the suite. */
function within<T>(p: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms).unref())]);
}

function send(h: Harness, method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return h.req(pathname, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), headers });
}

const writeJob = (c: Ctx, name: string, text: string): string => {
  const file = path.join(c.routines, `${name}.md`);
  fs.writeFileSync(file, text);
  return file;
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** One finished run of `jobName`, `msAgo` before now; `failed` steps make it a failed run. */
function logRun(c: Ctx, id: string, jobName: string, msAgo: number, failed = 0, pid = 4242): void {
  const at = Date.now() - msAgo;
  const lines = [
    { kind: 'start', run: id, job: jobName, machine: 'mac', trigger: 'schedule', at: iso(at), late: false, steps: 1, pid },
    { kind: 'end', run: id, at: iso(at + 500), ms: 500, ok: failed ? 0 : 1, failed, skipped: 0, stopped: false }
  ];
  fs.appendFileSync(path.join(c.runs, 'mac.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}

/** `n` finished runs of `jobName`, a second apart and the newest a minute old: `<jobName>-0` is the newest, `<jobName>-<n-1>` the oldest. */
function logRuns(c: Ctx, jobName: string, n: number): void {
  for (let i = 0; i < n; i++) logRun(c, `${jobName}-${i}`, jobName, 60_000 + i * 1000);
}

function logStart(c: Ctx, id: string, jobName: string, msAgo: number, pid: number): void {
  const line = { kind: 'start', run: id, job: jobName, machine: 'mac', trigger: 'manual', at: iso(Date.now() - msAgo), late: false, steps: 1, pid };
  fs.appendFileSync(path.join(c.runs, 'mac.jsonl'), JSON.stringify(line) + '\n');
}

/** Two pins whose folders share the basename `repo`, so `foreach: [repo]` is ambiguous. */
function plantAmbiguousPins(h: Harness): void {
  for (const parent of ['a', 'b']) {
    const cwd = path.join(h.home, 'projs', parent, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const dirName = encodeProjectDir(cwd);
    const dir = path.join(h.home, '.claude', 'projects', dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${parent}-1.jsonl`), JSON.stringify(userRecord(`${parent}-u1`, 'hi', cwd)) + '\n');
    assert.notStrictEqual(setPinned(dirName, true), null);
  }
}

const listing = (dir: string): string[] => fs.readdirSync(dir).sort();

/** An installed plugin under the harness HOME and a recording spawner that plays the wrapper's `start` line, so Run now answers without its 2 s wait. */
function installAndSpawn(c: Ctx): string[][] {
  const install = path.join(c.h.home, 'plugin-install');
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(install, 'lib', 'run-routine.mjs'), '// fixture, never run\n');
  fs.mkdirSync(path.join(c.h.home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(c.h.home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath: install, version: '1.0.0' }] } }));
  const calls: string[][] = [];
  setSpawner((_command, args) => {
    calls.push(args);
    logStart(c, `r-${calls.length}`, 'x', 0, 99);
    return Object.assign(new EventEmitter(), { pid: 99, unref: () => {} }) as unknown as ChildProcess;
  });
  return calls;
}

export async function run(): Promise<number> {
  console.log('\n=== routines endpoints (api.ts via the router) ===\n');
  let p = 0;
  let f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(await testAsync('GET /api/routines: the ledger shape on the owner, nextAt only for a job that is due, last and running off the log', async () => {
    await withRoutines('', true, async c => {
      setRoutineProbe(RUN_PROBE);
      writeJob(c, 'x', job());
      writeJob(c, 'paused', job({ enabled: false }));
      writeJob(c, 'broken', '---\ncron: nonsense\n---\nx\n');
      logRun(c, 'r-old', 'x', 2 * DAY);
      logRun(c, 'r-new', 'x', DAY, 1);
      logStart(c, 'r-live', 'x', 60_000, LIVE_PID);
      const r = await send(c.h, 'GET', '/api/routines');
      assert.strictEqual(r.status, 200);
      const body = r.json as unknown as RoutinesResponse;
      assert.strictEqual(body.machine, 'mac');
      assert.strictEqual(body.dir, c.routines);
      assert.strictEqual(body.owner, 'owner');
      assert.strictEqual(body.reconcile.state, 'no-plugin');
      assert.deepStrictEqual(body.jobs.map(j => j.name), ['broken', 'paused', 'x']);
      const by = new Map(body.jobs.map(j => [j.name, j]));
      const x = by.get('x')!;
      assert.strictEqual(x.installed, false, 'a no-plugin report knows nothing is installed');
      assert.ok(x.nextAt && Date.parse(x.nextAt) > Date.now(), `nextAt ${x.nextAt}`);
      assert.strictEqual(new Date(x.nextAt).getMinutes(), 0);
      assert.strictEqual(x.last?.id, 'r-new');
      assert.strictEqual(x.last?.state, 'failed');
      assert.strictEqual(x.running?.id, 'r-live');
      assert.strictEqual(by.get('paused')!.nextAt, null);
      const broken = by.get('broken')!;
      assert.strictEqual(broken.job, null);
      assert.ok(broken.errors.length > 0);
    });
  }));

  tally(await testAsync('installedFrom: read off the planned changes; a bare report (not owner, no plugin, bad machine, failed early) is false', async () => {
    const report = (state: ReconcileReport['state'], changes: ReconcileChange[] = [], unchanged = 0): ReconcileReport =>
      ({ state, changes, unchanged, error: null, at: '' });
    const one = (action: ReconcileChange['action'], why = ''): ReconcileReport => report('drift', [{ name: 'x', action, why }]);
    assert.strictEqual(installedFrom(one('install'), 'x', true), false);
    assert.strictEqual(installedFrom(one('update'), 'x', true), true);
    assert.strictEqual(installedFrom(one('remove'), 'x', false), true);
    assert.strictEqual(installedFrom(one('pending', 'running'), 'x', false), true, 'a removal deferred behind a live run is still installed');
    assert.strictEqual(installedFrom(one('pending', 'file unreadable'), 'x', true), true, 'a job held because its file could not be read stays installed');
    assert.strictEqual(installedFrom(one('pending', 'no claude'), 'x', true), false);
    assert.strictEqual(installedFrom(report('in-sync', [], 1), 'x', true), true, 'no change for a wanted job: it is installed');
    assert.strictEqual(installedFrom(report('in-sync', [], 1), 'x', false), false);
    const manual = parseJob('x', ['---', 'cron: manual', 'run: shell', '---', '```bash', 'true', '```', ''].join('\n'), 'mac').job;
    assert.ok(manual);
    assert.strictEqual(installedFrom(report('in-sync', [], 1), 'x', scheduled(manual)), false, 'a manual job is never wanted, so never installed');
    for (const bare of ['not-owner', 'no-plugin', 'bad-machine'] as const) assert.strictEqual(installedFrom(report(bare), 'x', true), false, bare);
    assert.strictEqual(installedFrom(report('failed'), 'x', true), false, 'failed before planning');
    assert.strictEqual(installedFrom(report('failed', [], 2), 'x', true), true, 'failed applying, but planned');
  }));

  // The run log forgets runs past retention, but never a job's last (spec 2026-11-14-poll-path-probes A7).
  tally(await testAsync('GET /api/routines: a job whose only run is 300 days old still shows it as last', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'b', job());
      logRun(c, 'r-a-old', 'a', 300 * DAY);
      logRun(c, 'r-a-new', 'a', DAY);
      logRun(c, 'r-b-old', 'b', 300 * DAY);
      const body = (await send(c.h, 'GET', '/api/routines')).json as unknown as RoutinesResponse;
      const b = body.jobs.find(j => j.name === 'b')!;
      assert.strictEqual(b.last?.id, 'r-b-old');
    });
  }));

  // #631: cron text is the host's clock, so the client renders every routine time in this zone.
  tally(await testAsync('GET /api/routines names the host time zone', async () => {
    await withRoutines('', true, async c => {
      const body = (await send(c.h, 'GET', '/api/routines')).json as unknown as RoutinesResponse;
      assert.ok(body.timeZone, 'a non-empty zone');
      assert.strictEqual(body.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
  }));

  tally(await testAsync('GET /api/routines on a non-owner: owner { ownedBy: "" }, reconcile not-owner, installed false', async () => {
    await withRoutines('', false, async c => {
      writeJob(c, 'x', job());
      const body = (await send(c.h, 'GET', '/api/routines')).json as unknown as RoutinesResponse;
      assert.deepStrictEqual(body.owner, { ownedBy: '' });
      assert.strictEqual(body.reconcile.state, 'not-owner');
      assert.strictEqual(body.jobs[0].installed, false);
    });
  }));

  tally(await testAsync('GET /api/routines/runs?days=7&job=x&outcome=failed&runner=claude filters; stats keep every outcome of the scope', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      writeJob(c, 'y', job({ run: 'shell' }));
      logRun(c, 'x-ancient', 'x', 20 * DAY, 1);
      logRun(c, 'x-ok', 'x', 2 * DAY);
      logRun(c, 'x-fail', 'x', DAY, 1);
      logRun(c, 'y-fail', 'y', DAY / 2, 1);
      const r = await send(c.h, 'GET', '/api/routines/runs?days=7&job=x&outcome=failed&runner=claude');
      assert.strictEqual(r.status, 200);
      const body = r.json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(body.runs.map(x => x.id), ['x-fail']);
      assert.strictEqual(body.stats.byDay.length, 7);
      assert.strictEqual(body.stats.runs, 2, 'x-ok and x-fail: the outcome filter narrows the list, not the stats');

      const shell = (await send(c.h, 'GET', '/api/routines/runs?days=7&runner=shell')).json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(shell.runs.map(x => x.id), ['y-fail']);
      const month = (await send(c.h, 'GET', '/api/routines/runs?days=30')).json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(month.runs.map(x => x.id), ['y-fail', 'x-fail', 'x-ok', 'x-ancient'], 'newest first, the 30-day window');
      const odd = (await send(c.h, 'GET', '/api/routines/runs?days=12')).json as unknown as RoutineRunsResponse;
      assert.strictEqual(odd.stats.byDay.length, 30, 'a window outside 7 | 30 | 90 reads as 30');
      const bad = await send(c.h, 'GET', '/api/routines/runs?outcome=bogus');
      assert.deepStrictEqual([bad.status, bad.json], [400, { error: 'bad outcome' }], 'an unknown outcome is refused, never read as no filter');
      const del = await send(c.h, 'DELETE', '/api/routines/runs');
      assert.deepStrictEqual([del.status, del.headers.allow], [405, 'GET']);
    });
  }));

  tally(await testAsync('GET /api/routines/runs answers the query the client builds: runsQueryString round-trips through serveRoutineRuns', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      writeJob(c, 'y', job({ run: 'shell' }));
      logRun(c, 'x-old', 'x', 3 * DAY, 1);
      logRun(c, 'x-mid', 'x', 2.5 * DAY, 1);
      logRun(c, 'x-ok', 'x', 2 * DAY);
      logRun(c, 'x-fail', 'x', DAY, 1);
      logRun(c, 'y-fail', 'y', DAY / 2, 1);
      const r = await send(c.h, 'GET', `/api/routines/runs${runsQueryString({ days: 7, job: 'x', outcome: 'failed', runner: 'claude', limit: 1, focus: 'x-old' })}`);
      assert.strictEqual(r.status, 200);
      const body = r.json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(body.runs.map(x => x.id), ['x-fail', 'x-old'], 'a page of one, then the focused run');
      assert.strictEqual(body.matched, 3);
    });
  }));

  // #1007: the whole window used to go out on every 3 s poll.
  const runsOf = async (c: Ctx, query: string): Promise<RoutineRunsResponse> => {
    const r = await send(c.h, 'GET', `/api/routines/runs?${query}`);
    assert.strictEqual(r.status, 200, query);
    return r.json as unknown as RoutineRunsResponse;
  };
  const ids = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `x-${from + i}`);

  tally(await testAsync('GET /api/routines/runs sends the newest 100 by default, or `limit`; matched and stats cover the whole window', async () => {
    await withRoutines('', true, async c => {
      logRuns(c, 'x', 120);
      const page = await runsOf(c, 'days=7');
      assert.deepStrictEqual(page.runs.map(r => r.id), ids(0, 100), 'newest first');
      assert.deepStrictEqual([page.matched, page.stats.runs], [120, 120]);
      assert.deepStrictEqual((await runsOf(c, 'days=7&limit=3')).runs.map(r => r.id), ids(0, 3));
      assert.strictEqual((await runsOf(c, 'days=7&limit=110')).runs.length, 110);
      const none = await runsOf(c, 'days=7&limit=0');
      assert.deepStrictEqual([none.runs, none.matched], [[], 120], 'limit=0 is the stats alone');
      assert.deepStrictEqual(none.stats, page.stats);
      for (const bad of ['-1', '1.5', 'abc', '']) assert.strictEqual((await runsOf(c, `days=7&limit=${bad}`)).runs.length, 100, `limit=${bad}`);
    });
  }));

  tally(await testAsync('GET /api/routines/runs clamps `limit` at 1000', async () => {
    await withRoutines('', true, async c => {
      logRuns(c, 'x', 1005);
      const body = await runsOf(c, 'days=7&limit=5000');
      assert.deepStrictEqual([body.runs.length, body.matched], [1000, 1005]);
    });
  }));

  tally(await testAsync('GET /api/routines/runs?focus= appends a matching run older than the page, and only that', async () => {
    await withRoutines('', true, async c => {
      logRuns(c, 'x', 20);
      logRuns(c, 'y', 1);
      const page = async (query: string): Promise<string[]> => (await runsOf(c, `days=7&job=x&limit=3${query}`)).runs.map(r => r.id);
      assert.deepStrictEqual(await page('&focus=x-19'), [...ids(0, 3), 'x-19']);
      assert.deepStrictEqual(await page('&focus=x-1'), ids(0, 3), 'already on the page');
      assert.deepStrictEqual(await page('&focus=y-0'), ids(0, 3), 'another job, which the filter excludes');
      assert.deepStrictEqual(await page('&focus=nope'), ids(0, 3), 'no such run');
    });
  }));

  tally(await testAsync('a step\'s tail goes out as its last non-blank line, from /api/routines/runs and /api/routines alike', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job({ run: 'shell' }));
      const at = Date.now() - 60_000;
      fs.appendFileSync(path.join(c.runs, 'mac.jsonl'), [
        { kind: 'start', run: 'x-0', job: 'x', machine: 'mac', trigger: 'schedule', at: iso(at), late: false, steps: 1, pid: 4242 },
        { kind: 'step-start', run: 'x-0', step: 0, cwd: '/r', at: iso(at) },
        { kind: 'step-end', run: 'x-0', step: 0, at: iso(at + 400), ms: 400, exit: 0, outcome: 'ok', tail: 'one\ntwo\n\n' },
        { kind: 'end', run: 'x-0', at: iso(at + 500), ms: 500, ok: 1, failed: 0, skipped: 0, stopped: false }
      ].map(l => JSON.stringify(l)).join('\n') + '\n');
      const routes: Array<[string, (body: unknown) => string | null | undefined]> = [
        ['/api/routines/runs', body => (body as RoutineRunsResponse).runs[0].steps[0].tail],
        ['/api/routines', body => (body as RoutinesResponse).jobs[0].last?.steps[0].tail]
      ];
      for (const [url, tailOf] of routes) assert.strictEqual(tailOf((await send(c.h, 'GET', url)).json), 'two', url);
    });
  }));

  tally(await testAsync('a run of a deleted job whose wrapper cannot be judged ages out against the default timeout, never running for ever', async () => {
    await withRoutines('', true, async c => {
      // Alive but unreadable: the liveness check answers null, so only the age rule can end the run.
      setRoutineProbe({ alive: () => true, command: () => null });
      logStart(c, 'gone-old', 'gone', 3 * 3600_000, 5555);
      logStart(c, 'gone-new', 'gone', 60_000, 5556);
      const body = (await send(c.h, 'GET', '/api/routines/runs?job=gone')).json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(body.runs.map(r => [r.id, r.state]), [['gone-new', 'running'], ['gone-old', 'lost']]);
    });
  }));

  tally(await testAsync('a run whose wrapper cannot be judged ages out against its own job\'s timeout, longer or shorter than the default', async () => {
    await withRoutines('', true, async c => {
      setRoutineProbe({ alive: () => true, command: () => null });
      writeJob(c, 'slow', job({ extra: ['timeout: 5h'] }));
      writeJob(c, 'quick', job({ extra: ['timeout: 10m'] }));
      logStart(c, 'slow-6h', 'slow', 6 * 3600_000, 5561);
      logStart(c, 'slow-3h', 'slow', 3 * 3600_000, 5562);
      logStart(c, 'quick-30m', 'quick', 30 * 60_000, 5563);
      logStart(c, 'quick-60s', 'quick', 60_000, 5564);
      const body = (await send(c.h, 'GET', '/api/routines/runs')).json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(body.runs.map(r => [r.id, r.state]),
        [['quick-60s', 'running'], ['quick-30m', 'lost'], ['slow-3h', 'running'], ['slow-6h', 'lost']]);
    });
  }));

  tally(await testAsync('GET /api/routines/runs is the runs list even with a runs.md on disk, never a job lookup', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'runs', job());
      const r = await send(c.h, 'GET', '/api/routines/runs');
      assert.strictEqual(r.status, 200);
      assert.ok(Array.isArray(r.json?.runs) && r.json?.stats, JSON.stringify(r.json));
      assert.strictEqual(r.json?.text, undefined);
    });
  }));

  tally(await testAsync('GET /api/routines/:name: the raw file and its parse; 404 for no file, 400 for a bad name', async () => {
    await withRoutines('', false, async c => {
      const text = job();
      writeJob(c, 'x', text);
      const r = await send(c.h, 'GET', '/api/routines/x');
      assert.strictEqual(r.status, 200);
      const body = r.json as unknown as RoutineFile;
      assert.strictEqual(body.text, text);
      assert.strictEqual(body.job?.name, 'x');
      assert.strictEqual((await send(c.h, 'GET', '/api/routines/nope')).status, 404);
      assert.strictEqual((await send(c.h, 'GET', '/api/routines/X')).status, 400);
    });
  }));

  const SECRET_JOBS: Array<[string, string]> = [
    ['a shell script', ['---', 'cron: "0 9 * * *"', 'run: shell', 'enabled: true', '---', '```bash',
      'curl -H "Authorization: Bearer abc123" https://x.dev', '```', ''].join('\n')],
    ['the gate and the tools of a claude job', job({ extra: [
      'when: curl -H "Authorization: Bearer abc123" https://x.dev', 'allowed-tools: [Read, Bash(API_TOKEN=abc123 deploy)]'] })]
  ];
  const RIGHT = { ...UNTRUSTED, Authorization: 'Bearer s3cret' };
  const WRONG = { ...UNTRUSTED, Authorization: 'Bearer nope' };
  for (const [what, text] of SECRET_JOBS) {
    tally(await testAsync(`a secret in ${what}: the ledger hides it from every peer, GET /:name from one that may not write (#1009)`, async () => {
      await withRoutines('ANSWER_TOKEN=s3cret\n', true, async c => {
        const file = writeJob(c, 'x', text);
        const { mtimeMs } = fs.statSync(file);
        const errors: string[] = [];
        const real = console.error;
        console.error = (...a: unknown[]): void => { errors.push(a.map(String).join(' ')); };
        resetRejectedWriteLog();
        try {
          for (const [peer, headers] of [['this machine', {}], ['no token', UNTRUSTED], ['the token', RIGHT]] as Array<[string, Record<string, string>]>) {
            const r = await send(c.h, 'GET', '/api/routines', undefined, headers);
            assert.strictEqual(r.status, 200, peer);
            assert.ok(!r.raw.includes('abc123'), `ledger, ${peer}`);
            const row = (r.json as unknown as RoutinesResponse).jobs[0];
            assert.ok(row.job !== null && row.text.includes('[redacted]'), `ledger, ${peer}`);
            assert.deepStrictEqual([row.redacted, row.mtimeMs], [undefined, mtimeMs], `ledger, ${peer}`);
          }
          for (const [peer, headers] of [['no token', UNTRUSTED], ['a wrong token', WRONG]] as Array<[string, Record<string, string>]>) {
            const r = await send(c.h, 'GET', '/api/routines/x', undefined, headers);
            assert.strictEqual(r.status, 200, peer);
            assert.ok(!r.raw.includes('abc123'), peer);
            const body = r.json as unknown as RoutineFile;
            assert.deepStrictEqual([body.redacted, body.mtimeMs, body.name], [true, 0, 'x'], peer);
            assert.ok(body.text.includes('[redacted]'), peer);
          }
          for (const [peer, headers] of [['this machine', {}], ['the token', RIGHT]] as Array<[string, Record<string, string>]>) {
            const body = (await send(c.h, 'GET', '/api/routines/x', undefined, headers)).json as unknown as RoutineFile;
            assert.deepStrictEqual([body.text, body.redacted, body.mtimeMs], [text, undefined, mtimeMs], peer);
          }
        } finally { console.error = real; }
        assert.deepStrictEqual(errors.filter(l => l.includes('rejected write')), [], 'a read is no rejected write');
      });
    }));
  }

  tally(await testAsync('GET /:name from a peer that may not write carries the pin errors too: the drawer shows them in place of its own check (#1009)', async () => {
    await withRoutines('ANSWER_TOKEN=s3cret\n', true, async c => {
      plantAmbiguousPins(c.h);
      const text = job({ extra: ['foreach: [repo]'] });
      const file = writeJob(c, 'x', text);
      const shown = (await send(c.h, 'GET', '/api/routines/x', undefined, UNTRUSTED)).json as unknown as RoutineFile;
      assert.match(JSON.stringify(shown.errors), /repo is ambiguous/);
      assert.deepStrictEqual([shown.job, shown.redacted, shown.mtimeMs], [null, true, 0]);
      const raw = (await send(c.h, 'GET', '/api/routines/x', undefined, RIGHT)).json as unknown as RoutineFile;
      assert.deepStrictEqual([raw.text, raw.errors, raw.mtimeMs], [text, [], fs.statSync(file).mtimeMs], 'a writer gets the file as it was; /validate judges it');
    });
  }));

  tally(await testAsync('a pin read that throws answers the redacted GET 500 and leaves the raw one alone (#1009)', async () => {
    await withRoutines('ANSWER_TOKEN=s3cret\n', true, async c => {
      writeJob(c, 'x', job());
      overridePinRows(() => { throw new Error('listing blew up'); });
      try {
        const r = await within(send(c.h, 'GET', '/api/routines/x', undefined, UNTRUSTED));
        assert.deepStrictEqual([r.status, r.json], [500, { error: 'validate failed' }]);
        assert.strictEqual((await within(send(c.h, 'GET', '/api/routines/x', undefined, RIGHT))).status, 200);
      } finally { overridePinRows(null); }
    });
  }));

  tally(await testAsync('PUT of a redacted reading (mtimeMs 0) → 409 changed and the file keeps its bytes (#1009)', async () => {
    await withRoutines('ANSWER_TOKEN=s3cret\n', true, async c => {
      const text = SECRET_JOBS[0][1];
      const file = writeJob(c, 'x', text);
      const { text: shown, mtimeMs } = (await send(c.h, 'GET', '/api/routines/x', undefined, UNTRUSTED)).json as unknown as RoutineFile;
      const r = await send(c.h, 'PUT', '/api/routines/x', { text: shown, mtimeMs }, RIGHT);
      assert.strictEqual(r.status, 409, r.raw);
      assert.deepStrictEqual(r.json, { error: 'changed' });
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    });
  }));

  tally(await testAsync('PUT: an invalid file → 422 { errors: [{ line, message }] } and the file is untouched; a valid one → 200 { job, reconcile }', async () => {
    await withRoutines('', true, async c => {
      const text = job();
      const file = writeJob(c, 'x', text);
      const bad = await send(c.h, 'PUT', '/api/routines/x', { text: '---\ncron: nonsense\nrun: claude\n---\nhi\n' });
      assert.strictEqual(bad.status, 422);
      const errors = bad.json?.errors as Array<{ line: number; message: string }>;
      assert.ok(errors.length > 0 && errors.every(e => typeof e.line === 'number' && typeof e.message === 'string'), JSON.stringify(errors));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);

      const next = job({ extra: ['model: sonnet'] });
      const ok = await send(c.h, 'PUT', '/api/routines/x', { text: next });
      assert.strictEqual(ok.status, 200, ok.raw);
      assert.strictEqual((ok.json?.job as { model?: string }).model, 'sonnet');
      assert.strictEqual((ok.json?.reconcile as { state?: string }).state, 'no-plugin');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), next);

      assert.strictEqual((await send(c.h, 'PUT', '/api/routines/ghost', { text: next })).status, 404, 'PUT never creates');
      assert.ok(!fs.existsSync(path.join(c.routines, 'ghost.md')));
      assert.strictEqual((await send(c.h, 'PUT', '/api/routines/x', { nope: 1 })).status, 400);
    });
  }));

  tally(await testAsync('PUT {text, mtimeMs}: the loaded mtime writes; a stale one → 409 changed and the outside edit stays; none writes; a non-number → 400', async () => {
    await withRoutines('', true, async c => {
      const file = writeJob(c, 'x', job());
      const loaded = (await send(c.h, 'GET', '/api/routines/x')).json as unknown as RoutineFile;
      const mine = job({ extra: ['model: sonnet'] });
      const fresh = await send(c.h, 'PUT', '/api/routines/x', { text: mine, mtimeMs: loaded.mtimeMs });
      assert.strictEqual(fresh.status, 200, fresh.raw);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), mine);

      const opened = (await send(c.h, 'GET', '/api/routines/x')).json as unknown as RoutineFile;
      const outside = job({ extra: ['model: haiku'] });
      fs.writeFileSync(file, outside);
      const later = new Date(opened.mtimeMs + 5_000);
      fs.utimesSync(file, later, later);
      const stale = await send(c.h, 'PUT', '/api/routines/x', { text: job({ extra: ['model: opus'] }), mtimeMs: opened.mtimeMs });
      assert.strictEqual(stale.status, 409, stale.raw);
      assert.deepStrictEqual(stale.json, { error: 'changed' });
      assert.strictEqual(fs.readFileSync(file, 'utf8'), outside);

      const blind = await send(c.h, 'PUT', '/api/routines/x', { text: mine });
      assert.strictEqual(blind.status, 200, 'no mtimeMs replaces whatever version is there');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), mine);

      assert.strictEqual((await send(c.h, 'PUT', '/api/routines/x', { text: outside, mtimeMs: 'x' })).status, 400);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), mine);
    });
  }));

  /**
   * Sends `bodies` as PUTs of job `x` (each given the mtime it was loaded at), holds the startup warm their validation waits for, runs `meanwhile` on the
   * file once they are parked there, and answers their replies after the release.
   */
  const putDuringWarm = async (c: Ctx, bodies: (mtimeMs: number) => unknown[], meanwhile: (file: string, mtimeMs: number) => void): Promise<Reply[]> => {
    const file = writeJob(c, 'x', job());
    const { mtimeMs } = (await send(c.h, 'GET', '/api/routines/x')).json as unknown as RoutineFile;
    const release = holdCwdWarm();
    try {
      const replies = bodies(mtimeMs).map(b => send(c.h, 'PUT', '/api/routines/x', b));
      const first = await Promise.race([...replies.map(r => r.then(() => 'answered')), new Promise(r => setTimeout(() => r('waiting'), 250))]);
      assert.strictEqual(first, 'waiting', 'the save waits for the warm');
      meanwhile(file, mtimeMs);
      release();
      return await within(Promise.all(replies));
    } finally { release(); }
  };
  const mine = job({ extra: ['model: sonnet'] });
  const outside = job({ extra: ['model: haiku'] });
  const editOutside = (file: string, mtimeMs: number): void => {
    fs.writeFileSync(file, outside);
    const later = new Date(mtimeMs + 5_000);
    fs.utimesSync(file, later, later);
  };

  tally(await testAsync('PUT {text, mtimeMs}: the file edited while the save waits for the warm → 409 changed and the outside edit stays (#860)', async () => {
    await withRoutines('', true, async c => {
      const [r] = await putDuringWarm(c, mtimeMs => [{ text: mine, mtimeMs }], editOutside);
      assert.deepStrictEqual([r.status, r.json], [409, { error: 'changed' }], r.raw);
      assert.strictEqual(fs.readFileSync(path.join(c.routines, 'x.md'), 'utf8'), outside);
      assert.deepStrictEqual(listing(c.routines), ['x.md']);
    });
  }));

  tally(await testAsync('PUT with and without mtimeMs: the file deleted while the save waits for the warm → 404 and it does not come back (#860)', async () => {
    for (const withMtime of [true, false]) {
      await withRoutines('', true, async c => {
        const [r] = await putDuringWarm(c, mtimeMs => [withMtime ? { text: mine, mtimeMs } : { text: mine }], file => fs.unlinkSync(file));
        assert.deepStrictEqual([r.status, r.json], [404, { error: 'no such job' }], r.raw);
        assert.deepStrictEqual(listing(c.routines), []);
      });
    }
  }));

  tally(await testAsync('two PUTs with the same mtimeMs waiting for the warm: one 200, one 409, and the file holds the text that got 200 (#860)', async () => {
    await withRoutines('', true, async c => {
      const texts = [mine, outside];
      const replies = await putDuringWarm(c, mtimeMs => texts.map(text => ({ text, mtimeMs })), () => {});
      assert.deepStrictEqual(replies.map(r => r.status).sort(), [200, 409]);
      assert.strictEqual(fs.readFileSync(path.join(c.routines, 'x.md'), 'utf8'), texts[replies.findIndex(r => r.status === 200)]);
    });
  }));

  tally(await testAsync('PUT without mtimeMs: the file edited while the save waits for the warm is replaced, as for an older client (#860)', async () => {
    await withRoutines('', true, async c => {
      const [r] = await putDuringWarm(c, () => [{ text: mine }], editOutside);
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual(fs.readFileSync(path.join(c.routines, 'x.md'), 'utf8'), mine);
    });
  }));

  tally(await testAsync('PUT, POST and /validate run checkPins against the current pins: an ambiguous foreach name is a 422 / an error', async () => {
    await withRoutines('', true, async c => {
      plantAmbiguousPins(c.h);
      const text = job({ extra: ['foreach: [repo]'] });
      const original = job();
      const file = writeJob(c, 'x', original);
      const put = await send(c.h, 'PUT', '/api/routines/x', { text });
      assert.strictEqual(put.status, 422, put.raw);
      assert.match(JSON.stringify(put.json?.errors), /repo is ambiguous/);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
      const post = await send(c.h, 'POST', '/api/routines', { name: 'y', text });
      assert.strictEqual(post.status, 422);
      assert.ok(!fs.existsSync(path.join(c.routines, 'y.md')));
      const v = await send(c.h, 'POST', '/api/routines/validate', { text });
      assert.strictEqual(v.status, 200);
      assert.match(JSON.stringify(v.json?.errors), /repo is ambiguous/);
      assert.strictEqual(v.json?.summary, null);
    });
  }));

  tally(await testAsync('/validate of a job with neither cwd nor foreach says it runs in your home folder', async () => {
    await withRoutines('', false, async c => {
      const r = await send(c.h, 'POST', '/api/routines/validate', { text: job({ run: 'shell' }) }, UNTRUSTED);
      assert.match(String(r.json?.summary), / · your home folder$/);
    });
  }));

  tally(await testAsync('/validate answers the host-computed next fire for a valid job, paused or not, and null for an invalid or manual one', async () => {
    await withRoutines('', false, async c => {
      const cron = parseCron('0 9 * * *');
      assert.ok(cron.ok);
      for (const enabled of [true, false]) {
        const r = await send(c.h, 'POST', '/api/routines/validate', { text: job({ run: 'shell', enabled }) }, UNTRUSTED);
        assert.strictEqual(r.json?.nextAt, nextAfter(cron.cron, new Date())?.toISOString(), r.raw);
      }
      const manual = ['---', 'cron: manual', 'run: shell', '---', '```bash', 'echo hi', '```', ''].join('\n');
      assert.strictEqual((await send(c.h, 'POST', '/api/routines/validate', { text: manual }, UNTRUSTED)).json?.nextAt, null);
      assert.strictEqual((await send(c.h, 'POST', '/api/routines/validate', { text: '---\ncron: x\n---\n' }, UNTRUSTED)).json?.nextAt, null);
    });
  }));

  tally(await testAsync('/validate of a manual job summarises "manual · shell ·" and never says paused, enabled or not', async () => {
    await withRoutines('', false, async c => {
      const text = (enabled: boolean) => ['---', 'cron: manual', 'run: shell', `enabled: ${enabled}`, '---', '```bash', 'echo hi', '```', ''].join('\n');
      for (const enabled of [true, false]) {
        const r = await send(c.h, 'POST', '/api/routines/validate', { text: text(enabled) }, UNTRUSTED);
        assert.deepStrictEqual(r.json?.errors, [], r.raw);
        assert.match(String(r.json?.summary), /^manual · shell ·/);
        assert.ok(!String(r.json?.summary).includes('paused'), String(r.json?.summary));
      }
      const scheduledOff = await send(c.h, 'POST', '/api/routines/validate', { text: job({ run: 'shell', enabled: false }) }, UNTRUSTED);
      assert.match(String(scheduledOff.json?.summary), /paused/);
    });
  }));

  tally(await testAsync('a name `../x` or `Runs` on PUT, PATCH, DELETE, /run, /stop and /reveal → 400 bad name, nothing on disk touched', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      fs.writeFileSync(path.join(c.h.home, 'x.md'), 'outside');
      const before = listing(c.routines);
      for (const name of ['../x', 'Runs']) {
        const seg = encodeURIComponent(name);
        const cases: Array<[string, string, unknown]> = [
          ['PUT', `/api/routines/${seg}`, { text: job() }],
          ['PATCH', `/api/routines/${seg}`, { enabled: false }],
          ['DELETE', `/api/routines/${seg}`, undefined],
          ['POST', `/api/routines/${seg}/run`, {}],
          ['POST', `/api/routines/${seg}/stop`, undefined],
          ['POST', '/api/routines/reveal', { name }]
        ];
        for (const [method, url, body] of cases) {
          const r = await send(c.h, method, url, body);
          assert.strictEqual(r.status, 400, `${method} ${url}: ${r.raw}`);
          assert.deepStrictEqual(r.json, { error: 'bad name' }, `${method} ${url}`);
        }
      }
      assert.deepStrictEqual(listing(c.routines), before);
      assert.strictEqual(fs.readFileSync(path.join(c.h.home, 'x.md'), 'utf8'), 'outside');
    });
  }));

  tally(await testAsync('POST: { name: "runs" } → 422 name is reserved; an existing name → 409; a new one is written', async () => {
    await withRoutines('', true, async c => {
      const reserved = await send(c.h, 'POST', '/api/routines', { name: 'runs', text: job() });
      assert.strictEqual(reserved.status, 422, reserved.raw);
      assert.deepStrictEqual(reserved.json?.errors, [{ line: 0, message: 'name is reserved' }]);
      assert.ok(!fs.existsSync(path.join(c.routines, 'runs.md')));

      const text = job();
      const made = await send(c.h, 'POST', '/api/routines', { name: 'x', text });
      assert.strictEqual(made.status, 200, made.raw);
      assert.strictEqual(fs.readFileSync(path.join(c.routines, 'x.md'), 'utf8'), text);
      const again = await send(c.h, 'POST', '/api/routines', { name: 'x', text: job({ enabled: false }) });
      assert.strictEqual(again.status, 409);
      assert.strictEqual(fs.readFileSync(path.join(c.routines, 'x.md'), 'utf8'), text);
      assert.strictEqual((await send(c.h, 'POST', '/api/routines', { name: 'y' })).status, 400);
    });
  }));

  tally(await testAsync('PATCH { enabled: false }: the file diff is exactly the enabled: line', async () => {
    await withRoutines('', true, async c => {
      const text = job({ extra: ['# keep me', 'model: sonnet'] });
      const file = writeJob(c, 'x', text);
      const r = await send(c.h, 'PATCH', '/api/routines/x', { enabled: false });
      assert.strictEqual(r.status, 200, r.raw);
      assert.strictEqual((r.json?.job as { enabled?: boolean }).enabled, false);
      const before = text.split('\n');
      const after = fs.readFileSync(file, 'utf8').split('\n');
      assert.strictEqual(after.length, before.length);
      const changed = before.map((l, i) => [l, after[i]] as const).filter(([a, b]) => a !== b);
      assert.deepStrictEqual(changed, [['enabled: true', 'enabled: false']]);
      assert.strictEqual((await send(c.h, 'PATCH', '/api/routines/x', { enabled: 'no' })).status, 400);
      assert.strictEqual((await send(c.h, 'PATCH', '/api/routines/ghost', { enabled: true })).status, 404);
      const broken = '---\ncron: nonsense\nenabled: true\n---\nx\n';
      const brokenFile = writeJob(c, 'broken', broken);
      const unparsed = await send(c.h, 'PATCH', '/api/routines/broken', { enabled: false });
      assert.strictEqual(unparsed.status, 422, unparsed.raw);
      assert.ok((unparsed.json?.errors as unknown[]).length > 0);
      assert.strictEqual(fs.readFileSync(brokenFile, 'utf8'), broken, 'a file that does not parse is left as it was');
    });
  }));

  tally(await testAsync('DELETE removes the file and the log rows remain', async () => {
    await withRoutines('', true, async c => {
      const file = writeJob(c, 'x', job());
      logRun(c, 'x-1', 'x', DAY);
      const r = await send(c.h, 'DELETE', '/api/routines/x');
      assert.strictEqual(r.status, 200, r.raw);
      assert.ok(!fs.existsSync(file));
      const runs = (await send(c.h, 'GET', '/api/routines/runs?job=x')).json as unknown as RoutineRunsResponse;
      assert.deepStrictEqual(runs.runs.map(x => x.id), ['x-1']);
      assert.strictEqual((await send(c.h, 'DELETE', '/api/routines/x')).status, 404);
    });
  }));

  tally(await testAsync('POST /api/routines/validate is reachable without write trust and writes nothing', async () => {
    await withRoutines('ANSWER_TOKEN=s3cret\n', false, async c => {
      const r = await send(c.h, 'POST', '/api/routines/validate', { text: job() }, UNTRUSTED);
      assert.strictEqual(r.status, 200, r.raw);
      assert.deepStrictEqual(r.json?.errors, []);
      assert.match(String(r.json?.summary), /claude/);
      assert.deepStrictEqual(listing(c.routines), []);
      const bad = await send(c.h, 'POST', '/api/routines/validate', { text: '---\ncron: x\n---\n' }, UNTRUSTED);
      assert.strictEqual(bad.json?.summary, null);
      assert.ok((bad.json?.errors as unknown[]).length > 0);
    });
  }));

  const writes = (name: string): Array<[string, string, unknown]> => [
    ['POST', '/api/routines', { name: 'y', text: job() }],
    ['PUT', `/api/routines/${name}`, { text: job() }],
    ['PATCH', `/api/routines/${name}`, { enabled: false }],
    ['DELETE', `/api/routines/${name}`, undefined],
    ['POST', '/api/routines/reconcile', { apply: true }],
    ['POST', `/api/routines/${name}/run`, {}],
    ['POST', `/api/routines/${name}/stop`, undefined],
    ['POST', '/api/routines/reveal', {}]
  ];

  tally(await testAsync('every other routine write → 403 without trust, on the owner too, and nothing changes', async () => {
    await withRoutines('ANSWER_TOKEN=s3cret\n', true, async c => {
      const text = job();
      const file = writeJob(c, 'x', text);
      for (const [method, url, body] of writes('x')) {
        const r = await send(c.h, method, url, body, UNTRUSTED);
        assert.strictEqual(r.status, 403, `${method} ${url}: ${r.raw}`);
        assert.strictEqual(r.json?.error, 'bad token', `${method} ${url}`);
      }
      assert.deepStrictEqual(listing(c.routines), ['x.md']);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    });
  }));

  tally(await testAsync('every other routine write → 409 not-owner on a trusted non-owner, and nothing changes', async () => {
    await withRoutines('', false, async c => {
      overrideOpenFolder({ platform: 'darwin', run: async () => { throw new Error('must not open'); } });
      const text = job();
      const file = writeJob(c, 'x', text);
      for (const [method, url, body] of writes('x')) {
        const r = await send(c.h, method, url, body);
        assert.strictEqual(r.status, 409, `${method} ${url}: ${r.raw}`);
        assert.deepStrictEqual(r.json, { error: 'not-owner' }, `${method} ${url}`);
      }
      assert.deepStrictEqual(listing(c.routines), ['x.md']);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    });
  }));

  tally(await testAsync('POST /reconcile: the plan, or the applied report with apply: true', async () => {
    await withRoutines('', true, async c => {
      const planned = await send(c.h, 'POST', '/api/routines/reconcile', {});
      assert.strictEqual(planned.status, 200, planned.raw);
      assert.strictEqual(planned.json?.state, 'no-plugin');
      const applied = await send(c.h, 'POST', '/api/routines/reconcile', { apply: true });
      assert.strictEqual(applied.status, 200);
      assert.strictEqual(applied.json?.state, 'no-plugin');
    });
  }));

  tally(await testAsync('POST /reveal → 501 off darwin; on darwin the folder, or `open -R` on a named job file; 404 for no file or no folder', async () => {
    await withRoutines('', true, async c => {
      const opened: string[][] = [];
      overrideOpenFolder({ platform: 'linux', run: async (cmd, args) => { opened.push([cmd, ...args]); } });
      const off = await send(c.h, 'POST', '/api/routines/reveal', {});
      assert.strictEqual(off.status, 501, off.raw);
      overrideOpenFolder({ platform: 'darwin' });
      const folder = await send(c.h, 'POST', '/api/routines/reveal', {});
      assert.strictEqual(folder.status, 200, folder.raw);
      const file = writeJob(c, 'x', job());
      const named = await send(c.h, 'POST', '/api/routines/reveal', { name: 'x' });
      assert.strictEqual(named.status, 200, named.raw);
      assert.deepStrictEqual(opened, [['open', c.routines], ['open', '-R', file]]);
      assert.deepStrictEqual([(await send(c.h, 'POST', '/api/routines/reveal', { name: 'ghost' })).status, opened.length], [404, 2]);
      assert.deepStrictEqual([(await send(c.h, 'POST', '/api/routines/reveal', { name: 7 })).status, opened.length], [400, 2]);
      // A body that is not a JSON object — malformed, empty, an array, over the cap — is a 400 that closes the connection, never "no name" (the folder).
      for (const bad of ['not json', '', '[]', 'null', JSON.stringify({ pad: 'x'.repeat(70 * 1024) })]) {
        const r = await send(c.h, 'POST', '/api/routines/reveal', bad);
        assert.deepStrictEqual([r.status, r.headers.connection, opened.length], [400, 'close', 2], `body ${bad.slice(0, 20)}: ${r.raw}`);
      }
      fs.rmSync(c.routines, { recursive: true });
      assert.strictEqual((await send(c.h, 'POST', '/api/routines/reveal', {})).status, 404);
      assert.strictEqual(opened.length, 2);
    });
  }));

  tally(await testAsync('POST /:name/run fails closed: malformed JSON, an over-cap body, a non-object body and `only: []` → 400 and nothing is spawned', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      const calls = installAndSpawn(c);
      try {
        const malformed = await send(c.h, 'POST', '/api/routines/x/run', '{"only":');
        assert.strictEqual(malformed.status, 400, malformed.raw);
        const big = await send(c.h, 'POST', '/api/routines/x/run', JSON.stringify({ only: ['a'], pad: 'x'.repeat(70 * 1024) }));
        assert.strictEqual(big.status, 400, big.raw);
        assert.strictEqual((await send(c.h, 'POST', '/api/routines/x/run', [1])).status, 400);
        assert.strictEqual((await send(c.h, 'POST', '/api/routines/x/run', 'null')).status, 400);
        const empty = await send(c.h, 'POST', '/api/routines/x/run', { only: [] });
        assert.deepStrictEqual([empty.status, empty.json], [400, { error: 'bad-only' }]);
        assert.deepStrictEqual(calls, [], 'a refused body never reaches the spawner');
      } finally {
        setSpawner(null);
      }
    });
  }));

  tally(await testAsync('POST /:name/run: an empty body or one without `only` is a whole run; `only` passes through as --only', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      const calls = installAndSpawn(c);
      try {
        const bare = await send(c.h, 'POST', '/api/routines/x/run');
        assert.deepStrictEqual([bare.status, bare.json], [202, { run: 'r-1' }], bare.raw);
        assert.strictEqual((await send(c.h, 'POST', '/api/routines/x/run', {})).status, 202);
        const some = await send(c.h, 'POST', '/api/routines/x/run', { only: ['repo-a'] });
        assert.strictEqual(some.status, 202, some.raw);
        assert.strictEqual(calls.length, 3);
        assert.ok(!calls[0].includes('--only') && !calls[1].includes('--only'), calls[0].join(' '));
        assert.deepStrictEqual(calls[2].slice(-2), ['--only', 'repo-a']);
        const byDir = await send(c.h, 'POST', '/api/routines/x/run', { only: ['-Users-me-oss-api'] });
        assert.strictEqual(byDir.status, 202, byDir.raw);
        assert.deepStrictEqual(calls[3].slice(-2), ['--only', '-Users-me-oss-api']);
      } finally {
        setSpawner(null);
      }
    });
  }));

  tally(await testAsync('POST /:name/run maps runJob: 409 no-plugin before any spawn, 400 for an over-long only, 404 for no file; /stop → 409 not-running', async () => {
    await withRoutines('', true, async c => {
      writeJob(c, 'x', job());
      const r = await send(c.h, 'POST', '/api/routines/x/run', {});
      assert.strictEqual(r.status, 409, r.raw);
      assert.deepStrictEqual(r.json, { error: 'no-plugin' });
      const long = await send(c.h, 'POST', '/api/routines/x/run', { only: Array.from({ length: 201 }, (_, i) => `p${i}`) });
      assert.deepStrictEqual([long.status, long.json], [400, { error: 'bad-only' }]);
      assert.strictEqual((await send(c.h, 'POST', '/api/routines/ghost/run', {})).status, 404);
      const stop = await send(c.h, 'POST', '/api/routines/x/stop');
      assert.deepStrictEqual([stop.status, stop.json], [409, { error: 'not-running' }]);
      assert.strictEqual((await send(c.h, 'GET', '/api/routines/x/run')).status, 405);
    });
  }));

  tally(await testAsync('/api/routines/:name answers 405 with its Allow list for any other method', async () => {
    await withRoutines('', true, async c => {
      const r = await send(c.h, 'POST', '/api/routines/x', {});
      assert.strictEqual(r.status, 405);
      assert.strictEqual(r.headers.allow, 'GET, PUT, PATCH, DELETE');
    });
  }));

  tally(await testAsync('a pin read that throws answers PUT, POST and validate 500, not left hanging, and writes nothing', async () => {
    await withRoutines('', true, async c => {
      const file = writeJob(c, 'x', job());
      overridePinRows(() => { throw new Error('listing blew up'); });
      try {
        const replies = [
          await within(send(c.h, 'PUT', '/api/routines/x', { text: job({ enabled: false }) })),
          await within(send(c.h, 'POST', '/api/routines', { name: 'y', text: job() })),
          await within(send(c.h, 'POST', '/api/routines/validate', { text: job() }))
        ];
        for (const r of replies) {
          assert.strictEqual(r.status, 500, r.raw);
          assert.strictEqual(r.json?.error, 'validate failed');
        }
        assert.strictEqual(fs.readFileSync(file, 'utf8'), job(), 'PUT left the file as it was');
        assert.ok(!fs.existsSync(path.join(c.routines, 'y.md')), 'POST created no file');
      } finally {
        overridePinRows(null);
      }
    });
  }));

  tally(await testAsync('GET /api/sessions/:id/row: a transcript older than the lookback still answers a Session; unknown id 404; commandOnly not 404', async () => {
    await withRoutines('', false, async c => {
      const file = c.h.plant('old-run', [
        userRecord('u1', 'run the sync', c.h.home),
        {
          type: 'assistant', timestamp: '2026-07-01T10:00:05Z',
          message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10 } }
        }
      ]);
      const at = (Date.now() - 30 * DAY) / 1000;
      fs.utimesSync(file, at, at);
      const listed = await send(c.h, 'GET', '/api/sessions');
      assert.ok(!(listed.json?.sessions as Session[]).some(s => s.id === 'old-run'), 'the list leaves it out');
      const r = await send(c.h, 'GET', '/api/sessions/old-run/row');
      assert.strictEqual(r.status, 200, r.raw);
      const row = r.json as unknown as Session;
      assert.strictEqual(row.id, 'old-run');
      assert.strictEqual(row.status, 'idle');
      assert.strictEqual((await send(c.h, 'GET', '/api/sessions/nope/row')).status, 404);

      c.h.plant('login-only', [{ type: 'user', timestamp: '2026-07-01T10:00:00Z', cwd: c.h.home, message: { role: 'user', content: '<command-name>/login</command-name>' } }]);
      const cmd = await send(c.h, 'GET', '/api/sessions/login-only/row');
      assert.strictEqual(cmd.status, 200, cmd.raw);
      assert.strictEqual((cmd.json as unknown as Session).id, 'login-only');
    });
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
