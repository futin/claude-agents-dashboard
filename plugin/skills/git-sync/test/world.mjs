// Shared test fixture for git-sync: builds a throwaway "two machines share one remote" world
// per test — a bare origin, two clones (a, b) — and a fully sandboxed git environment, so the
// suite never reads or writes the real $HOME, the real global gitconfig, or the real PATH.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { context } from '../tools/git-sync.mjs'

const CLI_PATH = fileURLToPath(new URL('../tools/git-sync.mjs', import.meta.url))

// macOS ships `/usr/bin/git` as an xcrun shim that only behaves like a real binary when the
// Xcode command line tools are installed at that exact path. Resolving through the calling
// shell's own PATH once (`command -v`, run through /bin/sh so this works whether or not the
// *test* process's PATH has been tampered with) and symlinking that resolved path into each
// world's sandboxed bin/ works on both macOS (Homebrew or Xcode git) and Linux, where
// `command -v` simply reports the one real binary.
function resolveBin(name) {
  const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
  if (!found) throw new Error(`world(): could not resolve "${name}" via the shell's PATH`)
  return found
}
const REAL_GIT = resolveBin('git')
const REAL_SH = resolveBin('sh')

export function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Polls `done` until it holds; false when it still does not after `ms`.
export async function until(done, ms) {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

// Who closes an issue in these tests: the default one may write to the repo, and the other one may not (`ghKnows`).
export const MAINTAINER = { __typename: 'User', login: 'maintainer' }
export const OUTSIDER = { __typename: 'User', login: 'outsider' }

// An issue closed as completed, as GitHub's GraphQL gives it: ISO times in whole seconds, counted back from now. `closer` is the actor of its last closing,
// null for a deleted account, and `closedAs` the reason in that event.
export function issueNode({ closedDaysAgo = 3, createdDaysAgo = 60, stateReason = 'COMPLETED', closer = MAINTAINER, closedAs = stateReason } = {}) {
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z')
  const timelineItems = { nodes: [{ stateReason: closedAs, actor: closer }] }
  return { __typename: 'Issue', state: 'CLOSED', stateReason, createdAt: ago(createdDaysAgo), closedAt: ago(closedDaysAgo), timelineItems }
}

// The ways into a conflict that leave unmerged index entries and none of the files an operation in progress has (#1083). Each leaves `f.txt` unmerged in
// `w.a`: two sides changed its one line, or in the last one changed it on one side and deleted it on the other.
const sideChangesF = (w) => {
  w.commit(w.a, { file: 'f.txt', content: 'base\n', msg: 'add f' })
  w.git(w.a, 'checkout', '-q', '-b', 'side')
  w.commit(w.a, { file: 'f.txt', content: 'side\n', msg: 'side edits f' })
  w.git(w.a, 'checkout', '-q', 'main')
}
const stashAnEdit = (w) => {
  w.commit(w.a, { file: 'f.txt', content: 'base\n', msg: 'add f' })
  fs.writeFileSync(path.join(w.a, 'f.txt'), 'stashed\n')
  w.git(w.a, 'stash')
}
const CONFLICTS = {
  'stash pop': (w) => {
    stashAnEdit(w)
    w.commit(w.a, { file: 'f.txt', content: 'committed\n', msg: 'main edits f' })
    return ['stash', 'pop']
  },
  'merge --squash': (w) => {
    sideChangesF(w)
    w.commit(w.a, { file: 'f.txt', content: 'main\n', msg: 'main edits f' })
    return ['merge', '--squash', 'side']
  },
  'checkout -m': (w) => {
    sideChangesF(w)
    fs.writeFileSync(path.join(w.a, 'f.txt'), 'uncommitted\n')
    return ['checkout', '-m', 'side']
  },
  'modify/delete stash pop': (w) => {
    stashAnEdit(w)
    w.git(w.a, 'rm', '-q', 'f.txt')
    w.git(w.a, 'commit', '-q', '-m', 'main deletes f')
    return ['stash', 'pop']
  },
}
export const MARKER_CONFLICTS = ['stash pop', 'merge --squash', 'checkout -m']

// Makes one of CONFLICTS in `w.a`, and proves that it is the state the tests are about.
export function conflictIn(w, kind) {
  const args = CONFLICTS[kind](w)
  spawnSync(REAL_GIT, args, { cwd: w.a, env: w.env }) // the exit code of a conflict differs per command; the index says whether there is one
  if (w.git(w.a, 'ls-files', '-u') === '') throw new Error(`conflictIn: git ${args.join(' ')} left no unmerged entry`)
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'BISECT_START']
  const found = markers.filter((name) => fs.existsSync(path.join(w.a, '.git', name)))
  if (found.length > 0) throw new Error(`conflictIn: git ${args.join(' ')} left ${found.join(', ')}`)
}

