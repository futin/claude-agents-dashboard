// Tests for `apply` (design.md §10): plan.json's actions carried out in §10.9 order, each one re-checked against the live repo first — a worktree's
// HEAD and dirt, a branch's tip, a merged deletion's proof against `origin/<trunk>` (R16, Review Focus 2) — with remote deletions behind a lease and
// every deletion recorded in deleted.log. The worlds run the real phase order through the CLI (survey → plan → verify → push-trunk → apply), so a
// plan here is exactly what SKILL.md would hand over; hand-written plans (`--plan`) cover what no survey would ever offer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isAlive, until, world } from './world.mjs'

// Same shape as plan.test.mjs's helper: a new branch off `main` with one commit, optionally pushed with an upstream, then back to `main`.
function branch(w, name, { push = false, dir = w.a, daysAgo } = {}) {
  w.git(dir, 'checkout', '-b', name)
  const tip = w.commit(dir, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  if (push) w.git(dir, 'push', '-u', 'origin', name)
  w.git(dir, 'checkout', 'main')
  return tip
}

// The other box's own `name`, pushed first: a different file, so its commit can never collide with a's same-second one of the same content.
function theirBranch(w, name) {
  w.git(w.b, 'checkout', '-b', name)
  const tip = w.commit(w.b, { file: `${name}-theirs.txt`, content: 'theirs\n', msg: `their ${name}` })
  w.git(w.b, 'push', '-u', 'origin', name)
  return tip
}

// T8.4's world: `name` pushed, fast-forwarded into a's local main (not yet pushed — phase 6 does that) and checked out in its own clean worktree.
function mergedInWorktree(w, name) {
  const tip = branch(w, name, { push: true })
  w.git(w.a, 'merge', '--ff-only', name)
  w.git(w.a, 'worktree', 'add', path.join(w.root, `wt ${name}`), name)
  return tip
}

function surveyOf(w) {
  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

function planCli(w, answers) {
  const file = path.join(w.root, 'answers.json')
  fs.writeFileSync(file, JSON.stringify(answers))
  const result = w.cli(w.a, ['plan', '--answers', file])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json.actions
}

// Phases 5 and 6 as the skill runs them. With no discoverable checks verify is `unverified`, which push-trunk still publishes (§10.6).
function publishTrunk(w) {
  assert.equal(w.cli(w.a, ['verify']).status, 0)
  const pushed = w.cli(w.a, ['push-trunk'])
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr)
  return pushed.json
}

// `apply` from plan.json, or from a hand-written action list written to a `--plan` file under the world root (whose path holds a space).
function applyCli(w, actions, env) {
  const args = ['apply']
  if (actions !== undefined) {
    const file = path.join(w.root, 'hand plan.json')
    fs.writeFileSync(file, JSON.stringify({ actions }))
    args.push('--plan', file)
  }
  return w.cli(w.a, args, env)
}

function applied(w, actions, env) {
  const result = applyCli(w, actions, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.cmd, 'apply')
  return result.json
}

// [kind, status, reason] per result, the shape most assertions care about; `detail` (git's stderr on a failure) is checked where it matters.
const outcomes = (json) => json.results.map((r) => [r.kind, r.status, r.reason])
const byTarget = (json, kind, target) => json.results.find((r) => r.kind === kind && r.target === target)
// A ref's sha in `dir`, or '' when it doesn't exist — `for-each-ref` prints nothing for a missing ref instead of failing like rev-parse.
const tipOf = (w, dir, ref) => w.git(dir, 'for-each-ref', '--format=%(objectname)', ref)
const localTip = (w, name) => tipOf(w, w.a, `refs/heads/${name}`)
const originTip = (w, name) => tipOf(w, w.origin, `refs/heads/${name}`)
const realWt = (w, name) => path.join(fs.realpathSync(w.root), `wt ${name}`)
const logFile = (w) => path.join(w.a, '.git', 'git-sync', 'deleted.log')
const logLines = (w) => (fs.existsSync(logFile(w)) ? fs.readFileSync(logFile(w), 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')) : [])

// A shell hook on origin, which runs while the engine's own push is still waiting for its answer.
function originHook(w, name, lines) {
  const hook = path.join(w.origin, 'hooks', name)
  fs.writeFileSync(hook, `${['#!/bin/sh', ...lines].join('\n')}\n`, { mode: 0o755 })
  fs.chmodSync(hook, 0o755)
}

test('T11.1 T8.4 plan: the worktree, the remote copy and the local branch all go, and deleted.log records both deletions', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = mergedInWorktree(w, 'm1')
  surveyOf(w)
  planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)

  const json = applied(w)
  assert.deepEqual(json.pruned, [])
  assert.deepEqual(outcomes(json), [
    ['remove-worktree', 'done', null],
    ['delete-remote', 'done', null],
    ['delete-local', 'done', null],
  ])
  assert.deepEqual(json.results.map((r) => r.target), [realWt(w, 'm1'), 'm1', 'm1'])
  assert.equal(localTip(w, 'm1'), '')
  assert.equal(originTip(w, 'm1'), '')
  assert.equal(tipOf(w, w.a, 'refs/remotes/origin/m1'), '')
  assert.equal(fs.existsSync(realWt(w, 'm1')), false)
  const saved = JSON.parse(fs.readFileSync(path.join(w.a, '.git', 'git-sync', 'apply.json'), 'utf8'))
  assert.deepEqual(saved, json)

  const lines = logLines(w)
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map((l) => l.slice(1)), [
    [os.hostname(), 'm1', 'remote', tip],
    [os.hostname(), 'm1', 'local', tip],
  ])
  for (const [when] of lines) assert.equal(new Date(when).toISOString(), when)

  // §10.10: a second run on the now-tidy repo changes nothing, and deleted.log is only ever appended to.
  const again = applied(w)
  assert.deepEqual(outcomes(again), [
    ['remove-worktree', 'skipped', 'worktree-gone'],
    ['delete-remote', 'skipped', 'lease-failed'],
    ['delete-local', 'skipped', 'branch-gone'],
  ])
  assert.equal(logLines(w).length, 2)
})

// `name` pushed and fast-forwarded into a's local main, with no worktree — the survey offers it merged, the plan deletes both copies.
function mergedBranch(t, name) {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = branch(w, name, { push: true })
  w.git(w.a, 'merge', '--ff-only', name)
  surveyOf(w)
  assert.deepEqual(planCli(w, { merged: 'all' }).map((a) => a.kind), ['delete-remote', 'delete-local'])
  assert.equal(publishTrunk(w).pushed, true)
  return { w, tip }
}

test('T11.2 a commit on the branch after the survey keeps the local branch', (t) => {
  const { w, tip } = mergedBranch(t, 'm1')
  w.git(w.a, 'checkout', 'm1')
  const moved = w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later work' })
  w.git(w.a, 'checkout', 'main')

  const json = applied(w)
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'done', null],
    ['delete-local', 'skipped', 'tip-moved'],
  ])
  assert.equal(localTip(w, 'm1'), moved)
  assert.deepEqual(logLines(w).map((l) => l.slice(2)), [['m1', 'remote', tip]])
})

test('T11.3 the other box pushing to the branch after the survey fails the lease, and its commit stays on origin', (t) => {
  const { w } = mergedBranch(t, 'm1')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'm1', 'origin/m1')
  const theirs = w.commit(w.b, { file: 'theirs.txt', content: 'theirs\n', msg: 'more from b' })
  w.git(w.b, 'push', 'origin', 'm1')

  const json = applied(w)
  assert.deepEqual(byTarget(json, 'delete-remote', 'm1'), { kind: 'delete-remote', target: 'm1', status: 'skipped', reason: 'lease-failed' })
  assert.equal(originTip(w, 'm1'), theirs)
  assert.equal(logLines(w).some((l) => l[3] === 'remote'), false)
})

test('T11.3b origin refusing the deletion is failed, keeps the remote branch and logs only the local deletion', (t) => {
  const { w, tip } = mergedBranch(t, 'm1')
  originHook(w, 'pre-receive', ['echo "refused by test hook" >&2', 'exit 1'])

  const json = applied(w)
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'failed', 'rejected'],
    ['delete-local', 'done', null],
  ])
  assert.match(byTarget(json, 'delete-remote', 'm1').detail, /refused by test hook/)
  assert.equal(originTip(w, 'm1'), tip)
  assert.deepEqual(logLines(w).map((l) => l.slice(2)), [['m1', 'local', tip]])
})

