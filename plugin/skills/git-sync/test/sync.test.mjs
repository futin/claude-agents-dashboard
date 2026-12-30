// Tests for the `sync` subcommand (design.md §4 phase 2): fetch --prune, check out the trunk, and
// rebase it onto the fetched `origin/<trunk>`, aborting on conflict — plus the lockfile-change
// detection a later phase (`verify`, §9) reads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { git, gitNetTimeoutMs } from '../tools/git-sync.mjs'
import { isAlive, until, world } from './world.mjs'

test('T4.1 fast-forwards onto origin/<trunk> and switches off the starting branch', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'one.txt', content: '1\n', msg: 'b commit one' })
  w.git(w.b, 'push', 'origin', 'main')
  w.commit(w.b, { file: 'two.txt', content: '2\n', msg: 'b commit two' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 0)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.trunk, 'main')
  assert.equal(result.json.switchedFrom, 'feat')
  assert.equal(result.json.pulled, 2)
  assert.equal(w.git(w.a, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(result.json.after, w.git(w.a, 'rev-parse', 'origin/main'))
})

test('T4.2 a hostile pull.rebase/pull.ff never steers the rebase (Review Focus 4)', (t) => {
  const w = world(t)
  fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, '[pull]\n\trebase = false\n\tff = only\n')

  const bSha = w.commit(w.b, { file: 'b.txt', content: 'from b\n', msg: 'b commit' })
  w.git(w.b, 'push', 'origin', 'main')
  w.commit(w.a, { file: 'a.txt', content: 'from a\n', msg: 'a commit' })

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.pulled, 1)

  // Linear history: the rebased commit's sole parent is b's pushed commit, not a merge of the two.
  const [rebasedSha, parentSha] = w.git(w.a, 'log', '-1', '--format=%H %P', 'main').split(' ')
  assert.equal(rebasedSha, result.json.after)
  assert.equal(parentSha, bSha)
})

test('T4.2b a hostile rebase.updateRefs never moves another branch along with the trunk (Review Focus 4)', (t) => {
  const w = world(t)
  fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, '[rebase]\n\tupdateRefs = true\n')
  w.commit(w.b, { file: 'b.txt', content: 'from b\n', msg: 'b commit' })
  w.git(w.b, 'push', 'origin', 'main')
  const first = w.commit(w.a, { file: 'a1.txt', content: '1\n', msg: 'a one' })
  w.git(w.a, 'branch', 'marker')
  w.commit(w.a, { file: 'a2.txt', content: '2\n', msg: 'a two' })

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.pulled, 1)
  assert.notEqual(w.git(w.a, 'rev-parse', 'main~1'), first, 'the trunk was rebased')
  assert.equal(w.git(w.a, 'rev-parse', 'marker'), first)
})

test('T4.3 a conflicting rebase is aborted and the tree is left exactly as it was', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'f.txt', content: 'from b\n', msg: 'b edits f' })
  w.git(w.b, 'push', 'origin', 'main')
  const preSyncTip = w.commit(w.a, { file: 'f.txt', content: 'from a\n', msg: 'a edits f' })

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'rebase-conflict')
  assert.deepEqual(result.json.detail.files, ['f.txt'])

  const ctx = w.ctx(w.a)
  assert.equal(fs.existsSync(path.join(ctx.gitDir, 'rebase-merge')), false)
  assert.equal(fs.existsSync(path.join(ctx.gitDir, 'rebase-apply')), false)
  assert.equal(w.git(w.a, 'status', '--porcelain'), '')
  assert.equal(w.git(w.a, 'rev-parse', 'main'), preSyncTip)
})

// R59: an uncommitted file on the trunk used to stop the run here, so an unattended run cleaned nothing up for as long as the file lay there.
test('T4.4 a dirty tree is held: origin is fetched, and the checkout, the trunk and the files stay as they are (R59)', (t) => {
  const w = world(t)
  const fetched = w.commit(w.b, { file: 'b.txt', content: 'from b\n', msg: 'b commit' })
  w.git(w.b, 'push', 'origin', 'main')
  const head = w.git(w.a, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(w.a, 'staged.txt'), 'x\n')
  w.git(w.a, 'add', 'staged.txt')
  fs.writeFileSync(path.join(w.a, 'with space.txt'), 'x\n')
  const status = w.git(w.a, 'status', '--porcelain')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 0)
  assert.deepEqual(result.json, {
    ok: true, cmd: 'sync', trunk: 'main', switchedFrom: null, before: head, after: head, pulled: 0, lockfileChanged: false,
    held: { count: 2, files: ['staged.txt', 'with space.txt'] },
  })
  assert.equal(w.git(w.a, 'rev-parse', 'refs/remotes/origin/main'), fetched, 'the survey needs a fresh origin')
  assert.equal(w.git(w.a, 'rev-parse', 'refs/heads/main'), head)
  assert.equal(w.git(w.a, 'status', '--porcelain').replace(/^##.*\n/, ''), status)
})

test('T4.4b a dirty feature branch is held where it is, and past five files only the count grows (R59)', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(w.a, `f${i}.txt`), 'x\n')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.held.count, 6)
  assert.deepEqual(result.json.held.files, ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'])
  assert.equal(w.git(w.a, 'symbolic-ref', '--short', 'HEAD'), 'feat')
})

test('T4.4c a dirty tree with an unreachable origin still stops: nothing may be judged against a stale origin (R59)', (t) => {
  const w = world(t)
  w.git(w.a, 'remote', 'set-url', 'origin', path.join(w.root, 'missing.git'))
  fs.writeFileSync(path.join(w.a, 'x.txt'), 'x\n')
  assert.equal(w.cli(w.a, ['sync']).json.stop, 'fetch-failed')
})

test('T4.5 an unreachable origin stops with fetch-failed', (t) => {
  const w = world(t)
  w.git(w.a, 'remote', 'set-url', 'origin', path.join(w.root, 'missing.git'))

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'fetch-failed')
  assert.ok(result.json.detail.stderr.length > 0)
})

