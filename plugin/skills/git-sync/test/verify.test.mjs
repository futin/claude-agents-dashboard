// Tests for the `verify` subcommand (design.md §9): check discovery (`discoverChecks`), the
// install decision (`installFor`), and the subcommand itself — install if needed, run every
// discovered check even after one fails, log each one, and roll the results up into a status.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { discoverChecks, installFor } from '../tools/git-sync.mjs'
import { isAlive, until, world } from './world.mjs'

// discoverChecks/installFor work off a plain directory — no git repo needed — so their own unit
// tests use a bare temp dir rather than a full world.
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-checks-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writePackageJson(dir, scripts) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }))
}

test('T9.1 discoverChecks: package manager by lockfile, script names in typecheck/lint/test order', (t) => {
  const pnpmDir = tmpDir(t)
  fs.writeFileSync(path.join(pnpmDir, 'pnpm-lock.yaml'), '')
  writePackageJson(pnpmDir, { test: 'x', lint: 'y', typecheck: 'z' })
  const pnpmChecks = discoverChecks(pnpmDir, {})
  assert.deepEqual(pnpmChecks.map((c) => c.name), ['typecheck', 'lint', 'test'])
  assert.ok(pnpmChecks.every((c) => c.cmd === 'pnpm' && c.shell === false))
  assert.deepEqual(pnpmChecks[0].args, ['run', 'typecheck'])

  const yarnDir = tmpDir(t)
  fs.writeFileSync(path.join(yarnDir, 'yarn.lock'), '')
  writePackageJson(yarnDir, { test: 'x' })
  assert.equal(discoverChecks(yarnDir, {})[0].cmd, 'yarn')

  const npmDir = tmpDir(t)
  fs.writeFileSync(path.join(npmDir, 'package-lock.json'), '')
  writePackageJson(npmDir, { test: 'x' })
  assert.equal(discoverChecks(npmDir, {})[0].cmd, 'npm')

  const bunDir = tmpDir(t)
  fs.writeFileSync(path.join(bunDir, 'bun.lockb'), '')
  writePackageJson(bunDir, { test: 'x' })
  assert.equal(discoverChecks(bunDir, {})[0].cmd, 'bun')

  const bunTextDir = tmpDir(t)
  fs.writeFileSync(path.join(bunTextDir, 'bun.lock'), '')
  writePackageJson(bunTextDir, { test: 'x' })
  assert.deepEqual(discoverChecks(bunTextDir, {}), [{ name: 'test', cmd: 'bun', args: ['run', 'test'], shell: false }])

  const noLockfileDir = tmpDir(t)
  writePackageJson(noLockfileDir, { test: 'x' })
  assert.equal(discoverChecks(noLockfileDir, {})[0].cmd, 'npm')

  const typeCheckDir = tmpDir(t)
  writePackageJson(typeCheckDir, { 'type-check': 'z', test: 'x' })
  assert.deepEqual(discoverChecks(typeCheckDir, {}).map((c) => c.name), ['type-check', 'test'])
})

// #857: one case per row of the engine's install table. A frozen install never rewrites a lockfile; without one, `npm ci` always refuses and a plain
// `npm install` would write a new package-lock.json into the user's tree.
const INSTALLS = [
  ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']],
  ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']],
  ['package-lock.json', 'npm', ['ci']],
  ['npm-shrinkwrap.json', 'npm', ['ci']],
  ['bun.lock', 'bun', ['install', '--frozen-lockfile']],
  ['bun.lockb', 'bun', ['install', '--frozen-lockfile']],
  [null, 'npm', ['install', '--no-package-lock']],
]
for (const [lockfile, cmd, args] of INSTALLS) {
  test(`T9.1b installFor with ${lockfile ?? 'no lockfile'}: ${cmd} ${args.join(' ')}`, (t) => {
    const dir = tmpDir(t)
    writePackageJson(dir, { test: 'x' })
    if (lockfile) fs.writeFileSync(path.join(dir, lockfile), '')
    assert.deepEqual(installFor(dir, 'HEAD', 'HEAD', null), { cmd, args, reason: 'node_modules-missing' })
  })
}

test('T9.1c installFor with node_modules present: only a lockfile change between the two commits asks for an install', (t) => {
  for (const lockfile of ['bun.lock', 'npm-shrinkwrap.json']) {
    const w = world(t)
    const ctx = w.ctx(w.a)
    writePackageJson(w.a, { test: 'x' })
    fs.mkdirSync(path.join(w.a, 'node_modules'))
    const v1 = w.commit(w.a, { file: lockfile, content: '1\n', msg: 'lockfile v1' })
    const other = w.commit(w.a, { file: 'README.md', content: 'x\n', msg: 'docs' })
    const v2 = w.commit(w.a, { file: lockfile, content: '2\n', msg: 'lockfile v2' })
    assert.equal(installFor(w.a, v1, other, ctx), null)
    assert.equal(installFor(w.a, v1, v2, ctx).reason, 'lockfile-changed', lockfile)
  }
  assert.equal(installFor(tmpDir(t), 'HEAD', 'HEAD', null), null, 'no package.json')
})

