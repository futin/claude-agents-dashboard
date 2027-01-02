/**
 * routine-reconcile.ts — files in, OS jobs out (spec `docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md` §Reconcile). The desired set is every
 * valid, enabled job file in the folder; the installed set is this feature's launchd plists (mac) or the lines of its crontab marker block (wsl).
 * `planReconcile` diffs them without writing; `applyReconcile` applies the diff, one reconcile at a time. Every `launchctl`, `crontab` and `pgrep` goes
 * through the runner seam, and only labels and lines carrying this feature's prefix or markers are ever written or removed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isManualCron, parseCron, toCalendarIntervals } from '../../shared/cron.js';
import type { CalendarInterval } from '../../shared/cron.js';
import type { ReconcileChange, ReconcileReport, ReconcileState, RoutineJob } from '../../shared/types.js';
import type { Config } from './config.js';
import { writeFileAtomic } from './atomic-write.js';
import { runChild } from './child-run.js';
import { pickInstallRecord } from './install-record.js';
import { claudeHome } from './paths.js';
import { readFault } from './read-fault.js';
import { machineName, routineDirs, routineEnv } from './routine-config.js';
import { bootId, createProbe, isOwner, readJobFolder } from './routine-store.js';
import type { Probe, StoredJob } from './routine-store.js';
import { LABEL_PREFIX, lockHolder, NAME_RE } from '../../shared/routine-file.js';

export { LABEL_PREFIX };
export const CRON_START = '# >>> claude-dashboard routines >>>';
export const CRON_END = '# <<< claude-dashboard routines <<<';
/** The names jobs were installed under before Schedules became Routines (2026-10-23). A plan reads them so an apply moves those jobs over, never twins them. */
export const LEGACY_LABEL_PREFIX = 'com.claude-dashboard.schedule.';
export const LEGACY_CRON_START = '# >>> claude-dashboard schedules >>>';
export const LEGACY_CRON_END = '# <<< claude-dashboard schedules <<<';
/** `scripts/sync-plugin.ts` `PLUGIN_ID`; `test/routines/routine-reconcile.test.ts` pins the two together, since the server does not import a script. */
export const PLUGIN_ID = 'claude-agents-dashboard@claude-agents-dashboard-marketplace';

export type { ReconcileChange, ReconcileReport, ReconcileState };

/** The absolute paths baked into an installed job; `cronEnv` is the env file every crontab line sources (wsl only). */
export interface ReconcilePaths { node: string; wrapper: string; routines: string; launchd: string; cronEnv: string }

/** Under Vixie cron's ~998-character command cap, which truncates silently and leaves the full line in the file reading as installed. */
export const CRON_LINE_MAX = 990;

export type RoutineRunner = (cmd: string, args: string[], input?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const RUN_TIMEOUT_MS = 15_000;

/** The real runner: no shell, `input` on stdin, a spawn failure answered as exit 127 rather than thrown. Exported for its own test only. */
export function realRunner(): RoutineRunner {
  return async (cmd, args, input = '') => {
    const r = await runChild(cmd, args, { timeoutMs: RUN_TIMEOUT_MS, input, maxBuffer: 16 * 1024 * 1024 });
    const why = r.error?.message ?? (r.timedOut ? `${cmd} timed out` : '');
    return { code: r.error ? 127 : r.code ?? 1, stdout: r.stdout, stderr: r.stderr + why };
  };
}

let runner: RoutineRunner = realRunner();

/** Test seam: route every `launchctl` / `crontab` / `pgrep` through `run`, or back to the real runner with `null`. */
export function setRoutineRunner(run: RoutineRunner | null): void {
  runner = run ?? realRunner();
  dropPlanCache();
}

interface ReconcileHost { uid: number; nodePath: string; probe: Probe }
const realHost = (): ReconcileHost => ({ uid: process.getuid?.() ?? 0, nodePath: process.execPath, probe: createProbe() });
let host: ReconcileHost = realHost();

/** Test seam for what is not a launch: the gui domain's uid, the node baked into a job, and the probe judging a job lock's holder. */
export function setReconcileHost(over: Partial<ReconcileHost> | null): void {
  host = { ...realHost(), ...(over ?? {}) };
  dropPlanCache();
}

const home = (): string => process.env.HOME || os.homedir();
const launchAgentsDir = (): string => path.join(home(), 'Library', 'LaunchAgents');
const installedPluginsPath = (): string => path.join(claudeHome(), 'plugins', 'installed_plugins.json');
const plistPath = (name: string): string => path.join(launchAgentsDir(), `${LABEL_PREFIX}${name}.plist`);

/** The installed copy's wrapper — of the record `pickInstallRecord` picks — or null when the plugin or its `lib/` is absent. */
export function installedWrapper(): string | null {
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(installedPluginsPath(), 'utf8'))?.plugins?.[PLUGIN_ID];
    const rec = pickInstallRecord(entries);
    if (typeof rec?.installPath !== 'string') return null;
    const wrapper = path.join(rec.installPath, 'lib', 'run-routine.mjs');
    return fs.existsSync(wrapper) ? wrapper : null;
  } catch {
    return null;
  }
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const str = (s: string): string => `<string>${xml(s)}</string>`;