// #682: a stalled transport (ssh stuck mid-handshake, a hung proxy) used to block the fetch, and with it the whole run, for as long as the outer
// session lived. The fake ssh sleeps 60 s; the network bound, cut to 500 ms through its test hook, ends the fetch long before that.
test('T4.5b a stalled origin transport stops with fetch-failed once the network timeout passes, naming the timeout', (t) => {
  const w = world(t)
  const sleeper = path.join(w.root, 'stalled-ssh')
  fs.writeFileSync(sleeper, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o755 })
  w.git(w.a, 'remote', 'set-url', 'origin', 'ssh://example.invalid/x.git')

  const start = Date.now()
  const result = w.cli(w.a, ['sync'], { GIT_SSH_COMMAND: `'${sleeper}'`, GIT_SYNC_GIT_NET_TIMEOUT_MS: '500' })
  assert.ok(Date.now() - start < 10_000, `sync took ${Date.now() - start} ms`)
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'fetch-failed')
  assert.match(result.json.detail.stderr, /timed out after 500 ms/)
})

// #857: the bound above lives in the engine, and the fetch has its own process group, so stopping the engine used to leave a hung fetch with no limit.
test('T4.5d an engine killed during a stalled fetch takes the transport with it', async (t) => {
  const w = world(t)
  const pidFile = path.join(w.root, 'ssh.pid')
  const sleeper = path.join(w.root, 'stalled-ssh')
  fs.writeFileSync(sleeper, `#!/bin/sh\necho $$ > '${pidFile}'\nexec /bin/sleep 60\n`, { mode: 0o755 })
  w.git(w.a, 'remote', 'set-url', 'origin', 'ssh://example.invalid/x.git')
  const engine = w.start(w.a, ['sync'], { GIT_SSH_COMMAND: `'${sleeper}'` })
  let ssh = 0
  t.after(() => {
    for (const pid of [engine.pid, ssh]) if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL')
  })
  const readPid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0)
  assert.ok(await until(() => readPid() > 0, 20_000), 'the fetch never started')
  ssh = readPid()

  process.kill(-engine.pid, 'SIGKILL')
  assert.ok(await until(() => !isAlive(ssh), 5000), `the transport ${ssh} is still running 5 s after the engine was killed`)
})

test('T4.5c gitNetTimeoutMs: a positive number wins; unset, zero, negative or non-numeric falls back to 5 minutes', () => {
  assert.equal(gitNetTimeoutMs({ GIT_SYNC_GIT_NET_TIMEOUT_MS: '500' }), 500)
  for (const v of [undefined, '0', '-1', 'abc']) {
    const env = v === undefined ? {} : { GIT_SYNC_GIT_NET_TIMEOUT_MS: v }
    assert.equal(gitNetTimeoutMs(env), 300_000, String(v))
  }
})

test('T4.6 fetch --prune removes a remote-tracking branch deleted on the other box', (t) => {
  const w = world(t)
  w.git(w.b, 'checkout', '-b', 'old')
  w.git(w.b, 'push', 'origin', 'old')
  w.git(w.a, 'fetch', 'origin')
  assert.equal(git(w.a, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/old'], { env: w.env }).status, 0)
  w.git(w.b, 'push', 'origin', '--delete', 'old')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.notEqual(git(w.a, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/old'], { env: w.env }).status, 0)
})

test('T4.7 a trunk with no upstream stops with no-upstream', (t) => {
  const w = world(t)
  w.git(w.a, 'branch', '--unset-upstream', 'main')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'no-upstream')
})

test('T4.8 lockfileChanged tracks a lockfile blob, not just any change on the trunk', (t) => {
  const changed = world(t)
  changed.commit(changed.b, { file: 'package-lock.json', content: '{"a":1}\n', msg: 'lockfile bump' })
  changed.git(changed.b, 'push', 'origin', 'main')
  const changedResult = changed.cli(changed.a, ['sync'])
  assert.equal(changedResult.json.ok, true)
  assert.equal(changedResult.json.lockfileChanged, true)

  const unchanged = world(t)
  unchanged.commit(unchanged.b, { file: 'README.md', content: 'hello\n', msg: 'docs only' })
  unchanged.git(unchanged.b, 'push', 'origin', 'main')
  const unchangedResult = unchanged.cli(unchanged.a, ['sync'])
  assert.equal(unchangedResult.json.ok, true)
  assert.equal(unchangedResult.json.lockfileChanged, false)
})

test('T4.9 recreates a deleted local trunk tracking origin', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  w.git(w.a, 'branch', '-D', 'main')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.equal(result.json.trunk, 'main')
  assert.equal(w.git(w.a, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(w.git(w.a, 'rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main')
})

// Fix round 1, Important #1: a hostile `post-checkout` or `pre-rebase` hook must never run, let
// alone block, a sync — `--no-verify` only reaches the rebase call, so the two `checkout` calls
// (existing-branch and create-tracking) need their own hook suppression via `core.hooksPath`.
test('T4.10 a failing post-checkout/pre-rebase hook never runs and never blocks sync', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'up.txt', content: '1\n', msg: 'b commit' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')

  for (const hook of ['post-checkout', 'pre-rebase']) {
    const hookPath = path.join(w.a, '.git', 'hooks', hook)
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    fs.chmodSync(hookPath, 0o755)
  }

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, true)
  assert.equal(w.git(w.a, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(w.git(w.a, 'rev-parse', 'HEAD'), w.git(w.a, 'rev-parse', 'origin/main'))
})

// Fix round 2: `rebase --abort` was the one mutating call `sync` made without `SAFE_MUTATE_CONFIG`.
// A failing `post-checkout` is planted here because that's the hook the abort path is nominally
// exposed to (it checks the tree back out to the pre-rebase tip internally) — but hand-verified
// against this project's git (2.50.1) it turns out `--abort` never re-invokes `post-checkout`, so
// that hook alone can't tell the fixed code from the broken code; T4.10 already owns the hook this
// finding first pointed at. `reference-transaction` is the hook that does: hand-verified the same
// way, `--abort` fires it repeatedly while unwinding the rebase refs, and a `reference-transaction`
// that exits non-zero makes git itself fail the ref update ("fatal: ref updates aborted by hook",
// exit 128) — which stops sync as `abort-failed` (T4.14), and leaves
// `rebase-merge` behind uncleaned since the abort never completed. `core.hooksPath=/dev/null`
// suppresses it the same way it suppresses every other hook class. Both hooks are planted so this
// also re-proves T4.10's case doesn't regress under `--abort` specifically.
test('T4.11 a failing reference-transaction/post-checkout hook never blocks the abort on a conflicting rebase', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'f.txt', content: 'from b\n', msg: 'b edits f' })
  w.git(w.b, 'push', 'origin', 'main')
  const preSyncTip = w.commit(w.a, { file: 'f.txt', content: 'from a\n', msg: 'a edits f' })

  for (const hook of ['post-checkout', 'reference-transaction']) {
    const hookPath = path.join(w.a, '.git', 'hooks', hook)
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    fs.chmodSync(hookPath, 0o755)
  }

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'rebase-conflict')
  assert.deepEqual(result.json.detail.files, ['f.txt'])

  const ctx = w.ctx(w.a)
  assert.equal(fs.existsSync(path.join(ctx.gitDir, 'rebase-merge')), false)
  assert.equal(fs.existsSync(path.join(ctx.gitDir, 'rebase-apply')), false)
  assert.equal(w.git(w.a, 'status', '--porcelain'), '')
  assert.equal(w.git(w.a, 'rev-parse', 'main'), preSyncTip)
})

// #931: these git failures left a stack trace and no sync.json. Preflight refuses a held trunk (T2.10), but a worktree can take it after that.
test('T4.12 checkout-failed: a worktree that takes the trunk after preflight', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  assert.equal(w.cli(w.a, ['preflight']).json.ok, true)
  const wt = path.join(fs.realpathSync(w.root), 'wt main')
  w.git(w.a, 'worktree', 'add', wt, 'main')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'checkout-failed')
  assert.deepEqual({ ...result.json.detail, stderr: null }, { trunk: 'main', switchedFrom: 'feat', stderr: null })
  assert.ok(result.json.detail.stderr.includes(wt), result.json.detail.stderr)
  assert.equal(w.git(w.a, 'branch', '--show-current'), 'feat')
  assert.ok(w.cli(w.a, ['report']).json.markdown.includes('Stopped at sync: checkout-failed'))
})