test('T9.2 discoverChecks: Makefile targets, no marker means no checks, package.json falls through to Makefile', (t) => {
  const mkDir = tmpDir(t)
  fs.writeFileSync(path.join(mkDir, 'Makefile'), 'build:\n\techo build\nlint:\n\techo lint\ntest:\n\techo test\n')
  const mkChecks = discoverChecks(mkDir, {})
  assert.deepEqual(mkChecks.map((c) => c.name), ['lint', 'test'])
  assert.deepEqual(mkChecks.map((c) => `${c.cmd} ${c.args.join(' ')}`), ['make lint', 'make test'])

  const onlyBuildDir = tmpDir(t)
  fs.writeFileSync(path.join(onlyBuildDir, 'Makefile'), 'build:\n\techo build\n')
  assert.deepEqual(discoverChecks(onlyBuildDir, {}), [])

  const fallthroughDir = tmpDir(t)
  writePackageJson(fallthroughDir, { build: 'x' })
  fs.writeFileSync(path.join(fallthroughDir, 'Makefile'), 'test:\n\techo test\n')
  const fallthroughChecks = discoverChecks(fallthroughDir, {})
  assert.deepEqual(fallthroughChecks.map((c) => c.name), ['test'])
  assert.equal(fallthroughChecks[0].cmd, 'make')
})

// An env whose PATH is one fresh directory holding just these commands.
function pathWith(t, ...names) {
  const dir = tmpDir(t)
  for (const name of names) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return { PATH: dir }
}

test('T9.3 discoverChecks: pytest via pytest.ini or pyproject.toml [tool.pytest, uv when uv.lock present', (t) => {
  const iniDir = tmpDir(t)
  fs.writeFileSync(path.join(iniDir, 'pytest.ini'), '[pytest]\n')
  assert.deepEqual(discoverChecks(iniDir, {}, pathWith(t, 'python3')), [{ name: 'test', cmd: 'python3', args: ['-m', 'pytest', '-q'], shell: false }])

  const uvDir = tmpDir(t)
  fs.writeFileSync(path.join(uvDir, 'pyproject.toml'), '[tool.pytest.ini_options]\n')
  fs.writeFileSync(path.join(uvDir, 'uv.lock'), '')
  assert.deepEqual(discoverChecks(uvDir, {}), [{ name: 'test', cmd: 'uv', args: ['run', 'pytest', '-q'], shell: false }])

  const noneDir = tmpDir(t)
  fs.writeFileSync(path.join(noneDir, 'pyproject.toml'), '[tool.black]\n')
  assert.deepEqual(discoverChecks(noneDir, {}), [])
})

test('T9.4 git-sync.checks overrides discovery with one shell check, even beside a package.json', (t) => {
  const dir = tmpDir(t)
  writePackageJson(dir, { test: 'x' })
  const checks = discoverChecks(dir, { checks: 'make ci' })
  assert.deepEqual(checks, [{ name: 'custom', cmd: 'make ci', args: [], shell: true }])
})