test('T11.4 a hand-written merged deletion of an unmerged branch is refused', (t) => {
  const w = world(t)
  const tip = branch(w, 'wip', { push: true })
  const json = applied(w, [
    { kind: 'delete-remote', target: 'wip', expectTip: tip, basis: 'merged', proof: 'M1' },
    { kind: 'delete-local', target: 'wip', expectTip: tip, basis: 'merged', proof: 'M1' },
  ])
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'skipped', 'not-merged-on-origin'],
    ['delete-local', 'skipped', 'not-merged-on-origin'],
  ])
  assert.equal(localTip(w, 'wip'), tip)
  assert.equal(originTip(w, 'wip'), tip)
  assert.deepEqual(logLines(w), [])
})

test('T11.4b plan-file refusals: no plan, a bad --plan, a malformed action', (t) => {
  const w = world(t)
  const none = applyCli(w)
  assert.equal(none.status, 2)
  assert.equal(none.json.stop, 'no-plan')

  const bare = w.cli(w.a, ['apply', '--plan'])
  assert.equal(bare.status, 1)
  assert.equal(bare.stdout, '')
  const misplaced = w.cli(w.a, ['survey', '--plan', path.join(w.root, 'x.json')])
  assert.equal(misplaced.status, 1)
  assert.equal(misplaced.stdout, '')

  const missing = w.cli(w.a, ['apply', '--plan', path.join(w.root, 'nope.json')])
  assert.equal(missing.status, 2)
  assert.equal(missing.json.stop, 'bad-plan')

  // Each is refused before anything runs: an unknown kind, a deletion with no basis, a tip that is a ref name rather than a sha (a lease on `main`
  // would resolve it locally), and a name no ref can have (a `:` would split the refspec).
  const tip = branch(w, 'wip')
  for (const action of [
    { kind: 'rename-branch', target: 'wip', expectTip: tip },
    { kind: 'delete-local', target: 'wip', expectTip: tip },
    { kind: 'delete-remote', target: 'wip', expectTip: 'main', basis: 'picked' },
    { kind: 'push-branch', target: 'wip:refs/heads/main', expectTip: tip },
  ]) {
    const refused = applyCli(w, [action])
    assert.equal(refused.status, 2, JSON.stringify(action))
    assert.equal(refused.json.stop, 'bad-plan')
  }
  assert.equal(localTip(w, 'wip'), tip)
})

test('T11.5 a branch checked out in a kept worktree, the trunk and the current HEAD are never deleted, and the trunk never pushed (R23)', (t) => {
  const w = world(t)
  const kept = branch(w, 'kept')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt kept'), 'kept')
  // An unverified trunk commit: push-branch must not become a way round push-trunk's verify gate (§10.6).
  const main = w.commit(w.a, { file: 'unverified.txt', content: 'x\n', msg: 'unverified trunk work' })
  const originMain = originTip(w, 'main')
  const cur = branch(w, 'cur')
  w.git(w.a, 'checkout', 'cur')

  const json = applied(w, [
    { kind: 'delete-local', target: 'kept', expectTip: kept, basis: 'picked' },
    { kind: 'delete-local', target: 'main', expectTip: main, basis: 'picked' },
    { kind: 'delete-local', target: 'cur', expectTip: cur, basis: 'picked' },
    { kind: 'delete-remote', target: 'main', expectTip: originMain, basis: 'merged', proof: 'M1' },
    { kind: 'push-branch', target: 'main', expectTip: main },
  ])
  assert.deepEqual(outcomes(json), [
    ['push-branch', 'skipped', 'protected'],
    ['delete-remote', 'skipped', 'protected'],
    ['delete-local', 'skipped', 'checked-out-in-worktree'],
    ['delete-local', 'skipped', 'protected'],
    ['delete-local', 'skipped', 'protected'],
  ])
  for (const [name, sha] of [['kept', kept], ['main', main], ['cur', cur]]) assert.equal(localTip(w, name), sha)
  assert.equal(originTip(w, 'main'), originMain)
})

test('T11.6 push-branch sets the upstream; a divergent push from the other box first is a rejection', (t) => {
  const w = world(t)
  const tip = branch(w, 'solo')
  surveyOf(w)
  planCli(w, { push: ['solo'] })
  const json = applied(w)
  assert.deepEqual(outcomes(json), [['push-branch', 'done', null]])
  assert.equal(originTip(w, 'solo'), tip)
  assert.equal(w.git(w.a, 'rev-parse', '--abbrev-ref', 'solo@{upstream}'), 'origin/solo')

  const w2 = world(t)
  branch(w2, 'solo')
  const theirs = theirBranch(w2, 'solo')
  surveyOf(w2)
  planCli(w2, { push: ['solo'] })
  const rejected = applied(w2)
  assert.deepEqual(outcomes(rejected), [['push-branch', 'failed', 'rejected']])
  assert.match(rejected.results[0].detail, /rejected|fetch first|non-fast-forward/)
  assert.equal(originTip(w2, 'solo'), theirs)
})

test('T11.7 remove-worktree: a locked one stays, a dirty one goes with force, one changed since the survey stays', (t) => {
  const w = world(t)
  branch(w, 'lk')
  branch(w, 'wip1')
  branch(w, 'wip2')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt lk'), 'lk')
  w.git(w.a, 'worktree', 'lock', path.join(w.root, 'wt lk'))
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt wip1'), 'wip1')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt wip2'), 'wip2')
  fs.writeFileSync(path.join(realWt(w, 'wip1'), 'wip1.txt'), 'edited\n')
  fs.writeFileSync(path.join(realWt(w, 'wip2'), 'wip2.txt'), 'edited\n')

  surveyOf(w)
  const actions = planCli(w, { worktrees: { [realWt(w, 'wip1')]: 'remove', [realWt(w, 'wip2')]: 'remove' } })
  assert.deepEqual(actions.map((a) => [a.force, a.expectDirty]), [[true, 1], [true, 1]])
  fs.writeFileSync(path.join(realWt(w, 'wip2'), 'second.txt'), 'new\n')
  const lkHead = w.git(realWt(w, 'lk'), 'rev-parse', 'HEAD')
  actions.push({ kind: 'remove-worktree', target: realWt(w, 'lk'), expectTip: lkHead, force: false, expectDirty: 0 })

  const json = applied(w, actions)
  assert.equal(byTarget(json, 'remove-worktree', realWt(w, 'wip1')).status, 'done')
  assert.equal(fs.existsSync(realWt(w, 'wip1')), false)
  assert.equal(byTarget(json, 'remove-worktree', realWt(w, 'wip2')).reason, 'worktree-changed')
  assert.equal(fs.existsSync(path.join(realWt(w, 'wip2'), 'second.txt')), true)
  assert.equal(byTarget(json, 'remove-worktree', realWt(w, 'lk')).reason, 'locked')
  assert.equal(fs.existsSync(realWt(w, 'lk')), true)
  // A worktree removal never takes an unmerged branch with it.
  assert.notEqual(localTip(w, 'wip1'), '')
})

test('T11.8 one failed action does not stop the rest', (t) => {
  const w = world(t)
  const solo = branch(w, 'solo')
  theirBranch(w, 'solo')
  const old = branch(w, 'old')
  const stash = 'f'.repeat(40)
  const json = applied(w, [
    { kind: 'push-branch', target: 'solo', expectTip: solo },
    { kind: 'delete-local', target: 'old', expectTip: old, basis: 'picked' },
    { kind: 'stash-drop', target: stash, expectTip: stash },
  ])
  assert.deepEqual(outcomes(json), [
    ['stash-drop', 'skipped', 'stash-gone'],
    ['push-branch', 'failed', 'rejected'],
    ['delete-local', 'done', null],
  ])
  assert.equal(localTip(w, 'old'), '')
  assert.deepEqual(logLines(w).map((l) => l.slice(2)), [['old', 'local', old]])
})

test('T11.9 actions run in §10.9 order whatever order the plan lists them in', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'm1')
  surveyOf(w)
  const actions = planCli(w, { merged: 'all' })
  publishTrunk(w)
  const json = applied(w, [...actions].reverse())
  assert.deepEqual(outcomes(json), [
    ['remove-worktree', 'done', null],
    ['delete-remote', 'done', null],
    ['delete-local', 'done', null],
  ])
})

