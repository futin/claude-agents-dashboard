// Tests for `finish <branch>`: the one-branch cleanup that is no phase of a full run. Every case runs through the CLI on a real repo. Beside the branch it is
// about, each world holds what `finish` must never touch: a second merged branch with its worktree and its copy on `origin`, a stash, the trunk, the main
// checkout, and the state files of a full run that is part-way. `settled` compares all of them after each call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { branchRecords, listWorktrees, repo } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const NAME = 'feat/x'
const DAY = { GIT_SYNC_WORKTREE_REST_SECS: '86400' }

const tipOf = (w, dir, ref) => w.git(dir, 'for-each-ref', '--format=%(objectname)', ref)
const localTip = (w, name) => tipOf(w, w.a, `refs/heads/${name}`)
const originTip = (w, name) => tipOf(w, w.origin, `refs/heads/${name}`)
const stateDir = (w) => path.join(w.a, '.git', 'git-sync')
const wtOf = (w, name) => path.join(fs.realpathSync(w.root), `wt ${name.replaceAll('/', '-')}`)
const merged = (number, headRefOid) => ({ number, state: 'MERGED', headRefOid, baseRefName: 'main', mergeCommit: { oid: headRefOid } })
const open = (number, headRefOid, baseRefName = 'main') => ({ number, state: 'OPEN', headRefOid, baseRefName, mergeCommit: null })