test('T9.5 green: discovered checks run in order with CI=1, no install needed, each logged', (t) => {
  const w = world(t)
  writePackageJson(w.a, { typecheck: 'x', lint: 'y', test: 'z' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n' })

  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.status, 'green')
  assert.equal(result.json.install, null)

  const calls = w.calls()
  assert.deepEqual(calls.map((c) => c.argv.join(' ')), ['run typecheck', 'run lint', 'run test'])
  assert.ok(calls.every((c) => c.ci === '1'))

  const ctx = w.ctx(w.a)
  for (const name of ['typecheck', 'lint', 'test']) {
    assert.ok(fs.existsSync(path.join(ctx.stateDir, `check-${name}.log`)))
  }
})

test('T9.6 red: one check fails, the others still run, the failing log holds its stderr', (t) => {
  const w = world(t)
  writePackageJson(w.a, { typecheck: 'x', lint: 'y', test: 'z' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n', byArgs: { 'run test': { exit: 1, stderr: 'boom\n' } } })

  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.status, 'red')
  const byName = Object.fromEntries(result.json.checks.map((c) => [c.name, c]))
  assert.equal(byName.typecheck.exit, 0)
  assert.equal(byName.lint.exit, 0)
  assert.equal(byName.test.exit, 1)
  assert.match(fs.readFileSync(byName.test.log, 'utf8'), /boom/)
})

test('T9.7 no discoverable checks: unverified, empty checks array', (t) => {
  const w = world(t)
  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.status, 'unverified')
  assert.deepEqual(result.json.checks, [])
  assert.equal(result.json.install, null)
})

test('T9.8 install: node_modules missing, then lockfile-changed, then a failed install skips checks', (t) => {
  const missing = world(t)
  writePackageJson(missing.a, { test: 'x' })
  // As real npm does: `ci` refuses without a lockfile (#857).
  const ciRefuses = { ci: { exit: 1, stderr: 'npm error The `npm ci` command can only install with an existing package-lock.json\n' } }
  missing.stub('npm', { stdout: 'installed\n', byArgs: ciRefuses })
  const missingResult = missing.cli(missing.a, ['verify'])
  assert.equal(missingResult.json.install.reason, 'node_modules-missing')
  assert.equal(missingResult.json.install.exit, 0)
  assert.equal(missingResult.json.status, 'green')
  assert.deepEqual(missing.calls().map((c) => c.argv.join(' ')), ['install --no-package-lock', 'run test'])

  const locked = world(t)
  writePackageJson(locked.a, { test: 'x' })
  fs.writeFileSync(path.join(locked.a, 'package-lock.json'), '{}\n')
  locked.stub('npm', { stdout: 'installed\n' })
  assert.equal(locked.cli(locked.a, ['verify']).json.status, 'green')
  assert.deepEqual(locked.calls().map((c) => c.argv.join(' ')), ['ci', 'run test'])

  const changed = world(t)
  const beforeSha = changed.commit(changed.a, { file: 'package-lock.json', content: '{"v":1}\n', msg: 'lockfile v1' })
  writePackageJson(changed.a, { test: 'x' })
  changed.git(changed.a, 'add', 'package.json')
  changed.git(changed.a, 'commit', '-m', 'add package.json')
  fs.mkdirSync(path.join(changed.a, 'node_modules'), { recursive: true })
  changed.commit(changed.a, { file: 'package-lock.json', content: '{"v":2}\n', msg: 'lockfile v2' })
  const changedCtx = changed.ctx(changed.a)
  fs.mkdirSync(changedCtx.stateDir, { recursive: true })
  fs.writeFileSync(path.join(changedCtx.stateDir, 'preflight.json'), JSON.stringify({ startHead: beforeSha }))
  changed.stub('npm', { stdout: 'installed\n' })
  const changedResult = changed.cli(changed.a, ['verify'])
  assert.equal(changedResult.json.install.reason, 'lockfile-changed')
  assert.equal(changedResult.json.status, 'green')

  const failedInstall = world(t)
  writePackageJson(failedInstall.a, { test: 'x' })
  failedInstall.stub('npm', { exit: 1, stderr: 'install failed\n' })
  const failedResult = failedInstall.cli(failedInstall.a, ['verify'])
  assert.equal(failedResult.json.status, 'red')
  assert.equal(failedResult.json.install.exit, 1)
  assert.deepEqual(failedResult.json.checks, [])
  assert.deepEqual(failedInstall.calls().map((c) => c.argv.join(' ')), ['install --no-package-lock'])
})

test('T9.9 a hung check is killed at the overridden timeout and the call still returns in well under 3s', (t) => {
  const w = world(t)
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { sleepMs: 3000 })

  const start = Date.now()
  const result = w.cli(w.a, ['verify'], { GIT_SYNC_CHECK_TIMEOUT_MS: '200' })
  const elapsed = Date.now() - start
  assert.ok(elapsed < 3000, `expected the whole call to return in under 3s, took ${elapsed}ms`)
  assert.equal(result.json.status, 'red')
  assert.equal(result.json.checks[0].timedOut, true)
})

// #635: the install gets T9.13's shape — npm exits 0 at once while a backgrounded grandchild holds stdout, so the supervisor stays with it and
// spawnSync waits out the timeout. That install is half-finished: verify goes red on it and runs no check, the way a failed install does (T9.8).
test('T9.9b an install that exits 0 but times out on a held pipe is red and skips the checks', (t) => {
  const w = world(t)
  writePackageJson(w.a, { test: 'x' })
  const pidFile = path.join(w.root, 'install-grandchild.pid')
  const argvLog = path.join(w.root, 'npm-argv.log')
  let grandchild = null
  t.after(() => {
    if (grandchild === null) return
    try {
      process.kill(grandchild, 'SIGKILL')
    } catch {
      // Already gone: verify's group kill reached it.
    }
  })
  const npm = path.join(w.root, 'stubs', 'npm')
  fs.writeFileSync(npm, `#!/bin/sh\n[ "$1" = warm ] && exit 0\necho "$*" >> '${argvLog}'\n/bin/sleep 30 &\necho $! > '${pidFile}'\nexit 0\n`, { mode: 0o755 })
  fs.chmodSync(npm, 0o755)
  // A freshly written script's first exec can take longer than the timeout on macOS, killing it before it runs a line; one warm exec first.
  spawnSync(npm, ['warm'])

  const start = Date.now()
  const result = w.cli(w.a, ['verify'], { GIT_SYNC_CHECK_TIMEOUT_MS: '500' })
  const elapsed = Date.now() - start
  grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(elapsed < 3000, `expected the whole call to return in under 3s, took ${elapsed}ms`)
  assert.equal(result.json.status, 'red')
  assert.equal(result.json.install.exit, null)
  assert.equal(result.json.install.timedOut, true)
  assert.deepEqual(result.json.checks, [])
  assert.deepEqual(fs.readFileSync(argvLog, 'utf8').trim().split('\n'), ['install --no-package-lock'], 'no check ran after the timed-out install')
})