// Git's own default replaces an ignored file on a checkout without a word, so both checkouts ask it not to: an ignored file is in no commit and in no
// `git status`, so phase 1 never saw it and nothing could bring it back.
test('T4.13 checkout-failed: an ignored file the checkout would overwrite is kept, with a local trunk and without one', (t) => {
  for (const localTrunk of [true, false]) {
    const w = world(t)
    w.git(w.a, 'checkout', '-b', 'feat')
    w.commit(w.b, { file: 'local.cfg', content: 'tracked\n', msg: 'track local.cfg' })
    w.git(w.b, 'push', 'origin', 'main')
    w.git(w.a, 'fetch', 'origin')
    if (localTrunk) w.git(w.a, 'branch', '-f', 'main', 'origin/main')
    else w.git(w.a, 'branch', '-D', 'main')
    fs.appendFileSync(path.join(w.a, '.git', 'info', 'exclude'), 'local.cfg\n')
    fs.writeFileSync(path.join(w.a, 'local.cfg'), 'mine\n')

    const result = w.cli(w.a, ['sync'])
    assert.equal(result.json?.stop, 'checkout-failed', result.stdout + result.stderr)
    assert.match(result.json.detail.stderr, /local\.cfg/)
    assert.equal(fs.readFileSync(path.join(w.a, 'local.cfg'), 'utf8'), 'mine\n')
    assert.equal(w.git(w.a, 'branch', '--show-current'), 'feat')
  }
})

test('T4.14 abort-failed: a rebase --abort that fails is named, since the tree is still in the rebase', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'f.txt', content: 'from b\n', msg: 'b edits f' })
  w.git(w.b, 'push', 'origin', 'main')
  w.commit(w.a, { file: 'f.txt', content: 'from a\n', msg: 'a edits f' })
  w.git(w.a, 'checkout', '-b', 'feat')
  w.failGit('rebase --abort')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'abort-failed')
  assert.deepEqual(result.json.detail, { files: ['f.txt'], switchedFrom: 'feat', stderr: 'fatal: planted failure\nhint: second line' })
  assert.ok(fs.existsSync(path.join(w.a, '.git', 'rebase-merge')), 'the rebase is still in progress')
})

