/**
 * server/lib/routine-boot.ts — what a server does for routines on listen and on a signal, driven with a fake `deps` so nothing here sweeps,
 * reconciles or watches for real; plus the pins hook in `servePinsWrite` / `servePinsOrder`, through the real router.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { testAsync, until, userRecord, withServer } from '../api-harness.js';
import type { Harness } from '../api-harness.js';
import { failReads } from '../fs-bytes.js';
import type { Config } from '../../server/lib/config.js';
import { holdDesktopWarm } from '../../server/lib/archived.js';
import { encodeProjectDir, holdCwdWarm } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { defaultDeps, foldForPush, ownerStatus, resetRoutineBoot, startRoutines, stopRoutines } from '../../server/lib/routine-boot.js';
import type { RoutineDeps } from '../../server/lib/routine-boot.js';
import { PLUGIN_ID } from '../../server/lib/routine-reconcile.js';
import { claimOwner, releaseOwner, writePinsSnapshotWhenReady } from '../../server/lib/routine-store.js';
import type { Probe } from '../../server/lib/routine-store.js';
import { resetSettings, setPinned, SETTINGS_FILE } from '../../server/lib/settings.js';
import type { PinsResponse, RoutineRun } from '../../shared/types.js';

const NO_PROBE: Probe = { alive: () => false, command: () => null };

const runOf = (id: string): RoutineRun => ({
  id, job: 'x', machine: 'mac', trigger: 'schedule', startedAt: '2026-10-19T09:00:00.000Z', endedAt: '2026-10-19T09:00:01.000Z', ms: 1000, late: false,
  state: 'failed', ok: 0, failed: 1, skipped: 0, total: 1, stopped: false, error: null, why: null, steps: []
});

interface Fake {
  deps: RoutineDeps;
  calls: string[];
  sent: string[];
  /** The runs watcher's callback, once `watch` was called. */
  fire: () => void;
  setRuns: (runs: RoutineRun[]) => void;
}

function fakeDeps(claim: 'owner' | { ownedBy: string } = 'owner'): Fake {
  const calls: string[] = [];
  const sent: string[] = [];
  let runs: RoutineRun[] = [runOf('r1')];
  let onChange: (() => void) | null = null;
  const rec = (name: string) => (): void => { calls.push(name); };
  const deps: RoutineDeps = {
    migrateLegacyState: () => { calls.push('migrateLegacyState'); return false; },
    claimOwner: () => { calls.push('claimOwner'); return claim; },
    importSharedJobs: () => { calls.push('importSharedJobs'); return { state: 'skipped', why: 'done' }; },
    sweepLocks: () => { calls.push('sweepLocks'); return []; },
    writePinsSnapshot: async () => { calls.push('writePinsSnapshot'); return true; },
    pinsRetryMs: 20,
    rotateIfLarge: () => { calls.push('rotateIfLarge'); return []; },
    pruneArchives: () => { calls.push('pruneArchives'); return []; },
    applyReconcile: async () => { calls.push('applyReconcile'); return { state: 'in-sync', changes: [], unchanged: 0, error: null, at: '' }; },
    startReconcileWatchers: rec('startReconcileWatchers'),
    stopReconcileWatchers: rec('stopReconcileWatchers'),
    createLogReader: () => {
      calls.push('createLogReader');
      return {
        read: () => runs,
        watch: (cb: () => void) => { calls.push('watch'); onChange = cb; return () => { calls.push('unwatch'); }; }
      };
    },
    seedRoutineNotify: () => { calls.push('seedRoutineNotify'); return 0; },
    // The real fold pushes each new pushable run through `send`; this one pushes every run it is handed, to prove `send` is the deps' one.
    notifyRoutineRuns: (config, rs, send = defaultDeps.sendRoutineEvent) => {
      calls.push('notifyRoutineRuns');
      for (const r of rs) send({ run: r, title: r.id, body: '' }, config);
      return rs.length;
    },
    sendRoutineEvent: (event) => { sent.push(event.run.id); return true; },
    foldTickCaps: rec('foldTickCaps'),
    releaseOwner: rec('releaseOwner')
  };
  return { deps, calls, sent, fire: () => onChange?.(), setRuns: (r) => { runs = r; } };
}

