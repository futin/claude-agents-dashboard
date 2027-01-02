#!/usr/bin/env node
// git-sync — deterministic engine behind the git-sync skill. One subcommand per phase of
// the flow in references/design.md §4; each subcommand reads/writes plain JSON, is safe to
// re-run, and never destroys anything the survey didn't just prove safe. SKILL.md drives this
// file and owns the judgement calls (commit message, decision round, report prose); this file
// never talks to the user.
//
// Subcommands, in phase order (§4):
//   preflight    0  refuse mid-rebase/merge/cherry-pick/bisect, unmerged files, detached HEAD, no origin, no trunk
//   stage-scan   1  stage everything, stop on secrets/junk, else leave staged for the model to commit
//   sync         2  fetch --prune, checkout trunk, rebase it onto origin/<trunk>; on a dirty tree the fetch only (R59)
//   survey       3  read-only branch/stash/worktree classification (§5) plus check discovery (§9)
//   plan         4  turn the decision round's answers into plan.json (§7)
//   verify       5  install if needed, run discovered checks, write verify.json
//   push-trunk   6  push the trunk when verify is green (or unverified) for this exact SHA
//   apply        7  execute plan.json, re-proving each action first (§10)
//   report       8  render committed/trunk/deleted/kept/pushed/stashes/worktrees/warnings
//
// `finish <branch>` is no phase: it cleans up one merged branch, at any time, and leaves the state of a full run alone.
//
// `process.exitCode = main(...)` (never `process.exit`) so a caller that `import`s this module
// for its named exports — the test suite, later phases — never has the process pulled out from
// under it; the `import.meta.url` guard below means importing the module alone never runs the
// CLI, only executing it directly does.
//
// Node >= 22.12, zero dependencies: synchronous fs and spawnSync only, per the project's constraints.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const SUBCOMMANDS = [
  'preflight',
  'stage-scan',
  'sync',
  'survey',
  'plan',
  'verify',
  'push-trunk',
  'apply',
  'report',
  'finish',
]

// The subcommands that are a phase of a full run, in order: the ones with a state file.
const PHASES = SUBCOMMANDS.filter((name) => name !== 'finish')

export const USAGE = `Usage: git-sync <command> [--cwd <dir>] [--answers <file>|-] [--unattended] [--plan <file>] [--auto-merged] [--auto-clean] [--source github] [--no-questions]\n       git-sync finish <branch> [--cwd <dir>]\n\nCommands:\n  ${SUBCOMMANDS.join('\n  ')}\n`

// spawnSync kills a child whose captured stdout or stderr passes `maxBuffer` (1 MB by default) and reports ENOBUFS, so a staged diff, a staged name
// list or a check's log over 1 MB failed the run (#464). Every spawn that captures output passes this ceiling instead.
export const SPAWN_MAX_BUFFER = 256 * 1024 * 1024

const BOUNDED_RUN = fileURLToPath(new URL('./bounded-run.mjs', import.meta.url))

// How much longer the supervisor's own limit is than the engine's, so the engine's always fires first and its result is the one reported.
const BOUNDED_RUN_GRACE_MS = 5000

const boundedArgs = (what, cmd, args, timeoutMs) => [BOUNDED_RUN, String(process.pid), String(timeoutMs + BOUNDED_RUN_GRACE_MS), what, cmd, ...args]

// Runs `cmd` with a hard limit, under `bounded-run.mjs`: the one way this engine starts a detached child. Returns spawnSync's `result` and `timedOut`.
//
// `detached: true` makes the supervisor the leader of its own process group (POSIX), with the command and all it spawns inside. spawnSync's `timeout` kills
// only the supervisor, so a synchronous `process.kill(-pid)` right after sweeps the rest of a real `pnpm → node → jest` chain. The supervisor stays while
// anything still holds the command's output, so a backgrounded grandchild that keeps it open past the limit is a timeout too, never a green exit 0.
//
// The same group is why a signal to the engine's own group — a Ctrl-C, a routine's timeout, the dashboard's Stop — does not reach the command, and the
// `timeout` here dies with the engine. The supervisor covers that: it kills the group once the engine is gone (R46).
//
// `orderly` asks the group to end before it is killed: git removes its lock files on SIGTERM, and a lock it leaves behind fails every later call (R65).
function runBounded(what, cmd, args, timeoutMs, { orderly = false, ...opts }) {
  const result = spawnSync(process.execPath, boundedArgs(what, cmd, args, timeoutMs), {
    encoding: 'utf8',
    ...opts,
    maxBuffer: SPAWN_MAX_BUFFER,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    detached: true,
  })
  const timedOut = result.error?.code === 'ETIMEDOUT' || (result.signal === 'SIGKILL' && result.status === null)
  if (timedOut && result.pid) {
    if (orderly) endGroup(result.pid)
    signalGroup(result.pid, 'SIGKILL')
  }
  return { result, timedOut }
}

// False when nothing is left in the group to take the signal.
function signalGroup(pgid, signal) {
  try {
    return process.kill(-pgid, signal)
  } catch {
    return false
  }
}

// How long a group that was asked to end may take.
const ORDERLY_END_MS = 2000

function endGroup(pgid) {
  const deadline = performance.now() + ORDERLY_END_MS
  if (!signalGroup(pgid, 'SIGTERM')) return
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  while (performance.now() < deadline && signalGroup(pgid, 0)) Atomics.wait(sleeper, 0, 0, 20)
}

// R47, R55, R65: where a git call timed out on the network in this run, as the root it ran in and, for a partial clone, its common git directory. Each
// further call may take the full network timeout too, so a PR-head fetch, a push and a remote deletion are not started there any more, and a local call
// may not download.
const stalledNetwork = new Set()

// Root → the common git directory of a partial clone, or null for a full one. Asked once per root: in a full clone that is all R65 costs.
const partialClones = new Map()

// R65: git downloads what a partial clone lacks in the middle of any command that reads it, so there every local call is a network call. A clone is partial
// with `extensions.partialClone`, or a `remote.<name>.promisor` that git reads as true.
function partialCloneAt(root, env) {
  if (partialClones.has(root)) return partialClones.get(root)
  const ask = (...args) => {
    const { error, stdout } = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8', timeout: gitNetTimeoutMs(env) })
    return error ? null : stdout
  }
  const settings = ask('config', '-z', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$')
  // A git that did not run gave no answer, so nothing is remembered: the call that asked fails the same way and reports it.
  if (settings === null) return null
  const partial = settings
    .split('\0')
    .filter(Boolean)
    .some((entry) => {
      const [key, value = 'true'] = entry.split('\n')
      return key === 'extensions.partialclone' || /^(true|yes|on|0*[1-9]\d*)$/i.test(value)
    })
  const clone = partial ? path.resolve(root, (ask('rev-parse', '--git-common-dir') ?? '').trim()) : null
  partialClones.set(root, clone)
  return clone
}

// The commands that may run a second time when the first try lacked a blob: they change neither the tree nor a ref. The limit costs two node processes per
// call, which made a survey of 20 branches take 12 s in place of half a second.
const READ_ONLY = new Set(['cat-file', 'cherry', 'commit-tree', 'config', 'diff', 'diff-tree', 'for-each-ref', 'log', 'ls-files', 'ls-tree', 'merge-base',
  'rev-list', 'rev-parse', 'show-ref', 'status', 'symbolic-ref'])

// The subcommand in `args`, which may start with git's own options.
function commandOf(args) {
  let i = 0
  while (args[i]?.startsWith('-')) i += args[i] === '-c' ? 2 : 1
  return args[i]
}

// Every git invocation goes through here so the whole engine shares one hardening pass:
// `-C <root>` instead of relying on process.cwd, colour and quoting forced off so stdout stays
// script-safe no matter the user's own config (a hostile `color.ui=always` must not leak escape
// codes into JSON we parse downstream), no signature check in a log (R67: `log.showSignature=true` prints the verifier's lines on stdout before each signed
// commit, `stash list` and `reflog show` included, and each would be read as a commit), and a child env that never opens a prompt, an editor, or
// an auto-continuing merge. `opts.env` layers on top of `process.env` rather than replacing it —
// production callers omit it and get the real environment; the test suite passes a fully
// sandboxed env to run this exact function inside a disposable world. `GIT_EXTERNAL_DIFF` is
// deleted after the merge (never just omitted from `opts.env`) because omission alone would still
// let it leak in from an inherited `process.env` — this is defense in depth for every diff any
// current or future phase reads, on top of the `--no-ext-diff` the scan's own diff calls also pass.
// `opts.input` is text for the child's stdin. `opts.encoding: 'latin1'` reads stdout one character per byte, for file content that may not be UTF-8.
export function git(root, args, opts = {}) {
  const env = {
    ...process.env,
    ...opts.env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
  }
  delete env.GIT_EXTERNAL_DIFF
  const argv = ['-C', root, '-c', 'color.ui=never', '-c', 'core.quotepath=off', '-c', 'log.showSignature=false', ...args]
  // `opts.timeoutMs` is for the calls that talk to the network (gitNetTimeoutMs): GIT_TERMINAL_PROMPT stops a prompt, not a stalled transport. Under
  // `runBounded` an `ssh` or `git-remote-https` grandchild dies with git. `timedOut` is set on that one failure only.
  //
  // Any other call gets the same limit in a partial clone (R65), except where no transport is allowed, so that it cannot hang: once one has timed out, when git
  // then fails on a missing blob at once, and on the first try of a command that only reads.
  const clone = opts.timeoutMs > 0 ? null : partialCloneAt(root, env)
  const stalled = clone !== null && (stalledNetwork.has(root) || stalledNetwork.has(clone))
  const offline = stalled || (clone !== null && !opts.download && READ_ONLY.has(commandOf(args)))
  if (offline) env.GIT_ALLOW_PROTOCOL = ''
  const timeoutMs = clone === null || offline ? opts.timeoutMs : gitNetTimeoutMs(opts.env)
  let result
  if (timeoutMs > 0) {
    const bounded = runBounded('git', 'git', argv, timeoutMs, { env, input: opts.input, encoding: opts.encoding ?? 'utf8', orderly: clone !== null })
    // More output than SPAWN_MAX_BUFFER ends in a SIGKILL too, and is no timeout.
    if (bounded.timedOut && bounded.result.error?.code !== 'ENOBUFS') {
      if (clone !== null) stalledNetwork.add(root).add(clone)
      return { status: 1, stdout: '', stderr: `git ${args.join(' ')}: timed out after ${timeoutMs} ms`, timedOut: true }
    }
    result = bounded.result
  } else {
    result = spawnSync('git', argv, { env, encoding: opts.encoding ?? 'utf8', maxBuffer: SPAWN_MAX_BUFFER, input: opts.input })
  }
  if (offline && !stalled && /transport '.*' not allowed/.test(result.stderr ?? '')) return git(root, args, { ...opts, download: true })
  // spawnSync sets `.error` (and leaves `.status` null) when the binary itself can't be
  // launched at all. Folding that into a synthetic failure keeps this function's contract —
  // never throws, always returns {status, stdout, stderr} — true for every caller.
  if (result.error) return { status: 1, stdout: '', stderr: String(result.error) }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

// The bound on a git call that talks to the network (fetch, push, any call in a partial clone): 5 minutes, longer than any healthy fetch or push and
// shorter than a routine's own timeout. `GIT_SYNC_GIT_NET_TIMEOUT_MS` is a test hook, like `GIT_SYNC_CHECK_TIMEOUT_MS`: the sandboxed env first, then
// `process.env` (the CLI path).
const DEFAULT_GIT_NET_TIMEOUT_MS = 300_000

export function gitNetTimeoutMs(env) {
  const raw = env?.GIT_SYNC_GIT_NET_TIMEOUT_MS ?? process.env.GIT_SYNC_GIT_NET_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GIT_NET_TIMEOUT_MS
}

export class GitError extends Error {
  constructor(args, stderr) {
    super(`git ${args.join(' ')} failed: ${stderr.trim()}`)
    this.name = 'GitError'
    this.args = args
    this.stderr = stderr
  }
}

// Sugar for the common case: a caller that treats failure as a bug rather than a decision point,
// and wants stdout already trimmed instead of re-trimming it at every call site.
export function gitOk(root, args, opts = {}) {
  const result = git(root, args, opts)
  if (result.status !== 0) throw new GitError(args, result.stderr)
  return result.stdout.trim()
}

// `gitOk` without the trim, for every `-z` read: a path may begin with whitespace, and trimming strips it from the first record (#766).
export function gitRaw(root, args, opts = {}) {
  const result = git(root, args, opts)
  if (result.status !== 0) throw new GitError(args, result.stderr)
  return result.stdout
}

// Thrown by any phase that needs to stop the whole run; `main` is the only catcher, turning it
// into the `ok:false` envelope instead of a stack trace. Any other error is `main`'s too (R51). `detail` is free-form context for the
// eventual report — a cwd, a branch name, a git stderr tail — whatever explains the stop.
export class Stop extends Error {
  constructor(stop, detail) {
    super(stop)
    this.name = 'Stop'
    this.stop = stop
    this.detail = detail
  }
}

// Resolves where we are, once, so every later phase works from the same coordinates whether
// invoked from the repo root, a subdirectory, or a linked worktree. `--git-common-dir` is
// documented to print relative to the working directory on a plain (non-worktree) repo, so it's
// resolved against `root` rather than trusted as already absolute; `--absolute-git-dir` already
// is one.
export function context(cwd, opts = {}) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], opts)
  if (top.status !== 0) throw new Stop('not-a-repo', { cwd, stderr: top.stderr.trim() })
  const root = top.stdout.trim()

  const gitDir = gitOk(root, ['rev-parse', '--absolute-git-dir'], opts)
  const commonDirRaw = gitOk(root, ['rev-parse', '--git-common-dir'], opts)
  const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(root, commonDirRaw)

  return {
    root,
    gitDir,
    commonDir,
    stateDir: path.join(commonDir, 'git-sync'),
    linked: gitDir !== commonDir,
    // R8: carried so every later function that only has a ctx (not the original opts) can still
    // pass `{ env: ctx.env }` to its own git/gitOk calls — the test suite's sandboxed env in
    // particular must never fall back to the real process env partway through a call chain.
    env: opts.env,
  }
}

// R28: a state file that exists but fails to parse (a process killed mid-`writeState`, a disk-full write) is a stop, not a stack trace — every
// caller either wants a Stop it can let propagate as its own `ok:false` envelope (`apply` reading a corrupt `plan.json`, say) or, in `report`'s
// case, a `bad-state` it can catch per file and downgrade to a warning, since `report`'s whole job is to survive exactly this kind of damage.
export function readState(ctx, name) {
  const file = path.join(ctx.stateDir, `${name}.json`)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Stop('bad-state', { file, error: err.message })
  }
}

export function writeState(ctx, name, obj) {
  fs.mkdirSync(ctx.stateDir, { recursive: true })
  const file = path.join(ctx.stateDir, `${name}.json`)
  // Renamed into place: `verify` and `apply` write theirs many times over a run (R55, R56), and a kill halfway through a write would lose what was already
  // saved. The pid keeps two runs that share this directory off each other's copy; one that a kill leaves behind goes with the next preflight's reset.
  const next = `${file}.${process.pid}.tmp`
  fs.writeFileSync(next, `${JSON.stringify(obj, null, 2)}\n`)
  fs.renameSync(next, file)
}

// A state write that must not be the reason a phase ends: the state an engine failure leaves behind (R51), where the caller is about to rethrow the error
// that matters more than the record of it, and the progress `verify` and `apply` save as they go (R55, R56), where the work itself goes on. A write that
// fails (a full disk, say) is dropped. True when the state is on disk.
function trySaveState(ctx, name, obj) {
  try {
    writeState(ctx, name, obj)
    return true
  } catch {
    return false
  }
}

// Reads `key` from git config (repo-local overriding global, git's own precedence), returning
// `null` when it isn't set at all rather than throwing — an unset key is a normal, expected case
// here, not the bug `gitOk` exists to catch.
function stringConfig(ctx, key) {
  const result = git(ctx.root, ['config', key], { env: ctx.env })
  return result.status === 0 ? result.stdout.trim() : null
}

// Same shape as stringConfig, normalised through git's own bool parser (`--type=bool`) so any of
// git's accepted spellings (true/false/yes/no/on/off/1/0) read back as an actual boolean. `invalid`
// distinguishes "unset" (git config exits non-zero because the key doesn't exist — the normal,
// silent case) from "set to something git's bool parser rejects" (a typo the caller should warn
// about) — `--type=bool` alone can't tell those apart, since both exit non-zero.
function boolConfig(ctx, key) {
  if (stringConfig(ctx, key) === null) return { value: null, invalid: false }
  const result = git(ctx.root, ['config', '--type=bool', key], { env: ctx.env })
  if (result.status === 0) return { value: result.stdout.trim() === 'true', invalid: false }
  return { value: null, invalid: true }
}

// #946: git's own short names (`--short`, `%(upstream:short)`) depend on the repo's tags: beside a tag `v2` the branch reads `heads/v2`, which no ref lookup
// here finds. So git is asked for the full ref, and the prefix is cut here.
function shortRef(ref) {
  return ref.replace(/^refs\/(?:heads|remotes)\//, '')
}

// The checked-out branch of `ctx.root`, or `null` when HEAD is detached.
function headBranch(ctx) {
  const head = git(ctx.root, ['symbolic-ref', '-q', 'HEAD'], { env: ctx.env })
  return head.status === 0 ? shortRef(head.stdout.trim()) : null
}

function refExists(ctx, ref) {
  return git(ctx.root, ['show-ref', '--verify', '--quiet', ref], { env: ctx.env }).status === 0
}

// The branch `origin/HEAD` names, whether or not `origin/<branch>` exists, or `null` when it is unset or points outside `refs/remotes/origin/`.
function originHeadBranch(ctx) {
  const symbolic = git(ctx.root, ['symbolic-ref', 'refs/remotes/origin/HEAD'], { env: ctx.env })
  if (symbolic.status !== 0) return null
  // The whole name after the prefix, never the last segment: a trunk may be `release/x`.
  const ref = symbolic.stdout.trim() // refs/remotes/origin/<branch>
  const prefix = 'refs/remotes/origin/'
  return ref.startsWith(prefix) && ref.length > prefix.length ? ref.slice(prefix.length) : null
}

// §6: the branch `origin/HEAD` points at, else `main`, else `master` — checking each candidate's
// remote-tracking ref before its local one, since a fresh clone always has the former and a
// pre-existing local repo being pointed at may only have the latter. Throws `no-trunk` rather
// than returning a sentinel so every caller gets the refusal for free instead of re-checking.
export function trunkOf(ctx) {
  const named = originHeadBranch(ctx)
  if (named !== null) return named
  for (const name of ['main', 'master']) {
    if (refExists(ctx, `refs/remotes/origin/${name}`) || refExists(ctx, `refs/heads/${name}`)) return name
  }
  throw new Stop('no-trunk', { root: ctx.root })
}

// §6: host of the **raw** `remote.origin.url` — never `git remote get-url`, which expands
// `insteadOf` and would report the rewritten transport instead of what the user actually
// configured. Handles both `git@host:path` (scp-style, no scheme) and any URL-style remote
// (`https://host/...`, `ssh://user@host/...`).
export function remoteKindOf(ctx) {
  const url = stringConfig(ctx, 'remote.origin.url') ?? ''
  const scp = /^[^/]+@([^:/]+):/.exec(url)
  let host = ''
  if (scp) {
    host = scp[1]
  } else {
    try {
      host = new URL(url).hostname
    } catch {
      host = ''
    }
  }
  return host === 'github.com' ? 'github' : 'other'
}

// `owner/repo` from the raw `remote.origin.url` when it names github.com (https or scp form, trailing `.git` and `/` stripped), else `null` — the
// path `gh api` needs. Reads the raw URL for the same reason `remoteKindOf` does.
export function githubSlugOf(ctx) {
  const url = stringConfig(ctx, 'remote.origin.url') ?? ''
  const scp = /^[^/]+@([^:/]+):(.*)$/.exec(url)
  let host = ''
  let slugPath = ''
  if (scp) {
    host = scp[1]
    slugPath = scp[2]
  } else {
    try {
      const parsed = new URL(url)
      host = parsed.hostname
      slugPath = parsed.pathname
    } catch {
      return null
    }
  }
  if (host !== 'github.com') return null
  const parts = slugPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/')
  return parts.length === 2 && parts.every(Boolean) ? parts.join('/') : null
}

// §6: the three per-machine local-config overrides, plus any warning their values earn. staleDays
// falls back to 30 both when unset (silently — that's just the documented default) and when set
// to something that isn't a positive integer (with a warning, since that's a typo the user should
// hear about). `push` mirrors that: unset is silent, an unparseable value falls back to `null`
// (i.e. treated as unset for `pushAllowed`) plus the matching warning.
//
// `disposable` (R72) lists the ignored paths, from the repo root, that may go with a removed worktree: one `git config --add` per path. An entry that does not
// name a path inside the repo is dropped with a warning.
export function configOf(ctx) {
  const warnings = []
  // One read for every setting: this runs in each phase, and `-z` prints `<key, lower case>\n<value>`, a repeated key once per value.
  const listed = git(ctx.root, ['config', '-z', '--get-regexp', '^git-sync\\.'], { env: ctx.env })
  const entries = (listed.status === 0 ? listed.stdout.split('\0').filter(Boolean) : []).map((entry) => {
    const at = entry.indexOf('\n')
    return at < 0 ? [entry, ''] : [entry.slice(0, at), entry.slice(at + 1).trim()]
  })
  const valuesOf = (key) => entries.filter(([name]) => name === key).map(([, value]) => value)
  const pushResult = valuesOf('git-sync.push').length > 0 ? boolConfig(ctx, 'git-sync.push') : { value: null, invalid: false }
  if (pushResult.invalid) warnings.push('git-sync.push is not a boolean')
  const push = pushResult.value
  const checks = valuesOf('git-sync.checks').at(-1) ?? null
  const staleRaw = valuesOf('git-sync.staledays').at(-1) ?? null
  let staleDays = 30
  if (staleRaw !== null) {
    const n = Number(staleRaw)
    if (Number.isInteger(n) && n > 0) staleDays = n
    else warnings.push('git-sync.staleDays is not a positive integer')
  }
  const disposable = []
  for (const value of valuesOf('git-sync.disposable')) {
    const wanted = value.replace(/^\.\//, '').replace(/\/+$/, '')
    const inside = !wanted.split('/').some((segment) => ['', '.', '..', '.git'].includes(segment))
    if (inside) disposable.push(wanted)
    else warnings.push(`git-sync.disposable is not a path inside the repo: ${value}`)
  }
  return { push, checks, staleDays, disposable, warnings }
}

// The shared Repo shape every later subcommand builds on: a Ctx plus trunk/remote-kind/push
// rules, resolved fresh from `cwd` each time rather than threaded through as a long-lived object,
// so a subcommand that runs after a sync (which can move the trunk) never works from stale data.
// Never writes state — only `preflight`'s own payload does that, since this is a read.
export function repo(cwd, opts = {}) {
  return repoOf(context(cwd, opts))
}

function repoOf(ctx) {
  if (stringConfig(ctx, 'remote.origin.url') === null) throw new Stop('no-origin', { root: ctx.root })
  const trunk = trunkOf(ctx)
  const remoteKind = remoteKindOf(ctx)
  const { push, checks, staleDays, disposable, warnings } = configOf(ctx)
  const pushAllowed = remoteKind === 'github' && push !== false
  return {
    ...ctx,
    trunk,
    remoteKind,
    pushAllowed,
    downgraded: !pushAllowed,
    config: { push, checks, staleDays, disposable },
    warnings,
  }
}

// The gitDir directories that exist only while a rebase is in progress, one per backend.
const REBASE_DIRS = ['rebase-merge', 'rebase-apply']

// gitDir markers of an operation left mid-flight. R5: bisect is either of BISECT_LOG/BISECT_START
// (the brief only names the former; a `bisect start` with no bad/good yet has only the latter).
const IN_PROGRESS_MARKERS = [...REBASE_DIRS, 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'BISECT_START']

// A previous run's files never survive into this one — a stale plan.json or verify.json read by
// this run's later phases would be silently wrong. `deleted.log` (the running record of what past
// runs actually deleted) and `last-report.md` (what the last report said) are history, not run
// state, and `install-pending` (R53) is what an earlier run still owes this one, so they're the
// three names this sweep leaves alone.
const INSTALL_PENDING = 'install-pending'
const KEEP_ACROSS_RESET = new Set(['deleted.log', 'last-report.md', INSTALL_PENDING])

function resetStateDir(ctx) {
  if (!fs.existsSync(ctx.stateDir)) return
  for (const name of fs.readdirSync(ctx.stateDir)) {
    if (KEEP_ACROSS_RESET.has(name)) continue
    fs.rmSync(path.join(ctx.stateDir, name), { recursive: true, force: true })
  }
}

// R84: refuses an index with unresolved conflicts. Git keeps those only as entries with a stage above 0, which `git add -A` replaces with the file as it is
// on disk, conflict markers included, and a `stash pop`, `merge --squash` or `checkout -m` leaves nothing else that says so. Each record is
// `<mode> <id> <stage>` TAB `<path>` NUL, up to three for one path.
function refuseUnmerged(ctx) {
  const records = gitRaw(ctx.root, ['ls-files', '--unmerged', '-z'], { env: ctx.env }).split('\0').filter(Boolean)
  const files = [...new Set(records.map((record) => record.slice(record.indexOf('\t') + 1)))]
  if (files.length === 0) return
  const more = files.length - MAX_LISTED_HITS
  throw new Stop('unmerged-files', { files: files.slice(0, MAX_LISTED_HITS), ...(more > 0 ? { more } : {}) })
}

// Phase 0 (§4, §6). Refusals run in exactly this order — linked-worktree first because checking
// out the trunk there later would fail against the main tree that already holds it; the two that
// `repo()` folds together (no-origin, no-trunk) come last since they're what every later phase
// also needs resolved, and `trunk-held` needs the trunk they resolve. R9: every refusal must run — and pass — before anything is mutated. A linked
// worktree shares `commonDir` (and so `stateDir`) with its main tree, so clearing state before this
// check would let a run invoked from the wrong place wipe the main tree's in-flight survey/plan/
// verify state and only then refuse; the reset moves below every check so a refused run never
// touches disk.
function preflight(ctx) {
  if (ctx.linked) throw new Stop('linked-worktree', { root: ctx.root })

  const marker = IN_PROGRESS_MARKERS.find((name) => fs.existsSync(path.join(ctx.gitDir, name)))
  if (marker) throw new Stop('in-progress-operation', { root: ctx.root, marker })
  // After the marker: a merge or rebase in conflict has unmerged files too, and its own stop says more.
  refuseUnmerged(ctx)

  const startBranch = headBranch(ctx)
  if (startBranch === null) throw new Stop('detached-head', { root: ctx.root })

  const r = repo(ctx.root, { env: ctx.env }) // throws no-origin / no-trunk

  // #931: git never checks a branch out in two trees, so `sync` could not reach this trunk, and would only find out after phase 1 had committed.
  if (startBranch !== r.trunk) {
    const holder = listWorktrees(r, { dirty: false }).find((wt) => wt.branch === r.trunk)
    if (holder) throw new Stop('trunk-held', { path: holder.path, trunk: r.trunk, prunable: holder.prunable })
  }

  resetStateDir(ctx)

  const startHead = gitOk(ctx.root, ['rev-parse', 'HEAD'], { env: ctx.env })
  const dirty = gitOk(ctx.root, ['status', '--porcelain'], { env: ctx.env }) !== ''

  return {
    root: r.root,
    // R31: SKILL.md reads the path from this payload, never deriving it: it sits under the git common dir, which is not `<root>/.git` for a
    // submodule or any other `.git`-file layout. The model never writes a file here (R41): Claude Code guards `.git/`.
    stateDir: ctx.stateDir,
    trunk: r.trunk,
    remoteKind: r.remoteKind,
    pushAllowed: r.pushAllowed,
    downgraded: r.downgraded,
    startBranch,
    startHead,
    dirty,
    config: r.config,
    warnings: r.warnings,
  }
}

// §8: secret- and junk-shaped basenames, checked against the staged path itself rather than its
// content. `.env.example`/`.env.sample` are the one carve-out — they're conventionally committed
// as templates, never real secrets — so they're excluded before the general `.env`/`.env.*` test
// runs rather than folded into it.
const SECRET_PATH_EXEMPT = new Set(['.env.example', '.env.sample'])

function isSecretPath(p) {
  const base = path.basename(p)
  if (SECRET_PATH_EXEMPT.has(base)) return false
  if (base === '.env' || base.startsWith('.env.')) return true
  if (/\.(pem|key)$/.test(base)) return true
  if (/^id_(rsa|ed25519)/.test(base)) return true
  return false
}

// §8: junk lives by directory segment (anywhere in the path, not just as its parent), except
// `.DS_Store`, which is junk by basename alone — Finder drops one in every directory it touches.
const JUNK_DIR_SEGMENTS = new Set(['node_modules', '.venv', 'venv', '__pycache__'])

function isJunkPath(p) {
  const segments = p.split('/')
  if (segments[segments.length - 1] === '.DS_Store') return true
  return segments.some((segment) => JUNK_DIR_SEGMENTS.has(segment))
}

// The junk directory `p` lies in, up to and including the junk segment itself, or null when what is junk is the entry's own name: a `.DS_Store`, or a file or
// symlink called `node_modules`.
function junkDirOf(p) {
  const segments = p.split('/')
  const i = segments.findIndex((segment) => JUNK_DIR_SEGMENTS.has(segment))
  return i === -1 || i === segments.length - 1 ? null : `${segments.slice(0, i + 1).join('/')}/`
}

// §8's content-shaped reasons. Each pattern is checked against one added line at a time (never
// the whole diff), so a match can never span the `+` prefix or a line boundary. The fragments
// below (`AKIA`, `gh[pousr]_`, `sk-ant-`) are detection prefixes, not secrets themselves — only a
// *test* planting a matching token has to build it at runtime (R10); the patterns that recognise
// one are the guard's whole job and have to be literal to work at all.
const CONTENT_RULES = [
  { reason: 'secret-content:private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { reason: 'secret-content:aws', pattern: /AKIA[0-9A-Z]{16}/ },
  { reason: 'secret-content:github', pattern: /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/ },
  { reason: 'secret-content:anthropic', pattern: /sk-ant-[A-Za-z0-9_-]{20,}/ },
]

// One 10 MiB blob is the line design.md §8 draws between "large file" and "too large".
const TOO_LARGE_BYTES = 10 * 1024 * 1024

// The rule table scanStaged walks, one entry per reason, kept as data so the reasons a hit can carry are all visible in one place rather than scattered
// across scanStaged's branches. The order is the order of the work: a path an earlier kind refused is not looked at by a later one.
export const SCAN_RULES = [
  { reason: 'secret-path', kind: 'path', test: isSecretPath },
  { reason: 'junk-path', kind: 'path', test: isJunkPath },
  { reason: 'too-large', kind: 'size', test: (bytes) => bytes > TOO_LARGE_BYTES },
  ...CONTENT_RULES.map(({ reason, pattern }) => ({ reason, kind: 'content', test: (lines) => lines.some((line) => pattern.test(line)) })),
]

function reasonsFor(kind, value) {
  return SCAN_RULES.filter((rule) => rule.kind === kind && rule.test(value)).map((rule) => rule.reason)
}

// Every diff this guard reads goes through here, never through `git`/`gitOk` directly: a hostile
// `diff.external` (or `GIT_EXTERNAL_DIFF`) replaces the whole diff body with an external tool's own
// output, and a `textconv` filter can rewrite a blob's content before git even diffs it — either
// one would make the content rules go silently blind. `--no-ext-diff --no-textconv` close both
// regardless of whether the setting came from repo config or an inherited env var; `git()` also
// strips `GIT_EXTERNAL_DIFF` itself for defense in depth, so this belt-and-braces here even if that
// changes later. `--no-color` and explicit prefixes are cheap insurance against `color.ui=always`
// and `diff.noprefix` leaking into anything this function's callers still read as text. `global`
// holds git's own options, the ones that go before the subcommand. `--ignore-submodules=none` and `--submodule=short` do the same for the submodule
// settings: `diff.ignoreSubmodules=all` hides a staged submodule from every listing, and `diff.submodule=log` prints it without a `diff --git` header.
function scanDiff(ctx, args, { raw = false, global = [] } = {}) {
  const env = { ...ctx.env }
  delete env.GIT_EXTERNAL_DIFF
  return (raw ? gitRaw : gitOk)(
    ctx.root,
    [
      ...global,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--ignore-submodules=none',
      '--submodule=short',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      ...args,
    ],
    { env },
  )
}

// Every staged path, deletions included: what the payload reports, not what is scanned (`stagedBlobs`).
// `-z`-terminated so a path holding a literal newline (git would otherwise quote it) can never be
// mis-split; empty stdout (nothing staged) must become `[]`, not `['']`, after the split.
function stagedNames(ctx) {
  const raw = scanDiff(ctx, ['--cached', '--name-only', '-z'], { raw: true })
  return raw === '' ? [] : raw.split('\0').filter(Boolean)
}

// What the scan judges: every staged path that brings content, with the blob ids of its new and its committed version, null where that side has no blob (a
// new file's old side, a submodule's commit). `d` leaves deletions out, since they add nothing to a commit; `--no-renames` lists a rename under its new
// name as a plain new path. Each record is `:<old mode> <new mode> <old id> <new id> <status>` NUL `<path>` NUL. `headers` is how many `diff --git`
// headers the path's diff has: git prints a change of type (a file that became a symlink) as a removal and an addition.
function stagedBlobs(ctx) {
  const raw = scanDiff(ctx, ['--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=d'], { raw: true })
  const fields = raw.split('\0')
  const blobs = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldId, newId, status] = fields[i].slice(1).split(' ')
    const blobId = (mode, id) => (mode === '000000' || mode === '160000' ? null : id)
    blobs.push({ path: fields[i + 1], oldId: blobId(oldMode, oldId), newId: blobId(newMode, newId), headers: status === 'T' ? 2 : 1 })
  }
  return blobs
}

// The size of each of `ids` that is a blob in the object store, from one `cat-file` call; any other id is missing from the map.
function sizesOfBlobs(ctx, ids) {
  const sizes = new Map()
  if (ids.length === 0) return sizes
  const out = gitOk(ctx.root, ['cat-file', '--batch-check'], { env: ctx.env, input: ids.join('\n') + '\n' })
  for (const line of out.split('\n')) {
    const [id, type, size] = line.split(' ')
    if (type === 'blob') sizes.set(id, Number(size))
  }
  return sizes
}

// The sizes the scan judges by. Staged blobs, never the working-tree files (§8), so a filter or a working-tree-only edit can never
// change the verdict. A null id is 0 bytes. A blob git cannot find throws: its size is unknown, and the content read would not fail on it, because git diff
// reads an unchanged working-tree file in its place.
function blobSizes(ctx, ids) {
  const wanted = [...new Set(ids)].filter((id) => id !== null)
  const sizes = sizesOfBlobs(ctx, wanted)
  const missing = wanted.find((id) => !sizes.has(id))
  if (missing) throw new Error(`blob ${missing} is staged or committed but cannot be read from the object store`)
  return sizes.set(null, 0)
}

// Every added line staged for `files`, in one list: the caller knows which paths it asked for, and no path is ever parsed out of a diff header, where
// `diff.noprefix` or a control character in a filename could desync a match from its file. `--literal-pathspecs` because these are paths, not patterns:
// a leading `:` would otherwise be pathspec magic and the file would go unread. `--no-renames` because paths read together could be paired up, and a copy
// (`diff.renames=copies`) prints only its differences. `-U0` means every remaining `+` line is content, not context. `--text` because git prints no
// lines for a file it calls binary, by a NUL byte or by an attribute (`*.sql -diff`), and a token in one would pass unread (#850); it is not in
// `scanDiff`'s own flags, since the `--stat` the commit message is written from must keep saying `Bin`. A content line that itself begins `++`
// is skipped along with the real `+++ b/<path>` header line, a known, accepted edge case.
//
// A path that matches nothing would leave its file unread and look clean, so the headers are counted and a shortfall throws. A name that is not valid UTF-8
// does that: it was decoded to U+FFFD and cannot be passed back. `core.precomposeunicode` would do it on macOS to a decomposed name, by recomposing the
// argument, so it is off here. `--diff-filter=d` keeps the count exact: a file that replaced a directory also matches the deletions under that directory.
function stagedAddedLines(ctx, files) {
  const paths = files.map((file) => file.path)
  const lines = scanDiff(ctx, ['--cached', '--text', '-U0', '--no-renames', '--diff-filter=d', '--', ...paths], {
    global: ['-c', 'core.precomposeunicode=false', '--literal-pathspecs'],
  }).split('\n')
  const expected = files.reduce((sum, file) => sum + file.headers, 0)
  const shown = lines.filter((line) => line.startsWith('diff --git ')).length
  if (shown !== expected) {
    const undecodable = paths.filter((p) => p.includes('\uFFFD'))
    const why = undecodable.length > 0 ? `; not valid UTF-8: ${undecodable.join(', ')}` : ''
    throw new Error(`the content read returned ${shown} of ${expected} staged diffs, so a file would go unscanned${why}`)
  }
  return lines
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
}

// The bounds of one content read: its paths fit an argv, and its diff fits SPAWN_MAX_BUFFER.
const CONTENT_BATCH = { paths: 500, bytes: 32 * 1024 * 1024, pathBytes: 128 * 1024 }

// Splits `[{ path, bytes, headers }]` into runs within CONTENT_BATCH, in order; a file over a bound on its own still gets a batch.
function contentBatches(files) {
  const batches = []
  let room = null
  for (const file of files) {
    const pathBytes = Buffer.byteLength(file.path) + 1
    if (!room || room.paths < 1 || room.bytes < file.bytes || room.pathBytes < pathBytes) {
      batches.push([])
      room = { ...CONTENT_BATCH }
    }
    batches.at(-1).push(file)
    room.paths -= 1
    room.bytes -= file.bytes
    room.pathBytes -= pathBytes
  }
  return batches
}

// §8's guard proper: every staged path that brings content against SCAN_RULES, one `{ path, reason }` per rule that matches, in the order of the staged
// paths. Names and sizes take one git call each and contents one per batch, never one per path (#858): a large untracked directory took minutes. Only a
// batch that matches a content rule is read again path by path, to name the file. Every commit the engine makes goes through here first:
// `stageScan` for the user's tree, `stashBranch` for a stash (R45).
export function scanStaged(ctx) {
  const blobs = stagedBlobs(ctx)
  const reasons = new Map(blobs.map((blob) => [blob.path, reasonsFor('path', blob.path)]))
  const passed = (blob) => reasons.get(blob.path).length === 0

  const measured = blobs.filter(passed)
  const sizes = blobSizes(ctx, measured.flatMap((blob) => [blob.newId, blob.oldId]))
  for (const blob of measured) reasons.set(blob.path, reasonsFor('size', sizes.get(blob.newId)))

  // The committed version counts too: the diff prints the lines it loses.
  const readable = measured.filter(passed).map((blob) => ({ ...blob, bytes: sizes.get(blob.newId) + sizes.get(blob.oldId) }))
  for (const batch of contentBatches(readable)) {
    const found = reasonsFor('content', stagedAddedLines(ctx, batch))
    if (found.length === 0) continue
    if (batch.length === 1) reasons.set(batch[0].path, found)
    else for (const file of batch) reasons.set(file.path, reasonsFor('content', stagedAddedLines(ctx, [file])))
  }

  return [...reasons].flatMap(([p, list]) => list.map((reason) => ({ path: p, reason })))
}

// R57: the refusal's `detail`, which the model reads whole. Everything in one junk directory is one entry that counts its files, since a forgotten
// `node_modules/` was a hit per file, and the list stops at a fixed length with `more` counting the entries left out. Secrets come first, so the cap can only
// hide one behind other secrets.
const MAX_LISTED_HITS = 50
function boundedHits(hits) {
  const junkDirs = new Map()
  const entries = []
  for (const hit of hits) {
    const dir = hit.reason === 'junk-path' ? junkDirOf(hit.path) : null
    if (dir !== null && junkDirs.has(dir)) {
      junkDirs.get(dir).files += 1
      continue
    }
    const entry = dir === null ? hit : { path: dir, reason: hit.reason, files: 1 }
    if (dir !== null) junkDirs.set(dir, entry)
    entries.push(entry)
  }
  const isSecret = (entry) => entry.reason.startsWith('secret')
  const ordered = [...entries.filter(isSecret), ...entries.filter((entry) => !isSecret(entry))]
  const more = ordered.length - MAX_LISTED_HITS
  return { hits: ordered.slice(0, MAX_LISTED_HITS), ...(more > 0 ? { more } : {}) }
}

// The attributes that let a file enter the repo at any size: a filter's output (Git LFS), another encoding, a collapsed `$Id$`.
const SIZE_ATTRIBUTES = ['filter', 'working-tree-encoding', 'ident']

// Those of `paths` with none of SIZE_ATTRIBUTES. The one conversion left is CRLF to LF, which at most halves a file.
function storedAsTheyAre(scan, paths) {
  if (paths.length === 0) return []
  const out = gitRaw(scan.root, ['check-attr', '-z', '--stdin', ...SIZE_ATTRIBUTES], { env: scan.env, input: paths.join('\0') + '\0' })
  const fields = out.split('\0')
  const converted = new Set()
  for (let i = 0; i + 2 < fields.length; i += 3) if (!['unspecified', 'unset'].includes(fields[i + 2])) converted.add(fields[i])
  return paths.filter((p) => !converted.has(p))
}

const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// R64: what `add -A` would only compress to have it refused, as the paths to leave out of the add and the hits they get, those the scan of the staged
// blobs would give. Two kinds: a junk directory with nothing tracked in it, and a file too large whatever git does to it on the way in. Every path here has a
// hit, so nothing is left out of a scan that ends clean. In doubt a path goes through the add: a name that is not valid UTF-8 cannot be passed back, a
// nested repository (`dir/`) is one entry to git, and a directory with a tracked file needs git to say which of its files changed.
function judgeBeforeAdd(scan) {
  const list = (...args) => gitRaw(scan.root, ['ls-files', '-z', ...args], { env: scan.env }).split('\0').filter(Boolean)
  const candidates = [...new Set(list('--others', '--modified', '--exclude-standard'))]
  const addOnly = (p) => p.endsWith('/') || p.includes('\uFFFD')

  const junk = Map.groupBy(candidates.filter((p) => junkDirOf(p) !== null), junkDirOf)
  // `--modified` lists deleted files too, also one whose directory is a file now.
  const sizeOnDisk = (p) => {
    try {
      const stat = fs.lstatSync(path.join(scan.root, p))
      return stat.isFile() ? stat.size : 0
    } catch {
      return 0
    }
  }
  const least = new Map(candidates.filter((p) => !addOnly(p) && !junk.has(junkDirOf(p))).map((p) => [p, sizeOnDisk(p) / 2]))
  let large = storedAsTheyAre(scan, [...least.keys()].filter((p) => least.get(p) > TOO_LARGE_BYTES))
  if (junk.size === 0 && large.length === 0) return { paths: [], hits: [] }

  // An unborn HEAD has no tree and counts as an empty one.
  const born = git(scan.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { env: scan.env }).status === 0
  const head = born ? treeEntries(scan, 'HEAD') : new Map()
  const tracked = new Set([...head.keys(), ...(junk.size > 0 ? list('--cached') : [])].map(junkDirOf))
  for (const [dir, files] of junk) if (tracked.has(dir) || files.some(addOnly)) junk.delete(dir)

  // A file over twice its committed size has changed, so the add would bring it. One whose committed size is unknown goes through the add.
  const headId = (p) => head.get(p)?.split(' ')[1]
  const sizes = sizesOfBlobs(scan, large.map(headId).filter(Boolean))
  large = large.filter((p) => headId(p) === undefined || least.get(p) > sizes.get(headId(p)))

  const hits = [...junk.values()].flat().flatMap((p) => reasonsFor('path', p).map((reason) => ({ path: p, reason })))
  for (const p of large) {
    const refused = reasonsFor('path', p)
    for (const reason of refused.length > 0 ? refused : reasonsFor('size', least.get(p))) hits.push({ path: p, reason })
  }
  return { paths: [...[...junk.keys()].map((dir) => dir.slice(0, -1)), ...large], hits }
}

// Stages everything but `leftOut` in the scan's index. Should git refuse the narrowed add (it does for `.` when a sparse checkout has no tracked file on
// disk), the full one runs, so a failure is always that of a plain `add -A`.
function addAll(scan, leftOut) {
  if (leftOut.length > 0) {
    const input = ['.', ...leftOut.map((p) => `:(exclude,top,literal)${p}`)].join('\0')
    if (git(scan.root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: scan.env, input }).status === 0) return
  }
  gitOk(scan.root, ['add', '-A'], { env: scan.env })
}