// #937, R53: an install that is owed outlives the run. Machine a has everything installed, then b pushes a new pnpm lockfile, which a's next run pulls.
function owedWorld(t) {
  const w = world(t)
  writePackageJson(w.b, { test: 'x' })
  w.git(w.b, 'add', 'package.json')
  w.commit(w.b, { file: 'pnpm-lock.yaml', content: 'v: 1\n', msg: 'lockfile v1' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'pull', '--ff-only')
  fs.mkdirSync(path.join(w.a, 'node_modules'))
  w.commit(w.b, { file: 'pnpm-lock.yaml', content: 'v: 2\n', msg: 'lockfile v2' })
  w.git(w.b, 'push', 'origin', 'main')
  return w
}

const pendingFile = (w) => path.join(w.ctx(w.a).stateDir, 'install-pending')

// One whole run as far as verify, which is what clears the state dir and moves the start HEAD.
function runToVerify(w, env) {
  for (const cmd of ['preflight', 'sync']) assert.equal(w.cli(w.a, [cmd]).json.ok, true, cmd)
  return w.cli(w.a, ['verify'], env).json
}

test('T9.8b install-pending: an install that exits 1 is run again by the next run, and only until it succeeds', (t) => {
  const w = owedWorld(t)
  w.stub('pnpm', { byArgs: { 'install --frozen-lockfile': { exit: 1, stderr: 'network down\n' } } })
  const failed = runToVerify(w)
  assert.equal(failed.status, 'red')
  assert.equal(failed.install.reason, 'lockfile-changed')
  const head = w.git(w.a, 'rev-parse', 'HEAD')
  assert.equal(fs.readFileSync(pendingFile(w), 'utf8'), `${head} lockfile-changed\n`)

  // It stays owed however many runs fail, and keeps the first reason.
  const failedAgain = runToVerify(w)
  assert.equal(failedAgain.status, 'red')
  assert.equal(failedAgain.install.reason, 'install-pending')
  assert.deepEqual(failedAgain.checks, [])
  assert.equal(fs.readFileSync(pendingFile(w), 'utf8'), `${head} lockfile-changed\n`)

  w.stub('pnpm', { stdout: 'ok\n' })
  const retried = runToVerify(w)
  assert.equal(retried.install.reason, 'install-pending')
  assert.equal(retried.install.exit, 0)
  assert.equal(retried.status, 'green')
  assert.deepEqual(retried.warnings, [])
  assert.equal(fs.existsSync(pendingFile(w)), false)

  const settled = runToVerify(w)
  assert.equal(settled.install, null)
  assert.equal(settled.status, 'green')
})

test('T9.8c install-pending: an install that times out is run again by the next run', (t) => {
  const w = owedWorld(t)
  w.stub('pnpm', { sleepMs: 30_000 })
  const hung = runToVerify(w, { GIT_SYNC_CHECK_TIMEOUT_MS: '500' })
  assert.equal(hung.status, 'red')
  assert.equal(hung.install.timedOut, true)

  w.stub('pnpm', { stdout: 'ok\n' })
  const retried = runToVerify(w)
  assert.equal(retried.install.reason, 'install-pending')
  assert.equal(retried.status, 'green')
  assert.equal(fs.existsSync(pendingFile(w)), false)
})

test('T9.8d install-pending: a run that ends after sync leaves its install to the next run', (t) => {
  const w = owedWorld(t)
  w.stub('pnpm', { stdout: 'ok\n' })
  assert.equal(w.cli(w.a, ['preflight']).json.ok, true)
  assert.equal(w.cli(w.a, ['sync']).json.lockfileChanged, true)

  const next = runToVerify(w)
  assert.equal(next.install.reason, 'install-pending')
  assert.equal(next.status, 'green')
  assert.equal(runToVerify(w).install, null)
})

test('T9.8e install-pending: a first install that fails with a partial node_modules is run again', (t) => {
  const w = owedWorld(t)
  assert.equal(w.cli(w.a, ['sync']).json.ok, true)
  fs.rmSync(path.join(w.a, 'node_modules'), { recursive: true })
  fs.rmSync(pendingFile(w), { force: true }) // what is owed here has to come from verify, not from this sync
  const pnpm = path.join(w.root, 'stubs', 'pnpm')
  fs.writeFileSync(pnpm, '#!/bin/sh\n/bin/mkdir node_modules\n[ -f .git/git-sync/install-pending ] && echo owed before the install\nexit 1\n', { mode: 0o755 })
  fs.chmodSync(pnpm, 0o755)
  const failed = runToVerify(w)
  assert.equal(failed.install.reason, 'node_modules-missing')
  assert.equal(failed.status, 'red')
  assert.ok(fs.existsSync(path.join(w.a, 'node_modules')))
  assert.match(fs.readFileSync(failed.install.log, 'utf8'), /owed before the install/, 'so a killed install is owed too')

  w.stub('pnpm', { stdout: 'ok\n' })
  const retried = runToVerify(w)
  assert.equal(retried.install.reason, 'install-pending')
  assert.equal(retried.status, 'green')
})

test('T9.8f install-pending: no file and no lockfile change is no install, and a git-sync.checks override never installs', (t) => {
  const w = owedWorld(t)
  w.git(w.a, 'pull', '--ff-only')
  w.stub('pnpm', { stdout: 'ok\n' })
  assert.equal(runToVerify(w).install, null)

  fs.writeFileSync(pendingFile(w), 'planted\n')
  w.git(w.a, 'config', 'git-sync.checks', 'true')
  const custom = runToVerify(w)
  assert.equal(custom.install, null)
  assert.equal(custom.status, 'green')
  assert.equal(fs.readFileSync(pendingFile(w), 'utf8'), 'planted\n', 'still owed to the Node checks')
})

// A directory in the file's place fails the write (EISDIR) and the removal alike, whoever runs the suite.
test('T9.8g install-pending: a file that cannot be written or removed is a warning and changes no result', (t) => {
  const w = owedWorld(t)
  w.stub('pnpm', { stdout: 'ok\n' })
  assert.equal(w.cli(w.a, ['preflight']).json.ok, true)
  fs.mkdirSync(pendingFile(w), { recursive: true })
  const synced = w.cli(w.a, ['sync'])
  assert.equal(synced.json.ok, true)
  assert.equal(synced.json.lockfileChanged, true)

  const result = w.cli(w.a, ['verify']).json
  assert.equal(result.install.reason, 'lockfile-changed')
  assert.equal(result.status, 'green')
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[0], /^install-pending not written: .*EISDIR/)
  assert.match(result.warnings[1], /^install-pending not removed, so the next run installs again: /)
})