// The rebase can also refuse before it starts, and then there is nothing to abort: `--abort` fails with "no rebase in progress", which is not the reason.
// Neither flag shows in `git status`, so the dirty-tree check passes. The second row has a local commit to replay as well, which must survive.
test('T4.15 rebase-refused: a hidden local edit the rebase would overwrite is kept and named, and no rebase is left', (t) => {
  for (const [flag, localCommit] of [['--skip-worktree', false], ['--assume-unchanged', true]]) {
    const w = world(t)
    w.commit(w.a, { file: 'local.env', content: 'shared\n', msg: 'track local.env' })
    w.git(w.a, 'push', 'origin', 'main')
    w.git(w.b, 'pull', '--ff-only')
    w.commit(w.b, { file: 'local.env', content: 'from b\n', msg: 'b edits local.env' })
    w.git(w.b, 'push', 'origin', 'main')
    if (localCommit) w.commit(w.a, { file: 'a.txt', content: 'from a\n', msg: 'a commit' })
    const tip = w.git(w.a, 'rev-parse', 'main')
    w.git(w.a, 'checkout', '-b', 'feat')
    w.git(w.a, 'update-index', flag, 'local.env')
    // Not the length of `shared`: git compares size and whole-second times, so an equal-length edit in the same second is invisible to the rebase.
    fs.writeFileSync(path.join(w.a, 'local.env'), 'secret, only here\n')

    const result = w.cli(w.a, ['sync'])
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.equal(result.json.stop, 'rebase-refused', `${flag}: ${result.stdout}`)
    assert.deepEqual({ ...result.json.detail, stderr: null }, { trunk: 'main', switchedFrom: 'feat', stderr: null })
    assert.match(result.json.detail.stderr, /local\.env/)
    assert.doesNotMatch(result.json.detail.stderr, /no rebase in progress/i)
    assert.equal(fs.readFileSync(path.join(w.a, 'local.env'), 'utf8'), 'secret, only here\n')
    assert.equal(w.git(w.a, 'branch', '--show-current'), 'main')
    assert.equal(w.git(w.a, 'rev-parse', 'main'), tip)
    for (const dir of ['rebase-merge', 'rebase-apply']) assert.equal(fs.existsSync(path.join(w.a, '.git', dir)), false, dir)
    assert.ok(w.cli(w.a, ['report']).json.markdown.includes('Stopped at sync: rebase-refused'))
  }
})

test('T4.16 rebase-refused: a trunk that tracks another remote while origin has no such branch', (t) => {
  const w = world(t)
  w.git(w.a, 'remote', 'add', 'other', path.join(w.root, 'origin.git'))
  w.git(w.a, 'fetch', 'other')
  w.git(w.a, 'branch', '--set-upstream-to', 'other/main', 'main')
  w.git(w.b, 'push', 'origin', 'main:refs/heads/keep')
  w.git(w.a, 'config', 'remote.origin.fetch', '+refs/heads/keep:refs/remotes/origin/keep')
  w.git(w.a, 'update-ref', '-d', 'refs/remotes/origin/main')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'rebase-refused', result.stdout)
  assert.match(result.json.detail.stderr, /origin\/main/)

  // #936: with a preflight, sync also reads the run's own commits against `origin/main`, which must not fail on the missing ref before the stop.
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  assert.equal(w.cli(w.a, ['sync']).json?.stop, 'rebase-refused')
})

// #936: the report's list of the run's own commits. Only `sync` can make it, since its rebase is what loses the answer.
test('T4.17 committed: the own commits by their sha after the rebase, newest first, and a dropped one by its old sha', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'same.txt', content: 'same\n', msg: 'landed from b' })
  w.git(w.b, 'push', 'origin', 'main')
  w.commit(w.a, { file: 'old.txt', content: 'old\n', msg: 'before the run' })
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const dropped = w.commit(w.a, { file: 'same.txt', content: 'same\n', msg: 'dropped' })
  w.commit(w.a, { file: 'kept.txt', content: 'kept\n', msg: 'kept' })

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const committed = [
    { sha: w.git(w.a, 'rev-parse', 'main'), subject: 'kept', onOrigin: false },
    { sha: dropped, subject: 'dropped', onOrigin: true },
  ]
  assert.deepEqual(result.json.committed, committed)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.ctx(w.a).stateDir, 'sync.json'), 'utf8')).committed, committed)

  // The first sync's pull is on origin/main, so a second one in the same run does not count it.
  w.commit(w.b, { file: 'b2.txt', content: 'b2\n', msg: 'second from b' })
  w.git(w.b, 'pull', '--rebase', 'origin', 'main')
  w.git(w.b, 'push', 'origin', 'main')
  const subjects = w.cli(w.a, ['sync']).json.committed.map((c) => c.subject)
  assert.ok(!subjects.includes('landed from b') && !subjects.includes('second from b'), subjects.join())
})

test('T4.18 committed: a start on another branch keeps the shas of that branch, and nothing committed is an empty list', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'from b' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const own = w.commit(w.a, { file: 'own.txt', content: 'own\n', msg: 'own on feat' })
  assert.deepEqual(w.cli(w.a, ['sync']).json.committed, [{ sha: own, subject: 'own on feat', onOrigin: false }])

  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  assert.deepEqual(w.cli(w.a, ['sync']).json.committed, [])
})

test('T4.19 committed: absent without a preflight in this run, so the report falls back to its own log', (t) => {
  const w = world(t)
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true)
  assert.ok(!('committed' in json), JSON.stringify(json))
})

test('T4.20 committed: a merge commit the rebase flattened is left out, and what it merged is listed', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'from b' })
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  w.git(w.a, 'checkout', '-b', 'side')
  w.commit(w.a, { file: 'side.txt', content: 'side\n', msg: 'side work' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge side', 'side')

  const { json } = w.cli(w.a, ['sync'])
  assert.deepEqual(json.committed, [{ sha: w.git(w.a, 'rev-parse', 'main'), subject: 'side work', onOrigin: false }])
})

// #936: git drops a commit whose patch id is anywhere in origin's new history, and a later revert there does not change that.
test('T4.21 committed: a commit dropped for a cherry-pick that origin reverted later is not marked as on origin', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'same.txt', content: 'same\n', msg: 'picked on b' })
  w.git(w.b, 'revert', '--no-edit', 'HEAD')
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const own = w.commit(w.a, { file: 'same.txt', content: 'same\n', msg: 'picked' })

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(w.git(w.a, 'rev-parse', 'main'), w.git(w.a, 'rev-parse', 'origin/main'), 'precondition: the rebase dropped the commit')
  assert.equal(fs.existsSync(path.join(w.a, 'same.txt')), false, 'precondition: its change is not on origin/main')
  assert.deepEqual(json.committed, [{ sha: own, subject: 'picked', onOrigin: false, dropped: true }])
})