test('T11.10 a worktree directory removed by hand is pruned before any deletion (R20)', (t) => {
  const w = world(t)
  const tip = branch(w, 'x')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt x'), 'x')
  fs.rmSync(realWt(w, 'x'), { recursive: true, force: true })

  // The branch the vanished worktree held is deletable only because the prune ran first; before it, git still counts it checked out there.
  const json = applied(w, [{ kind: 'delete-local', target: 'x', expectTip: tip, basis: 'picked' }])
  assert.deepEqual(json.pruned, [realWt(w, 'x')])
  assert.equal(w.git(w.a, 'worktree', 'list', '--porcelain').includes('wt x'), false)
  assert.deepEqual(outcomes(json), [['delete-local', 'done', null]])
})

test('T11.11 a downgraded repo never pushes or deletes a remote branch', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  const x = branch(w, 'x', { push: true })
  const solo = branch(w, 'solo')
  const before = w.git(w.origin, 'for-each-ref')
  const json = applied(w, [
    { kind: 'delete-remote', target: 'x', expectTip: x, basis: 'picked' },
    { kind: 'push-branch', target: 'solo', expectTip: solo },
  ])
  assert.deepEqual(outcomes(json), [
    ['push-branch', 'skipped', 'downgraded'],
    ['delete-remote', 'skipped', 'downgraded'],
  ])
  assert.equal(w.git(w.origin, 'for-each-ref'), before)
})

// Review Focus 2: `m1` merged with --no-ff into a's local main only. The survey proves it against that local trunk (phase 6 will publish it) and
// offers it; whether apply may delete it depends on whether phase 6 actually did.
function mergedLocallyOnly(t, checks) {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = branch(w, 'm1', { push: true })
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge m1', 'm1')
  fs.writeFileSync(path.join(w.a, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }))
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', checks === 'red' ? { stdout: 'ok\n', byArgs: { 'run test': { exit: 1, stderr: 'boom\n' } } } : { stdout: 'ok\n' })
  const s = surveyOf(w)
  assert.equal(s.branches.find((b) => b.name === 'm1').bucket, 'merged')
  assert.deepEqual(planCli(w, { merged: 'all' }).map((a) => a.kind), ['delete-remote', 'delete-local'])
  assert.equal(w.cli(w.a, ['verify']).json.status, checks)
  return { w, tip, pushed: w.cli(w.a, ['push-trunk']).json }
}

test('T11.12 a branch merged only into an unpublished trunk is not deleted; once the trunk is published it is', (t) => {
  const red = mergedLocallyOnly(t, 'red')
  assert.equal(red.pushed.reason, 'red')
  const refused = applied(red.w)
  assert.deepEqual(outcomes(refused), [
    ['delete-remote', 'skipped', 'not-merged-on-origin'],
    ['delete-local', 'skipped', 'not-merged-on-origin'],
  ])
  assert.equal(localTip(red.w, 'm1'), red.tip)
  assert.equal(originTip(red.w, 'm1'), red.tip)
  assert.deepEqual(logLines(red.w), [])

  const green = mergedLocallyOnly(t, 'green')
  assert.equal(green.pushed.pushed, true)
  assert.deepEqual(outcomes(applied(green.w)), [
    ['delete-remote', 'done', null],
    ['delete-local', 'done', null],
  ])
  assert.equal(localTip(green.w, 'm1'), '')
  assert.equal(originTip(green.w, 'm1'), '')
})

test('T11.13 an M4 deletion is re-proved by the PR lookup; anything but merged-at-tip keeps the branch', (t) => {
  const w = world(t)
  const tip = branch(w, 'sq')
  const action = { kind: 'delete-local', target: 'sq', expectTip: tip, basis: 'merged', proof: 'M4' }
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 4, state: 'OPEN', headRefOid: tip, baseRefName: 'main' }])}\n` })
  assert.deepEqual(outcomes(applied(w, [action])), [['delete-local', 'skipped', 'not-merged-on-origin']])
  // Recorded as M1, the same merged PR proves nothing: only a recorded M4 may lean on it.
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 4, state: 'MERGED', headRefOid: tip, baseRefName: 'main' }])}\n` })
  assert.deepEqual(outcomes(applied(w, [{ ...action, proof: 'M1' }])), [['delete-local', 'skipped', 'not-merged-on-origin']])
  assert.deepEqual(outcomes(applied(w, [action])), [['delete-local', 'done', null]])
  assert.equal(localTip(w, 'sq'), '')
})

// #598's world: `half` fast-forwarded into a's main (M1 for the local tip), then the other box pushed one more commit onto origin/half, and that newer
// tip is the head of a PR GitHub merged — so only M4 proves the remote tip. Surveyed and planned with gh answering merged, the trunk then published.
function halfMergedByPr(t) {
  const w = world(t)
  const localTip = branch(w, 'half', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'half')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'half', 'origin/half')
  const remoteTip = w.commit(w.b, { file: 'half-more.txt', content: 'more\n', msg: 'more half from b' })
  w.git(w.b, 'push', 'origin', 'half')
  w.git(w.a, 'fetch', 'origin')
  const pr = (state) => ({ stdout: `${JSON.stringify([{ number: 5, state, headRefOid: remoteTip, baseRefName: 'main' }])}\n` })
  w.stub('gh', { stdout: '[]\n', byArgs: { '--head half': pr('MERGED') } })
  const rec = surveyOf(w).branches.find((b) => b.name === 'half')
  assert.equal(rec.bucket, 'merged')
  assert.equal(rec.proof, 'M1')
  const actions = planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)
  return { w, localTip, remoteTip, actions, pr }
}

test('T11.13a #598: a local-M1 / remote-M4 branch plans each deletion with its own tip\'s proof, and apply deletes both', (t) => {
  const { w, actions } = halfMergedByPr(t)
  assert.deepEqual(
    actions.map((a) => [a.kind, a.proof]),
    [
      ['delete-remote', 'M4'],
      ['delete-local', 'M1'],
    ],
  )
  assert.deepEqual(outcomes(applied(w)), [
    ['delete-remote', 'done', null],
    ['delete-local', 'done', null],
  ])
  assert.equal(originTip(w, 'half'), '')
  assert.equal(localTip(w, 'half'), '')
})

test('T11.13b #598 mirror: the remote tip\'s M4 label is re-proved live, so a PR no longer merged at that tip keeps the remote copy', (t) => {
  const { w, remoteTip, pr } = halfMergedByPr(t)
  w.stub('gh', { stdout: '[]\n', byArgs: { '--head half': pr('OPEN') } })
  assert.deepEqual(outcomes(applied(w)), [
    ['delete-remote', 'skipped', 'not-merged-on-origin'],
    ['delete-local', 'done', null],
  ])
  assert.equal(originTip(w, 'half'), remoteTip)
  assert.equal(localTip(w, 'half'), '')
})

test('T11.14 R16: the local and remote tips are proved independently, each against origin/<trunk>', (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  // x: the local tip is merged into origin main, the other box then pushed one more commit onto origin/x.
  const xLocal = branch(w, 'x', { push: true })
  // y: the remote tip is merged into origin main, this box then committed once more onto local y.
  const yRemote = branch(w, 'y', { push: true })
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge x and y', 'x', 'y')
  w.git(w.a, 'push', 'origin', 'main')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'x', 'origin/x')
  const xRemote = w.commit(w.b, { file: 'x-more.txt', content: 'more\n', msg: 'more x from b' })
  w.git(w.b, 'push', 'origin', 'x')
  w.git(w.a, 'fetch', 'origin')
  w.git(w.a, 'checkout', 'y')
  const yLocal = w.commit(w.a, { file: 'y-more.txt', content: 'more\n', msg: 'more y here' })
  w.git(w.a, 'checkout', 'main')

  const merged = { basis: 'merged', proof: 'M1' }
  const json = applied(w, [
    { kind: 'delete-remote', target: 'x', expectTip: xRemote, ...merged },
    { kind: 'delete-local', target: 'x', expectTip: xLocal, ...merged },
    { kind: 'delete-remote', target: 'y', expectTip: yRemote, ...merged },
    { kind: 'delete-local', target: 'y', expectTip: yLocal, ...merged },
  ])
  assert.deepEqual(json.results.map((r) => [r.kind, r.target, r.status, r.reason]), [
    ['delete-remote', 'x', 'skipped', 'not-merged-on-origin'],
    ['delete-remote', 'y', 'done', null],
    ['delete-local', 'x', 'done', null],
    ['delete-local', 'y', 'skipped', 'not-merged-on-origin'],
  ])
  assert.equal(originTip(w, 'x'), xRemote)
  assert.equal(originTip(w, 'y'), '')
  assert.equal(localTip(w, 'x'), '')
  assert.equal(localTip(w, 'y'), yLocal)
})