test('T9.10 .nvmrc warns only when it names a numeric version whose components do not prefix-match active node', (t) => {
  const mismatch = world(t)
  fs.writeFileSync(path.join(mismatch.a, '.nvmrc'), '1\n')
  mismatch.stub('node', { stdout: 'v22.5.0\n' })
  const mismatchResult = mismatch.cli(mismatch.a, ['verify'])
  assert.deepEqual(mismatchResult.json.warnings, ['.nvmrc wants 1, active node is v22.5.0'])

  const match = world(t)
  fs.writeFileSync(path.join(match.a, '.nvmrc'), '22\n')
  match.stub('node', { stdout: 'v22.5.0\n' })
  const matchResult = match.cli(match.a, ['verify'])
  assert.deepEqual(matchResult.json.warnings, [])

  const ltsIron = world(t)
  fs.writeFileSync(path.join(ltsIron.a, '.nvmrc'), 'lts/iron\n')
  ltsIron.stub('node', { stdout: 'v22.5.0\n' })
  const ltsIronResult = ltsIron.cli(ltsIron.a, ['verify'])
  assert.deepEqual(ltsIronResult.json.warnings, [])

  // Part by part, not as text: 22.1 is no prefix of 22.10.0, a leading `v` means nothing, and every part `.nvmrc` names has to match.
  for (const [wanted, active, warnings] of [
    ['22.1', 'v22.10.0', ['.nvmrc wants 22.1, active node is v22.10.0']],
    ['22.5', 'v22.5.0', []],
    ['22.5.1', 'v22.5.0', ['.nvmrc wants 22.5.1, active node is v22.5.0']],
    ['v22.5.0', 'v22.5.0', []],
  ]) {
    const w = world(t)
    fs.writeFileSync(path.join(w.a, '.nvmrc'), `${wanted}\n`)
    w.stub('node', { stdout: `${active}\n` })
    assert.deepEqual(w.cli(w.a, ['verify']).json.warnings, warnings, `${wanted} against ${active}`)
  }
})