function intervalDict(iv: CalendarInterval, indent: string): string {
  const keys = (['Minute', 'Hour', 'Day', 'Month', 'Weekday'] as const).filter((k) => iv[k] !== undefined);
  if (keys.length === 0) return `${indent}<dict/>`;
  return [`${indent}<dict>`, ...keys.map((k) => `${indent}  <key>${k}</key><integer>${iv[k]}</integer>`), `${indent}</dict>`].join('\n');
}

/** The whole plist for `job`; the text compared byte for byte against the installed one, so any change in cron, paths or env is an update. */
export function renderPlist(job: RoutineJob, env: Record<string, string>, paths: ReconcilePaths): string {
  const parsed = parseCron(job.cron);
  const intervals = parsed.ok ? toCalendarIntervals(parsed.cron) : null;
  // The validator refuses both cases on mac, so a job reaching here with either is a caller bug, not a file error.
  if (!intervals) throw new Error(`${job.name}: cron has no launchd form`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${str(LABEL_PREFIX + job.name)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[paths.node, paths.wrapper, job.name].map((a) => `    ${str(a)}`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}`),
    '  </dict>',
    `  <key>WorkingDirectory</key>${str(paths.routines)}`,
    `  <key>StandardOutPath</key>${str(path.join(paths.launchd, `${job.name}.out.log`))}`,
    `  <key>StandardErrorPath</key>${str(path.join(paths.launchd, `${job.name}.err.log`))}`,
    '  <key>StartCalendarInterval</key>',
    '  <array>',
    ...intervals.map((iv) => intervalDict(iv, '    ')),
    '  </array>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The env file every crontab line sources: one `export KEY='value'` per baked key. It is a file, not inline assignments, because a WSL `PATH` alone runs past
 * cron's command cap; the baked keys are server-wide, so all jobs share it.
 */
export function renderCronEnv(env: Record<string, string>): string {
  return Object.entries(env).map(([k, v]) => `export ${k}=${sq(v)}\n`).join('');
}

/**
 * One crontab line: the cron, then source the env file and exec the wrapper, every path single-quoted and `%` escaped because cron turns a bare one into a
 * newline. Ends in the quoted job name, which is how an installed line is read back.
 */
export function renderCronLine(job: RoutineJob, paths: ReconcilePaths): string {
  const command = `. ${sq(paths.cronEnv)} && exec ${sq(paths.node)} ${sq(paths.wrapper)} ${sq(job.name)}`;
  return `${job.cron.trim()} ${command.replace(/%/g, '\\%')}`;
}

const CRON_NAME = / '([a-z0-9-]+)'$/;

/**
 * Splits a crontab into the text around the marker block and the block's lines; no block means `before` is the whole text and `lines` is null. A start
 * marker with no end is `broken`: guessing where the block ends would drop the user's lines after it.
 */
function splitCrontab(text: string): { before: string; lines: string[] | null; after: string; broken: boolean; legacy: boolean } {
  const all = text.split('\n');
  // A crontab written before the rename has only the old markers: that block is the one to read and to replace.
  const legacy = !all.includes(CRON_START) && all.includes(LEGACY_CRON_START);
  const [start, end] = legacy ? [LEGACY_CRON_START, LEGACY_CRON_END] : [CRON_START, CRON_END];
  const s = all.indexOf(start);
  const e = s === -1 ? -1 : all.indexOf(end, s + 1);
  if (s === -1 || e === -1) return { before: text, lines: null, after: '', broken: s !== -1, legacy: false };
  return {
    before: all.slice(0, s).map((l) => l + '\n').join(''), lines: all.slice(s + 1, e).filter((l) => l !== ''), after: all.slice(e + 1).join('\n'), broken: false,
    legacy
  };
}

function joinCrontab(parts: { before: string; after: string }, lines: string[]): string {
  const block = lines.length === 0 ? '' : [CRON_START, ...lines, CRON_END, ''].join('\n');
  const before = block && parts.before !== '' && !parts.before.endsWith('\n') ? parts.before + '\n' : parts.before;
  return before + block + parts.after;
}

type Desired = { name: string; text: string };

interface PlanContext {
  report: ReconcileReport;
  machine: 'mac' | 'wsl';
  paths: ReconcilePaths;
  desired: Map<string, Desired>;
  crontab: string | null;
  /** wsl: the env file's wanted text, when it differs from the one on disk and some job needs it. */
  writeEnv: string | null;
  /** wsl: whether the marker block's lines change (an env-only change rewrites the env file and leaves the crontab alone). */
  writeCrontab: boolean;
  /** mac: names still installed under {@link LEGACY_LABEL_PREFIX} and not running, which an apply boots out and deletes. */
  legacy: string[];
}

const now = (): string => new Date().toISOString();
const bare = (state: ReconcileState, error: string | null = null): ReconcileReport => ({ state, changes: [], unchanged: 0, error, at: now() });
const lastLine = (s: string): string => s.trim().split('\n').pop()?.trim() ?? '';

/** Whether the job fires on a clock at all; `serveRoutines` asks the same question, so a ledger row and the plan cannot disagree about "desired". */
export function scheduled(job: RoutineJob): boolean {
  return job.enabled && !isManualCron(job.cron);
}

/** Why a file that exists is not desired on this machine, or null when it is. */
function notDesired(stored: StoredJob, claudeBin: string): string | null {
  const job = stored.job;
  if (!job || stored.errors.length > 0) return 'invalid';
  if (isManualCron(job.cron)) return 'manual';
  if (!job.enabled) return 'disabled';
  if (job.run === 'claude' && claudeBin === '') return 'claude cli not configured';
  return null;
}

/** Desired jobs that cannot be installed here; listed as `pending` so the user sees why, removed if an older version is installed. */
const BLOCKED = new Set(['claude cli not configured', 'crontab line too long']);

/** C0 controls but tab: a newline in a baked value would add a crontab line, and the rest make the plist invalid XML. */
const CONTROL = /[\x00-\x08\x0a-\x1f]/;

/** The first baked value that cannot go into a plist or crontab line, by name, or null. `\%` survives only where cron reads the text (`cronOnly`). */
function badValue(values: Record<string, string>, cronOnly: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(values)) if (CONTROL.test(v)) return k;
  for (const [k, v] of Object.entries(cronOnly)) if (CONTROL.test(v) || v.includes('\\%')) return k;
  return null;
}

/** Exit codes `launchctl bootout` gives for a label that is not loaded, which is success for a remove. */
const NOT_LOADED = new Set([0, 3, 113]);

/** Whether `name`'s lock is held by a live wrapper; an unreadable lock or holder counts as live, because acting on it would bootout a running job. */
function lockHeld(locks: string, name: string): boolean {
  let text: string;
  try { text = fs.readFileSync(path.join(locks, `${name}.lock`), 'utf8'); } catch (e) { return readFault(e) === 'failed'; }
  return lockHolder(text, name, bootId(), host.probe.alive, host.probe.command).state !== 'stale';
}

/** The `why` of a `pending` change that holds an installed job because its file is there but could not be read. */
export const UNREAD = 'file unreadable';

/**
 * The diff. A read that failed is never taken for an absence, or one bad moment uninstalls a job, or boots out a running one to install it again (#1105): a
 * folder that cannot be listed stops the plan, and a job file that cannot be read holds that job alone.
 */
async function plan(config: Config): Promise<PlanContext | ReconcileReport> {
  if (!isOwner()) return bare('not-owner');
  const machine = machineName(config);
  if (machine.error) return bare('bad-machine', machine.error);
  const wrapper = installedWrapper();
  if (!wrapper) return bare('no-plugin', 'plugin not installed');

  const dirs = routineDirs(config);
  const env = routineEnv(config);
  const paths: ReconcilePaths = { node: host.nodePath, wrapper, routines: dirs.routines, launchd: dirs.launchd, cronEnv: path.join(dirs.state, 'cron.env') };
  const pathValues = { 'node path': paths.node, 'wrapper path': paths.wrapper, 'state dir': dirs.state };
  const bad = machine.name === 'mac' ? badValue({ ...env, ...pathValues, 'launchd log dir': paths.launchd }, {}) : badValue(env, pathValues);
  if (bad) return bare('failed', `bad value in ${bad}`);
  const render = (job: RoutineJob): string => (machine.name === 'mac' ? renderPlist(job, env, paths) : renderCronLine(job, paths));

  const folder = readJobFolder(dirs.routines, machine.name);
  if (folder.fault !== null) return bare('failed', `cannot read the routines folder: ${folder.fault}`);
  const unread = new Set(folder.unread);
  const desired = new Map<string, Desired>();
  const skipped = new Map<string, string>();
  for (const stored of folder.jobs) {
    let why = notDesired(stored, config.claudeBin);
    let text = '';
    if (!why) {
      try { text = render(stored.job as RoutineJob); } catch { why = 'invalid'; }
    }
    if (!why && machine.name === 'wsl' && Buffer.byteLength(text) > CRON_LINE_MAX) why = 'crontab line too long';
    if (why) skipped.set(stored.name, why);
    else desired.set(stored.name, { name: stored.name, text });
  }

  // name -> installed text, plus whether launchd has it loaded (always true for a crontab line: cron reads the file).
  const installed = new Map<string, { text: string; loaded: boolean }>();
  const unknown: string[] = [];
  let crontab: string | null = null;
  let cronDown = false;
  let legacyCron = false;
  const legacyFound: string[] = [];
  if (machine.name === 'mac') {
    let files: string[] = [];
    try { files = fs.readdirSync(launchAgentsDir()); } catch (e) {
      if (readFault(e) === 'failed') return bare('failed', `cannot read LaunchAgents: ${(e as Error).message}`);
      // No LaunchAgents yet.
    }
    const plists: Array<{ name: string; text: string }> = [];
    for (const file of files.sort()) {
      if (!file.startsWith(LABEL_PREFIX) || !file.endsWith('.plist')) continue;
      const name = file.slice(LABEL_PREFIX.length, -'.plist'.length);
      if (!NAME_RE.test(name)) continue;
      try { plists.push({ name, text: fs.readFileSync(path.join(launchAgentsDir(), file), 'utf8') }); } catch (e) {
        if (readFault(e) === 'failed') return bare('failed', `cannot read ${file}: ${(e as Error).message}`);
      }
    }
    // The prints run together; `installed` is still filled in filename order, which is the order the changes come out in.
    const prints = await Promise.all(plists.map(({ name }) => runner('launchctl', ['print', `gui/${host.uid}/${LABEL_PREFIX}${name}`])));
    plists.forEach(({ name, text }, i) => installed.set(name, { text, loaded: prints[i].code === 0 }));
    for (const file of files) {
      if (!file.startsWith(LEGACY_LABEL_PREFIX) || !file.endsWith('.plist')) continue;
      const name = file.slice(LEGACY_LABEL_PREFIX.length, -'.plist'.length);
      if (NAME_RE.test(name)) legacyFound.push(name);
    }
  } else {
    cronDown = (await runner('pgrep', ['-x', 'cron|crond'])).stdout.trim() === '';
    const list = await runner('crontab', ['-l']);
    if (list.code === 0) crontab = list.stdout;
    else if (/no crontab/i.test(list.stderr)) crontab = '';
    // Anything else and the user's crontab is unknown: writing a block into it would clobber their entries.
    else return bare('failed', `crontab -l: ${lastLine(list.stderr) || `exit ${list.code}`}`);
    const split = splitCrontab(crontab);
    if (split.broken) return bare('failed', `crontab has "${CRON_START}" with no "${CRON_END}" after it`);
    legacyCron = split.legacy;
    for (const line of split.lines ?? []) {
      const m = CRON_NAME.exec(line);
      if (m) installed.set(m[1], { text: line, loaded: true });
      else unknown.push(line);
    }
  }

  let envText: string | null = null;
  if (machine.name === 'wsl' && desired.size > 0) {
    const want = renderCronEnv(env);
    let have: string | null = null;
    try { have = fs.readFileSync(paths.cronEnv, 'utf8'); } catch { /* first install */ }
    if (have !== want) envText = want;
  }

  const changes: ReconcileChange[] = [];
  let unchanged = 0;
  let lineChanges = unknown.length > 0 || legacyCron;
  const running = (name: string): boolean => machine.name === 'mac' && lockHeld(dirs.locks, name);
  const deferred = (name: string, change: ReconcileChange): ReconcileChange => (running(name) ? { name, action: 'pending', why: 'running' } : change);
  for (const d of desired.values()) {
    const have = installed.get(d.name);
    if (!have) { changes.push({ name: d.name, action: 'install', why: 'new' }); lineChanges = true; }
    // A print that failed on a loaded job (a timeout) would otherwise bootout a running one.
    else if (!have.loaded) changes.push(deferred(d.name, { name: d.name, action: 'install', why: 'not loaded' }));
    else if (have.text !== d.text) { changes.push(deferred(d.name, { name: d.name, action: 'update', why: 'changed' })); lineChanges = true; }
    else if (envText !== null) changes.push({ name: d.name, action: 'update', why: 'env changed' });
    else unchanged++;
  }
  for (const [name, have] of installed) {
    if (desired.has(name)) continue;
    if (unread.has(name)) {
      changes.push({ name, action: 'pending', why: UNREAD });
      // An apply writes the crontab block from `desired` alone, so the line that stays has to be in it.
      desired.set(name, { name, text: have.text });
      continue;
    }
    changes.push(deferred(name, { name, action: 'remove', why: skipped.get(name) ?? 'file gone' }));
    lineChanges = true;
  }
  for (const [name, why] of skipped) {
    if (BLOCKED.has(why) && !installed.has(name)) changes.push({ name, action: 'pending', why });
  }
  if (unknown.length > 0) changes.push({ name: '', action: 'remove', why: `${unknown.length} unrecognised line(s) in the marker block` });
  // Booting out a running job kills it, so an old-label job mid-run waits, like any other change to a running job.
  const legacy: string[] = [];
  for (const name of legacyFound) {
    const held = running(name) ? 'running' : unread.has(name) ? UNREAD : null;
    if (held === null) legacy.push(name);
    changes.push(held === null ? { name, action: 'remove', why: 'old label' } : { name, action: 'pending', why: held });
  }

  const tooLong = [...skipped].filter(([, why]) => why === 'crontab line too long').map(([name]) => name);
  const acts = changes.some((c) => c.action !== 'pending');
  const errors: string[] = [];
  if (tooLong.length > 0) errors.push(`crontab line too long: ${tooLong.join(', ')}`);
  if (unread.size > 0) errors.push(`cannot read: ${[...unread].map((name) => `${name}.md`).join(', ')}`);
  const state: ReconcileState = errors.length > 0 ? 'failed'
    : cronDown ? 'cron-down'
      : acts ? 'drift'
        : changes.some((c) => c.why === 'running') ? 'pending'
          : changes.length > 0 ? 'no-claude'
            : 'in-sync';
  const error = errors.length > 0 ? errors.join('; ') : null;
  return { report: { state, changes, unchanged, error, at: now() }, machine: machine.name, paths, desired, crontab, writeEnv: envText, writeCrontab: lineChanges, legacy };
}

const isReport = (p: PlanContext | ReconcileReport): p is ReconcileReport => 'state' in p;

let lastReport: ReconcileReport | null = null;

/**
 * The diff between the job files and what the OS has installed, read fresh from the OS; writes nothing. It leaves `lastReconcile()` alone, so a poll
 * right after a failed apply does not wipe that apply's error.
 */
export async function planReconcile(config: Config): Promise<ReconcileReport> {
  const p = await plan(config);
  return isReport(p) ? p : p.report;
}

/** How long `planReconcileCached` serves a plan before reading the OS again (spec 2026-11-14-poll-path-probes A5). */
export const PLAN_TTL_MS = 5_000;

let planClock: () => number = Date.now;
let cachedPlan: { report: ReconcileReport; at: number } | null = null;
let planInFlight: Promise<ReconcileReport> | null = null;
// Bumped by every seed and drop: a plan already in flight then still answers its own callers, but does not become the cached one.
let planGeneration = 0;

function dropPlanCache(): void {
  planGeneration++;
  cachedPlan = null;
  planInFlight = null;
}

/** Cache an apply's own plan — unless a drop since the apply started (`since`) says the files moved under it, in which case it stays dropped. */
function seedPlanCache(report: ReconcileReport, since: number): void {
  if (planGeneration !== since) return;
  planGeneration++;
  cachedPlan = { report, at: planClock() };
  planInFlight = null;
}

/**
 * `planReconcile` for the `GET /api/routines` poll: callers share one plan in flight, and a plan younger than `PLAN_TTL_MS` is served as is, so two tabs
 * polling do not each fork a `launchctl print` per plist. An apply seeds it with its post-apply plan; the watchers' trigger and the test seams drop it.
 * A rejected plan is never cached.
 */
export function planReconcileCached(config: Config): Promise<ReconcileReport> {
  if (cachedPlan && planClock() - cachedPlan.at < PLAN_TTL_MS) return Promise.resolve(cachedPlan.report);
  if (planInFlight) return planInFlight;
  const generation = planGeneration;
  const p = planReconcile(config)
    .then((report) => {
      if (planGeneration === generation) cachedPlan = { report, at: planClock() };
      return report;
    })
    .finally(() => { if (planInFlight === p) planInFlight = null; });
  planInFlight = p;
  return p;
}

/** Test seam: drop the cached plan, and drive its TTL from `clock` (`Date.now` again with `null`). */
export function resetReconcileCache(clock: (() => number) | null = null): void {
  planClock = clock ?? Date.now;
  dropPlanCache();
}

async function applyMac(ctx: PlanContext, errors: string[]): Promise<void> {
  const domain = `gui/${host.uid}`;
  // launchd never creates a log path's parent: with launchd/ missing, every fire fails before exec and the wrapper logs nothing.
  try { fs.mkdirSync(ctx.paths.launchd, { recursive: true }); } catch (e) { errors.push(`launchd log dir: ${(e as Error).message}`); return; }
  for (const name of ctx.legacy) {
    const out = await runner('launchctl', ['bootout', `${domain}/${LEGACY_LABEL_PREFIX}${name}`]);
    if (NOT_LOADED.has(out.code)) fs.rmSync(path.join(launchAgentsDir(), `${LEGACY_LABEL_PREFIX}${name}.plist`), { force: true });
    else errors.push(`${name}: launchctl bootout: ${lastLine(out.stderr) || `exit ${out.code}`}`);
  }
  for (const c of ctx.report.changes) {
    if (c.action === 'pending' || c.why === 'old label') continue;
    const label = `${LABEL_PREFIX}${c.name}`;
    const file = plistPath(c.name);
    try {
      if (c.action === 'remove') {
        // Deleting the plist of a job launchd still has loaded would hide it from every later plan.
        const out = await runner('launchctl', ['bootout', `${domain}/${label}`]);
        if (NOT_LOADED.has(out.code)) fs.rmSync(file, { force: true });
        else errors.push(`${c.name}: launchctl bootout: ${lastLine(out.stderr) || `exit ${out.code}`}`);
        continue;
      }
      const want = ctx.desired.get(c.name);
      if (!want) continue;
      // Atomic: launchd may read the plist the moment `bootstrap` names it.
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, want.text, { mode: 0o644 });
      // Not loaded is the normal answer for an install; only bootstrap's verdict counts.
      await runner('launchctl', ['bootout', `${domain}/${label}`]);
      const boot = await runner('launchctl', ['bootstrap', domain, file]);
      if (boot.code !== 0) errors.push(`${c.name}: launchctl bootstrap: ${lastLine(boot.stderr) || `exit ${boot.code}`}`);
    } catch (e) {
      errors.push(`${c.name}: ${(e as Error).message}`);
    }
  }
}

async function applyWsl(ctx: PlanContext, errors: string[]): Promise<void> {
  if (ctx.writeEnv !== null) {
    // 0600: the file carries the user's PATH and paths, and nothing but their own cron needs to read it. Atomic: cron may source it at any minute.
    try {
      fs.mkdirSync(path.dirname(ctx.paths.cronEnv), { recursive: true });
      writeFileAtomic(ctx.paths.cronEnv, ctx.writeEnv, { mode: 0o600 });
    } catch (e) { errors.push(`cron.env: ${(e as Error).message}`); return; }
  }
  if (!ctx.writeCrontab || ctx.crontab === null) return;
  const parts = splitCrontab(ctx.crontab);
  const lines = [...ctx.desired.values()].sort((a, b) => a.name.localeCompare(b.name)).map((d) => d.text);
  const res = await runner('crontab', ['-'], joinCrontab(parts, lines));
  if (res.code !== 0) errors.push(`crontab -: ${lastLine(res.stderr) || `exit ${res.code}`}`);
}

async function applyOnce(config: Config): Promise<ReconcileReport> {
  const generation = planGeneration;
  const p = await plan(config);
  if (isReport(p)) { lastReport = p; seedPlanCache(p, generation); return p; }
  const errors: string[] = [];
  if (p.machine === 'mac') await applyMac(p, errors);
  else await applyWsl(p, errors);
  const after = await planReconcile(config);
  seedPlanCache(after, generation);
  lastReport = errors.length > 0 ? { ...after, state: 'failed', error: errors.join('; ') } : after;
  return lastReport;
}

let current: Promise<ReconcileReport> | null = null;
let queued: Promise<ReconcileReport> | null = null;
let queuedConfig: Config | null = null;

function start(config: Config): Promise<ReconcileReport> {
  const p: Promise<ReconcileReport> = applyOnce(config)
    // A throw may have come mid-apply, after the OS changed: the cached plan can no longer be trusted.
    .catch((e: unknown) => { dropPlanCache(); return (lastReport = bare('failed', (e as Error).message)); })
    .finally(() => { if (current === p) current = null; });
  current = p;
  return p;
}

/**
 * Apply the diff. One reconcile runs at a time: a call during a run queues exactly one trailing run (later calls share it, with the newest config), so the
 * crontab read-modify-write and the bootout/bootstrap pairs never interleave.
 */
export function applyReconcile(config: Config): Promise<ReconcileReport> {
  queuedConfig = config;
  if (queued) return queued;
  if (!current) return start(config);
  queued = current.then(() => {
    const cfg = queuedConfig ?? config;
    queued = null;
    queuedConfig = null;
    return start(cfg);
  });
  return queued;
}

/** The last report a plan or apply produced, or null before the first. */
export function lastReconcile(): ReconcileReport | null {
  return lastReport;
}

const DEBOUNCE_MS = 500;
let watchers: fs.FSWatcher[] = [];
let debounce: NodeJS.Timeout | null = null;

function watch(dir: string, onChange: (file: string | null) => void): void {
  try {
    const w = fs.watch(dir, (_event, file) => onChange(file === null ? null : String(file)));
    w.on('error', () => { /* the folder went away; the next server start re-watches */ });
    watchers.push(w);
  } catch { /* missing folder: nothing to watch until it exists and the server restarts */ }
}

/**
 * Re-run reconcile on: the routines folder (several files can land at once, hence the debounce), `installed_plugins.json` (a plugin reinstall moves
 * the baked wrapper path), and the runs folder while a change is pending on a running job (its `end` record means the lock has gone). The caller runs the
 * start-up reconcile itself.
 */
export function startReconcileWatchers(config: Config): void {
  stopReconcileWatchers();
  const trigger = (): void => {
    // Dropped now, not when the debounce fires: a poll in between reads the changed files instead of a plan made before them.
    dropPlanCache();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => { debounce = null; void applyReconcile(config); }, DEBOUNCE_MS);
  };
  const dirs = routineDirs(config);
  watch(dirs.routines, trigger);
  watch(path.dirname(installedPluginsPath()), (file) => { if (file === null || file === 'installed_plugins.json') trigger(); });
  // The wrapper creates runs/ on its first fire; making it here lets a fresh machine's first run end a pending change.
  if (isOwner()) try { fs.mkdirSync(dirs.runs, { recursive: true }); } catch { /* watch below just fails */ }
  watch(dirs.runs, () => { if (lastReport?.changes.some((c) => c.why === 'running')) trigger(); });
}

export function stopReconcileWatchers(): void {
  for (const w of watchers) w.close();
  watchers = [];
  if (debounce) clearTimeout(debounce);
  debounce = null;
}