// R44, R52: the index file that a clean scan replaces and the object store its objects move into. `--git-path` already honours `GIT_INDEX_FILE`,
// `GIT_OBJECT_DIRECTORY` and a linked worktree's own index, and prints relative to the cwd git ran in — `-C root` — so both are resolved against `root`, as
// `--git-common-dir` is in `context()`. One call for the two, since the scan's git launches are bounded (T3.26).
function scanPaths(ctx) {
  const printed = gitOk(ctx.root, ['rev-parse', '--git-path', 'index', '--git-path', 'objects'], { env: ctx.env })
  const [index, store] = printed.split('\n').map((p) => path.resolve(ctx.root, p))
  return { index, store }
}

// Puts the scanned copy in the index's place, or throws when the index is no longer the one that was copied (`taken`: its bytes, null when there was none).
// A git command that ran during the scan, a merge or a branch switch, may have moved HEAD and the working tree with the index, and the copy would then
// stage the reversal of its work. Git's own lock is held around the comparison and the rename, so no git process can write the index between the two.
function replaceIndex(index, copy, taken) {
  const lock = `${index}.lock`
  try {
    fs.closeSync(fs.openSync(lock, 'wx'))
  } catch (err) {
    throw err.code === 'EEXIST' ? new Error(`${lock} exists: another git process is using the index`) : err
  }
  try {
    const now = fs.existsSync(index) ? fs.readFileSync(index) : null
    const same = taken === null || now === null ? taken === now : taken.equals(now)
    if (!same) throw new Error(`${index} changed during the scan: another git process wrote it`)
    if (fs.existsSync(copy)) fs.renameSync(copy, index)
  } finally {
    fs.rmSync(lock, { force: true })
  }
}

// R52: `git add` writes every blob into the object store before a rule has judged it, so the scan gets a store of its own, as git's `receive-pack` does for a
// push, and only a clean scan's objects reach the repo. The fixed name lets the next run find a killed run's leftover, the `tmp_objdir-` prefix lets
// `git prune` find it, and lying inside the real store makes the move a rename. The real store is read through `info/alternates` and not
// `GIT_ALTERNATE_OBJECT_DIRECTORIES`, which splits on `:`.
function objectQuarantine(store, name = 'tmp_objdir-git-sync') {
  const dir = path.join(store, name)
  return {
    dir,
    discard: () => fs.rmSync(dir, { recursive: true, force: true }),
    open() {
      fs.mkdirSync(path.join(dir, 'info'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'info', 'alternates'), `${store}\n`)
    },
    // The finished objects in it, in the order they have to move: loose ones, then packs (`git add` streams a file over `core.bigFileThreshold` straight
    // into one), a pack's `.idx` last, because git sees a pack through its index. Any other name is a file git has not finished.
    list() {
      const rank = (name) => (name.endsWith('.idx') ? 2 : name.startsWith('pack') ? 1 : 0)
      return fs
        .readdirSync(dir, { recursive: true })
        .filter((name) => /^([0-9a-f]{2}\/[0-9a-f]+|pack\/pack-[^/]+)$/.test(name))
        .sort((a, b) => rank(a) - rank(b))
    },
    // Moves exactly `names` into the store and throws when one is gone. One the store already has stays behind: the same name is the same content. Modes
    // are kept, a new directory's too, because git set them by `core.sharedRepository`.
    release(names) {
      for (const name of names) {
        const [from, to] = [path.join(dir, name), path.join(store, name)]
        if (fs.existsSync(to)) continue
        if (fs.mkdirSync(path.dirname(to), { recursive: true })) fs.chmodSync(path.dirname(to), fs.statSync(path.dirname(from)).mode & 0o7777)
        fs.renameSync(from, to)
      }
    },
  }
}

// Copies the index file with its time, which is part of what it says: git trusts a file's recorded size and time only when the file is older than the index.
// A copy with a time of its own is newer than all of them, and an edit of the same size in the second of the last index write would pass as no change.
// Rounded down to the second, so that no build of git finds the copy newer than the index, and at least 1, because git reads 0 as "no time known".
// Not 1, which `distrustTimes` sets where the files may be deleted afterwards: git would read every tracked file again, on each of the scan's passes.
function copyIndex(index, copy) {
  const second = Math.max(1, Math.floor(fs.statSync(index).mtimeMs / 1000))
  fs.copyFileSync(index, copy)
  fs.utimesSync(copy, second, second)
}

// Phase 1 (§4, §8). `repoOf()` is called for the same reason it backs preflight: no-origin/no-trunk
// must refuse here too, not just when preflight happened to run first in this invocation — even
// though this phase's own payload never touches the Repo fields.
//
// R44: `add -A` and the whole scan run on a copy of the index, and the real one is only ever replaced, by a rename, once the scan is clean. So a hit, a
// failure and a kill at any point all leave it untouched. It is a byte copy, never a `write-tree`: a tree object carries no index flags, so skip-worktree
// and assume-unchanged bits and intent-to-add entries would be lost — exactly what a user sets to keep a local credential out of commits. It sits next to
// the index so the rename is atomic, and a repo with no index yet gets none: git starts an empty one at that path. Any error that is not a `Stop`
// becomes `Stop('scan-failed', …)`: another git process holding the index is an ordinary case here, and the user can clear it (R51).
//
// R52: objects first, index second, so a kill between the two leaves unreachable objects of a clean scan and never an index that names missing ones. What
// moves is the list taken right after `add -A`: a second run can delete this one's quarantine, and the scan itself would not notice, for the reason
// `blobSizes` gives.
//
// R64: what the add cannot change is judged before it and left out of it, and the refusal is the one a full add would give.
//
// R84: unmerged files are asked for here as well as in preflight, because this is the call that would hide them, and a conflict can arrive in between.
function stageScan(ctx) {
  repoOf(ctx)

  const { index, store } = scanPaths(ctx)
  const copy = `${index}.git-sync-scan`
  const quarantine = objectQuarantine(store)
  // All three can be a killed run's leftovers; git's own lock on the copy would fail `add -A`.
  const discardCopy = () => {
    for (const file of [copy, `${copy}.lock`]) fs.rmSync(file, { force: true })
    quarantine.discard()
  }

  try {
    discardCopy()
    quarantine.open()
    if (fs.existsSync(index)) copyIndex(index, copy)
    const taken = fs.existsSync(copy) ? fs.readFileSync(copy) : null
    const scan = { ...ctx, env: { ...ctx.env, GIT_INDEX_FILE: copy, GIT_OBJECT_DIRECTORY: quarantine.dir } }
    refuseUnmerged(scan)
    const early = judgeBeforeAdd(scan)
    addAll(scan, early.paths)
    const written = quarantine.list()

    // The index can still hold an older version of a path that was left out, or files under one that was a directory: the add would have replaced both.
    const replaced = (hit) => early.paths.some((p) => hit.path === p || hit.path.startsWith(`${p}/`))
    const hits = [...scanStaged(scan).filter((hit) => !replaced(hit)), ...early.hits].sort((a, b) => byBytes(a.path, b.path))
    if (hits.length > 0) throw new Stop('secret-or-junk-staged', boundedHits(hits))

    const staged = stagedNames(scan)
    const stat = scanDiff(scan, ['--cached', '--stat'])
    quarantine.release(written)
    quarantine.discard()
    replaceIndex(index, copy, taken)
    return { staged, stat, clean: staged.length === 0 }
  } catch (err) {
    discardCopy()
    throw err instanceof Stop ? err : new Stop('scan-failed', { message: err.message })
  }
}

// Review Focus 4: a hostile `rebase.autoStash`/`rebase.updateRefs`/`rebase.autoSquash`/
// `commit.gpgSign` in the user's own config must never change what a mutating call does or whether
// it succeeds — and neither may a hook. `core.hooksPath=/dev/null` is the one override that covers
// every hook class, including `post-checkout`, which `--no-verify` (a rebase-only flag with no
// `checkout` equivalent) cannot touch: git looks up `<hooksPath>/<hook-name>` before running it, and
// since `/dev/null` is a file, not a directory, that lookup always misses, so every hook is silently
// treated as absent — verified directly against this project's git on both `checkout` and `rebase`
// with a hook planted to fail loudly. `/dev/null` exists on every platform this project targets
// (macOS, Linux), unlike an empty directory this code would otherwise have to create and clean up.
// Kept as one small constant, named for what it's for rather than which call first needed it, so
// later phases (push, apply) that also run mutating git commands can reuse it for theirs.
const SAFE_MUTATE_CONFIG = [
  '-c', 'rebase.autoStash=false',
  '-c', 'rebase.updateRefs=false',
  '-c', 'rebase.autoSquash=false',
  '-c', 'commit.gpgSign=false',
  '-c', 'core.hooksPath=/dev/null',
]

// R77: the settings under which git reads a worktree whose files may be deleted afterwards. A file monitor and the untracked cache are records of what
// changed, and one that is wrong hides an edit; `core.ignoreStat` flags each file that `add` writes, so that a later look skips it. A split index would put a
// second file beside the copy, and hooks run on every index write.
const WORKTREE_READ_CONFIG = [
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.ignoreStat', 'false'],
  ['core.splitIndex', 'false'],
  ['core.hooksPath', '/dev/null'],
]

// `env` with `settings` added to the config git takes from its environment. That reaches the calls of the shared scan functions, which build their own argv.
function envWithConfig(env, settings) {
  const from = Number(env?.GIT_CONFIG_COUNT ?? process.env.GIT_CONFIG_COUNT) || 0
  const added = settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${from + i}`, key], [`GIT_CONFIG_VALUE_${from + i}`, value]])
  return { ...env, ...Object.fromEntries(added), GIT_CONFIG_COUNT: String(from + settings.length) }
}

// R82: the scratch directory of one look into a worktree, its index copy and its quarantine in one. The name is the look's own, since a second run on the repo
// would delete or write a shared one, and git takes a missing index for an empty one.
const LOOK_DIR = /^tmp_objdir-git-sync-save-(\d+)-[0-9a-f]+$/
const lookName = () => `tmp_objdir-git-sync-save-${process.pid}-${randomBytes(4).toString('hex')}`

// Whether another process has this pid. Only "no such process" says no: a process of another user refuses the signal and is there.
function otherProcess(pid) {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code !== 'ESRCH'
  }
}

// Deletes what killed looks left. One with this process's pid is such a leftover too, since looks never overlap within a process. One that cannot be deleted
// is in nobody's way, and `git gc` removes it as it does any old `tmp_objdir-`.
function discardDeadLooks(store) {
  for (const name of fs.readdirSync(store)) {
    const pid = LOOK_DIR.exec(name)?.[1]
    if (pid === undefined || otherProcess(Number(pid))) continue
    try {
      fs.rmSync(path.join(store, name), { recursive: true, force: true })
    } catch {}
  }
}

// `write-tree`, or an error when the index file `copy` went away around it. That it exists afterwards proves nothing: git takes a missing index for an empty
// one, prints the empty tree and writes the file anew. So the number of entries, bytes 8 to 11 of an index, must be there before and the same after.
function treeOfCopy(scan, copy) {
  const entries = () => fs.readFileSync(copy).readUInt32BE(8)
  const before = entries()
  const tree = gitOk(scan.root, ['write-tree'], { env: scan.env })
  if (entries() !== before) throw new Error(`${copy} was replaced during write-tree`)
  return tree
}

// Makes git compare every file's content with the index file `copy`, whatever its recorded size and time say. git trusts those unless the file is as new as
// the index itself, and a copy is newer than the index it was made from: an edit of the same size in the second of the last index write would pass as no
// change. 1 and not 0, which git reads as "no time known".
const distrustTimes = (copy) => fs.utimesSync(copy, 1, 1)

// A name that is not valid UTF-8 was decoded to U+FFFD, so the file it stands for cannot be looked at.
function readableName(p) {
  if (p.includes('\uFFFD')) throw new Error(`${p}: not valid UTF-8`)
  return p
}

// `read()`, or `otherwise` when the path is not there. Any other failure is thrown: a path that cannot be read is not known to be gone.
function unlessGone(read, otherwise) {
  try {
    return read()
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return otherwise
    throw err
  }
}

// The worktree's entries as `git status` gives them, `XY path`, ignored ones only when asked for. The flags are those of `dirtyCount`, for its reasons.
function worktreeEntries(wt, ignored) {
  const args = ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--no-renames']
  return gitRaw(wt.root, [...args, ...(ignored ? ['--ignored=matching'] : [])], { env: wt.env }).split('\0').filter(Boolean)
}

// Whether a directory below the worktree's root holds a `.git` in any case, the ignored directories in `skip` (`dir/`) left out. Read from the disk because
// git is silent about a repository made in a directory that has tracked files: it lists that repository's files as the worktree's own, and its commits
// nowhere. With `core.ignorecase` it is as silent about a `.GIT` and what is in it.
function holdsRepository(root, skip) {
  const dirs = ['']
  while (dirs.length > 0) {
    const dir = dirs.pop()
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name.toLowerCase() === '.git' && (dir !== '' || entry.name !== '.git')) return true
      const p = `${dir}${entry.name}/`
      if (entry.name !== '.git' && entry.isDirectory() && !skip.has(p)) dirs.push(p)
    }
  }
  return false
}

// Whether one of `entries`, which carry a flag that makes `status` and `add` skip them, is on disk with other content than the index has. A file is hashed as
// `git add` would store it, a link by its target.
function hiddenEdit(wt, entries) {
  const files = []
  for (const { mode, id, path: p } of entries) {
    const file = path.join(wt.root, readableName(p))
    const stat = unlessGone(() => fs.lstatSync(file), null)
    if (stat === null) continue
    if (mode === '120000' ? !stat.isSymbolicLink() : !stat.isFile()) return true
    if (mode !== '120000') files.push({ id, path: p })
    else if (gitOk(wt.root, ['hash-object', '--stdin'], { env: wt.env, input: fs.readlinkSync(file) }) !== id) return true
  }
  if (files.length === 0) return false
  // One path per line, and git undoes this quoting.
  const quoted = files.map((f) => `"${f.path.replace(/[\\"]/g, '\\$&').replaceAll('\n', '\\n')}"\n`)
  const ids = gitOk(wt.root, ['hash-object', '--stdin-paths'], { env: wt.env, input: quoted.join('') }).split('\n')
  return files.some((f, i) => ids[i] !== f.id)
}

// When `p` last changed, in whole seconds as GitHub gives an issue's times. A path that is gone is judged by its nearest existing directory.
function changedAt(root, p) {
  for (let file = path.join(root, readableName(p)); ; file = path.dirname(file)) {
    const stat = unlessGone(() => fs.lstatSync(file), null)
    if (stat !== null) return Math.floor(stat.mtimeMs / 1000)
    if (file === root) throw new Error(`${root} is gone`)
  }
}

// Whether `p` has the time 0 as git records it, in 32 bits. That is older than any index time, so even with `distrustTimes` git does not compare its content.
function timeIsZero(root, p) {
  const stat = unlessGone(() => fs.lstatSync(path.join(root, readableName(p))), null)
  return stat !== null && Math.floor(stat.mtimeMs / 1000) % 2 ** 32 === 0
}

// What shows an operation in progress in a worktree beyond IN_PROGRESS_MARKERS: `sequencer` is what is left between two commits of a cherry-pick or revert of
// several, and MERGE_AUTOSTASH the only name of the edits that a `merge --squash --autostash` put aside, which writes no MERGE_HEAD.
const WORKTREE_MARKERS = [...IN_PROGRESS_MARKERS, 'sequencer', 'MERGE_AUTOSTASH']

// Those of the markers that git keeps as refs, so that a repo with `extensions.refStorage=reftable` has no file for them.
const MARKER_REFS = ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'MERGE_AUTOSTASH']

// Is an operation of git's unfinished in the worktree `wtPath`? `gitDir` is its own git dir.
const midOperation = (repo, wtPath, gitDir) =>
  WORKTREE_MARKERS.some((name) => fs.existsSync(path.join(gitDir, name))) ||
  MARKER_REFS.some((name) => git(wtPath, ['rev-parse', '--verify', '--quiet', name], { env: repo.env }).status === 0)

// R77: whether everything in the worktree `wtPath` can go into a commit, so that the worktree may be removed after it: `{ why }` when not, else its HEAD and
// the trees of its files and of its index. `closedAt` is when its issue closed, in epoch seconds. With `store` the objects of both trees are in the repo
// afterwards; without it, and after any refusal, nothing is. The worktree and its index are only read. Any doubt or error is a refusal.
export function inspectWorktree(repo, wtPath, closedAt, { store = false } = {}) {
  try {
    return judgeWorktree(repo, wtPath, closedAt, store)
  } catch {
    return { why: 'could not be checked' }
  }
}

function judgeWorktree(repo, wtPath, closedAt, store) {
  // Without its own `.git` file git would find the repo around it, and judge that one. From a linked tree, `isLeftover` has no main tree to compare with.
  const gitDir = worktreeGitDir(wtPath)
  if (gitDir === null || repo.linked || !Number.isFinite(closedAt)) throw new Error('nothing to judge by')
  // A `core.worktree` in the worktree's own config sends git to another directory, whose files the save would then hold.
  const top = gitOk(wtPath, ['rev-parse', '--show-toplevel'], { env: repo.env })
  if (fs.realpathSync.native(top) !== fs.realpathSync.native(wtPath)) throw new Error(`git reads ${top}`)
  if (midOperation(repo, wtPath, gitDir)) return { why: 'is in the middle of a git operation' }

  const paths = scanPaths({ root: wtPath, env: repo.env })
  discardDeadLooks(paths.store)
  const quarantine = objectQuarantine(paths.store, lookName())
  const copy = path.join(quarantine.dir, 'index')
  try {
    quarantine.open()
    fs.copyFileSync(paths.index, copy)
    distrustTimes(copy)
    const wt = { ...repo, root: wtPath, env: { ...envWithConfig(repo.env, WORKTREE_READ_CONFIG), GIT_INDEX_FILE: copy } }
    return judgeFiles(repo, wt, gitDir, closedAt) ?? judgeTrees(wt, copy, quarantine, store)
  } finally {
    quarantine.discard()
  }
}

// The first half of `inspectWorktree`: what git would leave out of a commit, or not mention at all. Null when there is nothing of the kind.
function judgeFiles(repo, wt, gitDir, closedAt) {
  const entries = worktreeEntries(wt, true)
  const ignored = entries.filter((e) => e.startsWith('!! ')).map((e) => e.slice(3))
  const index = gitRaw(wt.root, ['ls-files', '-v', '-s', '-z'], { env: wt.env }).split('\0').filter(Boolean).map((line) => {
    const [, tag, mode, id, stage, p] = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([^]*)$/.exec(line)
    return { tag, mode, id, stage, path: p }
  })
  if (ignored.some((p) => !isLeftover(repo, wt.root, p))) return { why: 'has ignored files' }
  if (index.some((e) => e.stage !== '0')) return { why: 'has unmerged files' }

  // git says nothing about a file in the directory of a submodule that is not initialised, so that directory must be empty.
  const links = index.filter((e) => e.mode === '160000')
  const listed = (dir) => unlessGone(() => fs.readdirSync(dir), [])
  const nested =
    newGitlink(wt, new Map(links.map((e) => [e.path, `${e.mode} ${e.id}`]))) ||
    links.some((e) => listed(path.join(wt.root, readableName(e.path))).length > 0) ||
    listed(path.join(gitDir, 'modules')).length > 0 ||
    holdsRepository(wt.root, new Set(ignored))
  if (nested) return { why: 'holds a nested repository or submodule' }

  if (hiddenEdit(wt, index.filter((e) => /[a-zS]/.test(e.tag)))) return { why: 'has an edit hidden from git' }
  const changed = entries.filter((e) => !e.startsWith('!! ')).map((e) => e.slice(3))
  if (changed.some((p) => changedAt(wt.root, p) > closedAt)) return { why: 'has a file changed after the issue closed' }
  const undated = index.find((e) => timeIsZero(wt.root, e.path))
  if (undated) throw new Error(`${undated.path}: git may miss an edit of a file whose time is 0`)
  return null
}

// Whether `entries` (path to `<mode> <oid>`) holds a commit id of another repository that HEAD does not have at the same path.
function newGitlink(wt, entries) {
  const links = [...entries].filter(([, entry]) => entry.startsWith('160000 '))
  if (links.length === 0) return false
  const head = treeEntries(wt, 'HEAD')
  return links.some(([p, entry]) => head.get(p) !== entry)
}

// The second half: scans the index as it is and then with every file added, in a quarantine as `stageScan` does, and gives the trees of both. `add -A` can
// leave a file out without an error (an edit outside a sparse checkout), so the copy must afterwards have nothing left to add.
function judgeTrees(wt, copy, quarantine, store) {
  const refused = { why: 'holds a secret, junk or too large file' }
  const scan = { ...wt, env: { ...wt.env, GIT_OBJECT_DIRECTORY: quarantine.dir } }
  const head = gitOk(scan.root, ['rev-parse', '--verify', 'HEAD^{commit}'], { env: scan.env })
  if (scanStaged(scan).length > 0) return refused
  const indexTree = treeOfCopy(scan, copy)

  // Both `write-tree` and `add` may write the copy, which gives it a new time.
  distrustTimes(copy)
  if (judgeBeforeAdd(scan).hits.length > 0) return refused
  addAll(scan, [])
  distrustTimes(copy)
  const left = worktreeEntries(scan, false).filter((e) => e[1] !== ' ')
  if (left.length > 0) throw new Error(`not in the save: ${firstFive(left)}`)
  if (scanStaged(scan).length > 0) return refused
  const tree = treeOfCopy(scan, copy)
  if (newGitlink(scan, treeEntries(scan, tree))) return { why: 'holds a nested repository or submodule' }

  if (store) {
    quarantine.release(quarantine.list())
    quarantine.discard()
    // `git prune` can delete a quarantine at any time, so the repo itself is asked for every object that HEAD does not have.
    gitOk(wt.root, ['rev-list', '--objects', '--quiet', tree, indexTree, '--not', head], { env: wt.env })
  }
  return { head, tree, indexTree }
}

// R77: puts what `inspectWorktree` stored under a ref of its own, as one commit whose tree is the files and whose second parent is a commit of the index.
// Throws when a commit or the ref cannot be written. The empty old value makes `update-ref` refuse a ref that exists, so an earlier save is never replaced.
export function saveWorktree(repo, branch, { head, tree, indexTree }, now = new Date()) {
  const write = (...args) => gitOk(repo.root, [...SAFE_MUTATE_CONFIG, ...args], { env: repo.env })
  const index = write('commit-tree', indexTree, '-p', head, '-m', `git-sync: index of ${branch}`)
  const sha = write('commit-tree', tree, '-p', head, '-p', index, '-m', `git-sync: saved worktree of ${branch}`)
  const stem = `refs/git-sync/saved/${branch}/${now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`
  for (let k = 1; ; k++) {
    const ref = k === 1 ? stem : `${stem}-${k}`
    try {
      write('update-ref', ref, sha, '')
      return { ref, sha }
    } catch (err) {
      if (!refExists(repo, ref)) throw err
    }
  }
}

// The commits `revs` selects, newest first. `key` is what a rebase keeps of a commit: its author, author date and subject.
function commitList(ctx, revs) {
  const out = gitOk(ctx.root, ['log', '--format=%H%x00%P%x00%s%x00%an%x00%ae%x00%aI', ...revs, '--'], { env: ctx.env })
  if (out === '') return []
  return out.split('\n').map((line) => {
    const [sha, parents, subject, ...author] = line.split('\0')
    return { sha, subject, merge: parents.includes(' '), key: [subject, ...author].join('\0') }
  })
}

// R54: the commits this run made on the branch it started on, read before the rebase, the last moment `startHead` can tell them from the pulled ones.
// What origin already has is left out, so a second `sync` in one run does not count the first one's pull. `null` without a preflight to start from.
function runCommits(ctx, trunk) {
  const { startBranch, startHead } = readState(ctx, 'preflight') ?? {}
  if (!startBranch || !startHead || !refExists(ctx, `refs/heads/${startBranch}`)) return null
  // `rebase-refused` is the stop for a missing `origin/<trunk>` (#931), so this must not fail on it first.
  const onOrigin = refExists(ctx, `refs/remotes/origin/${trunk}`) ? [`^refs/remotes/origin/${trunk}`] : []
  return { startBranch, commits: commitList(ctx, [`${startHead}..refs/heads/${startBranch}`, ...onOrigin]) }
}

// R54: the same commits as they are after the rebase. Only the trunk was rewritten, so on any other branch the shas still hold. On the trunk, commits with
// one key are paired newest first: the run's own sit on top of any older unpushed one. One with no match was dropped as already applied. That alone does not
// put its change on origin now: git matches patch ids over origin's history, and a later commit there may have reverted it. So `onOrigin` is asked of the
// files. A merge commit with no match was flattened by the rebase, and the commits it brought in are in the list themselves; one that held content of its
// own never gets here, since `mergesKept` stops the sync first (R76).
function committedAfterRebase(ctx, trunk, { startBranch, commits }) {
  const rewritten = new Map()
  if (startBranch === trunk && commits.length > 0) {
    for (const { key, sha } of commitList(ctx, [`refs/remotes/origin/${trunk}..HEAD`])) rewritten.set(key, [...(rewritten.get(key) ?? []), sha])
  }
  return commits.flatMap(({ sha, subject, merge, key }) => {
    if (startBranch !== trunk) return [{ sha, subject, onOrigin: false }]
    const now = rewritten.get(key)?.shift()
    if (now) return [{ sha: now, subject, onOrigin: false }]
    if (merge) return []
    return [changeOnOrigin(ctx, sha, trunk) ? { sha, subject, onOrigin: true } : { sha, subject, onOrigin: false, dropped: true }]
  })
}

// Whether the files of `origin/<trunk>` hold what `sha` changed. A git error is a "not found": a root commit has no parent to compare with, and the rebase
// is done by now, so one line of the report must not fail the phase.
function changeOnOrigin(ctx, sha, trunk) {
  try {
    return netDiffContained(ctx, `${sha}^`, sha, `refs/remotes/origin/${trunk}`)
  } catch (err) {
    if (err instanceof GitError) return false
    throw err
  }
}

// R76: whether the rebase of `before` onto `origin/<trunk>` kept what its merge commits hold. A plain rebase leaves those out, so a fix made in the merge
// itself is lost, and work the merge threw away comes back. Both directions are asked of the files: the trunk's own change is in the result, and the result
// adds nothing to origin that the trunk did not have. The trunk has moved by now, so a proof git cannot make is a "no" and the caller puts it back.
function mergesKept(ctx, trunk, before) {
  const origin = `refs/remotes/origin/${trunk}`
  try {
    if (gitOk(ctx.root, ['rev-list', '--merges', '--max-count=1', `${origin}..${before}`], { env: ctx.env }) === '') return true
    const base = gitOk(ctx.root, ['merge-base', origin, before], { env: ctx.env })
    return netDiffContained(ctx, base, before, 'HEAD') && netDiffContained(ctx, origin, 'HEAD', before)
  } catch (err) {
    if (err instanceof GitError) return false
    throw err
  }
}

// What `git status` lists, in its order: one entry per file, and one for a whole untracked directory. A rename is two entries, so each has one path.
function uncommittedPaths(ctx) {
  const raw = gitRaw(ctx.root, ['status', '--porcelain', '--no-renames', '-z'], { env: ctx.env })
  return raw.split('\0').filter(Boolean).map((entry) => entry.slice(3))
}