test('T9.11 verify.json sha equals rev-parse HEAD', (t) => {
  const w = world(t)
  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.sha, w.git(w.a, 'rev-parse', 'HEAD'))
})

// Final review Minor 3 (T9 install): the install belongs to the Node checks, so it runs only when those are the checks verify chose. A packaging-only
// package.json beside a Makefile, or `git-sync.checks` beside a full one, must never turn a run red over an install nobody's checks needed.
test('T9.12 install runs only when the chosen checks came from package.json', (t) => {
  const makeWorld = world(t)
  writePackageJson(makeWorld.a, { build: 'x' })
  fs.writeFileSync(path.join(makeWorld.a, 'Makefile'), 'test:\n\ttrue\n')
  makeWorld.stub('npm', { exit: 1, stderr: 'install failed\n' })
  makeWorld.stub('make', { stdout: 'ok\n' })
  const makeResult = makeWorld.cli(makeWorld.a, ['verify'])
  assert.equal(makeResult.json.install, null)
  assert.equal(makeResult.json.status, 'green')
  assert.deepEqual(makeWorld.calls().map((c) => c.name), ['make'])

  const customWorld = world(t)
  writePackageJson(customWorld.a, { test: 'x' })
  customWorld.git(customWorld.a, 'config', 'git-sync.checks', 'true')
  customWorld.stub('npm', { exit: 1, stderr: 'install failed\n' })
  const customResult = customWorld.cli(customWorld.a, ['verify'])
  assert.equal(customResult.json.install, null)
  assert.equal(customResult.json.status, 'green')
  assert.deepEqual(customWorld.calls(), [])
})

// Final review Minor 1 (T9 group kill): a check whose shell exits 0 at once but leaves a backgrounded grandchild holding stdout keeps
// the supervisor, and so spawnSync, waiting until the timeout. That is a timeout, never green, and the grandchild is swept with the group.
test('T9.13 a grandchild holding stdout past the timeout is a timeout, and the group is killed', (t) => {
  const w = world(t)
  const pidFile = path.join(w.root, 'grandchild.pid')
  let grandchild = null
  t.after(() => {
    if (grandchild === null) return
    try {
      process.kill(grandchild, 'SIGKILL')
    } catch {
      // Already gone, which is what the test asserts.
    }
  })
  w.git(w.a, 'config', 'git-sync.checks', `/bin/sleep 30 & echo $! > '${pidFile}'; exit 0`)

  const result = w.cli(w.a, ['verify'], { GIT_SYNC_CHECK_TIMEOUT_MS: '500' })
  grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.equal(result.json.status, 'red')
  assert.equal(result.json.checks[0].timedOut, true)

  let alive = true
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(grandchild, 0)
      spawnSync('/bin/sleep', ['0.05'])
    } catch {
      alive = false
    }
  }
  assert.equal(alive, false, `grandchild ${grandchild} survived the timeout`)
})

// Final review Minor 2: a check whose binary cannot be launched at all must still leave something in its log for SKILL.md's "read the tail" step.
test('T9.14 a check that cannot be spawned logs why', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'Makefile'), 'test:\n\ttrue\n')
  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.status, 'red')
  assert.equal(result.json.checks[0].exit, 127)
  assert.equal(result.json.checks[0].timedOut, false)
  assert.equal(fs.readFileSync(result.json.checks[0].log, 'utf8'), 'git-sync: could not run the check: spawn make ENOENT\n')
})

// #464: a check that prints more than spawnSync's default 1 MB maxBuffer was killed with ENOBUFS and logged as red although it passed.
test('T9.15 a check printing more than 1 MB stays green and keeps its whole log', (t) => {
  const w = world(t)
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  const big = 'ok line\n'.repeat(256 * 1024) // 2 MB
  w.stub('npm', { stdout: big })

  const result = w.cli(w.a, ['verify'])
  assert.equal(result.json.status, 'green', JSON.stringify(result.json.checks))
  assert.equal(result.json.checks[0].exit, 0)
  assert.equal(fs.statSync(result.json.checks[0].log).size, big.length)
})

// #857: a check has its own process group, so a signal to the engine's group — a routine's timeout, the dashboard's Stop — never reaches it, and the
// timeout that bounded it died with the engine. The check's supervisor sees the engine gone and kills the group.
for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`T9.16 an engine stopped by ${signal} takes the running check and its grandchild with it`, async (t) => {
    const w = world(t)
    const pidFile = path.join(w.root, 'check.pids')
    w.git(w.a, 'config', 'git-sync.checks', `/bin/sleep 60 & echo "$$ $!" > '${pidFile}'; wait`)
    const engine = w.start(w.a, ['verify'])
    let pids = []
    t.after(() => {
      for (const pid of [engine.pid, ...pids]) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    const readPids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split(' ').filter(Boolean).map(Number) : [])
    assert.ok(await until(() => readPids().length === 2, 20_000), 'the check never started')
    pids = readPids()
    assert.ok(pids.every(isAlive))

    process.kill(-engine.pid, signal)
    assert.ok(await until(() => !pids.some(isAlive), 5000), `still running 5 s after the engine stopped: ${pids.filter(isAlive).join(', ')}`)
  })
}

