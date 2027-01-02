/**
 * routine-store.ts — the job folder on disk, the pins snapshot the wrapper reads, the owner lock that lets one server per machine touch `~/.claude/routines/`,
 * and the start-up sweep of dead wrappers' locks. Callers gate on `isOwner()`; nothing here refuses a write for a non-owner, so a test or the seam can still
 * drive a folder. The wrapper (`plugin/lib/run-routine.mjs`) owns `locks/` while it runs: `bootId` and the lock shape below mirror its own and
 * `test/routines/routine-store.test.ts` pins them against its source, because the server cannot import the plugin; whether a lock is held is
 * `lockHolder`'s to say (`shared/routine-file.ts`), which both import.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { isWrapperCommand, lockHolder, NAME_RE, parseJob, sameBoot } from '../../shared/routine-file.js';
import type { JobError, PinSnapshot } from '../../shared/routine-file.js';
import type { PinRow, RoutineJob } from '../../shared/types.js';
import { writeFileAtomic } from './atomic-write.js';
import type { Config } from './config.js';
import { readReadyPinRows } from './pin-rows.js';
import { readFault } from './read-fault.js';
import { routineDirs, routineStateRoot } from './routine-config.js';
import { readPinnedProjects } from './settings.js';

export class RoutineStoreError extends Error {
  constructor(readonly code: 'exists' | 'bad-name' | 'gone' | 'changed', message: string) {
    super(message);
  }
}


function assertSafeName(name: string): void {
  if (!NAME_RE.test(name)) throw new RoutineStoreError('bad-name', `bad job name: ${name.slice(0, 60)}`);
}

export interface StoredJob { name: string; text: string; job: RoutineJob | null; errors: JobError[]; mtimeMs: number }

/** What {@link readJobFolder} found. `unread` names the jobs whose file is there but could not be read, `fault` is why the folder itself could not be listed. */
export interface JobFolder { jobs: StoredJob[]; unread: string[]; fault: string | null }

/**
 * Every `*.md` file in `dir`, sorted by name; a file that does not parse stays in the list with its errors. A missing folder is an empty one. For a caller that
 * acts on a job's absence: a read that failed says nothing about the file (`read-fault.ts`), so it is told apart from a file that is not there (#1105).
 */
export function readJobFolder(dir: string, machine: 'mac' | 'wsl'): JobFolder {
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch (e) {
    return { jobs: [], unread: [], fault: readFault(e) === 'failed' ? (e as Error).message : null };
  }
  const jobs: StoredJob[] = [];
  const unread: string[] = [];
  for (const file of entries.sort()) {
    if (!file.endsWith('.md') || file.startsWith('.')) continue;
    const full = path.join(dir, file);
    const name = file.slice(0, -3);
    let text: string;
    let mtimeMs: number;
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      text = fs.readFileSync(full, 'utf8');
      mtimeMs = st.mtimeMs;
    } catch (e) {
      if (readFault(e) === 'failed') unread.push(name);
      continue;
    }
    const { job, errors } = parseJob(name, text, machine);
    jobs.push({ name, text, job, errors, mtimeMs });
  }
  return { jobs, unread, fault: null };
}

/** The jobs of {@link readJobFolder} alone, for a caller that only shows or looks up what could be read. */
export function readJobs(dir: string, machine: 'mac' | 'wsl'): StoredJob[] {
  return readJobFolder(dir, machine).jobs;
}

/**
 * Write `<dir>/<name>.md` through a temp file and a rename, so a reader — the wrapper firing mid-save, an editor — sees the old file or the new one whole.
 * `expect` is what the caller believes is there. `'absent'` refuses an existing file with `exists`; the temp file is hard-linked into place, which fails on
 * an existing name atomically. `'present'` and `{mtimeMs}` replace: a file that is gone throws `gone`, one with any other mtime throws `changed`. That check
 * sits right before the rename with no await between, so nothing in this process can slip in; another process still can, for the microseconds between.
 */