// R65: in a partial clone, downloads the file content that the checkout and the rebase of `sync` will read, before either starts. A checkout deletes files
// before it downloads the new ones, so one cut off by a hung download leaves the tree half switched. A patch reads both sides of every changed file, and git
// gets all of them in one download.
function downloadAhead(ctx, trunk) {
  if (partialCloneAt(ctx.root, { ...process.env, ...ctx.env }) === null) return
  const stops = ['HEAD', `refs/heads/${trunk}`, `refs/remotes/origin/${trunk}`].filter(
    (ref) => git(ctx.root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { env: ctx.env }).status === 0,
  )
  for (let i = 1; i < stops.length; i++) {
    const args = ['diff-tree', '-r', '-p', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--output=/dev/null', stops[i - 1], stops[i]]
    const read = git(ctx.root, args, { env: ctx.env })
    if (read.status !== 0) throw new Stop('fetch-failed', { root: ctx.root, stderr: read.stderr.trim() })
  }
}

// R68: after origin renamed its default branch, the fetch prunes `origin/<old>` and leaves `origin/HEAD` naming it, so each run would stop on a trunk that is
// gone. Origin is asked for its default branch, never guessed at: where the trunk is `develop`, a `main` can be a release branch. An `origin/HEAD` that is
// unset, or whose branch exists, is not touched here. When git cannot set it, `sync` goes on with the old name and stops on it.
function repairOriginHead(ctx) {
  const named = originHeadBranch(ctx)
  if (named === null || refExists(ctx, `refs/remotes/origin/${named}`)) return
  git(ctx.root, [...SAFE_MUTATE_CONFIG, 'remote', 'set-head', 'origin', '--auto'], { env: ctx.env, timeoutMs: gitNetTimeoutMs(ctx.env) })
}

// Fetches `origin` with prune, or stops. Returns the trunk's name as it is after that.
function fetchOrigin(ctx) {
  // `fetch` writes refs too — it moves every remote-tracking branch it touches — so a hostile
  // `reference-transaction` hook can fail it exactly the way it fails a checkout or a rebase, and
  // gets the same guard for the same reason (hand-verified: without it, that hook makes `fetch`
  // itself exit non-zero here, well before sync ever reaches a checkout or a rebase to protect).
  // `origin` alone: no phase reads another remote's refs, and one with a dead URL would fail the whole sync.
  const fetchResult = git(ctx.root, [...SAFE_MUTATE_CONFIG, 'fetch', '--prune', 'origin'], { env: ctx.env, timeoutMs: gitNetTimeoutMs(ctx.env) })
  if (fetchResult.status !== 0) {
    throw new Stop('fetch-failed', { root: ctx.root, stderr: fetchResult.stderr.trim() })
  }
  repairOriginHead(ctx)
  // Read again whether or not that did anything: the fetch itself can bring a renamed branch, and from git 2.48 on it creates an `origin/HEAD` that is unset.
  return trunkOf(ctx)
}

// Phase 2 (§4): fetch with prune, get the trunk checked out and tracking `origin/<trunk>`, then
// rebase it onto the fetched tip so the two-machine flow this skill exists for — commit here, sync
// there — replays cleanly instead of merging. `git pull` is deliberately never used: it would let
// the user's own `pull.rebase`/`pull.ff` config pick the strategy, where this phase needs exactly
// one, always. A conflicting rebase is undone in full rather than left mid-flight, since this
// script never asks a question — a conflict here can only be reported, not worked through.
//
// R76: a trunk that already holds `origin/<trunk>` is not rebased, because git rewrites a history with a merge in it even then. And a rebase that did not keep
// what a merge commit holds is taken back and reported.
//
// R59: a tree that is still dirty is `held`: nothing is checked out or rebased, so the files, the index and every local branch stay as they are. The fetch
// still runs, because the phases after this one judge branches and worktrees against `origin/<trunk>` and none of them needs a clean tree here.
function sync(ctx) {
  const uncommitted = uncommittedPaths(ctx)

  // Resolved the same way preflight's no-origin/no-trunk checks are, and for the same reason: this
  // must refuse before the fetch below touches anything, rather than fail later with a git error.
  let { trunk } = repo(ctx.root, { env: ctx.env })

  trunk = fetchOrigin(ctx)

  // Captured before the checkout below can move HEAD, so the payload can name the branch the user
  // was actually switched off of — `null` covers already being on the trunk, or a detached HEAD.
  const startBranch = headBranch(ctx)
  const switchedFrom = startBranch && startBranch !== trunk ? startBranch : null

  if (uncommitted.length > 0) {
    const head = gitOk(ctx.root, ['rev-parse', 'HEAD'], { env: ctx.env })
    const held = { count: uncommitted.length, files: uncommitted.slice(0, 5) }
    return { trunk, switchedFrom: null, before: head, after: head, pulled: 0, lockfileChanged: false, held }
  }

  downloadAhead(ctx, trunk)
  const own = runCommits(ctx, trunk)

  // A local trunk branch is reused as-is; when only the remote-tracking one survived (a fresh
  // clone, or a local branch deleted between runs), a tracking branch is created from it instead,
  // so the rebase below always has an upstream to run against.
  // The trailing `--` on the existing-branch checkout forces `trunk` to resolve as a revision, not
  // a pathspec, so a same-named file at the repo's top level can never hijack it (a plain `git
  // checkout <trunk>` would still switch branches in that case, but only after printing an ignored
  // ambiguity warning to stderr — this removes the ambiguity outright instead of relying on that).
  // The create-tracking branch below has no such ambiguity: `-b <trunk>` names a branch to create,
  // never a path, and `--track` takes an explicit revision argument.
  // `--no-overwrite-ignore`: by default git replaces an ignored file the trunk tracks without a word, and phase 1 never saw that file, so it would be lost.
  // Preflight refused a held trunk, but a worktree can take it since; that and a file in the way are the user's to clear, so both are a stop.
  const target = refExists(ctx, `refs/heads/${trunk}`) ? [trunk, '--'] : ['-b', trunk, '--track', `refs/remotes/origin/${trunk}`]
  const checkout = git(ctx.root, [...SAFE_MUTATE_CONFIG, 'checkout', '--no-overwrite-ignore', ...target], { env: ctx.env })
  if (checkout.status !== 0) throw new Stop('checkout-failed', { trunk, switchedFrom, stderr: checkout.stderr.trim() })

  const upstream = git(ctx.root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${trunk}@{upstream}`], {
    env: ctx.env,
  })
  if (upstream.status !== 0) throw new Stop('no-upstream', { root: ctx.root, trunk, switchedFrom })

  const before = gitOk(ctx.root, ['rev-parse', 'HEAD'], { env: ctx.env })

  // `refs/remotes/origin/<trunk>`, not `origin/<trunk>` or a plain `pull`: the fetch above already
  // moved the remote-tracking ref, so this names the exact tip to replay onto, unambiguously, and
  // without going through any of `pull`'s own strategy-picking config. `--no-verify` is redundant
  // with `SAFE_MUTATE_CONFIG`'s `core.hooksPath` here but kept for defense in depth.
  // Any status but 0 goes on to the rebase, a missing `origin/<trunk>` included, whose stop is `rebase-refused`.
  const upToDate = git(ctx.root, ['merge-base', '--is-ancestor', `refs/remotes/origin/${trunk}`, before], { env: ctx.env }).status === 0
  const rebaseResult = upToDate
    ? null
    : git(ctx.root, [...SAFE_MUTATE_CONFIG, 'rebase', '--no-verify', `refs/remotes/origin/${trunk}`], { env: ctx.env })
  if (rebaseResult !== null && rebaseResult.status !== 0) {
    // Git can also refuse before the rebase starts: a local edit hidden from `git status` (`--skip-worktree`, `--assume-unchanged`) is in the way, or
    // `origin/<trunk>` does not exist. Nothing is in progress then, so `--abort` would fail too, and its error would hide the real one.
    if (!REBASE_DIRS.some((dir) => fs.existsSync(path.join(ctx.gitDir, dir)))) {
      throw new Stop('rebase-refused', { trunk, switchedFrom, stderr: rebaseResult.stderr.trim() })
    }
    // Unmerged paths are read before `--abort` unwinds the in-progress rebase — afterwards there's
    // nothing left to diff.
    const raw = gitRaw(ctx.root, ['diff', '--name-only', '--diff-filter=U', '-z'], { env: ctx.env })
    const files = raw === '' ? [] : raw.split('\0').filter(Boolean)
    // `--abort` checks the tree back out to the pre-rebase tip internally, so it's exactly as capable
    // of triggering a hostile `post-checkout` (or being steered by a hostile `rebase.*`/`commit.gpgSign`)
    // as the two explicit checkouts above — it gets the same guard for the same reason.
    const abort = git(ctx.root, [...SAFE_MUTATE_CONFIG, 'rebase', '--abort'], { env: ctx.env })
    // The tree is still in the rebase then, which `rebase-conflict` promises it is not.
    if (abort.status !== 0) throw new Stop('abort-failed', { files, switchedFrom, stderr: abort.stderr.trim() })
    // R65: the limit of a partial clone ended it, so there is no conflict to resolve.
    if (rebaseResult.timedOut) throw new Stop('rebase-refused', { trunk, switchedFrom, stderr: rebaseResult.stderr.trim() })
    throw new Stop('rebase-conflict', { files, switchedFrom })
  }
  if (rebaseResult !== null && !mergesKept(ctx, trunk, before)) {
    const reset = git(ctx.root, [...SAFE_MUTATE_CONFIG, 'reset', '--keep', before], { env: ctx.env })
    throw new Stop('merge-not-kept', { trunk, before, switchedFrom, ...(reset.status === 0 ? {} : { stderr: reset.stderr.trim() }) })
  }

  const after = gitOk(ctx.root, ['rev-parse', 'HEAD'], { env: ctx.env })
  // The commits that arrived from the other box: everything the fetched trunk has that the local
  // trunk didn't before this rebase ran.
  const pulled = Number(gitOk(ctx.root, ['rev-list', '--count', `${before}..refs/remotes/origin/${trunk}`], { env: ctx.env }))

  // Preflight's `startHead` is what the tree currently installed (node_modules, etc.) most likely
  // matches; falling back to `before` covers a `sync` run with no preceding `preflight` this run.
  const fromSha = readState(ctx, 'preflight')?.startHead ?? before

  // R53: the next run starts at `after` and will not see this change, so the install is owed from here on. A failed write is `verify`'s to report: it
  // writes the file again before it installs.
  const changed = lockfileChanged(ctx, fromSha, after)
  if (changed) markInstallPending(ctx, after, 'lockfile-changed')

  return {
    trunk,
    switchedFrom,
    before,
    after,
    pulled,
    lockfileChanged: changed,
    ...(own ? { committed: committedAfterRebase(ctx, trunk, own) } : {}),
  }
}

// §9: each Node lockfile, its package manager and the install that never rewrites it. The first one present wins — only one ever is in practice, but a
// fixed order keeps the pick deterministic if more than one survives a merge. With none, `npm ci` always refuses, and a plain `npm install` would write a
// package-lock.json into the user's tree (#857).
const NODE_LOCKFILES = [
  { file: 'pnpm-lock.yaml', cmd: 'pnpm', args: ['install', '--frozen-lockfile'] },
  { file: 'yarn.lock', cmd: 'yarn', args: ['install', '--frozen-lockfile'] },
  { file: 'package-lock.json', cmd: 'npm', args: ['ci'] },
  { file: 'npm-shrinkwrap.json', cmd: 'npm', args: ['ci'] },
  { file: 'bun.lock', cmd: 'bun', args: ['install', '--frozen-lockfile'] },
  { file: 'bun.lockb', cmd: 'bun', args: ['install', '--frozen-lockfile'] },
]
const NO_NODE_LOCKFILE = { cmd: 'npm', args: ['install', '--no-package-lock'] }

// The lockfiles whose blob identity between two commits decides whether a dependency install is needed before checks run.
export const LOCKFILES = [...NODE_LOCKFILES.map(({ file }) => file), 'uv.lock']

// The blob id of `file` as of `sha`, or `null` when it doesn't exist there — `rev-parse --verify
// -q` reports "no such path in that tree" the same way it reports "no such commit", both folded to
// the one `null` this function's caller needs.
function blobAt(ctx, sha, file) {
  const result = git(ctx.root, ['rev-parse', '--verify', '-q', `${sha}:${file}`], { env: ctx.env })
  return result.status === 0 ? result.stdout.trim() : null
}

// True when any lockfile's blob differs between `fromSha` and `toSha`, including the case where a
// file exists on only one side — `blobAt`'s `null` for "absent" never equals a real blob id, so
// that case falls out of the same comparison without a separate branch.
export function lockfileChanged(ctx, fromSha, toSha) {
  return LOCKFILES.some((file) => blobAt(ctx, fromSha, file) !== blobAt(ctx, toSha, file))
}

// The fixed identity the M3 probe commit is written under. commit-tree refuses to run without one, and a machine whose user never set `user.name`
// (or set `user.useConfigOnly`) must not lose M3 for it; the probe is never referenced, so whose name it carries is irrelevant.
const PROBE_IDENTITY = {
  GIT_AUTHOR_NAME: 'git-sync',
  GIT_AUTHOR_EMAIL: 'git-sync@localhost',
  GIT_COMMITTER_NAME: 'git-sync',
  GIT_COMMITTER_EMAIL: 'git-sync@localhost',
}

// `git cherry <upstream> <head>` as a list of signs, one per commit in `upstream..head`: `-` when an equivalent patch (same patch id) is already in
// `upstream`, `+` when not. Merge commits are skipped by cherry itself, so they never appear here.
function cherrySigns(ctx, upstream, head) {
  const out = gitOk(ctx.root, ['cherry', upstream, head], { env: ctx.env })
  return out === '' ? [] : out.split('\n').map((line) => line[0])
}

// R63: the merge proofs this process has made, by repo and the full shas they compare. A proof depends on those commits alone, so `apply` may use one for
// the worktree, the remote copy and the local branch of one tip and still ask live for all that can change: the tip, the ref, the PR (R16). The names are
// resolved on every call, because a push moves `origin/<trunk>` in the middle of a run. A `GitError` leaves here uncaught, so a failure is never kept.
const proofsMade = new Map()
function keptProof(ctx, kind, revs, prove) {
  const shas = gitOk(ctx.root, ['rev-parse', ...revs.map((rev) => `${rev}^{commit}`)], { env: ctx.env }).split('\n')
  const key = [kind, ctx.root, ...shas].join('\0')
  if (!proofsMade.has(key)) proofsMade.set(key, prove(...shas))
  return proofsMade.get(key)
}

// Ruling R11's containment gate: does `ref` already hold the branch's net change, exactly? Patch ids — all cherry compares — hash every diff line
// with its whitespace stripped, and before git 2.39 without file modes, so M2 and M3 can call two patches equivalent while the trees differ in a
// reindented Python block or a lost exec bit (T5.15–T5.17). This asks the exact question instead: the net `base..tip` diff must reverse-apply
// cleanly to `ref`'s tree, i.e. every post-image line of the branch, whitespace included, is sitting in `ref`. `git apply` takes a hunk at any line where
// its context fits, so that alone would also accept another copy of the same block; `mergeAddsNothing` rules that out (T5.19).
// (`patch-id --verbatim` would fix the hashing itself, but it needs 2.39 and the floor is 2.34.)
//
// All of it happens in a scratch directory: a throwaway index (`GIT_INDEX_FILE`) loaded with `ref`'s tree, and the patch written by git straight to
// a file (`--output`), so arbitrary bytes and any size survive with no stdout round trip. The real index and the worktree are never touched.
// The diff is `diff-tree`, the plumbing whose output ignores the porcelain `diff.*` ui config (noprefix, mnemonicPrefix, relative, context,
// suppressBlankEmpty, submodule); the flags then pin what plumbing still reads — `diff.ignoreSubmodules`, external drivers, textconv — plus the
// prefixes and context apply expects, for the same reason `scanDiff` pins its own. `apply.ignoreWhitespace` would make the check whitespace-blind
// again and `apply.whitespace=error` would fail it on the branch's own trailing spaces, so both are forced. apply only *warns* when a file's mode
// differs from the patch's old mode (exit 0), so that warning is read as a failure: it is exactly the lost-exec-bit case (T5.17).
export function netDiffContained(ctx, base, tip, ref) {
  return keptProof(ctx, 'contained', [base, tip, ref], (...shas) => proveContained(ctx, ...shas))
}

function proveContained(ctx, base, tip, ref) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-gate-'))
  try {
    const patchFile = path.join(scratch, 'net.patch')
    gitOk(
      ctx.root,
      [
        'diff-tree', '-r', '-p', '--binary', '--full-index', '-U3', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
        '--ignore-submodules=none', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patchFile}`, base, tip,
      ],
      { env: ctx.env },
    )
    // Nothing to contain: the branch nets to no change at all. M3 never gets here with one (its own empty-tree guard), but M2 can — a branch
    // whose add-then-revert pair were both picked onto the trunk — and git 2.34's apply has no `--allow-empty` to accept an empty patch.
    if (fs.statSync(patchFile).size === 0) return true

    const env = { ...ctx.env, GIT_INDEX_FILE: path.join(scratch, 'index') }
    gitOk(ctx.root, [...SAFE_MUTATE_CONFIG, 'read-tree', ref], { env })
    const check = git(
      ctx.root,
      ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--check', '-R', '-p1', '--whitespace=nowarn', patchFile],
      { env },
    )
    if (check.status !== 0 || / has type \d+, expected \d+/.test(check.stderr)) return false
    return mergeAddsNothing(ctx, base, tip, ref, scratch)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

// The place check of `netDiffContained`: a three-way merge of `base..tip` into `ref` leaves every file of `ref` as it is. A merge lines the files up as a
// whole, so a change missing from its own place is added there, whatever another part of the file holds. Modes are the caller's to check.
// `merge-file` and not `apply --3way`: it reads no merge driver from the repo's attributes, and it writes nothing to the object store.
//
// R63: the blobs are read in batches, sizes first, because one process per blob made a squash of 1,000 files cost thousands of launches. Every file has to
// pass, so a batch that disproves ends it.
function mergeAddsNothing(ctx, base, tip, ref, scratch) {
  const tipSide = treeChanges(ctx, base, tip)
  const baseSide = treeChanges(ctx, tip, base)
  const refSide = treeChanges(ctx, tip, ref)
  const compared = [...tipSide.keys()].filter((p) => refSide.has(p)) // any other file of `ref` is the very file of `tip`
  const entries = compared.map((p) => [refSide.get(p), baseSide.get(p), tipSide.get(p)])
  if (entries.flat().includes(null)) return false

  const files = entries.map((sides, i) => ({ path: compared[i], ids: sides.map((entry) => entry.split(' ')[1]) }))
  const sizes = sizesOfBlobs(ctx, [...new Set(files.flatMap((file) => file.ids))])
  // No blob (a submodule) or one too big to read is no proof.
  if (files.some(({ ids }) => ids.some((id) => !(sizes.get(id) < SPAWN_MAX_BUFFER)))) return false

  const measured = files.map((file) => ({ ...file, bytes: file.ids.reduce((sum, id) => sum + sizes.get(id), 0) }))
  return contentBatches(measured).every((batch) => {
    const contents = blobContents(ctx, batch)
    return batch.every(({ ids }) => mergeKeepsFirst(ctx, ids.map((id) => contents.get(id)), scratch))
  })
}

// Whether merging `base..tip` into `ref`, given as the contents `[ref, base, tip]`, gives `ref` back.
function mergeKeepsFirst(ctx, sides, scratch) {
  const files = ['ref', 'base', 'tip'].map((name) => path.join(scratch, name))
  files.forEach((file, i) => fs.writeFileSync(file, sides[i], 'latin1'))
  // A conflict is a positive exit status, a file git takes for binary an error.
  const merged = git(ctx.root, ['merge-file', '-p', '-q', ...files], { env: ctx.env, encoding: 'latin1' })
  return merged.status === 0 && merged.stdout === sides[0]
}

// The content of every blob in a batch from `contentBatches`, by id, one character per byte. A file over the batch bound is alone in its batch, and its
// blobs are read one by one, since together they may pass SPAWN_MAX_BUFFER.
function blobContents(ctx, batch) {
  const ids = [...new Set(batch.flatMap((file) => file.ids))]
  const oversized = batch.length === 1 && batch[0].bytes > CONTENT_BATCH.bytes
  const contents = new Map()
  for (const group of oversized ? ids.map((id) => [id]) : [ids]) {
    const args = ['cat-file', '--batch']
    const read = git(ctx.root, args, { env: ctx.env, encoding: 'latin1', input: group.join('\n') + '\n' })
    if (read.status !== 0) throw new GitError(args, read.stderr)
    // Each record is `<id> blob <size>`, a newline, the content, a newline. Only the size says where one ends: the content may hold anything.
    let at = 0
    for (const id of group) {
      const headerEnd = read.stdout.indexOf('\n', at)
      const [found, type, size] = read.stdout.slice(at, headerEnd).split(' ')
      if (found !== id || type !== 'blob') throw new GitError(args, `no blob ${id}`)
      contents.set(id, read.stdout.slice(headerEnd + 1, headerEnd + 1 + Number(size)))
      at = headerEnd + 1 + Number(size) + 1
    }
  }
  return contents
}

// §5's merge proofs, cheapest first: which one shows `tip` is already in `ref` (`origin/<trunk>` after sync), or `null` when none does. `null` is
// never "unmerged" — it only means "not provably merged", which survey turns into ask/keep, so every doubtful case here resolves to it.
// Throws `GitError` when `ref` is missing or `tip` is not a commit (ruling R12): survey and apply check `ref` exists first, or catch and treat the
// throw as "no proof".
//
// M1: `tip` is an ancestor of `ref` — a merge or a fast-forward, and also a branch with no commits of its own. Exact, so no gate.
// M2: every commit in `ref..tip` has a patch-equivalent commit in `ref` — a rebase-merge or cherry-picks. Cherry skips merge commits, so a merge
//     carrying its own content (the "merge main, fix the build" pattern) would go unjudged; any merge in the range therefore rules M2 out (R11b)
//     and the case falls to M3, whose probe carries the merge's content in its tree (T5.12, T5.14).
// M3: a squash merge leaves no per-commit trace, so the branch's whole change is rebuilt as one synthetic commit — the tip's tree on the merge-base
//     as its only parent — and cherry asks whether `ref` holds a patch-equivalent commit. Patch ids hash the diff including its context lines, so
//     when the squash landed on a trunk that had changed the lines around the branch's hunks, the ids differ and M3 misses: the branch falls to
//     ask/keep, never to a wrong delete. A branch whose tree equals the merge-base is a deliberate miss: its empty diff would patch-match any empty
//     commit in `ref` (T5.13), and telling that apart from the sound case — every byte of it already reachable from `ref`, say a branch that merged
//     the trunk after its own squash — is not worth a second proof when ask/keep is the cost.
// M2 and M3 both then pass `netDiffContained` (R11a), since patch-id equivalence is blind to whitespace and, before 2.39, to modes.
//
// The probe is an object only: commit-tree writes no ref, runs no hook, and the unreferenced commit is garbage for the next gc. A signing
// commit-tree behind a broken signer would fail the write and silently cost M3 (Review Focus 4); the git this was verified on (2.50) no longer reads
// `commit.gpgSign` in commit-tree at all, but `--no-gpg-sign` on top of SAFE_MUTATE_CONFIG's own `commit.gpgSign=false` keeps that true on any git
// that does. Its identity comes from PROBE_IDENTITY, never the user's config (T5.11). Cherry's patch ids are computed inside git with a fixed
// `a/`/`b/` prefix, three context lines and no external driver — verified against `diff.context=0`, `diff.noprefix`, `diff.external`,
// `diff.algorithm` and `core.quotePath` — so the user's diff config cannot move a proof either way (T5.9, T5.10).
export function mergeProof(ctx, tip, ref) {
  return keptProof(ctx, 'merged', [tip, ref], (...shas) => proveMerged(ctx, ...shas))
}

function proveMerged(ctx, tip, ref) {
  const ancestor = git(ctx.root, ['merge-base', '--is-ancestor', tip, ref], { env: ctx.env })
  if (ancestor.status === 0) return 'M1'
  // 1 is "not an ancestor"; anything else is a bad object name, a caller bug worth a loud failure rather than a quiet `null`.
  if (ancestor.status !== 1) throw new GitError(['merge-base', '--is-ancestor', tip, ref], ancestor.stderr)

  // Unrelated histories have no merge-base (exit 1): there is no net change to rebuild or to check containment of, so nothing is proven.
  const base = git(ctx.root, ['merge-base', ref, tip], { env: ctx.env })
  if (base.status !== 0) return null
  const baseSha = base.stdout.trim()

  const proof = patchEquivalence(ctx, tip, ref, baseSha)
  return proof && netDiffContained(ctx, baseSha, tip, ref) ? proof : null
}

// M2, else M3, by patch id alone — `mergeProof`'s comment says why each is only half a proof until the containment gate agrees.
function patchEquivalence(ctx, tip, ref, baseSha) {
  const signs = cherrySigns(ctx, ref, tip)
  const merges = gitOk(ctx.root, ['rev-list', '--merges', `${ref}..${tip}`], { env: ctx.env })
  if (merges === '' && signs.length > 0 && !signs.includes('+')) return 'M2'

  const tree = gitOk(ctx.root, ['rev-parse', `${tip}^{tree}`], { env: ctx.env })
  if (tree === gitOk(ctx.root, ['rev-parse', `${baseSha}^{tree}`], { env: ctx.env })) return null
  const probe = gitOk(
    ctx.root,
    [...SAFE_MUTATE_CONFIG, 'commit-tree', tree, '-p', baseSha, '-m', 'git-sync-probe', '--no-gpg-sign'],
    { env: { ...ctx.env, ...PROBE_IDENTITY } },
  )
  const probeSigns = cherrySigns(ctx, ref, probe)
  return probeSigns.length === 1 && probeSigns[0] === '-' ? 'M3' : null
}

// R38, §5 superseded: the content-level proof for work that reached `ref` with no commit-level trace — a squash that also carried other files, a
// tip rebased or amended after its PR merged. `{ files: N }` when every path the branch changed since its merge-base with `ref` is identical in
// `ref` (same mode and blob, or absent on both sides for a deletion); `null` otherwise, and for unrelated histories. A branch that nets to no
// change at all (an empty "verification only" commit, an add-then-revert pair) is `{ files: 0 }`. It is deliberately not a merge proof: the
// branch's own commits and messages are not on `ref`, only its end state, so survey gives it its own bucket and nothing deletes it unticked.
// One `diff-tree` per side, intersected here, rather than one pathspec per changed file: a big branch would otherwise run into argv limits.
// When `ref` has moved on, `{ files, at }` names the commit of its own history that held every one of those paths as the tip does (R73, `landedAt`).
export function supersededProof(ctx, tip, ref) {
  const base = git(ctx.root, ['merge-base', ref, tip], { env: ctx.env })
  if (base.status !== 0) return null
  const from = base.stdout.trim()
  const changed = changedPaths(ctx, from, tip)
  if (changed.length === 0) return { files: 0 }
  const differing = new Set(changedPaths(ctx, tip, ref))
  if (!changed.some((p) => differing.has(p))) return { files: changed.length }
  const at = landedAt(ctx, from, tip, ref)
  return at === null ? null : { files: changed.length, at }
}

// `--raw -z` output as entries: `{ path, blob }` for a changed path, `blob` being its mode and object id on the new side (zeros for a deletion), and
// `{ commit }` for a line that `--format=%H` printed. A path is taken as the token after its own record, so no file name can pass for either.
function rawEntries(out) {
  const tokens = out.split('\0')
  const entries = []
  for (let i = 0; i < tokens.length; i += 1) {
    const change = /^\n?:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*$/.exec(tokens[i])
    if (change) entries.push({ path: tokens[(i += 1)], blob: `${change[1]} ${change[2]}` })
    else if (FULL_SHA.test(tokens[i].trim())) entries.push({ commit: tokens[i].trim() })
  }
  return entries
}

// R73: the first commit on `ref`'s own line since `base` at which every path the branch changed read as `tip` has it (same mode and blob, or absent), or null.
// The work landed there whole, whatever `ref` did to those files later. One walk over the first-parent history: a path counts from the commit that
// gave it the tip's content until one that gives it another, so a path the walk never saw land is never assumed to have. A landing that a later commit says it
// reverts is no landing: somebody took the work out, and the branch may be what it is to come back from.
function landedAt(ctx, base, tip, ref) {
  const opts = { env: ctx.env }
  const raw = ['--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--ignore-submodules=none']
  const wanted = new Map(rawEntries(gitRaw(ctx.root, ['diff-tree', '-r', ...raw, base, tip], opts)).map((e) => [e.path, e.blob]))
  const line = ['--first-parent', '--diff-merges=first-parent', '--no-relative']
  const missing = new Set(wanted.keys())
  let at = null
  for (const e of rawEntries(gitRaw(ctx.root, ['log', '--reverse', '--format=%H', ...line, ...raw, `${base}..${ref}`], opts))) {
    if (e.commit) {
      if (missing.size === 0) break
      at = e.commit
    } else if (wanted.has(e.path)) {
      if (wanted.get(e.path) === e.blob) missing.delete(e.path)
      else missing.add(e.path)
    }
  }
  if (at === null || missing.size > 0) return null
  // The title of a PR's revert names the PR's own title, without the number that its squash commit ends in.
  const subject = gitOk(ctx.root, ['log', '-1', '--format=%s', at], opts).replace(/ \(#\d+\)$/, '')
  const later = gitOk(ctx.root, ['log', '--first-parent', '--format=%B', `${at}..${ref}`], opts).split('\n')
  return later.some((l) => l.includes(`This reverts commit ${at}`) || l.startsWith(`Revert "${subject}`)) ? null : at
}

// R39, the relaxed M4: is everything `tip` holds beyond a merged PR's head `head` already on `ref`? The number of commits in `head..tip` when it is
// (0 when `head` is the tip), `null` when not. `head` must be an ancestor of `tip` — a tip that diverged from the PR (rebased, amended) is no proof,
// and a head this repo doesn't have is not one either. A merge commit in the range rules it out, as for M2 (R11b): cherry skips merges, so their
// content would go unjudged. Each remaining commit must be patch-equivalent to one on `ref` (cherry's `-`), or leave every path it touches
// identical on `ref`; the net `head..tip` change then passes `netDiffContained`, the same whitespace- and mode-exact gate M2 and M3 pass (R11a).
function aboveMergedHead(ctx, head, tip, ref) {
  if (head === tip) return 0
  const ancestor = git(ctx.root, ['merge-base', '--is-ancestor', head, tip], { env: ctx.env })
  if (ancestor.status !== 0) return null
  if (gitOk(ctx.root, ['rev-list', '--merges', `${head}..${tip}`], { env: ctx.env }) !== '') return null
  const out = gitOk(ctx.root, ['cherry', ref, tip, head], { env: ctx.env })
  const lines = out === '' ? [] : out.split('\n')
  for (const line of lines) {
    if (line[0] === '-') continue
    const sha = line.slice(2)
    const touched = changedPaths(ctx, `${sha}^`, sha)
    const differing = new Set(changedPaths(ctx, sha, ref))
    if (touched.some((p) => differing.has(p))) return null
  }
  if (!netDiffContained(ctx, head, tip, ref)) return null
  return Number(gitOk(ctx.root, ['rev-list', '--count', `${head}..${tip}`], { env: ctx.env }))
}

// The bound on every `gh` call. `GIT_SYNC_GH_TIMEOUT_MS` is a test hook, read like `GIT_SYNC_GIT_NET_TIMEOUT_MS`.
const DEFAULT_GH_TIMEOUT_MS = 20_000

function ghTimeoutMs(env) {
  const n = Number(env?.GIT_SYNC_GH_TIMEOUT_MS ?? process.env.GIT_SYNC_GH_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GH_TIMEOUT_MS
}

// `ghStatus` is per-root, not per-call: §9's survey reports the tool's situation once, and every `prLookup` for that root warms or reads the same
// entry. Only `'absent'` (ENOENT) is trusted to hold for the rest of the run, since a missing binary doesn't reappear between branches; a failed
// call (non-zero exit, timeout, bad JSON) may be one rate limit or dropped connection, so it never stops the next branch asking (R17), and one
// success anywhere marks the root `'ok'` whatever failed before or after it. Keyed by `root`, not a single module-level value, so two worlds open
// in the same test process — or two repos in one run — never see each other's status.
const ghStatusCache = new Map()

// R47: how many `gh` calls about pull requests or issues in a row have timed out, per root. At the limit a stalled connection is taken to stay stalled, and
// neither lookup asks any more in this run: without that, 30 branches cost 10 minutes. Any call that ends by itself, a failed one included, starts the count
// again.
const GH_TIMEOUTS_IN_A_ROW = 3
const ghTimeouts = new Map()

// Runs one `gh` query about pull requests or issues, classifying every way it can end up unusable onto the one axis its callers share: `'ok'` (ran, and `read`
// made `answer` of its parsed output), `'absent'` (`gh` isn't on PATH at all — spawnSync's `ENOENT`), or `'unavailable'` (found but unusable some other way:
// non-zero exit, killed for running past the timeout, or output that is not JSON or that `read` answers null for). With `anyExit` the exit code decides
// nothing and `read` judges whatever was printed.
function runGhQuery(repo, args, read, { anyExit = false } = {}) {
  const env = { ...process.env, ...repo.env }
  const result = spawnSync('gh', args, { cwd: repo.root, env, encoding: 'utf8', timeout: ghTimeoutMs(repo.env), maxBuffer: SPAWN_MAX_BUFFER })
  ghTimeouts.set(repo.root, result.error?.code === 'ETIMEDOUT' ? (ghTimeouts.get(repo.root) ?? 0) + 1 : 0)
  // `.error` is spawnSync's own signal that the child never ran at all (ENOENT) or was killed (a timeout sets `ETIMEDOUT`) — either way there is
  // no exit status to read, so this is checked before `.status`.
  if (result.error) return { status: result.error.code === 'ENOENT' ? 'absent' : 'unavailable', answer: null }
  if (result.status !== 0 && !anyExit) return { status: 'unavailable', answer: null }
  try {
    const answer = read(JSON.parse(result.stdout))
    return { status: answer === null ? 'unavailable' : 'ok', answer }
  } catch {
    return { status: 'unavailable', answer: null }
  }
}

// `headArgs` is `[]` for `ghStatus`'s own branch-less probe and `['--head', branch]` for `prList`'s real query — same command shape either way — and
// the branch never crosses a shell: it is one element of an argv array handed straight to `spawnSync`.
function runGhPrList(repo, headArgs) {
  const args = ['pr', 'list', ...headArgs, '--state', 'all', '--json', 'number,state,headRefOid,baseRefName,mergeCommit', '--limit', '20']
  return runGhQuery(repo, args, (prs) => (Array.isArray(prs) ? prs : null))
}

// R62: the same question for up to PR_GROUP branches in one call. It is the query behind `gh pr list --head`, one aliased field per branch, so each branch
// has its own 20 newest PRs and no cut-off an open one could sit behind. `prs` holds one list per branch, in order, and only for an answer that is complete.
// A name travels only as a raw `-f` variable: `-F` would read a file for `@x` and turn `true` or `12` into something that is no string. `owner` and `name`
// need `-F`, where `gh` fills in the repo `gh pr list` picks — not the slug of `origin`, which in a fork is another repo.
const PR_GROUP = 50
// What both GraphQL queries read of one PR: the fields `runGhPrList` asks `gh pr list` for.
const PR_NODE = 'number state headRefOid baseRefName mergeCommit { oid }'
function runGhPrGroup(repo, branches) {
  const variables = branches.map((_, i) => `, $b${i}: String!`).join('')
  const fields = branches.map(
    (_, i) => `p${i}: pullRequests(headRefName: $b${i}, first: 20, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${PR_NODE} } }`,
  )
  const query = `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`
  const names = branches.flatMap((branch, i) => ['-f', `b${i}=${branch}`])
  return runGhQuery(repo, ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', ...names, '-f', `query=${query}`], (answer) => {
    if (answer.errors) return null
    const lists = branches.map((_, i) => answer.data.repository[`p${i}`].nodes)
    return lists.every((nodes) => Array.isArray(nodes) && nodes.every(Boolean)) ? lists : null
  })
}

// §5 M4 / §6: `gh`'s situation for this repo, resolved once per root and cached (see `ghStatusCache` above) with a probe identical in shape to
// `prLookup`'s own query, just without a `--head`. In practice this rarely runs the probe itself — the branch loop's first `prLookup` call
// already warms the cache before survey asks for the top-level status — but it still has to work standalone for a repo with no branches to ask
// about.
export function ghStatus(repo) {
  if (ghStatusCache.has(repo.root)) return ghStatusCache.get(repo.root)
  const { status } = runGhPrList(repo, [])
  ghStatusCache.set(repo.root, status)
  return status
}

// R47, per root: the numbers of the PRs whose head fetch failed in this run.
const failedHeadFetches = new Map()

// R43, M5: is `tip` one of the commits inside merged PR `pr`, below its final head? The number of commits in `tip..head` when it is, `null` when
// not. This is the branch whose PR got more commits after the local branch last moved — pushed from the other machine, or added on GitHub — and then
// merged by squash or rebase, so no commit of the tip's is on the trunk and the head is not below the tip (R39 needs that). The head comes from `gh`'s
// JSON, so it reaches git only as a full sha, and the PR number only as a positive integer inside the refspec. When the head object is not in this
// repo yet, one `git fetch` of `refs/pull/<n>/head` brings it in, writing no ref and no FETCH_HEAD (a shared file another run may be reading); a fetch
// that fails, or that brings in some other commit, leaves the head missing, which proves nothing. It is not tried again in this run, and after one that
// timed out, or a push that did (R55), no other PR head is fetched either (R47): each may take the full network timeout.
function belowPrHead(ctx, pr, tip) {
  const head = pr.headRefOid
  if (head === tip || !Number.isSafeInteger(pr.number) || pr.number <= 0) return null
  const hasHead = () => git(ctx.root, ['cat-file', '-e', `${head}^{commit}`], { env: ctx.env }).status === 0
  if (!hasHead()) {
    const failed = failedHeadFetches.get(ctx.root) ?? new Set()
    if (stalledNetwork.has(ctx.root) || failed.has(pr.number)) return null
    const fetched = git(ctx.root, [...SAFE_MUTATE_CONFIG, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', `refs/pull/${pr.number}/head`], {
      env: ctx.env,
      timeoutMs: gitNetTimeoutMs(ctx.env),
    })
    if (!hasHead()) {
      failedHeadFetches.set(ctx.root, failed.add(pr.number))
      if (fetched.timedOut) stalledNetwork.add(ctx.root)
      return null
    }
  }
  if (git(ctx.root, ['merge-base', '--is-ancestor', tip, head], { env: ctx.env }).status !== 0) return null
  return Number(gitOk(ctx.root, ['rev-list', '--count', `${tip}..${head}`], { env: ctx.env }))
}

// §5 M4/M5: the GitHub PRs for `branch`, from one call of its own (the survey asks in groups first, `prLists`). An `open` PR protects the branch from every
// deletion bucket regardless of what M1-M3 find (§5's bucket table), so `{ state: 'open' }` ends it there; otherwise `merged` holds the PRs merged into
// the trunk, which `prVerdict` judges against each tip on its own (R43), and `stacked` those merged into another branch. A stacked PR put the work in that
// branch, not in the trunk (R15), so it proves nothing until that branch's own PR is found to have brought it there (R79, `stackedVerdict`).
//
// A root whose `gh` is `absent` is not asked again: ENOENT is deterministic, so it costs one spawn attempt per survey rather than one per branch.
// Any other failure is this branch's alone (R17): an `unavailable` answer poisoning the cache would silently drop every later branch's open-PR
// protection, and `branchRecords` refuses to call a branch merged, or to offer it for deletion at all (R48), when its own lookup failed. The one limit is
// `GH_TIMEOUTS_IN_A_ROW` (R47): past it every branch gets that same `unavailable` without a call.
//
// GitHub only: a GitLab or self-hosted remote has no such lookup, so `remoteKind` is checked before ever touching a child process, not after a
// failed one — the brief's "otherwise none without spawning".
function prList(repo, branch) {
  if (repo.remoteKind !== 'github') return NO_PRS
  if (!ghAnswers(repo)) return { ...NO_PRS, state: 'unavailable' }

  const { status, answer } = runGhPrList(repo, ['--head', branch])
  noteGhStatus(repo, status)
  return status === 'ok' ? prAnswer(repo, answer) : { ...NO_PRS, state: 'unavailable' }
}

const NO_PRS = { state: 'none', number: null, merged: [], stacked: [] }

// False once `gh` is known to be missing, or has timed out so often in a row that it is not asked again in this run (R47).
const ghAnswers = (repo) => ghStatusCache.get(repo.root) !== 'absent' && (ghTimeouts.get(repo.root) ?? 0) < GH_TIMEOUTS_IN_A_ROW

function noteGhStatus(repo, status) {
  if (status !== 'unavailable' || !ghStatusCache.has(repo.root)) ghStatusCache.set(repo.root, status)
}

// What the PRs of one branch mean for it, whichever call listed them.
function prAnswer(repo, prs) {
  const open = prs.find((pr) => pr.state === 'OPEN')
  if (open) return { ...NO_PRS, state: 'open', number: open.number }
  return { ...NO_PRS, ...mergedByBase(repo, prs) }
}

// The merged ones of `prs`: `merged` into the trunk, `stacked` into another branch. A stacked one is no use without the commit that its merge made (R79).
function mergedByBase(repo, prs) {
  const isSha = (sha) => typeof sha === 'string' && FULL_SHA.test(sha)
  const done = prs.filter((pr) => pr.state === 'MERGED' && isSha(pr.headRefOid))
  return {
    merged: done.filter((pr) => pr.baseRefName === repo.trunk),
    stacked: done.filter((pr) => typeof pr.baseRefName === 'string' && pr.baseRefName !== repo.trunk && isSha(pr.mergeCommit?.oid)),
  }
}

// R74: which PRs hold each of up to PR_GROUP commits, whatever branch they were opened from. A commit GitHub does not have is a null field and has none.
// The shas are git's own output, passed raw as in `runGhPrGroup`.
function runGhCommitGroup(repo, shas) {
  const variables = shas.map((_, i) => `, $c${i}: GitObjectID!`).join('')
  const prs = `associatedPullRequests(first: 20) { nodes { ${PR_NODE} } }`
  const fields = shas.map((_, i) => `c${i}: object(oid: $c${i}) { ... on Commit { ${prs} } }`)
  const query = `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`
  const values = shas.flatMap((sha, i) => ['-f', `c${i}=${sha}`])
  return runGhQuery(repo, ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', ...values, '-f', `query=${query}`], (answer) => {
    if (answer.errors) return null
    const lists = shas.map((_, i) => (answer.data.repository[`c${i}`] === null ? [] : answer.data.repository[`c${i}`].associatedPullRequests.nodes))
    return lists.every((nodes) => Array.isArray(nodes) && nodes.every(Boolean)) ? lists : null
  })
}

// R74: the merged PRs that GitHub links to each commit, as `mergedByBase` splits them. One without an answer is missing, which proves nothing; the limit is
// R47's.
function commitPrs(repo, shas) {
  const answers = new Map()
  if (repo.remoteKind !== 'github') return answers
  for (let i = 0; i < shas.length && ghAnswers(repo); i += PR_GROUP) {
    const group = shas.slice(i, i + PR_GROUP)
    const { status, answer } = runGhCommitGroup(repo, group)
    noteGhStatus(repo, status)
    if (status === 'ok') group.forEach((sha, n) => answers.set(sha, mergedByBase(repo, answer[n])))
  }
  return answers
}

// R83: GitHub closes an open PR when the branch it is based on is deleted. So, before a branch goes on origin: the number of an open PR that uses it as its
// base, null when there is none, undefined when that cannot be told. Both calls ask `origin`'s repo, where the deletion happens; `gh`'s own pick is another in
// a fork.
function openBasePr(repo, branch) {
  const slug = githubSlugOf(repo)
  if (slug === null || !ghAnswers(repo)) return undefined
  const args = ['pr', 'list', '--repo', slug, '--base', branch, '--state', 'open', '--json', 'number', '--limit', '1']
  const { status, answer } = runGhQuery(repo, args, (prs) => (Array.isArray(prs) ? { number: prs[0]?.number ?? null } : null))
  noteGhStatus(repo, status)
  return status === 'ok' ? answer.number : undefined
}

// `openBasePr` for up to PR_GROUP branches in one call. Each name is a variable passed raw, as in `runGhPrGroup`.
function runGhBaseGroup(repo, slug, branches) {
  const [owner, name] = slug.split('/')
  const variables = branches.map((_, n) => `, $d${n}: String!`).join('')
  const fields = branches.map((_, n) => `d${n}: pullRequests(baseRefName: $d${n}, states: OPEN, first: 1) { nodes { number } }`)
  const query = `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`
  const values = branches.flatMap((branch, n) => ['-f', `d${n}=${branch}`])
  const args = ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, ...values, '-f', `query=${query}`]
  return runGhQuery(repo, args, ({ data, errors }) => {
    if (errors) return null
    const lists = branches.map((_, n) => data.repository[`d${n}`].nodes)
    return lists.every((nodes) => Array.isArray(nodes) && nodes.every(Boolean)) ? lists.map((nodes) => nodes[0]?.number ?? null) : null
  })
}

// `openBasePr` for many branches, asked in groups. A branch whose group gave no answer is missing from the map, and the caller asks for it alone.
function openBasePrs(repo, branches) {
  const answers = new Map()
  const slug = githubSlugOf(repo)
  if (slug === null) return answers
  for (let i = 0; i < branches.length && ghAnswers(repo); i += PR_GROUP) {
    const group = branches.slice(i, i + PR_GROUP)
    const { status, answer } = runGhBaseGroup(repo, slug, group)
    noteGhStatus(repo, status)
    if (status === 'ok') group.forEach((branch, n) => answers.set(branch, answer[n]))
  }
  return answers
}

// R62: `prList`'s answers for many branches, asked in groups. A branch whose group gave no answer is missing from the map. For its own branches the survey
// then asks `prList`, so a failed group costs time and never an answer (R17); a base branch (R79) is not asked again, and proves nothing. The limit of R47
// counts a group as one call. Nothing is cached, so `apply` may use it too (R16).
function prLists(repo, branches) {
  const answers = new Map()
  if (repo.remoteKind !== 'github') return answers
  for (let i = 0; i < branches.length && ghAnswers(repo); i += PR_GROUP) {
    const group = branches.slice(i, i + PR_GROUP)
    const { status, answer } = runGhPrGroup(repo, group)
    noteGhStatus(repo, status)
    if (status === 'ok') group.forEach((branch, n) => answers.set(branch, prAnswer(repo, answer[n])))
  }
  return answers
}

// R66: the GitHub issue a branch is named after, or null: the number that starts the last `/` segment of the name, alone or followed by `-`. No leading zero
// and at most nine digits, so a timestamp names no issue, and neither does a segment that starts with a date.
export function issueNumberOf(name) {
  const segment = name.slice(name.lastIndexOf('/') + 1)
  if (/^\d{4}-\d{2}-\d{2}/.test(segment)) return null
  const found = /^([1-9]\d{0,8})(?:-|$)/.exec(segment)
  return found === null ? null : Number(found[1])
}

// R66: up to ISSUE_GROUP issues in one call, one aliased field each. A number may be a PR's or nobody's, which `issueOrPullRequest` answers instead of failing
// on. `gh` exits 1 when one number is unknown and still prints the rest, hence `anyExit`. The numbers come from `issueNumberOf`, so digits are all that `-F`,
// which an `Int!` variable needs, can meet. `answer` holds per number what `issueAnswer` makes of its field. The last closing event names who closed the issue
// (R85), since one can be reopened and closed again.
const ISSUE_GROUP = 50
const LAST_CLOSING = 'timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { stateReason actor { __typename login } } } }'
const ISSUE_NODE = `state stateReason createdAt closedAt ${LAST_CLOSING}`
function runGhIssueGroup(repo, numbers) {
  const variables = numbers.map((_, i) => `, $n${i}: Int!`).join('')
  const fields = numbers.map((_, i) => `i${i}: issueOrPullRequest(number: $n${i}) { __typename ... on Issue { ${ISSUE_NODE} } }`)
  const query = `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`
  const values = numbers.flatMap((number, i) => ['-F', `n${i}=${number}`])
  const args = ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', ...values, '-f', `query=${query}`]
  const read = ({ data, errors }) => (data?.repository ? numbers.map((_, i) => issueAnswer(data.repository[`i${i}`], errors, `i${i}`)) : null)
  return runGhQuery(repo, args, read, { anyExit: true })
}

// One field of `runGhIssueGroup`: the times of an issue closed as completed, in epoch seconds like git's dates, and its `closer`, the login of the user who
// closed it that way or null for none (a bot, a deleted account, no such event); null for anything else that is an answer, an unknown number included;
// undefined for no answer, which is every other gap, and times that cannot be read.
function issueAnswer(node, errors, field) {
  if (!node) {
    const unknown = Array.isArray(errors) && errors.some((err) => err?.type === 'NOT_FOUND' && err.path?.join('/') === `repository/${field}`)
    return unknown ? null : undefined
  }
  if (node.__typename !== 'Issue' || node.state !== 'CLOSED' || node.stateReason !== 'COMPLETED') return null
  const [createdAt, closedAt] = [node.createdAt, node.closedAt].map((iso) => Math.floor(Date.parse(iso) / 1000))
  const events = node.timelineItems?.nodes
  if (!Number.isFinite(createdAt) || !Number.isFinite(closedAt) || !Array.isArray(events)) return undefined
  const byUser = events[0]?.stateReason === 'COMPLETED' && events[0].actor?.__typename === 'User'
  return { createdAt, closedAt, closer: byUser ? events[0].actor.login : null }
}

// R85: per root, the permission of each login asked about, null where it could not be read. Kept for the whole run, so `apply` asks once per login and not once
// per branch, and a failed call is not repeated.
const permissionsOf = new Map()

// R85: may `login` write to the repo its issue is in? Undefined when GitHub did not say, as it does not to somebody without push access. `gh` fills in the
// repo, the same one as for the issues. GitHub reports the role maintain as `write` and triage as `read`. Only the characters of a GitHub name reach the path.
function mayWrite(repo, login) {
  const known = permissionsOf.get(repo.root) ?? new Map()
  permissionsOf.set(repo.root, known)
  if (!known.has(login)) {
    if (!/^[A-Za-z0-9_-]+$/.test(login) || !ghAnswers(repo)) return undefined
    const args = ['api', `repos/{owner}/{repo}/collaborators/${login}/permission`]
    const { status, answer } = runGhQuery(repo, args, ({ permission }) => (typeof permission === 'string' ? permission : null))
    noteGhStatus(repo, status)
    known.set(login, answer)
  }
  const permission = known.get(login)
  return permission === null ? undefined : permission === 'admin' || permission === 'write'
}

// R66: what GitHub says about each issue of `numbers`: `{ createdAt, closedAt, byWriter }` for one closed as completed, null for a number that is anything
// else. `byWriter` is whether a person with write access closed it (R85). A number with no answer, about its closer too, has no key, and is not asked again.
// The limits are those of the PR lookup (R47), counted together with it.
export function issueLookup(repo, numbers) {
  const answers = new Map()
  if (repo.remoteKind !== 'github') return answers
  for (let i = 0; i < numbers.length && ghAnswers(repo); i += ISSUE_GROUP) {
    const group = numbers.slice(i, i + ISSUE_GROUP)
    const { status, answer } = runGhIssueGroup(repo, group)
    noteGhStatus(repo, status)
    if (status !== 'ok') continue
    group.forEach((number, n) => {
      if (answer[n] !== undefined) answers.set(number, answer[n])
    })
  }
  for (const [number, closed] of answers) {
    if (closed === null) continue
    const { closer, ...times } = closed
    const byWriter = closer === null ? false : mayWrite(repo, closer)
    if (byWriter === undefined) answers.delete(number)
    else answers.set(number, { ...times, byWriter })
  }
  return answers
}

// What `fn` answers, or null when git failed on the way: a check that could not be made proves nothing.
function guarded(fn) {
  try {
    return fn()
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    return null
  }
}

// §5 M4/M5: does one of `list`'s merged PRs prove `tip`? `merged-at-tip` (M4) is one more way into the merged bucket for the case M1-M3 miss — a
// squash GitHub performed server-side whose rebuilt commit doesn't patch-match the original, because GitHub's own squash message or diff order
// differs from git's. `merged-below-tip` (M4, R39): the head is an ancestor of the tip and every commit added after it is already on
// `origin/<trunk>` (`aboveMergedHead`). `merged-above-tip` (M5, R43): the tip is an ancestor of the head, the PR having grown after the branch last
// moved here (`belowPrHead`). A tip that diverged from every head is not proof. An open, failed or absent lookup answers as itself, for every tip.
function prVerdict(repo, list, tip) {
  if (list.state !== 'none') return { state: list.state, number: list.number }
  const atTip = list.merged.find((pr) => pr.headRefOid === tip)
  if (atTip) return { state: 'merged-at-tip', number: atTip.number }
  // R39: a head below the tip, with every later commit already on the published trunk; a missing `origin/<trunk>` or object (R12) proves nothing.
  const ref = `refs/remotes/origin/${repo.trunk}`
  if (refExists(repo, ref)) {
    for (const pr of list.merged) {
      const extra = guarded(() => aboveMergedHead(repo, pr.headRefOid, tip, ref))
      if (extra !== null) return { state: 'merged-below-tip', number: pr.number, extra }
    }
  }
  for (const pr of list.merged) {
    const behind = guarded(() => belowPrHead(repo, pr, tip))
    if (behind !== null) return { state: 'merged-above-tip', number: pr.number, behind }
  }
  return { state: 'none', number: null }
}

// R74, M6: does one of `merged`, the PRs GitHub links to `tip` itself, hold it? A branch renamed before its PR, or merged into a run branch that became the
// PR, has none under its own name. GitHub only names the candidates: git must find the tip at or below the PR's final head, as for M5.
function otherPrVerdict(repo, merged, tip) {
  for (const pr of merged) {
    const behind = pr.headRefOid === tip ? 0 : guarded(() => belowPrHead(repo, pr, tip))
    if (behind !== null) return { state: 'merged-elsewhere', number: pr.number }
  }
  return { state: 'none', number: null }
}

// R79, M7: which of `stacked`, PRs merged into a branch other than the trunk, hold `tip`? As for M6, git must find it at or below the PR's final head.
const holdingTip = (repo, stacked, tip) => stacked.filter((pr) => pr.headRefOid === tip || guarded(() => belowPrHead(repo, pr, tip)) !== null)

// The base branches of `stacked`, asked about in one go. A base with an open PR of its own answers no merged one, so it proves nothing.
const basesOf = (repo, stacked) => prLists(repo, [...new Set(stacked.map((pr) => pr.baseRefName))])

// R79, M7: did the base of one of `stacked`, each of which holds the tip, bring it to the trunk? A PR of that base into the trunk must have the commit that the
// first PR's merge made at or below its final head. The base's own stacked PRs are never followed: one level only. A base without an answer proves nothing.
function stackedVerdict(repo, stacked, bases) {
  for (const pr of stacked) {
    for (const via of bases.get(pr.baseRefName)?.merged ?? []) {
      const sha = pr.mergeCommit.oid
      if (via.headRefOid === sha || guarded(() => belowPrHead(repo, via, sha)) !== null) {
        return { state: 'merged-stacked', number: pr.number, base: pr.baseRefName, via: via.number }
      }
    }
  }
  return { state: 'none', number: null }
}

// §5 M4/M5: is `branch` (whose current tip is `tip`) covered by a GitHub PR? `prList` and `prVerdict` in one, for a caller with one tip to judge. It does not
// follow a stacked PR (M7).
export function prLookup(repo, branch, tip) {
  return prVerdict(repo, prList(repo, branch), tip)
}

// The proof each verdict gives a tip, when it gives one: M4 for a PR head at or below the tip (R39), M5 for a head above it (R43), M6 for a PR of another
// branch that holds it (R74), M7 for a PR into a branch that brought it to the trunk (R79).
const PR_PROOF = { 'merged-at-tip': 'M4', 'merged-below-tip': 'M4', 'merged-above-tip': 'M5', 'merged-elsewhere': 'M6', 'merged-stacked': 'M7' }
const PR_PROOFS = new Set(Object.values(PR_PROOF))

// Is the trunk reachable only through a pull request? One `gh api` read of the branch's active rules — the endpoint merges every ruleset that applies,
// so a `pull_request` rule anywhere shows up in the one array. A non-GitHub remote or a downgraded repo answers without spawning anything and is never
// PR-only, since it never pushes the trunk anyway. When the answer can't be had (no `gh`, a failed or timed-out call, output that isn't an array) the
// trunk is treated as PR-only: the wrong guess on the other side is a push that is refused, or worse a push that was meant to be a PR.
export function trunkRules(repo) {
  if (repo.remoteKind !== 'github') return { prOnly: false, reason: 'not-github' }
  if (repo.downgraded) return { prOnly: false, reason: 'downgraded' }
  const slug = githubSlugOf(repo)
  if (slug === null) return { prOnly: true, reason: 'gh-failed' }
  const env = { ...process.env, ...repo.env }
  const result = spawnSync('gh', ['api', `repos/${slug}/rules/branches/${encodeURIComponent(repo.trunk)}`], {
    cwd: repo.root,
    env,
    encoding: 'utf8',
    timeout: ghTimeoutMs(repo.env),
    maxBuffer: SPAWN_MAX_BUFFER,
  })
  if (result.error) return { prOnly: true, reason: result.error.code === 'ENOENT' ? 'gh-absent' : 'gh-failed' }
  if (result.status !== 0) return { prOnly: true, reason: 'gh-failed' }
  let rules
  try {
    rules = JSON.parse(result.stdout)
  } catch {
    return { prOnly: true, reason: 'gh-failed' }
  }
  if (!Array.isArray(rules)) return { prOnly: true, reason: 'gh-failed' }
  return rules.some((rule) => rule?.type === 'pull_request') ? { prOnly: true, reason: 'ruleset' } : { prOnly: false, reason: 'no-rule' }
}

// Directory names whose ignored contents are regenerable build or tool output, so they don't make a worktree dirty (R14). Matched against every
// path component, so `packages/x/node_modules/` is junk at any depth while `.env` or `config/local.yml` never are. Deliberately wider than the
// stage-scan's JUNK_DIR_SEGMENTS: that list decides what may never be committed, this one what may be thrown away with a removed worktree.
const WORKTREE_JUNK_SEGMENTS = new Set([
  'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.turbo', 'target', 'coverage', '.cache', '.pytest_cache', '.mypy_cache',
  '.gradle', '.parcel-cache',
])

// The branch a tree still holds while git shows its HEAD as detached: a rebase records the branch it will move back onto in `head-name`, and a
// bisect records where it started in BISECT_START (a branch name, or a SHA when it started detached — only an existing branch counts). `gitDir`
// is the tree's own git dir, since both live per worktree. `null` when neither operation is in progress.
function heldBranch(repo, gitDir) {
  for (const dir of REBASE_DIRS) {
    const file = path.join(gitDir, dir, 'head-name')
    if (!fs.existsSync(file)) continue
    const ref = fs.readFileSync(file, 'utf8').trim()
    if (ref.startsWith('refs/heads/')) return { branch: ref.slice('refs/heads/'.length), op: 'rebase' }
  }
  const bisect = path.join(gitDir, 'BISECT_START')
  if (fs.existsSync(bisect)) {
    const name = fs.readFileSync(bisect, 'utf8').trim()
    if (name && refExists(repo, `refs/heads/${name}`)) return { branch: name, op: 'bisect' }
  }
  return null
}

// Does git refuse to delete branch `name` because of a rebase or bisect in any tree of the repo? Read from git's own data on each tree, so that one whose
// directory or `.git` file is gone counts as well, which `listWorktrees` cannot see. A rebase with `--update-refs` also holds every branch it will move.
function heldByOperation(repo, name) {
  const linked = path.join(repo.commonDir, 'worktrees')
  const gitDirs = [repo.commonDir, ...(fs.existsSync(linked) ? fs.readdirSync(linked).map((id) => path.join(linked, id)) : [])]
  return gitDirs.some((gitDir) => {
    const moved = path.join(gitDir, 'rebase-merge', 'update-refs')
    if (fs.existsSync(moved) && fs.readFileSync(moved, 'utf8').split('\n').includes(`refs/heads/${name}`)) return true
    return heldBranch(repo, gitDir)?.branch === name
  })
}

// A linked worktree's own git dir, from the `gitdir:` line of its `.git` file (relative when `worktree.useRelativePaths` is set, so resolved
// against the worktree). `null` when that file is missing or isn't one.
function worktreeGitDir(wtPath) {
  try {
    const m = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(wtPath, '.git'), 'utf8'))
    return m ? path.resolve(wtPath, m[1].trim()) : null
  } catch {
    return null
  }
}