// A branch with one commit, pushed, and squash-merged on origin from the other machine, unless told otherwise. `a`'s own trunk is not moved, as after a merge
// on GitHub.
function landed(w, name, { worktree = true, push = true, land = true } = {}) {
  const wt = wtOf(w, name)
  if (worktree) w.git(w.a, 'worktree', 'add', '-b', name, wt, 'main')
  else w.git(w.a, 'checkout', '-b', name)
  const tip = w.commit(worktree ? wt : w.a, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}` })
  w.git(w.a, 'push', '-u', 'origin', name)
  if (!worktree) w.git(w.a, 'checkout', 'main')
  if (land) squash(w, name)
  if (!push) w.git(w.a, 'push', 'origin', '--delete', name)
  return { tip, wt }
}

function squash(w, name) {
  w.git(w.b, 'pull', '--ff-only')
  w.git(w.b, 'merge', '--squash', `origin/${name}`)
  w.git(w.b, 'commit', '-m', `squash ${name}`)
  w.git(w.b, 'push', 'origin', 'main')
}

const RUN_FILES = ['preflight.json', 'stage-scan.json', 'sync.json', 'survey.json', 'plan.json', 'verify.json', 'push-trunk.json', 'apply.json',
  'last-report.md', 'install-pending']

function setup(t) {
  const w = world(t)
  w.ghKnows({})
  landed(w, 'other')
  fs.writeFileSync(path.join(w.a, 'stashed.txt'), 'stashed\n')
  w.git(w.a, 'stash', 'push', '-u', '-m', 'kept')
  fs.mkdirSync(stateDir(w), { recursive: true })
  for (const name of RUN_FILES) fs.writeFileSync(path.join(stateDir(w), name), `{"ok":true,"partial":true,"of":"${name}"}`)
  return w
}

const incompleteFile = (w) => path.join(w.root, 'incomplete')

// Everything `finish` must leave as it is. `deleted.log` is the one file it may write.
function untouched(w) {
  const names = fs.readdirSync(stateDir(w)).filter((name) => name !== 'deleted.log').sort()
  return {
    trunk: localTip(w, 'main'),
    originTrunk: originTip(w, 'main'),
    head: fs.readFileSync(path.join(w.a, '.git', 'HEAD'), 'utf8'),
    status: w.git(w.a, 'status', '--porcelain', '--ignored'),
    stashes: w.git(w.a, 'stash', 'list', '--format=%H %gs'),
    other: [localTip(w, 'other'), originTip(w, 'other'), fs.readdirSync(wtOf(w, 'other')).sort()],
    otherRegistered: w.git(w.a, 'worktree', 'list', '--porcelain').includes(`worktree ${wtOf(w, 'other')}\n`),
    state: names.map((name) => [name, fs.readFileSync(path.join(stateDir(w), name), 'utf8')]),
    incomplete: fs.existsSync(incompleteFile(w)),
  }
}

// Runs `finish` and holds every call to what it must not touch, whatever its outcome.
function finishRaw(w, args, { env = {}, dir = w.a } = {}) {
  const before = untouched(w)
  assert.equal(before.incomplete, false)
  const result = w.cli(dir, ['finish', ...args], { ROUTINE_INCOMPLETE_FILE: incompleteFile(w), ...env })
  assert.deepEqual(untouched(w), before)
  return result
}

function finish(w, name = NAME, opts) {
  const result = finishRaw(w, [name], opts)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const { ok, cmd, ...payload } = result.json
  assert.deepEqual([ok, cmd], [true, 'finish'])
  assert.deepEqual(Object.keys(payload), ['branch', 'trunk', 'finished', 'kept', 'results', 'recovery', 'warnings'])
  assert.deepEqual([payload.branch, payload.trunk], [name, 'main'])
  return payload
}

const outcomes = (json) => json.results.map((r) => [r.kind, r.status, r.reason])
const logLines = (w) => {
  const file = path.join(stateDir(w), 'deleted.log')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t').slice(2)) : []
}
const registered = (w, wt) => w.git(w.a, 'worktree', 'list', '--porcelain').split('\n').includes(`worktree ${wt}`)

// The branch, its copy on origin and its worktree are all gone.
function assertGone(w, wt, json) {
  assert.equal(json.finished, true, JSON.stringify(json))
  assert.equal(json.kept, null)
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME)], ['', ''])
  assert.equal(fs.existsSync(wt), false)
  assert.equal(registered(w, wt), false)
}

// `finish` keeps the branch for `reason` and deletes nothing at all.
function assertKept(w, reason, { name = NAME, env } = {}) {
  const files = () => fs.readdirSync(w.root).filter((entry) => entry.startsWith('wt ')).map((entry) => [entry, fs.readdirSync(path.join(w.root, entry))])
  const refs = (dir) => w.git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/')
  const look = () => [refs(w.a), refs(w.origin), w.git(w.a, 'worktree', 'list', '--porcelain'), files()]
  const before = look()
  const json = finish(w, name, { env })
  assert.equal(json.kept?.reason, reason, JSON.stringify(json))
  assert.deepEqual([json.finished, json.results, json.recovery], [false, [], []])
  assert.deepEqual(look(), before)
  assert.deepEqual(logLines(w), [])
  return json.kept
}

test('F1 a squash-merged branch goes with its worktree and its copy on origin, and both deletions can be undone', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  w.ghKnows({ [NAME]: [merged(7, tip)] })
  const json = finish(w)
  assertGone(w, wt, json)
  assert.deepEqual(outcomes(json), [['remove-worktree', 'done', null], ['delete-remote', 'done', null], ['delete-local', 'done', null]])
  assert.deepEqual(logLines(w), [[NAME, 'remote', tip], [NAME, 'local', tip]])
  assert.deepEqual(json.recovery, [`git push origin ${tip}:refs/heads/${NAME}`, `git branch ${NAME} ${tip}`])
  assert.deepEqual(json.warnings, [])

  for (const command of json.recovery) w.git(w.a, ...command.split(' ').slice(1))
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME)], [tip, tip], 'the recovery commands work as printed')
})

test('F2 a copy on origin that is already gone is no error', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME, { push: false })
  const json = finish(w)
  assertGone(w, wt, json)
  assert.deepEqual(logLines(w), [[NAME, 'local', tip]])
  assert.deepEqual(json.recovery, [`git branch ${NAME} ${tip}`])
})

test('F3 a branch without a worktree goes', (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME, { worktree: false })
  const json = finish(w)
  assertGone(w, wt, json)
  assert.deepEqual(outcomes(json).map(([kind]) => kind), ['delete-remote', 'delete-local'])
})

test('F4 only the one branch is asked about on GitHub, and it is judged as the survey judges it', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  landed(w, 'third', { land: false })
  const third = localTip(w, 'third')
  w.git(w.a, 'pull', '--ff-only')
  w.ghKnows({ [NAME]: [merged(7, tip)] })

  const survey = w.cli(w.a, ['survey'], {}).json
  for (const name of RUN_FILES) fs.writeFileSync(path.join(stateDir(w), name), '{}')
  const r = repo(w.a, { env: w.env })
  const worktrees = listWorktrees(r, { only: NAME })
  assert.deepEqual(worktrees, survey.worktrees.filter((wt) => wt.branch === NAME))
  const records = branchRecords(r, worktrees, true, new Set(), NAME)
  assert.deepEqual(JSON.parse(JSON.stringify(records)), survey.branches.filter((rec) => rec.name === NAME))

  const before = w.calls().length
  assert.equal(finish(w).finished, true)
  const asked = w.calls().slice(before).map(({ argv }) => argv.join(' '))
  assert.ok(asked.some((call) => call.includes(NAME)), 'setup: GitHub was asked')
  for (const call of asked) for (const word of ['other', 'third', localTip(w, 'other'), third]) assert.ok(!call.includes(word), `${word} in ${call}`)
})

test('F5 a kept branch carries the sentence the survey gives for it', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  w.ghKnows({ [NAME]: [open(9, tip)] })
  const kept = assertKept(w, 'protected')
  assert.equal(kept.detail, 'open PR #9')
  assert.equal(w.cli(w.a, ['survey']).json.branches.find((rec) => rec.name === NAME).reason, kept.detail)
})

const NOT_COMMITTED = /^its worktree holds files that are in no commit, or could not be checked$/
const OPERATION = /^a git operation is in progress in its worktree$/
const GIT_HOLDS = /^git still holds it for a rebase or bisect in a worktree/
const AM_PATCH = `From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001
From: a <a@b.c>
Date: Mon, 28 Dec 2026 00:00:00 +0000
Subject: [PATCH] x

---
diff --git a/nofile.txt b/nofile.txt
index 1111111..2222222 100644
--- a/nofile.txt
+++ b/nofile.txt
@@ -1 +1 @@
-a
+b
--
2.0
`

// Leaves a rebase of the last commit unfinished in `wt`.
const stopRebase = (w, wt, ...flags) => assert.throws(() => w.git(wt, 'rebase', ...flags, '--exec', 'false', 'main'))

// Each row starts from a squash-merged branch in a clean worktree, which F1 shows would go, and changes one thing. The second entry is what
// `kept.detail` must say.
const KEPT = {
  'a commit newer than the merge': ['not-merged', /^not shown to be merged into main on origin; last commit /, (w, { wt }) => {
    w.commit(wt, { file: 'later.txt', content: 'later\n', msg: 'later' })
  }],
  "a commit on origin's copy that this clone has not fetched": ['not-merged', /^not shown to be merged into main on origin; last commit /, (w) => {
    w.git(w.b, 'checkout', '-b', NAME, `origin/${NAME}`)
    w.commit(w.b, { file: 'theirs.txt', content: 'theirs\n', msg: 'theirs' })
    w.git(w.b, 'push', 'origin', NAME)
  }],
  'an uncommitted change': ['worktree-dirty', NOT_COMMITTED, (w, { wt }) => fs.writeFileSync(path.join(wt, `${NAME}.txt`), 'changed\n')],
  'an untracked file': ['worktree-dirty', NOT_COMMITTED, (w, { wt }) => fs.writeFileSync(path.join(wt, 'new.txt'), 'new\n')],
  "an ignored .env that differs from the main checkout's": ['worktree-dirty', NOT_COMMITTED, (w, { wt }) => dotenv(w, wt, 'A=2\n')],
  'a worktree that lost its .git file but still has its files': ['worktree-dirty', NOT_COMMITTED, (w, { wt }) => fs.rmSync(path.join(wt, '.git'))],
  'a locked worktree': ['worktree-locked', /^its worktree is locked$/, (w, { wt }) => w.git(w.a, 'worktree', 'lock', wt)],
  'a rebase in progress in the worktree': ['protected', /^mid-rebase in a worktree$/, (w, { wt }) => stopRebase(w, wt)],
  'a rebase in progress in a worktree whose directory was deleted by hand': ['protected', GIT_HOLDS, (w, { wt }) => {
    stopRebase(w, wt)
    fs.rmSync(wt, { recursive: true })
  }],
  "a rebase of another branch's worktree that will move this one too": ['protected', GIT_HOLDS, (w, { tip }) => {
    const next = wtOf(w, 'next')
    w.git(w.a, 'worktree', 'add', '-b', 'next', next, tip)
    w.commit(next, { file: 'next.txt', content: 'next\n', msg: 'next' })
    w.git(w.a, 'worktree', 'remove', wtOf(w, NAME))
    stopRebase(w, next, '--update-refs', '--force-rebase')
  }],
  'an am stopped with a clean status': ['protected', OPERATION, (w, { wt }) => {
    const patch = path.join(w.root, 'x.patch')
    fs.writeFileSync(patch, AM_PATCH)
    assert.throws(() => w.git(wt, 'am', patch))
    assert.equal(w.git(wt, 'status', '--porcelain'), '', 'setup: the status is clean')
  }],
  'a cherry-pick of two commits stopped on an empty one': ['protected', OPERATION, (w, { wt }) => {
    w.git(w.a, 'checkout', '-b', 'source', NAME)
    w.commit(w.a, { file: 'second.txt', content: 'second\n', msg: 'second' })
    w.git(w.a, 'checkout', 'main')
    assert.throws(() => w.git(wt, 'cherry-pick', NAME, 'source'))
    assert.equal(w.git(wt, 'status', '--porcelain'), '', 'setup: the status is clean')
  }],
  'an open PR on it': ['protected', /^open PR #9$/, (w, { tip }) => w.ghKnows({ [NAME]: [open(9, tip)] })],
  'an open PR based on it': ['protected', /^open PR #9 uses it as its base$/, (w, { tip }) => {
    w.ghKnows({ [NAME]: [merged(7, tip)], next: [open(9, tip, NAME)] })
  }],
}

function dotenv(w, wt, content) {
  fs.appendFileSync(path.join(w.a, '.git', 'info', 'exclude'), '.env\n')
  fs.writeFileSync(path.join(w.a, '.env'), 'A=1\n')
  fs.writeFileSync(path.join(wt, '.env'), content)
}

for (const [what, [reason, detail, change]] of Object.entries(KEPT)) {
  test(`F6 kept as ${reason}: ${what}`, (t) => {
    const w = setup(t)
    change(w, landed(w, NAME))
    assert.match(assertKept(w, reason).detail, detail)
  })
}

test('F7 kept as not-merged: work that never landed, and work that is only on a trunk nobody pushed', (t) => {
  const w = setup(t)
  landed(w, NAME, { land: false })
  assertKept(w, 'not-merged')
  w.git(w.a, 'merge', '--ff-only', NAME)
  assertKept(w, 'not-merged')
})

test('F8 kept as protected: checked out in the main checkout, and the trunk itself', (t) => {
  const w = setup(t)
  landed(w, NAME, { worktree: false })
  w.git(w.a, 'checkout', NAME)
  assert.equal(assertKept(w, 'protected').detail, 'checked out in the main tree')
  assert.equal(assertKept(w, 'protected', { name: 'main' }).detail, 'main is the trunk')
})

test('F9 kept as worktree-in-use, naming the process', async (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME)
  const child = spawn('/bin/sleep', ['120'], { cwd: wt, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'spawn')
  assert.match(assertKept(w, 'worktree-in-use').detail, new RegExp(`^a process runs in its worktree: sleep \\(pid ${child.pid}`))
})

test('F10 a branch without work of its own is kept while a reflog names a commit found nowhere else, and goes without one', (t) => {
  const w = setup(t)
  const wt = wtOf(w, NAME)
  w.git(w.a, 'worktree', 'add', '-b', NAME, wt, 'main')
  w.commit(wt, { file: 'lost.txt', content: 'lost\n', msg: 'lost' })
  w.git(wt, 'reset', '--hard', 'HEAD~1')
  assert.equal(assertKept(w, 'may-hold-commits').detail, 'the branch or its worktree may hold a commit found nowhere else')

  w.git(w.a, 'worktree', 'remove', wt)
  w.git(w.a, 'branch', '-D', NAME)
  w.git(w.a, 'worktree', 'add', '-b', NAME, wt, 'main')
  assertGone(w, wt, finish(w))
})

test('F11 kept as no-such-branch: no copy anywhere, and one that is only on origin, which stays', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME, { worktree: false })
  w.git(w.a, 'branch', '-D', NAME)
  assert.equal(assertKept(w, 'no-such-branch').detail, 'there is no local branch of that name')
  assert.equal(originTip(w, NAME), tip)
  assertKept(w, 'no-such-branch', { name: 'never/was' })
})

test('F12 ignored files that are no loss do not keep the worktree: node_modules, and an .env the main checkout has as well', (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME)
  fs.mkdirSync(path.join(wt, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'node_modules', 'dep', 'index.js'), '1\n')
  dotenv(w, wt, 'A=1\n')
  assertGone(w, wt, finish(w))
})

test('F13 a worktree used a minute ago goes, though a full run would ask about it', (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME)
  w.git(w.a, 'pull', '--ff-only')
  assert.ok(!w.cli(w.a, ['survey'], DAY).json.mergedSet.includes(NAME), 'setup: the worktree counts as used')
  assertGone(w, wt, finish(w, NAME, { env: DAY }))
})

test('F14 every worktree of the branch goes', (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME)
  const second = wtOf(w, 'second')
  w.git(w.a, 'worktree', 'add', '-f', second, NAME)
  const json = finish(w)
  assertGone(w, wt, json)
  assert.equal(fs.existsSync(second), false)
  assert.deepEqual(outcomes(json).map(([kind]) => kind), ['remove-worktree', 'remove-worktree', 'delete-remote', 'delete-local'])
})

test("F15 the registration of a worktree deleted by hand goes, and another branch's stays", (t) => {
  const w = setup(t)
  const { wt } = landed(w, NAME)
  const third = landed(w, 'third')
  for (const dir of [wt, third.wt]) fs.rmSync(dir, { recursive: true })
  const json = finish(w)
  assertGone(w, wt, json)
  assert.deepEqual(outcomes(json)[0], ['remove-worktree', 'done', null])
  assert.equal(registered(w, third.wt), true)
  assert.equal(localTip(w, 'third'), third.tip)
})

test('F16 when the worktree cannot be removed, neither copy of the branch is deleted', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  w.hookGit('remove', { before: 'echo planted >&2; exit 1' })
  const json = finish(w)
  assert.deepEqual(outcomes(json), [['remove-worktree', 'failed', 'git-failed']])
  assert.deepEqual([json.finished, json.kept, json.recovery], [false, { reason: 'git-failed', detail: 'planted' }, []])
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME), fs.existsSync(wt)], [tip, tip, true])
  assert.deepEqual(logLines(w), [])
})

test('F17 a copy on origin that could not be deleted is not called finished', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  w.hookGit('push', { before: 'echo planted >&2; exit 1' })
  const json = finish(w)
  assert.deepEqual([json.finished, json.kept], [false, { reason: 'rejected', detail: 'planted' }])
  assert.deepEqual(json.recovery, [`git branch ${NAME} ${tip}`])
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME)], ['', tip])
})

test('F18 a repo that may not touch its remote loses the local branch only', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  w.git(w.a, 'config', 'git-sync.push', 'false')
  const json = finish(w)
  assert.equal(json.finished, true, JSON.stringify(json))
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME), fs.existsSync(wt)], ['', tip, false])
})

test('F19 a linked worktree and a failed fetch are stops that change nothing', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  const refs = w.git(w.a, 'for-each-ref')
  const stopped = (result, stop) => {
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.deepEqual([result.json.ok, result.json.cmd, result.json.stop], [false, 'finish', stop])
    assert.equal(w.git(w.a, 'for-each-ref'), refs)
    assert.deepEqual([originTip(w, NAME), fs.existsSync(wt)], [tip, true])
    return result.json.detail
  }
  stopped(finishRaw(w, [NAME], { dir: wt }), 'linked-worktree')
  w.failGit('fetch --prune origin')
  assert.match(stopped(finishRaw(w, [NAME]), 'fetch-failed').stderr, /planted failure/)
})

test('F20 a crash leaves no state behind', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  w.failGit('worktree list --porcelain')
  const result = finishRaw(w, [NAME])
  assert.deepEqual([result.status, result.stdout], [1, ''])
  assert.match(result.stderr, /planted failure/)
  assert.equal(localTip(w, NAME), tip)
})

test('F21 it creates no state in a repo that had none, and report never reads a finish.json', (t) => {
  const w = world(t)
  w.ghKnows({})
  landed(w, NAME, { land: false })
  assert.equal(w.cli(w.a, ['finish', NAME]).json.kept.reason, 'not-merged')
  assert.equal(fs.existsSync(stateDir(w)), false)

  fs.mkdirSync(stateDir(w))
  fs.writeFileSync(path.join(stateDir(w), 'finish.json'), JSON.stringify({ ok: false, cmd: 'finish', stop: 'fetch-failed', detail: {} }))
  const report = w.cli(w.a, ['report'])
  assert.equal(report.status, 0, report.stderr)
  assert.ok(!report.json.markdown.includes('finish'), report.json.markdown)
})

test('F22 it takes exactly one branch and no flag of another subcommand', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  for (const args of [[], [NAME, 'other'], [NAME, '--plan', 'x'], [NAME, '--force'], ['--force'], [''], [NAME, '--unattended'], [NAME, '--source', 'github']]) {
    const result = finishRaw(w, args)
    assert.deepEqual([result.status, result.stdout], [1, ''], args.join(' '))
    assert.match(result.stderr, /^Usage: /)
    assert.doesNotMatch(result.stderr, /unknown command/)
  }
  assert.equal(localTip(w, NAME), tip)
})

// Runs `command` just before `finish` lists the worktrees for the second time, which is when the first removal looks again at what was judged.
function onSecondLook(w, command) {
  const seen = path.join(w.root, 'seen')
  w.hookGit('worktree list', { before: `if [ -e '${seen}' ]; then ${command}; else : > '${seen}'; fi` })
}

test('F23 an operation that starts in the worktree after it was judged stops the removal', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  const sequencer = path.join(w.git(wt, 'rev-parse', '--absolute-git-dir'), 'sequencer')
  onSecondLook(w, `/bin/mkdir -p '${sequencer}'`)
  const json = finish(w)
  assert.ok(fs.existsSync(sequencer), 'setup: the operation started')
  assert.deepEqual(outcomes(json), [['remove-worktree', 'skipped', 'in-progress']])
  assert.deepEqual([json.finished, json.kept], [false, { reason: 'in-progress', detail: 'a git operation is in progress in its worktree' }])
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME), fs.existsSync(wt)], [tip, tip, true])
})

test('F24 a worktree that went to another branch at the same commit after it was judged stays', (t) => {
  const w = setup(t)
  const { tip, wt } = landed(w, NAME)
  onSecondLook(w, `git -C '${wt}' switch -q -c newer 2>/dev/null`)
  const json = finish(w)
  assert.equal(localTip(w, 'newer'), tip, 'setup: the worktree was switched')
  assert.deepEqual(outcomes(json), [['remove-worktree', 'skipped', 'head-moved']])
  assert.deepEqual([json.finished, json.kept], [false, { reason: 'head-moved', detail: 'its worktree moved to another commit or branch in the meantime' }])
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME), fs.existsSync(wt)], [tip, tip, true])
})

test('F25 a local branch that moves during the call keeps its copy on origin as well', (t) => {
  const w = setup(t)
  const { tip } = landed(w, NAME)
  const next = w.git(w.a, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'later')
  w.hookGit('remove', { after: `git -C '${w.a}' update-ref refs/heads/${NAME} ${next}` })
  const json = finish(w)
  assert.deepEqual(outcomes(json), [['remove-worktree', 'done', null], ['delete-remote', 'skipped', 'tip-moved'], ['delete-local', 'skipped', 'tip-moved']])
  assert.deepEqual([json.finished, json.kept], [false, { reason: 'tip-moved', detail: 'the branch moved to another commit in the meantime' }])
  assert.deepEqual([localTip(w, NAME), originTip(w, NAME)], [next, tip])
  assert.deepEqual([json.recovery, logLines(w)], [[], []])
})
