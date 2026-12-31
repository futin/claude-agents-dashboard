// Tests for branches whose work is on the trunk although git's own proofs do not say so, and for the worktrees that may go with them (design.md §5, R71–R75):
// a merged PR of the branch's own name beats an unusual reflog, ignored leftovers are no changes, content that landed once counts after the trunk moved on, a
// PR opened from another branch proves the commits it holds, and a worktree goes only when nobody uses it. Shaped after audit-manager on 2026-12-30.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { repo, branchRecords, configOf, listWorktrees, supersededProof } from '../tools/git-sync.mjs'
import { world, until } from './world.mjs'

const DAY = { GIT_SYNC_WORKTREE_REST_SECS: '86400' }
const ALL = ['--auto-merged', '--auto-clean', '--no-questions']

function commitFiles(w, dir, files, msg) {
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    if (content === null) fs.rmSync(path.join(dir, file))
    else fs.writeFileSync(path.join(dir, file), content)
    w.git(dir, 'add', '-A', '--', file)
  }
  w.git(dir, 'commit', '-m', msg)
  return w.git(dir, 'rev-parse', 'HEAD')
}

// One commit on a's main, published.
function land(w, files, msg = 'squash: land work') {
  w.git(w.a, 'checkout', 'main')
  const sha = commitFiles(w, w.a, files, msg)
  w.git(w.a, 'push', 'origin', 'main')
  return sha
}