// §5 Worktrees: every linked worktree (the main tree, always the first porcelain block, is not a candidate for anything and is left out). Porcelain
// is line-based on the 2.34 floor (`-z` arrived in 2.36), which is fine for every path short of one holding a newline.
//
// A worktree mid-rebase or mid-bisect prints `detached`, but its branch is still checked out there — git refuses to delete it — so `heldBranch`
// recovers the name and `inProgress` says why. A `prunable` worktree whose directory is gone has nothing to lose (dirty 0); one git calls prunable
// while the directory still exists (its `.git` file went missing) may hold anything, and status can't look inside it, so it counts as dirty.
// `{ dirty: false }` skips the per-worktree status (final review Minor 13) for callers that only need paths and branches; `dirty` is then null, and
// `inUse`, `rested` (R75) and `processes` (R80) are left out. `only` names the one branch whose worktrees are wanted.
export function listWorktrees(repo, { dirty: withDirty = true, only = null } = {}) {
  const blocks = gitOk(repo.root, ['worktree', 'list', '--porcelain'], { env: repo.env }).split('\n\n').slice(1)
  const worktrees = []
  for (const block of blocks) {
    const lines = block.split('\n').filter(Boolean)
    const field = (key) => lines.find((l) => l === key || l.startsWith(`${key} `))
    const wtPath = field('worktree')?.slice('worktree '.length)
    if (!wtPath) continue
    const branchLine = field('branch')
    const exists = fs.existsSync(wtPath)
    const prunable = field('prunable') !== undefined || !exists
    const wtGitDir = exists ? worktreeGitDir(wtPath) : null
    const held = !branchLine && wtGitDir ? heldBranch(repo, wtGitDir) : null
    const branch = branchLine ? branchLine.slice('branch refs/heads/'.length) : (held?.branch ?? null)
    if (only !== null && branch !== only) continue
    const dirty = withDirty ? worktreeDirty(repo, wtPath, prunable) : null
    worktrees.push({
      path: wtPath,
      branch,
      head: field('HEAD')?.slice('HEAD '.length) ?? null,
      dirty,
      locked: field('locked') !== undefined,
      prunable,
      inProgress: held?.op ?? null,
      ...(withDirty && { rested: prunable || worktreeRested(repo, wtGitDir) }),
    })
  }
  if (withDirty && worktrees.length > 0) {
    const cwds = processCwds(repo)
    for (const wt of worktrees) Object.assign(wt, wt.prunable ? { inUse: false } : worktreeInUse(repo, wt.path, cwds))
  }
  return worktrees
}

// R75: how long nobody may have used a worktree before it goes without a question. `GIT_SYNC_WORKTREE_REST_SECS` is a test hook, read like
// `GIT_SYNC_GH_TIMEOUT_MS`; it may be 0.
const DEFAULT_WORKTREE_REST_SECS = 86_400

function worktreeRestSecs(env) {
  const raw = env?.GIT_SYNC_WORKTREE_REST_SECS ?? process.env.GIT_SYNC_WORKTREE_REST_SECS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_WORKTREE_REST_SECS
}

// The files of a worktree's own git dir that making it, committing, switching or resetting there writes. Not the index, nor any directory: a `git status` from
// an editor or a dashboard rewrites the first and touches the second.
const USE_MARKS = ['gitdir', 'HEAD', 'logs/HEAD', 'ORIG_HEAD', 'COMMIT_EDITMSG']

// R75: was nothing done in a worktree for `worktreeRestSecs`? `gitDir` is its own git dir; without a readable mark the answer is no.
function worktreeRested(repo, gitDir) {
  const marks = USE_MARKS.map((name) => (gitDir ? fs.statSync(path.join(gitDir, name), { throwIfNoEntry: false })?.mtimeMs : undefined)).filter(Boolean)
  return marks.length > 0 && Date.now() - Math.max(...marks) >= worktreeRestSecs(repo.env) * 1000
}

// R75: does a process of this user have its working directory in the worktree? `procs` is `processCwds`'s answer; null when there was none, and then `inUse`
// is null too. A worktree in use also says by whom (R80), which only explains: nothing is decided by it, and no process is ever stopped.
function worktreeInUse(repo, wtPath, procs) {
  if (procs === null) return { inUse: null }
  const roots = [wtPath, fs.realpathSync(wtPath)]
  const pids = procs.filter(({ cwd }) => roots.some((root) => cwd === root || cwd.startsWith(`${root}/`))).map(({ pid }) => pid)
  return pids.length === 0 ? { inUse: false } : { inUse: true, processes: namedProcesses(repo, pids) }
}

// How many of a worktree's processes are named (R80).
const NAMED_PROCESSES = 3

// R80: the oldest of `pids`, and what can be read of each; a fact that cannot is null. One whose age cannot be read comes after those whose age can.
function namedProcesses(repo, pids) {
  const age = processAges(repo)
  return pids
    .map((pid) => ({ pid, seconds: age(pid) }))
    .sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1) || a.pid - b.pid)
    .slice(0, NAMED_PROCESSES)
    .map(({ pid, seconds }) => ({ pid, name: processName(repo, pid), seconds, port: processPort(repo, pid) }))
}

const readOr = (read, otherwise) => {
  try {
    return read()
  } catch {
    return otherwise
  }
}

// What a system tool printed, or '' when it could not run. `lsof` and `ps` live in directories a routine's PATH may not have; a stub in front still wins.
function toolOutput(repo, cmd, args) {
  const env = { ...process.env, ...repo.env }
  env.PATH = `${env.PATH ?? ''}:/usr/sbin:/usr/bin:/bin`
  const result = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: PROCESS_CHECK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: SPAWN_MAX_BUFFER })
  return result.error ? '' : result.stdout
}

// The clock ticks a second that /proc counts a start time in, where `getconf` cannot say.
const DEFAULT_CLK_TCK = 100

// How many seconds a process has run, as a function of its pid. Linux: field 22 of `stat` is its start in ticks since boot, counted here behind the last `)`,
// since the name in field 2 may hold spaces and brackets of its own. Elsewhere `ps` prints `[[days-]hours:]minutes:seconds`.
function processAges(repo) {
  if (process.platform !== 'linux') {
    return (pid) => {
      const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(toolOutput(repo, 'ps', ['-o', 'etime=', '-p', String(pid)]).trim())
      return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null
    }
  }
  const ticks = Number(toolOutput(repo, 'getconf', ['CLK_TCK']).trim()) || DEFAULT_CLK_TCK
  return (pid) =>
    readOr(() => {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
      const uptime = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0])
      const seconds = Math.floor(uptime - start / ticks)
      return Number.isFinite(seconds) ? Math.max(0, seconds) : null
    }, null)
}

// The program's name and never its arguments, which may hold a secret, so neither system is asked to print the name a process gives itself. macOS's `ps -o comm`
// is argv[0], which a process may rewrite into the whole command line: `ucomm` is the executable's. On Linux `/proc/<pid>/comm` follows such a rewrite too, and
// reads `MainThread` for a recent Node, so the name is that of the file the process runs. An installer may name that file by its release alone, which is no name:
// Claude Code's `claude` links to `claude/versions/<n>`. A name is one line of a report, so control characters go.
const VERSION_ONLY = /^v?\d+(\.\d+)+(-[\w.]+)?$/

// Linux's path of the file a process runs, '' when it cannot be read.
const exePath = (pid) => readOr(() => fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ''), '')

function processName(repo, pid) {
  const raw = process.platform === 'linux' ? path.basename(exePath(pid)) : toolOutput(repo, 'ps', ['-o', 'ucomm=', '-p', String(pid)])
  const name = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (!VERSION_ONLY.test(name)) return name || null
  return isClaude(repo, pid, name) ? 'claude' : null
}

// Whether the version-named process is Claude Code: by where its file lies, else by the name it was started under, which is compared and never printed.
function isClaude(repo, pid, version) {
  const linux = process.platform === 'linux'
  // `lsof` lists the executable among the `txt` files, an `n` line each.
  const files = linux ? [exePath(pid)] : toolOutput(repo, 'lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn']).split('\n')
  if (files.some((file) => file.endsWith(`/claude/versions/${version}`))) return true
  const given = linux ? readOr(() => fs.readFileSync(`/proc/${pid}/comm`, 'utf8'), '') : toolOutput(repo, 'ps', ['-o', 'comm=', '-p', String(pid)])
  return path.basename(given.trim()) === 'claude'
}

// The lowest TCP port the process listens on, or null. `lsof` needs `-P`: without it a port with a service name prints as that name.
function processPort(repo, pid) {
  const ports =
    process.platform === 'linux'
      ? procListenPorts(pid)
      : toolOutput(repo, 'lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'])
          .split('\n')
          .map((line) => /^n.*:(\d+)$/.exec(line)?.[1])
          .filter(Boolean)
          .map(Number)
  return ports.length > 0 ? Math.min(...ports) : null
}

// Linux: the sockets among the process's files, looked up by inode in the kernel's two TCP tables, where state `0A` is listening.
function procListenPorts(pid) {
  const fds = readOr(() => fs.readdirSync(`/proc/${pid}/fd`), [])
  const inodes = new Set(fds.map((fd) => /^socket:\[(\d+)\]$/.exec(readOr(() => fs.readlinkSync(`/proc/${pid}/fd/${fd}`), ''))?.[1]).filter(Boolean))
  if (inodes.size === 0) return []
  return ['/proc/net/tcp', '/proc/net/tcp6']
    .flatMap((table) => readOr(() => fs.readFileSync(table, 'utf8'), '').split('\n').slice(1))
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols[3] === '0A' && inodes.has(cols[9]))
    .map((cols) => parseInt(cols[1].slice(cols[1].lastIndexOf(':') + 1), 16))
}

// R80: a process as a reader meets it, `node (pid 41233, 3 days, port 3000)`, with what could not be read left out.
export function processText({ pid, name, seconds, port }) {
  const facts = [`pid ${pid}`, ...(seconds === null ? [] : [ageText(seconds)]), ...(port === null ? [] : [`port ${port}`])]
  return `${name ?? 'process'} (${facts.join(', ')})`
}

function ageText(seconds) {
  if (seconds < 60) return 'under a minute'
  if (seconds < 3600) return plural(Math.floor(seconds / 60), 'minute')
  if (seconds < 86_400) return plural(Math.floor(seconds / 3600), 'hour')
  return plural(Math.floor(seconds / 86_400), 'day')
}

// The processes of the worktrees in `wts` that are known to be in use; '' when there are none to name, as where it could not be told.
const processesText = (wts) => wts.flatMap((wt) => wt.processes ?? []).map(processText).join(', ')

// A worktree nobody may touch now: a process runs in it, or it could not be told whether one does. A hand-built survey without the fact has no process.
const busyTree = (wt) => wt.inUse === true || wt.inUse === null
// One that a standing answer may take, as far as its use goes. The user's own pick needs only that no process runs there.
const idleTree = (wt) => !busyTree(wt) && wt.rested !== false

const PROCESS_CHECK_TIMEOUT_MS = 10_000

// Each process of this user and its working directory, or null when that cannot be read. From /proc where there is one, else from `lsof`, which macOS keeps
// in /usr/sbin, a directory a routine's PATH may not have. `lsof` exits 1 over a process that ended meanwhile, so what it printed decides; it prints a `p`
// line with the pid before the `n` line of that process's directory.
function processCwds(repo) {
  if (process.platform === 'linux') {
    try {
      const pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))
      return pids.flatMap((pid) => {
        try {
          return [{ pid: Number(pid), cwd: fs.readlinkSync(`/proc/${pid}/cwd`) }]
        } catch {
          return []
        }
      })
    } catch {
      return null
    }
  }
  const env = { ...process.env, ...repo.env }
  env.PATH = `${env.PATH ?? ''}:/usr/sbin:/usr/bin`
  const args = ['-w', '-a', '-d', 'cwd', '-u', String(process.getuid()), '-Fpn']
  const result = spawnSync('lsof', args, { env, encoding: 'utf8', timeout: PROCESS_CHECK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: SPAWN_MAX_BUFFER })
  const procs = []
  let pid = null
  for (const line of result.error ? [] : result.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n/')) procs.push({ pid, cwd: line.slice(1) })
  }
  return procs.length > 0 ? procs : null
}

function worktreeDirty(repo, wtPath, prunable) {
  if (prunable) return fs.existsSync(wtPath) ? 1 : 0
  return dirtyCount(repo, wtPath)
}

// Changed-file count inside one worktree: everything `worktree remove` would throw away. `--no-optional-locks` keeps `status` from refreshing and
// rewriting that worktree's index — the survey must leave every index byte-identical (T7.10). Untracked files are forced to `all` and submodules
// to `none` so a user's `status.showUntrackedFiles=no` or `diff.ignoreSubmodules` can't report a worktree clean, and `--no-renames` keeps the
// `-z` stream at one field per entry. Ignored paths count too (R14) — a copied `.env` is exactly the unrecoverable file a clean-looking worktree
// holds — except what `isLeftover` knows to be no loss. `--ignored=matching` (git 2.16+) reports a directory an ignore pattern matches as the one
// entry `dir/` rather than every file inside it, so a large node_modules costs one line, and an ignored directory of the user's own counts once.
// A status that fails outright counts as dirty: unknown must never read as clean.
function dirtyCount(repo, wtPath) {
  const result = git(
    wtPath,
    [
      '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none',
      '--no-renames',
    ],
    { env: repo.env },
  )
  if (result.status !== 0) return 1
  const entries = result.stdout.split('\0').filter(Boolean)
  return entries.filter((e) => !(e.startsWith('!! ') && isLeftover(repo, wtPath, e.slice(3)))).length
}

// Whether an ignored path of a worktree may go with it: under a WORKTREE_JUNK_SEGMENTS directory, at or under a path the user listed in
// `git-sync.disposable`, or a file whose exact content the main tree has at the same path, as with a settings file each new worktree gets a copy of (R72).
// Only ignored paths ever reach this: a listed directory never hides a file git would commit.
function isLeftover(repo, wtPath, p) {
  if (p.split('/').some((segment) => WORKTREE_JUNK_SEGMENTS.has(segment))) return true
  if ((repo.config?.disposable ?? []).some((dir) => p === dir || p.startsWith(`${dir}/`))) return true
  try {
    const [own, main] = [path.join(wtPath, p), path.join(repo.root, p)]
    const [a, b] = [fs.lstatSync(own), fs.lstatSync(main)]
    return a.isFile() && b.isFile() && a.size === b.size && fs.readFileSync(own).equals(fs.readFileSync(main))
  } catch {
    return false
  }
}

// Paths one tree-ish pair differs in, through the `diff-tree` plumbing for the reason `netDiffContained` gives: porcelain `diff.*` config
// (relative, noprefix, external drivers) can't reshape the list. `-z` because a path can hold anything but a NUL.
function changedPaths(repo, from, to) {
  const out = gitRaw(repo.root, ['diff-tree', '-r', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', from, to], {
    env: repo.env,
  })
  return out.split('\0').filter(Boolean)
}

// §5 Stashes, newest first (stash list's own order). A stash commit W has the base as `^1`, the index as `^2` and, for `-u`/`-a`, the untracked
// files as a root commit `^3`; `files` is the union over all three, so a change that is only staged, or only untracked, still counts.
// The base comes from the reflog subject git writes (`WIP on <b>: …`, or `On <b>: …` with `-m`); branch names cannot hold `:`, so the first colon
// ends the name, and `(no branch)` is a detached HEAD.
export function listStashes(repo) {
  const opts = { env: repo.env }
  const out = gitOk(repo.root, ['stash', 'list', '--format=%H %ct %gs'], opts)
  if (out === '') return []
  return out.split('\n').map((line) => {
    const [sha, ct] = line.split(' ', 2)
    const subject = line.slice(sha.length + ct.length + 2)
    const base = /^(?:WIP on|On) ([^:]+):/.exec(subject)?.[1] ?? null
    const baseSha = gitOk(repo.root, ['rev-parse', `${sha}^1`], opts)
    const paths = new Set([...changedPaths(repo, baseSha, sha), ...changedPaths(repo, baseSha, `${sha}^2`)])
    if (git(repo.root, ['rev-parse', '--verify', '-q', `${sha}^3^{commit}`], opts).status === 0) {
      const untracked = gitRaw(repo.root, ['ls-tree', '-r', '--full-tree', '--name-only', '-z', `${sha}^3`], opts)
      for (const p of untracked.split('\0').filter(Boolean)) paths.add(p)
    }
    return { sha, base: base === '(no branch)' ? null : base, baseSha, date: Number(ct), files: paths.size }
  })
}

const PROOF_LABELS = { M1: 'merge or fast-forward', M2: 'rebase or cherry-pick', M3: 'squash' }
function prLabel(pr, trunk) {
  if (pr.state === 'merged-below-tip') return `PR #${pr.number} + ${plural(pr.extra, 'later commit')} already on ${trunk}`
  if (pr.state === 'merged-above-tip') return `PR #${pr.number}, whose head is ${plural(pr.behind, 'commit')} past this tip`
  if (pr.state === 'merged-elsewhere') return `PR #${pr.number} of another branch, which holds this tip`
  if (pr.state === 'merged-stacked') return `PR #${pr.number} into ${pr.base}, which PR #${pr.via} brought into ${trunk}`
  return `PR #${pr.number}`
}
// The superseded reason doubles as the decision-round option's description (`branchOption`), so it says why deleting is safe.
function supersededReason({ files, at }, trunk) {
  if (at) return `superseded: ${files === 1 ? 'its one changed file' : `all ${files} changed files`} landed on origin/${trunk} in ${at.slice(0, 8)}`
  if (files === 0) return `superseded: no changed files since it left ${trunk}`
  if (files === 1) return `superseded: its one changed file is identical on origin/${trunk}`
  return `superseded: all ${files} changed files identical on origin/${trunk}`
}

// One side's branches from `for-each-ref`, keyed by the name after `prefix`. Fields are `%00`-separated and the full refname is kept, so a name like
// `feat/a/b` or `fix-#3` comes back byte for byte, never re-split on whitespace or slashes. `%(upstream:track)` is `[gone]`, `[ahead N]`,
// `[ahead N, behind M]`, `[behind M]` or empty (in sync, or no upstream at all) — LC_ALL=C in `git()` keeps those words unlocalised.
function refsUnder(repo, prefix) {
  const format = ['%(refname)', '%(objectname)', '%(committerdate:unix)', '%(upstream)', '%(upstream:track)'].join('%00')
  const out = gitOk(repo.root, ['for-each-ref', `--format=${format}`, prefix], { env: repo.env })
  const refs = new Map()
  for (const line of out.split('\n').filter(Boolean)) {
    const [refname, sha, date, upstream, track] = line.split('\0')
    refs.set(refname.slice(prefix.length), { sha, date: Number(date), upstream: upstream ? shortRef(upstream) : null, track })
  }
  return refs
}

// The buckets a user can delete a branch from without a merge proof (R48, below).
const UNPROVEN_DELETABLE = new Set(['superseded', 'gone-unproven', 'abandoned'])

// R50, by reflog subject. COMMITTING made a commit on the branch itself: not `cherry-pick --ff`, which says that it only moved, and not the commit that ends a
// merge, whose change is mostly the other side's. MOVING kept or replayed the branch's commits and brought in others; a rebase, by `rebase` or by a
// rebasing `pull`, also names the commit it replayed onto.
const COMMITTING = /^(commit(?! \(merge\))|cherry-pick(?!: fast-forward$)|revert|am)\b/
const MOVING = /^(commit \(merge\): |Branch: renamed |(merge|pull)\b.*: (Fast-forward$|Merge made by ))/
const REBASED_ONTO = /\(finish\): \S+ onto ([0-9a-f]+)$/

// Local branch `name`'s reflog as `{ sha, action }`, newest first: where each entry put the branch, and git's subject for it. Empty when there is none, it
// expired, or the read failed.
function branchReflog(repo, name) {
  const log = git(repo.root, ['reflog', 'show', '--format=%H %gs', `refs/heads/${name}`, '--'], { env: repo.env })
  if (log.status !== 0) return []
  return log.stdout.split('\n').filter(Boolean).map((line) => ({ sha: line.slice(0, line.indexOf(' ')), action: line.slice(line.indexOf(' ') + 1) }))
}