test('T11.15 the remaining skip reasons: head-moved, a dirty tree without force, a push whose branch moved or vanished', (t) => {
  const w = world(t)
  branch(w, 'h')
  branch(w, 'd')
  const p = branch(w, 'p')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt h'), 'h')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt d'), 'd')
  fs.writeFileSync(path.join(realWt(w, 'd'), 'd.txt'), 'edited\n')
  const main = localTip(w, 'main')
  const dHead = w.git(realWt(w, 'd'), 'rev-parse', 'HEAD')

  const json = applied(w, [
    { kind: 'remove-worktree', target: realWt(w, 'h'), expectTip: main, force: false, expectDirty: 0 },
    { kind: 'remove-worktree', target: realWt(w, 'd'), expectTip: dHead, force: false, expectDirty: 1 },
    { kind: 'push-branch', target: 'p', expectTip: main },
    { kind: 'push-branch', target: 'nope', expectTip: main },
  ])
  assert.deepEqual(outcomes(json), [
    ['remove-worktree', 'skipped', 'head-moved'],
    ['remove-worktree', 'failed', 'git-failed'],
    ['push-branch', 'skipped', 'tip-moved'],
    ['push-branch', 'skipped', 'branch-gone'],
  ])
  assert.match(json.results[1].detail, /modified or untracked|--force/)
  assert.equal(fs.readFileSync(path.join(realWt(w, 'd'), 'd.txt'), 'utf8'), 'edited\n')
  assert.equal(fs.existsSync(realWt(w, 'h')), true)
  assert.equal(originTip(w, 'p'), '')
  assert.equal(localTip(w, 'p'), p)
})

// Leaves `dir` mid-rebase of `name` onto main, stopped on a conflict in `clash.txt`: HEAD reads detached, but git still holds `name` there.
function conflictedRebase(w, dir, name) {
  w.git(dir, 'checkout', name)
  w.commit(dir, { file: 'clash.txt', content: `${name}\n`, msg: `clash on ${name}` })
  assert.throws(() => w.git(dir, 'rebase', 'main'))
  assert.equal(fs.existsSync(path.join(w.git(dir, 'rev-parse', '--absolute-git-dir'), 'rebase-merge')), true)
}

test('T11.16 a branch mid-rebase is protected in the main tree, and a worktree mid-rebase is never removed (R18)', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'clash.txt', content: 'main\n', msg: 'clash on main' })
  branch(w, 'r1')
  branch(w, 'r2')
  w.git(w.a, 'reset', '--hard', 'HEAD~1')
  w.git(w.a, 'branch', '-f', 'r1', 'main')
  w.git(w.a, 'branch', '-f', 'r2', 'main')
  w.git(w.a, 'reset', '--hard', 'ORIG_HEAD')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt r2'), 'r2')
  conflictedRebase(w, realWt(w, 'r2'), 'r2')
  conflictedRebase(w, w.a, 'r1')
  const r1 = localTip(w, 'r1')
  const wt = realWt(w, 'r2')
  const wtHead = w.git(wt, 'rev-parse', 'HEAD')
  const listed = w.cli(w.a, ['survey']).json.worktrees.find((x) => x.path === wt)
  assert.equal(listed.inProgress, 'rebase')

  const json = applied(w, [
    { kind: 'remove-worktree', target: wt, expectTip: wtHead, force: true, expectDirty: listed.dirty },
    { kind: 'delete-local', target: 'r1', expectTip: r1, basis: 'picked' },
  ])
  assert.deepEqual(outcomes(json), [
    ['remove-worktree', 'skipped', 'in-progress'],
    ['delete-local', 'skipped', 'protected'],
  ])
  assert.equal(fs.existsSync(wt), true)
  assert.equal(localTip(w, 'r1'), r1)
})

test('T11.17 R28: a truncated plan.json is a bad-state stop, not a crash', (t) => {
  const w = world(t)
  mergedInWorktree(w, 'm1')
  surveyOf(w)
  planCli(w, { merged: 'all' })
  const file = path.join(w.a, '.git', 'git-sync', 'plan.json')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 5))

  const result = w.cli(w.a, ['apply'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.ok, false)
  assert.equal(result.json.cmd, 'apply')
  assert.equal(result.json.stop, 'bad-state')
  assert.equal(fs.realpathSync(result.json.detail.file), fs.realpathSync(file))
})

// R36 (final review I2): once the plan is loaded, apply.json is written on every way out, so the report can always print a recovery line for a
// deletion that already happened. The failures are forced with fixture state only: a detached HEAD whose `rebase-merge/head-name` is a directory
// makes `heldBranch`'s read throw EISDIR, a plain (non-git) error, exactly where delete-local asks what this tree holds.
function eisdirAt(gitDir) {
  fs.mkdirSync(path.join(gitDir, 'rebase-merge', 'head-name'), { recursive: true })
}

const applyStateOf = (w) => JSON.parse(fs.readFileSync(path.join(w.a, '.git', 'git-sync', 'apply.json'), 'utf8'))

test('T11.18 a non-git error after one deletion is failed/internal, and the deletion keeps its recovery line (R36)', (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  const tip = branch(w, 'gone', { push: true })
  surveyOf(w)
  w.git(w.a, 'checkout', '--detach')
  eisdirAt(path.join(w.a, '.git'))

  const json = applied(w, [
    { kind: 'delete-remote', target: 'gone', expectTip: tip, basis: 'picked' },
    { kind: 'delete-local', target: 'gone', expectTip: tip, basis: 'picked' },
  ])
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'done', null],
    ['delete-local', 'failed', 'internal'],
  ])
  assert.match(byTarget(json, 'delete-local', 'gone').detail, /EISDIR/)
  assert.equal(applyStateOf(w).results[0].sha, tip)
  assert.equal(originTip(w, 'gone'), '')
  assert.equal(localTip(w, 'gone'), tip)

  const report = w.cli(w.a, ['report'])
  assert.equal(report.status, 0, report.stdout + report.stderr)
  assert.ok(report.json.markdown.includes(`git push origin ${tip}:refs/heads/gone`), report.json.markdown)
  assert.match(report.json.markdown, /internal \(/)
})

test('T11.19 a deleted.log that cannot be written does not turn a done deletion into a lost one (R36)', (t) => {
  const w = world(t)
  const tip = branch(w, 'old')
  fs.mkdirSync(logFile(w), { recursive: true })

  const json = applied(w, [{ kind: 'delete-local', target: 'old', expectTip: tip, basis: 'picked' }])
  assert.deepEqual(outcomes(json), [['delete-local', 'done', null]])
  assert.equal(byTarget(json, 'delete-local', 'old').sha, tip)
  assert.equal(localTip(w, 'old'), '')
  assert.ok(json.warnings.some((line) => line.startsWith('deleted.log not written')), JSON.stringify(json.warnings))
})

test('T11.20 a failing worktree prune is a warning, and the actions still run (R36)', (t) => {
  const w = world(t)
  const tip = branch(w, 'old')
  const binDir = path.join(w.root, 'failing-git')
  fs.mkdirSync(binDir)
  const realGit = fs.realpathSync(path.join(w.root, 'bin', 'git'))
  const script = [
    `#!${process.execPath}`,
    `const { spawnSync } = require('child_process')`,
    `const argv = process.argv.slice(2)`,
    `if (argv.includes('prune')) { process.stderr.write('simulated prune failure\\n'); process.exit(1) }`,
    `process.exit(spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' }).status ?? 1)`,
    '',
  ].join('\n')
  fs.writeFileSync(path.join(binDir, 'git'), script, { mode: 0o755 })

  const file = path.join(w.root, 'hand plan.json')
  fs.writeFileSync(file, JSON.stringify({ actions: [{ kind: 'delete-local', target: 'old', expectTip: tip, basis: 'picked' }] }))
  const result = w.cli(w.a, ['apply', '--plan', file], { PATH: `${binDir}:${w.env.PATH}` })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.json.pruned, [])
  assert.deepEqual(outcomes(result.json), [['delete-local', 'done', null]])
  assert.ok(result.json.warnings.some((line) => /worktree prune failed: simulated prune failure/.test(line)), JSON.stringify(result.json.warnings))

  const report = w.cli(w.a, ['report'])
  assert.match(report.json.markdown, /worktree prune failed/)
})

