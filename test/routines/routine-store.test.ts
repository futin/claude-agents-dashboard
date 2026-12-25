/**
 * server/lib/routine-store.ts — the job folder, the pins snapshot, the owner lock and the lock sweep. Fixtures are tmpdirs; `HOME` is pointed at one so
 * `routineStateRoot` lands there, and a fake `Probe` stands in for every foreign process (never a real foreign pid). One case runs the real wrapper to pin
 * the boot id, lock shape and command-line match against what it actually writes.
 */
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { PinRow } from '../../shared/types.js';
import type { Config } from '../../server/lib/config.js';
import {
  bootId, claimOwner, resetBootId, createProbe, deleteJob, isOwner, isServerCommand, readJobs, releaseOwner, sweepLocks, wrapperAlive, writeJob, writePinsSnapshot, writePinsSnapshotWhenReady, RoutineStoreError
} from '../../server/lib/routine-store.js';
import type { Probe } from '../../server/lib/routine-store.js';
import { encodeProjectDir } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { resetSettings, setPinned } from '../../server/lib/settings.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { testAsync, userRecord } from '../api-harness.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WRAPPER = path.join(REPO, 'plugin', 'lib', 'run-routine.mjs');
const made: string[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-store-'));
  made.push(d);
  return d;
}

/** A tmp HOME the state root resolves under, restored by `done()`. */
function homed(): { home: string; state: string; done: () => void } {
  const home = tmp();
  const saved = process.env.HOME;
  process.env.HOME = home;
  return { home, state: path.join(home, '.claude', 'routines'), done: () => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; } };
}

function config(over: Partial<Config> = {}): Config {
  return { port: 4173, routinesDir: '~/claude-global/routines', routineMachine: 'mac', routinesOwner: true, routinesStateRoot: '', ...over } as Config;
}

const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function waitFor(cond: () => boolean, ms: number): boolean {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; sleepMs(25); }
  return cond();
}

const GOOD = ['---', 'cron: "0 9 * * *"', 'run: claude', '---', '/git-sync', ''].join('\n');
const SHELL = (body: string): string => ['---', 'cron: "0 9 * * *"', 'run: shell', '---', '```bash', body, '```', ''].join('\n');

/** A probe over a table: pid -> command line (null = alive but unreadable); a pid absent from the table is dead. */
function fakeProbe(table: Record<number, string | null>): Probe {
  return { alive: pid => pid in table, command: pid => table[pid] ?? null };
}

const FOREIGN = 4_000_001;
/** What a dashboard server's own pid runs: the node child `tsx server/index.ts` starts. */
const SERVER_CMD = 'node /x/node_modules/tsx/dist/cli.mjs server/index.ts';
const lockText = (pid: number, boot: string | null, job = 'x'): string => JSON.stringify({ pid, bootId: boot, job });