// §5 classification, one record per branch name across `refs/heads/*` and `refs/remotes/origin/*`, minus the trunk and the name `HEAD` on both
// sides (`origin/HEAD` is a symref, and a local `refs/heads/HEAD` is a pathological ref no user means as a branch).
//
// Proof ref: the local trunk when the repo may push, since phase 6 publishes it before `apply` (which re-proves every deletion against
// `origin/<trunk>`, Task 11); `origin/<trunk>` when downgraded or `trunkPrOnly` (the survey's `trunkRules` answer, passed in so it is asked once),
// because that trunk is never pushed here and a proof against it would only offer deletions apply must refuse. Either may be missing (a fresh clone, a pruned remote): then nothing is proven — `mergeProof` throws on a missing ref
// (R12), and no proof is the safe answer, never a crash.
//
// Merged means every present tip is proven (Review Focus 1): this box can have merged `feat` while the other one pushed more onto `origin/feat`, and
// deleting both would lose that work. M4, M5 (a merged PR whose head is at, below or above a tip), M6 (one of another branch) and M7 (one into a branch that
// reached the trunk) only fill in for the tips M1–M3 left unproven, each judged on its own (R43). The same `prList` answers the open-PR check, so it runs for
// every record. When that lookup failed on a GitHub remote (R17), nothing is proven at all: an open PR can't be ruled out, and §5 never offers an open-PR
// branch for deletion, so the record is unproven, with `PR status unknown (gh failed)` appended to the reason. `gh` being absent is the exception — that is
// the machine's standing situation, not a failed check, so M1–M3 stand and the survey's `gh: 'absent'` carries the caveat.
//
// R48: without a merge proof, only the PR lookup can say that nobody has the branch open for review. So when it gave no answer, `gh` absent included, a
// record from a bucket the user could delete it from (`UNPROVEN_DELETABLE`) is `protected` instead: no question offers it, so no pick can name it.
//
// R83: a branch with a copy on `origin` that an open PR uses as its base, or for which that cannot be told (`gh` absent included), is `protected` as well,
// so neither copy is offered for deletion. An `active` one stays `active`, since it may still be pushed. A downgraded repo never deletes on `origin`.
//
// Buckets, first match wins (§5): protected (open PR, R48, locked worktree, mid-rebase/bisect in a worktree, or checked out in this tree — including
// mid-rebase/bisect here, when HEAD reads detached but the branch is still git's to move back onto), merged, superseded (R38: no merge proof, but
// every unproven tip's changed files are identical on `origin/<trunk>`), gone-unproven, abandoned, active.
// `git worktree add -f` can put one branch in several worktrees, so they are grouped per branch: any locked one protects it. `worktree` names the
// first of them; `survey` checks every one for the merged set.
//
// R50: `unstarted` marks a merged record whose local tip is not known to hold the branch's own work. Deleting that branch loses nothing, but its worktree may
// hold the only copy of work nobody has committed yet, so no standing answer removes that worktree. A proof judges the tip, not the branch: a branch
// with no commits yet is M1 when it was cut from the trunk, and M2 or M3 when it was cut from a feature branch that has landed since. So the branch's own
// reflog decides (`ownWork`), and any doubt reads as unstarted, so the mark can also sit on a branch that did commit something. A merged PR of the branch's own
// name settles it before the reflog is asked (R71, `ownPr`), and so does one that M7 proves the tip through. `empty` says that an unstarted branch and its
// worktrees hold no commit found nowhere else (R75).
//
// `ahead` is measured against `origin/<name>` whenever that exists — the ref a branch push would update — not the configured upstream, which may
// be unset (pushed without `-u`) or point elsewhere (a branch tracking `origin/main`); either would hide unpushed work or invent it. Without a
// remote copy it falls back to the upstream's own count, and is 0 with neither. An upstream that is gone leaves nothing to count against, so it is null
// there, not 0. `unpushed` is set only for active records (R4) and never in a downgraded repo, which neither pushes branches nor lists remote-only ones (§6).
//
// `ahead` says what a push would send; `offTrunk` says what a deletion would lose (#935): the commits on the tips a tick deletes (never the remote one in a
// downgraded repo) that `origin/<trunk>` does not hold. An unpushed trunk commit the branch was cut from counts too, so it can overstate the loss but never
// hides one. Only a record from `UNPROVEN_DELETABLE` has it. It is null on any other, and when it cannot be counted.
//
// `prHeld` collects the names whose PRs forbid a done issue to delete them (`issueCheck`): the lookup of their own gave no answer, or R83 holds them. An
// `active` record says so only in the words of its reason.
//
// `only` narrows the answer to one branch, so that `finish` asks GitHub about no other. Each branch is judged by itself, so its record is the same either way.
export function branchRecords(repo, worktrees = listWorktrees(repo), trunkPrOnly = false, prHeld = new Set(), only = null) {
  const opts = { env: repo.env }
  const locals = refsUnder(repo, 'refs/heads/')
  const remotes = refsUnder(repo, 'refs/remotes/origin/')
  locals.delete('HEAD')
  remotes.delete('HEAD')
  const proofRef = repo.downgraded || trunkPrOnly ? `refs/remotes/origin/${repo.trunk}` : `refs/heads/${repo.trunk}`
  const canProve = refExists(repo, proofRef)
  const current = headBranch(repo)
  const mainHeld = current === null ? heldBranch(repo, repo.gitDir) : null
  const wtsByBranch = new Map()
  for (const wt of worktrees.filter((x) => x.branch)) wtsByBranch.set(wt.branch, [...(wtsByBranch.get(wt.branch) ?? []), wt])
  const now = Math.floor(Date.now() / 1000)
  const staleSecs = repo.config.staleDays * 86400

  // R38: superseded is always judged on the published trunk, whichever ref the merge proofs use — content that is only on a local trunk ahead of
  // origin is not yet anywhere the other machine (or a PR) can see.
  const supersedeRef = `refs/remotes/origin/${repo.trunk}`
  const canSupersede = refExists(repo, supersedeRef)
  const offTrunkOf = (shas) => {
    if (!canSupersede) return null
    const count = git(repo.root, ['rev-list', '--count', ...shas, '--not', supersedeRef], opts)
    return count.status === 0 ? Number(count.stdout) : null
  }
  const supersedes = new Map()
  const supersededOf = (sha) => {
    if (!canSupersede) return null
    if (!supersedes.has(sha)) {
      try {
        supersedes.set(sha, supersededProof(repo, sha, supersedeRef))
      } catch (err) {
        if (!(err instanceof GitError)) throw err
        supersedes.set(sha, null)
      }
    }
    return supersedes.get(sha)
  }

  const proofs = new Map()
  const proofOf = (sha) => {
    if (!canProve) return null
    if (!proofs.has(sha)) {
      try {
        proofs.set(sha, mergeProof(repo, sha, proofRef))
      } catch (err) {
        if (!(err instanceof GitError)) throw err
        proofs.set(sha, null)
      }
    }
    return proofs.get(sha)
  }

  // R50: is local branch `name`'s own work in `tip`, where it is now? Only a certain yes counts, so this compares contents and does not reason about history.
  // The reflog must reach back to the branch's creation and hold nothing but own commits and MOVING entries: after a reset, a copy or anything unknown, what
  // the branch committed may be in no commit at all. Then every path its own commits touched must read in `tip` as the last of them left it, which
  // fails for a commit that a rebase dropped or a merge overrode. It must also read differently wherever else the branch's content came from (its starting
  // point, a rebase's new base, the trunk), which fails for work taken back out again or landed before the branch moved on.
  // A tip on the trunk must be an own commit itself, or it can be the trunk moving on. On the trunk means in the proof ref, or once the local trunk's
  // tip: `sync` rebases unpushed trunk commits.
  let trunkTips = null
  const onTrunk = (sha) => {
    trunkTips ??= new Set(branchReflog(repo, repo.trunk).map((e) => e.sha))
    return trunkTips.has(sha) || git(repo.root, ['merge-base', '--is-ancestor', sha, proofRef], opts).status === 0
  }
  const ownWork = (name, tip) => {
    const log = branchReflog(repo, name)
    if (!log.at(-1)?.action.startsWith('branch: Created from ')) return false
    const sources = [log.at(-1).sha]
    const commits = []
    for (const [i, e] of log.slice(0, -1).entries()) {
      const onto = REBASED_ONTO.exec(e.action)?.[1]
      if (COMMITTING.test(e.action)) commits.push({ before: log[i + 1].sha, after: e.sha })
      else if (onto) sources.push(onto)
      else if (!MOVING.test(e.action)) return false
    }
    if (commits.length === 0) return false
    try {
      if (!onTrunk(tip)) sources.push(gitOk(repo.root, ['merge-base', proofRef, tip], opts))
      else if (commits[0].after !== tip) return false
      const brought = sources.map((sha) => new Set(changedPaths(repo, sha, tip)))
      const seen = new Set()
      for (const { before, after } of commits) {
        const changedSince = new Set(changedPaths(repo, after, tip))
        for (const p of changedPaths(repo, before, after)) {
          if (seen.has(p)) continue
          seen.add(p)
          if (changedSince.has(p) || !brought.every((paths) => paths.has(p))) return false
        }
      }
      return seen.size > 0
    } catch (err) {
      if (!(err instanceof GitError)) throw err
      return false
    }
  }

  const names = [...new Set([...locals.keys(), ...remotes.keys()])]
    .filter((n) => n !== repo.trunk && (!repo.downgraded || locals.has(n)) && (only === null || n === only))
    .sort()
  const prs = prLists(repo, names)
  // R43: the PR lookup judges each tip M1–M3 left unproven on its own — a local tip behind the PR's head (M5) while the remote tip is that head (M4)
  // is the common shape — and the record is merged only when every one of them is proven. The record's proof is the local tip's (the remote's when
  // there is no local).
  const lookups = new Map()
  for (const name of names) {
    const pr = prs.get(name) ?? prList(repo, name)
    if (pr.state === 'unavailable') prHeld.add(name)
    const unproven = [...new Set([locals.get(name)?.sha, remotes.get(name)?.sha].filter((sha) => sha && proofOf(sha) === null))]
    lookups.set(name, { pr, unproven, verdicts: new Map(unproven.map((sha) => [sha, prVerdict(repo, pr, sha)])) })
  }
  // R74: what no PR of the branch's own name proves is asked about by commit, all of it in one go. A branch with an open PR, or without an answer, is not.
  const loose = [...lookups.values()].flatMap(({ pr, verdicts }) => (pr.state === 'none' ? [...verdicts].filter(([, v]) => v.state === 'none') : []))
  const linked = commitPrs(repo, [...new Set(loose.map(([sha]) => sha))])
  for (const { pr, verdicts } of lookups.values()) {
    if (pr.state !== 'none') continue
    for (const [sha, v] of verdicts) if (v.state === 'none' && linked.has(sha)) verdicts.set(sha, otherPrVerdict(repo, linked.get(sha).merged, sha))
  }
  // R79, M7: what is still unproven and lies in a stacked PR, of the branch's own name or linked to the tip. The bases of all of them are one question. The
  // branch's own come first, so that R71 sees its own PR where one of them proves the tip.
  const stacked = []
  for (const { pr, verdicts } of lookups.values()) {
    if (pr.state !== 'none') continue
    for (const [sha, v] of verdicts) {
      if (v.state !== 'none') continue
      const held = holdingTip(repo, [...pr.stacked, ...(linked.get(sha)?.stacked ?? [])], sha)
      if (held.length > 0) stacked.push({ verdicts, sha, held })
    }
  }
  const bases = basesOf(repo, stacked.flatMap(({ held }) => held))
  for (const { verdicts, sha, held } of stacked) verdicts.set(sha, stackedVerdict(repo, held, bases))

  // R71: did a PR opened from this very branch, and merged into the trunk, hold its tip? Then the tip is the branch's own work, however its reflog reads. Not
  // for a tip on the trunk: a branch made anew under an old name may have moved there without a commit of its own.
  const ownPr = (name, tip) => {
    const { pr, verdicts } = lookups.get(name)
    if (pr.merged.length + pr.stacked.length === 0 || onTrunk(tip)) return false
    const verdict = verdicts.get(tip) ?? prVerdict(repo, pr, tip)
    if (verdict.state === 'merged-stacked') return pr.stacked.some((own) => own.number === verdict.number)
    return ['merged-at-tip', 'merged-below-tip', 'merged-above-tip'].includes(verdict.state)
  }
  // R75: would deleting local branch `name` and its worktrees lose no commit at all? True when every commit its reflog and theirs name is in the proof ref or
  // below the tip. A worktree made and never used is the common case. A reflog that cannot be read is no yes; an empty one is, as it names nothing.
  const holdsNothing = (name, tip, wts) => {
    const logs = [branchReflog(repo, name).map((e) => e.sha)]
    for (const wt of wts.filter((x) => !x.prunable)) {
      const head = git(wt.path, ['log', '-g', '--format=%H', 'HEAD', '--'], opts)
      if (head.status !== 0) return false
      logs.push(head.stdout.split('\n').filter(Boolean))
    }
    const shas = [...new Set(logs.flat())]
    if (shas.length === 0) return true
    const lost = git(repo.root, ['rev-list', '--stdin', '--max-count=1', '--not', proofRef, tip], { ...opts, input: `${shas.join('\n')}\n` })
    return lost.status === 0 && lost.stdout.trim() === ''
  }

  const basedOn = openBasePrs(repo, repo.downgraded ? [] : names.filter((name) => remotes.has(name)))

  const records = []
  for (const name of names) {
    const l = locals.get(name)
    const rm = remotes.get(name)
    const trackAhead = (track) => Number(/ahead (\d+)/.exec(track)?.[1] ?? 0)
    const gone = l?.track === '[gone]'
    let ahead = 0
    if (l && rm) {
      if (l.upstream === `origin/${name}`) ahead = trackAhead(l.track)
      else if (l.sha !== rm.sha) {
        ahead = Number(gitOk(repo.root, ['rev-list', '--count', `refs/remotes/origin/${name}..refs/heads/${name}`], opts))
      }
    } else if (l) ahead = gone ? null : trackAhead(l.track)
    const local = l ? { sha: l.sha, date: l.date, upstream: l.upstream, gone, ahead } : null
    const remote = rm ? { sha: rm.sha, date: rm.date } : null
    const tips = [local?.sha, remote?.sha].filter(Boolean)
    const { pr, unproven, verdicts } = lookups.get(name)
    const prProof = (sha) => PR_PROOF[verdicts.get(sha)?.state] ?? null
    const unread = pr.state !== 'unavailable' ? null : ghStatus(repo) === 'absent' ? 'gh absent' : 'gh failed'
    const prUnknown = unread === 'gh failed'
    const proof = !prUnknown && unproven.every(prProof) ? (proofOf(tips[0]) ?? prProof(tips[0])) : null
    let reason = proof ? `merged: ${PROOF_LABELS[proof] ?? prLabel(verdicts.get(tips[0]), repo.trunk)} (${proof})` : null
    // #598: each tip also carries its own proof, so a deletion names the proof of the tip it deletes — `proof` above is the local tip's, and a
    // remote tip only a PR proves would otherwise reach apply labelled M1 and never get its PR re-check. Null on both tips of an unmerged record.
    const tipProof = (sha) => (proof ? (proofOf(sha) ?? prProof(sha)) : null)
    if (local) local.proof = tipProof(local.sha)
    if (remote) remote.proof = tipProof(remote.sha)
    // R38: superseded only where nothing proved merged and the PR lookup answered; every tip M1–M6 left unproven must hold, and the first of them
    // (the local one when both are) names the file count.
    const sup = !prUnknown && !proof && unproven.length > 0 ? unproven.map(supersededOf) : null
    const superseded = sup && sup.every(Boolean) ? sup[0] : null

    const wts = wtsByBranch.get(name) ?? []
    const busy = wts.find((x) => x.inProgress)
    const newest = Math.max(local?.date ?? 0, remote?.date ?? 0)
    let bucket
    if (pr.state === 'open') [bucket, reason] = ['protected', `open PR #${pr.number}`]
    else if (wts.some((x) => x.locked)) [bucket, reason] = ['protected', 'checked out in a locked worktree']
    else if (busy) [bucket, reason] = ['protected', `mid-${busy.inProgress} in a worktree`]
    else if (name === current) [bucket, reason] = ['protected', 'checked out in the main tree']
    else if (name === mainHeld?.branch) [bucket, reason] = ['protected', `mid-${mainHeld.op} in the main tree`]
    else if (proof) bucket = 'merged'
    else if (superseded) [bucket, reason] = ['superseded', supersededReason(superseded, repo.trunk)]
    else if (local?.gone) [bucket, reason] = ['gone-unproven', 'remote deleted, not provably merged']
    else if (now - newest > staleSecs) [bucket, reason] = ['abandoned', `${lastCommit(newest)}, over the ${repo.config.staleDays}-day limit`]
    else [bucket, reason] = ['active', lastCommit(newest)]
    const unstarted = bucket === 'merged' && local !== null && !ownPr(name, local.sha) && !ownWork(name, local.sha)
    const empty = unstarted && holdsNothing(name, local.sha, wts)
    if (unstarted) reason = `merged, but may have no commits of its own yet (${local.proof})`
    const held = unread !== null && UNPROVEN_DELETABLE.has(bucket)
    if (held) bucket = 'protected'
    if (prUnknown || held) reason = `${reason}; PR status unknown (${unread})`
    // R83. An active record whose own PR lookup failed already says that nothing about its PRs is known.
    if (remote && !repo.downgraded && bucket !== 'protected' && !(bucket === 'active' && unread !== null)) {
      const based = basedOn.has(name) ? basedOn.get(name) : openBasePr(repo, name)
      if (based !== null) {
        const why = ghStatus(repo) === 'absent' ? 'gh absent' : 'gh failed'
        const note = based === undefined ? `could not read whether an open PR uses it as its base (${why})` : `open PR #${based} uses it as its base`
        reason = `${reason}; ${note}`
        prHeld.add(name)
        if (bucket !== 'active') bucket = 'protected'
      }
    }

    const offTrunk = UNPROVEN_DELETABLE.has(bucket) ? offTrunkOf(repo.downgraded ? [local.sha] : tips) : null

    let unpushed = null
    if (bucket === 'active' && !repo.downgraded && local) {
      if (!remote) unpushed = 'local-only'
      else if (local.ahead > 0) unpushed = 'ahead'
    }
    records.push({
      name,
      local,
      remote,
      bucket,
      proof,
      unstarted,
      empty,
      reason,
      unpushed,
      offTrunk,
      worktree: wts[0]?.path ?? null,
      openPr: pr.state === 'open' ? pr.number : null,
      superseded,
    })
  }
  return records
}

// The PR-title rule the repo's `ci / pr-title` check enforces: `!` (a breaking change) belongs to the release-cutting types only.
const PR_TITLE_RELEASE = /^(feat|fix|perf)(\([a-z0-9-]+\))?!?: .+/
const PR_TITLE_OTHER = /^(docs|chore|test|refactor|ci|build)(\([a-z0-9-]+\))?: .+/
export const prTitleOk = (title) => PR_TITLE_RELEASE.test(title) || PR_TITLE_OTHER.test(title)

// What a PR-only trunk's local-only commits would travel as: a branch named for the trunk and the local minute (computed here once, so the question
// shows exactly the name the plan carries), and a PR title that is the lone commit's own subject when that already passes the title rule — the
// squash commit then keeps the author's words — else a generic chore title. `n` reads plural even at 1: a failing lone subject is the only way to get
// there, and singular wording for it is not worth a branch of its own.
function carryOf(r, trunkAhead) {
  const trunkRef = `refs/heads/${r.trunk}`
  const log = gitOk(r.root, ['log', '--reverse', '--format=%H%x00%s', `refs/remotes/origin/${r.trunk}..${trunkRef}`], { env: r.env })
  const commits = log === '' ? [] : log.split('\n').map((line) => {
    const [sha, subject] = line.split('\0')
    return { sha, subject }
  })
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const branch = `sync/${r.trunk}-${localYmd(now.getTime() / 1000)}-${pad(now.getHours())}${pad(now.getMinutes())}`
  const title = commits.length === 1 && prTitleOk(commits[0].subject) ? commits[0].subject : `chore(git-sync): carry ${commits.length} local ${r.trunk} commits`
  return { branch, tip: gitOk(r.root, ['rev-parse', trunkRef], { env: r.env }), ahead: trunkAhead, commits, title }
}

// How long an issue must have been closed before its branch may go: a session that has just closed it may still be finishing up in the worktree (R66).
const ISSUE_REST_SECS = 86_400

// R66: what keeps a branch although its issue is closed as completed, or null: nobody with write access is known to have closed it (R85), the closing is too
// recent, or a tip is not work on that issue: made after the closing, or before the issue existed, when the number matches by accident. `tipDates` are
// committer dates, since an amend and a rebase keep the author's. All times are epoch seconds. A closing in the future is a clock behind GitHub's, and too
// recent as well.
export function issueHold(number, { createdAt, closedAt, byWriter }, tipDates, now) {
  if (byWriter !== true) return `issue #${number} closed, but not by someone with write access`
  if (now - closedAt < ISSUE_REST_SECS) return `issue #${number} closed less than 24 hours ago`
  if (tipDates.some((date) => date > closedAt)) return `issue #${number} closed, but the branch has a later commit`
  if (tipDates.some((date) => date < createdAt)) return `issue #${number} closed, but the branch is older than the issue`
  return null
}

// R66, `survey --source github`: which branches are finished because the issue they are named after is. It is no merge proof, so a branch keeps its bucket, and
// the done ones are listed in `issueDoneSet` as the merged ones are in `mergedSet`. A merged branch whose worktrees are all clean is never done: it has its own
// question, and a user who keeps it there keeps it. One with a dirty worktree is in no merged set, and may be done (R77). A branch whose open PR could not be
// ruled out, or that an open PR is or may be based on (`prHeld`), is not. A branch that is only on `origin` is judged on that tip (R78); a protected one of
// those is not even asked about. Every worktree on a done branch is clean, ignored files counted, or can be saved (`worktreesHold`). Returns the records with
// their `issue`, and what `report` says about the lookup itself.
function issueCheck(repo, records, worktrees, prHeld) {
  const off = repo.remoteKind !== 'github' ? 'origin is not on GitHub' : ghStatus(repo) === 'absent' ? 'gh absent' : null
  const holdersOfRec = (rec) => worktrees.filter((wt) => wt.branch === rec.name)
  const asks = (rec) => {
    if (issueNumberOf(rec.name) === null) return false
    if (rec.bucket === 'merged') return rec.local !== null && holdersOfRec(rec).some((wt) => wt.dirty !== 0)
    return rec.local !== null || rec.bucket !== 'protected'
  }
  const numbers = off === null ? [...new Set(records.filter(asks).map((rec) => issueNumberOf(rec.name)))] : []
  const answers = issueLookup(repo, numbers)
  const now = Math.floor(Date.now() / 1000)
  const branches = records.map((rec) => {
    const number = issueNumberOf(rec.name)
    if (number === null) return rec
    const closed = asks(rec) && rec.bucket !== 'protected' ? answers.get(number) : null
    if (!closed) return { ...rec, issue: { number, done: false, why: null } }
    const early = issueHold(number, closed, [rec.local, rec.remote].filter(Boolean).map((tip) => tip.date), now)
    const held = early === null ? worktreesHold(repo, rec, holdersOfRec(rec), closed.closedAt) : null
    const why = early ?? (held === null ? null : `issue #${number} closed, but ${held}`)
    const reason = why === null ? rec.reason : `${rec.reason}; ${why}`
    return { ...rec, reason, issue: { number, done: why === null && !prHeld.has(rec.name), why } }
  })
  const unanswered = numbers.filter((number) => !answers.has(number)).length
  const issueWarnings = off !== null ? [`issue check was off: ${off}`] : unanswered > 0 ? [`issue check gave no answer for ${unanswered} issue(s)`] : []
  return { branches, issueDoneSet: branches.filter((rec) => rec.issue?.done).map((rec) => rec.name), issueWarnings }
}

const IN_USE = 'its worktree is in use'
const USED_RECENTLY = 'its worktree was used in the last 24 hours'

// R77: what about the worktrees of a branch keeps it although its issue is done, or null. A process in any of them does. Where one is dirty, each of them must
// also be unused for a day, the clean ones too, and everything in each dirty one must fit into a commit. That commit keeps no reflog, so a merged branch that
// may have no work of its own (R50) needs `empty` as well. The look inside comes last: it reads every file.
function worktreesHold(repo, rec, holders, closedAt) {
  const running = processesText(holders)
  if (holders.some(busyTree)) return `${IN_USE}${running ? `: ${running}` : ''}`
  const dirty = holders.filter((wt) => wt.dirty !== 0)
  if (dirty.length === 0) return null
  if (!holders.every(idleTree)) return USED_RECENTLY
  if (rec.unstarted && !rec.empty) return 'the branch or its worktree may hold a commit found nowhere else'
  for (const wt of dirty) {
    const { why } = inspectWorktree(repo, wt.path, closedAt)
    if (why !== undefined) return `its worktree ${why}`
  }
  return null
}

// What to say of worktrees that `busyTree` keeps, or null when it keeps none of them.
function busyText(wts) {
  if (wts.some((wt) => wt.inUse === true)) return `a process runs in its worktree: ${processesText(wts)}`
  return wts.some(busyTree) ? 'could not tell whether a process runs in its worktree' : null
}

// A record whose reason also says that somebody may still be using its worktree (R75), where that is what keeps the branch and the reason does not say it yet.
function withUse(rec, worktrees) {
  if (rec.bucket !== 'merged' && !UNPROVEN_DELETABLE.has(rec.bucket)) return rec
  const wts = worktrees.filter((wt) => wt.branch === rec.name && !wt.prunable)
  const why = busyText(wts) ?? (wts.some((wt) => !idleTree(wt)) ? USED_RECENTLY : null)
  return why === null || [IN_USE, USED_RECENTLY].some((text) => rec.reason.includes(text)) ? rec : { ...rec, reason: `${rec.reason}; ${why}` }
}

// What about the worktrees that hold merged branch `rec` keeps it, as a reason code, or null: removing them is part of the one-confirmation deletion. So each
// must be clean and, unless its directory is gone already, idle (R75), and one on an unstarted branch (R50) may go only when that would lose no commit either
// (`empty`). With `rest: false` the last 24 hours do not count, for a caller whose user has just said yes to this very branch.
function mergedHold(rec, holders, { rest = true } = {}) {
  if (holders.some((wt) => wt.dirty !== 0)) return 'worktree-dirty'
  const present = holders.filter((wt) => !wt.prunable)
  if (present.some(busyTree)) return 'worktree-in-use'
  if (rest && !present.every(idleTree)) return 'worktree-used-recently'
  return present.length > 0 && rec.unstarted && !rec.empty ? 'may-hold-commits' : null
}

// Phase 3 (§4): the read-only picture the decision round is built from. Writes nothing itself — `main` mirrors the envelope into survey.json, the
// only state this phase leaves (T7.10). `gh` is read after the branch loop so its cached answer is the loop's own (R13); a remote that isn't GitHub
// never had a PR lookup to run, so it reports `unavailable` without spawning `gh` just to learn that. A merged branch joins `mergedSet` only when
// none of its worktrees keeps it (`mergedHold`): a fresh worktree is one somebody has just made, and its rest tells it from one left behind. The
// decision round's questions are built from this same payload, so what SKILL.md asks and what `plan` later accepts can never disagree.
function survey(ctx, modes = {}) {
  const r = repo(ctx.root, { env: ctx.env })
  const worktrees = listWorktrees(r)
  const rules = trunkRules(r)
  const prHeld = new Set()
  const records = branchRecords(r, worktrees, rules.prOnly, prHeld)
  // Spread into the payload, so that without the flag none of its keys is there.
  const issues = modes.source === 'github' ? issueCheck(r, records, worktrees, prHeld) : { branches: records }
  const branches = issues.branches.map((rec) => withUse(rec, worktrees))
  const stashes = listStashes(r)
  const trunkAhead =
    refExists(r, `refs/heads/${r.trunk}`) && refExists(r, `refs/remotes/origin/${r.trunk}`)
      ? Number(gitOk(r.root, ['rev-list', '--count', `refs/remotes/origin/${r.trunk}..refs/heads/${r.trunk}`], { env: r.env }))
      : 0
  const gh = r.remoteKind === 'github' ? ghStatus(r) : 'unavailable'
  // R59: a held trunk was not rebased, and its `reset --keep` would meet the uncommitted files, so there is no carry to offer.
  const held = Boolean(readState(ctx, 'sync')?.held)
  const carry = rules.prOnly && !r.downgraded && trunkAhead > 0 && !held ? carryOf(r, trunkAhead) : null
  const mergedSet = branches
    .filter((b) => b.bucket === 'merged' && mergedHold(b, worktrees.filter((wt) => wt.branch === b.name)) === null)
    .map((b) => b.name)
  const payload = {
    trunk: r.trunk,
    remoteKind: r.remoteKind,
    pushAllowed: r.pushAllowed,
    downgraded: r.downgraded,
    staleDays: r.config.staleDays,
    gh,
    trunkPrOnly: rules.prOnly,
    trunkPrOnlyReason: rules.reason,
    trunkAhead,
    carry,
    branches,
    worktrees,
    stashes,
    mergedSet,
    ...issues,
    branches,
  }
  return { ...payload, ...rounds(payload, modes) }
}

// AskUserQuestion's limits: 4 questions per call, 4 options per question, a header of at most 12 characters.
const PER_CALL = 4
const PER_QUESTION = 4

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const daysOld = (epoch) => Math.max(0, Math.floor((Date.now() / 1000 - epoch) / 86400))
const lastCommit = (epoch) => `last commit ${daysOld(epoch) === 0 ? 'today' : `${plural(daysOld(epoch), 'day')} ago`}`

// What a bucket is called where the user reads it (R70). `active` only ever meant "not merged, and not old yet", but it read as "somebody works on this",
// so the three unproven buckets are all `unmerged` and the reason beside it says which one. The ids in the state files stay as they are.
const BUCKET_LABELS = { active: 'unmerged', abandoned: 'unmerged', 'gone-unproven': 'unmerged' }
const bucketLabel = (bucket) => BUCKET_LABELS[bucket] ?? bucket

function chunks(xs, n) {
  const out = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

// Everything the decision round may ask about, in one place, so `rounds` (what is offered) and `buildPlan` (what an answer may name) are the same
// predicate and can't drift apart. Superseded (R38) has its own question. Asked: abandoned and gone-unproven only — protected and active are never
// offered for deletion (§5). Push: only
// records the survey flagged `unpushed`, and none at all when downgraded (§6). Worktrees: one that is dirty, detached, or on a branch outside the
// merged set — a clean one on a merged-set branch goes with its branch instead. Locked and mid-rebase/bisect ones are never touched (§5, R18), and a
// prunable one only needs the metadata prune apply runs anyway. Nor is one that a process runs in (R75). A branch whose issue is done (R66) is a pool of its
// own that no question offers, whatever its bucket: it and its worktrees leave every other pool here, so no answer, standing or given, can name them a second
// time.
function offered(survey) {
  const byName = new Map(survey.branches.map((b) => [b.name, b]))
  const inSet = new Set(survey.mergedSet)
  const done = new Set(survey.issueDoneSet)
  const open = survey.branches.filter((b) => !done.has(b.name))
  return {
    byName,
    merged: survey.mergedSet.map((n) => byName.get(n)).filter(Boolean),
    issueDone: survey.branches.filter((b) => done.has(b.name)),
    superseded: open.filter((b) => b.bucket === 'superseded'),
    asked: open.filter((b) => b.bucket === 'abandoned' || b.bucket === 'gone-unproven'),
    push: survey.downgraded ? [] : open.filter((b) => b.unpushed && b.local),
    stashes: survey.stashes,
    worktrees: survey.worktrees.filter(
      (wt) =>
        !wt.locked && !wt.prunable && !wt.inProgress && !busyTree(wt) && !done.has(wt.branch) &&
        (wt.dirty > 0 || wt.branch === null || !inSet.has(wt.branch)),
    ),
  }
}

// Worktrees a branch deletion must take with it: every one holding the branch, bar prunable ones, whose directory is already gone.
const holdersOf = (survey, name) => survey.worktrees.filter((wt) => wt.branch === name && !wt.prunable)

// A branch as an option: its exact name as the label, so an answer maps back without parsing. The commit count answers the question the option
// sits in: `offTrunk` for a deletion without a merge proof, `ahead` for a push, and that one only when there is something it was counted against (a remote
// copy or an upstream), since a local-only branch's 0 would read as "nothing to push". A merged branch loses nothing, so it gets no count. A downgraded
// repo never touches the remote, so a remote copy there is named as kept rather than implied deleted.
function branchOption(survey, rec) {
  const parts = [`${daysOld(Math.max(rec.local?.date ?? 0, rec.remote?.date ?? 0))}d old`]
  if (Number.isInteger(rec.offTrunk)) parts.push(`${plural(rec.offTrunk, 'commit')} not on origin/${survey.trunk}`)
  else if (rec.unpushed && (rec.remote || rec.local.upstream)) parts.push(`${plural(rec.local.ahead, 'commit')} ahead`)
  if (rec.local && rec.remote) parts.push(survey.downgraded ? 'local+remote (remote kept)' : 'local+remote')
  else parts.push(rec.local ? 'local only' : 'remote only')
  parts.push(rec.reason)
  return { label: rec.name, description: parts.join(', ') }
}

// R19: AskUserQuestion takes 2–4 options per question, so a lone candidate gets this second option meaning "none of these". Git forbids spaces in
// branch names, so neither label can ever collide with a real one; `buildPlan` drops it from an answer.
const SENTINELS = {
  asked: { label: 'Keep all', description: 'Delete nothing from this list' },
  'merged-pick': { label: 'Keep all', description: 'Delete nothing from this list' },
  superseded: { label: 'Keep all', description: 'Delete nothing from this list' },
  push: { label: 'Push none', description: 'Push nothing' },
}

// Fills 4-option chunks in candidate order and, when that would leave a lone last option (R19), moves one over from the chunk before: 5 → 3/2,
// 9 → 4/3/2, 13 → 4/4/3/2. Only a list of exactly one stays a single-option chunk, which the caller pads with its sentinel.
function balancedChunks(xs) {
  const parts = chunks(xs, PER_QUESTION)
  if (parts.length > 1 && parts.at(-1).length === 1) parts.at(-1).unshift(parts.at(-2).pop())
  return parts
}

// A multiSelect over branches, split into chunks `<prefix>:0..n-1` so a long list still fits the tool.
function branchChunks(survey, recs, prefix, header, ask) {
  const parts = balancedChunks(recs)
  return parts.map((part, i) => {
    const options = part.map((rec) => branchOption(survey, rec))
    if (options.length === 1) options.push(SENTINELS[prefix])
    return { id: `${prefix}:${i}`, header, question: parts.length > 1 ? `${ask} (${i + 1} of ${parts.length})` : ask, multiSelect: true, options }
  })
}

function stashQuestion(survey, s) {
  const lost = plural(s.files, 'changed file')
  return {
    id: `stash:${s.sha}`,
    header: 'Stash',
    question: `Stash ${s.sha.slice(0, 7)} on ${s.base ?? 'a detached HEAD'}, ${lost}, ${daysOld(s.date)}d old: what should happen to it?`,
    multiSelect: false,
    options: [
      !survey.downgraded && { label: 'Branch + push', description: 'Commit it onto a new branch at its base and push that branch' },
      { label: 'Branch, local', description: 'Commit it onto a new local branch at its base, not pushed' },
      { label: 'Drop', description: `Discard it; its ${lost} will be lost` },
      { label: 'Keep stash', description: 'Leave it in the stash list' },
    ].filter(Boolean),
  }
}

const worktreeText = (wt) =>
  `${wt.path} (${wt.branch ? `on ${wt.branch}` : `detached at ${wt.head?.slice(0, 7)}`}, ${wt.dirty > 0 ? plural(wt.dirty, 'changed file') : 'clean'})`

// Remove names what goes with the worktree (R14: ignored files count, so the wording says so). A clean detached one can still hold the only ref
// to commits made there — its HEAD reflog is deleted with it — so that case says as much rather than "nothing is lost".
function worktreeQuestion(survey, wt) {
  const rec = wt.branch ? survey.branches.find((b) => b.name === wt.branch) : null
  let remove
  if (wt.dirty > 0) remove = `${plural(wt.dirty, 'changed or ignored file')} will be lost`
  else if (wt.branch) remove = `Clean; nothing is lost`
  else remove = 'Clean, but commits reachable only from its HEAD become unreachable'
  if (rec?.unstarted) remove += `; branch ${wt.branch}, which is merged but may have no commits of its own yet, is deleted with it`
  else if (rec?.bucket === 'merged') remove += `; merged branch ${wt.branch} is deleted with it`
  else if (wt.branch) remove += `; branch ${wt.branch} is kept`
  return {
    id: `worktree:${wt.path}`,
    header: 'Worktree',
    question: `Worktree ${worktreeText(wt)}: keep or remove it?`,
    multiSelect: false,
    options: [
      { label: 'Keep', description: 'Leave the worktree as it is' },
      { label: 'Remove', description: remove },
    ],
  }
}

// §7's decision round, in the fixed order carry → merged → superseded → asked → push → stashes → worktrees, packed into calls of at most 4 questions without reordering
// (SKILL.md asks them back to back). "Let me pick" on the merged question opens `followups.merged`, which is packed the same way. The merged counts
// are exactly what `buildPlan` would emit for "Delete all": remote copies only where a remote delete is allowed, worktrees bar prunable ones.
export function rounds(survey, modes = {}) {
  const full = offered(survey)
  const auto = autoAnswers(survey, full, modes)
  const o = withoutAuto(full, auto)
  const questions = []
  // First: it is about the trunk itself, the most consequential thing the run does, so it is not left to scroll past after the housekeeping.
  if (survey.carry) {
    const { branch, ahead, title } = survey.carry
    questions.push({
      id: 'carry',
      header: 'PR-only',
      question: `${survey.trunk} only accepts pull requests here and ${plural(ahead, 'local commit')} ${ahead === 1 ? 'is' : 'are'} not on origin. Move them to ${branch} and open a PR?`,
      multiSelect: false,
      options: [
        { label: 'Open a PR', description: `push ${branch}, reset local ${survey.trunk} to origin/${survey.trunk}, open "${title}"` },
        { label: `Leave on ${survey.trunk}`, description: 'keep them local; nothing is pushed' },
      ],
    })
  }
  if (o.merged.length > 0) {
    const remotes = survey.downgraded ? 0 : o.merged.filter((b) => b.remote).length
    const wts = o.merged.reduce((n, b) => n + holdersOf(survey, b.name).length, 0)
    const counts = `${plural(o.merged.length, 'branch', 'branches')}, ${plural(remotes, 'remote copy', 'remote copies')}, ${plural(wts, 'worktree')}`
    questions.push({
      id: 'merged',
      header: 'Merged',
      question: `Delete the branches proven merged into ${survey.trunk}: ${counts}?`,
      multiSelect: false,
      options: [
        { label: 'Delete all', description: counts },
        { label: 'Let me pick', description: 'Choose which merged branches to delete in a follow-up question' },
        { label: 'Keep all', description: 'Delete none of them' },
      ],
    })
  }
  const supersededAsk = `Delete which branches whose changes are already on origin/${survey.trunk}? Ticked ones are deleted.`
  questions.push(...branchChunks(survey, o.superseded, 'superseded', 'Superseded', supersededAsk))
  questions.push(...branchChunks(survey, o.asked, 'asked', 'Unmerged', 'Delete which unmerged branches? Ticked ones are deleted.'))
  questions.push(...branchChunks(survey, o.push, 'push', 'Push', 'Push which branches to origin with an upstream? Ticked ones are pushed.'))
  questions.push(...o.stashes.map((s) => stashQuestion(survey, s)))
  questions.push(...o.worktrees.map((wt) => worktreeQuestion(survey, wt)))
  const picks = branchChunks(survey, o.merged, 'merged-pick', 'Merged', 'Delete which merged branches? Ticked ones are deleted, with their clean worktrees.')
  const autoModes = { merged: modes.merged === true, clean: modes.clean === true, ...(modes.source ? { source: modes.source } : {}) }
  if (modes.noQuestions === true) {
    return { rounds: [], followups: { merged: [] }, unattended: {}, auto, autoModes: { ...autoModes, noQuestions: true }, unasked: unaskedLines(survey, o) }
  }
  return { rounds: chunks(questions, PER_CALL), followups: { merged: chunks(picks, PER_CALL) }, unattended: unattended(survey, full), auto, autoModes }
}

// R70: with `--no-questions` nobody is asked, so whatever the auto answers did not take is kept, and these lines tell the user so in the report's
// "Not asked": one per question left out, in the order of the round. `unattended` is empty in this mode, since its preset takes dirty worktrees with it.
function unaskedLines(survey, o) {
  const names = (what, recs) => (recs.length > 0 ? [`${what}: ${recs.map((b) => b.name).join(', ')}`] : [])
  return [
    ...(survey.carry ? [`${plural(survey.carry.ahead, 'local commit')} on ${survey.trunk} kept local: no PR opened`] : []),
    ...names(`merged into ${survey.trunk}, not deleted`, o.merged),
    ...names(`changes already on origin/${survey.trunk}, not deleted`, o.superseded),
    ...names('unmerged, not deleted', o.asked),
    ...names('unmerged, not pushed', o.push),
    ...o.stashes.map((s) => `stash kept: ${s.sha.slice(0, 7)} (on ${s.base ?? 'a detached HEAD'}, ${plural(s.files, 'changed file')})`),
    ...o.worktrees.map((wt) => `worktree kept: ${worktreeText(wt)}`),
    // R80: one that a process runs in is in no question, so nothing above names it.
    ...survey.worktrees.filter((wt) => wt.inUse === true).map((wt) => `worktree kept: ${worktreeText(wt)} — a process runs there: ${processesText([wt])}`),
  ]
}

// The opt-in standing answers (`survey --auto-merged --auto-clean --source github`), for a user who wants the safe cleanup done without being asked even when
// a question tool exists. Unlike `unattended` they never lose uncommitted work: a dirty worktree is always left as a question. No standing answer, `unattended`
// included, takes a worktree somebody used in the last 24 hours (R75).
//   merged: every branch proven merged goes (its clean worktrees with it, as in "Delete all"), bar an unstarted one in a worktree (R50) that is not `empty`.
//   clean: a clean worktree on a branch that is superseded, abandoned or gone-unproven is removed, branch kept — never an active or protected branch's
//   (a live run may be using it), never a detached one (its HEAD may be the only ref to its commits). A superseded branch whose worktrees are ALL
//   clean is deleted too, since its changes are already on origin/<trunk> (apply re-proves that, `supersededOnOrigin`); abandoned and gone-unproven
//   branches are never auto-deleted, because nothing proves their content is elsewhere.
//   issueDone: every branch of `issueDoneSet`, which only `--source github` fills. That flag is the user's approval, so there is no mode to look at (R66).
// Built from `offered` like the questions, so `buildPlan` accepts them by construction. `plan` folds them into the user's answers.
function autoAnswers(survey, o, modes) {
  const auto = {}
  if (modes.merged === true && o.merged.length > 0) auto.merged = 'all'
  if (o.issueDone.length > 0) auto.issueDone = o.issueDone.map((b) => b.name)
  if (modes.clean === true) {
    const eligible = new Set(['superseded', 'abandoned', 'gone-unproven'])
    const wts = o.worktrees.filter((wt) => wt.dirty === 0 && idleTree(wt) && wt.branch && eligible.has(o.byName.get(wt.branch)?.bucket))
    if (wts.length > 0) auto.worktrees = Object.fromEntries(wts.map((wt) => [wt.path, 'remove']))
    const gone = new Set(wts.map((wt) => wt.path))
    const sup = o.superseded.filter((b) => holdersOf(survey, b.name).every((wt) => gone.has(wt.path)))
    if (sup.length > 0) auto.superseded = sup.map((b) => b.name)
  }
  return auto
}

// What is left to ask once the auto answers are taken: the questions for those items are not asked at all.
function withoutAuto(o, auto) {
  const sup = new Set(auto.superseded ?? [])
  return {
    ...o,
    merged: auto.merged === 'all' ? [] : o.merged,
    superseded: o.superseded.filter((b) => !sup.has(b.name)),
    worktrees: o.worktrees.filter((wt) => auto.worktrees?.[wt.path] === undefined),
  }
}

// The user's answers with the survey's auto answers folded in: lists unite, maps fill what the user left unanswered, a scalar the user gave wins.
export function foldAuto(answers, auto) {
  if (!isPlainObject(answers) || !isPlainObject(auto)) return answers
  const out = { ...answers }
  for (const [key, value] of Object.entries(auto)) {
    if (out[key] === undefined) out[key] = value
    else if (Array.isArray(value) && Array.isArray(out[key])) out[key] = [...new Set([...out[key], ...value])]
    else if (isPlainObject(value) && isPlainObject(out[key])) out[key] = { ...value, ...out[key] }
  }
  return out
}

// R37: the standing answers for a session with no AskUserQuestion. The user approved cleaning up merged work in advance, so the merged set goes, and
// so does every offered worktree on a merged branch — dirty ones included, which takes the branch along with it. Not one on an unstarted branch (R50):
// nothing from it has landed, so its files may be the only copy. Everything else stays unanswered:
// superseded branches too (R38): their content is on the trunk but their commits are not, which is the user's call,
// which means keep. Built from `offered` like the questions, so `buildPlan` accepts them by construction. The trunk carry is never answered here:
// opening a PR is publishing work, which an absent user has not approved.
function unattended(survey, o) {
  const answers = {}
  if (o.merged.length > 0) answers.merged = 'all'
  const landed = (rec) => rec?.bucket === 'merged' && !rec.unstarted
  const wts = o.worktrees.filter((wt) => wt.branch && idleTree(wt) && landed(o.byName.get(wt.branch)))
  if (wts.length > 0) answers.worktrees = Object.fromEntries(wts.map((wt) => [wt.path, 'remove']))
  return answers
}

const ANSWER_KEYS = new Set(['carry', 'merged', 'issueDone', 'superseded', 'asked', 'push', 'stashes', 'worktrees'])
const STASH_CHOICES = new Set(['branch-push', 'branch-local', 'drop', 'keep'])
const WORKTREE_CHOICES = new Set(['keep', 'remove'])
// §10.9: stash actions, worktree removals, branch pushes, remote deletions, local deletions. Stash first so a stash's branch exists before anything
// else runs; worktrees before branches because git refuses to delete a branch a worktree still holds; remote before local so the local copy — the
// recovery point — is the last thing to go. The trunk carry is last of all: it rewrites the one branch every earlier action may have proved against.
const ACTION_RANK = { 'stash-branch': 0, 'stash-drop': 0, 'remove-worktree': 1, 'push-branch': 2, 'delete-remote': 3, 'delete-local': 4, 'carry-trunk': 5 }
const inRankOrder = (actions) => [...actions].sort((a, b) => ACTION_RANK[a.kind] - ACTION_RANK[b.kind])
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)