function cliOk(w, args, env) {
  const result = w.cli(w.a, args, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

const record = (w, name, env = {}) => branchRecords(repo(w.a, { env: { ...w.env, ...env } })).find((rec) => rec.name === name)
const treeOf = (w, name) => path.join(fs.realpathSync(w.root), name)
const pr = (number, headRefOid, extra = {}) => ({ number, state: 'MERGED', headRefOid, baseRefName: 'main', ...extra })

// survey → plan → apply with nothing answered. `env` goes to every step.
function run(w, env) {
  const survey = cliOk(w, ['survey', ...ALL], env)
  const answers = path.join(w.root, 'answers.json')
  fs.writeFileSync(answers, '{}')
  cliOk(w, ['plan', '--answers', answers], env)
  const { results } = cliOk(w, ['apply'], env)
  return { survey, results: results.map((r) => [r.kind, r.status, r.reason]) }
}

// Branch `feat/x` in the worktree `wt x`: one commit, amended, squashed onto the trunk with another file beside it. Its reflog has lost its first entry, as
// after `git reflog expire` or when a tool made the branch without one.
function oddReflog(t) {
  const w = world(t)
  const wt = treeOf(w, 'wt x')
  w.git(w.a, 'worktree', 'add', '-b', 'feat/x', wt, 'main')
  commitFiles(w, wt, [['x.txt', 'draft\n']], 'feat: x')
  fs.writeFileSync(path.join(wt, 'x.txt'), 'x\n')
  w.git(wt, 'commit', '-a', '--amend', '-m', 'feat: x')
  const tip = w.git(wt, 'rev-parse', 'HEAD')
  const log = path.join(w.a, '.git', 'logs', 'refs', 'heads', 'feat', 'x')
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').slice(1).join('\n'))
  land(w, [['x.txt', 'x\n'], ['other.txt', 'other\n']])
  return { w, wt, tip }
}

test('R71 a merged PR of its own name makes a branch started, however its reflog reads, and it goes with its worktree', (t) => {
  const { w, wt, tip } = oddReflog(t)
  w.ghKnows({ 'feat/x': [pr(7, tip)] })
  const rec = record(w, 'feat/x')
  assert.deepEqual([rec.bucket, rec.proof, rec.unstarted], ['merged', 'M4', false])
  assert.deepEqual(run(w).results, [['remove-worktree', 'done', null], ['delete-local', 'done', null]])
  assert.equal(fs.existsSync(wt), false)
})

test('R71 without that PR the same reflog still reads as unstarted, and the worktree stays', (t) => {
  const { w, wt } = oddReflog(t)
  // The same change alone, so that M2 proves the tip and no PR is needed for it.
  w.git(w.a, 'reset', '--hard', 'HEAD~1')
  w.git(w.a, 'push', '--force', 'origin', 'main')
  land(w, [['x.txt', 'x\n']])
  w.ghKnows({})
  const rec = record(w, 'feat/x')
  assert.deepEqual([rec.bucket, rec.proof, rec.unstarted, rec.empty], ['merged', 'M2', true, false])
  assert.deepEqual(run(w).results, [])
  assert.equal(fs.existsSync(wt), true)
})

test('R71 a tip that is on the trunk stays unstarted beside an old merged PR of the same name', (t) => {
  const w = world(t)
  const head = w.git(w.a, 'rev-parse', 'main')
  w.git(w.a, 'branch', 'feat/again')
  w.ghKnows({ 'feat/again': [pr(3, head)] })
  assert.equal(record(w, 'feat/again').unstarted, true)
})

test('R72 an ignored file the main tree has byte for byte, and a listed path, are no changes; any other ignored file is', (t) => {
  const w = world(t)
  land(w, [['.gitignore', 'local.json\n.scratch/\nreviews/\n.env\n']])
  const wt = treeOf(w, 'wt x')
  w.git(w.a, 'worktree', 'add', '-b', 'feat/x', wt, 'main')
  const put = (dir, file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  const dirty = () => listWorktrees(repo(w.a, { env: w.env }))[0].dirty
  put(wt, 'local.json', '{"a":1}\n')
  assert.equal(dirty(), 1)
  put(w.a, 'local.json', '{"a":2}\n')
  assert.equal(dirty(), 1, 'same size, other content')
  put(w.a, 'local.json', '{"a":1}\n')
  assert.equal(dirty(), 0)
  put(wt, '.scratch/notes.md', 'n\n')
  put(wt, 'docs/reviews/r.md', 'r\n')
  assert.equal(dirty(), 2)
  w.git(w.a, 'config', '--add', 'git-sync.disposable', '.scratch/')
  w.git(w.a, 'config', '--add', 'git-sync.disposable', './docs/reviews')
  assert.equal(dirty(), 0)
  put(wt, '.env', 'SECRET=1\n')
  assert.equal(dirty(), 1)
})

test('R72 a listed path never hides an untracked or a changed file', (t) => {
  const w = world(t)
  land(w, [['notes/kept.md', 'kept\n']])
  const wt = treeOf(w, 'wt x')
  w.git(w.a, 'worktree', 'add', '-b', 'feat/x', wt, 'main')
  w.git(w.a, 'config', 'git-sync.disposable', 'notes')
  fs.writeFileSync(path.join(wt, 'notes', 'new.md'), 'new\n')
  fs.writeFileSync(path.join(wt, 'notes', 'kept.md'), 'edited\n')
  assert.equal(listWorktrees(repo(w.a, { env: w.env }))[0].dirty, 2)
})

test('R72 an entry of git-sync.disposable that is no path inside the repo is dropped with a warning', (t) => {
  const w = world(t)
  for (const bad of ['../up', '/abs', '.', 'a/../b', '.git/x']) w.git(w.a, 'config', '--add', 'git-sync.disposable', bad)
  w.git(w.a, 'config', '--add', 'git-sync.disposable', 'good/dir/')
  const { disposable, warnings } = configOf(w.ctx(w.a))
  assert.deepEqual(disposable, ['good/dir'])
  assert.equal(warnings.length, 5)
  assert.match(warnings[0], /^git-sync\.disposable is not a path inside the repo: /)
})

// `docs/x` changes a.txt and drops gone.txt; both land in one commit with another file; then the trunk rewrites a.txt.
function movedOn(t) {
  const w = world(t)
  land(w, [['a.txt', 'one\n'], ['gone.txt', 'bye\n']], 'base')
  w.git(w.a, 'checkout', '-b', 'docs/x')
  const tip = commitFiles(w, w.a, [['a.txt', 'two\n'], ['gone.txt', null]], 'docs: x')
  const at = land(w, [['a.txt', 'two\n'], ['gone.txt', null], ['more.txt', 'more\n']], 'docs: bundle (#5)')
  land(w, [['a.txt', 'three\n']], 'docs: later')
  w.ghKnows({})
  return { w, tip, at }
}

test('R73 work that landed whole in one trunk commit is superseded after the trunk changed it again, and --auto-clean deletes it', (t) => {
  const { w, at } = movedOn(t)
  const rec = record(w, 'docs/x')
  assert.deepEqual([rec.bucket, rec.superseded], ['superseded', { files: 2, at }])
  assert.equal(rec.reason, `superseded: all 2 changed files landed on origin/main in ${at.slice(0, 8)}`)
  assert.deepEqual(run(w).results, [['delete-local', 'done', null]])
})

test('R73 a landing that a later commit reverts does not count, by its sha or by the subject GitHub uses', (t) => {
  const { w, tip, at } = movedOn(t)
  const ref = 'refs/remotes/origin/main'
  const proof = () => supersededProof(repo(w.a, { env: w.env }), tip, ref)
  land(w, [['more.txt', 'less\n']], 'Revert "docs: bundle" (#6)')
  assert.equal(proof(), null)
  w.git(w.a, 'commit', '--amend', '-m', `take it out\n\nThis reverts commit ${at}.`)
  w.git(w.a, 'push', '--force', 'origin', 'main')
  assert.equal(proof(), null)
  w.git(w.a, 'commit', '--amend', '-m', 'chore: nothing to do with it')
  w.git(w.a, 'push', '--force', 'origin', 'main')
  assert.deepEqual(proof(), { files: 2, at })
})

test('R73 files that were never on the trunk at the same time are no landing', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'docs/x')
  commitFiles(w, w.a, [['a.txt', 'a\n'], ['b.txt', 'b\n']], 'docs: x')
  land(w, [['a.txt', 'a\n']])
  land(w, [['a.txt', 'other\n'], ['b.txt', 'b\n']])
  w.ghKnows({})
  assert.deepEqual([record(w, 'docs/x').bucket, record(w, 'docs/x').superseded], ['active', null])
  land(w, [['a.txt', 'a\n']])
  land(w, [['b.txt', 'later\n']])
  assert.equal(record(w, 'docs/x').bucket, 'superseded', 'put back, both are there')
})

// `execute/9` was merged into the run branch `run/1`, whose PR was squashed onto the trunk with a conflict fix, so no proof of git's own holds.
function inRunBranch(t) {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'execute/9')
  const tip = commitFiles(w, w.a, [['nine.txt', 'nine\n']], 'fix: nine')
  w.git(w.a, 'push', '-u', 'origin', 'execute/9')
  w.git(w.a, 'checkout', '-b', 'run/1')
  const head = commitFiles(w, w.a, [['nine.txt', 'nine, after review\n']], 'fix: review')
  w.git(w.a, 'push', 'origin', 'run/1:refs/pull/8/head')
  land(w, [['nine.txt', 'nine, after review\n'], ['ten.txt', 'ten\n']], 'feat: run (#8)')
  w.git(w.a, 'branch', '-D', 'run/1')
  return { w, tip, head }
}
const tips9 = (w) => w.git(w.a, 'for-each-ref', '--format=%(refname)', 'refs/heads/execute', 'refs/remotes/origin/execute')