test('T4.22 committed: a dropped root commit, which has no parent to compare with, is not marked as on origin and does not fail sync', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'same.txt', content: 'same\n', msg: 'from b' })
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  w.git(w.a, 'checkout', '--orphan', 'side')
  w.git(w.a, 'rm', '-rf', '.')
  const root = w.commit(w.a, { file: 'same.txt', content: 'same\n', msg: 'root' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '--allow-unrelated-histories', '-m', 'merge side', 'side')

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.json.committed, [{ sha: root, subject: 'root', onOrigin: false, dropped: true }])
})

test('T4.23 committed: a reverted change is not marked as on origin when an identical block elsewhere in the file still holds it', (t) => {
  const w = world(t)
  const block = (line) => `a\nb\nc\n${line}d\ne\nf\n`
  const file = (second) => `top\n${block('new\n')}middle\n${block(second)}end\n`
  w.commit(w.b, { file: 'f.txt', content: file(''), msg: 'f.txt' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'pull', '--rebase', 'origin', 'main')
  w.commit(w.b, { file: 'f.txt', content: file('new\n'), msg: 'picked on b' })
  w.git(w.b, 'revert', '--no-edit', 'HEAD')
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const own = w.commit(w.a, { file: 'f.txt', content: file('new\n'), msg: 'picked' })

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(fs.readFileSync(path.join(w.a, 'f.txt'), 'utf8'), file(''), 'precondition: the rebase dropped the commit and its change is gone')
  assert.deepEqual(json.committed, [{ sha: own, subject: 'picked', onOrigin: false, dropped: true }])
})

test('T4.24 #946: a tag named like the trunk: switchedFrom is null on the trunk, and the trunk still fast-forwards', (t) => {
  const w = world(t)
  w.git(w.a, 'tag', 'main')
  w.commit(w.b, { file: 'one.txt', content: '1\n', msg: 'b commit one' })
  w.git(w.b, 'push', 'origin', 'main')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.switchedFrom, null)
  assert.equal(json.pulled, 1)
})

test('T4.25 #946: a tag named like `origin/<trunk>`: the pulled commits are counted against the branch on origin, not the tag', (t) => {
  const w = world(t)
  w.git(w.a, 'tag', 'origin/main')
  w.commit(w.b, { file: 'one.txt', content: '1\n', msg: 'b commit one' })
  w.git(w.b, 'push', 'origin', 'main')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.pulled, 1)
})

test('T4.25b #946: the same tag and no local trunk: sync still makes one, tracking the branch on origin', (t) => {
  const w = world(t)
  w.git(w.a, 'tag', 'origin/main')
  const theirs = w.commit(w.b, { file: 'one.txt', content: '1\n', msg: 'b commit one' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')
  w.git(w.a, 'branch', '-D', 'main')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(w.git(w.a, 'rev-parse', 'refs/heads/main'), theirs)
  assert.equal(w.git(w.a, 'rev-parse', '--symbolic-full-name', 'main@{upstream}'), 'refs/remotes/origin/main')
})

// #942: only origin's refs are read by any phase, so another remote's dead URL is not this run's problem.
test('T4.17 a second remote that cannot be reached does not stop the sync', (t) => {
  const w = world(t)
  w.git(w.a, 'remote', 'add', 'dead', path.join(w.root, 'nowhere.git'))
  const theirs = w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'their work' })
  w.git(w.b, 'push', 'origin', 'main')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.pulled, 1)
  assert.equal(w.git(w.a, 'rev-parse', 'main'), theirs)
})

// #1003, R65: in a partial clone any git call that reads a blob may download it, so a local call can hang like a fetch.

// `p` on a branch `feat` that has its own file, and a trunk on origin that changed one file, deleted one and added one since.
function partialBehind(w) {
  for (const file of ['a.txt', 'gone.txt']) w.commit(w.b, { file, content: `${file}\n`, msg: `add ${file}` })
  w.git(w.b, 'push', 'origin', 'main')
  const p = w.partialClone()
  w.git(p.dir, 'checkout', '-q', '-b', 'feat')
  w.commit(p.dir, { file: 'feat.txt', content: 'feat\n', msg: 'feat' })
  w.commit(w.b, { file: 'a.txt', content: 'changed\n', msg: 'change a' })
  w.git(w.b, 'rm', '-q', 'gone.txt')
  w.commit(w.b, { file: 'new.txt', content: 'new\n', msg: 'new for gone' })
  w.git(w.b, 'push', 'origin', 'main')
  return p
}

const filesIn = (dir) => fs.readdirSync(dir).filter((name) => name !== '.git').sort()

test('T4.26 a partial clone whose download hangs stops with fetch-failed before the tree is touched (R65)', async (t) => {
  const w = world(t)
  const p = partialBehind(w)
  const before = [w.git(p.dir, 'rev-parse', 'HEAD'), filesIn(p.dir)]
  p.serve(1) // the fetch itself
  const start = Date.now()
  const { json } = w.cli(p.dir, ['sync'], p.short)
  assert.ok(Date.now() - start < 10_000, `sync took ${Date.now() - start} ms`)
  assert.equal(json.stop, 'fetch-failed', JSON.stringify(json))
  assert.match(json.detail.stderr, /timed out after 1000 ms/)
  assert.equal(w.git(p.dir, 'symbolic-ref', 'HEAD'), 'refs/heads/feat')
  assert.deepEqual([w.git(p.dir, 'rev-parse', 'HEAD'), filesIn(p.dir)], before)
  assert.equal(w.git(p.dir, 'status', '--porcelain'), '')
  assert.equal(fs.existsSync(path.join(p.dir, '.git', 'index.lock')), false)
  assert.equal(p.pids().length, 1)
  assert.ok(await until(() => !isAlive(p.pids()[0]), 5000), 'the transport is still running')
})

