#!/usr/bin/env node
/**
 * run-routine.mjs — the one process that runs routines: launchd, cron and the dashboard's Run now all launch it, and it writes the run log
 * (`~/.claude/routines/runs/<machine>.jsonl`) the server folds. Plain Node, built-ins only, nothing from `server/` (the plugin installs it alone).
 * Spec: docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md §The wrapper, §The run log.
 *
 *   run-routine <job> [--trigger schedule|manual] [--only <pin>...]
 *
 * Exit 0 every step ok (or a refusal), 1 a step failed or the run failed before its first step, 75 the job's lock is held by a live wrapper,
 * 143 SIGTERM (130 SIGINT, 129 SIGHUP, handled the same way), 64 a usage error. The environment is exactly what reconcile bakes (`routineEnv`,
 * routine-config.ts): PATH, HOME, USER, LOGNAME, CLAUDE_BIN, SPAWN_MAX_PERMISSION, SYNC_PERMISSION_MODE, ROUTINE_MACHINE, ROUTINES_DIR, and only where it is
 * needed CLAUDE_CONFIG_DIR, which names a login folder this wrapper would not find or not take for the main one. `RUN_ROUTINE_GRACE_MS` (not baked) is a test seam for the
 * 10 s TERM→KILL grace, `RUN_ROUTINE_WHEN_TIMEOUT_MS` (not baked) one for the 60 s `when:` gate limit.
 *
 * Every step runs on the dashboard's default account, read once per run from `~/.claude/dashboard/accounts.json` because the server may not be up
 * (docs/subsystems/accounts.md). Where that file cannot be read and several logins are here, every step fails: nothing says which one was chosen.
 *
 * A wrapper that is SIGKILLed runs neither its timers nor its signal handlers, and its lock is stale from then on, so the next fire would run beside the step it
 * left behind. Each run therefore has one step watcher (#944): this file again, started before the first step as `run-routine --watch-step=<grace ms>`, a word no
 * job can be named. It reads the open step's group id from its stdin, and that pipe closing, which the kernel does for every way a wrapper can end, is its cue
 * to end the group. Between steps there is nothing to end and it only exits.
 *
 * A claude step gets `ROUTINE_INCOMPLETE_FILE`: what it leaves on the first line there fails the step, whatever the session's own result says
 * (docs/subsystems/routine-runs.md §A claude step that did not do its work).
 *
 * An error thrown mid-run (a full disk under `append`) exits 1 without an `end` record; the server's fold reads that run as lost, which is the truth.
 *
 * Boot id (lock files, and the server's owner.json — keep both readers on this one form): mac = `sysctl -n kern.bootsessionuuid`,
 * wsl = `/proc/sys/kernel/random/boot_id`, both trimmed. Never the boot time: macOS moves it with the wall clock (#853).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { folderAccountUuid, folderEnv, listLoginFolders, readAccountStore, sharesProjects } from './account-folders.mjs';
import { parseCron, slotAt } from './cron.mjs';
import { clampPermission, lockHolder, matchPin, parseJob } from './routine-file.mjs';

const NAME_RE = /^[a-z0-9-]+$/;
const SELF = fileURLToPath(import.meta.url);
// The `=` keeps it apart from every job: NAME_RE allows a name that starts with dashes.
const WATCH_ARG = '--watch-step=';
const EXIT_USAGE = 64;
const EXIT_RUNNING = 75;
const SIGNAL_EXITS = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 };
const TAIL_LINES = 20;
const TAIL_MAX_CHARS = 8192;
const WHY_MAX_CHARS = 300;
const KILL_GRACE_MS = Number(process.env.RUN_ROUTINE_GRACE_MS) > 0 ? Number(process.env.RUN_ROUTINE_GRACE_MS) : 10_000;
// A `when:` gate's own limit, never the job's `timeout:` — a gate is a quick check, and a hung one must not hold the job for an hour.
const WHEN_TIMEOUT_MS = Number(process.env.RUN_ROUTINE_WHEN_TIMEOUT_MS) > 0 ? Number(process.env.RUN_ROUTINE_WHEN_TIMEOUT_MS) : 60_000;
// The gate's "skip this step" exit code; 0 launches, anything else fails the step.
const WHEN_SKIP_EXIT = 10;
// setTimeout clamps anything above 2^31-1 ms to 1 ms; a timeout that long is "never" in practice.
const MAX_TIMER_MS = 2 ** 31 - 1;
const GROUP_POLL_MS = 50;
const LATE_MS = 10 * 60_000;

function usage(msg) {
  process.stderr.write(`run-routine: ${msg}\nusage: run-routine <job> [--trigger schedule|manual] [--only <pin>...]\n`);
  process.exit(EXIT_USAGE);
}

function parseArgs(argv) {
  const [job, ...rest] = argv;
  if (job === undefined || !NAME_RE.test(job)) usage(`job name must match [a-z0-9-]+`);
  // launchd's ProgramArguments carry the job name only, so no flag means the OS fired it.
  let trigger = 'schedule';
  let only = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--trigger') {
      trigger = rest[++i];
      if (trigger !== 'schedule' && trigger !== 'manual') usage('--trigger takes schedule or manual');
    } else if (rest[i] === '--only') {
      only ??= [];
      const before = only.length;
      while (i + 1 < rest.length && !rest[i + 1].startsWith('--')) only.push(rest[++i]);
      if (only.length === before) usage('--only takes at least one pin name');
    } else usage(`unknown argument ${rest[i]}`);
  }
  return { job, trigger, only };
}

function resolveMachine() {
  const v = process.env.ROUTINE_MACHINE || process.env.SCHEDULE_MACHINE;
  if (v === 'mac' || v === 'wsl') return v;
  if (os.type() === 'Darwin') return 'mac';
  // Same as ~/claude-global/bootstrap.sh: /proc/version naming microsoft is wsl, and so is anything else.
  return 'wsl';
}

// The first non-null boot id, kept for the process lifetime; null is not kept, so a transient failure retries. Same value as routine-store.ts's bootId(),
// which `lockHolder` compares against; the 2 s timeout keeps a wedged `sysctl` from holding the lock step (#721).
let bootMemo = null;
function bootId() {
  if (bootMemo !== null) return bootMemo;
  bootMemo = readBootId();
  return bootMemo;
}

function readBootId() {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }).trim() || null;
    }
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

const home = () => process.env.HOME || os.homedir();
const expandHome = (p) => (p === '~' ? home() : p.startsWith('~/') ? path.join(home(), p.slice(2)) : p);
/** The folder's name from before Schedules became Routines, while only that one exists; `routineDirs` in server/lib/routine-config.ts picks the same. */
const orLegacy = (next, old) => (!fs.existsSync(next) && fs.existsSync(old) ? old : next);

