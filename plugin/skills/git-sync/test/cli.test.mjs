import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SUBCOMMANDS, git, readState, writeState } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const CLI_PATH = fileURLToPath(new URL('../tools/git-sync.mjs', import.meta.url))

test('T1.1 source guard: no process.exit(, ends with process.exitCode = main(', () => {
  const src = fs.readFileSync(CLI_PATH, 'utf8')
  assert.ok(!src.includes('process.exit('), 'must never call process.exit(')
  const lines = src.split('\n').filter((line) => line.trim() !== '')
  assert.match(lines[lines.length - 1], /^process\.exitCode = main\(/)
})

test('T1.2 unknown subcommand exits 1 with a stderr message and empty stdout', (t) => {
  const w = world(t)
  const result = w.cli(w.a, ['bogus'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unknown command: bogus/)
  assert.equal(result.stdout, '')
})

test('T1.3 a known subcommand outside a repo stops not-a-repo', (t) => {
  const w = world(t)
  const result = w.cli(w.root, ['preflight'])
  assert.equal(result.status, 2)
  assert.equal(result.json.ok, false)
  assert.equal(result.json.cmd, 'preflight')
  assert.equal(result.json.stop, 'not-a-repo')
  assert.ok('detail' in result.json)
})

test('T1.4 world sanity: raw remote url, working fetch, spaced root, sandboxed PATH', (t) => {
  const w = world(t)

  assert.equal(w.git(w.a, 'config', 'remote.origin.url'), 'git@github.com:example/demo.git')
  assert.doesNotThrow(() => w.git(w.a, 'fetch'))
  assert.ok(w.root.includes(' '))

  const before = spawnSync('sh', ['-c', 'command -v gh'], { env: w.env })
  assert.notEqual(before.status, 0)
  w.stub('gh')
  const after = spawnSync('sh', ['-c', 'command -v gh'], { env: w.env })
  assert.equal(after.status, 0)
})

test('T1.5 the runner overrides a hostile color.ui=always', (t) => {
  const w = world(t)
  w.git(w.a, 'config', '--global', 'color.ui', 'always')

  const result = git(w.a, ['branch', '--list'], { env: w.env })
  assert.equal(result.status, 0)
  assert.ok(!result.stdout.includes('\u001b['), `expected no ANSI escapes, got: ${JSON.stringify(result.stdout)}`)
})

test('T1.6 writeState/readState round-trip under <commonDir>/git-sync', (t) => {
  const w = world(t)
  const ctx = w.ctx(w.a)

  assert.equal(readState(ctx, 'missing'), null)
  writeState(ctx, 'x', { hello: 'world' })
  assert.deepEqual(readState(ctx, 'x'), { hello: 'world' })
  assert.ok(fs.existsSync(path.join(ctx.commonDir, 'git-sync', 'x.json')))
})

test('symlinked invocation still runs main() (regression: import.meta.url vs argv realpath)', (t) => {
  const w = world(t)
  const toolsDir = path.dirname(CLI_PATH)
  const linkDir = path.join(w.root, 'skill-link')
  fs.symlinkSync(toolsDir, linkDir)
  const symlinkedCli = path.join(linkDir, 'git-sync.mjs')

  const result = spawnSync(process.execPath, [symlinkedCli, 'preflight', '--cwd', w.root], {
    env: w.env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 2)
  const json = JSON.parse(result.stdout)
  assert.equal(json.ok, false)
  assert.equal(json.cmd, 'preflight')
})

// Final review Minor 8: a trailing `--cwd` with no directory is the caller's malformed call (R33's `Usage:` exit 1), not a stack trace.
test('T1.7 --cwd without a directory exits 1 with Usage', () => {
  for (const argv of [['preflight', '--cwd'], ['preflight', '--cwd', '--plan', 'x']]) {
    const result = spawnSync(process.execPath, [CLI_PATH, ...argv], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /^Usage:/)
    assert.match(result.stderr, /--cwd <dir> needs a directory/)
    assert.equal(result.stdout, '')
  }
})

// A stray `{"type":"module"}` package.json in the temp directory turned every stub, an extensionless script that calls `require`, into a crash (#915).
test('T1.8 world stubs run whatever package.json lies in the temp directory', (t) => {
  const hostile = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-hostile-'))
  t.after(() => fs.rmSync(hostile, { recursive: true, force: true }))
  fs.writeFileSync(path.join(hostile, 'package.json'), '{"type":"module"}\n')

  const before = process.env.TMPDIR
  let w
  try {
    process.env.TMPDIR = hostile
    w = world(t)
  } finally {
    if (before === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before
  }
  assert.equal(path.dirname(w.root), hostile, 'setup: the world must live under the hostile directory')

  w.stub('gh', { stdout: 'hi' })
  const result = spawnSync(path.join(w.root, 'stubs', 'gh'), [], { env: w.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'hi')
})

// R51: `main` is the one home for an error that is not a `Stop`. One row per phase, each making that phase throw one: `git` is the tail of the git call that
// fails (`w.failGit`), `state` a state file the phase reads and trips over. The table is compared with the engine's own list, so a new subcommand
// without a row fails it. The exceptions are `report`, whose state no phase reads, and `finish`, which leaves none (finish.test.mjs).
const ENGINE_FAILURES = {
  preflight: { git: 'status --porcelain' },
  'stage-scan': { git: 'rev-parse --git-path index --git-path objects' },
  sync: { git: 'status --porcelain --no-renames -z' },
  survey: { git: 'worktree list --porcelain' },
  plan: { state: { survey: { ok: true, branches: [] } } },
  verify: { git: 'rev-parse HEAD' },
  'push-trunk': { git: 'rev-parse refs/heads/main' },
  apply: { git: 'worktree list --porcelain', state: { plan: { ok: true, actions: [] } }, partial: true },
}

test('T1.9 engine-failure table: it has a row for every subcommand but report and finish', () => {
  assert.deepEqual(Object.keys(ENGINE_FAILURES), SUBCOMMANDS.filter((cmd) => cmd !== 'report' && cmd !== 'finish'))
})

for (const [cmd, row] of Object.entries(ENGINE_FAILURES)) {
  test(`T1.9 engine-failure table: ${cmd} exits 1 with an empty stdout, leaves its state file, and report names it`, (t) => {
    const w = world(t)
    const ctx = w.ctx(w.a)
    for (const [name, state] of Object.entries(row.state ?? {})) writeState(ctx, name, state)
    if (row.git) w.failGit(row.git)

    const result = w.cli(w.a, [cmd])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /\n {4}at /, 'the stack goes to stderr')

    const state = readState(ctx, cmd)
    if (row.partial) {
      assert.equal(state.partial, true, 'apply keeps the results it wrote itself (R36)')
    } else {
      assert.deepEqual({ ...state, detail: null }, { ok: false, cmd, stop: 'engine-failure', detail: null })
      assert.deepEqual(Object.keys(state.detail), ['message'])
      if (row.git) assert.equal(state.detail.message, `git ${row.git} failed: fatal: planted failure`, 'the first line only')
      else assert.ok(state.detail.message && result.stderr.includes(state.detail.message), state.detail.message)
    }

    fs.rmSync(path.join(w.root, 'stubs', 'git'), { force: true })
    const report = w.cli(w.a, ['report'])
    assert.equal(report.status, 0, report.stderr)
    assert.ok(report.json.markdown.includes(row.partial ? `${cmd} stopped early: ` : `Stopped at ${cmd}: engine-failure — `), report.json.markdown)
  })
}

// The state dir's own path taken by a file makes every state write throw. `apply` writes its partial state itself, so it is held to the same rule.
test('T1.10 a state write that fails too never hides the engine failure behind it', (t) => {
  for (const cmd of ['sync', 'apply']) {
    const w = world(t)
    fs.writeFileSync(path.join(w.a, '.git', 'git-sync'), 'not a directory\n')
    const planFile = path.join(w.root, 'hand plan.json')
    fs.writeFileSync(planFile, '{"actions":[]}')
    w.failGit(ENGINE_FAILURES[cmd].git)

    const result = w.cli(w.a, cmd === 'apply' ? [cmd, '--plan', planFile] : [cmd])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /GitError: .*planted failure/, cmd)
    assert.doesNotMatch(result.stderr, /EEXIST|ENOTDIR/, cmd)
  }
})

test('T1.11 --no-questions belongs to survey alone (R70)', (t) => {
  const w = world(t)
  for (const cmd of ['preflight', 'plan', 'apply']) {
    const { status, stdout, stderr } = w.cli(w.a, [cmd, '--no-questions'])
    assert.deepEqual([status, stdout], [1, ''], cmd)
    assert.match(stderr, /^Usage: .*\[--no-questions\]/, cmd)
    assert.match(stderr, /--no-questions belongs to survey\n$/, cmd)
  }
})