/** A config with its own `$HOME`, so `routineDirs` resolves somewhere harmless even though every call is faked. */
function withHome(owner: boolean, fn: (config: Config) => Promise<void> | void): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-boot-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  resetRoutineBoot();
  const config = { port: 4173, routinesDir: '~/routines', routineMachine: 'mac', routinesOwner: owner, routinesStateRoot: '' } as Config;
  return Promise.resolve()
    .then(() => fn(config))
    .finally(() => {
      stopRoutines();
      resetRoutineBoot();
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    });
}

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nROUTINES_DIR=~/routines\nROUTINE_MACHINE=mac\n';

/** A pinnable project under the harness `$HOME`. */
function plantProject(h: Harness, name: string): string {
  const cwd = path.join(h.home, 'projs', name);
  fs.mkdirSync(cwd, { recursive: true });
  const dirName = encodeProjectDir(cwd);
  const dir = path.join(h.home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}-1.jsonl`), JSON.stringify(userRecord(`${name}-u1`, 'hi', cwd)) + '\n');
  return dirName;
}

async function withPinsServer(owner: boolean, fn: (h: Harness, pinsFile: string) => Promise<void>): Promise<void> {
  overrideClaudeRoots([]);
  try {
    await withServer(ENV + (owner ? 'ROUTINES_OWNER=true\n' : ''), async h => {
      resetSettings();
      if (owner) assert.strictEqual(claimOwner(h.cfg, NO_PROBE), 'owner');
      try { await fn(h, path.join(h.home, '.claude', 'routines', 'pins.json')); } finally { releaseOwner(); resetSettings(); }
    });
  } finally {
    overrideClaudeRoots(null);
  }
}

export async function run(): Promise<number> {
  console.log('\n=== routine boot (startRoutines / stopRoutines, pins hook) ===\n');
  let p = 0;
  let f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(await testAsync('owner: the nine calls in order (state move before the claim, pins before reconcile), then the runs watcher folds and pushes through the deps', async () => {
    await withHome(true, async config => {
      const fake = fakeDeps();
      startRoutines(config, fake.deps);
      assert.deepStrictEqual(fake.calls, [
        'migrateLegacyState', 'claimOwner', 'importSharedJobs', 'sweepLocks', 'writePinsSnapshot', 'rotateIfLarge', 'pruneArchives', 'applyReconcile',
        'startReconcileWatchers',
        'createLogReader', 'seedRoutineNotify', 'notifyRoutineRuns', 'foldTickCaps', 'watch'
      ]);
      assert.deepStrictEqual(fake.sent, ['r1']);
      fake.setRuns([runOf('r1'), runOf('r2')]);
      fake.fire();
      assert.deepStrictEqual(fake.calls.slice(-4), ['rotateIfLarge', 'pruneArchives', 'notifyRoutineRuns', 'foldTickCaps'],
        'a write to runs/ rotates and prunes the log, then folds again');
      assert.deepStrictEqual(fake.sent, ['r1', 'r1', 'r2']);
    });
  }));

  tally(await testAsync('foldForPush still checks tick caps when the routine fold throws, and a throwing tick fold is logged too', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      fake.deps.notifyRoutineRuns = () => { fake.calls.push('notifyRoutineRuns'); throw new Error('boom'); };
      const err = console.error;
      const logged: string[] = [];
      console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
      try {
        foldForPush(config, [], fake.deps);
        fake.deps.foldTickCaps = () => { fake.calls.push('foldTickCaps'); throw new Error('bang'); };
        foldForPush(config, [], fake.deps);
      } finally { console.error = err; }
      assert.deepStrictEqual(fake.calls, ['notifyRoutineRuns', 'foldTickCaps', 'notifyRoutineRuns', 'foldTickCaps']);
      assert.ok(logged.some(l => l.includes('tick-cap push fold failed') && l.includes('bang')), logged.join('\n'));
    });
  }));

  tally(await testAsync('ROUTINES_OWNER unset: zero calls, and ownerStatus reads { ownedBy: "" }', async () => {
    await withHome(false, config => {
      const fake = fakeDeps();
      startRoutines(config, fake.deps);
      assert.deepStrictEqual(fake.calls, []);
      assert.deepStrictEqual(ownerStatus(), { ownedBy: '' });
      stopRoutines();
      assert.deepStrictEqual(fake.calls, [], 'stop on a non-owner touches nothing');
    });
  }));

  tally(await testAsync('ROUTINES_OWNER=true but the claim is lost: nothing runs after claimOwner; ownerStatus names the holder', async () => {
    await withHome(true, config => {
      const fake = fakeDeps({ ownedBy: 'pid 4242 on :5174' });
      startRoutines(config, fake.deps);
      assert.deepStrictEqual(fake.calls, ['migrateLegacyState', 'claimOwner']);
      assert.deepStrictEqual(ownerStatus(), { ownedBy: 'pid 4242 on :5174' });
      stopRoutines();
      assert.deepStrictEqual(fake.calls, ['migrateLegacyState', 'claimOwner']);
    });
  }));

  tally(await testAsync('a claimOwner that throws (an unwritable state root) is logged, startRoutines returns, and nothing after it is called', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      fake.deps.claimOwner = () => { fake.calls.push('claimOwner'); throw new Error('EACCES'); };
      const err = console.error;
      const logged: string[] = [];
      console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
      try { startRoutines(config, fake.deps); } finally { console.error = err; }
      assert.deepStrictEqual(fake.calls, ['migrateLegacyState', 'claimOwner']);
      assert.ok(logged.some(l => l.includes('owner claim failed')), logged.join('\n'));
      assert.deepStrictEqual(ownerStatus(), { ownedBy: '' });
      stopRoutines();
      assert.deepStrictEqual(fake.calls, ['migrateLegacyState', 'claimOwner']);
    });
  }));

  tally(await testAsync('a migrateLegacyState that throws is logged, and the owner still makes every call after it', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      fake.deps.migrateLegacyState = () => { fake.calls.push('migrateLegacyState'); throw new Error('EACCES'); };
      const err = console.error;
      const logged: string[] = [];
      console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
      try { startRoutines(config, fake.deps); } finally { console.error = err; }
      assert.strictEqual(logged.filter(l => l.includes('routines state move failed') && l.includes('EACCES')).length, 1, logged.join('\n'));
      assert.deepStrictEqual(fake.calls, [
        'migrateLegacyState', 'claimOwner', 'importSharedJobs', 'sweepLocks', 'writePinsSnapshot', 'rotateIfLarge', 'pruneArchives', 'applyReconcile',
        'startReconcileWatchers',
        'createLogReader', 'seedRoutineNotify', 'notifyRoutineRuns', 'foldTickCaps', 'watch'
      ]);
      stopRoutines();
    });
  }));

  tally(await testAsync('the default state move waits for an installed plugin that has the wrapper: no plugin and an old one leave schedules alone', async () => {
    await withHome(true, config => {
      const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
      delete process.env.CLAUDE_CONFIG_DIR;
      try {
        const claude = path.join(process.env.HOME!, '.claude');
        const oldLog = path.join(claude, 'schedules', 'runs', 'mac.jsonl');
        const newLog = path.join(claude, 'routines', 'runs', 'mac.jsonl');
        const installPath = path.join(process.env.HOME!, 'plugin-install');
        fs.mkdirSync(path.dirname(oldLog), { recursive: true });
        fs.writeFileSync(oldLog, '{}\n');
        const assertNotMoved = (what: string): void => {
          assert.strictEqual(defaultDeps.migrateLegacyState(config), false, what);
          assert.strictEqual(fs.readFileSync(oldLog, 'utf8'), '{}\n', what);
          assert.ok(!fs.existsSync(path.join(claude, 'routines')), what);
        };

        assertNotMoved('no installed_plugins.json');

        fs.mkdirSync(installPath);
        fs.mkdirSync(path.join(claude, 'plugins'));
        fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'),
          JSON.stringify({ version: 2, plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath }] } }));
        assertNotMoved('a plugin without lib/run-routine.mjs');

        fs.mkdirSync(path.join(installPath, 'lib'));
        fs.writeFileSync(path.join(installPath, 'lib', 'run-routine.mjs'), '// fixture, never run\n');
        assert.strictEqual(defaultDeps.migrateLegacyState(config), true);
        assert.strictEqual(fs.readFileSync(newLog, 'utf8'), '{}\n');
        assert.ok(!fs.existsSync(path.join(claude, 'schedules')), 'schedules gone');
      } finally {
        if (savedConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      }
    });
  }));

  tally(await testAsync('import runs after the claim and before the lock sweep', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      startRoutines(config, fake.deps);
      const c = fake.calls;
      assert.ok(c.indexOf('claimOwner') < c.indexOf('importSharedJobs') && c.indexOf('importSharedJobs') < c.indexOf('sweepLocks'), c.join(','));
    });
  }));

  tally(await testAsync('a throwing import still runs the reconcile', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      fake.deps.importSharedJobs = () => { fake.calls.push('importSharedJobs'); throw new Error('boom'); };
      const err = console.error;
      const logged: string[] = [];
      console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
      try { startRoutines(config, fake.deps); } finally { console.error = err; }
      assert.ok(fake.calls.includes('applyReconcile') && fake.calls.includes('sweepLocks'), fake.calls.join(','));
      assert.ok(logged.some(l => l.includes('job import failed')), logged.join('\n'));
    });
  }));

  tally(await testAsync('a non-owner never imports', async () => {
    await withHome(false, config => {
      const fake = fakeDeps();
      startRoutines(config, fake.deps);
      assert.ok(!fake.calls.includes('importSharedJobs'), fake.calls.join(','));
    });
  }));

  tally(await testAsync('the import logs what it copied, and an overlap; any other skip is silent', async () => {
    await withHome(true, config => {
      const outcomes = [
        { state: 'imported', from: '/old/routines', count: 3 }, { state: 'skipped', why: 'overlap' }, { state: 'skipped', why: 'done' }
      ] as const;
      const logs: string[][] = [];
      const log = console.log;
      for (const r of outcomes) {
        const fake = fakeDeps();
        fake.deps.importSharedJobs = () => r;
        const got: string[] = [];
        console.log = (...a: unknown[]) => { got.push(a.join(' ')); };
        try { startRoutines(config, fake.deps); } finally { console.log = log; }
        logs.push(got.filter(l => l.includes('job')));
        stopRoutines();
        resetRoutineBoot();
      }
      assert.deepStrictEqual(logs[0], ['[dashboard] routines: imported 3 job(s) from /old/routines, all disabled']);
      assert.strictEqual(logs[1].length, 1);
      assert.ok(logs[1][0].startsWith('[dashboard] routines: job import skipped — ') && logs[1][0].includes('overlaps'), logs[1][0]);
      assert.deepStrictEqual(logs[2], []);
    });
  }));

  tally(await testAsync('an explicit-old skip warns on stderr naming the folder and the .env fix; explicit-dir stays silent', async () => {
    await withHome(true, config => {
      const errs: string[][] = [];
      const err = console.error;
      for (const why of ['explicit-old', 'explicit-dir'] as const) {
        const fake = fakeDeps();
        fake.deps.importSharedJobs = () => ({ state: 'skipped', why });
        const got: string[] = [];
        console.error = (...a: unknown[]) => { got.push(a.join(' ')); };
        try { startRoutines({ ...config, routinesDir: '~/claude-global/schedules' }, fake.deps); } finally { console.error = err; }
        errs.push(got.filter(l => l.includes('job import')));
        stopRoutines();
        resetRoutineBoot();
      }
      assert.strictEqual(errs[0].length, 1, errs[0].join('|'));
      assert.ok(errs[0][0].includes('~/claude-global/schedules') && errs[0][0].includes('Remove that line from .env'), errs[0][0]);
      assert.deepStrictEqual(errs[1], []);
    });
  }));

  tally(await testAsync('stopRoutines: the runs watcher and reconcile watchers off, the owner file released; a second stop is a no-op', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      startRoutines(config, fake.deps);
      fake.calls.length = 0;
      stopRoutines();
      assert.deepStrictEqual(fake.calls, ['unwatch', 'stopReconcileWatchers', 'releaseOwner']);
      stopRoutines();
      assert.strictEqual(fake.calls.length, 3);
    });
  }));

  tally(await testAsync('a step that throws is logged and the rest still run', async () => {
    await withHome(true, config => {
      const fake = fakeDeps();
      fake.deps.sweepLocks = () => { fake.calls.push('sweepLocks'); throw new Error('boom'); };
      const err = console.error;
      console.error = () => {};
      try { startRoutines(config, fake.deps); } finally { console.error = err; }
      assert.ok(fake.calls.includes('applyReconcile') && fake.calls.includes('watch'), fake.calls.join(','));
    });
  }));

  tally(await testAsync('a pins write through servePinsWrite and servePinsOrder rewrites pins.json on the owner', async () => {
    await withPinsServer(true, async (h, pinsFile) => {
      const a = plantProject(h, 'alpha');
      const b = plantProject(h, 'beta');
      assert.strictEqual((await h.req('/api/pins', { method: 'POST', body: JSON.stringify({ dirName: a, pinned: true }) })).status, 200);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(pinsFile, 'utf8')).map((r: { dirName: string }) => r.dirName), [a]);
      await h.req('/api/pins', { method: 'POST', body: JSON.stringify({ dirName: b, pinned: true }) });
      const order = await h.req('/api/pins/order', { method: 'POST', body: JSON.stringify({ order: [b, a] }) });
      assert.strictEqual(order.status, 200, order.raw);
      const snap = JSON.parse(fs.readFileSync(pinsFile, 'utf8')) as Array<{ dirName: string; name: string; listed: boolean }>;
      assert.deepStrictEqual(snap.map(r => r.dirName), [b, a]);
      assert.deepStrictEqual(snap.map(r => [r.name, r.listed]), [['beta', true], ['alpha', true]]);
    });
  }));

  tally(await testAsync('a pins write on a non-owner leaves pins.json alone', async () => {
    await withPinsServer(false, async (h, pinsFile) => {
      const a = plantProject(h, 'alpha');
      assert.strictEqual((await h.req('/api/pins', { method: 'POST', body: JSON.stringify({ dirName: a, pinned: true }) })).status, 200);
      assert.ok(!fs.existsSync(pinsFile));
    });
  }));

  tally(await testAsync('boot: the pins snapshot waits for an in-flight warm, then writes once, the rows GET /api/pins lists (#662)', async () => {
    await withPinsServer(true, async (h, pinsFile) => {
      const a = plantProject(h, 'alpha');
      assert.ok(setPinned(a, true) !== null, 'pinned');
      const pinned = ((await h.req('/api/pins')).json as unknown as PinsResponse).pinned;
      // The real snapshot behind the faked rest, counting the writes it completes.
      let writes = 0;
      const deps: RoutineDeps = { ...fakeDeps().deps, writePinsSnapshot: async config => { const written = await writePinsSnapshotWhenReady(config); writes++; return written; } };
      const releaseDesktop = holdDesktopWarm();
      const releaseCwd = holdCwdWarm();
      try {
        startRoutines(h.cfg, deps);
        await new Promise(r => setTimeout(r, 60));
        assert.ok(!fs.existsSync(pinsFile), 'pins.json written while the warms were still in flight');
        releaseCwd();
        await new Promise(r => setTimeout(r, 30));
        assert.ok(!fs.existsSync(pinsFile), 'pins.json written while the desktop warm was still in flight');
      } finally { releaseDesktop(); releaseCwd(); }
      await until(() => fs.existsSync(pinsFile), 'pins.json written once the warms settled');
      await new Promise(r => setTimeout(r, 30));
      assert.strictEqual(writes, 1, 'pins.json written more than once');
      const snap = JSON.parse(fs.readFileSync(pinsFile, 'utf8')) as PinsResponse['pinned'];
      assert.deepStrictEqual(snap, pinned.map(r => ({ dirName: r.dirName, name: r.name, path: r.path, listed: r.listed })));
      stopRoutines();
    });
  }));

  tally(await testAsync('boot: while the settings file cannot be read pins.json keeps what it holds, and is written once it can be (#949)', async () => {
    await withPinsServer(true, async (h, pinsFile) => {
      const a = plantProject(h, 'alpha');
      assert.ok(setPinned(a, true) !== null, 'pinned');
      resetSettings(); // a server that starts now has read nothing yet
      fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
      fs.writeFileSync(pinsFile, 'the old snapshot');
      const answers: boolean[] = [];
      const deps: RoutineDeps = {
        ...fakeDeps().deps, writePinsSnapshot: async config => { const written = await writePinsSnapshotWhenReady(config); answers.push(written); return written; }
      };
      const broken = failReads(q => path.basename(q) === SETTINGS_FILE);
      try {
        startRoutines(h.cfg, deps);
        await until(() => answers.length >= 2, 'tried again while the file cannot be read');
        assert.equal(fs.readFileSync(pinsFile, 'utf8'), 'the old snapshot');
      } finally { broken.restore(); }
      assert.ok(broken.failures() > 0);
      await until(() => answers.at(-1) === true, 'written once the settings can be read');
      assert.deepStrictEqual((JSON.parse(fs.readFileSync(pinsFile, 'utf8')) as Array<{ dirName: string }>).map(r => r.dirName), [a]);
      const tries = answers.length;
      await new Promise(r => setTimeout(r, 80));
      assert.strictEqual(answers.length, tries, 'once written, it is not tried again');
      stopRoutines();
    });
  }));

  tally(await testAsync('stopRoutines ends the wait for a readable settings file (#949)', () => withHome(true, async config => {
    let tries = 0;
    startRoutines(config, { ...fakeDeps().deps, writePinsSnapshot: async () => { tries++; return false; } });
    await until(() => tries >= 2, 'it tries again');
    stopRoutines();
    const before = tries;
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(tries, before);
  })));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