test('T11.21 an engine failure outside any action still leaves a partial apply.json (R36)', (t) => {
  const w = world(t)
  const tip = branch(w, 'old')
  const wt = path.join(w.root, 'wt detached')
  w.git(w.a, 'worktree', 'add', '--detach', wt, 'main')
  eisdirAt(w.git(wt, 'rev-parse', '--absolute-git-dir'))

  const result = applyCli(w, [{ kind: 'delete-local', target: 'old', expectTip: tip, basis: 'picked' }])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const state = applyStateOf(w)
  assert.equal(state.partial, true)
  assert.deepEqual(state.results, [])
  assert.ok(state.warnings.some((line) => line.startsWith('apply stopped early')), JSON.stringify(state.warnings))
  assert.equal(localTip(w, 'old'), tip)
})

// Final review Minor 4 (T11 #1): a worktree removed on the merged basis rests on the same proof as the branch it holds, so it is re-proved the
// same way (R16): its HEAD must be merged on `origin/<trunk>`, not just on the local trunk the survey saw.
test('T11.22 a merged-basis worktree removal is re-proved on origin: kept while the trunk is unpublished, removed once it is', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = mergedInWorktree(w, 'm1')
  surveyOf(w)
  const actions = planCli(w, { merged: 'all' })
  assert.equal(actions.find((a) => a.kind === 'remove-worktree').basis, 'merged')

  const refused = applied(w)
  assert.deepEqual(outcomes(refused), [
    ['remove-worktree', 'skipped', 'not-merged-on-origin'],
    ['delete-remote', 'skipped', 'not-merged-on-origin'],
    ['delete-local', 'skipped', 'checked-out-in-worktree'],
  ])
  assert.equal(fs.existsSync(realWt(w, 'm1')), true)
  assert.equal(localTip(w, 'm1'), tip)

  publishTrunk(w)
  assert.deepEqual(outcomes(applied(w)), [
    ['remove-worktree', 'done', null],
    ['delete-remote', 'done', null],
    ['delete-local', 'done', null],
  ])
  assert.equal(fs.existsSync(realWt(w, 'm1')), false)
})

// #1001, R61: the dirty copy of T11.22. Its worktree is a question of its own, so its removal comes from another loop of `buildPlan` than a clean one's, and it
// is the removal that can lose files.
for (const [name, answersOf] of [
  ['the unattended answers', (w, s) => s.unattended],
  ['a picked Remove', (w) => ({ worktrees: { [realWt(w, 'm1')]: 'remove' } })],
]) {
  test(`T11.29 a dirty worktree on a merged branch, removed by ${name}: kept with its files while the trunk is unpublished, removed once it is (R61)`, (t) => {
    const w = world(t)
    w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
    const tip = branch(w, 'm1')
    w.git(w.a, 'merge', '--ff-only', 'm1')
    w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt m1'), 'm1')
    const notes = path.join(realWt(w, 'm1'), 'notes.txt')
    fs.writeFileSync(notes, 'only copy\n')
    planCli(w, answersOf(w, surveyOf(w)))

    assert.deepEqual(outcomes(applied(w)), [
      ['remove-worktree', 'skipped', 'not-merged-on-origin'],
      ['delete-local', 'skipped', 'checked-out-in-worktree'],
    ])
    assert.equal(fs.readFileSync(notes, 'utf8'), 'only copy\n')
    assert.equal(localTip(w, 'm1'), tip)

    publishTrunk(w)
    assert.deepEqual(outcomes(applied(w)), [
      ['remove-worktree', 'done', null],
      ['delete-local', 'done', null],
    ])
    assert.equal(fs.existsSync(realWt(w, 'm1')), false)
  })
}

test('B2.9 a hand-written carry-trunk is validated by readPlan: a branch name, a full-sha expectTip and a title', (t) => {
  const w = world(t)
  w.rules([])
  const tip = w.git(w.a, 'rev-parse', 'main')
  const good = { kind: 'carry-trunk', target: 'sync/main-20261015-1200', expectTip: tip, title: 'feat: x', commits: [] }
  for (const [patch, why] of [
    [{ target: 'a b' }, 'not a branch name'],
    [{ expectTip: 'main' }, 'expectTip must be a full sha'],
    [{ title: '' }, 'carry-trunk needs a title'],
    [{ title: undefined }, 'carry-trunk needs a title'],
  ]) {
    const refused = applyCli(w, [{ ...good, ...patch }])
    assert.equal(refused.status, 2, why)
    assert.equal(refused.json.stop, 'bad-plan')
    assert.equal(refused.json.detail.why, why)
  }
})

// Task 4's world: two commits on a's local `main` that origin's ruleset would refuse, and the hand-written action `buildPlan` would emit for them.
// `gh` answers `pr create` with a PR URL unless the test passes its own stub config (one stub per test: a second call overwrites the first).
const CARRY = 'sync/main-20261015-1200'
const PR_URL = 'https://github.com/o/r/pull/7'
function carryWorld(t, { gh = { byArgs: { 'pr create': { stdout: `${PR_URL}\n` } } }, title = 'chore(git-sync): carry 2 local main commits', subjects } = {}) {
  const w = world(t)
  if (gh !== null) w.stub('gh', gh)
  const base = w.git(w.a, 'rev-parse', 'main')
  const msgs = subjects ?? ['feat: first local', 'fix: second local']
  const commits = msgs.map((msg, i) => ({ sha: w.commit(w.a, { file: `local-${i}.txt`, content: `${i}\n`, msg }), subject: msg }))
  const tip = commits.at(-1).sha
  const action = { kind: 'carry-trunk', target: CARRY, expectTip: tip, title, commits }
  return { w, base, tip, action, commits }
}
const ghCalls = (w) => w.calls().filter((c) => c.name === 'gh')

test('B4.1 carry-trunk pushes the carry branch, moves the trunk back to origin/main and opens the PR', (t) => {
  const { w, base, tip, action, commits } = carryWorld(t)
  const json = applied(w, [action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'done', 'carried']])
  const res = byTarget(json, 'carry-trunk', CARRY)
  assert.equal(res.pr, PR_URL)
  assert.equal(res.tip, tip)
  assert.equal(res.detail, undefined)
  assert.equal(originTip(w, CARRY), tip)
  assert.equal(localTip(w, CARRY), tip)
  assert.equal(localTip(w, 'main'), base)
  assert.equal(localTip(w, 'main'), tipOf(w, w.a, 'refs/remotes/origin/main'))
  assert.equal(originTip(w, 'main'), base)
  assert.equal(w.git(w.a, 'symbolic-ref', 'HEAD'), 'refs/heads/main')
  // The carry branch tracks origin, like any pushed branch (`-u`).
  assert.equal(w.git(w.a, 'config', `branch.${CARRY}.merge`), `refs/heads/${CARRY}`)
  const gh = ghCalls(w)
  assert.equal(gh.length, 1)
  const { argv } = gh[0]
  assert.deepEqual(argv.slice(0, 2), ['pr', 'create'])
  for (const [flag, value] of [['--base', 'main'], ['--head', CARRY], ['--title', action.title]]) assert.equal(argv[argv.indexOf(flag) + 1], value)
  const body = argv[argv.indexOf('--body') + 1]
  assert.equal(
    body,
    'Opened by /git-sync: main only accepts pull requests here, so these local commits moved to this branch. Retitle before merging if they ' +
      'deserve a release.\n\n' +
      commits.map((c) => `- ${c.sha.slice(0, 7)} ${c.subject}`).join('\n'),
  )
  // A carry is not a deletion: nothing is written to deleted.log.
  assert.deepEqual(logLines(w), [])
})

test('B4.2 a commit on the trunk after the plan skips the carry as trunk-moved, with nothing pushed or moved', (t) => {
  const { w, action } = carryWorld(t)
  const later = w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later' })
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'trunk-moved']])
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), later)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.3 HEAD on another branch skips the carry, and that branch is never rewound (Review Focus 3)', (t) => {
  const { w, tip, action } = carryWorld(t)
  w.git(w.a, 'checkout', '-b', 'feature')
  const feature = w.commit(w.a, { file: 'feature.txt', content: 'f\n', msg: 'feature work' })
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'not-on-trunk']])
  assert.equal(localTip(w, 'feature'), feature)
  assert.equal(localTip(w, 'main'), tip)
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, CARRY), '')

  // A detached HEAD at the trunk's very tip is not "on the trunk" either: `reset --keep` there would move HEAD, not `main`.
  w.git(w.a, 'checkout', '--detach', tip)
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'not-on-trunk']])
  assert.equal(localTip(w, 'main'), tip)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.4 a carry branch name already taken, locally or only on origin, skips the carry', (t) => {
  const { w, tip, action } = carryWorld(t)
  w.git(w.a, 'branch', CARRY, 'origin/main')
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'branch-exists']])
  w.git(w.a, 'branch', '-D', CARRY)

  theirBranch(w, CARRY)
  const theirs = originTip(w, CARRY)
  w.git(w.a, 'fetch', 'origin')
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'branch-exists']])
  assert.equal(originTip(w, CARRY), theirs)
  assert.equal(localTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), tip)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.5 a trunk that no longer descends from origin/main skips the carry', (t) => {
  const { w, tip, action } = carryWorld(t)
  w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'their trunk work' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'fetch', 'origin')
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'trunk-diverged']])
  assert.equal(localTip(w, 'main'), tip)
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, CARRY), '')
  assert.deepEqual(ghCalls(w), [])
})

