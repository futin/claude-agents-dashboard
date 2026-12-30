// Tests for the `push-trunk` subcommand (design.md §4 phase 6, §10.6): push the trunk only when
// verify.json is green (or unverified) for the exact trunk HEAD SHA, and only when the repo's
// push rules allow it. Not pushing is a normal outcome, not a stop — every case here is `ok: true`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { world } from './world.mjs'

function writePackageJson(dir, scripts) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }))
}

// The fixture's origin is bare, so its branch tips are read directly by name rather than through
// a remote-tracking ref.
function originTip(w, branch) {
  return w.git(w.origin, 'rev-parse', branch)
}

test('T10.1 one unpushed trunk commit, green verify: pushed, origin catches up to a', (t) => {
  const w = world(t)
  w.rules([])
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n' })
  const sha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only

  const verifyResult = w.cli(w.a, ['verify'])
  assert.equal(verifyResult.json.status, 'green')

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, true)
  assert.equal(pushResult.json.reason, 'pushed')
  assert.equal(pushResult.json.ahead, 1)
  assert.equal(originTip(w, 'main'), sha)
})

test('T10.2 red, stale, and missing verify all refuse without touching origin', (t) => {
  const w = world(t)
  w.rules([])
  const before = originTip(w, 'main')
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n', byArgs: { 'run test': { exit: 1, stderr: 'boom\n' } } })
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only

  const redVerify = w.cli(w.a, ['verify'])
  assert.equal(redVerify.json.status, 'red')
  const redPush = w.cli(w.a, ['push-trunk'])
  assert.equal(redPush.json.ok, true)
  assert.equal(redPush.json.pushed, false)
  assert.equal(redPush.json.reason, 'red')
  assert.equal(originTip(w, 'main'), before)

  // A commit lands after that verify recorded — verify.json's sha no longer equals trunk HEAD.
  w.stub('npm', { stdout: 'ok\n' })
  w.cli(w.a, ['verify']) // re-verify green, sha == current head
  w.commit(w.a, { file: 'feature2.txt', content: 'y\n', msg: 'add feature 2' })
  const stalePush = w.cli(w.a, ['push-trunk'])
  assert.equal(stalePush.json.ok, true)
  assert.equal(stalePush.json.pushed, false)
  assert.equal(stalePush.json.reason, 'stale-verify')
  assert.equal(originTip(w, 'main'), before)

  // verify.json removed entirely.
  const ctx = w.ctx(w.a)
  fs.rmSync(path.join(ctx.stateDir, 'verify.json'))
  const noVerifyPush = w.cli(w.a, ['push-trunk'])
  assert.equal(noVerifyPush.json.ok, true)
  assert.equal(noVerifyPush.json.pushed, false)
  assert.equal(noVerifyPush.json.reason, 'no-verify')
  assert.equal(originTip(w, 'main'), before)
})

test('T10.3 unverified (no discoverable checks) still pushes', (t) => {
  const w = world(t)
  w.rules([])
  const sha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only

  const verifyResult = w.cli(w.a, ['verify'])
  assert.equal(verifyResult.json.status, 'unverified')

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.pushed, true)
  assert.equal(pushResult.json.reason, 'pushed')
  assert.equal(originTip(w, 'main'), sha)
})

test('T10.4 push not allowed: GitLab remote, and GitHub remote with git-sync.push=false', (t) => {
  const gl = world(t, { host: 'gitlab.example.com' })
  const glBefore = originTip(gl, 'main')
  gl.commit(gl.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  gl.cli(gl.a, ['verify'])
  const glPush = gl.cli(gl.a, ['push-trunk'])
  assert.equal(glPush.json.ok, true)
  assert.equal(glPush.json.pushed, false)
  assert.equal(glPush.json.reason, 'not-allowed')
  assert.equal(originTip(gl, 'main'), glBefore)

  const gh = world(t)
  gh.git(gh.a, 'config', 'git-sync.push', 'false')
  const ghBefore = originTip(gh, 'main')
  gh.commit(gh.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  gh.cli(gh.a, ['verify'])
  const ghPush = gh.cli(gh.a, ['push-trunk'])
  assert.equal(ghPush.json.ok, true)
  assert.equal(ghPush.json.pushed, false)
  assert.equal(ghPush.json.reason, 'not-allowed')
  assert.equal(originTip(gh, 'main'), ghBefore)
})

test('T10.5 nothing ahead: nothing-to-push, ahead 0', (t) => {
  const w = world(t)
  w.rules([])
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only
  w.cli(w.a, ['verify'])
  const before = originTip(w, 'main')

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'nothing-to-push')
  assert.equal(pushResult.json.ahead, 0)
  assert.equal(originTip(w, 'main'), before)
})

test('T10.6 b pushed to origin in the meantime: rejected, origin keeps b\'s tip', (t) => {
  const w = world(t)
  w.rules([])
  const aSha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only
  w.cli(w.a, ['verify']) // unverified, sha == aSha, recorded before b's push below

  // b, a second clone of the same origin, pushes its own commit first — a never fetches, so its
  // `refs/remotes/origin/main` stays the stale tip it cloned, exactly what T10.6 relies on.
  const bSha = w.commit(w.b, { file: 'other.txt', content: 'y\n', msg: 'b commit' })
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(originTip(w, 'main'), bSha)

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'rejected')
  assert.equal(originTip(w, 'main'), bSha)
  assert.notEqual(originTip(w, 'main'), aSha)
})