// The deletions of branch `rec`. #598: each one carries its own tip's proof; `?? rec.proof` keeps a survey.json written before per-tip proofs planning as it
// did. `onRemote` is what the caller adds to the one on origin.
function branchDeletions(rec, basis, downgraded, onRemote = {}) {
  const why = (tip) => {
    if (basis === 'merged') return { basis, proof: tip.proof ?? rec.proof }
    return basis === 'issue-done' ? { basis, issue: rec.issue.number } : { basis }
  }
  return [
    ...(rec.remote && !downgraded ? [{ kind: 'delete-remote', target: rec.name, expectTip: rec.remote.sha, ...why(rec.remote), ...onRemote }] : []),
    ...(rec.local ? [{ kind: 'delete-local', target: rec.name, expectTip: rec.local.sha, ...why(rec.local) }] : []),
  ]
}

// The removal of `wt`, on branch `rec` when it is on one. R61: on a merged branch it carries the `merged` basis, dirty or clean, picked or not, so that `apply`
// proves the merge on origin before the files go. Any other claims nothing.
const worktreeRemoval = (wt, rec) => {
  const action = { kind: 'remove-worktree', target: wt.path, expectTip: wt.head, force: wt.dirty > 0, expectDirty: wt.dirty }
  if (rec?.bucket !== 'merged') return action
  return { ...action, basis: 'merged', proof: [rec.local, rec.remote].find((tip) => tip?.sha === wt.head)?.proof ?? rec.proof }
}

// Answers → plan actions (§7). The answers file is JSON the SKILL layer writes from the model's reading of AskUserQuestion, so it is validated as
// strictly as untrusted input: every name, sha and path must be one a question offered for that very choice, or the whole plan stops with
// `bad-answers` — a typo must never turn into deleting something nobody was asked about. A missing answer means keep (§7).
//
// Each action carries `expectTip` as the survey saw it (a worktree's HEAD, a stash's own sha) so apply can refuse anything that moved since; apply
// still re-proves every merged deletion itself (R16), `proof` being the survey's proof of that action's own tip (R42), which only decides whether
// apply may lean on the PR lookup. A remote copy is deleted only where the repo
// may touch its remote (§6). A worktree the user removes takes its branch along only when that branch is merged and no other worktree still holds it.
export function buildPlan(survey, answers) {
  const bad = (why, value) => {
    throw new Stop('bad-answers', { why, value })
  }
  if (!isPlainObject(answers)) bad('answers must be a JSON object', answers)
  for (const key of Object.keys(answers)) if (!ANSWER_KEYS.has(key)) bad('unknown answer key', key)
  const o = offered(survey)

  // A sentinel (R19) names no branch, so it is dropped wherever it appears — alone it is an empty answer, beside real names it adds nothing.
  const pick = (key, pool, sentinel) => {
    const list = answers[key]
    if (list === undefined) return []
    if (!Array.isArray(list)) bad(`${key} must be a list of branch names`, list)
    const allowed = new Map(pool.map((b) => [b.name, b]))
    const seen = new Set()
    return list.filter((name) => name !== sentinel).map((name) => {
      if (typeof name !== 'string' || !allowed.has(name)) bad(`${key} names a branch it was not offered`, name)
      if (seen.has(name)) bad(`${key} names a branch twice`, name)
      seen.add(name)
      return allowed.get(name)
    })
  }
  const choices = (key, allowedKeys, allowedValues) => {
    const map = answers[key] === undefined ? {} : answers[key]
    if (!isPlainObject(map)) bad(`${key} must be an object`, map)
    for (const [k, v] of Object.entries(map)) {
      if (!allowedKeys.has(k)) bad(`${key} names something it was not offered`, k)
      if (!allowedValues.has(v)) bad(`${key} has an unknown choice`, v)
    }
    return map
  }

  let merged
  if (answers.merged === 'all') merged = o.merged
  else if (answers.merged === 'none') merged = []
  else merged = pick('merged', o.merged, SENTINELS['merged-pick'].label)
  const issueDone = pick('issueDone', o.issueDone)
  const superseded = pick('superseded', o.superseded, SENTINELS.superseded.label)
  const asked = pick('asked', o.asked, SENTINELS.asked.label)
  if (survey.downgraded && Array.isArray(answers.push) && answers.push.length > 0) bad('a downgraded repo pushes no branches', answers.push)
  const push = pick('push', o.push, SENTINELS.push.label)
  const stashAnswers = choices('stashes', new Set(o.stashes.map((s) => s.sha)), STASH_CHOICES)
  if (survey.downgraded && Object.values(stashAnswers).includes('branch-push')) bad('a downgraded repo pushes no branches', 'branch-push')
  const wtAnswers = choices('worktrees', new Set(o.worktrees.map((wt) => wt.path)), WORKTREE_CHOICES)
  if (answers.carry !== undefined && answers.carry !== 'pr' && answers.carry !== 'keep') bad('carry must be pr or keep', answers.carry)
  if (answers.carry === 'pr' && !survey.carry) bad('carry was not offered', answers.carry)

  const actions = []
  const deleting = new Set()
  const deleteBranch = (rec, basis) => {
    if (deleting.has(rec.name)) return
    deleting.add(rec.name)
    // R66: with no proof that the work landed, the copy on origin may go only while the local branch is where the survey saw it. Null: there was none (R78).
    // A merged branch is done only when a worktree of it is saved first, and then its copy on origin waits for that removal in the same way (R77).
    const onRemote = o.issueDone.includes(rec) ? { localTip: rec.local?.sha ?? null } : {}
    actions.push(...branchDeletions(rec, basis, survey.downgraded, onRemote))
  }
  // On a branch whose issue is done a removal names the issue and the branch, which `apply` checks again (R66), and a dirty one there is saved first, on either
  // basis (R77). A merged branch is done only when a worktree of it is saved, so there the clean ones name both as well. On any other branch, or detached, it
  // is the user's pick.
  const removalOf = (wt) => {
    const rec = o.byName.get(wt.branch)
    const action = worktreeRemoval(wt, rec)
    if (!o.issueDone.includes(rec)) return action
    return { ...action, basis: action.basis ?? 'issue-done', issue: rec.issue.number, branch: rec.name, ...(wt.dirty !== 0 && { save: true }) }
  }

  for (const rec of merged) {
    for (const wt of holdersOf(survey, rec.name)) actions.push(removalOf(wt))
    deleteBranch(rec, 'merged')
  }
  for (const rec of issueDone) {
    for (const wt of holdersOf(survey, rec.name)) actions.push(removalOf(wt))
    deleteBranch(rec, rec.bucket === 'merged' ? 'merged' : 'issue-done')
  }
  for (const rec of superseded) deleteBranch(rec, 'superseded')
  for (const rec of asked) deleteBranch(rec, 'picked')
  for (const rec of push) actions.push({ kind: 'push-branch', target: rec.name, expectTip: rec.local.sha })
  for (const s of o.stashes) {
    const choice = stashAnswers[s.sha]
    if (choice === 'branch-push' || choice === 'branch-local') {
      actions.push({ kind: 'stash-branch', target: s.sha, expectTip: s.sha, push: choice === 'branch-push', baseSha: s.baseSha })
    } else if (choice === 'drop') actions.push({ kind: 'stash-drop', target: s.sha, expectTip: s.sha })
  }
  const removed = new Set(o.worktrees.filter((wt) => wtAnswers[wt.path] === 'remove').map((wt) => wt.path))
  for (const wt of o.worktrees.filter((x) => removed.has(x.path))) {
    actions.push(removalOf(wt))
  }
  for (const wt of o.worktrees.filter((x) => removed.has(x.path) && x.branch)) {
    const rec = o.byName.get(wt.branch)
    if (rec?.bucket === 'merged' && holdersOf(survey, rec.name).every((x) => removed.has(x.path))) deleteBranch(rec, 'merged')
  }
  if (answers.carry === 'pr') {
    const { branch, tip, title, commits } = survey.carry
    actions.push({ kind: 'carry-trunk', target: branch, expectTip: tip, title, commits })
  }
  // Array#sort is stable, so within one kind the answers' own order survives.
  return inRankOrder(actions)
}

// Phase 4 (§7): the plan for the answers in `answersFile` (none → `{}`, an empty plan; `-` → stdin), or with `unattended` for the survey's own
// `unattended` answers, built against the survey.json this run's survey wrote — the plan is only meaningful against the exact tips that survey saw,
// so without one there is nothing to build against. R41: stdin and `--unattended` exist so the model never writes a file under `.git/`.
function plan(ctx, answersFile, unattended) {
  let answers = {}
  if (answersFile !== null) {
    try {
      answers = JSON.parse(fs.readFileSync(answersFile === '-' ? 0 : answersFile, 'utf8'))
    } catch (err) {
      throw new Stop('bad-answers', { why: 'answers file unreadable or not JSON', file: answersFile, error: err.message })
    }
  }
  const surveyed = readState(ctx, 'survey')
  if (!surveyed?.ok) throw new Stop('no-survey', { stateDir: ctx.stateDir })
  if (unattended) answers = surveyed.unattended ?? {}
  return { actions: buildPlan(surveyed, foldAuto(answers, surveyed.auto)) }
}

// The package manager (`cmd`) and install arguments of the Node project at `root`, by its lockfile.
function nodePackageManager(root) {
  return NODE_LOCKFILES.find(({ file }) => fs.existsSync(path.join(root, file))) ?? NO_NODE_LOCKFILE
}

// Root `package.json` scripts, in the fixed order the brief wants them run: typecheck (else
// type-check, never both), lint, test — whichever exist. `null`, not `[]`, when none exist at all,
// so `discoverChecks` can tell "a package.json with nothing to run" from "no package.json" and fall
// through to the Makefile the same way either way.
function nodeChecks(root) {
  const pkgPath = path.join(root, 'package.json')
  if (!fs.existsSync(pkgPath)) return null
  let scripts
  try {
    scripts = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))?.scripts ?? {}
  } catch {
    return null
  }
  const names = []
  if (typeof scripts.typecheck === 'string') names.push('typecheck')
  else if (typeof scripts['type-check'] === 'string') names.push('type-check')
  if (typeof scripts.lint === 'string') names.push('lint')
  if (typeof scripts.test === 'string') names.push('test')
  if (names.length === 0) return null
  const { cmd } = nodePackageManager(root)
  return names.map((name) => ({ name, cmd, args: ['run', name], shell: false }))
}

// A root Makefile with a `lint:` and/or `test:` target line — checked by literal prefix, not
// parsed, since that's all the brief asks for. `null` when neither target exists, same reason as
// `nodeChecks`: an uninteresting Makefile (only `build:`, say) must still fall through to pytest.
function makeChecks(root) {
  const makefilePath = path.join(root, 'Makefile')
  if (!fs.existsSync(makefilePath)) return null
  const lines = fs.readFileSync(makefilePath, 'utf8').split('\n')
  const names = ['lint', 'test'].filter((target) => lines.some((line) => line.startsWith(`${target}:`)))
  if (names.length === 0) return null
  return names.map((name) => ({ name, cmd: 'make', args: [name], shell: false }))
}

// The last fallback: a Python project with pytest configured, either via `pytest.ini` or a
// `[tool.pytest` section of `pyproject.toml` (the exact prefix the brief names — good enough to
// catch `[tool.pytest.ini_options]` without a TOML parser). `uv.lock` picks `uv run` over a bare
// interpreter, mirroring the Node side's lockfile-driven package-manager choice. That interpreter is `python3`, the one name Debian, Ubuntu and Homebrew
// install, and `python` only where there is no `python3`; with neither the check is still made, and fails with 127 rather than passing unseen.
function pytestChecks(root, env) {
  const hasIni = fs.existsSync(path.join(root, 'pytest.ini'))
  const pyprojectPath = path.join(root, 'pyproject.toml')
  const hasPyprojectSection = fs.existsSync(pyprojectPath) && fs.readFileSync(pyprojectPath, 'utf8').includes('[tool.pytest')
  if (!hasIni && !hasPyprojectSection) return null
  const useUv = fs.existsSync(path.join(root, 'uv.lock'))
  return useUv
    ? [{ name: 'test', cmd: 'uv', args: ['run', 'pytest', '-q'], shell: false }]
    : [{ name: 'test', cmd: onPath(root, env, 'python3') ? 'python3' : 'python', args: ['-m', 'pytest', '-q'], shell: false }]
}

// Whether a check run in `root` with `env` would find `cmd` as a command. A relative or empty PATH entry counts from the check's own directory.
function onPath(root, env, cmd) {
  return (env.PATH ?? '').split(path.delimiter).some((dir) => {
    const file = path.resolve(root, dir, cmd)
    try {
      fs.accessSync(file, fs.constants.X_OK)
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  })
}

// §9: what `verify` will actually run. `git-sync.checks` (the user's own config) wins outright
// as one `shell: true` check — the one place in this engine a shell is intentional, since the
// command is arbitrary user-authored text, not an argv this engine assembles itself. Otherwise the
// first source that yields at least one check wins: Node, then Makefile, then pytest; a source that
// exists but yields nothing (a package.json with only a `build` script) falls through rather than
// stopping discovery, so a repo mixing a packaging-only package.json with a real Makefile still
// gets its Makefile checks. `env` is the one the checks will run with.
export function discoverChecks(root, config, env = process.env) {
  if (config?.checks) return [{ name: 'custom', cmd: config.checks, args: [], shell: true }]
  return nodeChecks(root) ?? makeChecks(root) ?? pytestChecks(root, env) ?? []
}

// §9: whether an install must run before checks, and why — `null` when none is needed. Node only:
// a Makefile- or pytest-driven repo installs its own dependencies (or doesn't) outside this engine's
// remit. `node_modules` missing wins over a lockfile change when both are true, since either reason
// alone already means "install", and `node_modules-missing` is the more informative of the two.
// `install-pending` comes last: it is what an earlier run left owed (R53), and the other two say more about why.
// `verify` asks only when the Node source supplied the checks it chose, so a package.json alone never triggers it.
export function installFor(root, startHead, head, ctx) {
  if (!fs.existsSync(path.join(root, 'package.json'))) return null
  const { cmd, args } = nodePackageManager(root)
  if (!fs.existsSync(path.join(root, 'node_modules'))) return { cmd, args, reason: 'node_modules-missing' }
  if (lockfileChanged(ctx, startHead, head)) return { cmd, args, reason: 'lockfile-changed' }
  if (fs.existsSync(installPendingFile(ctx))) return { cmd, args, reason: INSTALL_PENDING }
  return null
}

// R53: the file that says an install is owed. Its presence is the whole message; the sha and the reason in it are for a person. Neither writing nor
// removing it may change a run's result, so both return a warning (`null` when all went well) instead of throwing.
function installPendingFile(ctx) {
  return path.join(ctx.stateDir, INSTALL_PENDING)
}

function markInstallPending(ctx, sha, reason) {
  try {
    fs.mkdirSync(ctx.stateDir, { recursive: true })
    fs.writeFileSync(installPendingFile(ctx), `${sha} ${reason}\n`)
    return null
  } catch (err) {
    return `${INSTALL_PENDING} not written: ${err.message}`
  }
}

function clearInstallPending(ctx) {
  try {
    fs.rmSync(installPendingFile(ctx), { force: true })
    return null
  } catch (err) {
    return `${INSTALL_PENDING} not removed, so the next run installs again: ${err.message}`
  }
}

// §9: 10 minutes, overridable only through `GIT_SYNC_CHECK_TIMEOUT_MS` — a test hook so the
// suite never has to wait out a real 10-minute hang to prove the timeout path. Read from the
// sandboxed `ctx.env` first (in-process tests build a ctx directly) and `process.env` second (the
// CLI subprocess path, where the whole child's environment already **is** the test's sandboxed one).
const DEFAULT_CHECK_TIMEOUT_MS = 600_000

function checkTimeoutMs(ctx) {
  const raw = ctx.env?.GIT_SYNC_CHECK_TIMEOUT_MS ?? process.env.GIT_SYNC_CHECK_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CHECK_TIMEOUT_MS
}

// Sanitizes a check name for use as a filename — every name this engine itself generates
// (typecheck, type-check, lint, test, custom, install) is already filesystem-safe, but a future
// source or a stray character in one shouldn't be able to escape `stateDir` or collide on disk.
function sanitizeCheckName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '-')
}

// Runs one check (or the install step, given the same shape) to completion under `runBounded`: full stdout+stderr to its own log file, `CI=1` so a
// watch-mode test runner behaves, and a hard timeout. A check that could not be launched at all (ENOENT) exits 127 with the supervisor's reason in its log:
// SKILL.md reads the log's tail for every failed check, and an empty one explains nothing. `git-sync.checks` is a shell command and gets its shell here.
function runCheck(ctx, check, timeoutMs) {
  fs.mkdirSync(ctx.stateDir, { recursive: true })
  const logPath = path.join(ctx.stateDir, `check-${sanitizeCheckName(check.name)}.log`)
  // Without the routine's file (R60): a check that runs git-sync itself, as this repo's own suite does, would overwrite what this run says in it.
  const env = { ...process.env, ...ctx.env, CI: '1' }
  delete env.ROUTINE_INCOMPLETE_FILE
  const start = Date.now()
  const [cmd, args] = check.shell ? ['/bin/sh', ['-c', check.cmd]] : [check.cmd, check.args]
  const { result, timedOut } = runBounded('the check', cmd, args, timeoutMs, { cwd: ctx.root, env })
  const durationMs = Date.now() - start
  const launchError = result.error && !timedOut ? `git-sync: could not run the check: ${result.error.message}\n` : ''
  fs.writeFileSync(logPath, (result.stdout ?? '') + (result.stderr ?? '') + launchError)
  const command = check.shell ? check.cmd : [check.cmd, ...check.args].join(' ')
  return { name: check.name, command, exit: result.status, durationMs, timedOut, log: logPath }
}

// §9: a `.nvmrc` naming a plain numeric version (`18`, `18.17.0`) whose components don't prefix-
// match the active `node --version` — spawned via PATH, so a test can stub it — earns a report
// warning. A non-numeric spec (`lts/*`, `lts/iron`, `node`) isn't a version this engine can compare
// against, so it's silently skipped rather than misread as a mismatch.
function parseNumericVersion(raw) {
  const trimmed = raw.trim().replace(/^v/, '')
  if (!/^\d+(\.\d+)*$/.test(trimmed)) return null
  return trimmed.split('.').map(Number)
}

function nvmrcWarning(root, env) {
  const nvmrcPath = path.join(root, '.nvmrc')
  if (!fs.existsSync(nvmrcPath)) return null
  const raw = fs.readFileSync(nvmrcPath, 'utf8').trim()
  const wanted = parseNumericVersion(raw)
  if (!wanted) return null
  const versionResult = spawnSync('node', ['--version'], { env: { ...process.env, ...env }, encoding: 'utf8' })
  if (versionResult.status !== 0) return null
  const active = parseNumericVersion(versionResult.stdout)
  if (!active) return null
  if (wanted.every((component, i) => active[i] === component)) return null
  return `.nvmrc wants ${raw}, active node is ${versionResult.stdout.trim()}`
}

// Phase 5 (§9): install if the tree needs it, then run every discovered check regardless of
// earlier failures — the model reads a log tail only for the ones that failed, so nothing is saved
// by stopping early. A failed install is red outright, with the checks it would have unblocked
// left unrun.
//
// R56: the phase has a limit per check and none of its own, so whoever started it may kill it first. verify.json is therefore saved after the install and after
// each check, marked `partial` until all have run: the report shows what did finish, and `push-trunk` refuses it.
function verify(ctx) {
  const r = repo(ctx.root, { env: ctx.env })
  const head = gitOk(ctx.root, ['rev-parse', 'HEAD'], { env: ctx.env })
  // Preflight's `startHead` is what the tree currently installed most likely matches (same
  // reasoning as `sync`'s own fallback); a standalone `verify` with no preceding `preflight` this
  // run falls back to `head` itself, which makes the lockfile comparison a no-op rather than a
  // false trigger.
  const startHead = readState(ctx, 'preflight')?.startHead ?? head
  const timeoutMs = checkTimeoutMs(ctx)

  const warnings = []
  const nvmrc = nvmrcWarning(r.root, ctx.env)
  if (nvmrc) warnings.push(nvmrc)

  // Final review Minor 3: the install exists for the Node checks, so it runs only when they are the ones verify chose — never beside a
  // `git-sync.checks` override or a Makefile/pytest source that won discovery over a package.json with nothing to run.
  const discovered = discoverChecks(r.root, r.config, { ...process.env, ...ctx.env })
  const nodeSourced = !r.config?.checks && nodeChecks(r.root) !== null

  let install = null
  const checks = []
  const savePartial = () =>
    trySaveState(ctx, 'verify', { ok: true, cmd: 'verify', partial: true, sha: head, status: 'unfinished', install, checks, warnings })
  const installSpec = nodeSourced ? installFor(r.root, startHead, head, ctx) : null
  if (installSpec) {
    // Written before the install starts, so a kill leaves it behind too. One that is already there keeps its first reason.
    const unmarked = installSpec.reason === INSTALL_PENDING ? null : markInstallPending(ctx, head, installSpec.reason)
    if (unmarked) warnings.push(unmarked)
    const record = runCheck(ctx, { name: 'install', cmd: installSpec.cmd, args: installSpec.args, shell: false }, timeoutMs)
    install = { command: record.command, exit: record.exit, timedOut: record.timedOut, log: record.log, reason: installSpec.reason }
    // A timeout is a failed install, so the checks never run on a half-finished one.
    if (record.exit !== 0 || record.timedOut) return { sha: head, status: 'red', install, checks: [], warnings }
    const uncleared = clearInstallPending(ctx)
    if (uncleared) warnings.push(uncleared)
    savePartial()
  }

  for (const check of discovered) {
    checks.push(runCheck(ctx, check, timeoutMs))
    savePartial()
  }
  const status = discovered.length === 0 ? 'unverified' : checks.some((c) => c.exit !== 0 || c.timedOut) ? 'red' : 'green'

  return { sha: head, status, install, checks, warnings }
}

// Phase 6 (§4, §10.6): push the trunk only when this exact HEAD already has a verify.json that
// isn't red or cut short. `ahead` is read straight off the last-known `refs/remotes/origin/<trunk>` — this
// never fetches first (that's sync's job), so a push race with another machine surfaces as an
// ordinary rejection below rather than something this phase tries to detect in advance. Ordered
// per §10.6: not-allowed, then pr-only, then dirty-tree (R59), then no-verify, then stale-verify, then verify-unfinished (R56), then red, then (R21) the
// remote-tracking ref itself, then nothing-to-push, then the push. The verify gates never need
// `ahead`, so they report `null` for it rather than paying for a `rev-list` before it's known the
// range is even resolvable — that range is exactly what R21 exists to guard: without a local
// `refs/remotes/origin/<trunk>` (never fetched, or the trunk has no upstream at all), `A..B`
// names an unknown revision and `gitOk` throws a plain `GitError`, which `main()`'s catch doesn't
// intercept (only `Stop` is), crashing the process instead of emitting the one JSON envelope every
// subcommand owes. That's reported the same way any other unpushable state is: `ok:true`,
// `reason:'rejected'`, with `detail` naming what's missing.
//
// `pr-only` comes from this run's survey (`trunkPrOnly`), not a fresh rules call: the survey asked once and the SKILL layer already built its carry
// offer on that answer. A missing or unsuccessful survey.json reads as PR-only too — a push that a PR-only trunk would reject is cheaper to skip
// than to attempt, and a run that never surveyed has not shown the trunk accepts direct pushes. It sits before the verify gates so a PR-only trunk
// never reports a verify reason for a push that could not have happened.
function pushTrunk(ctx) {
  const r = repo(ctx.root, { env: ctx.env })
  const head = gitOk(ctx.root, ['rev-parse', `refs/heads/${r.trunk}`], { env: ctx.env })

  if (!r.pushAllowed) return { pushed: false, reason: 'not-allowed', ahead: null }

  const surveyState = readState(ctx, 'survey')
  if (!surveyState?.ok) return { pushed: false, reason: 'pr-only', ahead: null, detail: 'no survey this run' }
  if (surveyState.trunkPrOnly) return { pushed: false, reason: 'pr-only', ahead: null, detail: surveyState.trunkPrOnlyReason }

  // R59: checks that ran beside uncommitted files say nothing about the commits alone.
  if (readState(ctx, 'sync')?.held) return { pushed: false, reason: 'dirty-tree', ahead: null }

  const verifyState = readState(ctx, 'verify')
  if (!verifyState) return { pushed: false, reason: 'no-verify', ahead: null }
  if (verifyState.sha !== head) return { pushed: false, reason: 'stale-verify', ahead: null }
  if (verifyState.partial) return { pushed: false, reason: 'verify-unfinished', ahead: null }
  if (verifyState.status === 'red') return { pushed: false, reason: 'red', ahead: null }

  const trackingRef = `refs/remotes/origin/${r.trunk}`
  if (!refExists(ctx, trackingRef)) {
    return { pushed: false, reason: 'rejected', ahead: null, detail: `no remote-tracking ref origin/${r.trunk}` }
  }

  const ahead = Number(gitOk(ctx.root, ['rev-list', '--count', `${trackingRef}..refs/heads/${r.trunk}`], { env: ctx.env }))
  if (ahead === 0) return { pushed: false, reason: 'nothing-to-push', ahead }

  // Never `--force`/`+refspec` (§10 invariant 4/6): a non-fast-forward rejection — the other machine got there first — is
  // folded into the same `rejected` outcome as any other non-zero exit (a missing remote, a
  // network failure); §10.6 only needs "did the push land", not why it didn't.
  const pushResult = pushHead(r, r.trunk)
  if (pushResult.status !== 0) return { pushed: false, reason: 'rejected', ahead, detail: pushResult.stderr.trim() }

  return { pushed: true, reason: 'pushed', ahead }
}

// Phase 7 (§10): plan.json's actions, carried out. Nothing the plan says is trusted on its own — each action is re-checked against the live repo
// immediately before it runs, because the verify phase between plan and apply can take minutes and the other machine may push in the meantime.
// A check that fails skips that one action (`skipped`, with the reason); a git command that fails is `failed` with its stderr as `detail` (an
// optional Result field Task 11 adds). Either way the next action still runs (§10.9): one refused deletion must never strand the rest of a plan.

// A full object name (sha-1 or sha-256). `expectTip` becomes the lease's expected value and a comparison target, so a ref name like `main` there
// would be resolved locally at push time — refused as a malformed plan instead.
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const BRANCH_ACTIONS = new Set(['push-branch', 'delete-remote', 'delete-local', 'carry-trunk'])
const DELETE_BASES = new Set(['merged', 'issue-done', 'superseded', 'picked'])

// The plan to apply: `--plan <file>` when given (the SKILL layer's escape hatch, and the tests' hand-written plans), else the plan.json this run's
// `plan` wrote. Validated in full before anything runs, as strictly as `buildPlan` validates answers: a malformed plan stops with `bad-plan`
// rather than half-running. A branch target must be a valid branch name (`check-ref-format`), which also rules out the `:` that would split a
// refspec; a deletion must say whether it rests on a proof (`merged`), a done issue or on the user's pick, since only the user's pick is not checked again.
// On the basis `issue-done` an action must also name what that check needs (R66). A `localTip` is checked wherever a `delete-remote` carries one, since it
// decides what `apply` demands of the local branch: a sha, or null for none (R78). `save` (R77) stands between a person's edits and `--force`, so it is true or
// absent, a dirty removal on the basis `issue-done` cannot do without it, and with it the issue, the branch and that branch's `localTip` are needed on any
// basis. Any other removal that names such a branch needs the issue too.
function readPlan(ctx, planFile) {
  let planned
  if (planFile !== null) {
    try {
      planned = JSON.parse(fs.readFileSync(planFile, 'utf8'))
    } catch (err) {
      throw new Stop('bad-plan', { why: 'plan file unreadable or not JSON', file: planFile, error: err.message })
    }
  } else {
    planned = readState(ctx, 'plan')
    if (!planned?.ok) throw new Stop('no-plan', { stateDir: ctx.stateDir })
  }
  const bad = (why, value) => {
    throw new Stop('bad-plan', { why, value })
  }
  if (!isPlainObject(planned) || !Array.isArray(planned.actions)) bad('a plan is an object with an actions list', planned)
  const saved = savedBranches(planned.actions)
  for (const a of planned.actions) {
    if (!isPlainObject(a) || !Object.hasOwn(ACTION_RANK, a.kind)) bad('unknown action kind', a)
    if (typeof a.target !== 'string' || a.target === '') bad('an action needs a target', a)
    if (typeof a.expectTip !== 'string' || !FULL_SHA.test(a.expectTip)) bad('expectTip must be a full sha', a)
    if (a.kind.startsWith('delete-') && !DELETE_BASES.has(a.basis)) bad('a deletion needs a basis of merged, issue-done, superseded or picked', a)
    if (BRANCH_ACTIONS.has(a.kind) && git(ctx.root, ['check-ref-format', `refs/heads/${a.target}`], { env: ctx.env }).status !== 0) {
      bad('not a branch name', a)
    }
    if (a.save !== undefined && (a.save !== true || a.kind !== 'remove-worktree')) bad('save is true on a remove-worktree, or absent', a)
    if (a.kind === 'remove-worktree' && a.basis === 'issue-done' && (a.force === true || a.expectDirty > 0) && a.save !== true) {
      bad('a dirty worktree goes on the basis issue-done only with save', a)
    }
    if (a.basis === 'issue-done' || a.save === true || (a.kind === 'remove-worktree' && saved.has(a.branch))) {
      if (!Number.isSafeInteger(a.issue) || a.issue <= 0) bad('issue must be the number of the issue', a)
      if (a.kind === 'remove-worktree' && (typeof a.branch !== 'string' || a.branch === '')) bad('branch must name the branch the worktree is on', a)
    }
    if (a.kind === 'delete-remote' && (a.basis === 'issue-done' || saved.has(a.target) || a.localTip !== undefined)) {
      if (a.localTip !== null && (typeof a.localTip !== 'string' || !FULL_SHA.test(a.localTip))) bad('localTip must be null or a full sha', a)
    }
    if (a.kind === 'carry-trunk' && (typeof a.title !== 'string' || a.title === '')) bad('carry-trunk needs a title', a)
    // A stash is only ever named by its own SHA (§10.5); a `stash@{n}` or a short name would be resolved against whatever sits there now.
    if (a.kind.startsWith('stash-') && a.target !== a.expectTip) bad('a stash action targets the stash sha it expects', a)
    if (a.kind === 'stash-branch' && a.baseSha !== undefined && (typeof a.baseSha !== 'string' || !FULL_SHA.test(a.baseSha))) {
      bad('baseSha must be a full sha', a)
    }
  }
  return planned.actions
}