test('T4.27 a partial clone whose downloads work syncs as a full clone does (R65)', (t) => {
  const w = world(t)
  const p = partialBehind(w)
  const { json } = w.cli(p.dir, ['sync'])
  assert.deepEqual([json.ok, json.switchedFrom, json.pulled], [true, 'feat', 2], JSON.stringify(json))
  assert.equal(json.after, w.git(w.b, 'rev-parse', 'HEAD'))
  assert.deepEqual(filesIn(p.dir), ['.gitignore', 'a.txt', 'new.txt'])
  assert.equal(fs.readFileSync(path.join(p.dir, 'a.txt'), 'utf8'), 'changed\n')
})

test('T4.28 a rebase that times out in a partial clone is undone and stops with rebase-refused, naming the timeout (R65)', (t) => {
  const w = world(t)
  w.commit(w.b, { file: '.gitattributes', content: '*.txt merge=slow\n', msg: 'attributes' })
  w.commit(w.b, { file: 'a.txt', content: 'a\n', msg: 'a' })
  w.git(w.b, 'push', 'origin', 'main')
  const p = w.partialClone()
  w.git(p.dir, 'config', 'merge.slow.driver', '/bin/sleep 20')
  const mine = w.commit(p.dir, { file: 'a.txt', content: 'mine\n', msg: 'mine' })
  w.commit(w.b, { file: 'a.txt', content: 'theirs\n', msg: 'theirs' })
  w.git(w.b, 'push', 'origin', 'main')

  const { json } = w.cli(p.dir, ['sync'], { GIT_SYNC_GIT_NET_TIMEOUT_MS: '1500' })
  assert.equal(json.stop, 'rebase-refused', JSON.stringify(json))
  assert.match(json.detail.stderr, /rebase.*timed out after 1500 ms/)
  assert.equal(w.git(p.dir, 'rev-parse', 'refs/heads/main'), mine)
  assert.equal(w.git(p.dir, 'symbolic-ref', 'HEAD'), 'refs/heads/main')
  // Tracked files only: git leaves the temp files of a merge driver that was stopped.
  assert.equal(w.git(p.dir, 'status', '--porcelain', '--untracked-files=no'), '')
  assert.equal(fs.existsSync(path.join(p.dir, '.git', 'rebase-merge')), false)
})