export function writeJob(dir: string, name: string, text: string, expect: 'absent' | 'present' | { mtimeMs: number }): void {
  assertSafeName(name);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${name}.md`);
  // A dotfile without the `.md` suffix, so `readJobs` and a folder watcher never mistake it for a job.
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text);
  try {
    if (expect === 'absent') {
      try { fs.linkSync(tmp, target); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new RoutineStoreError('exists', `${name} already exists`);
        throw e;
      }
    } else {
      const now = fs.statSync(target, { throwIfNoEntry: false });
      if (!now) throw new RoutineStoreError('gone', `${name} is gone`);
      if (expect !== 'present' && now.mtimeMs !== expect.mtimeMs) throw new RoutineStoreError('changed', `${name} changed on disk`);
      fs.renameSync(tmp, target);
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed away, or never written */ }
  }
}

/** False when there was no such file. */
export function deleteJob(dir: string, name: string): boolean {
  assertSafeName(name);
  try { fs.unlinkSync(path.join(dir, `${name}.md`)); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * `<state>/pins.json`: the pin rows the Projects tiles show, in pin order, cut to what the wrapper matches `foreach:` against. Synchronous over rows the
 * caller already read; {@link writePinsSnapshotWhenReady} reads them the way `GET /api/pins` does.
 */
export function writePinsSnapshot(config: Config, rows: readonly PinRow[]): void {
  const snapshot: PinSnapshot[] = rows.map(r => ({ dirName: r.dirName, name: r.name, path: r.path, listed: r.listed }));
  const file = path.join(routineStateRoot(config), 'pins.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(snapshot, null, 2) + '\n');
}

/**
 * {@link writePinsSnapshot} over the rows `GET /api/pins` builds, so a pin resolves to the same path here as everywhere else — read once the startup warms
 * have settled, so a snapshot taken at boot never parses project dirs or classifies the desktop store inline (#662). Rejects when the listing or the write throws.
 * False, with the file left as it is, while the settings file cannot be read: a snapshot of "no pins" would outlive that moment (#949). The caller asks again.
 */
export async function writePinsSnapshotWhenReady(config: Config): Promise<boolean> {
  const pins = readPinnedProjects();
  if (pins === null) return false;
  writePinsSnapshot(config, await readReadyPinRows(config, pins));
  return true;
}

/** The boot id as the OS reports it, read fresh: `sysctl` bounded by a 2 s timeout, which throws like any other failure and so reads as null. */
function readBootId(): string | null {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }).trim() || null;
    }
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

let bootReader: () => string | null = readBootId;
let bootMemo: string | null = null;

/** Test seam: forget the memoised boot id, and optionally read it through `reader` instead of the OS; `null` restores the OS read. */
export function resetBootId(reader?: (() => string | null) | null): void {
  bootMemo = null;
  if (reader !== undefined) bootReader = reader ?? readBootId;
}

/**
 * The boot id exactly as the wrapper computes it (`bootId()` in `plugin/lib/run-routine.mjs`): `sysctl -n kern.bootsessionuuid` on macOS, the trimmed
 * `/proc/sys/kernel/random/boot_id` elsewhere, null when neither reads — never the boot time, which macOS moves with the wall clock, so a live lock read as
 * another boot's (#853). A lock or owner file from another boot is stale whatever pid it names; `sameBoot` compares.
 * The first non-null answer is kept for the process lifetime — a boot id cannot change under a running process — so the lock sweep pays one `sysctl`
 * per server run, not one per call (#721); a null is not kept, so a transient failure is retried.
 */
export function bootId(): string | null {
  if (bootMemo !== null) return bootMemo;
  const id = bootReader();
  if (id !== null) bootMemo = id;
  return id;
}

/** The process seam: tests pass a fake, never a real foreign pid. */
export interface Probe {
  alive(pid: number): boolean;
  /** The full command line of `pid`, or null when it cannot be read (no `ps`, or the process just went). */
  command(pid: number): string | null;
}

export function createProbe(): Probe {
  return {
    alive(pid) {
      try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
    },
    command(pid) {
      // The timeout keeps a wedged `ps` from holding the event loop; it throws like any other failure, which reads as "cannot tell".
      try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }); } catch { return null; }
    }
  };
}

/** Whether `pid`, read from the run log, is a live wrapper for `job`; null when its command line cannot be read, which the callers treat as "do not act". A lock's pid is `lockHolder`'s. */
export function wrapperAlive(pid: number, job: string, probe: Probe = createProbe()): boolean | null {
  if (!probe.alive(pid)) return false;
  const cmd = probe.command(pid);
  return cmd === null ? null : isWrapperCommand(cmd, job);
}

/**
 * Whether a command line is a dashboard server's: some whitespace token is `server/index.ts` or ends in `/server/index.ts`, which every launch shape
 * (`tsx watch`, `tsx`, the Docker `CMD`) passes to the node child whose pid `owner.json` records.
 */
export function isServerCommand(command: string): boolean {
  return command.trim().split(/\s+/).some(t => t === 'server/index.ts' || t.endsWith('/server/index.ts'));
}

/** Whether `pid` is a live dashboard server; null when its command line cannot be read, which `claimOwner` treats as a live owner. */
function ownerAlive(pid: number, probe: Probe): boolean | null {
  if (!probe.alive(pid)) return false;
  const cmd = probe.command(pid);
  return cmd === null ? null : isServerCommand(cmd);
}

function readJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const validPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/**
 * Remove `file` when `isStale(text)` says so, using the wrapper's takeover: rename aside, then check the renamed text is the text judged, because another
 * process may have replaced the file between the read and the rename — if so it is linked back and left. True only when a stale file was removed.
 */
function removeIfStale(file: string, isStale: (text: string) => boolean): boolean {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
  if (!isStale(text)) return false;
  const aside = `${file}.${process.pid}.stale`;
  try { fs.renameSync(file, aside); } catch { return false; }
  let removed = true;
  try {
    if (fs.readFileSync(aside, 'utf8') !== text) {
      removed = false;
      try { fs.linkSync(aside, file); } catch { /* a third process holds it now; theirs stands */ }
    }
  } finally {
    try { fs.unlinkSync(aside); } catch { /* gone */ }
  }
  return removed;
}

/**
 * Delete the lock of every wrapper that is gone: its pid is dead, from another boot, or reused by some other command. Only the server, on start, writes under
 * `locks/`; the wrapper's own takeover does the same on its next fire. A lock whose pid is alive but whose command line cannot be read is kept — removing a
 * live wrapper's lock lets a second one start, while a stale one costs only a `running` row until the next fire takes it over. Returns the job names swept.
 */
export function sweepLocks(config: Config, probe: Probe = createProbe()): string[] {
  const dir = routineDirs(config).locks;
  let files: string[];
  try { files = fs.readdirSync(dir); } catch { return []; }
  const mine = bootId();
  const swept: string[] = [];
  for (const file of files.sort()) {
    if (!file.endsWith('.lock')) continue;
    const job = file.slice(0, -5);
    const stale = (text: string): boolean => lockHolder(text, job, mine, probe.alive, probe.command).state === 'stale';
    if (removeIfStale(path.join(dir, file), stale)) swept.push(job);
  }
  return swept;
}

let owned: { file: string } | null = null;
let exitHooked = false;

export function isOwner(): boolean {
  return owned !== null;
}

/**
 * Take `<state>/owner.json` (`{ pid, bootId, cwd, port, at }`) when this server opted in and the file is absent or names a dead pid, another boot, or a
 * pid reused by a process that is not a dashboard server (`server/index.ts`) — a SIGKILLed owner never releases the file. A live pid whose command line
 * cannot be read stays the owner: two owners would both install OS jobs. Returns `{ ownedBy: '<cwd>:<port>' }` of a live owner, which is what the chip
 * reads. A server that never opted in, or runs under the `ROUTINES_STATE_ROOT` seam (the wrapper does not carry the seam, so such a server must never
 * install jobs), answers `{ ownedBy: '' }` / `{ ownedBy: 'seam' }` and writes nothing.
 */
export function claimOwner(config: Config, probe: Probe = createProbe()): 'owner' | { ownedBy: string } {
  if (!config.routinesOwner) return { ownedBy: '' };
  if (config.routinesStateRoot) return { ownedBy: 'seam' };
  const file = path.join(routineStateRoot(config), 'owner.json');
  const mine = bootId();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, bootId: mine, cwd: process.cwd(), port: config.port, at: new Date().toISOString() }));
  const liveForeign = (text: string): Record<string, unknown> | null => {
    const held = readJson(text);
    if (!held || !validPid(held.pid) || held.pid === process.pid || !sameBoot(held.bootId, mine)) return null;
    return ownerAlive(held.pid, probe) === false ? null : held;
  };
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmp, file);
        owned = { file };
        if (!exitHooked) { exitHooked = true; process.once('exit', releaseOwner); }
        return 'owner';
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      let text: string;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const held = liveForeign(text);
      if (held) return { ownedBy: `${String(held.cwd ?? '?')}:${String(held.port ?? '?')}` };
      removeIfStale(file, t => liveForeign(t) === null);
    }
    let held: Record<string, unknown> | null = null;
    try { held = readJson(fs.readFileSync(file, 'utf8')); } catch { /* gone again; the next start settles it */ }
    return { ownedBy: `${String(held?.cwd ?? '?')}:${String(held?.port ?? '?')}` };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

/** Clean exit: give the file back, only if it still names this pid. */
export function releaseOwner(): void {
  const mine = owned;
  owned = null;
  if (!mine) return;
  try {
    if (readJson(fs.readFileSync(mine.file, 'utf8'))?.pid === process.pid) fs.unlinkSync(mine.file);
  } catch { /* already gone */ }
}