// R21: a trunk with no local `refs/remotes/origin/<trunk>` at all (never fetched, or no upstream)
// must not crash `rev-list`'s unresolvable `A..B` range — it's reported as an ordinary refusal.
test('T10.7 no remote-tracking ref for the trunk: rejected, ahead null, origin unchanged', (t) => {
  const w = world(t)
  w.rules([])
  const before = originTip(w, 'main')
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.ok, true) // push-trunk reads this run's survey: no survey reads as PR-only
  w.cli(w.a, ['verify'])
  w.git(w.a, 'update-ref', '-d', 'refs/remotes/origin/main')

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'rejected')
  assert.equal(pushResult.json.ahead, null)
  assert.equal(pushResult.json.detail, 'no remote-tracking ref origin/main')
  assert.equal(originTip(w, 'main'), before)
})

// B3: a trunk whose ruleset demands pull requests would reject the push after the checks already ran; refusing here keeps the verdict honest and
// leaves the commits for carry-trunk. The gate sits right after not-allowed, before any verify gate, so a PR-only trunk never reads as "red".
test('B3.1 PR-only trunk, green verify, one ahead: pr-only with the ruleset reason, origin unchanged', (t) => {
  const w = world(t)
  w.rules([{ type: 'pull_request' }])
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n' })
  const before = originTip(w, 'main')
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.trunkPrOnly, true)
  assert.equal(w.cli(w.a, ['verify']).json.status, 'green')

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'pr-only')
  assert.equal(pushResult.json.ahead, null)
  assert.equal(pushResult.json.detail, 'ruleset')
  assert.equal(originTip(w, 'main'), before)
})

test('B3.2 no survey this run: pr-only on the safe side, origin unchanged', (t) => {
  const w = world(t)
  w.rules([])
  const before = originTip(w, 'main')
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  w.cli(w.a, ['verify'])

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.ok, true)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'pr-only')
  assert.equal(pushResult.json.ahead, null)
  assert.equal(pushResult.json.detail, 'no survey this run')
  assert.equal(originTip(w, 'main'), before)
})

test('B3.2b a survey that ran and failed is no survey: pr-only, origin unchanged', (t) => {
  const w = world(t)
  w.rules([])
  writePackageJson(w.a, { test: 'x' })
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', { stdout: 'ok\n' })
  const before = originTip(w, 'main')
  const sha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  w.failGit('worktree list --porcelain')
  assert.equal(w.cli(w.a, ['survey']).status, 1)
  fs.rmSync(path.join(w.root, 'stubs', 'git'))
  const saved = JSON.parse(fs.readFileSync(path.join(w.ctx(w.a).stateDir, 'survey.json'), 'utf8'))
  assert.deepEqual([saved.ok, saved.stop], [false, 'engine-failure'])
  assert.equal(w.cli(w.a, ['verify']).json.status, 'green')

  const { json } = w.cli(w.a, ['push-trunk'])
  assert.deepEqual([json.ok, json.pushed, json.reason, json.detail], [true, false, 'pr-only', 'no survey this run'])
  assert.equal(originTip(w, 'main'), before)

  // Control: a survey that succeeds is all the push was waiting for.
  assert.equal(w.cli(w.a, ['survey']).json.ok, true)
  assert.equal(w.cli(w.a, ['push-trunk']).json.pushed, true)
  assert.equal(originTip(w, 'main'), sha)
})

test('B3.3 mirror: not PR-only, surveyed, green verify: pushes', (t) => {
  const w = world(t)
  w.rules([])
  const sha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.trunkPrOnly, false)
  w.cli(w.a, ['verify'])

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.pushed, true)
  assert.equal(pushResult.json.reason, 'pushed')
  assert.equal(originTip(w, 'main'), sha)
})

test('B3.4 a downgraded repo with no survey is still not-allowed, not pr-only (gate order)', (t) => {
  const w = world(t)
  w.git(w.a, 'config', 'git-sync.push', 'false')
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  w.cli(w.a, ['verify'])

  const pushResult = w.cli(w.a, ['push-trunk'])
  assert.equal(pushResult.json.reason, 'not-allowed')
  assert.equal(pushResult.json.detail, undefined)
})