/** Whether a signal to `target` would reach a process: a pid, or a group as its negative id. */
function alive(target) {
  try { process.kill(target, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** The command line of `pid`, or null when it cannot be read. The timeout keeps a wedged `ps` from holding the lock step; it throws like any other failure. */
function commandOf(pid) {
  try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }); } catch { return null; }
}

const lines = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '');
const firstLine = (s) => lines(s)[0] ?? '';
// A CLI's error is its last stderr line; anything above it is usually a banner or a stack.
const lastLine = (s) => lines(s).pop() ?? '';
const short = (s) => (s.length > WHY_MAX_CHARS ? s.slice(0, WHY_MAX_CHARS - 1) + '…' : s);
/** Local `HH:MM` of a run's start, for the session name. */
const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** A gate's skip reason out of its last stdout line: the string `reason` of a JSON object (tick.mjs's verdict line), else the line as printed. */
function reasonOf(line) {
  try {
    const v = JSON.parse(line);
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.reason === 'string') return v.reason;
  } catch { /* plain text */ }
  return line;
}

function tailOf(text) {
  const lines = text.replace(/\n+$/, '').split('\n').slice(-TAIL_LINES).join('\n');
  return lines.length > TAIL_MAX_CHARS ? lines.slice(-TAIL_MAX_CHARS) : lines;
}

class Wrapper {
  constructor(args) {
    Object.assign(this, args);
    this.machine = resolveMachine();
    const dir = process.env.ROUTINES_DIR || process.env.SCHEDULES_DIR;
    this.state = orLegacy(path.join(home(), '.claude', 'routines'), path.join(home(), '.claude', 'schedules'));
    this.dir = dir ? expandHome(dir) : path.join(this.state, 'jobs');
    this.logPath = path.join(this.state, 'runs', `${this.machine}.jsonl`);
    this.lockPath = path.join(this.state, 'locks', `${this.job}.lock`);
    this.bootId = bootId();
    this.stopping = false;
    this.child = null;
    this.watcher = null;
  }