// The branches of which `actions` save a worktree (R77). The rules for that hold for every worktree of such a branch, the clean ones too.
function savedBranches(actions) {
  return new Set(actions.filter((a) => a?.save === true).map((a) => a.branch))
}

// A branch's tip right now, or null when it no longer exists.
function localTipNow(r, name) {
  const res = git(r.root, ['rev-parse', '--verify', '-q', `refs/heads/${name}^{commit}`], { env: r.env })
  return res.status === 0 ? res.stdout.trim() : null
}

// R16 / Review Focus 2: a `merged` deletion re-proves the exact tip it is about to delete, against `origin/<trunk>` and never the local trunk. The
// survey proved against the local trunk because phase 6 normally publishes it — but when that push was refused (red checks, a rejection) the work
// would otherwise live only on a trunk the other machine cannot see. A successful phase-6 push has already moved `origin/<trunk>` (git updates the
// tracking ref on push), so the normal flow still deletes what it merged this run. A missing ref or object makes `mergeProof` throw (R12), which
// proves nothing. The PR lookup stands in only where the survey's own proof was M4 to M7, and only an answer that proves the tip counts (an open PR,
// `none` or a failed `gh` all keep the branch). Only an M6 or M7 deletion also asks by commit (R74), and only an M7 one about base branches (R79).
function mergedOnOrigin(r, action, sha) {
  const ref = `refs/remotes/origin/${r.trunk}`
  if (!refExists(r, ref)) return false
  try {
    if (mergeProof(r, sha, ref) !== null) return true
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    return false
  }
  if (!PR_PROOFS.has(action.proof)) return false
  const list = prList(r, action.target)
  const { state } = prVerdict(r, list, sha)
  if (state !== 'none' || (action.proof !== 'M6' && action.proof !== 'M7')) return PR_PROOF[state] !== undefined
  const linked = commitPrs(r, [sha]).get(sha)
  if (action.proof === 'M6') return otherPrVerdict(r, linked?.merged ?? [], sha).state !== 'none'
  const held = holdingTip(r, [...list.stacked, ...(linked?.stacked ?? [])], sha)
  return stackedVerdict(r, held, basesOf(r, held)).state !== 'none'
}

// R38: a `superseded` deletion re-proves the tip it is about to delete the same way — merged on `origin/<trunk>` by M1–M3, or every changed file
// identical there, or landed there once (R73). Survey's word is not trusted: somebody may have reverted the landing since.
function supersededOnOrigin(r, sha) {
  if (mergedOnOrigin(r, { proof: null }, sha)) return true
  try {
    return supersededProof(r, sha, `refs/remotes/origin/${r.trunk}`) !== null
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    return false
  }
}

// R66: what GitHub says now about the branch of an action on the basis `issue-done`, or of a removal on a branch with a saved one, on any basis (R77): the
// `issueLookup` answer for its issue while that is closed as completed and the branch has no open PR, else null, no answer included. Asked before the first
// action on a branch and kept in `ctx` for its other ones. Each step asks before its live checks, not after them: the calls take seconds, in which somebody may
// commit to the
// branch or put a file into its worktree. Null for any other action.
function issueNow(ctx, r, a) {
  const removal = a.kind === 'remove-worktree'
  if (a.basis !== 'issue-done' && !(removal && ctx.saved.has(a.branch))) return null
  const name = removal ? a.branch : a.target
  const key = `${a.issue} ${name}`
  if (!ctx.issuesNow.has(key)) {
    const closed = issueLookup(r, [a.issue]).get(a.issue) ?? null
    ctx.issuesNow.set(key, closed !== null && prList(r, name).state === 'none' ? closed : null)
  }
  return ctx.issuesNow.get(key)
}

// R66: may an action that rests on a done issue run, given what `issueNow` found? The closer and the commit it names are judged again, since the issue may have
// been reopened and closed a second time.
function issueConfirmed(r, a, closed) {
  if (closed === null) return false
  const shown = git(r.root, ['log', '-1', '--format=%ct', a.expectTip], { env: r.env })
  return shown.status === 0 && issueHold(a.issue, closed, [Number(shown.stdout.trim())], Math.floor(Date.now() / 1000)) === null
}

// Invariant 7: one line per deleted copy, `<ISO time>\t<hostname>\t<name>\t<local|remote|saved>\t<sha>`, appended and never rewritten — it is the
// recovery record (`git branch <name> <sha>`), kept across preflight's state reset and across runs, and the hostname says which box's objects
// still hold the sha. `saved` is no deletion: the sha is the commit that holds a worktree's edits (R77). Branch names cannot hold a tab or newline
// (`check-ref-format`), so the line always splits back into five fields.
//
// R36: the deletion has already happened by the time this runs, so a log that cannot be written (a full disk, a path that is not a file) must not
// throw the `done` result away — that result, sha and all, is what the report's recovery line is built from. It becomes a warning instead.
function logDeletion(ctx, name, side, sha) {
  try {
    fs.mkdirSync(ctx.stateDir, { recursive: true })
    fs.appendFileSync(path.join(ctx.stateDir, 'deleted.log'), `${new Date().toISOString()}\t${os.hostname()}\t${name}\t${side}\t${sha}\n`)
  } catch (err) {
    ctx.warnings?.push(`deleted.log not written for ${name} (${side} ${sha}): ${err.message}`)
  }
}

// The plan names a worktree by the path the survey printed (porcelain's resolved path); a hand-written plan may use the same directory through a
// symlink, so a target that still exists is also compared by its realpath.
export function worktreeAt(r, target) {
  const real = fs.existsSync(target) ? fs.realpathSync(target) : null
  const wt = listWorktrees(r, { dirty: false }).find((w) => w.path === target || w.path === real)
  if (!wt) return null
  return {
    ...wt,
    dirty: worktreeDirty(r, wt.path, wt.prunable),
    rested: wt.prunable || worktreeRested(r, worktreeGitDir(wt.path)), // `idleTree` reads a missing one as idle
    ...(wt.prunable ? { inUse: false } : worktreeInUse(r, wt.path, processCwds(r))),
  }
}

// `worktree remove` throws away everything uncommitted in the tree, so it runs only on the exact tree the user saw: same HEAD, same dirty count
// (R14's count, ignored files outside the junk list included). `--force` only when the plan says the user chose to lose that dirt; without it git
// itself refuses a dirty tree. A locked tree is never removed (the lock is someone's explicit "keep"), nor one mid-rebase/bisect (R18) — a new
// reason, `in-progress`, the brief's list doesn't name — nor one a process runs in, whoever picked it (R75). A prunable one the prune left behind is gone for
// this purpose, except to `finish` (`ctx.finishing`), which runs no prune: git then only drops the registration. `finish` also keeps a tree in the middle of
// an operation that leaves its status clean, such as an `am`: it has no day of rest (R75) to tell that somebody is at work there.
// A removal on the `merged` basis rests on its branch's proof, so it is re-proved like that branch's own deletion (R16): the worktree's HEAD must
// be merged on `origin/<trunk>`, else `not-merged-on-origin`. The PR fallback needs the branch name, which a detached tree no longer carries. An action that
// names its branch, as every one on the basis `issue-done` does (R66), is about that branch: a tree that somebody moved to another one, even at the same
// commit, stays. On a branch with a saved removal each one is also held to its issue on any basis, a clean one too. Nobody picked those, so the tree must
// also have been left alone for a day. One with `save` gets its edits saved first (`saveThenRemove`, R77).
function removeWorktree(ctx, r, a) {
  const closed = issueNow(ctx, r, a)
  const onSaved = ctx.saved.has(a.branch)
  const wt = worktreeAt(r, a.target)
  if (!wt) return ['skipped', 'worktree-gone']
  if (wt.locked) return ['skipped', 'locked']
  if (wt.prunable && !(ctx.finishing === true && wt.dirty === 0)) return ['skipped', 'worktree-gone']
  if (wt.inProgress || (ctx.finishing === true && unfinishedTree(r, wt))) return ['skipped', 'in-progress']
  if (wt.head !== a.expectTip) return ['skipped', 'head-moved']
  if (busyTree(wt)) return ['skipped', 'worktree-in-use', processesText([wt]) || undefined]
  if (onSaved && !idleTree(wt)) return ['skipped', 'worktree-used-recently']
  if (wt.dirty !== (a.expectDirty ?? 0)) return ['skipped', 'worktree-changed']
  if ((a.branch !== undefined || a.basis === 'issue-done' || onSaved) && wt.branch !== a.branch) return ['skipped', 'head-moved']
  if (a.basis === 'merged' && !mergedOnOrigin(r, { target: wt.branch, proof: wt.branch ? a.proof : null }, wt.head)) {
    return ['skipped', 'not-merged-on-origin']
  }
  if ((a.basis === 'issue-done' || onSaved) && !issueConfirmed(r, a, closed)) return ['skipped', 'issue-not-confirmed']
  return a.save === true ? saveThenRemove(ctx, r, a, wt, closed.closedAt) : removeTree(r, a, wt)
}

function removeTree(r, a, wt) {
  const force = a.force === true ? ['--force'] : []
  const res = git(r.root, [...SAFE_MUTATE_CONFIG, 'worktree', 'remove', ...force, '--', wt.path], { env: r.env })
  if (res.status !== 0) return ['failed', 'git-failed', res.stderr.trim()]
  return ['done', null]
}

// R77: the edits go into a commit of their own, the tree is compared with that commit once more, and only then does it go. The save takes seconds, in which
// somebody may come back to it. From the moment there is a ref every outcome names it, an error included, so that `report` can say where the copy is.
function saveThenRemove(ctx, r, a, wt, closedAt) {
  const snapshot = inspectWorktree(r, wt.path, closedAt, { store: true })
  if (snapshot.why !== undefined) return ['skipped', 'not-saveable', snapshot.why]
  if (snapshot.head !== wt.head) return ['skipped', 'head-moved']
  let saved
  try {
    saved = saveWorktree(r, a.branch, snapshot)
  } catch (err) {
    return ['failed', 'save-failed', err.message]
  }
  logDeletion(ctx, a.branch, 'saved', saved.sha)
  let outcome
  try {
    outcome = isAsSaved(r, wt, snapshot, closedAt) ? removeTree(r, a, wt) : ['skipped', 'worktree-changed']
  } catch (err) {
    outcome = failedBy(err)
  }
  const [status, reason, detail] = outcome
  return [status, reason, detail, { saved }]
}

// Is the worktree still what `snapshot` holds, and free to go? `wt` is how it was before the save. An ignored file is in neither tree, so what
// `inspectWorktree` refuses counts here as well. The files are compared last, after the slower process check: a second edit to a changed file shows in nothing
// else, and what is written after that comparison is lost.
function isAsSaved(r, wt, snapshot, closedAt) {
  const now = worktreeAt(r, wt.path)
  if (now === null || now.locked || now.prunable || now.inProgress || !idleTree(now)) return false
  if (now.branch !== wt.branch || now.head !== wt.head || now.dirty !== wt.dirty) return false
  const again = inspectWorktree(r, wt.path, closedAt)
  return again.why === undefined && ['head', 'tree', 'indexTree'].every((key) => again[key] === snapshot[key])
}

// Invariant 4: never forced, so a branch the other machine already pushed under the same name is a rejection to report, not work to overwrite. `-u` is what
// makes the pushed branch track `origin/<b>`. `--no-follow-tags` because a `push.followTags` config would otherwise publish tags nobody chose to push.
function pushBranch(r, a) {
  if (a.target === r.trunk) return ['skipped', 'protected'] // R23: the trunk is published by push-trunk alone, behind verify
  if (r.downgraded) return ['skipped', 'downgraded']
  const tip = localTipNow(r, a.target)
  if (tip === null) return ['skipped', 'branch-gone']
  if (tip !== a.expectTip) return ['skipped', 'tip-moved']
  const res = pushWithUpstream(r, a.target)
  if (res.status !== 0) return ['failed', 'rejected', res.stderr.trim()]
  return ['done', null]
}

// Whether pushing `ref` can send a file that Git LFS stores: `filter=lfs` stands in a `.gitattributes` of its tip, in one that a commit origin does not have
// yet added or dropped (that commit's pointers go out too), or in `.git/info/attributes`. A check that fails counts as yes: git-lfs then finds the objects
// itself, and sends nothing when there are none.
function usesLfs(r, ref) {
  const opts = { env: r.env }
  const inTip = git(r.root, ['grep', '-q', '-F', '--no-recurse-submodules', 'filter=lfs', ref, '--', '*.gitattributes'], opts)
  if (inTip.status !== 1) return true
  // Every commit is read, a merged side branch and the merges themselves included, whatever the user's `log.diffMerges` says.
  const every = ['--full-history', '--diff-merges=separate', '--no-ext-diff', '--no-textconv', '-Gfilter=lfs']
  const inHistory = git(r.root, ['log', '-1', '--format=%H', ...every, ref, '--not', '--remotes=origin', '--', '*.gitattributes'], opts)
  if (inHistory.status !== 0 || inHistory.stdout.trim() !== '') return true
  try {
    return fs.readFileSync(path.join(r.commonDir, 'info', 'attributes'), 'utf8').includes('filter=lfs')
  } catch (err) {
    return err.code !== 'ENOENT'
  }
}

// R69: every push runs with hooks off, and Git LFS uploads its objects from the `pre-push` hook, so without this only the pointers would go out and GitHub
// refuses a push whose objects it does not have. When the push may carry LFS files (`usesLfs`), git-lfs gets the line git would write to that hook.
// `null` means push on: nothing to upload, all of it uploaded, or no git-lfs on this machine, where the push is what it always was. Any other result is the
// failed upload, to be returned as the push's own. `help.autocorrect` is off because it would have git run some other command in place of a missing `lfs`. Only
// the line that names `lfs` means not installed: a failed upload can carry git's same words about a credential helper that is gone.
function uploadLfs(r, ref) {
  const opts = { env: r.env }
  if (!usesLfs(r, ref)) return null
  const sha = gitOk(r.root, ['rev-parse', ref], opts)
  const known = git(r.root, ['rev-parse', '--verify', '-q', ref.replace('refs/heads/', 'refs/remotes/origin/')], opts)
  const remoteSha = known.status === 0 ? known.stdout.trim() : '0'.repeat(sha.length)
  const res = git(r.root, [...SAFE_MUTATE_CONFIG, '-c', 'help.autocorrect=0', 'lfs', 'pre-push', 'origin'], {
    ...opts,
    input: `${ref} ${sha} ${ref} ${remoteSha}\n`,
    timeoutMs: gitNetTimeoutMs(r.env),
  })
  if (res.timedOut) stalledNetwork.add(r.root)
  return res.status === 0 || /^git: 'lfs' is not a git command/m.test(res.stderr) ? null : res
}

// The one push of a branch, the trunk included; `test/guards/git-sync-git-calls.test.ts` holds that, so none can go out without its LFS objects. An explicit
// `<src>:<dst>` refspec, both full refnames, so it never depends on the checked-out branch or on the user's `push.default` and `remote.origin.push`.
function pushHead(r, name, flags = []) {
  const ref = `refs/heads/${name}`
  return uploadLfs(r, ref) ?? applyPush(r, [...flags, 'origin', `${ref}:${ref}`])
}

// Every push, a deletion included: one that times out ends the network part of this run (R55).
function applyPush(r, args) {
  const res = git(r.root, [...SAFE_MUTATE_CONFIG, 'push', ...args], { env: r.env, timeoutMs: gitNetTimeoutMs(r.env) })
  if (res.timedOut) stalledNetwork.add(r.root)
  return res
}

function pushWithUpstream(r, name) {
  return pushHead(r, name, ['--no-follow-tags', '-u'])
}

// Invariant 3: the delete carries a lease on the remote tip the survey saw, with the expected value spelled out so it is checked against origin
// itself rather than against a tracking ref some later fetch may have moved. The other machine having pushed since (or deleted it already) makes
// the remote disagree, and git answers `stale info` — a skip, since nothing is wrong except that this deletion no longer applies. Any other
// failure (network, permissions) is `failed`.
//
// On the basis `issue-done` nothing proves that the work landed, so the copy on origin must not go while somebody still works on the local branch: that one is
// held to the checks of its own deletion first, against the tip the survey saw (R66). A local branch that is already gone stops nothing. Where the survey saw
// none (`localTip` null), one that exists now is somebody's new work, so the copy stays (R78). A merged branch with a saved worktree carries a `localTip` too:
// unless every planned removal on that branch ran, neither copy goes, on either basis (`notRemoved`, R77). And the copy stays while an open PR uses the branch
// as its base, or that cannot be told (R83); `delete-local` then keeps the local one too (`originHeld`).
function deleteRemote(ctx, r, a) {
  const closed = issueNow(ctx, r, a)
  if (a.target === r.trunk) return ['skipped', 'protected'] // R23: the trunk is never deleted, whatever the plan says
  if (r.downgraded) return ['skipped', 'downgraded']
  if (a.basis === 'merged' && !mergedOnOrigin(r, a, a.expectTip)) return ['skipped', 'not-merged-on-origin']
  if (a.basis === 'superseded' && !supersededOnOrigin(r, a.expectTip)) return ['skipped', 'not-superseded-on-origin']
  const based = openBasePr(r, a.target)
  if (based !== null) {
    const outcome = based === undefined ? ['skipped', 'pr-base-unknown'] : ['skipped', 'base-of-open-pr', `PR #${based}`]
    ctx.originHeld.set(a.target, outcome)
    return outcome
  }
  if (a.localTip !== undefined) {
    if (a.localTip === null && refExists(r, `refs/heads/${a.target}`)) return ['skipped', 'local-branch-appeared']
    const held = localHeld(r, a.target, a.localTip)
    if (held !== null && held !== 'branch-gone') return ['skipped', held]
  }
  if (ctx.notRemoved.has(a.target)) return ['skipped', 'removal-skipped']
  if (a.basis === 'issue-done' && !issueConfirmed(r, a, closed)) return ['skipped', 'issue-not-confirmed']
  const ref = `refs/heads/${a.target}`
  const res = applyPush(r, [`--force-with-lease=${ref}:${a.expectTip}`, 'origin', `:${ref}`])
  if (res.status !== 0) return /stale info/.test(res.stderr) ? ['skipped', 'lease-failed'] : ['failed', 'rejected', res.stderr.trim()]
  logDeletion(ctx, a.target, 'remote', a.expectTip)
  // R30: `sha` rides on the Result itself — the tip actually deleted — so `report` can build its recovery line straight from this run's
  // apply.json instead of re-deriving it by lining the result up positionally against deleted.log's cross-run tail.
  return ['done', null, undefined, { sha: a.expectTip }]
}

// Invariants 1 and 2: why local branch `name` may not go right now, or null. The trunk and whatever this tree has checked out (or holds mid-rebase/bisect)
// are never deleted; nor is a branch any linked worktree present at this moment still holds — which, by §10.9's order, means one whose removal earlier in this
// same run was skipped. The tip is read live and must still be `expectTip`, the one the survey saw.
function localHeld(r, name, expectTip) {
  const current = headBranch(r) ?? heldBranch(r, r.gitDir)?.branch
  if (name === r.trunk || name === current) return 'protected'
  if (listWorktrees(r, { dirty: false }).some((wt) => wt.branch === name)) return 'checked-out-in-worktree'
  const tip = localTipNow(r, name)
  if (tip === null) return 'branch-gone'
  return tip === expectTip ? null : 'tip-moved'
}

// A merged deletion also re-proves that very tip (`mergedOnOrigin`), and one for a done issue is confirmed on GitHub (R66).
function deleteLocal(ctx, r, a) {
  const closed = issueNow(ctx, r, a)
  const held = localHeld(r, a.target, a.expectTip)
  if (held !== null) return ['skipped', held]
  if (ctx.originHeld.has(a.target)) return ctx.originHeld.get(a.target)
  if (ctx.notRemoved.has(a.target)) return ['skipped', 'removal-skipped']
  const tip = a.expectTip
  if (a.basis === 'merged' && !mergedOnOrigin(r, a, tip)) return ['skipped', 'not-merged-on-origin']
  if (a.basis === 'superseded' && !supersededOnOrigin(r, tip)) return ['skipped', 'not-superseded-on-origin']
  if (a.basis === 'issue-done' && !issueConfirmed(r, a, closed)) return ['skipped', 'issue-not-confirmed']
  const res = git(r.root, [...SAFE_MUTATE_CONFIG, 'branch', '-D', '--', a.target], { env: r.env })
  if (res.status !== 0) return ['failed', 'git-failed', res.stderr.trim()]
  logDeletion(ctx, a.target, 'local', tip)
  return ['done', null, undefined, { sha: tip }] // R30, see deleteRemote's own note
}

// §10.5: where a stash sits in `stash list` right now, or null when it is no longer there. Indexes shift whenever an earlier stash is dropped or
// branched — by this very run, or by hand between survey and apply — so a drop resolves its index here, immediately before it runs, and never
// from one remembered earlier.
export function stashIndexOf(ctx, sha) {
  const out = gitOk(ctx.root, ['stash', 'list', '--format=%H'], { env: ctx.env })
  const i = out === '' ? -1 : out.split('\n').indexOf(sha)
  return i === -1 ? null : i
}

function dropStash(r, sha) {
  const n = stashIndexOf(r, sha)
  if (n === null) return ['skipped', 'stash-gone']
  const res = git(r.root, [...SAFE_MUTATE_CONFIG, 'stash', 'drop', `stash@{${n}}`], { env: r.env })
  if (res.status !== 0) return ['failed', 'git-failed', res.stderr.trim()]
  return ['done', null]
}

// The stash's own date on this machine's calendar, since that is the day the user remembers stashing it.
function localYmd(epoch) {
  const d = new Date(epoch * 1000)
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
}

// `stash/<base or 'detached'>-<yyyymmdd>`, then `-2`, `-3` … while the name is taken. Taken means a local branch — and, for a branch about to be
// pushed, origin's copy as last fetched, so the push does not land on a name the other machine already published (a local-only branch need not
// dodge those) — or a name some existing branch sits *under* (`<name>/…`), since a ref cannot be both a file and a directory. The other direction
// admits no suffix: an existing branch at one of the name's own parent paths (`stash` itself, or `stash/feat` for a stash on `feat/x`) blocks
// every candidate alike, so it returns the blocker instead of a name, as it does for a base git will not accept inside a branch name.
function stashBranchName(r, stash, pushing) {
  const scopes = pushing ? ['refs/heads/', 'refs/remotes/origin/'] : ['refs/heads/']
  const refs = gitOk(r.root, ['for-each-ref', '--format=%(refname)', ...scopes], { env: r.env })
  const names = new Set(refs.split('\n').filter(Boolean).map((ref) => ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '')))
  const stem = `stash/${stash.base ?? 'detached'}-${localYmd(stash.date)}`
  if (git(r.root, ['check-ref-format', '--branch', stem], { env: r.env }).status !== 0) return { detail: `${stem} is not a valid branch name` }
  const parts = stem.split('/')
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/')
    if (names.has(parent)) return { detail: `branch ${parent} exists, so no branch can be created under ${parent}/` }
  }
  const all = [...names]
  for (let k = 1; ; k++) {
    const name = k === 1 ? stem : `${stem}-${k}`
    if (!names.has(name) && !all.some((n) => n.startsWith(`${name}/`))) return { name }
  }
}

// A tree's files as path → `<mode> <oid>`. `-z` so no path is ever quoted or split, `--full-tree` so the listing never depends on a cwd.
function treeEntries(r, rev) {
  const out = gitRaw(r.root, ['ls-tree', '-r', '-z', '--full-tree', rev], { env: r.env })
  const entries = new Map()
  for (const rec of out.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t')
    const [mode, , oid] = rec.slice(0, tab).split(' ')
    entries.set(rec.slice(tab + 1), `${mode} ${oid}`)
  }
  return entries
}

// The paths two trees differ on, each mapped to the `to` side's `<mode> <oid>` — or null where `to` no longer has it. Raw plumbing output with
// full oids; the textconv/ext-diff/rename flags are spelled out because a user's diff config is exactly what this file never lets steer a parse.
function treeChanges(r, from, to) {
  const args = ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', from, to]
  const tokens = gitRaw(r.root, args, { env: r.env }).split('\0')
  const changes = new Map()
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [, mode, , oid, status] = tokens[i].slice(1).split(' ')
    changes.set(tokens[i + 1], status === 'D' ? null : `${mode} ${oid}`)
  }
  return changes
}

// R26: what the branch commit fails to hold of the stash, checked before the stash may be dropped — against the stash's own commits, never
// against what the temporary tree happened to stage, because the misses are precisely what that tree cannot show: a submodule bump (a worktree
// never populates the submodule, so `add -A` sees no change), a mode change `core.fileMode=false` would hide, an ignored file `add -A` skips.
// Every path the worktree commit changes against its base must carry the stash's exact mode and oid in the commit (or be absent where the stash
// deleted it), and so must every file of the untracked tree `^3`. A path whose index version `^2` differs from both the base and the worktree
// version is partial staging: that content has no place in a single commit, so such a stash is unrepresentable however the commit came out.
function stashNotHeld(r, stash, commit) {
  const held = treeEntries(r, commit)
  const missing = []
  for (const [p, want] of treeChanges(r, `${stash.sha}^1`, stash.sha)) if ((held.get(p) ?? null) !== want) missing.push(p)
  if (git(r.root, ['rev-parse', '--verify', '-q', `${stash.sha}^3^{commit}`], { env: r.env }).status === 0) {
    for (const [p, want] of treeEntries(r, `${stash.sha}^3`)) if (held.get(p) !== want) missing.push(p)
  }
  const staged = treeChanges(r, `${stash.sha}^1`, `${stash.sha}^2`)
  for (const p of treeChanges(r, `${stash.sha}^2`, stash.sha).keys()) if (staged.has(p)) missing.push(`${p} (partially staged)`)
  return [...new Set(missing)]
}

// The first five of `items`, and how many more there are: a result's `detail` stays one readable line.
function firstFive(items) {
  return items.slice(0, 5).join(', ') + (items.length > 5 ? ` (+${items.length - 5} more)` : '')
}

// §10.5, invariant 5. The branch is built in a throwaway detached worktree at the plan's `baseSha` (the stash's own base unless a hand-written
// plan says otherwise), so the user's tree, index and HEAD are never touched — and a conflicting apply leaves its mess there, not here. Stash
// refs and objects are shared by every worktree, so `stash apply <sha>` restores the untracked part of a `-u` stash there as well. The temp
// tree's calls force `core.fileMode=true` (the tmpdir is a POSIX filesystem even on WSL, where the repo's own config often says false), so a
// chmod survives the round trip. The branch is created while the temp HEAD still references the commit — no gc window — and then proved to
// hold the stash exactly (`stashNotHeld`, R26); any failure or miss keeps the stash, and a miss deletes the branch again, by the commit it was
// made at. The stash is dropped only after that proof, by the index it has at that moment. The push is its own part: the branch is `done`
// whether it was pushed (`push: 'done'`), withheld on a downgraded repo (`'downgraded'`), or refused (`'rejected'`, git's stderr in `detail`) —
// never forced. What the stash holds is scanned before the commit, whether the branch is to be pushed or not (R45): a stash is where a file that
// stage-scan refused ends up, and a later run would offer a local branch for pushing with no scan of its own.
function stashBranch(r, a) {
  const stash = listStashes(r).find((s) => s.sha === a.target)
  if (!stash) return ['skipped', 'stash-gone']
  const { name, detail } = stashBranchName(r, stash, a.push === true && !r.downgraded)
  if (name === undefined) return ['skipped', 'name-conflict', detail]

  const opts = { env: r.env }
  let dir
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-stash-'))
  } catch (err) {
    return ['failed', 'io-failed', err.message]
  }
  // A fresh child path rather than the mkdtemp directory itself, so `worktree add` never depends on how a given git treats an existing empty one.
  const tree = path.join(dir, 'wt')
  const inTree = [...SAFE_MUTATE_CONFIG, '-c', 'core.fileMode=true']
  try {
    const added = git(r.root, [...inTree, 'worktree', 'add', '--detach', tree, a.baseSha ?? stash.baseSha], opts)
    if (added.status !== 0) return ['failed', 'git-failed', added.stderr.trim()]
    const msg = `chore: branch stash ${stash.sha.slice(0, 7)} from ${stash.base ?? 'detached'}`
    for (const args of [['stash', 'apply', stash.sha], ['add', '-A']]) {
      const res = git(tree, [...inTree, ...args], opts)
      if (res.status !== 0) return ['skipped', 'stash-conflict', res.stderr.trim() || res.stdout.trim()]
    }
    const hits = scanStaged({ ...r, root: tree })
    if (hits.length > 0) return ['skipped', 'secret-or-junk', firstFive(hits.map((hit) => `${hit.path} (${hit.reason})`))]
    // Final review Minor 6: a commit with nothing to commit means the branch could not hold the stash (only ignored files, say), a conflict of
    // the stash's own; any other commit failure — no identity, a signing hook — is git failing, reported as such, with the stash still kept.
    const committed = git(tree, [...inTree, 'commit', '--no-verify', '-q', '-m', msg], opts)
    if (committed.status !== 0) {
      const why = committed.stderr.trim() || committed.stdout.trim()
      if (/nothing (added )?to commit/.test(committed.stdout + committed.stderr)) return ['skipped', 'stash-conflict', why]
      return ['failed', 'git-failed', `stash kept: ${why}`]
    }
    const commit = gitOk(tree, ['rev-parse', 'HEAD'], opts)
    const created = git(r.root, [...SAFE_MUTATE_CONFIG, 'branch', '--no-track', '--', name, commit], opts)
    if (created.status !== 0) return ['failed', 'git-failed', created.stderr.trim()]
    const unmake = () => git(r.root, [...SAFE_MUTATE_CONFIG, 'update-ref', '-d', `refs/heads/${name}`, commit], opts)
    let missing
    try {
      missing = stashNotHeld(r, stash, commit)
    } catch (err) {
      unmake()
      throw err
    }
    if (missing.length > 0) {
      unmake()
      return ['skipped', 'stash-conflict', `a branch commit would not hold the stash exactly: ${firstFive(missing)}`]
    }
  } finally {
    // Non-throwing, so a cleanup failure never masks the outcome above; the prune drops the entry even if the removal itself failed, and a
    // directory left under the tmpdir is litter, not lost work.
    git(r.root, [...SAFE_MUTATE_CONFIG, 'worktree', 'remove', '--force', tree], opts)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
    git(r.root, [...SAFE_MUTATE_CONFIG, 'worktree', 'prune'], opts)
  }

  // R55: the branch is only on this machine and nothing was tried, so the stash stays and the next run can offer it again.
  if (a.push === true && !r.downgraded && stalledNetwork.has(r.root)) {
    return ['done', name, 'stash kept: its branch is not on origin', { push: 'network-timeout' }]
  }

  const notes = []
  const [dropped, why, dropDetail] = dropStash(r, stash.sha)
  if (dropped !== 'done') notes.push(`stash not dropped (${why})${dropDetail ? `: ${dropDetail}` : ''}`)
  let extra
  if (a.push === true) {
    if (r.downgraded) extra = { push: 'downgraded' }
    else {
      const pushed = pushWithUpstream(r, name)
      extra = { push: pushed.status === 0 ? 'done' : 'rejected' }
      if (pushed.status !== 0) notes.push(pushed.stderr.trim())
    }
  }
  return ['done', name, notes.length > 0 ? notes.join('\n') : undefined, extra]
}

const CARRY_PR_LEAD =
  'only accepts pull requests here, so these local commits moved to this branch. Retitle before merging if they deserve a release.'

// HEAD must name the trunk itself: a detached HEAD at the trunk's tip is not enough, since `reset --keep` there would move HEAD and leave the trunk.
function onTrunkAt(r, tip) {
  const head = git(r.root, ['symbolic-ref', '-q', 'HEAD'], { env: r.env })
  if (head.status !== 0 || head.stdout.trim() !== `refs/heads/${r.trunk}`) return 'not-on-trunk'
  return localTipNow(r, r.trunk) === tip ? null : 'trunk-moved'
}

// Invariant 11: the trunk moves only after its commits are safe on `origin` under the carry branch, only by `reset --keep` (which refuses to throw
// away an uncommitted edit), and only while HEAD is still the trunk at the surveyed tip — re-proved just before the reset as well as up front, since
// the push in between may take long enough for a commit to land. A `reset --keep` on the wrong branch would rewind someone's feature branch (Review
// Focus 3). Every re-proof that fails before the branch exists is a skip with nothing touched; a refused push removes the just-made local branch,
// which points at the trunk's own tip, so nothing is lost (Review Focus 4). Once the trunk is reset the carry is done whatever `gh` does: the work is
// on `origin`, and a missing PR is something the report tells the user to open by hand (Review Focus 5). Nothing here is a deletion, so
// deleted.log is not written. `gh` gets an argv array like every other child, so a title or subject never crosses a shell.
function carryTrunk(r, a) {
  if (r.downgraded) return ['skipped', 'downgraded']
  const moved = onTrunkAt(r, a.expectTip)
  if (moved !== null) return ['skipped', moved]
  const originTrunk = `refs/remotes/origin/${r.trunk}`
  if (!refExists(r, originTrunk) || git(r.root, ['merge-base', '--is-ancestor', originTrunk, a.expectTip], { env: r.env }).status !== 0) {
    return ['skipped', 'trunk-diverged']
  }
  if (refExists(r, `refs/heads/${a.target}`) || refExists(r, `refs/remotes/origin/${a.target}`)) return ['skipped', 'branch-exists']

  const opts = { env: r.env }
  const created = git(r.root, [...SAFE_MUTATE_CONFIG, 'branch', '--no-track', '--', a.target, a.expectTip], opts)
  if (created.status !== 0) return ['failed', 'git-failed', created.stderr.trim()]
  const pushed = pushWithUpstream(r, a.target)
  if (pushed.status !== 0) {
    git(r.root, [...SAFE_MUTATE_CONFIG, 'update-ref', '-d', `refs/heads/${a.target}`, a.expectTip], opts)
    return ['failed', 'push-failed', pushed.stderr.trim()]
  }

  const movedSince = onTrunkAt(r, a.expectTip)
  if (movedSince !== null) return ['failed', 'reset-failed', `${movedSince} while the carry branch was pushed; the trunk was not reset`]
  const reset = git(r.root, [...SAFE_MUTATE_CONFIG, 'reset', '--keep', originTrunk], opts)
  if (reset.status !== 0) return ['failed', 'reset-failed', reset.stderr.trim()]

  const commits = Array.isArray(a.commits) ? a.commits : []
  const body = [`Opened by /git-sync: ${r.trunk} ${CARRY_PR_LEAD}`, '', ...commits.map((c) => `- ${String(c?.sha).slice(0, 7)} ${c?.subject}`)]
  const gh = spawnSync('gh', ['pr', 'create', '--base', r.trunk, '--head', a.target, '--title', a.title, '--body', body.join('\n')], {
    cwd: r.root,
    env: { ...process.env, ...r.env },
    encoding: 'utf8',
    timeout: ghTimeoutMs(r.env),
    maxBuffer: SPAWN_MAX_BUFFER,
  })
  const extra = { pr: null, tip: a.expectTip }
  if (gh.error?.code === 'ENOENT') return ['done', 'carried', 'gh absent', extra]
  const firstLine = (s) => (s ?? '').trim().split('\n')[0].trim()
  if (gh.error || gh.status !== 0) return ['done', 'carried', `gh pr create failed: ${firstLine(gh.stderr) || gh.error?.message || `exit ${gh.status}`}`, extra]
  const pr = firstLine(gh.stdout)
  if (pr === '') return ['done', 'carried', 'gh pr create failed: it printed no PR URL', extra]
  return ['done', 'carried', undefined, { ...extra, pr }]
}

const APPLY_STEPS = {
  'stash-branch': (ctx, r, a) => stashBranch(r, a),
  'stash-drop': (ctx, r, a) => dropStash(r, a.target),
  'remove-worktree': removeWorktree,
  'push-branch': (ctx, r, a) => pushBranch(r, a),
  'delete-remote': deleteRemote,
  'delete-local': deleteLocal,
  'carry-trunk': (ctx, r, a) => carryTrunk(r, a),
}

// The outcome of an action that threw.
const failedBy = (err) => ['failed', err instanceof GitError ? 'git-failed' : 'internal', err.message]

// The kinds that are nothing without the network, skipped once it has stalled (R55). `stash-branch` is not one: it still branches, only its push is left out.
const NETWORK_KINDS = new Set(['push-branch', 'delete-remote', 'carry-trunk'])

// What the steps carry through one run over `actions`. `saved`: the branches with a saved removal. `notRemoved`: those of them where a removal, saved or not,
// did not run (R77). Such a worktree may have left its branch meanwhile, which `localHeld` cannot see. `originHeld`: the branches whose copy on origin R83
// kept, with that outcome.
const stepContext = (ctx, actions, warnings) => ({
  ...ctx, warnings, issuesNow: new Map(), saved: savedBranches(actions), notRemoved: new Set(), originHeld: new Map(),
})

// Runs one action and returns its Result. An error is that action's own `failed` result.
function runStep(actx, r, a) {
  let outcome
  try {
    const stalled = NETWORK_KINDS.has(a.kind) && stalledNetwork.has(r.root)
    outcome = stalled ? ['skipped', 'network-timeout'] : APPLY_STEPS[a.kind](actx, r, a)
  } catch (err) {
    outcome = failedBy(err)
  }
  const [status, reason, detail, extra] = outcome
  return { kind: a.kind, target: a.target, status, reason, ...(detail === undefined ? {} : { detail }), ...extra }
}