test('R74 a tip inside a merged PR of another branch is merged (M6), and goes on both sides', (t) => {
  const { w, tip, head } = inRunBranch(t)
  w.ghKnows({}, { commits: { [tip]: [pr(8, head)] } })
  const rec = record(w, 'execute/9')
  assert.deepEqual([rec.bucket, rec.proof, rec.local.proof, rec.remote.proof], ['merged', 'M6', 'M6', 'M6'])
  assert.equal(rec.reason, 'merged: PR #8 of another branch, which holds this tip (M6)')
  assert.deepEqual(run(w).results, [['delete-remote', 'done', null], ['delete-local', 'done', null]])
  assert.equal(tips9(w), '')
})

test('R74 a remote-only branch is proven the same way', (t) => {
  const { w, tip, head } = inRunBranch(t)
  w.git(w.a, 'branch', '-D', 'execute/9')
  w.ghKnows({}, { commits: { [tip]: [pr(8, head)] } })
  assert.deepEqual(run(w).results, [['delete-remote', 'done', null]])
  assert.equal(tips9(w), '')
})

test('R74 no proof: an open or closed PR, one into another base, a head that does not hold the tip, no answer, and an open PR of its own', (t) => {
  const { w, tip, head } = inRunBranch(t)
  const other = w.git(w.a, 'rev-parse', 'main')
  const cases = {
    open: [{}, { commits: { [tip]: [pr(8, head, { state: 'OPEN' })] } }],
    closed: [{}, { commits: { [tip]: [pr(8, head, { state: 'CLOSED' })] } }],
    'other base': [{}, { commits: { [tip]: [pr(8, head, { baseRefName: 'feat/base' })] } }],
    'other head': [{}, { commits: { [tip]: [pr(9, other)] } }],
    unknown: [{}, {}],
    failed: [{}, { commits: { [tip]: [pr(8, head)] }, commitCall: 'exit' }],
  }
  for (const [name, [prs, opts]] of Object.entries(cases)) {
    w.ghKnows(prs, opts)
    assert.deepEqual([record(w, 'execute/9').bucket, record(w, 'execute/9').proof], ['active', null], name)
  }
  w.ghKnows({ 'execute/9': [pr(10, tip, { state: 'OPEN' })] }, { commits: { [tip]: [pr(8, head)] } })
  assert.equal(record(w, 'execute/9').bucket, 'protected')
})