test('T4.29 a local call that times out in a partial clone removes its lock, and the next one that needs a download fails at once (R65)', async (t) => {
  const w = world(t)
  const p = partialBehind(w)
  w.git(p.dir, 'fetch', '-q', 'origin')
  p.serve(0)
  const env = { ...w.env, ...p.short }
  const first = git(p.dir, ['checkout', '--detach', 'refs/remotes/origin/main'], { env })
  assert.deepEqual([first.status, first.timedOut], [1, true], first.stderr)
  assert.equal(fs.existsSync(path.join(p.dir, '.git', 'index.lock')), false)
  assert.ok(await until(() => !isAlive(p.pids()[0]), 5000), 'the transport is still running')

  const start = Date.now()
  const second = git(p.dir, ['cat-file', 'blob', 'refs/remotes/origin/main:a.txt'], { env })
  assert.notEqual(second.status, 0)
  assert.equal(second.timedOut, undefined)
  assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`)
  const worktree = path.join(w.root, 'wt')
  assert.equal(git(p.dir, ['worktree', 'add', '--no-checkout', '--detach', worktree, 'HEAD'], { env }).status, 0)
  assert.equal(git(worktree, ['cat-file', 'blob', 'refs/remotes/origin/main:new.txt'], { env }).timedOut, undefined, 'a worktree of the same clone')
  assert.equal(p.pids().length, 1)
})

test('T4.30 content that has to be downloaded arrives byte for byte, also for a read from stdin (R65)', (t) => {
  const w = world(t)
  const p = w.partialClone()
  const bytes = Buffer.from([0xff, 0x00, 0xe9, 0x0a, 0xc3])
  fs.writeFileSync(path.join(w.b, 'x.bin'), bytes)
  w.git(w.b, 'add', 'x.bin')
  w.git(w.b, 'commit', '-m', 'bytes')
  w.git(w.b, 'push', 'origin', 'main')
  w.git(p.dir, 'fetch', '-q', 'origin')
  const id = w.git(w.b, 'rev-parse', 'HEAD:x.bin')
  const read = git(p.dir, ['cat-file', '--batch'], { env: w.env, encoding: 'latin1', input: `${id}\n` })
  assert.equal(read.stdout, `${id} blob 5\n${bytes.toString('latin1')}\n`)
})

test('T4.31 only a partial clone gets the limit: asked once, by the extension or a true promisor remote (R65)', (t) => {
  const w = world(t)
  const count = w.logGit()
  const env = { ...w.env, GIT_SYNC_GIT_NET_TIMEOUT_MS: '300' }
  w.git(w.a, 'config', 'alias.slow', '!/bin/sleep 1')
  const clones = { full: [], 'a false promisor': ['remote.origin.promisor', 'false'], promisor: ['remote.origin.promisor', 'true'], extension: ['extensions.partialClone', 'origin'] }
  const limited = Object.entries(clones).map(([name, setting]) => {
    const dir = path.join(w.root, name)
    fs.cpSync(w.a, dir, { recursive: true })
    if (setting.length > 0) w.git(dir, 'config', ...setting)
    const asked = count('--get-regexp')
    const { timedOut } = git(dir, ['slow'], { env })
    git(dir, ['rev-parse', 'HEAD'], { env })
    assert.equal(count('--get-regexp') - asked, 1, name)
    return [name, timedOut === true]
  })
  assert.deepEqual(limited, [['full', false], ['a false promisor', false], ['promisor', true], ['extension', true]])
})

test('T4.32 a call that only reads starts the supervisor in a partial clone only when it needs a download (R65)', (t) => {
  const w = world(t)
  const p = partialBehind(w)
  w.git(p.dir, 'fetch', '-q', 'origin')
  // Every supervisor is a node process, and each one writes a line here as it starts.
  const starts = path.join(w.root, 'starts')
  const hook = path.join(w.root, 'hook.cjs')
  fs.writeFileSync(hook, `if (process.argv[1].endsWith('bounded-run.mjs') && process.argv[2] !== '--run') require('fs').appendFileSync(${JSON.stringify(starts)}, 'x')\n`)
  const env = { ...w.env, NODE_OPTIONS: `--require "${hook}"` }
  const started = () => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0)

  assert.equal(git(p.dir, ['rev-list', '--count', 'HEAD'], { env }).stdout, '4\n')
  assert.equal(git(p.dir, ['cat-file', 'blob', 'HEAD:a.txt'], { env }).stdout, 'a.txt\n')
  assert.equal(started(), 0)
  assert.equal(git(p.dir, ['-c', 'core.bare=false', 'cat-file', 'blob', 'origin/main:a.txt'], { env }).stdout, 'changed\n')
  assert.equal(started(), 1)
  assert.equal(git(p.dir, ['checkout', '-q', '--detach', 'HEAD'], { env }).status, 0)
  assert.equal(started(), 2, 'a command that changes the tree has the limit from the start')
})

// #1002, R68: a world whose trunk is `master`, as an older repo's is, and whose origin then renamed it to `to`, as GitHub's branch rename does.
function renamedTrunk(t, to) {
  const w = world(t)
  w.git(w.a, 'branch', '-m', 'main', 'master')
  w.git(w.a, 'push', '-u', 'origin', 'master')
  w.git(w.origin, 'symbolic-ref', 'HEAD', 'refs/heads/master')
  w.git(w.a, 'push', 'origin', '--delete', 'main')
  w.git(w.a, 'remote', 'set-head', 'origin', 'master')
  w.git(w.origin, 'branch', '-m', 'master', to)
  return w
}
const originHead = (w) => w.git(w.a, 'symbolic-ref', 'refs/remotes/origin/HEAD')

for (const to of ['main', 'develop']) {
  test(`T4.33 origin renamed its default branch from master to ${to}: the first sync follows it, and so does the next run (R68)`, (t) => {
    const w = renamedTrunk(t, to)
    // A release branch by the name the fallback would try first.
    if (to !== 'main') w.git(w.origin, 'branch', 'main', to)
    assert.equal(w.cli(w.a, ['preflight']).json.trunk, 'master')
    const { json } = w.cli(w.a, ['sync'])
    assert.equal(json.ok, true, JSON.stringify(json))
    assert.equal(json.trunk, to)
    assert.equal(json.switchedFrom, 'master')
    assert.equal(w.git(w.a, 'branch', '--show-current'), to)
    assert.equal(originHead(w), `refs/remotes/origin/${to}`)
    assert.equal(w.cli(w.a, ['preflight']).json.trunk, to)
  })
}

test('T4.34 origin renamed its default branch while a file is uncommitted: held, under the new trunk name, with the checkout left alone (R59, R68)', (t) => {
  const w = renamedTrunk(t, 'main')
  fs.writeFileSync(path.join(w.a, 'new.txt'), 'x\n')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.deepEqual(json.held, { count: 1, files: ['new.txt'] })
  assert.equal(json.trunk, 'main')
  assert.equal(json.switchedFrom, null)
  assert.equal(w.git(w.a, 'branch', '--show-current'), 'master')
  assert.equal(originHead(w), 'refs/remotes/origin/main')
})

test('T4.35 origin renamed its default branch and set-head fails: the sync stops with no-upstream under the old name (R68)', (t) => {
  const w = renamedTrunk(t, 'main')
  w.failGit('remote set-head origin --auto')
  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'no-upstream')
  assert.equal(result.json.detail.trunk, 'master')
  assert.equal(result.stderr, '')
})

test('T4.36 an origin/HEAD whose branch exists is never changed, and without one the trunk is still main (R68)', (t) => {
  const w = world(t)
  w.git(w.a, 'push', 'origin', 'main:refs/heads/release')
  w.git(w.a, 'remote', 'set-head', 'origin', 'release')
  const chosen = w.cli(w.a, ['sync']).json
  assert.equal(chosen.trunk, 'release', JSON.stringify(chosen))
  assert.equal(originHead(w), 'refs/remotes/origin/release')

  w.git(w.a, 'remote', 'set-head', 'origin', '--delete')
  const unset = w.cli(w.a, ['sync']).json
  assert.equal(unset.ok, true, JSON.stringify(unset))
  assert.equal(unset.trunk, 'main')
})

// A fetch creates an unset `origin/HEAD` from git 2.48 on, so the name read before it can be the old one while every later phase reads the new one.
test('T4.37 origin renamed its default branch and origin/HEAD is unset: the first sync follows it (R68)', (t) => {
  const w = renamedTrunk(t, 'main')
  w.git(w.a, 'remote', 'set-head', 'origin', '--delete')
  assert.equal(w.cli(w.a, ['preflight']).json.trunk, 'master')
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.trunk, 'main')
  assert.equal(json.switchedFrom, 'master')
  assert.equal(w.cli(w.a, ['preflight']).json.trunk, 'main')
})

// #1000: a plain rebase leaves merge commits out, and with them whatever only the merge holds. `mergeWithFix` puts such a fix into a merge on `a`'s trunk
// and returns the merge; `newsOnOrigin` gives the rebase something to replay onto.
function mergeWithFix(w) {
  w.git(w.a, 'checkout', '-b', 'side')
  w.commit(w.a, { file: 'side.txt', content: 'side\n', msg: 'side work' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '--no-commit', 'side')
  return w.commit(w.a, { file: 'fix.txt', content: 'fix\n', msg: 'merge side with a fix' })
}

function newsOnOrigin(w) {
  w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'from b' })
  w.git(w.b, 'push', 'origin', 'main')
}

const rebaseInProgress = (w) => ['rebase-merge', 'rebase-apply'].some((dir) => fs.existsSync(path.join(w.a, '.git', dir)))

test('T4.38 a fix inside a local merge commit stays when origin has nothing new: the trunk is not rewritten (R76)', (t) => {
  const w = world(t)
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const merge = mergeWithFix(w)

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.before, merge)
  assert.equal(json.after, merge)
  assert.equal(json.pulled, 0)
  assert.equal(w.git(w.a, 'show', 'main:fix.txt'), 'fix')
  assert.ok(json.committed.some(({ sha, onOrigin }) => sha === merge && onOrigin === false), JSON.stringify(json.committed))
})

test('T4.39 merge-not-kept: a rebase that would lose a fix inside a merge commit is taken back (R76)', (t) => {
  const w = world(t)
  newsOnOrigin(w)
  const merge = mergeWithFix(w)

  const result = w.cli(w.a, ['sync'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'merge-not-kept')
  assert.deepEqual(result.json.detail, { trunk: 'main', before: merge, switchedFrom: null })
  assert.equal(w.git(w.a, 'symbolic-ref', '--short', 'HEAD'), 'main')
  assert.equal(w.git(w.a, 'rev-parse', 'main'), merge)
  assert.equal(fs.readFileSync(path.join(w.a, 'fix.txt'), 'utf8'), 'fix\n')
  assert.equal(w.git(w.a, 'status', '--porcelain'), '')
  assert.equal(rebaseInProgress(w), false)
})

test('T4.40 merge-not-kept: a rebase that would bring back what a merge threw away is taken back (R76)', (t) => {
  const w = world(t)
  newsOnOrigin(w)
  w.git(w.a, 'checkout', '-b', 'side')
  w.commit(w.a, { file: 'side.txt', content: 'side\n', msg: 'side work' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '-s', 'ours', '-m', 'drop side', 'side')
  const merge = w.git(w.a, 'rev-parse', 'main')

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.stop, 'merge-not-kept', JSON.stringify(json))
  assert.equal(w.git(w.a, 'rev-parse', 'main'), merge)
  assert.equal(w.git(w.a, 'ls-tree', '--name-only', 'main', 'side.txt'), '')
  assert.equal(fs.existsSync(path.join(w.a, 'side.txt')), false)
})

test('T4.41 a merge with no content of its own is flattened, and an own commit beside it keeps its edit and the one on origin (R76)', (t) => {
  const w = world(t)
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const edited = (...edits) => lines.map((line, i) => (edits.includes(i + 1) ? `${line} edited` : line)).join('\n') + '\n'
  w.commit(w.a, { file: 'f.txt', content: edited(), msg: 'add f' })
  w.git(w.a, 'push', 'origin', 'main')
  w.git(w.b, 'pull', '--ff-only')
  w.commit(w.b, { file: 'f.txt', content: edited(28), msg: 'b edits the end' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'side')
  w.commit(w.a, { file: 'side.txt', content: 'side\n', msg: 'side work' })
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'f.txt', content: edited(2), msg: 'a edits the start' })
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge side', 'side')

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.pulled, 1)
  assert.equal(w.git(w.a, 'rev-list', '--merges', 'origin/main..main'), '')
  assert.equal(w.git(w.a, 'rev-list', '--count', 'origin/main..main'), '2')
  assert.equal(fs.readFileSync(path.join(w.a, 'f.txt'), 'utf8'), edited(2, 28))
  assert.equal(fs.readFileSync(path.join(w.a, 'side.txt'), 'utf8'), 'side\n')
})

test('T4.42 after merge-not-kept, a merge of origin/<trunk> by hand lets the next run through (R76)', (t) => {
  const w = world(t)
  newsOnOrigin(w)
  mergeWithFix(w)
  assert.equal(w.cli(w.a, ['sync']).json.stop, 'merge-not-kept')
  w.git(w.a, 'merge', '--no-edit', 'origin/main')
  const byHand = w.git(w.a, 'rev-parse', 'main')

  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.ok, true, JSON.stringify(json))
  assert.equal(json.after, byHand)
  assert.equal(w.git(w.a, 'show', 'main:fix.txt'), 'fix')
  assert.equal(w.git(w.a, 'show', 'main:b.txt'), 'b')
})

test('T4.43 merge-not-kept names the branch the run started on (R76)', (t) => {
  const w = world(t)
  newsOnOrigin(w)
  const merge = mergeWithFix(w)
  w.git(w.a, 'checkout', '-b', 'feat')

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.stop, 'merge-not-kept', JSON.stringify(json))
  assert.deepEqual(json.detail, { trunk: 'main', before: merge, switchedFrom: 'feat' })
})

test('T4.44 merge-not-kept: when the trunk cannot be put back, the detail has git\'s reason and the commit to go back to (R76)', (t) => {
  const w = world(t)
  newsOnOrigin(w)
  const merge = mergeWithFix(w)
  w.failGit(`reset --keep ${merge}`)

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.stop, 'merge-not-kept', JSON.stringify(json))
  assert.deepEqual(json.detail, { trunk: 'main', before: merge, switchedFrom: null, stderr: 'fatal: planted failure\nhint: second line' })
})

// The trunk has moved by the time the proof runs, so a proof that cannot be made must not leave it there. Without a common ancestor there is no net change
// to compare.
test('T4.45 merge-not-kept: a trunk with no common ancestor with origin is put back, since nothing can be proven (R76)', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '--orphan', 'fresh')
  w.git(w.a, 'rm', '-rf', '.')
  w.commit(w.a, { file: 'root.txt', content: 'root\n', msg: 'new root' })
  w.git(w.a, 'branch', '-f', 'main', 'fresh')
  w.git(w.a, 'checkout', 'main')
  const merge = mergeWithFix(w)

  const { json } = w.cli(w.a, ['sync'])
  assert.equal(json.stop, 'merge-not-kept', JSON.stringify(json))
  assert.equal(w.git(w.a, 'rev-parse', 'main'), merge)
  assert.equal(w.git(w.a, 'status', '--porcelain'), '')
})