// #682: the trunk push talks to the network too, so a stalled transport ends as an ordinary `rejected` with the timeout in `detail`, not a hung run.
// Only the push URL goes through the fake ssh, so the remote still reads as GitHub and the push is allowed.
test('B3.5 a stalled push transport: rejected once the network timeout passes, timeout in detail, origin unchanged', (t) => {
  const w = world(t)
  w.rules([])
  const before = originTip(w, 'main')
  w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  assert.equal(w.cli(w.a, ['survey']).json.trunkPrOnly, false)
  w.cli(w.a, ['verify'])
  const sleeper = path.join(w.root, 'stalled-ssh')
  fs.writeFileSync(sleeper, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o755 })
  w.git(w.a, 'remote', 'set-url', '--push', 'origin', 'ssh://git@github.com/example/demo.git')

  const start = Date.now()
  const pushResult = w.cli(w.a, ['push-trunk'], { GIT_SSH_COMMAND: `'${sleeper}'`, GIT_SYNC_GIT_NET_TIMEOUT_MS: '500' })
  assert.ok(Date.now() - start < 10_000, `push-trunk took ${Date.now() - start} ms`)
  assert.equal(pushResult.json.pushed, false)
  assert.equal(pushResult.json.reason, 'rejected')
  assert.match(pushResult.json.detail, /timed out after 500 ms/)
  assert.equal(originTip(w, 'main'), before)
})

// #942, R56: the checks that did run say nothing about the ones that did not, so a partial verify.json never lets the trunk out, whatever its status.
test('B3.6 verify-unfinished: a partial verify.json for this commit is refused with any status, and a partial one for another commit is stale', (t) => {
  const w = world(t)
  w.rules([])
  const before = originTip(w, 'main')
  const sha = w.commit(w.a, { file: 'feature.txt', content: 'x\n', msg: 'add feature' })
  w.cli(w.a, ['survey'])
  const file = path.join(w.ctx(w.a).stateDir, 'verify.json')
  const pushWith = (state) => {
    fs.writeFileSync(file, JSON.stringify({ ok: true, cmd: 'verify', install: null, checks: [], warnings: [], ...state }))
    return w.cli(w.a, ['push-trunk']).json
  }
  for (const status of ['green', 'unverified', 'red', 'unfinished']) {
    assert.deepEqual(pushWith({ sha, status, partial: true }), { ok: true, cmd: 'push-trunk', pushed: false, reason: 'verify-unfinished', ahead: null })
  }
  assert.equal(pushWith({ sha: 'a'.repeat(40), status: 'green', partial: true }).reason, 'stale-verify')
  assert.equal(originTip(w, 'main'), before)
})

// #1002, R69: the engine's pushes run no hook, and Git LFS uploads its objects from the `pre-push` one, so the engine calls it itself. `git-lfs` is a stub.
function lfsTrunk(t, stubOpts) {
  const w = world(t)
  w.rules([])
  const lfsCalls = stubOpts === null ? () => [] : w.stubLfs(stubOpts)
  const before = originTip(w, 'main')
  const sha = w.commit(w.a, { file: '.gitattributes', content: '*.bin filter=lfs diff=lfs merge=lfs -text\n', msg: 'track lfs' })
  assert.equal(w.cli(w.a, ['survey']).json.trunkPrOnly, false)
  w.cli(w.a, ['verify'])
  return { w, lfsCalls, before, sha }
}

test('B3.7 LFS uploaded: the trunk push first hands git-lfs the ref line git would give its hook', (t) => {
  const { w, lfsCalls, before, sha } = lfsTrunk(t)
  const { json } = w.cli(w.a, ['push-trunk'])
  assert.equal(json.reason, 'pushed', JSON.stringify(json))
  assert.equal(originTip(w, 'main'), sha)
  assert.deepEqual(lfsCalls(), [{
    argv: ['pre-push', 'origin'],
    stdin: `refs/heads/main ${sha} refs/heads/main ${before}\n`,
    origin: [`refs/heads/main ${before}`],
  }])
})

test('B3.8 LFS upload failed: the trunk is not pushed, and the reason is in detail', (t) => {
  const { w, lfsCalls, before } = lfsTrunk(t, { exit: 2, stderr: 'batch response: quota exceeded\n' })
  const { json } = w.cli(w.a, ['push-trunk'])
  assert.deepEqual([json.pushed, json.reason, json.detail], [false, 'rejected', 'batch response: quota exceeded'])
  assert.equal(lfsCalls().length, 1)
  assert.equal(originTip(w, 'main'), before)
})

// git says the same of a credential helper that is gone, and git-lfs passes that on to its own stderr.
test('B3.10 LFS upload failed beside a missing credential helper: the trunk is not pushed', (t) => {
  const stderr = "git: 'credential-manager-core' is not a git command. See 'git --help'.\nbatch response: quota exceeded\n"
  const { w, before } = lfsTrunk(t, { exit: 2, stderr })
  const { json } = w.cli(w.a, ['push-trunk'])
  assert.deepEqual([json.pushed, json.reason, json.detail], [false, 'rejected', stderr.trim()])
  assert.equal(originTip(w, 'main'), before)
})

// `help.autocorrect` would have git run the command nearest to `lfs` in place of the missing one, and take its failure for a failed upload.
test('B3.9 LFS not installed: the trunk push goes through, also under help.autocorrect', (t) => {
  for (const config of ['', '[help]\n\tautocorrect = immediate\n']) {
    const { w, sha } = lfsTrunk(t, null)
    fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, config)
    const { json } = w.cli(w.a, ['push-trunk'])
    assert.equal(json.reason, 'pushed', JSON.stringify(json))
    assert.equal(originTip(w, 'main'), sha)
  }
})