test('T9.17 the exit code and both output streams of a check come through unchanged, and a death by signal is never exit 0', (t) => {
  const run = (checks) => {
    const w = world(t)
    w.git(w.a, 'config', 'git-sync.checks', checks)
    const { status, checks: [check] } = w.cli(w.a, ['verify']).json
    return { status, exit: check.exit, timedOut: check.timedOut, log: fs.readFileSync(check.log, 'utf8') }
  }
  assert.deepEqual(run(`echo "a  b"; echo 'c $d' >&2; exit 3`), { status: 'red', exit: 3, timedOut: false, log: 'a  b\nc $d\n' })
  assert.deepEqual(run('kill -TERM $$'), { status: 'red', exit: 143, timedOut: false, log: '' })
})

// #857: the supervisor run on its own, as the leader of its own group, the way `runBounded` starts it.
// A PATH of its own: a directory on the runner's PATH that this user may not search turns a missing command's ENOENT into EACCES (WSL's Windows directories).
const SUPERVISOR = fileURLToPath(new URL('../tools/bounded-run.mjs', import.meta.url))
const supervise = (cmd, ...args) =>
  spawnSync(process.execPath, [SUPERVISOR, String(process.pid), '20000', 'the check', cmd, ...args], {
    encoding: 'utf8',
    detached: true,
    env: { ...process.env, PATH: '/usr/bin:/bin' },
  })

// A signal that ends a process and that Node has no name for: SIGEMT on macOS, a real-time signal on Linux. No such signal is known here for any other
// platform, so the two cases that need one are skipped there.
const UNNAMED_SIGNAL = { darwin: 7, linux: 40 }[process.platform]
const needsUnnamed = { skip: UNNAMED_SIGNAL === undefined && `no signal without a Node name is known for ${process.platform}` }

test('T9.18 a signal Node has no name for is not exit 0 either', needsUnnamed, () => {
  assert.equal(supervise('/bin/sh', '-c', `kill -${UNNAMED_SIGNAL} $$`).status, 128)
  assert.equal(supervise('/bin/sh', '-c', 'exit 0').status, 0)
})

test('T9.19 a command that cannot be started is 127 with the reason, whichever way the launch fails', (t) => {
  const file = path.join(tmpDir(t), 'plain')
  fs.writeFileSync(file, '')
  for (const [cmd, code] of [['no-such-command', 'ENOENT'], [file, 'EACCES'], [path.join(file, 'below'), 'ENOTDIR']]) {
    const { status, stderr } = supervise(cmd)
    assert.equal(status, 127, code)
    assert.equal(stderr, `git-sync: could not run the check: spawn ${cmd} ${code}\n`)
  }
})

test('T9.20 the supervisor ends its group at its own limit while the engine is still there', async (t) => {
  const pidFile = path.join(tmpDir(t), 'pids')
  const args = [SUPERVISOR, String(process.pid), '2000', 'the check', '/bin/sh', '-c', `/bin/sleep 60 & echo "$$ $!" > '${pidFile}'; wait`]
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' })
  const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal)))
  let pids = []
  t.after(() => {
    for (const pid of pids) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  })
  assert.equal(await ended, 'SIGKILL')
  pids = fs.readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
  assert.equal(pids.length, 2)
  assert.ok(await until(() => !pids.some(isAlive), 5000), `still running: ${pids.filter(isAlive).join(', ')}`)
})

// The command's parent is the `--run` copy. Once that copy is dead nobody knows how the command ended, so no exit code of the command may count.
const killRunCopy = (signal, exit) => supervise('/bin/sh', '-c', `kill -${signal} $PPID; /bin/sleep 0.3; exit ${exit}`).status

test('T9.21 a `--run` copy killed by a signal Node has no name for is 128, never exit 0', needsUnnamed, () => {
  assert.equal(killRunCopy(UNNAMED_SIGNAL, 3), 128)
  assert.equal(killRunCopy(UNNAMED_SIGNAL, 0), 128)
})

test('T9.22 a `--run` copy killed by a named signal is 128 + its number', () => {
  assert.equal(killRunCopy('TERM', 0), 143)
  assert.equal(killRunCopy('KILL', 0), 137)
})