test('R74 apply asks again: a PR that GitHub no longer names keeps the branch', (t) => {
  const { w, tip, head } = inRunBranch(t)
  w.ghKnows({}, { commits: { [tip]: [pr(8, head)] } })
  cliOk(w, ['survey', ...ALL])
  const answers = path.join(w.root, 'answers.json')
  fs.writeFileSync(answers, '{}')
  cliOk(w, ['plan', '--answers', answers])
  w.ghKnows({})
  const { results } = cliOk(w, ['apply'])
  assert.deepEqual(results.map((r) => [r.kind, r.reason]), [['delete-remote', 'not-merged-on-origin'], ['delete-local', 'not-merged-on-origin']])
})

// A worktree somebody made and never used, `hoursAgo` hours old.
function unused(t, hoursAgo) {
  const w = world(t)
  const wt = treeOf(w, 'wt x')
  w.git(w.a, 'worktree', 'add', '-b', 'claude/x', wt, 'main')
  w.ghKnows({})
  age(w, hoursAgo)
  return { w, wt }
}
function age(w, hours) {
  const when = Date.now() / 1000 - hours * 3600
  const dir = path.join(w.a, '.git', 'worktrees')
  for (const file of fs.readdirSync(dir, { recursive: true })) fs.utimesSync(path.join(dir, file), when, when)
}

test('R75 an unused worktree goes with its branch after 24 hours, not before', (t) => {
  const { w, wt } = unused(t, 23)
  const { survey, results } = run(w, DAY)
  assert.deepEqual([survey.mergedSet, results], [[], []])
  assert.match(survey.branches[0].reason, /; its worktree was used in the last 24 hours$/)
  age(w, 25)
  assert.deepEqual(run(w, DAY).results, [['remove-worktree', 'done', null], ['delete-local', 'done', null]])
  assert.equal(fs.existsSync(wt), false)
})