  append(rec) {
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    // One write per record with O_APPEND, so a concurrent reader sees whole lines or a torn last one, never interleaving.
    fs.appendFileSync(this.logPath, JSON.stringify(rec) + '\n');
  }

  refuse(why, extra = {}) {
    this.append({ kind: 'refused', job: this.job, at: new Date().toISOString(), trigger: this.trigger, why, pid: process.pid, ...extra });
  }

  /** The job, or a refusal reason when the OS job outlived its file (see spec step 1). */
  load() {
    let text;
    try { text = fs.readFileSync(path.join(this.dir, `${this.job}.md`), 'utf8'); } catch (e) {
      return { why: e.code === 'ENOENT' ? 'file gone' : `invalid: 0: ${e.code ?? 'unreadable'}` };
    }
    const { job, errors } = parseJob(this.job, text, this.machine);
    if (!job) return { why: `invalid: ${errors[0].line}: ${errors[0].message}` };
    if (!job.enabled && this.trigger === 'schedule') return { why: 'disabled' };
    return { job };
  }

  /**
   * Take the lock, or return the holder's pid. Only a lock that is surely stale is taken: a live pid whose command line cannot be read may be this job's
   * wrapper, and a refusal costs one fire where a takeover runs the job twice (#944). The lock appears by `link` of a
   * complete temp file, so no reader ever sees it empty; a stale one is renamed aside and checked, since another wrapper may have replaced it between
   * the read and the rename.
   */
  lock() {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    const tmp = `${this.lockPath}.${process.pid}.tmp`;
    const aside = `${this.lockPath}.${process.pid}.stale`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, bootId: this.bootId, job: this.job }));
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { fs.linkSync(tmp, this.lockPath); return null; } catch (e) { if (e.code !== 'EEXIST') throw e; }
        let text;
        try { text = fs.readFileSync(this.lockPath, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        const holder = lockHolder(text, this.job, this.bootId, alive, commandOf);
        if (holder.state !== 'stale') return holder.pid;
        try { fs.renameSync(this.lockPath, aside); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (fs.readFileSync(aside, 'utf8') !== text) {
          try { fs.linkSync(aside, this.lockPath); } catch { /* a third wrapper holds it now; the next attempt reads theirs */ }
        }
        fs.unlinkSync(aside);
      }
      // Lost the takeover race every time: whoever holds it now is live.
      try { return Number(JSON.parse(fs.readFileSync(this.lockPath, 'utf8')).pid) || 0; } catch { return 0; }
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    }
  }

  unlock() {
    try {
      if (JSON.parse(fs.readFileSync(this.lockPath, 'utf8')).pid === process.pid) fs.unlinkSync(this.lockPath);
    } catch { /* already gone */ }
  }

  /** Steps for the run, or `{ error }` when it cannot start (spec §The run log, `end.error`). */
  plan(job) {
    if (job.run === 'claude' && !process.env.CLAUDE_BIN) return { error: 'claude cli not configured' };
    if (job.foreach === null) {
      if (this.only !== null) return { error: `no pin ${this.only[0]} in this job` };
      const cwd = job.cwd ? expandHome(job.cwd) : home();
      return { steps: [{ repo: null, cwd }] };
    }
    let pins;
    try {
      pins = JSON.parse(fs.readFileSync(path.join(this.state, 'pins.json'), 'utf8'));
      if (!Array.isArray(pins)) throw new Error('not a list');
    } catch {
      return { error: 'no pins snapshot' };
    }
    const usable = (p) => p.listed && typeof p.path === 'string' && p.path !== '';
    const candidates = job.foreach === 'pinned'
      ? pins.map((pin) => ({ entry: pin.name, pin, skip: usable(pin) ? null : 'pin unlisted' }))
      : job.foreach.map((entry) => this.resolve(entry, pins, usable));
    const { wanted, error } = this.only === null ? { wanted: candidates } : this.pickOnly(candidates);
    if (error) return { error };
    const ambiguous = wanted.find((c) => c.ambiguous);
    if (ambiguous) return { error: `ambiguous pin ${ambiguous.entry}` };
    return { steps: wanted.map((c) => ({ repo: c.pin?.name ?? c.entry, cwd: c.pin?.path ?? null, skip: c.skip })) };
  }

  /** One `foreach:` entry against the pins (`matchPin`, the lookup the server's validation uses): an unlisted match is skipped, no match is not pinned. */
  resolve(entry, pins, usable) {
    const hit = matchPin(entry, pins);
    if (hit === null) return { entry, pin: null, skip: 'not pinned' };
    if (hit.ambiguous) return { entry, ambiguous: true };
    if (hit.unlisted) return { entry, pin: hit.unlisted, skip: 'pin unlisted' };
    return { entry, pin: hit.pin, skip: usable(hit.pin) ? null : 'pin unlisted' };
  }

  /**
   * The candidates `--only` names, in the job's order, or `{ error }`. A dirName is one candidate. A name (or the file's entry) must mean one listed pin:
   * two pins can share it, and running either would launch the job in a repo nobody asked for. An entry the file leaves ambiguous has no pin, so it refuses
   * the name by itself, also beside a twin listed by dirName. An unlisted pin does not make a name ambiguous.
   */
  pickOnly(candidates) {
    const picked = new Set();
    for (const value of this.only) {
      const exact = candidates.find((c) => c.pin?.dirName === value);
      if (exact) { picked.add(exact); continue; }
      const named = candidates.filter((c) => c.entry === value || c.pin?.name === value);
      if (named.length === 0) return { error: `no pin ${value} in this job` };
      const listed = named.filter((c) => c.pin?.listed);
      if (named.some((c) => c.ambiguous) || new Set(listed.map((c) => c.pin.dirName)).size > 1) return { error: `ambiguous pin ${value}` };
      picked.add(listed[0] ?? named[0]);
    }
    return { wanted: candidates.filter((c) => picked.has(c)) };
  }

  async run() {
    const loaded = this.load();
    if (loaded.why) { this.refuse(loaded.why); return 0; }
    const { job } = loaded;
    const holder = this.lock();
    if (holder !== null) { this.refuse('running', { heldBy: holder }); return EXIT_RUNNING; }
    try {
      return await this.runLocked(job);
    } finally {
      this.unlock();
    }
  }

  /** Settle which login the run uses, and with it the environment its steps get. */
  chooseLogin() {
    const store = readAccountStore(home());
    const folders = listLoginFolders(home());
    // The choice cannot be read and could mean either login: the server refuses a new session then, too (`defaultLost`, account-store.ts).
    this.defaultLost = store === null && folders.length > 1;
    // Null is the main one.
    this.account = store?.defaultAccountUuid ?? null;
    this.login = folders.find((f) => (this.account === null ? f.main : f.accountUuid === this.account)) ?? null;
    this.env = { ...(this.login ? folderEnv(process.env, this.login.dir, home()) : process.env), CLAUDE_DASHBOARD_ROUTINE: this.job };
  }

  /** Why the chosen account cannot run a step now, else null. Asked before every step: a run can outlast a login. Links are the server's to make, not ours. */
  loginProblem() {
    if (this.defaultLost) return 'the default account cannot be read from accounts.json';
    if (this.account === null) return null;
    if (!this.login) return 'account is not signed in';
    if (folderAccountUuid(this.login.dir, home()) !== this.account) return 'account folder holds another account';
    return this.login.main || sharesProjects(this.login.dir, home()) ? null : 'account does not share its sessions';
  }

  async runLocked(job) {
    const runId = randomUUID();
    const t0 = Date.now();
    this.chooseLogin();
    const planned = this.plan(job);
    const steps = planned.steps ?? [];
    const start = { kind: 'start', run: runId, job: this.job, machine: this.machine, trigger: this.trigger, at: new Date(t0).toISOString() };
    let late = false;
    if (this.trigger === 'schedule') {
      const parsed = parseCron(job.cron);
      const slot = parsed.ok ? slotAt(parsed.cron, new Date(t0)) : null;
      if (slot) { start.slot = slot.toISOString(); late = t0 - slot.getTime() > LATE_MS; }
    }
    Object.assign(start, { late, steps: steps.length, pid: process.pid });
    this.append(start);
    const counts = { ok: 0, failed: 0, skipped: 0 };
    const finish = (extra) => {
      const at = Date.now();
      this.append({ kind: 'end', run: runId, at: new Date(at).toISOString(), ms: at - t0, ...counts, stopped: this.stopping, ...extra });
    };
    if (planned.error) { finish({ error: planned.error }); return 1; }
    for (let i = 0; i < steps.length && !this.stopping; i++) {
      const step = steps[i];
      const s0 = Date.now();
      // The account check, the cwd check and the gate run before the session id is minted and before step-start is written: a step that never launches must leave no
      // session id anywhere, exactly like a pin-skipped one, or the Sessions board and kaizen look for a transcript that never existed. The cwd is
      // checked here for every step, gated or not; gate() and launch() keep their own check for their other callers.
      const problem = this.loginProblem();
      const early = step.skip ? { exit: null, outcome: 'skipped', why: step.skip }
        : problem ? { exit: null, outcome: 'failed', why: problem }
        : !fs.existsSync(step.cwd) ? { exit: null, outcome: 'failed', why: short(`no such cwd ${step.cwd}`) }
        : job.run === 'claude' && job.when ? await this.gate(job, step.cwd) : null;
      const session = job.run === 'claude' && !early ? randomUUID() : undefined;
      this.append({ kind: 'step-start', run: runId, step: i, repo: step.repo, cwd: step.cwd, at: new Date(s0).toISOString(), ...(session ? { session } : {}) });
      const result = early ?? await this.launch(job, step.cwd, session, `${this.job} · ${hhmm(t0)}`);
      const at = Date.now();
      this.append({ kind: 'step-end', run: runId, step: i, at: new Date(at).toISOString(), ms: at - s0, ...result });
      if (result.outcome === 'ok') counts.ok++;
      else if (result.outcome === 'skipped') counts.skipped++;
      else counts.failed++;
    }
    finish({});
    if (this.stopping) return this.stopExit;
    return counts.failed > 0 ? 1 : 0;
  }

  /**
   * Run a claude job's `when:` line with `bash -c` in the step's cwd and env. Null = launch the step; otherwise the step's result. Exit 10 skips, with
   * the reason from stdout's last non-empty line (a JSON object's string `reason`, else the line itself).
   */
  async gate(job, cwd) {
    if (!fs.existsSync(cwd)) return { exit: null, outcome: 'failed', why: short(`no such cwd ${cwd}`) };
    const r = await this.spawnStep('bash', ['-c', job.when], { cwd, env: this.env }, null, WHEN_TIMEOUT_MS, true);
    const tail = tailOf(r.combined);
    if (r.outcome === 'timeout') return { exit: null, outcome: 'timeout', why: 'when: timeout', tail };
    // A stop that lands after the gate's leader exited is ignored by spawnStep's `end`, so `stopping` is checked here too: never launch past a stop.
    if (r.outcome || this.stopping) return { exit: null, outcome: 'stopped', why: 'stopped', tail };
    if (r.code === 0) return null;
    if (r.code === WHEN_SKIP_EXIT) return { exit: WHEN_SKIP_EXIT, outcome: 'skipped', why: short(reasonOf(lastLine(r.stdout)) || `when: exit ${WHEN_SKIP_EXIT}`), tail };
    if (r.code === null) return { exit: null, outcome: 'failed', why: `when: signal ${r.signal}`, tail };
    return { exit: r.code, outcome: 'failed', why: `when: exit ${r.code}`, tail };
  }

  async launch(job, cwd, session, name) {
    if (!fs.existsSync(cwd)) return { exit: null, outcome: 'failed', why: short(`no such cwd ${cwd}`) };
    if (job.run === 'shell') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-routine-'));
      const file = path.join(tmp, `${this.job}.sh`);
      fs.writeFileSync(file, job.script + '\n', { mode: 0o600 });
      try {
        const r = await this.spawnStep('bash', ['-e', file], { cwd, env: this.env }, null, job.timeoutMs, true);
        const tail = tailOf(r.combined);
        if (r.outcome) return { exit: r.code, outcome: r.outcome, why: r.outcome, tail };
        if (r.code === 0) return { exit: 0, outcome: 'ok', tail };
        return { exit: r.code, outcome: 'failed', why: r.code === null ? `signal ${r.signal}` : `exit ${r.code}`, tail };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    // `--name` writes the custom-title record the Sessions board leads with, so five runs in one project read as their jobs, not as five project names.
    const args = ['-p', '--output-format', 'json', '--session-id', session, '--name', name];
    if (job.model) args.push('--model', job.model);
    if (job.effort) args.push('--effort', job.effort);
    args.push('--permission-mode', clampPermission(job.permissionMode ?? process.env.SYNC_PERMISSION_MODE, process.env.SPAWN_MAX_PERMISSION));
    // Joined into one value: the CLI's variadic flag would otherwise swallow the flags after it.
    if (job.allowedTools && job.allowedTools.length > 0) args.push('--allowed-tools', job.allowedTools.join(','));
    args.push('--disallowed-tools', 'AskUserQuestion');
    if (job.maxTurns) args.push('--max-turns', String(job.maxTurns));
    // The CLI's result says how the session ended, not whether its work got done: one that gave up in words is `is_error: false` too. So the step can leave
    // the reason in this file, and its first line fails the step.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-routine-'));
    const file = path.join(tmp, 'incomplete');
    let incomplete = '';
    let r;
    try {
      r = await this.spawnStep(process.env.CLAUDE_BIN, args, { cwd, env: { ...this.env, ROUTINE_INCOMPLETE_FILE: file } }, job.body, job.timeoutMs, false);
      try { incomplete = firstLine(fs.readFileSync(file, 'utf8')); } catch { /* the step left none */ }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    if (r.outcome) return { exit: r.code, outcome: r.outcome, why: r.outcome };
    let res = null;
    try { res = JSON.parse(r.stdout); } catch { /* not a result: the CLI refused its arguments or crashed */ }
    if (!res || typeof res !== 'object') {
      return { exit: r.code, outcome: 'failed', why: short(lastLine(r.stderr) || lastLine(r.stdout) || (r.code === null ? `signal ${r.signal}` : `exit ${r.code}`)) };
    }
    const u = res.usage ?? {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const models = Object.entries(res.modelUsage ?? {}).sort((a, b) => num(b[1]?.costUSD) - num(a[1]?.costUSD));
    const numbers = {
      cost: num(res.total_cost_usd),
      tokensIn: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
      tokensOut: num(u.output_tokens),
      turns: num(res.num_turns),
      model: models[0]?.[0] ?? job.model ?? null,
    };
    const failed = (why) => ({ exit: r.code, outcome: 'failed', why: short(why), ...numbers });
    if (res.is_error !== false) return failed(firstLine(res.result) || String(res.subtype ?? 'is_error'));
    if (incomplete) return failed(incomplete);
    if ((res.subtype ?? 'success') !== 'success') return failed(firstLine(res.result) || String(res.subtype));
    // Never the result's text here: it is what a finished session said, for example `done`.
    if (r.code !== 0) return failed(r.code === null ? `signal ${r.signal}` : `exit ${r.code}`);
    return { exit: 0, outcome: 'ok', ...numbers };
  }

  /** Start the run's step watcher. A run goes on without one that will not start: the watcher only matters if this process is then killed as well. */
  startWatcher() {
    const watcher = spawn(process.execPath, [SELF, `${WATCH_ARG}${KILL_GRACE_MS}`], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    watcher.on('error', () => { /* no watcher */ });
    // No stdin at all when the spawn ran out of file descriptors.
    watcher.stdin?.on('error', () => { /* it is gone */ });
    watcher.unref();
    return watcher;
  }

  /** Tell the watcher which group to end if this process dies; 0 for none. */
  watchGroup(pgid) {
    this.watcher.stdin?.write(`${pgid}\n`);
  }

  /**
   * Run one step's child in its own process group, so a timeout or a SIGTERM reaches whatever the script backgrounded too. `outcome` is set only
   * when the wrapper ended it: `timeout` or `stopped`. However the leader ended, the step does not settle until the whole group is gone — a member that
   * traps TERM outlives its leader — or the grace runs out and the group is SIGKILLed; only then may the lock go. What a leader that exited by itself left
   * behind is ended the same way and the step keeps the leader's own result (#853); a program meant to go on must start its own session.
   */
  spawnStep(cmd, args, opts, input, timeoutMs, combine) {
    return new Promise((resolve) => {
      let stdout = '', stderr = '', combined = '';
      let outcome = null;
      let leader = null;
      let exited = false;
      let settled = false;
      let deadline = 0;
      let killTimer = null;
      // Up before the step is, so a kill has only the moment between the spawn and the line after it to slip through.
      this.watcher ??= this.startWatcher();
      const child = spawn(cmd, args, { ...opts, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      if (child.pid) this.watchGroup(child.pid);
      this.child = child;
      // Every stream is tail-trimmed, a claude step's too: its readers want only the JSON result and the last lines, and an hour of stderr is unbounded.
      // `combined` is built only for the steps that read it (shell and `when:`).
      const keep = (s, chunk) => { const t = s + chunk; return t.length > 1_000_000 ? t.slice(-500_000) : t; };
      // Each stream decodes for itself: a read can end inside a character, and the other stream's text may come before its second half (#1008).
      child.stdout.setEncoding('utf8').on('data', (s) => { stdout = keep(stdout, s); if (combine) combined = keep(combined, s); });
      child.stderr.setEncoding('utf8').on('data', (s) => { stderr = keep(stderr, s); if (combine) combined = keep(combined, s); });
      child.stdin.on('error', () => { /* the child exited without reading its prompt */ });
      child.stdin.end(input ?? '');
      const groupAlive = () => child.pid !== undefined && alive(-child.pid);
      const end = (why) => {
        // A step whose leader already exited on its own keeps its result; only the wait for its pipes and its group was left.
        if (outcome || exited || leader) return;
        outcome = why;
        deadline = Date.now() + KILL_GRACE_MS;
        this.killGroup(child, 'SIGTERM');
        killTimer = setTimeout(() => this.killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
      };
      child.endStep = end;
      const timer = setTimeout(() => end('timeout'), Math.min(timeoutMs, MAX_TIMER_MS));
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        this.child = null;
        this.watchGroup(0);
        resolve({ ...leader, stdout, stderr, combined, outcome });
      };
      const settle = (code, signal) => {
        if (leader) return;
        leader = { code, signal };
        if (!outcome && groupAlive()) {
          deadline = Date.now() + KILL_GRACE_MS;
          this.killGroup(child, 'SIGTERM');
        }
        const poll = () => {
          if (!groupAlive()) return finish();
          if (Date.now() >= deadline) { this.killGroup(child, 'SIGKILL'); return finish(); }
          setTimeout(poll, GROUP_POLL_MS);
        };
        poll();
      };
      child.on('error', (e) => { stderr += `${e.message}\n`; if (combine) combined += `${e.message}\n`; settle(null, null); });
      // 'close' waits for every holder of the pipes; a backgrounded grandchild may hold them long after the child exits.
      child.on('exit', (code, signal) => {
        exited = true;
        clearTimeout(timer);
        if (outcome) settle(code, signal);
        else setTimeout(() => settle(code, signal), 1000).unref();
      });
      child.on('close', (code, signal) => settle(code, signal));
    });
  }

  killGroup(child, sig) {
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  }

  stop(signal) {
    if (!this.stopping) this.stopExit = SIGNAL_EXITS[signal];
    this.stopping = true;
    if (this.child) this.child.endStep('stopped');
  }
}

/** The step watcher: keep the last group id stdin named, and once stdin ends, end that group as the wrapper would — SIGTERM, the grace, SIGKILL. */
function watchSteps(graceMs) {
  let pgid = 0;
  let partial = '';
  let over = false;
  process.stdin.on('data', (chunk) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop();
    if (lines.length > 0) pgid = Number(lines.pop());
  });
  const onWrapperGone = () => {
    // 0 and 1 would signal this process's own group and every process there is.
    if (over || !Number.isInteger(pgid) || pgid <= 1) return;
    over = true;
    const signal = (sig) => { try { process.kill(-pgid, sig); } catch { /* gone */ } };
    const deadline = Date.now() + graceMs;
    signal('SIGTERM');
    const poll = () => {
      if (!alive(-pgid)) return;
      if (Date.now() >= deadline) { signal('SIGKILL'); return; }
      setTimeout(poll, GROUP_POLL_MS);
    };
    poll();
  };
  process.stdin.on('end', onWrapperGone);
  process.stdin.on('error', onWrapperGone);
}

function runWrapper() {
  const wrapper = new Wrapper(parseArgs(process.argv.slice(2)));
  for (const sig of Object.keys(SIGNAL_EXITS)) process.on(sig, () => wrapper.stop(sig));
  wrapper.run().then(
    (code) => process.exit(code),
    (e) => { process.stderr.write(`run-routine: ${e?.stack ?? e}\n`); wrapper.unlock(); process.exit(1); },
  );
}

if (process.argv[2]?.startsWith(WATCH_ARG)) watchSteps(Number(process.argv[2].slice(WATCH_ARG.length)));
else runWrapper();