function writeLock(state: string, job: string, text: string): string {
  const dir = path.join(state, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${job}.lock`);
  fs.writeFileSync(f, text);
  return f;
}

export async function run(): Promise<number> {
  let p = 0, f = 0;
  const t = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };
  const ta = async (name: string, fn: () => Promise<void>): Promise<void> => { if (await testAsync(name, fn)) p++; else f++; };

  t('bootId reads the boot source once and keeps it; a null is not kept; the reset seam reads again (#721)', () => {
    let reads = 0;
    let answer: string | null = null;
    resetBootId(() => { reads++; return answer; });
    try {
      assert.strictEqual(bootId(), null);
      assert.strictEqual(bootId(), null);
      assert.strictEqual(reads, 2, 'a null is retried');
      answer = '1733000000';
      assert.strictEqual(bootId(), '1733000000');
      answer = 'changed';
      assert.strictEqual(bootId(), '1733000000');
      assert.strictEqual(reads, 3, 'the first non-null is kept');
      resetBootId();
      assert.strictEqual(bootId(), 'changed');
      assert.strictEqual(reads, 4);
    } finally { resetBootId(null); }
  });

  t('readJobs: two valid files, one invalid, a .txt ignored, sorted by name with mtime', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'b-job.md'), GOOD);
    fs.writeFileSync(path.join(dir, 'a-job.md'), GOOD);
    fs.writeFileSync(path.join(dir, 'broken.md'), 'no frontmatter at all');
    fs.writeFileSync(path.join(dir, 'notes.txt'), GOOD);
    fs.writeFileSync(path.join(dir, '.hidden.md'), GOOD);
    fs.mkdirSync(path.join(dir, 'sub.md'));
    const jobs = readJobs(dir, 'mac');
    assert.deepStrictEqual(jobs.map(j => j.name), ['a-job', 'b-job', 'broken']);
    assert.strictEqual(jobs.filter(j => j.job !== null).length, 2);
    const bad = jobs[2];
    assert.strictEqual(bad.job, null);
    assert.ok(bad.errors.length > 0);
    assert.strictEqual(bad.text, 'no frontmatter at all');
    assert.ok(jobs[0].mtimeMs > 0);
    assert.strictEqual(jobs[0].job?.name, 'a-job');
  });

  t('readJobs: a missing folder is an empty list', () => {
    assert.deepStrictEqual(readJobs(path.join(tmp(), 'nope'), 'mac'), []);
  });

  t('writeJob: replaces, leaves no temp file, creates the folder', () => {
    const dir = path.join(tmp(), 'new', 'routines');
    writeJob(dir, 'nightly', GOOD, 'absent');
    writeJob(dir, 'nightly', GOOD + 'more\n', 'present');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'nightly.md'), 'utf8'), GOOD + 'more\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['nightly.md']);
  });

  t('writeJob absent: an existing name is `exists` and the file is untouched', () => {
    const dir = tmp();
    writeJob(dir, 'nightly', GOOD, 'absent');
    assert.throws(() => writeJob(dir, 'nightly', 'other', 'absent'), (e: unknown) => e instanceof RoutineStoreError && e.code === 'exists');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'nightly.md'), 'utf8'), GOOD);
    assert.deepStrictEqual(fs.readdirSync(dir), ['nightly.md']);
  });

  t('writeJob {mtimeMs}: the current mtime writes; another one is `changed`, the file is untouched and no temp file is left', () => {
    const dir = tmp();
    const file = path.join(dir, 'nightly.md');
    writeJob(dir, 'nightly', GOOD, 'absent');
    const opened = readJobs(dir, 'mac')[0].mtimeMs;
    writeJob(dir, 'nightly', GOOD + 'mine\n', { mtimeMs: opened });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), GOOD + 'mine\n');
    const later = new Date(opened + 5_000);
    fs.utimesSync(file, later, later);
    assert.throws(() => writeJob(dir, 'nightly', 'other', { mtimeMs: opened }), (e: unknown) => e instanceof RoutineStoreError && e.code === 'changed');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), GOOD + 'mine\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['nightly.md']);
  });

  t('writeJob {mtimeMs} and present: a missing file is `gone` and nothing is created', () => {
    const dir = tmp();
    for (const expect of [{ mtimeMs: 1 }, 'present'] as const) {
      assert.throws(() => writeJob(dir, 'nightly', GOOD, expect), (e: unknown) => e instanceof RoutineStoreError && e.code === 'gone', JSON.stringify(expect));
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    }
  });

  t('writeJob / deleteJob refuse a name that could leave the folder', () => {
    const dir = tmp();
    for (const bad of ['../x', 'a/b', 'A', '', 'x.md', '.']) {
      assert.throws(() => writeJob(dir, bad, GOOD, 'absent'), (e: unknown) => e instanceof RoutineStoreError && e.code === 'bad-name', bad);
      assert.throws(() => deleteJob(dir, bad), (e: unknown) => e instanceof RoutineStoreError && e.code === 'bad-name', bad);
    }
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  t('deleteJob: true when removed, false when absent', () => {
    const dir = tmp();
    writeJob(dir, 'gone', GOOD, 'absent');
    assert.strictEqual(deleteJob(dir, 'gone'), true);
    assert.strictEqual(deleteJob(dir, 'gone'), false);
    assert.deepStrictEqual(readJobs(dir, 'mac'), []);
  });

  t('writeJob: a reader in another process never sees a partial 1 MB file', () => {
    const dir = tmp();
    const A = 'a'.repeat(1_000_000);
    const B = 'b'.repeat(1_000_000);
    writeJob(dir, 'big', A, 'absent');
    const done = path.join(dir, '.done');
    const script = path.join(tmp(), 'writer.mts');
    fs.writeFileSync(script, [
      `import fs from 'node:fs';`,
      `import { writeJob } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'server', 'lib', 'routine-store.ts')).href)};`,
      `const [dir, done] = process.argv.slice(2);`,
      `const A = 'a'.repeat(1_000_000), B = 'b'.repeat(1_000_000);`,
      `for (let i = 0; i < 300; i++) writeJob(dir, 'big', i % 2 ? A : B, 'present');`,
      `fs.writeFileSync(done, 'x');`
    ].join('\n'));
    const child = spawn(path.join(REPO, 'node_modules', '.bin', 'tsx'), [script, dir, done], { cwd: REPO, stdio: 'ignore' });
    try {
      let reads = 0, sawB = false;
      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(done) && Date.now() < deadline) {
        const text = fs.readFileSync(path.join(dir, 'big.md'), 'utf8');
        assert.ok(text === A || text === B, `partial read of ${text.length} chars`);
        if (text === B) sawB = true;
        reads++;
      }
      assert.ok(fs.existsSync(done), 'writer did not finish');
      assert.ok(sawB && reads > 10, `reader overlapped the writer too little (${reads} reads)`);
      assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), []);
    } finally {
      if (child.pid) try { process.kill(child.pid, 'SIGKILL'); } catch { /* exited */ }
    }
  });

  t('writePinsSnapshot: [{dirName,name,path,listed}] in pin order, extra fields dropped', () => {
    const h = homed();
    try {
      const rows: PinRow[] = [
        { dirName: '-r-zeta', name: 'zeta', path: '/r/zeta', lastActiveMs: 5, listed: true },
        { dirName: '-r-alpha', name: 'alpha', path: null, lastActiveMs: null, listed: false }
      ];
      writePinsSnapshot(config(), rows);
      const written = JSON.parse(fs.readFileSync(path.join(h.state, 'pins.json'), 'utf8'));
      assert.deepStrictEqual(written, [
        { dirName: '-r-zeta', name: 'zeta', path: '/r/zeta', listed: true },
        { dirName: '-r-alpha', name: 'alpha', path: null, listed: false }
      ]);
      assert.deepStrictEqual(fs.readdirSync(h.state), ['pins.json']);
    } finally { h.done(); }
  });

  await ta('writePinsSnapshotWhenReady: reads the stored pin list (none stored -> [])', async () => {
    const h = homed();
    const cwd = process.cwd();
    const prevStateDir = process.env.DASHBOARD_STATE_DIR;
    const stateTmp = tmp();
    process.chdir(stateTmp);
    process.env.DASHBOARD_STATE_DIR = stateTmp;
    // The settings module caches the pin list, and any earlier writePinsSnapshot call filled it from the previous state dir's settings file.
    resetSettings();
    try {
      await writePinsSnapshotWhenReady(config());
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h.state, 'pins.json'), 'utf8')), []);
    } finally { process.chdir(cwd); if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir; resetSettings(); h.done(); }
  });

  await ta('writePinsSnapshotWhenReady: a pin under a Claude root is listed:false, an ordinary pin listed:true, the way /api/pins reads them (#447, #580)', async () => {
    const h = homed();
    const cwd = process.cwd();
    const prevStateDir = process.env.DASHBOARD_STATE_DIR;
    const stateTmp = tmp();
    process.chdir(stateTmp);
    process.env.DASHBOARD_STATE_DIR = stateTmp;
    resetSettings();
    const plant = (dir: string): string => {
      fs.mkdirSync(dir, { recursive: true });
      const dirName = encodeProjectDir(dir);
      const proj = path.join(h.home, '.claude', 'projects', dirName);
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, 'a.jsonl'), JSON.stringify(userRecord('u1', 'hi', dir)) + '\n');
      setPinned(dirName, true);
      return dirName;
    };
    try {
      const scratch = plant(path.join(h.home, 'claude-root', 'scratch'));
      const repo = plant(path.join(h.home, 'repo'));
      overrideClaudeRoots([path.join(h.home, 'claude-root')]);
      resetListingCache();
      await writePinsSnapshotWhenReady(config());
      const rows = JSON.parse(fs.readFileSync(path.join(h.state, 'pins.json'), 'utf8')) as { dirName: string; listed: boolean }[];
      assert.deepStrictEqual(rows.map(r => [r.dirName, r.listed]), [[scratch, false], [repo, true]]);
    } finally { overrideClaudeRoots(null); resetListingCache(); process.chdir(cwd); if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir; resetSettings(); h.done(); }
  });

  t('claimOwner: no file -> owner; the file holds this pid, boot id, cwd and port', () => {
    const h = homed();
    try {
      assert.strictEqual(claimOwner(config({ port: 4999 }), fakeProbe({})), 'owner');
      assert.strictEqual(isOwner(), true);
      const rec = JSON.parse(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'));
      assert.deepStrictEqual([rec.pid, rec.bootId, rec.cwd, rec.port], [process.pid, bootId(), process.cwd(), 4999]);
      assert.ok(!Number.isNaN(Date.parse(rec.at)));
      releaseOwner();
      assert.strictEqual(isOwner(), false);
      assert.strictEqual(fs.existsSync(path.join(h.state, 'owner.json')), false);
    } finally { releaseOwner(); h.done(); }
  });

  t('claimOwner: a live foreign pid keeps the file and reports <cwd>:<port>', () => {
    const h = homed();
    try {
      fs.mkdirSync(h.state, { recursive: true });
      const text = JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/work/tree', port: 4273, at: 'x' });
      fs.writeFileSync(path.join(h.state, 'owner.json'), text);
      assert.deepStrictEqual(claimOwner(config(), fakeProbe({ [FOREIGN]: SERVER_CMD })), { ownedBy: '/work/tree:4273' });
      assert.strictEqual(isOwner(), false);
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), text);
      assert.deepStrictEqual(fs.readdirSync(h.state), ['owner.json']);
    } finally { releaseOwner(); h.done(); }
  });

  t('an owner and a lock in the old boot-id form are kept while their pid is live, against a UUID boot id (#853)', () => {
    const h = homed();
    resetBootId(() => 'A1E7F476-02A9-4069-970B-3FEC505ADAC7');
    try {
      fs.mkdirSync(h.state, { recursive: true });
      const text = JSON.stringify({ pid: FOREIGN, bootId: '1733000000', cwd: '/work/tree', port: 4273, at: 'x' });
      fs.writeFileSync(path.join(h.state, 'owner.json'), text);
      assert.deepStrictEqual(claimOwner(config(), fakeProbe({ [FOREIGN]: SERVER_CMD })), { ownedBy: '/work/tree:4273' });
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), text);
      writeLock(h.state, 'old-form', lockText(101, '1733000000'));
      writeLock(h.state, 'old-dead', lockText(999, '1733000000'));
      assert.deepStrictEqual(sweepLocks(config(), fakeProbe({ 101: 'node /p/lib/run-routine.mjs old-form' })), ['old-dead']);
      assert.deepStrictEqual(fs.readdirSync(path.join(h.state, 'locks')), ['old-form.lock']);
    } finally { resetBootId(null); releaseOwner(); h.done(); }
  });

  t('claimOwner: a live pid reused by a process that is not a dashboard server is taken over', () => {
    const h = homed();
    try {
      fs.mkdirSync(h.state, { recursive: true });
      fs.writeFileSync(path.join(h.state, 'owner.json'), JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/killed', port: 4273, at: 'x' }));
      assert.strictEqual(claimOwner(config(), fakeProbe({ [FOREIGN]: 'sleep 1000' })), 'owner');
      assert.strictEqual(isOwner(), true);
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8')).pid, process.pid);
      assert.deepStrictEqual(fs.readdirSync(h.state), ['owner.json']);
    } finally { releaseOwner(); h.done(); }
  });

  t('claimOwner: a live pid whose command line cannot be read keeps the file', () => {
    const h = homed();
    try {
      fs.mkdirSync(h.state, { recursive: true });
      const text = JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/work/tree', port: 4273, at: 'x' });
      fs.writeFileSync(path.join(h.state, 'owner.json'), text);
      assert.deepStrictEqual(claimOwner(config(), fakeProbe({ [FOREIGN]: null })), { ownedBy: '/work/tree:4273' });
      assert.strictEqual(isOwner(), false);
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), text);
      assert.deepStrictEqual(fs.readdirSync(h.state), ['owner.json']);
    } finally { releaseOwner(); h.done(); }
  });

  t('claimOwner: a live server run by absolute path from another worktree is a live owner', () => {
    const h = homed();
    try {
      fs.mkdirSync(h.state, { recursive: true });
      const text = JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/home/u/wt', port: 4273, at: 'x' });
      fs.writeFileSync(path.join(h.state, 'owner.json'), text);
      const cmd = '/usr/bin/node --import file:///w/tsx/dist/loader.mjs /home/u/wt/server/index.ts';
      assert.deepStrictEqual(claimOwner(config(), fakeProbe({ [FOREIGN]: cmd })), { ownedBy: '/home/u/wt:4273' });
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), text);
    } finally { releaseOwner(); h.done(); }
  });

  t('isServerCommand: a token that is or ends in /server/index.ts, and nothing near it', () => {
    const yes = ['tsx server/index.ts', 'node --import file:///w/tsx/dist/loader.mjs /a/b/server/index.ts', SERVER_CMD, '  tsx server/index.ts\n'];
    const no = ['node server', 'vim server/index.ts.bak', 'node myserver/index.ts', 'node server/index.tsx', 'node /a/b/server-index.ts', 'sleep 1000', ''];
    for (const c of yes) assert.strictEqual(isServerCommand(c), true, c);
    for (const c of no) assert.strictEqual(isServerCommand(c), false, c);
  });

  t('claimOwner: a dead pid, another boot, or an unreadable file is taken over', () => {
    const cases: Array<[string, string, Probe]> = [
      ['dead pid', JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/x', port: 1 }), fakeProbe({})],
      ['another boot', JSON.stringify({ pid: FOREIGN, bootId: 'not-this-boot', cwd: '/x', port: 1 }), fakeProbe({ [FOREIGN]: 'node' })],
      ['torn file', '{"pid": 4000', fakeProbe({ [FOREIGN]: 'node' })],
      ['no pid', JSON.stringify({ cwd: '/x', port: 1 }), fakeProbe({})]
    ];
    for (const [label, text, probe] of cases) {
      const h = homed();
      try {
        fs.mkdirSync(h.state, { recursive: true });
        fs.writeFileSync(path.join(h.state, 'owner.json'), text);
        assert.strictEqual(claimOwner(config(), probe), 'owner', label);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8')).pid, process.pid, label);
        assert.deepStrictEqual(fs.readdirSync(h.state), ['owner.json'], label);
      } finally { releaseOwner(); h.done(); }
    }
  });

  t('claimOwner: a server without ROUTINES_OWNER never claims and leaves the file alone', () => {
    const h = homed();
    try {
      const text = JSON.stringify({ pid: FOREIGN, bootId: 'old', cwd: '/x', port: 1 });
      fs.mkdirSync(h.state, { recursive: true });
      fs.writeFileSync(path.join(h.state, 'owner.json'), text);
      assert.deepStrictEqual(claimOwner(config({ routinesOwner: false }), fakeProbe({})), { ownedBy: '' });
      assert.strictEqual(isOwner(), false);
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), text);
      fs.unlinkSync(path.join(h.state, 'owner.json'));
      claimOwner(config({ routinesOwner: false }), fakeProbe({}));
      assert.deepStrictEqual(fs.readdirSync(h.state), []);
    } finally { releaseOwner(); h.done(); }
  });

  t('claimOwner: under the ROUTINES_STATE_ROOT seam it is never the owner and writes nothing', () => {
    const h = homed();
    const seam = path.join(tmp(), 'seam');
    try {
      assert.deepStrictEqual(claimOwner(config({ routinesStateRoot: seam }), fakeProbe({})), { ownedBy: 'seam' });
      assert.strictEqual(isOwner(), false);
      assert.strictEqual(fs.existsSync(seam), false);
      assert.strictEqual(fs.existsSync(h.state), false);
    } finally { releaseOwner(); h.done(); }
  });

  t('releaseOwner: leaves a file another server has since taken', () => {
    const h = homed();
    try {
      assert.strictEqual(claimOwner(config(), fakeProbe({})), 'owner');
      const taken = JSON.stringify({ pid: FOREIGN, bootId: bootId(), cwd: '/y', port: 2 });
      fs.writeFileSync(path.join(h.state, 'owner.json'), taken);
      releaseOwner();
      assert.strictEqual(fs.readFileSync(path.join(h.state, 'owner.json'), 'utf8'), taken);
    } finally { releaseOwner(); h.done(); }
  });

  t('wrapperAlive: dead -> false, live match -> true, live mismatch -> false, unreadable command -> null', () => {
    const probe = fakeProbe({ 10: 'node /p/run-routine.mjs j', 11: 'bash', 12: null });
    assert.deepStrictEqual([10, 11, 12, 13].map(pid => wrapperAlive(pid, 'j', probe)), [true, false, null, false]);
  });

  t('sweepLocks: dead pid removed; live matching wrapper kept; same command for another job removed; something else removed; another boot removed', () => {
    const h = homed();
    try {
      const boot = bootId();
      const probe = fakeProbe({
        101: 'node /p/lib/run-routine.mjs git-sync-all --trigger schedule',
        102: 'node /p/lib/run-routine.mjs git-sync-all --trigger schedule',
        103: '/bin/zsh -l',
        104: 'node /p/lib/run-routine.mjs on-other-boot --trigger schedule'
      });
      writeLock(h.state, 'dead', lockText(999, boot));
      writeLock(h.state, 'git-sync-all', lockText(101, boot));
      writeLock(h.state, 'git-sync', lockText(102, boot));
      writeLock(h.state, 'reused', lockText(103, boot));
      writeLock(h.state, 'on-other-boot', lockText(104, 'a-previous-boot'));
      const swept = sweepLocks(config(), probe);
      assert.deepStrictEqual(swept.sort(), ['dead', 'git-sync', 'on-other-boot', 'reused']);
      assert.deepStrictEqual(fs.readdirSync(path.join(h.state, 'locks')), ['git-sync-all.lock']);
    } finally { h.done(); }
  });

  t('sweepLocks: a torn lock is removed; a live pid whose command cannot be read is kept; stray files and a missing folder are left alone', () => {
    const h = homed();
    try {
      assert.deepStrictEqual(sweepLocks(config(), fakeProbe({})), []);
      const boot = bootId();
      writeLock(h.state, 'torn', '{"pid": 5');
      writeLock(h.state, 'blind', lockText(105, boot));
      fs.writeFileSync(path.join(h.state, 'locks', 'blind.lock.77.tmp'), 'x');
      fs.writeFileSync(path.join(h.state, 'locks', 'readme.txt'), 'x');
      assert.deepStrictEqual(sweepLocks(config(), fakeProbe({ 105: null })), ['torn']);
      assert.deepStrictEqual(fs.readdirSync(path.join(h.state, 'locks')).sort(), ['blind.lock', 'blind.lock.77.tmp', 'readme.txt']);
    } finally { h.done(); }
  });

  t('sweepLocks: a lock replaced between the read and the rename is put back, not swept', () => {
    const h = homed();
    try {
      const boot = bootId();
      const file = writeLock(h.state, 'raced', lockText(999, boot));
      const live = lockText(106, boot, 'raced');
      let swapped = false;
      // The probe is called while the sweep judges the first text; replacing the file then models a wrapper taking over mid-sweep.
      const probe: Probe = {
        alive: pid => { if (!swapped) { swapped = true; fs.writeFileSync(file, live); } return pid === 106; },
        command: () => 'node /p/lib/run-routine.mjs raced'
      };
      assert.deepStrictEqual(sweepLocks(config(), probe), []);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), live);
      assert.deepStrictEqual(fs.readdirSync(path.join(h.state, 'locks')), ['raced.lock']);
    } finally { h.done(); }
  });

  t('the wrapper itself: its lock carries this boot id and shape, and a live one survives sweepLocks with the real probe', () => {
    const h = homed();
    const dir = path.join(h.home, 'claude-global', 'routines');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'hold.md'), SHELL('sleep 20'));
    const env = { PATH: process.env.PATH, HOME: h.home, ROUTINE_MACHINE: 'mac', ROUTINES_DIR: dir, SPAWN_MAX_PERMISSION: 'auto', SYNC_PERMISSION_MODE: 'auto', CLAUDE_BIN: '' };
    const child = spawn(process.execPath, [WRAPPER, 'hold', '--trigger', 'manual'], { env, stdio: 'ignore' });
    const lock = path.join(h.state, 'locks', 'hold.lock');
    try {
      assert.ok(waitFor(() => fs.existsSync(lock), 10_000), 'wrapper never took its lock');
      const rec = JSON.parse(fs.readFileSync(lock, 'utf8'));
      assert.deepStrictEqual(Object.keys(rec).sort(), ['bootId', 'job', 'pid']);
      assert.deepStrictEqual([rec.pid, rec.job, rec.bootId], [child.pid, 'hold', bootId()]);
      assert.notStrictEqual(rec.bootId, null);
      assert.strictEqual(wrapperAlive(rec.pid, 'hold', createProbe()), true);
      assert.strictEqual(wrapperAlive(rec.pid, 'hol', createProbe()), false);
      assert.deepStrictEqual(sweepLocks(config(), createProbe()), []);
      assert.ok(fs.existsSync(lock));
    } finally {
      // TERM, not KILL: the wrapper forwards it to its step group and releases its lock, so no `sleep` outlives the suite.
      if (child.pid) try { process.kill(child.pid, 'SIGTERM'); } catch { /* exited */ }
      if (!waitFor(() => !fs.existsSync(lock), 15_000) && child.pid) try { process.kill(child.pid, 'SIGKILL'); } catch { /* exited */ }
      h.done();
    }
  });

  t('drift guard: the wrapper source still holds the boot id, ps and lock-shape expressions this module mirrors', () => {
    const src = fs.readFileSync(WRAPPER, 'utf8');
    for (const needle of [
      `execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }).trim() || null`,
      `fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()`,
      `execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' })`,
      `JSON.stringify({ pid: process.pid, bootId: this.bootId, job: this.job })`
    ]) assert.ok(src.includes(needle), `wrapper no longer contains: ${needle}`);
  });

  t('the wrapper imports isWrapperCommand and sameBoot from ./routine-file.mjs and declares neither — one test for the server and the wrapper', () => {
    const src = fs.readFileSync(WRAPPER, 'utf8');
    for (const name of ['isWrapperCommand', 'sameBoot']) {
      assert.match(src, new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'\\./routine-file\\.mjs'`), `wrapper does not import ${name}`);
      assert.ok(!new RegExp(`\\b(function|const|let|var)\\s+${name}\\b`).test(src), `wrapper declares its own ${name}`);
    }
    // A local token test beside the import would still drift: the wrapper's only command-line test is the call into the shared one.
    assert.ok(!/\.split\(\/\\s\+\/\)/.test(src), 'wrapper splits a command line itself');
  });

  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\nroutine-store: ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