test('R75 a file nobody committed, or a commit that only a reflog still names, keeps an old unused worktree', (t) => {
  const { w, wt } = unused(t, 25)
  fs.writeFileSync(path.join(wt, 'new.txt'), 'mine\n')
  assert.deepEqual(run(w, DAY).results, [])
  w.git(wt, 'add', 'new.txt')
  w.git(wt, 'commit', '-m', 'mine')
  w.git(wt, 'reset', '--hard', 'HEAD~1')
  age(w, 25)
  assert.deepEqual([record(w, 'claude/x').unstarted, record(w, 'claude/x').empty], [true, false])
  assert.deepEqual(run(w, DAY).results, [])
})

test('R75 a commit made on a detached HEAD in the worktree keeps it too', (t) => {
  const { w, wt } = unused(t, 25)
  w.git(wt, 'checkout', '--detach')
  commitFiles(w, wt, [['d.txt', 'd\n']], 'detached')
  w.git(wt, 'checkout', 'claude/x')
  assert.equal(record(w, 'claude/x').empty, false)
})

test('R75 --auto-clean and --unattended wait the 24 hours as well, and the user can still pick such a worktree', (t) => {
  const { w } = movedOn(t)
  const wt = treeOf(w, 'wt x')
  w.git(w.a, 'worktree', 'add', wt, 'docs/x')
  const s = cliOk(w, ['survey', '--auto-merged', '--auto-clean'], DAY)
  assert.deepEqual(s.auto, {})
  assert.deepEqual(s.unattended, {})
  assert.ok(s.rounds.flat().some((q) => q.id === `worktree:${wt}`))
  age(w, 25)
  assert.deepEqual(run(w, DAY).results.map(([kind, status]) => [kind, status]), [['remove-worktree', 'done'], ['delete-local', 'done']])
})

// A process whose working directory is `dir`, stopped with the test.
async function processIn(t, dir) {
  const child = spawn('/bin/sleep', ['120'], { cwd: dir, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await until(() => child.pid !== undefined, 5000)
  return child
}

test('R75 a worktree a process runs in is in no answer and no question', async (t) => {
  const { w, wt } = unused(t, 25)
  fs.mkdirSync(path.join(wt, 'node_modules', 'deep'), { recursive: true })
  await processIn(t, path.join(wt, 'node_modules', 'deep'))
  const s = cliOk(w, ['survey', '--auto-merged', '--auto-clean'], DAY)
  assert.deepEqual([s.mergedSet, s.rounds.flat(), s.unattended, s.worktrees[0].inUse], [[], [], {}, true])
  assert.match(s.branches[0].reason, /; a process runs in its worktree: sleep \(pid \d+, under a minute\)$/)
})

test('R75 apply looks again: a process that came after the survey keeps the worktree and its branch', async (t) => {
  const { w, wt } = unused(t, 25)
  cliOk(w, ['survey', ...ALL], DAY)
  const answers = path.join(w.root, 'answers.json')
  fs.writeFileSync(answers, '{}')
  assert.equal(cliOk(w, ['plan', '--answers', answers]).actions.length, 2)
  await processIn(t, wt)
  const { results } = cliOk(w, ['apply'], DAY)
  assert.deepEqual(results.map((r) => [r.kind, r.status, r.reason]), [
    ['remove-worktree', 'skipped', 'worktree-in-use'],
    ['delete-local', 'skipped', 'checked-out-in-worktree'],
  ])
  assert.equal(fs.existsSync(wt), true)
})

test('R75 a process check that gives no answer keeps every worktree', { skip: process.platform === 'linux' }, (t) => {
  const { w } = unused(t, 25)
  w.stub('lsof', { exit: 1 })
  const s = cliOk(w, ['survey', '--auto-merged', '--auto-clean'], DAY)
  assert.deepEqual([s.mergedSet, s.worktrees[0].inUse], [[], null])
  assert.match(s.branches[0].reason, /could not tell whether a process runs in its worktree$/)
})