// R20: `worktree prune` runs first, so a worktree whose directory was deleted by hand no longer holds its branch when the deletions come to it;
// `pruned` is whatever the prune dropped from `worktree list`. The actions then run in §10.9 order whatever order the plan lists them in (a stable
// sort, so one kind keeps the plan's order). A linked worktree is refused as in preflight: this tree's HEAD is what `protected` guards, and from a
// linked tree the main tree's own branch would be hidden from the worktree list `delete-local` consults.
//
// R55: apply.json is saved after every action, marked `partial` until the last one has run, so a kill loses the record of the action in flight and no other.
// Its warning is what `report` prints when no later write replaces that file.
//
// R36: once the plan is loaded, apply.json is written on every way out. A failed prune is a warning, not an escape: the actions still run, and a
// worktree the prune would have dropped still holds its branch, so `delete-local` skips it. Any error inside one action is that action's `failed`
// result — `git-failed` for a git call, `internal` for anything else — and the rest still run. An error outside every action (listing the worktrees
// around the prune, say) writes what has run so far as a `partial` apply.json and then rethrows, so the caller still sees an engine failure (R33)
// — with `stateWritten` set on the error, so that `main` leaves that file as it is (R51) —
// while the report still prints a recovery line for every deletion this run made.
function apply(ctx, planFile) {
  if (ctx.linked) throw new Stop('linked-worktree', { root: ctx.root })
  const r = repo(ctx.root, { env: ctx.env })
  const actions = readPlan(ctx, planFile)

  const warnings = []
  const actx = stepContext(ctx, actions, warnings)
  let pruned = []
  const results = []
  const savePartial = (why) => {
    const early = `apply stopped early: ${why}; results cover only the actions before it`
    return trySaveState(ctx, 'apply', { ok: true, cmd: 'apply', partial: true, pruned, results, warnings: [...warnings, early] })
  }
  try {
    const before = listWorktrees(r, { dirty: false }).map((wt) => wt.path)
    const prune = git(r.root, [...SAFE_MUTATE_CONFIG, 'worktree', 'prune'], { env: r.env })
    if (prune.status !== 0) warnings.push(`worktree prune failed: ${prune.stderr.trim()}`)
    const after = new Set(listWorktrees(r, { dirty: false }).map((wt) => wt.path))
    pruned = before.filter((p) => !after.has(p))

    for (const a of inRankOrder(actions)) {
      const result = runStep(actx, r, a)
      if (a.kind === 'remove-worktree' && result.status !== 'done' && actx.saved.has(a.branch)) actx.notRemoved.add(a.branch)
      results.push(result)
      savePartial('it was ended before it finished')
    }
  } catch (err) {
    err.stateWritten = savePartial(err.message)
    throw err
  }
  return { pruned, results, warnings }
}

// What `finish` says of a reason code where `REASON_TEXT` has nothing, or speaks of a survey or a plan, which `finish` has not.
const KEPT_TEXT = {
  'no-such-branch': 'there is no local branch of that name',
  'worktree-locked': 'its worktree is locked',
  'worktree-dirty': 'its worktree holds files that are in no commit, or could not be checked',
  'may-hold-commits': 'the branch or its worktree may hold a commit found nowhere else',
  'in-progress': 'a git operation is in progress in its worktree',
  locked: 'its worktree was locked in the meantime',
  'worktree-gone': 'its worktree was removed in the meantime',
  'worktree-changed': 'the files in its worktree changed in the meantime',
  'head-moved': 'its worktree moved to another commit or branch in the meantime',
  'tip-moved': 'the branch moved to another commit in the meantime',
  'branch-gone': 'the branch was deleted by somebody else in the meantime',
  'checked-out-in-worktree': 'it is checked out in a worktree',
  protected: 'it is checked out in the main tree',
  'network-timeout': 'a network call timed out',
}
const keptText = (reason) => KEPT_TEXT[reason] ?? REASON_TEXT[reason] ?? reason

// Is `wt` in the middle of an operation? One without a git dir to read is not: there is none, or `dirty` keeps it.
function unfinishedTree(r, wt) {
  const gitDir = worktreeGitDir(wt.path)
  return gitDir !== null && midOperation(r, wt.path, gitDir)
}

// Why branch `name` stays before anything of it is touched, as `{ reason, detail }`, or null when all of it may go. `rec` is its record, `holders` its
// worktrees.
function finishHold(r, name, rec, holders) {
  const hold = (reason, detail = keptText(reason)) => ({ reason, detail })
  if (name === r.trunk) return hold('protected', `${name} is the trunk`)
  if (!rec?.local) return hold('no-such-branch')
  if (rec.openPr === null && holders.some((wt) => wt.locked)) return hold('worktree-locked')
  // A merged branch that an open PR keeps says first how it was merged, which is no reason to keep it.
  if (rec.bucket === 'protected') return hold('protected', rec.reason.replace(/^merged[^;]*; /, ''))
  if (rec.bucket !== 'merged') return hold('not-merged', `not shown to be merged into ${r.trunk} on origin; ${rec.reason}`)
  if (holders.some((wt) => unfinishedTree(r, wt))) return hold('protected', keptText('in-progress'))
  if (heldByOperation(r, name)) return hold('protected', 'git still holds it for a rebase or bisect in a worktree, whose directory may be gone')
  const reason = mergedHold(rec, holders, { rest: false })
  if (reason === null) return null
  return hold(reason, reason === 'worktree-in-use' ? busyText(holders) : undefined)
}

// Why the branch stays when the step behind `result` did not run through. A failed step's detail is git's own message; a skipped one's only names something,
// such as a process or a PR.
function undoneHold({ status, reason, detail }) {
  if (!detail) return { reason, detail: keptText(reason) }
  return { reason, detail: status === 'failed' ? detail : `${keptText(reason)}: ${detail}` }
}

// `finish <branch>`: removes one merged branch, its worktrees and its copy on `origin`, after the user said yes to exactly that. It judges the branch as the
// survey does and runs `apply`'s own steps, which prove everything again. It may run while a full run is part-way on the same repo, so it neither reads nor
// writes that run's state, and it never prunes worktrees, which would reach other branches' ones.
//
// The merge is proved against `origin/<trunk>`, as where the trunk is PR-only: nothing here syncs the local trunk before, or pushes it after.
function finish(ctx, name) {
  if (ctx.linked) throw new Stop('linked-worktree', { root: ctx.root })
  repo(ctx.root, { env: ctx.env }) // its stops come before the fetch moves a ref
  fetchOrigin(ctx)
  const r = repo(ctx.root, { env: ctx.env })

  const holders = listWorktrees(r, { only: name })
  const [found] = branchRecords(r, holders, true, new Set(), name)
  const rec = found && withUse(found, holders)
  const warnings = [...r.warnings]
  const kept = finishHold(r, name, rec, holders)
  const payload = { branch: name, trunk: r.trunk, finished: false, kept, results: [], recovery: [], warnings }
  if (kept !== null) return payload

  // With `localTip` the copy on origin stays when somebody works on the local branch again.
  const actions = inRankOrder([
    ...holders.map((wt) => ({ ...worktreeRemoval(wt, rec), branch: name })),
    ...branchDeletions(rec, 'merged', r.downgraded, { localTip: rec.local.sha }),
  ])
  const actx = { ...stepContext(ctx, actions, warnings), finishing: true }
  const results = []
  for (const a of actions) {
    const result = runStep(actx, r, a)
    results.push(result)
    // The copy on origin is not to go while a worktree of the branch stays.
    if (a.kind === 'remove-worktree' && result.status !== 'done') break
  }
  const undone = results.find((result) => result.status !== 'done')
  return {
    ...payload,
    finished: undone === undefined && localTipNow(r, name) === null,
    kept: undone === undefined ? null : undoneHold(undone),
    results,
    recovery: results.filter(isDoneDeletion).map(recoveryCommand),
  }
}

// Phase 8 (§12): turns the state files every earlier phase left behind into one markdown report,
// without re-touching the repo — this phase is pure read-and-render. `reason` codes on a Result
// are kept visible everywhere (T13/T14 read them back out of the report), but a handful the user
// would otherwise misread earn a short gloss in parentheses; everything else prints as its bare
// code, which is deliberately the more common case (R24's "word it neutrally" is the exception,
// not the rule — most reasons are already self-explanatory: `protected`, `branch-gone`, …).
const REASON_TEXT = {
  // R24: also covers a remote branch the other machine already deleted — worded so neither reading
  // blames a specific actor.
  'lease-failed': 'remote branch changed or already gone',
  // Of a branch only: a trunk that moved is `trunk-moved`, below.
  'tip-moved': 'the branch moved since the survey',
  // R55: this action was not tried at all.
  'network-timeout': 'a network call timed out earlier in this run',
  'in-progress': 'a rebase or bisect is in progress there',
  'git-failed': 'the git command failed',
  'not-merged-on-origin': 'not provably merged into the trunk on origin',
  'not-superseded-on-origin': 'its changes are not shown to have landed on the trunk on origin',
  'worktree-in-use': 'a process runs in it, or that could not be told',
  'worktree-used-recently': 'used in the last 24 hours',
  'not-saveable': 'its edits cannot be saved',
  'save-failed': 'saving its edits failed',
  'removal-skipped': 'the removal of its worktree did not run',
  'base-of-open-pr': 'an open PR uses it as its base',
  'pr-base-unknown': 'could not read whether an open PR uses it as its base',
  'issue-not-confirmed': 'GitHub did not confirm again that its issue is done and no PR is open',
  'local-branch-appeared': 'a local branch of that name has appeared since the survey',
  // R36: an error that is not git's own, caught per action so the rest of the plan still ran.
  internal: 'an unexpected engine error; see detail',
  // R25/R26/R45: these five reasons must say the stash itself was kept, except `stash-gone` —
  // there is no stash left to have kept.
  'io-failed': 'filesystem error while branching the stash; stash kept',
  'stash-conflict': 'the stash could not be applied cleanly; stash kept',
  'secret-or-junk': 'the stash holds a secret- or junk-shaped file; stash kept',
  'name-conflict': 'the branch name is already in use; stash kept',
  'stash-gone': 'the stash no longer exists',
  // push-trunk's own refusal reasons (§10.6).
  'not-allowed': 'pushing the trunk is disabled for this repo',
  'pr-only': 'the trunk only accepts pull requests here',
  'dirty-tree': 'uncommitted files were left in the tree',
  'no-verify': 'no verify has run for this commit',
  'stale-verify': 'verify is for a different commit',
  'verify-unfinished': 'verify did not finish for this commit',
  red: 'checks are red',
  rejected: 'the push was rejected',
  'nothing-to-push': 'the trunk is already up to date on the remote',
  // carry-trunk's skip and fail reasons: each says what held the carry back, and `reset-failed` also says where the work is, since that is the
  // one outcome where the branch is on `origin` but the trunk was not moved.
  'trunk-moved': 'the trunk moved since the survey',
  'not-on-trunk': 'HEAD is not on the trunk',
  'trunk-diverged': 'the local trunk no longer descends from origin',
  'branch-exists': 'the carry branch name is already taken',
  'push-failed': 'the carry branch could not be pushed',
  'reset-failed': 'the trunk could not be moved back; the carry branch is on origin',
}

function describeReason(reason) {
  if (reason == null) return 'unknown'
  const text = REASON_TEXT[reason]
  return text ? `${reason} (${text})` : reason
}

// R29: a recovery line exists so it can be pasted straight into a shell, and git's own `check-ref-format` allows characters — `$ ( ) ; & | \` ' "`
// among them — that are meaningful to `sh`. A name made only of the safe token characters prints bare (the common case, and lets the many existing
// examples in this file's own comments read naturally); anything else is POSIX single-quoted, with an embedded `'` escaped as `'\''` — the standard
// way to close the quote, emit a literal quote, and reopen it. A quoted token concatenates with the plain text around it into one shell word with no
// space needed, so this drops in wherever a name is interpolated without changing the surrounding line shape.
const SAFE_SH_TOKEN = /^[A-Za-z0-9._/@+-]+$/
function shQuote(s) {
  return SAFE_SH_TOKEN.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`
}

// §12 "Committed": the list `sync` recorded (R54). Without one, sync stopped or never ran, so the trunk has not moved and the log below is right.
function committedLines(ctx, preflightState, syncState) {
  if (!Array.isArray(syncState?.committed)) return commitsSince(ctx, preflightState)
  return syncState.committed.map(({ sha, subject, onOrigin, dropped }) => {
    const short = git(ctx.root, ['rev-parse', '--short', sha], { env: ctx.env })
    let note = ''
    if (onOrigin) note = ` (already on origin/${syncState.trunk})`
    else if (dropped) note = ` (dropped by the rebase as already applied, but its change was not found on origin/${syncState.trunk})`
    return `- ${short.status === 0 ? short.stdout.trim() : sha.slice(0, 7)} ${subject}${note}`
  })
}

// Every commit made on the branch preflight started this run on, since the SHA it
// started at — the model's own commit (stage-scan → commit) plus anything the user added by hand.
// Right only while the trunk has not been rebased since preflight: `committedLines` decides that.
// `startBranch` may since have been deleted (rare: a user branch that was itself merged and
// cleaned up mid-run) or never existed as a ref name at all outside a test fixture, so a missing
// ref quietly yields no commits rather than a crash.
function commitsSince(ctx, preflightState) {
  if (!preflightState?.startBranch) return []
  if (!refExists(ctx, `refs/heads/${preflightState.startBranch}`)) return []
  const log = git(ctx.root, ['log', '--format=%h %s', `${preflightState.startHead}..refs/heads/${preflightState.startBranch}`], {
    env: ctx.env,
  })
  if (log.status !== 0) return []
  return log.stdout.split('\n').filter(Boolean).map((line) => `- ${line}`)
}

function heldText({ count, files }) {
  const more = count > files.length ? `, and ${count - files.length} more` : ''
  return `${count} uncommitted path${count === 1 ? '' : 's'} left in the tree (${files.join(', ')}${more})`
}

// R60: why this run is not a complete one, in one line, or null when it is. Red checks and a refused push are results of a complete run.
function incompleteReason(stopped, syncState, applyState) {
  if (stopped) return `git-sync stopped at ${stopped.cmd}: ${stopped.stop}`
  if (syncState?.held) return `git-sync: ${syncState.trunk} not synced, ${heldText(syncState.held)}`
  if (!applyState) return 'git-sync: the cleanup did not run'
  return applyState.partial ? 'git-sync: the cleanup did not finish' : null
}

// §12 "Trunk": commits pulled, each discovered check's verdict, then whether the trunk push
// landed. Each piece is independent — a `sync` stop before `verify` ever ran still gets its own
// "pulled" line, an unverified repo (no checks discovered) still gets its push line. An install prints only when it failed: the checks did not run then, so
// nothing else here would say why verify is red.
function trunkLines(syncState, verifyState, pushTrunkState, surveyState, applyState) {
  const lines = []
  if (syncState?.held) lines.push(`- not synced: ${heldText(syncState.held)}`)
  else if (syncState) lines.push(`- pulled ${syncState.pulled} commit${syncState.pulled === 1 ? '' : 's'}`)
  if (verifyState) {
    const { install } = verifyState
    if (install && (install.timedOut || install.exit !== 0)) {
      lines.push(`- install: ${install.timedOut ? 'timeout' : 'FAIL'} (${install.command}; log ${install.log})`)
    }
    for (const check of verifyState.checks) {
      const verdict = check.timedOut ? 'timeout' : check.exit === 0 ? 'pass' : 'FAIL'
      lines.push(`- ${check.name}: ${verdict}`)
    }
    if (verifyState.partial) lines.push('- verify did not finish: a check that is not listed here has no result')
  }
  if (pushTrunkState) {
    lines.push(
      pushTrunkState.pushed
        ? '- pushed'
        : `- not pushed: ${describeReason(pushTrunkState.reason)}${pushTrunkState.detail ? ` (${pushTrunkState.detail})` : ''}`,
    )
  }
  lines.push(...carryLines(surveyState, applyState))
  return lines
}

// The `carry-trunk` result, if the plan had one. A `done` carry names the branch and the PR, and always prints the line that undoes the trunk move: the
// reset is the one thing in this skill that rewinds a branch the user did not name, so the way back sits next to it. A null `pr` (gh absent, or
// `gh pr create` failing after the branch was pushed) prints the exact command to open it by hand, built from the title the survey offered, shell-quoted
// like every other recovery line since a commit subject can hold `$(…)` or a quote. A skipped or failed carry says why, so the reasons REASON_TEXT
// glosses for it are shown somewhere.
function carryLines(surveyState, applyState) {
  const result = applyState?.results?.find((r) => r.kind === 'carry-trunk')
  if (!result) return []
  const trunk = surveyState?.trunk ?? 'main'
  if (result.status !== 'done') {
    return [`- carry to ${result.target}: ${result.status} (${describeReason(result.reason)})${result.detail ? `: ${result.detail}` : ''}`]
  }
  const branch = shQuote(result.target)
  const title = surveyState?.carry?.title
  const byHand = `open it by hand: gh pr create --base ${shQuote(trunk)} --head ${branch} --title ${shQuote(title ?? '')}`
  const detail = result.detail ? ` (${result.detail})` : ''
  return [
    `- carried to ${result.target}: ${result.pr ?? byHand}${result.pr ? '' : detail}`,
    `  undo the trunk move with \`git reset --keep ${result.tip}\` (run on ${trunk})`,
  ]
}

const isDoneDeletion = (result) => (result.kind === 'delete-local' || result.kind === 'delete-remote') && result.status === 'done'

// The command that brings back what a done deletion took.
function recoveryCommand({ kind, target, sha }) {
  const name = shQuote(target)
  return kind === 'delete-local' ? `git branch ${name} ${sha}` : `git push origin ${sha}:refs/heads/${name}`
}

// §12 "Deleted"/"Kept". R30: built entirely from *this run's* apply.json, never from deleted.log — the log is a cross-run ledger (preflight's reset
// explicitly spares it), so pairing a Result up with "whichever log line happens to sit at the matching position in the tail" broke the moment apply
// ran twice without an intervening survey (§10.10 says that must always be safe): the second, no-op apply's own zero `done` deletes left nothing to
// pair against, which is correct for Deleted, but doesn't by itself stop Kept from describing an already-gone branch as merely "skipped". Each done
// delete-local/delete-remote Result now carries the tip it deleted as `sha` (added in `deleteLocal`/`deleteRemote` above), so Deleted reads it straight
// off the Result with no log lookup at all.
//
// A branch "survives" (and so appears under Kept) unless every side of it the survey saw (local, remote, or both) is now accounted for — either
// deleted this run (`done`) or, for the local side, already gone before this run ever started (`branch-gone`: unambiguous, since a local ref either
// exists or it doesn't). `lease-failed` is deliberately *not* treated as resolved here even though it can also mean "already gone" (R24) — it's
// genuinely ambiguous with "the other machine changed it first", so a side reported that way still counts as kept rather than silently dropped. A
// side resolved via `branch-gone` is left out of the "planned delete skipped" reasons entirely: printing "skipped: branch-gone" would read as "still
// there, we chose not to delete it", the opposite of what a resolved side means.
function buildDeletedAndKept(surveyState, applyState) {
  if (!surveyState) return { deleted: [], kept: [] }
  const results = applyState?.results ?? []
  const resultFor = (kind, target) => results.find((r) => r.kind === kind && r.target === target)
  const doneDeletes = results.filter(isDoneDeletion)

  const deleted = []
  for (const r of doneDeletes) {
    const rec = surveyState.branches.find((b) => b.name === r.target)
    let bucket = bucketLabel(rec?.bucket ?? 'unknown')
    if (rec?.issue?.done) bucket = `issue #${rec.issue.number} closed`
    else if (bucket === 'superseded') bucket = `superseded: its changes were already on ${surveyState.trunk}`
    const side = r.kind === 'delete-remote' ? 'remote' : 'local'
    deleted.push(`- ${r.target} (${bucket}) — ${side}`, `  \`${recoveryCommand(r)}\``)
  }

  const resolved = (r) => r.status === 'done' || r.reason === 'branch-gone'
  const skipText = (r) => `${describeReason(r.reason)}${r.reason === 'base-of-open-pr' ? `: ${r.detail}` : ''}`
  const kept = []
  for (const rec of surveyState.branches) {
    const sides = []
    if (rec.local) sides.push(resultFor('delete-local', rec.name))
    if (rec.remote) sides.push(resultFor('delete-remote', rec.name))
    const attempted = sides.filter(Boolean)
    if (attempted.length > 0 && attempted.length === sides.length && attempted.every(resolved)) continue
    const skipped = [...new Set(attempted.filter((r) => !resolved(r)).map(skipText))]
    const reason = skipped.length > 0 ? `planned delete skipped: ${skipped.join(', ')}` : rec.reason
    kept.push(`- ${rec.name} (${bucketLabel(rec.bucket)}): ${reason}`)
  }
  return { deleted, kept }
}

// §12 "Pushed branches": `push-branch` results only — stash and worktree actions get their own
// sections below.
function pushedBranchLines(applyState) {
  return (applyState?.results ?? [])
    .filter((r) => r.kind === 'push-branch')
    .map((r) =>
      r.status === 'done'
        ? `- ${r.target}: pushed`
        : `- ${r.target}: ${r.status} (${describeReason(r.reason)})${r.detail ? `: ${r.detail}` : ''}`,
    )
}

// §12 "Stashes": `stash-branch` names the branch it made (R25's `reason` — the branch name on
// `done`, an ordinary skip/fail code otherwise); `stash-drop` reports only whether the drop itself
// landed. `detail` on a `stash-branch` `done` carries "stash kept" or "stash not dropped" prose or a
// rejected push's stderr (or both, newline-joined by the engine) — shown indented under the line
// rather than folded into it, since either can be multi-line.
function stashLines(applyState) {
  return (applyState?.results ?? [])
    .filter((r) => r.kind === 'stash-branch' || r.kind === 'stash-drop')
    .map((r) => {
      const short = r.target.slice(0, 7)
      if (r.kind === 'stash-drop') {
        return r.status === 'done'
          ? `- ${short}: dropped`
          : `- ${short}: ${r.status} (${describeReason(r.reason)})${r.detail ? `: ${r.detail}` : ''}`
      }
      if (r.status !== 'done') return `- ${short}: ${r.status} (${describeReason(r.reason)})${r.detail ? `: ${r.detail}` : ''}`
      let line = `- ${short}: branched as ${r.reason}`
      if (r.push === 'done') line += ' (pushed)'
      else if (r.push === 'downgraded') line += ' (push skipped: repo downgraded)'
      else if (r.push === 'rejected') line += ' (push rejected)'
      else if (r.push === 'network-timeout') line += ` (not pushed: ${REASON_TEXT['network-timeout']})`
      if (r.detail) line += `\n  ${r.detail.split('\n').join('\n  ')}`
      return line
    })
}

// §12 "Worktrees": `apply`'s own metadata prune (R20) runs before any deletion and is reported
// first, then every `remove-worktree` result. One whose edits were saved names the ref, and the command that brings them back in a worktree (R77), also when
// the removal did not follow.
function worktreeLines(applyState) {
  if (!applyState) return []
  const lines = applyState.pruned.map((p) => `- pruned: ${p}`)
  for (const r of applyState.results.filter((r) => r.kind === 'remove-worktree')) {
    const done = r.status === 'done'
    const line = done ? `- ${r.target}: removed` : `- ${r.target}: ${r.status} (${describeReason(r.reason)})${r.detail ? `: ${r.detail}` : ''}`
    if (!r.saved) lines.push(line)
    else {
      lines.push(`${line}${done ? ', its edits saved as' : '; a copy is saved as'} ${r.saved.ref}`)
      lines.push(`  \`git worktree add ${shQuote(r.target)} ${r.saved.sha}\``)
    }
  }
  return lines
}

// R81: the folders in the two worktree directories that git has no worktree at, for the user to look at; nothing here is ever removed. A folder that holds a
// worktree deeper down (`feat/live`) is not one. Paths are compared by the native real path, which also gives the case that is on disk: a worktree added under
// another spelling of its folder must not read as left over. A list that git cannot give says nothing about any folder, so it leaves no section.
function notWorktreeLines(ctx) {
  const listed = git(ctx.root, ['worktree', 'list', '--porcelain'], { env: ctx.env })
  if (listed.status !== 0) return []
  const realPath = (p) => {
    try {
      return fs.realpathSync.native(p)
    } catch {
      return null
    }
  }
  const registered = listed.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .map((wtPath) => realPath(wtPath) ?? wtPath)

  const lines = []
  for (const parent of [path.join(ctx.root, '.worktrees'), path.join(ctx.root, '.claude', 'worktrees')]) {
    let entries
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true })
    } catch {
      continue
    }
    // A symlink is no directory to `isDirectory`, so it is left out with the files.
    for (const entry of entries.filter((e) => e.isDirectory())) {
      const dir = path.join(parent, entry.name)
      const real = realPath(dir)
      if (real && !registered.some((wt) => wt === real || wt.startsWith(real + path.sep))) lines.push(`- ${dir}`)
    }
  }
  return lines.sort()
}

// §12 "Warnings": preflight's, verify's and apply's own warnings (R36), the survey's about its issue lookup (R66), plus three the report adds itself from
// context those phases don't carry a dedicated warning for: a downgraded repo (R6, so a reader
// isn't left wondering why nothing was pushed), an unverified run (no checks discovered at all,
// distinct from a red one), and R17's open-PR blind spot when GitHub's own `gh` was unavailable —
// every merged bucket this run trusted was proven by git alone, never by an open-PR check.
function warningLines(preflightState, verifyState, surveyState, applyState) {
  const lines = [preflightState?.warnings, surveyState?.issueWarnings, verifyState?.warnings, applyState?.warnings].flatMap((warnings) => warnings ?? [])
  const downgraded = preflightState?.downgraded ?? surveyState?.downgraded ?? false
  if (downgraded) lines.push('downgraded: trunk not pushed, remote branches untouched')
  if (verifyState?.status === 'unverified') lines.push('unverified: no checks found')
  if (surveyState?.remoteKind === 'github' && surveyState?.gh === 'absent') {
    const origin = downgraded ? '' : '; no branch with a copy on origin was deleted'
    lines.push(`gh absent: open-PR protection was off; merged branches were judged by git proofs only${origin}`)
  }
  // A PR-only trunk the survey could not read the rules of is PR-only by the safe default, not by fact — say so, so a user whose trunk takes pushes
  // knows why nothing was pushed.
  const reason = surveyState?.trunkPrOnlyReason
  const trunk = surveyState?.trunk ?? 'main'
  if (surveyState?.trunkPrOnly && (reason === 'gh-absent' || reason === 'gh-failed')) {
    lines.push(`could not read ${trunk}'s rules (${reason}): treated as PR-only`)
  }
  const carryDone = applyState?.results?.some((r) => r.kind === 'carry-trunk' && r.status === 'done')
  if (surveyState?.trunkPrOnly && surveyState.trunkAhead > 0 && !carryDone) {
    lines.push(`${surveyState.trunkAhead} local ${trunk} commit(s) stay unpushed: ${trunk} only accepts pull requests here`)
  }
  return lines
}

// Phase 8 itself. Every earlier phase's state is read through `at()`, which drops a phase's
// payload — even if the file is still sitting there from a stale previous run — the moment that
// phase or an earlier one stopped this run, so a stop always reads as "nothing later happened"
// regardless of what leftover JSON happens to be on disk (§3's per-run overwrite already prevents
// this in the normal case; `at()` is the belt to that braces). `PHASES` minus this phase
// itself is exactly the fixed order §4 defines.
function report(ctx) {
  const order = PHASES.filter((name) => name !== 'report')
  // R28: a state file this run can't parse is caught right here, per file, and downgraded to "never ran" plus a named warning — the one place in
  // the engine allowed to treat `bad-state` as recoverable, since surviving a damaged run is this phase's entire purpose. Every other reader of
  // `readState` lets the same Stop propagate as its own subcommand's `ok:false`.
  const raw = {}
  const unreadable = []
  for (const name of order) {
    try {
      raw[name] = readState(ctx, name)
    } catch (err) {
      if (!(err instanceof Stop) || err.stop !== 'bad-state') throw err
      raw[name] = null
      unreadable.push(`${name}.json`)
    }
  }
  // R59: a refused scan ends phase 1 and not the run, so once `sync` has run after it, it is a line of the report and no longer the point it stopped at.
  const notCommitted = raw['stage-scan']?.ok === false && raw.sync?.ok ? raw['stage-scan'] : null
  const stoppedAt = order.find((name) => raw[name]?.ok === false && raw[name] !== notCommitted)
  const stoppedIndex = stoppedAt ? order.indexOf(stoppedAt) : order.length
  const at = (name) => {
    const state = order.indexOf(name) <= stoppedIndex ? raw[name] : null
    return state && state.ok !== false ? state : null
  }

  const preflightState = at('preflight')
  const syncState = at('sync')
  const surveyState = at('survey')
  const verifyState = at('verify')
  const pushTrunkState = at('push-trunk')
  const applyState = at('apply')
  const { deleted, kept } = buildDeletedAndKept(surveyState, applyState)
  const warnings = [
    ...warningLines(preflightState, verifyState, surveyState, applyState),
    ...unreadable.map((file) => `state file ${file} unreadable`),
  ]

  const sections = [
    ['Committed', committedLines(ctx, preflightState, syncState)],
    ['Trunk', trunkLines(syncState, verifyState, pushTrunkState, surveyState, applyState)],
    ['Deleted', deleted],
    ['Kept', kept],
    ['Pushed branches', pushedBranchLines(applyState)],
    ['Stashes', stashLines(applyState)],
    ['Not asked', (surveyState?.unasked ?? []).map((line) => `- ${line}`)],
    ['Worktrees', worktreeLines(applyState)],
    ['Not worktrees', notWorktreeLines(ctx)],
    ['Warnings', warnings],
  ]

  const body = ['# git-sync report', '']
  const withDetail = ({ stop, detail }) => `${stop}${detail && Object.keys(detail).length > 0 ? ` — ${JSON.stringify(detail)}` : ''}`
  if (notCommitted) body.push(`Not committed: ${withDetail(notCommitted)}`, '')
  if (stoppedAt) body.push(`Stopped at ${stoppedAt}: ${withDetail(raw[stoppedAt])}`, '')
  for (const [heading, lines] of sections) {
    if (lines.length === 0) continue
    body.push(`## ${heading}`, ...lines, '')
  }
  const markdown = body.join('\n').replace(/\n+$/, '\n')

  const reportPath = path.join(ctx.stateDir, 'last-report.md')
  fs.mkdirSync(ctx.stateDir, { recursive: true })
  fs.writeFileSync(reportPath, markdown)
  return { path: reportPath, markdown, incomplete: incompleteReason(stoppedAt ? raw[stoppedAt] : null, syncState, applyState) }
}

// R60: a routine's wrapper names a file in `ROUTINE_INCOMPLETE_FILE` and fails the step on its first line, since a session that ended with "stopped, nothing
// was done" exits 0 like any other. It says so from preflight on, so a session that ends anywhere before the report leaves that behind; a stop puts its
// own name there, and only the report of a complete run empties it. A write that fails must not fail the phase. A call that is no phase says nothing about
// the run.
function markIncomplete({ cmd, ok, stop, incomplete }) {
  const file = process.env.ROUTINE_INCOMPLETE_FILE
  if (!file || !PHASES.includes(cmd)) return
  let why
  if (!ok) why = `git-sync stopped at ${cmd}: ${stop}`
  else if (cmd === 'preflight') why = 'git-sync did not finish'
  else if (cmd === 'report') why = incomplete
  else return
  try {
    fs.writeFileSync(file, why === null ? '' : `${why}\n`)
  } catch {
    // The wrapper then finds an older line, or none.
  }
}

// Prints the one JSON envelope every subcommand owes stdout, mirrors it into state (the §3
// contract) when there's a repo to hold it, and returns the exit code main() should use.
// R32: a `linked-worktree` refusal is not mirrored. That state dir belongs to the main tree too, and a run from the wrong tree must not overwrite
// the main tree's in-flight `<cmd>.json` (its report would then open with this refusal) or create the dir where none existed. `finish` is not either: a full
// run may be part-way in that dir.
function emit(ctx, envelope) {
  markIncomplete(envelope)
  process.stdout.write(`${JSON.stringify(envelope)}\n`)
  if (ctx && PHASES.includes(envelope.cmd) && envelope.stop !== 'linked-worktree') writeState(ctx, envelope.cmd, envelope)
  return envelope.ok ? 0 : 2
}

// `--cwd <dir>` is the only global flag and may appear on either side of the subcommand. `--answers <file>` is `plan`'s own and `--plan <file>`
// `apply`'s, each resolved against the caller's cwd like any path typed on a command line; missing its value either is a bad argument
// (`undefined`), not an empty plan. `--answers -` is stdin and is never resolved. `--unattended` is `plan`'s too, and excludes `--answers`.
// `rest` is every word after the subcommand that is none of these: `finish`'s branch, and for the others a word they ignore.
function parseArgv(argv) {
  let cwd = process.cwd()
  let cmd = null
  const files = { answers: null, plan: null }
  const modes = {}
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cwd') {
      // Final review Minor 8: a missing directory is a bad argument (`undefined`), as for `--answers`/`--plan`, never a crash in `context()`.
      const dir = argv[i + 1]
      if (dir && !dir.startsWith('--')) i++
      cwd = dir && !dir.startsWith('--') ? dir : undefined
    } else if (argv[i] === '--answers' || argv[i] === '--plan') {
      // A following flag is not a file name: `plan --answers --cwd x` must not read `--cwd` as the answers and lose the cwd.
      const file = argv[i + 1]
      const key = argv[i].slice(2)
      if (file && !file.startsWith('--')) i++
      files[key] = file && !file.startsWith('--') ? (key === 'answers' && file === '-' ? '-' : path.resolve(file)) : undefined
    } else if (argv[i] === '--unattended') {
      modes.unattended = true
    } else if (argv[i] === '--auto-merged') {
      modes.merged = true
    } else if (argv[i] === '--auto-clean') {
      modes.clean = true
    } else if (argv[i] === '--no-questions') {
      modes.noQuestions = true
    } else if (argv[i] === '--source') {
      const value = argv[i + 1]
      const missing = !value || value.startsWith('--')
      if (!missing) i++
      modes.source = missing ? null : value
    } else if (argv[i].startsWith('--source=')) {
      // The one flag that takes a word people also type with an equals sign. Dropped as an unknown word, it would run with no issue check and no hint.
      modes.source = argv[i].slice('--source='.length) || null
    } else if (cmd === null) {
      cmd = argv[i]
    } else {
      rest.push(argv[i])
    }
  }
  return { cmd, cwd, modes, rest, ...files }
}

export function main(argv) {
  const { cmd, cwd, modes, rest, answers, plan: planFile } = parseArgv(argv)
  if (!SUBCOMMANDS.includes(cmd)) {
    process.stderr.write(`${USAGE}unknown command: ${cmd}\n`)
    return 1
  }
  if (cwd === undefined) {
    process.stderr.write(`${USAGE}--cwd <dir> needs a directory\n`)
    return 1
  }
  if ((modes.merged || modes.clean) && cmd !== 'survey') {
    process.stderr.write(`${USAGE}--auto-merged and --auto-clean belong to survey\n`)
    return 1
  }
  if (modes.noQuestions && cmd !== 'survey') {
    process.stderr.write(`${USAGE}--no-questions belongs to survey\n`)
    return 1
  }
  if (modes.source !== undefined && (cmd !== 'survey' || modes.source !== 'github')) {
    process.stderr.write(`${USAGE}--source belongs to survey and takes one value: github\n`)
    return 1
  }
  if (answers !== null && (cmd !== 'plan' || answers === undefined)) {
    process.stderr.write(`${USAGE}--answers <file> belongs to plan and needs a file\n`)
    return 1
  }
  if (modes.unattended && (cmd !== 'plan' || answers !== null)) {
    process.stderr.write(`${USAGE}--unattended belongs to plan and never goes with --answers\n`)
    return 1
  }
  if (planFile !== null && (cmd !== 'apply' || planFile === undefined)) {
    process.stderr.write(`${USAGE}--plan <file> belongs to apply and needs a file\n`)
    return 1
  }

  // A branch name never starts with a dash, so such a word is a mistyped flag.
  if (cmd === 'finish' && (rest.length !== 1 || rest[0] === '' || rest[0].startsWith('-'))) {
    process.stderr.write(`${USAGE}finish takes one branch and no other option than --cwd\n`)
    return 1
  }

  // R3: context resolves before dispatch, so a non-repo is `not-a-repo` whatever the subcommand —
  // the caller learns their cwd is wrong before anything about their subcommand.
  let ctx
  try {
    ctx = context(cwd)
  } catch (err) {
    if (!(err instanceof Stop)) throw err
    return emit(null, { ok: false, cmd, stop: err.stop, detail: err.detail })
  }

  // Each phase's own Stop (a refusal, not a bug) is caught here and turned into the same ok:false
  // envelope the not-a-repo case above uses — the one place main() decides exit code 2 vs a thrown
  // error propagating out as a crash. R51: that error is recorded first, here and in no phase, so `report` can say where the run stopped whichever phase
  // it came from. Exit 1, the empty stdout and the stack on stderr stay (R33).
  try {
    if (cmd === 'preflight') return emit(ctx, { ok: true, cmd, ...preflight(ctx) })
    if (cmd === 'stage-scan') return emit(ctx, { ok: true, cmd, ...stageScan(ctx) })
    if (cmd === 'sync') return emit(ctx, { ok: true, cmd, ...sync(ctx) })
    if (cmd === 'survey') return emit(ctx, { ok: true, cmd, ...survey(ctx, modes) })
    if (cmd === 'plan') return emit(ctx, { ok: true, cmd, ...plan(ctx, answers, modes.unattended === true) })
    if (cmd === 'verify') return emit(ctx, { ok: true, cmd, ...verify(ctx) })
    if (cmd === 'push-trunk') return emit(ctx, { ok: true, cmd, ...pushTrunk(ctx) })
    if (cmd === 'apply') return emit(ctx, { ok: true, cmd, ...apply(ctx, planFile) })
    if (cmd === 'finish') return emit(ctx, { ok: true, cmd, ...finish(ctx, rest[0]) })
    // `report` is the only one of SUBCOMMANDS left, which `cmd` was checked against above, so nothing falls through.
    return emit(ctx, { ok: true, cmd, ...report(ctx) })
  } catch (err) {
    if (!(err instanceof Stop)) {
      const [message] = String(err?.message ?? err).split('\n')
      const failure = { ok: false, cmd, stop: 'engine-failure', detail: { message } }
      markIncomplete(failure)
      if (PHASES.includes(cmd) && !err?.stateWritten) trySaveState(ctx, cmd, failure)
      throw err
    }
    return emit(ctx, { ok: false, cmd, stop: err.stop, detail: err.detail })
  }
}

// Compares realpaths, not raw strings, so this still resolves correctly when the CLI is reached
// through a symlink — a plugin installed from a local checkout, or a hand-made link into
// ~/.claude/skills. `import.meta.url` always resolves to the module's real, resolved path; `process.argv[1]`
// stays whatever path the caller typed, so it has to be resolved the same way before comparing —
// otherwise the guard is false, `main()` never runs, and the CLI is a silent no-op that exits 0.
// Wrapped in try/catch since `argv[1]` can be absent or point at a path that no longer exists.
function isDirectRun() {
  try {
    return fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])
  } catch {
    return false
  }
}

// Unindented on purpose: T1.1 pins the literal line `process.exitCode = main(` as the file's
// last non-empty line, so the entry point stays trivially greppable even while it stays
// conditional on the guard that lets tests `import` this module without also running the CLI.
if (isDirectRun())
process.exitCode = main(process.argv.slice(2))