function run(bin, args, opts) {
  const result = spawnSync(bin, args, { encoding: 'utf8', ...opts })
  if (result.status !== 0) {
    throw new Error(
      `world setup: ${bin} ${args.join(' ')}${opts.cwd ? ` (in ${opts.cwd})` : ''} failed:\n` +
        `stdout: ${result.stdout}\nstderr: ${result.stderr}`,
    )
  }
  return result.stdout.trim()
}

// Builds one disposable world: a bare `origin`, two clones of it (`a`, `b`, standing in for two
// machines), and the sandboxed env every child process in the test needs so nothing here can
// ever touch the real filesystem outside the world's own root. Registers its own cleanup with
// `t.after` so a failing assertion still leaves the temp directory removed.
export function world(t, { host = 'github.com' } = {}) {
  // The embedded space (required of every world root, per the project's constraints) is why a
  // leading `-C <dir>` runner and quoted shell commands matter everywhere else in this project —
  // this fixture is what makes a space-in-path bug visible instead of accidentally untested.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync '))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // Every node script a test writes into this world has no extension and calls `require`, and node reads the module type of such a file from the nearest
  // package.json above it. Without one here that could be a stray `{"type":"module"}` in the machine's temp directory, which makes each script crash.
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}\n')

  const home = path.join(root, 'home')
  const stubsDir = path.join(root, 'stubs')
  const binDir = path.join(root, 'bin')
  const originPath = path.join(root, 'origin.git')
  const gitconfigPath = path.join(root, 'gitconfig')
  const callsPath = path.join(root, 'calls.jsonl')
  const aPath = path.join(root, 'a')
  const bPath = path.join(root, 'b')

  // The engine's own scratch space (a stash branch's temporary worktree, the proof gate's temp index) lands here rather than in the real /tmp,
  // so a test can see that nothing was left behind — and, being under the root, its path carries the space too.
  const tmpDir = path.join(root, 'tmp')
  for (const dir of [home, stubsDir, binDir, tmpDir]) fs.mkdirSync(dir, { recursive: true })
  // Real binaries the engine and its checks are allowed to find; everything else (gh, npm, ...)
  // exists only if a test stubs it, so a real tool on the developer's machine can never leak in.
  fs.symlinkSync(REAL_GIT, path.join(binDir, 'git'))
  fs.symlinkSync(REAL_SH, path.join(binDir, 'sh'))
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'))

  const env = {
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(root),
    PATH: `${stubsDir}:${binDir}`,
    TMPDIR: tmpDir,
    // R27: one zone for every child, so a date the engine formats (a stash branch's yyyymmdd) and the one a test derives through `w.git` agree
    // whatever zone the runner itself was started in.
    TZ: 'UTC',
    // R75: every worktree in a test was made a moment ago. The tests about the 24 hours take this out again.
    GIT_SYNC_WORKTREE_REST_SECS: '0',
  }

  // The raw URL both clones use, and the one thing `insteadOf` rewrites transparently at fetch
  // time — `remote.origin.url` keeps reading back as this literal string (T1.4), because the
  // rewrite happens at the transport layer, not when the config value is written.
  const rawUrl = `git@${host}:example/demo.git`
  fs.writeFileSync(
    gitconfigPath,
    `[user]\n\tname = Git Sync Test\n\temail = git-sync-test@example.com\n` +
      `[init]\n\tdefaultBranch = main\n` +
      `[url "${originPath}"]\n\tinsteadOf = ${rawUrl}\n`,
  )

  // Seed the bare origin from a scratch working tree, then discard the tree — the bare repo is
  // the only thing the two clones (and every later git call) ever talk to.
  run(REAL_GIT, ['init', '--bare', '-b', 'main', originPath], { cwd: root, env })
  const seedPath = path.join(root, '.seed')
  run(REAL_GIT, ['init', '-b', 'main', seedPath], { cwd: root, env })
  fs.writeFileSync(path.join(seedPath, '.gitignore'), 'node_modules/\n')
  run(REAL_GIT, ['add', '.gitignore'], { cwd: seedPath, env })
  run(REAL_GIT, ['commit', '-m', 'seed'], { cwd: seedPath, env })
  run(REAL_GIT, ['remote', 'add', 'origin', originPath], { cwd: seedPath, env })
  run(REAL_GIT, ['push', 'origin', 'main'], { cwd: seedPath, env })
  fs.rmSync(seedPath, { recursive: true, force: true })

  run(REAL_GIT, ['clone', rawUrl, aPath], { cwd: root, env })
  run(REAL_GIT, ['clone', rawUrl, bPath], { cwd: root, env })

  function git(dir, ...args) {
    return run(REAL_GIT, ['-C', dir, ...args], { cwd: dir, env })
  }

  // `git` with `input` piped to its stdin — SKILL.md's phase 1 commit, `git commit -F -`, is the one call that needs it.
  function gitIn(dir, input, ...args) {
    return run(REAL_GIT, ['-C', dir, ...args], { cwd: dir, env, input })
  }

  // Writes `file` under `dir`, stages and commits it; `daysAgo`, when given, backdates both the
  // author and committer timestamps so later tasks can build fixtures for the staleness rules
  // (§5's 30-day threshold) without waiting real days.
  function commit(dir, { file, content, msg, daysAgo } = {}) {
    const filePath = path.join(dir, file)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content)
    git(dir, 'add', file)
    const commitEnv = { ...env }
    if (daysAgo !== undefined) {
      const when = new Date(Date.now() - daysAgo * 86_400_000).toISOString()
      commitEnv.GIT_AUTHOR_DATE = when
      commitEnv.GIT_COMMITTER_DATE = when
    }
    run(REAL_GIT, ['-C', dir, 'commit', '-m', msg], { cwd: dir, env: commitEnv })
    return git(dir, 'rev-parse', 'HEAD')
  }

  // Writes a PATH stub for `name`: a node script (extensionless, and CommonJS because the world
  // root's package.json says so) that records one call — argv, cwd, whether CI was set —
  // to <root>/calls.jsonl, then prints/exits as configured. `byArgs` lets one stub answer
  // differently per invocation, keyed by a substring of the space-joined argv, first match wins;
  // everything else falls back to the stub's own top-level config. Calling `stub` again for the
  // same name overwrites the previous script outright.
  function stub(name, { stdout = '', stderr = '', exit = 0, sleepMs = 0, byArgs = {} } = {}) {
    const body = [
      `#!${process.execPath}`,
      `const fs = require('fs')`,
      `const argv = process.argv.slice(2)`,
      `const record = { name: ${JSON.stringify(name)}, argv, cwd: process.cwd(), ci: process.env.CI ?? null }`,
      `fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(record) + '\\n')`,
      `let cfg = ${JSON.stringify({ stdout, stderr, exit, sleepMs })}`,
      `const byArgs = ${JSON.stringify(byArgs)}`,
      `const joined = argv.join(' ')`,
      `for (const [substr, override] of Object.entries(byArgs)) {`,
      `  if (joined.includes(substr)) { cfg = Object.assign({}, cfg, override); break }`,
      `}`,
      `function done() {`,
      `  if (cfg.stdout) process.stdout.write(cfg.stdout)`,
      `  if (cfg.stderr) process.stderr.write(cfg.stderr)`,
      `  process.exitCode = cfg.exit`,
      `}`,
      `if (cfg.sleepMs) setTimeout(done, cfg.sleepMs)`,
      `else done()`,
      '',
    ].join('\n')
    const file = path.join(stubsDir, name)
    fs.writeFileSync(file, body, { mode: 0o755 })
    fs.chmodSync(file, 0o755) // belt and braces: writeFileSync's mode is still subject to umask
  }

  // The rules endpoint answers `list` and every `gh pr list` answers `[]` — empty stdout there would read as "PR status unknown" for every branch. Matched on
  // `rules/branches`, not a bare `api`, which a branch named `feat/api` would also hit.
  function rules(list) {
    stub('gh', { byArgs: { 'rules/branches': { stdout: JSON.stringify(list) }, 'pr list': { stdout: '[]' } } })
  }

  // A `gh` that knows `prs` (branch name to its list of PRs) and answers both ways the engine asks: `gh api graphql` for a group of branches, from the
  // variables on its argv, and `gh pr list --head` for one. Any branch it does not know has no PR. `graphql` is how the group call goes: `'ok'`, `'exit'`
  // (it fails), `'errors'` (a full answer beside an `errors` list, exit 0) or `'no-nodes'` (the last branch's field is null, exit 0). `prList: 'exit'` makes
  // `gh pr list` fail. Calls are logged as `stub` does.
  // A graphql call with an `n<i>=<number>` argument asks about issues instead: `issues` maps a number to its node (`issueNode`), or to `'gap'` for a null field
  // with no error. A number it does not know is a null field with a NOT_FOUND error, and then it exits 1 after printing, as `gh` does. `issueCall: 'exit'`
  // prints nothing and exits 1. The last closing event is in the answer only when the query asks for it.
  // `gh api repos/{owner}/{repo}/collaborators/<login>/permission` is answered from `permissions`, login to permission; on a public repo everybody else has
  // `read`. `permissionCall: 'exit'` makes it fail.
  // One with a `c<i>=<sha>` argument asks which PRs hold a commit: `commits` maps a sha to its PRs; one it does not know is a null field, as for a commit that
  // GitHub does not have. `commitCall: 'exit'` makes it fail.
  // Which open PRs use a branch as their base is answered from the same `prs`: a graphql call with `d<i>=<branch>` arguments for a group, `gh pr list --base`
  // for one. `graphql` and `prList` count for these as well, and `baseCall: 'exit'` makes only the base lookups fail, both ways.
  function ghKnows(prs, options = {}) {
    const { graphql = 'ok', prList = 'ok', issues = {}, issueCall = 'ok', commits = {}, commitCall = 'ok', baseCall = 'ok' } = options
    const { permissions = { [MAINTAINER.login]: 'admin' }, permissionCall = 'ok' } = options
    const body = [
      `#!${process.execPath}`,
      `const argv = process.argv.slice(2)`,
      `require('fs').appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ name: 'gh', argv, cwd: process.cwd(), ci: null }) + '\\n')`,
      `const prs = new Map(${JSON.stringify(Object.entries(prs))})`,
      `const issues = new Map(${JSON.stringify(Object.entries(issues))})`,
      `const mode = ${JSON.stringify(graphql)}`,
      `const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n')`,
      `const commits = new Map(${JSON.stringify(Object.entries(commits))})`,
      `const shas = argv.map((arg) => /^c(\\d+)=([0-9a-f]+)$/.exec(arg)).filter(Boolean)`,
      `const numbers = argv.map((arg) => /^n(\\d+)=(\\d+)$/.exec(arg)).filter(Boolean)`,
      `const bases = argv.map((arg) => /^d(\\d+)=([^]*)$/.exec(arg)).filter(Boolean)`,
      `const baseBroken = ${JSON.stringify(baseCall)} === 'exit'`,
      `const onBase = (name) => [...prs.values()].flat().filter((pr) => pr.state === 'OPEN' && pr.baseRefName === name).map(({ number }) => ({ number }))`,
      `if (argv[0] === 'pr') {`,
      `  if (${JSON.stringify(prList)} === 'exit' || (baseBroken && argv.includes('--base'))) process.exitCode = 1`,
      `  else if (argv.includes('--base')) say(onBase(argv[argv.indexOf('--base') + 1]))`,
      `  else say(prs.get(argv[argv.indexOf('--head') + 1]) ?? [])`,
      `} else if (/^repos\\/\\{owner\\}\\/\\{repo\\}\\/collaborators\\/[^/]+\\/permission$/.test(argv[1])) {`,
      `  if (${JSON.stringify(permissionCall)} === 'exit') process.exitCode = 1`,
      `  else say({ permission: new Map(${JSON.stringify(Object.entries(permissions))}).get(argv[1].split('/')[4]) ?? 'read' })`,
      `} else if (argv[1] !== 'graphql') say([])`,
      `else if (bases.length > 0) {`,
      `  if (mode === 'exit' || baseBroken) process.exitCode = 1`,
      `  else say({ data: { repository: Object.fromEntries(bases.map(([, n, name]) => ['d' + n, { nodes: onBase(name).slice(0, 1) }])) } })`,
      `}`,
      `else if (shas.length > 0) {`,
      `  if (${JSON.stringify(commitCall)} === 'exit') process.exitCode = 1`,
      `  else {`,
      `    const field = ([, n, sha]) => ['c' + n, commits.has(sha) ? { associatedPullRequests: { nodes: commits.get(sha) } } : null]`,
      `    say({ data: { repository: Object.fromEntries(shas.map(field)) } })`,
      `  }`,
      `} else if (numbers.length > 0) {`,
      `  if (${JSON.stringify(issueCall)} === 'exit') process.exitCode = 1`,
      `  else {`,
      `    const asksCloser = argv.some((arg) => arg.includes('timelineItems(last: 1, itemTypes: [CLOSED_EVENT])'))`,
      `    const seen = (node) => (node.timelineItems && !asksCloser ? { ...node, timelineItems: undefined } : node)`,
      `    const known = (number) => (issues.get(number) === 'gap' || !issues.has(number) ? null : seen(issues.get(number)))`,
      `    const errors = numbers.filter(([, , number]) => !issues.has(number)).map(([, n]) => ({ type: 'NOT_FOUND', path: ['repository', 'i' + n], message: 'planted' }))`,
      `    say({ data: { repository: Object.fromEntries(numbers.map(([, n, number]) => ['i' + n, known(number)])) }, ...(errors.length ? { errors } : {}) })`,
      `    if (errors.length) process.exitCode = 1`,
      `  }`,
      `} else if (mode === 'exit') process.exitCode = 1`,
      `else {`,
      `  const fields = argv.map((arg) => /^b(\\d+)=([^]*)$/.exec(arg)).filter(Boolean).map(([, n, name]) => ['p' + n, { nodes: prs.get(name) ?? [] }])`,
      `  if (mode === 'no-nodes') fields.at(-1)[1] = null`,
      `  say({ data: { repository: Object.fromEntries(fields) }, ...(mode === 'errors' ? { errors: [{ message: 'planted' }] } : {}) })`,
      `}`,
      '',
    ].join('\n')
    const file = path.join(stubsDir, 'gh')
    fs.writeFileSync(file, body, { mode: 0o755 })
    fs.chmodSync(file, 0o755)
  }

  function calls() {
    if (!fs.existsSync(callsPath)) return []
    return fs
      .readFileSync(callsPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line))
  }

  // Runs the engine exactly as a user would: a fresh `node tools/git-sync.mjs ... --cwd <dir>`
  // process, under this world's sandboxed env. `json` is the parsed stdout envelope when stdout
  // is valid JSON (every implemented subcommand), and `null` for the argument-error path, whose
  // contract is stderr-only. `input`, when given, is piped to the engine's stdin (`plan --answers -`).
  function cli(dir, args = [], extraEnv = {}, { input } = {}) {
    const result = spawnSync(process.execPath, [CLI_PATH, ...args, '--cwd', dir], {
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      input,
    })
    let json = null
    try {
      json = JSON.parse(result.stdout)
    } catch {
      // stdout wasn't JSON — expected for the exit-1 bad-argument path.
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
  }

  // The engine left running, as the leader of its own process group — how a routine or the dashboard starts one — for a test that stops it part-way.
  function start(dir, args, extraEnv = {}) {
    return spawn(process.execPath, [CLI_PATH, ...args, '--cwd', dir], { env: { ...env, ...extraEnv }, detached: true, stdio: 'ignore' })
  }

  // Makes `a`'s pushes hang in a fake ssh, while origin still reads as a GitHub repo and fetches still work. Returns the env that arms it, a reader of the
  // pids of the transports started so far, and the network timeout to add for a test that waits it out instead of killing the engine.
  function stallPush() {
    const log = path.join(root, 'ssh.pids')
    const sleeper = path.join(root, 'stalled-ssh')
    fs.writeFileSync(sleeper, `#!/bin/sh\necho $$ >> '${log}'\nexec /bin/sleep 60\n`, { mode: 0o755 })
    git(aPath, 'remote', 'set-url', '--push', 'origin', 'ssh://git@github.com/example/demo.git')
    return {
      env: { GIT_SSH_COMMAND: `'${sleeper}'` },
      short: { GIT_SYNC_GIT_NET_TIMEOUT_MS: '1000' },
      pids: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : []),
    }
  }

  // A third clone, `p`, that has no file content but what its checkout needed (`--filter=blob:none`), so git downloads a blob when something reads it.
  // `serve(n)` lets the next `n` downloads work and makes every later one hang; until it is called all work. `pids` lists the hung transports.
  function partialClone() {
    const dir = path.join(root, 'p')
    const log = path.join(root, 'upload.pids')
    const left = path.join(root, 'upload.left')
    const served = path.join(root, 'upload-pack')
    const lines = [
      '#!/bin/sh',
      `if [ -e '${left}' ]; then`,
      `  read -r n < '${left}'`,
      `  if [ "$n" -le 0 ]; then echo $$ >> '${log}'; exec /bin/sleep 20; fi`,
      `  echo $((n - 1)) > '${left}'`,
      'fi',
      `exec '${path.join(binDir, 'git')}' upload-pack "$@"`,
      '',
    ]
    fs.writeFileSync(served, lines.join('\n'), { mode: 0o755 })
    git(originPath, 'config', 'uploadpack.allowFilter', 'true')
    git(originPath, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    git(root, 'clone', '-q', '--filter=blob:none', '--upload-pack', `'${served}'`, `file://${originPath}`, dir)
    git(dir, 'config', 'remote.origin.uploadpack', `'${served}'`)
    return {
      dir,
      serve: (n) => fs.writeFileSync(left, `${n}\n`),
      short: { GIT_SYNC_GIT_NET_TIMEOUT_MS: '1000' },
      pids: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : []),
    }
  }

  // Puts a `git` in front of the real one that logs each call whose arguments contain `fetch`, and hangs on it when `hang` is set. Returns a reader of
  // the logged argument lines.
  function logFetches({ hang = false } = {}) {
    const log = path.join(root, 'fetches.log')
    const file = path.join(stubsDir, 'git')
    const onFetch = `echo "$*" >> '${log}'${hang ? '; exec /bin/sleep 60' : ''}`
    fs.writeFileSync(file, `#!/bin/sh\ncase " $* " in *" fetch "*) ${onFetch};; esac\nexec '${path.join(binDir, 'git')}' "$@"\n`, { mode: 0o755 })
    fs.chmodSync(file, 0o755)
    spawnSync(file, ['--version'], { env }) // macOS can take long over a new script's first exec; a short timeout must not meet that
    return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
  }

  // Puts a `git` in front of the real one that logs the arguments of every call. Returns a counter of the logged calls that contain `word`.
  function logGit() {
    const log = path.join(root, 'git.log')
    const file = path.join(stubsDir, 'git')
    fs.writeFileSync(file, `#!/bin/sh\nprintf '%s ' "$@" >> '${log}'\necho >> '${log}'\nexec '${path.join(binDir, 'git')}' "$@"\n`, { mode: 0o755 })
    fs.chmodSync(file, 0o755)
    return (word) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((line) => ` ${line} `.includes(` ${word} `)).length : 0)
  }

  // Puts a `git` in front of the real one that fails every call whose arguments end in `tail`, with a two-line stderr, and passes the rest through.
  function failGit(tail) {
    const file = path.join(stubsDir, 'git')
    const fail = `printf 'fatal: planted failure\\nhint: second line\\n' >&2; exit 128`
    fs.writeFileSync(file, `#!/bin/sh\ncase "$*" in *' ${tail}') ${fail};; esac\nexec '${path.join(binDir, 'git')}' "$@"\n`, { mode: 0o755 })
    fs.chmodSync(file, 0o755)
  }

  // Puts a `git` in front of the real one that runs a line of shell before or after each call with the argument `word`. `before` may `exit`, and the call is
  // then not made; whatever `after` does, the call's own exit code stands.
  function hookGit(word, { before = ':', after = ':' }) {
    const file = path.join(stubsDir, 'git')
    const real = `'${path.join(binDir, 'git')}' "$@"`
    const lines = ['#!/bin/sh', `case " $* " in *' ${word} '*)`, before, real, 'code=$?', after, 'exit $code;;', 'esac', `exec ${real}`, '']
    fs.writeFileSync(file, lines.join('\n'), { mode: 0o755 })
    fs.chmodSync(file, 0o755)
  }

  // Signs every commit made from here on with a fake gpg, and turns `log.showSignature` on: git then prints the three verifier lines before each signed
  // commit it logs, on stdout. The program answers git's two calls, `-bsau <key>` to sign and `--verify` to check.
  function signCommits() {
    const gpg = path.join(root, 'fake-gpg')
    const lines = ['Signature made Mon Dec 28 12:00:00 2026 UTC', '               using RSA key 0123456789ABCDEF', 'Good signature from "Git Sync Test"']
    fs.writeFileSync(
      gpg,
      [
        `#!${process.execPath}`,
        `require('fs').readFileSync(0)`,
        `if (process.argv.includes('--verify')) {`,
        `  process.stdout.write('\\n[GNUPG:] GOODSIG 0123456789ABCDEF Git Sync Test\\n')`,
        `  process.stderr.write(${JSON.stringify(lines.map((l) => `gpg: ${l}\n`).join(''))})`,
        `} else {`,
        `  process.stdout.write('-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n')`,
        `  process.stderr.write('\\n[GNUPG:] SIG_CREATED D 1 8 00 0 0\\n')`,
        `}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    fs.chmodSync(gpg, 0o755)
    fs.appendFileSync(gitconfigPath, `[gpg]\n\tprogram = ${gpg}\n[commit]\n\tgpgsign = true\n[log]\n\tshowSignature = true\n`)
  }

  // Puts a `git-lfs` on PATH that records each call (argv, stdin, and origin's branches at that moment), then exits as told, or hangs. Returns a reader of
  // the calls. The real one is never on this PATH, so without this stub a world has no git-lfs.
  function stubLfs({ exit = 0, stderr = '', hang = false } = {}) {
    const log = path.join(root, 'lfs.jsonl')
    const file = path.join(stubsDir, 'git-lfs')
    fs.writeFileSync(
      file,
      [
        `#!${process.execPath}`,
        `const fs = require('fs')`,
        `const refs = require('child_process').execFileSync(${JSON.stringify(REAL_GIT)}, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'], {`,
        `  cwd: ${JSON.stringify(originPath)}, env: { PATH: process.env.PATH, GIT_DIR: ${JSON.stringify(originPath)} }, encoding: 'utf8' })`,
        `const call = { argv: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8'), origin: refs.split('\\n').filter(Boolean) }`,
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n')`,
        `process.stderr.write(${JSON.stringify(stderr)})`,
        hang ? `setTimeout(() => {}, 60_000)` : `process.exitCode = ${exit}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    fs.chmodSync(file, 0o755)
    return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  }

  // Resolves a Ctx the way a subcommand would, but against this world's sandboxed env — so a
  // direct-import test can call `context()` itself without falling through to the test process's
  // own ambient HOME/PATH/global gitconfig (constraints.md: the suite never touches those).
  function ctx(dir) {
    return context(dir, { env })
  }

  return { root, origin: originPath, a: aPath, b: bPath, env, git, gitIn, commit, stub, ghKnows, calls, cli, start, stallPush, partialClone, logFetches, logGit, failGit, hookGit, signCommits, stubLfs, ctx, rules }
}