test('T9.23 the command cannot reach the channel its result travels on, and a grandchild with its output closed does not hold the supervisor', () => {
  const forged = supervise('/bin/sh', '-c', 'for fd in 3 4 5 6 7 8 9; do (eval "echo 0 >&$fd") 2>/dev/null && echo "fd $fd is open"; done; exit 5')
  assert.deepEqual([forged.status, forged.stdout, forged.stderr], [5, '', ''])

  const start = Date.now()
  const { status, stdout } = supervise('/bin/sh', '-c', '/bin/sleep 8 >/dev/null 2>&1 & echo done; exit 4')
  assert.deepEqual([status, stdout], [4, 'done\n'])
  assert.ok(Date.now() - start < 6000, 'the supervisor waited for the grandchild')
})

// #942: Debian, Ubuntu and Homebrew ship no bare `python`, so every pytest repo there was red with exit 127.
test('T9.24 python3 runs pytest when it is on PATH, python only without it, and neither is still a check that fails', (t) => {
  const dir = tmpDir(t)
  fs.writeFileSync(path.join(dir, 'pytest.ini'), '[pytest]\n')
  const cmdWith = (...names) => discoverChecks(dir, {}, pathWith(t, ...names))[0].cmd
  assert.equal(cmdWith('python3'), 'python3')
  assert.equal(cmdWith('python'), 'python')
  assert.equal(cmdWith('python', 'python3'), 'python3')
  assert.equal(cmdWith(), 'python')
})

test('T9.25 verify takes python3 from the PATH the check runs with, and with neither python it is red with 127', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'pytest.ini', content: '[pytest]\n', msg: 'pytest' })
  const none = w.cli(w.a, ['verify']).json
  assert.deepEqual([none.status, none.checks[0].exit], ['red', 127])
  w.stub('python3', {})
  const { status, checks } = w.cli(w.a, ['verify']).json
  assert.deepEqual([status, checks[0].command], ['green', 'python3 -m pytest -q'])
})

// #942, R56: a verify that outlives the caller's own limit is killed, and what had already run was lost with it.
function nodeWorld(t) {
  const w = world(t)
  w.rules([])
  writePackageJson(w.a, { typecheck: 'x', lint: 'x', test: 'x' })
  w.git(w.a, 'add', 'package.json')
  w.commit(w.a, { file: 'pnpm-lock.yaml', content: 'v: 1\n', msg: 'node project' })
  assert.equal(w.cli(w.a, ['survey']).status, 0)
  return w
}

// Starts `verify`, kills it once the pnpm call holding `word` is running, and returns the state it left.
async function killedAt(t, w, word) {
  w.stub('pnpm', { byArgs: { [word]: { sleepMs: 60_000 } } })
  const engine = w.start(w.a, ['verify'])
  t.after(() => {
    if (isAlive(engine.pid)) process.kill(engine.pid, 'SIGKILL')
  })
  assert.ok(await until(() => w.calls().some((c) => c.argv.includes(word)), 20_000), `${word} never started`)
  process.kill(-engine.pid, 'SIGKILL')
  assert.ok(await until(() => !isAlive(engine.pid), 5000))
  return JSON.parse(fs.readFileSync(path.join(w.ctx(w.a).stateDir, 'verify.json'), 'utf8'))
}

test('T9.26 killed verify: a kill during the second of three checks leaves the first in a partial verify.json, which push-trunk refuses', async (t) => {
  const w = nodeWorld(t)
  fs.mkdirSync(path.join(w.a, 'node_modules'))
  const state = await killedAt(t, w, 'lint')
  assert.equal(state.partial, true)
  assert.deepEqual(state.checks.map((c) => [c.name, c.exit]), [['typecheck', 0]])

  const pushed = w.cli(w.a, ['push-trunk']).json
  assert.deepEqual([pushed.pushed, pushed.reason], [false, 'verify-unfinished'])
  const { markdown } = w.cli(w.a, ['report']).json
  assert.ok(markdown.includes('- typecheck: pass\n- verify did not finish: a check that is not listed here has no result\n'), markdown)
  assert.ok(markdown.includes('- not pushed: verify-unfinished (verify did not finish for this commit)'), markdown)
})

test('T9.27 killed verify: a kill during the first check after an install leaves the install, and a verify that finishes is not partial', async (t) => {
  const w = nodeWorld(t)
  const state = await killedAt(t, w, 'typecheck')
  assert.equal(state.partial, true)
  assert.equal(state.install.exit, 0)
  assert.deepEqual(state.checks, [])

  w.stub('pnpm', {})
  const json = w.cli(w.a, ['verify']).json
  assert.equal(json.status, 'green')
  assert.equal('partial' in json, false)
  assert.equal(w.cli(w.a, ['push-trunk']).json.pushed, true)
})