test('B4.6 a refused push leaves no carry branch and the trunk untouched (Review Focus 4)', (t) => {
  const { w, tip, action } = carryWorld(t)
  originHook(w, 'pre-receive', ['echo "refused by test hook" >&2', 'exit 1'])
  const json = applied(w, [action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'failed', 'push-failed']])
  assert.match(byTarget(json, 'carry-trunk', CARRY).detail, /refused by test hook/)
  assert.equal(localTip(w, CARRY), '')
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), tip)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.7 a reset --keep that would lose an uncommitted edit fails after the push, leaving the commits on both', (t) => {
  const { w, tip, action } = carryWorld(t)
  fs.writeFileSync(path.join(w.a, 'local-0.txt'), 'edited, not committed\n')
  const json = applied(w, [action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'failed', 'reset-failed']])
  assert.ok(byTarget(json, 'carry-trunk', CARRY).detail)
  assert.equal(originTip(w, CARRY), tip)
  assert.equal(localTip(w, 'main'), tip)
  assert.equal(fs.readFileSync(path.join(w.a, 'local-0.txt'), 'utf8'), 'edited, not committed\n')
  assert.deepEqual(ghCalls(w), [])
})

// Runs `lines` in a's clone while the engine waits for its carry push. `post-receive`, since `pre-receive` runs in git's quarantine; the repository
// variables git sets for a hook go first, or `git -C` would still act on origin.
function duringCarryPush(w, lines) {
  originHook(w, 'post-receive', ['unset $(git rev-parse --local-env-vars)', `cd '${w.a}' || exit 1`, ...lines])
}

test('B4.7b a commit that lands on the trunk during the carry push stops the reset, and is kept', (t) => {
  const { w, tip, action } = carryWorld(t)
  duringCarryPush(w, ['echo late > late.txt', 'git add late.txt', 'git commit -q -m late'])
  const json = applied(w, [action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'failed', 'reset-failed']])
  assert.equal(byTarget(json, 'carry-trunk', CARRY).detail, 'trunk-moved while the carry branch was pushed; the trunk was not reset')
  assert.notEqual(localTip(w, 'main'), tip)
  assert.equal(w.git(w.a, 'rev-parse', 'main^'), tip)
  assert.ok(fs.existsSync(path.join(w.a, 'late.txt')))
  assert.equal(originTip(w, CARRY), tip)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.7c HEAD leaving the trunk during the carry push stops the reset, and neither branch is rewound', (t) => {
  const { w, tip, action } = carryWorld(t)
  duringCarryPush(w, ['git checkout -q -b other'])
  const json = applied(w, [action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'failed', 'reset-failed']])
  assert.equal(byTarget(json, 'carry-trunk', CARRY).detail, 'not-on-trunk while the carry branch was pushed; the trunk was not reset')
  assert.equal(localTip(w, 'main'), tip)
  assert.equal(localTip(w, 'other'), tip)
  assert.deepEqual(ghCalls(w), [])
})

test('B4.8 gh pr create failing, or gh missing, still carries: the branch is on origin and the trunk reset (Review Focus 5)', (t) => {
  const failing = carryWorld(t, { gh: { byArgs: { 'pr create': { exit: 1, stderr: 'GraphQL error: no\nsecond line\n' } } } })
  const json = applied(failing.w, [failing.action])
  assert.deepEqual(outcomes(json), [['carry-trunk', 'done', 'carried']])
  const res = byTarget(json, 'carry-trunk', CARRY)
  assert.equal(res.pr, null)
  assert.equal(res.tip, failing.tip)
  assert.equal(res.detail, 'gh pr create failed: GraphQL error: no')
  assert.ok(res.detail.startsWith('gh pr create failed: GraphQL error'))
  assert.equal(originTip(failing.w, CARRY), failing.tip)
  assert.equal(localTip(failing.w, 'main'), failing.base)

  const absent = carryWorld(t, { gh: null })
  const json2 = applied(absent.w, [absent.action])
  assert.deepEqual(outcomes(json2), [['carry-trunk', 'done', 'carried']])
  const res2 = byTarget(json2, 'carry-trunk', CARRY)
  assert.equal(res2.pr, null)
  assert.equal(res2.tip, absent.tip)
  assert.equal(res2.detail, 'gh absent')
  assert.equal(originTip(absent.w, CARRY), absent.tip)
  assert.equal(localTip(absent.w, 'main'), absent.base)
})

test('B4.9 a title and subjects full of shell syntax reach gh verbatim as argv, and nothing runs', (t) => {
  const title = 'feat: $(touch pwned) `touch pwned2`; touch pwned3'
  const subject = 'fix: quote `touch pwned4` and $(touch pwned5)'
  const { w, action } = carryWorld(t, { title, subjects: [subject] })
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'done', 'carried']])
  const [call] = ghCalls(w)
  assert.equal(call.argv[call.argv.indexOf('--title') + 1], title)
  assert.ok(call.argv[call.argv.indexOf('--body') + 1].endsWith(`\n\n- ${action.commits[0].sha.slice(0, 7)} ${subject}`))
  for (const dir of [w.root, w.a, process.cwd()]) {
    for (const n of ['pwned', 'pwned2', 'pwned3', 'pwned4', 'pwned5']) assert.equal(fs.existsSync(path.join(dir, n)), false, `${n} in ${dir}`)
  }
})

test('B4.10 a downgraded repo never pushes a carry branch', (t) => {
  const { w, tip, action } = carryWorld(t)
  w.git(w.a, 'config', 'git-sync.push', 'false')
  assert.deepEqual(outcomes(applied(w, [action])), [['carry-trunk', 'skipped', 'downgraded']])
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), tip)
})

// #942, R55: one timeout ends the network part of the run. Each hung push may take the whole network timeout, so a plan with many of them took an hour.
test('T11.23 network-timeout: after one remote deletion that timed out no other network action starts, and a local one still runs', (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  const names = ['r1', 'r2', 'r3', 'r4']
  const tips = Object.fromEntries(names.map((name) => [name, branch(w, name, { push: true })]))
  const old = branch(w, 'old')
  const stalled = w.stallPush()

  const json = applied(w, [...names.map((name) => ({ kind: 'delete-remote', target: name, expectTip: tips[name], basis: 'picked' })),
    { kind: 'delete-local', target: 'old', expectTip: old, basis: 'picked' }], { ...stalled.env, ...stalled.short })
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'failed', 'rejected'],
    ['delete-remote', 'skipped', 'network-timeout'],
    ['delete-remote', 'skipped', 'network-timeout'],
    ['delete-remote', 'skipped', 'network-timeout'],
    ['delete-local', 'done', null],
  ])
  assert.match(json.results[0].detail, /timed out after 1000 ms/)
  assert.equal(stalled.pids().length, 1)
  assert.equal(localTip(w, 'old'), '')
  for (const name of names) assert.equal(originTip(w, name), tips[name])
})

test('T11.24 network-timeout: a push-branch and the carry are skipped too, with no carry branch left and the trunk where it was', (t) => {
  const { w, tip, action } = carryWorld(t)
  w.git(w.a, 'branch', 'p1', 'origin/main')
  w.git(w.a, 'branch', 'p2', 'origin/main')
  const at = localTip(w, 'p1')
  const stalled = w.stallPush()

  const json = applied(w, [action, ...['p1', 'p2'].map((target) => ({ kind: 'push-branch', target, expectTip: at }))], { ...stalled.env, ...stalled.short })
  assert.deepEqual(outcomes(json), [
    ['push-branch', 'failed', 'rejected'],
    ['push-branch', 'skipped', 'network-timeout'],
    ['carry-trunk', 'skipped', 'network-timeout'],
  ])
  assert.equal(stalled.pids().length, 1)
  assert.equal(localTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), tip)
})

test('T11.25 a push that is refused, not timed out, does not stop the next one', (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  const tips = ['r1', 'r2'].map((name) => [name, branch(w, name, { push: true })])
  originHook(w, 'pre-receive', ['echo "refused by test hook" >&2', 'exit 1'])
  const json = applied(w, tips.map(([target, expectTip]) => ({ kind: 'delete-remote', target, expectTip, basis: 'picked' })))
  assert.deepEqual(outcomes(json), [
    ['delete-remote', 'failed', 'rejected'],
    ['delete-remote', 'failed', 'rejected'],
  ])
})

test('T11.26 killed apply: a kill during the second action leaves the first one in a partial apply.json, and report prints it', async (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  const old = branch(w, 'old', { push: true })
  const gone = path.join(w.root, 'wt gone')
  w.git(w.a, 'worktree', 'add', '--detach', gone, 'main')
  surveyOf(w)
  const file = path.join(w.root, 'hand plan.json')
  fs.writeFileSync(file, JSON.stringify({ actions: [
    { kind: 'remove-worktree', target: realWt(w, 'gone'), expectTip: localTip(w, 'main'), force: false, expectDirty: 0 },
    { kind: 'delete-remote', target: 'old', expectTip: old, basis: 'picked' },
  ] }))
  const stalled = w.stallPush()
  const engine = w.start(w.a, ['apply', '--plan', file], stalled.env)
  t.after(() => {
    for (const pid of [engine.pid, ...stalled.pids()]) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  })
  assert.ok(await until(() => stalled.pids().length === 1, 20_000), 'the push never started')
  process.kill(-engine.pid, 'SIGKILL')
  assert.ok(await until(() => !isAlive(stalled.pids()[0]), 5000))

  const state = applyStateOf(w)
  assert.equal(state.partial, true)
  assert.deepEqual(outcomes(state), [['remove-worktree', 'done', null]])
  const { markdown } = w.cli(w.a, ['report']).json
  assert.ok(markdown.includes(`- ${realWt(w, 'gone')}: removed`), markdown)
  assert.match(markdown, /## Warnings\n(.*\n)*apply stopped early/)
})

test('T11.27 an apply that finishes leaves no partial mark and no early-stop warning', (t) => {
  const w = world(t)
  const old = branch(w, 'old')
  const json = applied(w, [{ kind: 'delete-local', target: 'old', expectTip: old, basis: 'picked' }])
  assert.deepEqual(applyStateOf(w), json)
  assert.equal('partial' in json, false)
  assert.deepEqual(json.warnings, [])
})

// #942: `tip-moved` meant a branch in two steps and the trunk in a third, and the report glossed all three as the trunk. The reasons a step can return are the
// REASON_TEXT keys that its function, or any engine function it calls, spells as a literal.
test('T11.28 guard: carry-trunk never shares tip-moved with a branch action', () => {
  const source = fs.readFileSync(new URL('../tools/git-sync.mjs', import.meta.url), 'utf8')
  const bodies = new Map([...source.matchAll(/^(?:export )?function (\w+)\([\s\S]*?^}$/gm)].map((m) => [m[1], m[0].replace(/^\s*\/\/.*$/gm, '')]))
  const table = (name) => source.match(new RegExp(`^const ${name} = \\{\\n([\\s\\S]*?)^\\}`, 'm'))[1].replace(/^\s*\/\/.*$/gm, '')
  const known = new Set([...table('REASON_TEXT').matchAll(/^\s*'?([\w-]+)'?:/gm)].map((m) => m[1]))
  const reasonsOf = (entry, seen = new Set()) => {
    if (seen.has(entry)) return new Set()
    seen.add(entry)
    const body = bodies.get(entry)
    const own = [...body.matchAll(/'([\w-]+)'/g)].map((m) => m[1]).filter((word) => known.has(word))
    const called = [...body.matchAll(/\b(\w+)\(/g)].map((m) => m[1]).filter((name) => bodies.has(name))
    return new Set([...own, ...called.flatMap((name) => [...reasonsOf(name, seen)])])
  }
  const steps = Object.fromEntries([...table('APPLY_STEPS').matchAll(/^\s*'([\w-]+)': (?:\(.*?\) => )?(\w+)/gm)].map((m) => [m[1], reasonsOf(m[2])]))

  assert.equal(Object.keys(steps).length, 7, 'fixture: the guard has to see every step')
  for (const kind of ['push-branch', 'delete-local']) assert.ok(steps[kind].has('tip-moved'), `fixture: ${kind} returns tip-moved`)
  assert.ok(steps['carry-trunk'].has('not-on-trunk'), 'fixture: the guard has to see a reason carry-trunk takes from a helper')
  assert.equal(steps['carry-trunk'].has('tip-moved'), false, 'tip-moved is about a branch; a trunk that moved is trunk-moved')
})

// #1003, R63: `sq` with three files, squash-merged, each file edited elsewhere on the trunk since, then pushed. A worktree and origin hold it too.
function squashedEverywhere(t) {
  const w = world(t)
  w.rules([])
  const files = ['s1.txt', 's2.txt', 's3.txt']
  const text = (edits) => Array.from({ length: 20 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'
  const commitAll = (edits, msg) => {
    for (const file of files) fs.writeFileSync(path.join(w.a, file), text(edits))
    w.git(w.a, 'add', '-A')
    w.git(w.a, 'commit', '-m', msg)
  }
  commitAll({}, 'base')
  w.git(w.a, 'checkout', '-b', 'sq')
  commitAll({ 4: 'feat' }, 'feat')
  w.git(w.a, 'push', '-u', 'origin', 'sq')
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated' })
  const without = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'merge', '--squash', 'sq')
  w.git(w.a, 'commit', '-m', 'squash sq')
  commitAll({ 4: 'feat', 18: 'trunk' }, 'later work')
  w.git(w.a, 'push', 'origin', 'main')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt sq'), 'sq')
  surveyOf(w)
  assert.deepEqual(planCli(w, { merged: 'all' }).map((a) => a.kind), ['remove-worktree', 'delete-remote', 'delete-local'])
  return { w, without }
}

test('T11.30 one merge proof serves the worktree, the remote copy and the local branch of one tip (R63)', (t) => {
  const { w } = squashedEverywhere(t)
  const launches = w.logGit()
  assert.deepEqual(outcomes(applied(w)), [['remove-worktree', 'done', null], ['delete-remote', 'done', null], ['delete-local', 'done', null]])
  assert.equal(launches('merge-file'), 3, 'one per file, not one per file and action')
})

test('T11.31 a trunk on origin that moves between two actions is proven again: the local branch is kept when the change is gone from it (R16, R63)', (t) => {
  const { w, without } = squashedEverywhere(t)
  // The remote deletion's own push moves this clone's `origin/main` to a commit without the change, as another session's fetch could.
  originHook(w, 'post-receive', ['unset GIT_DIR GIT_QUARANTINE_PATH', `git -C '${w.a}' update-ref refs/remotes/origin/main ${without}`])
  assert.deepEqual(outcomes(applied(w)), [['remove-worktree', 'done', null], ['delete-remote', 'done', null], ['delete-local', 'skipped', 'not-merged-on-origin']])
  assert.notEqual(localTip(w, 'sq'), '')
})

// #1002, R69: the engine's pushes run no hook, and Git LFS uploads its objects from the `pre-push` one, so the engine calls it itself. `git-lfs` is a stub.
const LFS_ATTRIBUTES = '*.bin filter=lfs diff=lfs merge=lfs -text\n'
const ZEROS = '0'.repeat(40)
// A branch off main that tracks files with LFS, by an attributes file at `file`.
function lfsBranch(w, name, file = '.gitattributes') {
  w.git(w.a, 'checkout', '-b', name)
  const tip = w.commit(w.a, { file, content: LFS_ATTRIBUTES, msg: `track lfs on ${name}` })
  w.git(w.a, 'checkout', 'main')
  return tip
}
const pushAction = (target, expectTip) => ({ kind: 'push-branch', target, expectTip })

test('T11.37 LFS uploaded: push-branch hands git-lfs the ref line first, zeros for a new branch and origin\'s tip for a known one', (t) => {
  const w = world(t)
  const lfsCalls = w.stubLfs()
  const first = lfsBranch(w, 'feat')
  assert.deepEqual(outcomes(applied(w, [pushAction('feat', first)])), [['push-branch', 'done', null]])
  w.git(w.a, 'checkout', 'feat')
  const second = w.commit(w.a, { file: 'more.txt', content: 'more\n', msg: 'more' })
  assert.deepEqual(outcomes(applied(w, [pushAction('feat', second)])), [['push-branch', 'done', null]])

  const calls = lfsCalls()
  assert.deepEqual(calls.map((c) => c.argv), [['pre-push', 'origin'], ['pre-push', 'origin']])
  assert.deepEqual(calls.map((c) => c.stdin), [
    `refs/heads/feat ${first} refs/heads/feat ${ZEROS}\n`,
    `refs/heads/feat ${second} refs/heads/feat ${first}\n`,
  ])
  const onOrigin = calls.map((c) => c.origin.filter((line) => line.startsWith('refs/heads/feat ')))
  assert.deepEqual(onOrigin, [[], [`refs/heads/feat ${first}`]], 'each upload ran before its push')
  assert.equal(originTip(w, 'feat'), second)
})

test('T11.38 LFS uploaded: carry-trunk sends the objects of the carry branch before it is on origin', (t) => {
  const { w, action } = carryWorld(t)
  const lfsCalls = w.stubLfs()
  const tip = w.commit(w.a, { file: '.gitattributes', content: LFS_ATTRIBUTES, msg: 'track lfs' })
  assert.deepEqual(outcomes(applied(w, [{ ...action, expectTip: tip }])), [['carry-trunk', 'done', 'carried']])
  const [call, ...more] = lfsCalls()
  assert.deepEqual(more, [])
  assert.equal(call.stdin, `refs/heads/${CARRY} ${tip} refs/heads/${CARRY} ${ZEROS}\n`)
  assert.ok(!call.origin.some((line) => line.startsWith(`refs/heads/${CARRY} `)), 'the upload ran before the push')
})

test('T11.39 not LFS: git-lfs is not called for a branch without filter=lfs or for a remote deletion, and is for one in a nested .gitattributes', (t) => {
  const w = world(t)
  w.ghKnows({}) // the copy on origin goes only when GitHub says that no open PR is based on it (R83)
  const lfsCalls = w.stubLfs()
  const plain = branch(w, 'plain')
  const gone = lfsBranch(w, 'gone')
  w.git(w.a, 'push', 'origin', 'gone')
  assert.deepEqual(outcomes(applied(w, [pushAction('plain', plain), { kind: 'delete-remote', target: 'gone', expectTip: gone, basis: 'picked' }])), [
    ['push-branch', 'done', null],
    ['delete-remote', 'done', null],
  ])
  assert.deepEqual(lfsCalls(), [])

  const nested = lfsBranch(w, 'nested', 'assets/img/.gitattributes')
  applied(w, [pushAction('nested', nested)])
  assert.equal(lfsCalls().length, 1)
})

// The objects of an earlier commit go out with the branch, whatever its tip says about LFS.
test('T11.35 LFS uploaded: a branch that dropped its .gitattributes before its tip sends its objects, and only until origin has those commits', (t) => {
  const w = world(t)
  const lfsCalls = w.stubLfs()
  lfsBranch(w, 'feat')
  w.git(w.a, 'checkout', 'feat')
  w.git(w.a, 'rm', '.gitattributes')
  w.git(w.a, 'commit', '-m', 'stop tracking lfs')
  const dropped = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')
  assert.deepEqual(outcomes(applied(w, [pushAction('feat', dropped)])), [['push-branch', 'done', null]])
  assert.deepEqual(lfsCalls().map((call) => call.stdin), [`refs/heads/feat ${dropped} refs/heads/feat ${ZEROS}\n`])

  w.git(w.a, 'checkout', '-b', 'later', 'feat')
  const later = w.commit(w.a, { file: 'later.txt', content: 'x\n', msg: 'no lfs since' })
  w.git(w.a, 'checkout', 'main')
  assert.deepEqual(outcomes(applied(w, [pushAction('later', later)])), [['push-branch', 'done', null]])
  assert.equal(lfsCalls().length, 1)
})

// What `git log` shows of a merge follows the user's `log.diffMerges`, and git skips a side branch whose ends have the same `.gitattributes`.
for (const diffMerges of ['off', 'cc', 'separate']) {
  test(`T11.40 LFS uploaded: a .gitattributes that came and went on a merged side branch, or in the merges themselves, counts under log.diffMerges=${diffMerges}`, (t) => {
    const w = world(t)
    const lfsCalls = w.stubLfs()
    fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, `[log]\n\tdiffMerges = ${diffMerges}\n`)
    const attributes = path.join(w.a, '.gitattributes')
    // Merges a new branch `side` into the current one; `change` edits what the merge commit holds.
    const merge = (side, sideCommits, change = () => {}) => {
      const into = w.git(w.a, 'branch', '--show-current')
      w.git(w.a, 'checkout', '-b', side)
      sideCommits()
      w.git(w.a, 'checkout', into)
      w.git(w.a, 'merge', '--no-ff', '--no-commit', side)
      change()
      w.git(w.a, 'add', '-A')
      w.git(w.a, 'commit', '-m', `merge ${side}`)
    }
    const plain = (file) => () => w.commit(w.a, { file, content: 'x\n', msg: file })
    const uploads = (name) => {
      const tip = w.git(w.a, 'rev-parse', name)
      const before = lfsCalls().length
      w.git(w.a, 'checkout', 'main')
      assert.deepEqual(outcomes(applied(w, [pushAction(name, tip)])), [['push-branch', 'done', null]])
      return lfsCalls().length - before
    }

    w.git(w.a, 'checkout', '-b', 'by-side')
    merge('side', () => {
      w.commit(w.a, { file: '.gitattributes', content: LFS_ATTRIBUTES, msg: 'track lfs' })
      w.git(w.a, 'rm', '.gitattributes')
      w.git(w.a, 'commit', '-m', 'stop tracking lfs')
    })
    assert.equal(uploads('by-side'), 1)

    w.git(w.a, 'checkout', '-b', 'by-merge')
    merge('one', plain('one.txt'), () => fs.writeFileSync(attributes, LFS_ATTRIBUTES))
    merge('two', plain('two.txt'), () => fs.rmSync(attributes))
    assert.equal(uploads('by-merge'), 1)
  })
}

test('T11.36 LFS uploaded: a filter set in .git/info/attributes alone counts too', (t) => {
  const w = world(t)
  const lfsCalls = w.stubLfs()
  const plain = branch(w, 'plain')
  fs.mkdirSync(path.join(w.a, '.git', 'info'), { recursive: true })
  fs.writeFileSync(path.join(w.a, '.git', 'info', 'attributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n')
  assert.deepEqual(outcomes(applied(w, [pushAction('plain', plain)])), [['push-branch', 'done', null]])
  assert.equal(lfsCalls().length, 1)
})

test('T11.32 LFS upload failed: the branch is not pushed, a carry leaves no branch and the trunk as it was, and git-lfs\'s own words are the detail', (t) => {
  const { w, action } = carryWorld(t)
  w.stubLfs({ exit: 2, stderr: 'batch response: quota exceeded\n' })
  const feat = lfsBranch(w, 'feat')
  const tip = w.commit(w.a, { file: '.gitattributes', content: LFS_ATTRIBUTES, msg: 'track lfs' })
  const json = applied(w, [pushAction('feat', feat), { ...action, expectTip: tip }])
  assert.deepEqual(outcomes(json), [
    ['push-branch', 'failed', 'rejected'],
    ['carry-trunk', 'failed', 'push-failed'],
  ])
  for (const r of json.results) assert.equal(r.detail, 'batch response: quota exceeded')
  assert.equal(originTip(w, 'feat'), '')
  assert.equal(originTip(w, CARRY), '')
  assert.equal(localTip(w, CARRY), '')
  assert.equal(localTip(w, 'main'), tip)
})

test('T11.33 LFS not installed: the branch is pushed as before', (t) => {
  const w = world(t)
  const tip = lfsBranch(w, 'feat')
  assert.deepEqual(outcomes(applied(w, [pushAction('feat', tip)])), [['push-branch', 'done', null]])
  assert.equal(originTip(w, 'feat'), tip)
})

test('T11.34 LFS timed out: an upload that hangs counts as a stalled network, so the next push is not tried (R55)', (t) => {
  const w = world(t)
  const lfsCalls = w.stubLfs({ hang: true })
  const one = lfsBranch(w, 'one')
  const two = lfsBranch(w, 'two')
  const json = applied(w, [pushAction('one', one), pushAction('two', two)], { GIT_SYNC_GIT_NET_TIMEOUT_MS: '2000' })
  assert.deepEqual(outcomes(json), [
    ['push-branch', 'failed', 'rejected'],
    ['push-branch', 'skipped', 'network-timeout'],
  ])
  assert.match(json.results[0].detail, /lfs pre-push origin: timed out after 2000 ms/)
  assert.equal(lfsCalls().length, 1)
  assert.equal(originTip(w, 'one'), '')
})
