// Tests for the decision round and the plan (design.md §7, §10.9): `rounds` turns a survey into AskUserQuestion-sized calls, and `buildPlan` turns
// the answers back into the ordered action list `apply` executes. The worlds are real git histories surveyed through the CLI, so the questions and
// the plan are built from exactly the payload SKILL.md sees; answer validation is exercised in-process against that same payload.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildPlan, rounds, Stop } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

// Same shape as survey.test.mjs's helper: a new branch off `main` with one commit, optionally pushed with an upstream, then back to `main`.
function branch(w, name, { daysAgo, push = false, dir = w.a } = {}) {
  w.git(dir, 'checkout', '-b', name)
  const tip = w.commit(dir, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  if (push) w.git(dir, 'push', '-u', 'origin', name)
  w.git(dir, 'checkout', 'main')
  return tip
}

// The real wait of R75, which `world` turns off: with it, a worktree the test has just made is one somebody may still be using.
const REST = { GIT_SYNC_WORKTREE_REST_SECS: '86400' }
function surveyOf(w, env) {
  const result = w.cli(w.a, ['survey'], env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

// Runs `plan` through the CLI with `answers` written to a file under the world root (whose path holds a space).
function planCli(w, answers) {
  const file = path.join(w.root, 'answers.json')
  fs.writeFileSync(file, JSON.stringify(answers))
  return w.cli(w.a, ['plan', '--answers', file])
}

const questions = (s) => s.rounds.flat()
const byId = (s, id) => questions(s).find((q) => q.id === id)
const badAnswers = (err) => err instanceof Stop && err.stop === 'bad-answers'
const realWt = (w, name) => path.join(fs.realpathSync(w.root), `wt ${name}`)

// T7.1's world: one of each bucket, `open-pr` protected by an open PR the gh stub reports.
function t71World(t) {
  const w = world(t)
  branch(w, 'done-ff', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'done-ff')
  branch(w, 'wip', { push: true, daysAgo: 1 })
  branch(w, 'old', { push: true, daysAgo: 31 })
  branch(w, 'young', { push: true, daysAgo: 29 })
  branch(w, 'gone', { push: true })
  const prTip = branch(w, 'open-pr', { push: true })
  w.git(w.b, 'push', 'origin', '--delete', 'gone')
  w.git(w.a, 'fetch', '--prune', 'origin')
  w.stub('gh', {
    stdout: '[]\n',
    byArgs: { '--head open-pr': { stdout: `${JSON.stringify([{ number: 9, state: 'OPEN', headRefOid: prTip }])}\n` } },
  })
  return w
}

test('T8.1 the merged question comes first; abandoned and gone-unproven share the asked question', (t) => {
  const w = t71World(t)
  const s = surveyOf(w)
  const first = s.rounds[0][0]
  assert.equal(first.id, 'merged')
  assert.equal(first.header, 'Merged')
  assert.equal(first.multiSelect, false)
  assert.deepEqual(first.options.map((o) => o.label), ['Delete all', 'Let me pick', 'Keep all'])
  assert.match(first.question, /1 branch, 1 remote copy, 0 worktrees/)
  const asked = byId(s, 'asked:0')
  assert.equal(asked.multiSelect, true)
  assert.deepEqual(asked.options.map((o) => o.label).sort(), ['gone', 'old'])
  assert.match(asked.options.find((o) => o.label === 'old').description, /31d/)
  assert.match(asked.options.find((o) => o.label === 'old').description, /local\+remote/)
  assert.match(asked.options.find((o) => o.label === 'gone').description, /local only/)
  assert.match(asked.options.find((o) => o.label === 'gone').description, /remote deleted, not provably merged/)
  // #935: the option counts what a tick would lose, never git's `[gone]` read as "0 commits ahead".
  // Two: its own commit, and `done-ff`'s, which is on the local trunk it was cut from but was never pushed.
  assert.match(asked.options.find((o) => o.label === 'gone').description, /, 2 commits not on origin\/main, /)
  assert.doesNotMatch(asked.options.find((o) => o.label === 'gone').description, /ahead/)
  // Let me pick → one follow-up multiSelect over the merged set.
  assert.deepEqual(
    s.followups.merged.flat().map((q) => [q.id, q.multiSelect, q.options.map((o) => o.label)]),
    [['merged-pick:0', true, ['done-ff', 'Keep all']]],
  )
  // A merged branch loses nothing, so its option says nothing about commits.
  assert.doesNotMatch(s.followups.merged[0][0].options[0].description, /\bcommits? (ahead|not on)\b/)
})

test('T8.1b the push question still counts what a push would send (#935)', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'more', { push: true })
  w.git(w.a, 'checkout', 'more')
  w.commit(w.a, { file: 'more-2.txt', content: '2\n', msg: 'more 2' })
  w.git(w.a, 'checkout', 'main')
  const option = byId(surveyOf(w), 'push:0').options.find((o) => o.label === 'more')
  assert.match(option.description, /, 1 commit ahead, local\+remote, /)
})

test('T8.2 overflow is chunked into ≤ 4 options per question and ≤ 4 questions per call, order preserved', (t) => {
  const w = world(t)
  w.rules([]) // a gh that answers: a branch whose PR status is unknown is protected (R48)
  // Nine abandoned branches on one 40-day-old unmerged commit and six local-only ones on one fresh commit: a `git branch` each, not a commit each.
  w.git(w.a, 'checkout', '-b', 'old-1')
  w.commit(w.a, { file: 'old.txt', content: 'old\n', msg: 'old work', daysAgo: 40 })
  for (let i = 2; i <= 9; i++) w.git(w.a, 'branch', `old-${i}`)
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'checkout', '-b', 'new-1')
  w.commit(w.a, { file: 'new.txt', content: 'new\n', msg: 'new work' })
  for (let i = 2; i <= 6; i++) w.git(w.a, 'branch', `new-${i}`)
  w.git(w.a, 'checkout', 'main')
  for (const n of [1, 2]) {
    fs.writeFileSync(path.join(w.a, '.gitignore'), `node_modules/\nstash-${n}\n`)
    w.git(w.a, 'stash', 'push')
  }

  const s = surveyOf(w)
  const ids = questions(s).map((q) => q.id)
  assert.deepEqual(ids.slice(0, 5), ['asked:0', 'asked:1', 'asked:2', 'push:0', 'push:1'])
  assert.deepEqual(ids.slice(5).sort(), s.stashes.map((x) => `stash:${x.sha}`).sort())
  assert.deepEqual(['asked:0', 'asked:1', 'asked:2'].map((id) => byId(s, id).options.length), [4, 3, 2]) // R19: never a 1-option chunk
  assert.deepEqual(['push:0', 'push:1'].map((id) => byId(s, id).options.length), [4, 2])
  assert.deepEqual(s.rounds.map((call) => call.length), [4, 3])
  for (const call of s.rounds) assert.ok(call.length <= 4)
  for (const q of questions(s)) {
    assert.ok(q.options.length >= 2 && q.options.length <= 4, q.id)
    assert.ok(q.header.length <= 12, q.header)
  }
  const askedLabels = questions(s).filter((q) => q.id.startsWith('asked:')).flatMap((q) => q.options.map((o) => o.label))
  assert.deepEqual(askedLabels.sort(), Array.from({ length: 9 }, (_, i) => `old-${i + 1}`))
  const pushLabels = questions(s).filter((q) => q.id.startsWith('push:')).flatMap((q) => q.options.map((o) => o.label))
  assert.deepEqual(pushLabels.sort(), Array.from({ length: 6 }, (_, i) => `new-${i + 1}`))
})

// A GitLab remote (downgraded): `solo` is local-only and a stash sits on main.
function gitlabWorld(t) {
  const w = world(t, { host: 'gitlab.com' })
  branch(w, 'solo')
  fs.writeFileSync(path.join(w.a, '.gitignore'), 'node_modules/\nchanged\n')
  w.git(w.a, 'stash', 'push')
  return w
}

test('T8.3 a downgraded repo asks no push question and offers no stash push', (t) => {
  const w = gitlabWorld(t)
  const s = surveyOf(w)
  assert.equal(s.downgraded, true)
  assert.equal(questions(s).some((q) => q.id.startsWith('push:')), false)
  const stash = byId(s, `stash:${s.stashes[0].sha}`)
  assert.equal(stash.header, 'Stash')
  assert.equal(stash.multiSelect, false)
  assert.deepEqual(stash.options.map((o) => o.label), ['Branch, local', 'Drop', 'Keep stash'])
})

// `name` merged into local main (M1 against the local trunk, which phase 6 publishes), pushed, and checked out in its own worktree.
function mergedInWorktree(w, name) {
  const tip = branch(w, name, { push: true })
  w.git(w.a, 'merge', '--ff-only', name)
  w.git(w.a, 'worktree', 'add', path.join(w.root, `wt ${name}`), name)
  return tip
}

test('T8.4 merged: all deletes the clean worktree, then the remote copy, then the local branch', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = mergedInWorktree(w, 'm1')
  const s = surveyOf(w)
  assert.deepEqual(s.mergedSet, ['m1'])
  assert.match(byId(s, 'merged').question, /1 branch, 1 remote copy, 1 worktree/)
  assert.equal(questions(s).some((q) => q.id.startsWith('worktree:')), false) // clean and merged: removed with its branch, never asked

  const result = planCli(w, { merged: 'all' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const merged = { basis: 'merged', proof: 'M1' }
  assert.deepEqual(result.json.actions, [
    { kind: 'remove-worktree', target: realWt(w, 'm1'), expectTip: tip, force: false, expectDirty: 0, ...merged },
    { kind: 'delete-remote', target: 'm1', expectTip: tip, ...merged },
    { kind: 'delete-local', target: 'm1', expectTip: tip, ...merged },
  ])
  const saved = JSON.parse(fs.readFileSync(path.join(w.a, '.git', 'git-sync', 'plan.json'), 'utf8'))
  assert.deepEqual(saved, result.json)
  assert.deepEqual(buildPlan(s, { merged: ['m1'] }), result.json.actions)
  assert.deepEqual(buildPlan(s, { merged: 'none' }), [])
  // R19: the lone merged branch's pick question carries the `Keep all` sentinel, which maps to no names.
  assert.deepEqual(s.followups.merged[0][0].options.map((o) => o.label), ['m1', 'Keep all'])
  assert.deepEqual(buildPlan(s, { merged: ['Keep all'] }), [])
})

test('T8.5 bad-answers: a name, sha or push the survey never offered', (t) => {
  const w = world(t)
  branch(w, 'b-wip', { push: true, dir: w.b }) // T7.3: active, remote-only — the other box's work
  w.git(w.a, 'fetch', 'origin')
  const s = surveyOf(w)
  assert.equal(s.branches.find((b) => b.name === 'b-wip').bucket, 'active')
  assert.throws(() => buildPlan(s, { asked: ['nope'] }), badAnswers)
  assert.throws(() => buildPlan(s, { asked: ['b-wip'] }), badAnswers)
  assert.throws(() => buildPlan(s, { stashes: { ['f'.repeat(40)]: 'drop' } }), badAnswers)
  const result = planCli(w, { asked: ['b-wip'] })
  assert.equal(result.status, 2)
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'bad-answers')

  const gl = gitlabWorld(t)
  const gs = surveyOf(gl)
  assert.throws(() => buildPlan(gs, { push: ['solo'] }), badAnswers)
  assert.throws(() => buildPlan(gs, { stashes: { [gs.stashes[0].sha]: 'branch-push' } }), badAnswers)
  assert.deepEqual(buildPlan(gs, { stashes: { [gs.stashes[0].sha]: 'branch-local' } }), [
    { kind: 'stash-branch', target: gs.stashes[0].sha, expectTip: gs.stashes[0].sha, push: false, baseSha: gs.stashes[0].baseSha },
  ])
})

test('T8.6 no answers is an empty plan', (t) => {
  const w = t71World(t)
  const s = surveyOf(w)
  assert.deepEqual(buildPlan(s, {}), [])
  const result = w.cli(w.a, ['plan'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.json, { ok: true, cmd: 'plan', actions: [] })

  // `--answers` without a file is a bad argument (usage, nothing on stdout); a plan with no survey to build against stops.
  const bare = w.cli(w.a, ['plan', '--answers'])
  assert.equal(bare.status, 1)
  assert.equal(bare.stdout, '')
  fs.rmSync(path.join(w.a, '.git', 'git-sync', 'survey.json'))
  const unsurveyed = w.cli(w.a, ['plan'])
  assert.equal(unsurveyed.status, 2)
  assert.equal(unsurveyed.json.stop, 'no-survey')
})

test('T8.6b a survey that ran and failed is no survey: plan stops with no-survey', (t) => {
  const w = world(t)
  w.failGit('worktree list --porcelain')
  assert.equal(w.cli(w.a, ['survey']).status, 1)
  fs.rmSync(path.join(w.root, 'stubs', 'git'))
  const saved = JSON.parse(fs.readFileSync(path.join(w.a, '.git', 'git-sync', 'survey.json'), 'utf8'))
  assert.deepEqual([saved.ok, saved.stop], [false, 'engine-failure'])

  const result = w.cli(w.a, ['plan'])
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.equal(result.json.stop, 'no-survey')
})

test('T8.7 removing a dirty worktree on a merged branch forces it and then deletes the branch', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = mergedInWorktree(w, 'm2')
  fs.writeFileSync(path.join(w.root, 'wt m2', 'm2.txt'), 'changed\n')
  const s = surveyOf(w)
  assert.deepEqual(s.mergedSet, [])
  const q = byId(s, `worktree:${realWt(w, 'm2')}`)
  assert.equal(q.header, 'Worktree')
  assert.deepEqual(q.options.map((o) => o.label), ['Keep', 'Remove'])
  assert.match(q.options[1].description, /1 changed or ignored file will be lost/)

  const result = planCli(w, { worktrees: { [realWt(w, 'm2')]: 'remove' } })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.json.actions, [
    { kind: 'remove-worktree', target: realWt(w, 'm2'), expectTip: tip, force: true, expectDirty: 1, basis: 'merged', proof: 'M1' },
    { kind: 'delete-remote', target: 'm2', expectTip: tip, basis: 'merged', proof: 'M1' },
    { kind: 'delete-local', target: 'm2', expectTip: tip, basis: 'merged', proof: 'M1' },
  ])
  assert.deepEqual(buildPlan(s, { worktrees: { [realWt(w, 'm2')]: 'keep' } }), [])
})

test('T8.7b a merged branch in two dirty worktrees goes only when both are removed', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'twice')
  w.git(w.a, 'worktree', 'add', '-f', path.join(w.root, 'wt twice 2'), 'twice')
  const [first, second] = [realWt(w, 'twice'), realWt(w, 'twice 2')]
  // Both dirty, so the branch is out of the merged set and survey asks about each tree.
  for (const wt of [first, second]) fs.writeFileSync(path.join(wt, 'twice.txt'), 'changed\n')
  const s = surveyOf(w)
  const planned = (worktrees) => buildPlan(s, { worktrees }).map((a) => [a.kind, a.target])

  assert.deepEqual(planned({ [first]: 'remove', [second]: 'keep' }), [['remove-worktree', first]])
  assert.deepEqual(planned({ [first]: 'remove' }), [['remove-worktree', first]])
  const both = planned({ [first]: 'remove', [second]: 'remove' })
  assert.deepEqual(both.slice(0, 2).sort(), [['remove-worktree', first], ['remove-worktree', second]].sort())
  assert.deepEqual(both.slice(2), [['delete-remote', 'twice'], ['delete-local', 'twice']])
})

test('T8.8 answer validation is strict: only what a question offered, in the shape the SKILL layer writes', (t) => {
  const w = t71World(t)
  branch(w, 'solo')
  branch(w, 'lk')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt lk'), 'lk')
  w.git(w.a, 'worktree', 'lock', path.join(w.root, 'wt lk'))
  const s = surveyOf(w)
  // A locked worktree gets no question and so can never be removed.
  assert.equal(byId(s, `worktree:${realWt(w, 'lk')}`), undefined)
  for (const answers of [
    null,
    [],
    'all',
    { bogus: [] },
    { merged: 'some' },
    { merged: ['old'] }, // abandoned, not merged
    { merged: ['done-ff', 'done-ff'] },
    { asked: ['done-ff'] }, // merged, not asked
    { asked: ['open-pr'] }, // protected
    { asked: ['wip'] }, // active
    { asked: ['main'] }, // the trunk
    { asked: ['old', 'old'] },
    { asked: 'old' },
    { asked: [7] },
    { push: ['wip'] }, // in sync with origin, nothing to push
    { push: ['old'] },
    { stashes: [] },
    { worktrees: { [realWt(w, 'lk')]: 'remove' } },
    { worktrees: { '/nowhere': 'remove' } },
    { worktrees: [] },
  ]) {
    assert.throws(() => buildPlan(s, answers), badAnswers, JSON.stringify(answers))
  }

  // A well-formed mix, emitted in §10.9 order whatever order the answers arrive in.
  const rec = (n) => s.branches.find((b) => b.name === n)
  assert.deepEqual(buildPlan(s, { push: ['solo'], asked: ['old', 'gone'], merged: ['done-ff'] }), [
    { kind: 'push-branch', target: 'solo', expectTip: rec('solo').local.sha },
    { kind: 'delete-remote', target: 'done-ff', expectTip: rec('done-ff').remote.sha, basis: 'merged', proof: 'M1' },
    { kind: 'delete-remote', target: 'old', expectTip: rec('old').remote.sha, basis: 'picked' },
    { kind: 'delete-local', target: 'done-ff', expectTip: rec('done-ff').local.sha, basis: 'merged', proof: 'M1' },
    { kind: 'delete-local', target: 'old', expectTip: rec('old').local.sha, basis: 'picked' },
    { kind: 'delete-local', target: 'gone', expectTip: rec('gone').local.sha, basis: 'picked' },
  ])

  const file = path.join(w.root, 'answers.json')
  fs.writeFileSync(file, '{not json')
  const result = w.cli(w.a, ['plan', '--answers', file])
  assert.equal(result.status, 2)
  assert.equal(result.json.stop, 'bad-answers')
})

test('T8.8b an unknown choice for an offered worktree or stash is bad-answers', (t) => {
  const w = world(t)
  w.rules([]) // a gh that answers: a branch whose PR status is unknown is protected (R48)
  branch(w, 'wip')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt wip'), 'wip')
  fs.writeFileSync(path.join(w.a, '.gitignore'), 'node_modules/\nstashed\n')
  w.git(w.a, 'stash', 'push')
  const s = surveyOf(w)
  const wt = realWt(w, 'wip')
  const { sha } = s.stashes[0]

  // Control: both are offered, so only the choice can be wrong below.
  assert.deepEqual(
    buildPlan(s, { worktrees: { [wt]: 'remove' }, stashes: { [sha]: 'drop' } }).map((a) => [a.kind, a.target]),
    [['stash-drop', sha], ['remove-worktree', wt]],
  )
  for (const answers of [
    { worktrees: { [wt]: 'Remove' } },
    { worktrees: { [wt]: 'drop' } }, // a stash's choice
    { stashes: { [sha]: 'Drop' } },
    { stashes: { [sha]: 'remove' } }, // a worktree's choice
    { stashes: { [sha]: null } },
  ]) {
    assert.throws(() => buildPlan(s, answers), badAnswers, JSON.stringify(answers))
  }
})

test('T8.9 rounds skip locked, in-progress and prunable worktrees; a detached or unmerged clean one is asked', () => {
  const wt = (p, extra) => ({ path: p, branch: null, head: 'a'.repeat(40), dirty: 0, locked: false, prunable: false, inProgress: null, ...extra })
  const survey = {
    trunk: 'main',
    downgraded: false,
    branches: [
      { name: 'feat', local: { sha: 'b'.repeat(40), date: 0, upstream: null, gone: false, ahead: 0 }, remote: null, bucket: 'active', proof: null,
        reason: 'recent', unpushed: 'local-only', worktree: '/wt/feat', openPr: null },
    ],
    worktrees: [
      wt('/wt/det'),
      wt('/wt/feat', { branch: 'feat', head: 'b'.repeat(40) }),
      wt('/wt/locked', { locked: true, dirty: 3 }),
      wt('/wt/busy', { inProgress: 'rebase', dirty: 2 }),
      wt('/wt/pruned', { prunable: true }),
    ],
    stashes: [],
    mergedSet: [],
  }
  const { rounds: calls } = rounds(survey)
  const ids = calls.flat().map((q) => q.id)
  assert.deepEqual(ids, ['push:0', 'worktree:/wt/det', 'worktree:/wt/feat'])
  for (const p of ['/wt/busy', '/wt/pruned']) assert.throws(() => buildPlan(survey, { worktrees: { [p]: 'remove' } }), badAnswers)
  assert.deepEqual(buildPlan(survey, { worktrees: { '/wt/feat': 'remove' } }), [
    { kind: 'remove-worktree', target: '/wt/feat', expectTip: 'b'.repeat(40), force: false, expectDirty: 0 },
  ])
})

test('T8.10 a single candidate gets a sentinel second option that maps to no names (R19)', (t) => {
  const w = world(t)
  w.rules([]) // a gh that answers: a branch whose PR status is unknown is protected (R48)
  branch(w, 'stale', { daysAgo: 40 })
  branch(w, 'solo')
  const s = surveyOf(w)
  const asked = byId(s, 'asked:0')
  assert.deepEqual(asked.options.map((o) => o.label), ['stale', 'Keep all'])
  assert.equal(byId(s, 'asked:1'), undefined)
  assert.deepEqual(byId(s, 'push:0').options.map((o) => o.label), ['solo', 'Push none'])
  for (const q of questions(s).concat(s.followups.merged.flat())) assert.ok(q.options.length >= 2 && q.options.length <= 4, q.id)

  assert.deepEqual(buildPlan(s, { asked: ['Keep all'], push: ['Push none'] }), [])
  const tip = s.branches.find((b) => b.name === 'stale').local.sha
  assert.deepEqual(buildPlan(s, { asked: ['Keep all', 'stale'] }), [{ kind: 'delete-local', target: 'stale', expectTip: tip, basis: 'picked' }])
})

test('T8.11 balanced chunks: every split keeps 2–4 options per question in candidate order (R19)', () => {
  const rec = (i) => ({ name: `b-${String(i).padStart(2, '0')}`, local: { sha: 'a'.repeat(40), date: 0, upstream: null, gone: false, ahead: 0 },
    remote: null, bucket: 'abandoned', proof: null, reason: 'old', unpushed: null, worktree: null, openPr: null })
  for (const [n, sizes] of [[2, [2]], [4, [4]], [5, [3, 2]], [6, [4, 2]], [9, [4, 3, 2]], [13, [4, 4, 3, 2]]]) {
    const branches = Array.from({ length: n }, (_, i) => rec(i))
    const qs = rounds({ trunk: 'main', downgraded: false, branches, worktrees: [], stashes: [], mergedSet: [] }).rounds.flat()
    assert.deepEqual(qs.map((q) => q.options.length), sizes, `n=${n}`)
    assert.deepEqual(qs.flatMap((q) => q.options.map((o) => o.label)), branches.map((b) => b.name), `n=${n}`)
  }
})

test('T8.12 unattended answers remove merged work only: the merged set, and every worktree on a merged branch, dirty or clean', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const m1 = mergedInWorktree(w, 'm1')
  const m2 = mergedInWorktree(w, 'm2')
  fs.writeFileSync(path.join(w.root, 'wt m2', 'm2.txt'), 'changed\n')
  branch(w, 'stale', { daysAgo: 40 })
  branch(w, 'feat')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt feat'), 'feat')
  fs.writeFileSync(path.join(w.root, 'wt feat', 'feat.txt'), 'changed\n')
  const s = surveyOf(w)
  // The asked, push and unmerged-worktree questions exist, so leaving them out of the answers is what keeps them.
  for (const id of ['asked:0', 'push:0', `worktree:${realWt(w, 'feat')}`]) assert.ok(byId(s, id), id)
  assert.deepEqual(s.unattended, { merged: 'all', worktrees: { [realWt(w, 'm2')]: 'remove' } })

  const result = planCli(w, s.unattended)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const merged = { basis: 'merged', proof: 'M1' }
  assert.deepEqual(result.json.actions, [
    { kind: 'remove-worktree', target: realWt(w, 'm1'), expectTip: m1, force: false, expectDirty: 0, ...merged },
    { kind: 'remove-worktree', target: realWt(w, 'm2'), expectTip: m2, force: true, expectDirty: 1, ...merged },
    { kind: 'delete-remote', target: 'm1', expectTip: m1, ...merged },
    { kind: 'delete-remote', target: 'm2', expectTip: m2, ...merged },
    { kind: 'delete-local', target: 'm1', expectTip: m1, ...merged },
    { kind: 'delete-local', target: 'm2', expectTip: m2, ...merged },
  ])
})

// #930, R50: a branch cut from the trunk with no commit of its own passes the same M1 check as a fast-forwarded one, but nothing of it has landed, so what is
// in its worktree may be the only copy. `fresh` below is what another session's brand-new worktree looks like.
function freshWorktree(w, { dirty = false } = {}) {
  const wt = path.join(w.root, 'wt fresh')
  w.git(w.a, 'worktree', 'add', '-b', 'fresh', wt)
  if (dirty) fs.writeFileSync(path.join(wt, 'new.txt'), 'not committed yet\n')
}
const recordOf = (s, name) => s.branches.find((b) => b.name === name)

test('T8.12b an unstarted branch in a clean worktree is out of the merged set, asked about, and in no standing answer (R50)', (t) => {
  const w = world(t)
  w.rules([])
  freshWorktree(w)
  const s = surveyOf(w, REST)
  assert.equal(recordOf(s, 'fresh').bucket, 'merged')
  assert.equal(recordOf(s, 'fresh').unstarted, true)
  assert.equal(recordOf(s, 'fresh').reason, 'merged, but may have no commits of its own yet (M1); its worktree was used in the last 24 hours')
  assert.deepEqual(s.mergedSet, [])
  assert.ok(byId(s, `worktree:${realWt(w, 'fresh')}`))
  assert.deepEqual(s.unattended, {})

  const auto = w.cli(w.a, ['survey', '--auto-merged', '--auto-clean'], REST)
  assert.equal(auto.status, 0, auto.stdout + auto.stderr)
  assert.deepEqual(auto.json.auto, {})
  assert.ok(byId(auto.json, `worktree:${realWt(w, 'fresh')}`))
})

test('T8.12c an unstarted branch no worktree holds stays in the merged set: its tip is on the trunk', (t) => {
  const w = world(t)
  w.rules([])
  w.git(w.a, 'branch', 'fresh')
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'fresh').unstarted, true)
  assert.deepEqual(s.mergedSet, ['fresh'])
  assert.deepEqual(buildPlan(s, { merged: 'all' }).map((a) => `${a.kind}:${a.target}`), ['delete-local:fresh'])
})

test('T8.12c2 an unstarted branch whose worktree directory is gone stays in the merged set too: nothing is left there to lose', (t) => {
  const w = world(t)
  w.rules([])
  freshWorktree(w)
  fs.rmSync(path.join(w.root, 'wt fresh'), { recursive: true })
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'fresh').unstarted, true)
  assert.deepEqual(s.mergedSet, ['fresh'])
})

test('T8.12d a branch whose own commit landed is started, even once the trunk moved on: its dirty worktree still goes (R37)', (t) => {
  const w = world(t)
  w.rules([])
  mergedInWorktree(w, 'm2')
  w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
  fs.writeFileSync(path.join(w.root, 'wt m2', 'm2.txt'), 'changed\n')
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'm2').unstarted, false)
  assert.match(recordOf(s, 'm2').reason, /^merged: /)
  assert.deepEqual(s.unattended, { worktrees: { [realWt(w, 'm2')]: 'remove' } })
  assert.equal(buildPlan(s, s.unattended)[0].force, true)
})

// Both had a commit of their own that landed, but nothing says the tip they are at now is that work, and a doubt keeps the worktree.
const DOUBTS = {
  'fast-forwarded to a newer trunk after its merge': (w) => {
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    w.git(path.join(w.root, 'wt m2'), 'merge', '--ff-only', 'main')
  },
  'with its reflog gone': (w) => fs.rmSync(path.join(w.a, '.git', 'logs', 'refs', 'heads', 'm2')),
}
for (const [name, doubt] of Object.entries(DOUBTS)) {
  test(`T8.12e a merged branch ${name} reads as unstarted, so its dirty worktree is kept (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    mergedInWorktree(w, 'm2')
    doubt(w)
    fs.writeFileSync(path.join(w.root, 'wt m2', 'm2.txt'), 'changed\n')
    const s = surveyOf(w)
    assert.equal(recordOf(s, 'm2').bucket, 'merged')
    assert.equal(recordOf(s, 'm2').unstarted, true)
    assert.deepEqual(s.unattended, {})
    assert.ok(byId(s, `worktree:${realWt(w, 'm2')}`))
  })
}

// One of these holds the other machine's work and the other none at all, and nothing here can tell which: their reflogs read the same.
for (const own of [true, false]) {
  test(`T8.12g a rebase-merged branch checked out from origin, ${own ? 'with' : 'without'} work of its own, is asked about (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    const theirs = branch(w, own ? 'theirs' : 'feature', { push: own, dir: w.b })
    if (!own) w.git(w.b, 'push', 'origin', 'feature:refs/heads/theirs')
    w.commit(w.b, { file: 'other.txt', content: 'other\n', msg: 'other trunk work' })
    w.git(w.b, 'cherry-pick', theirs)
    w.git(w.b, 'push', 'origin', 'main')
    w.git(w.a, 'pull', '--ff-only')
    w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt theirs'), 'theirs')
    const s = surveyOf(w, REST)
    assert.equal(recordOf(s, 'theirs').local.proof, 'M2')
    assert.equal(recordOf(s, 'theirs').unstarted, true)
    assert.deepEqual(s.mergedSet, [])
    assert.ok(byId(s, `worktree:${realWt(w, 'theirs')}`))
  })
}

// Every way of making a commit on the branch counts, at a trunk commit too: here the branch was fast-forward merged.
const COMMITS = {
  'a cherry-pick': (w, wt) => w.git(wt, 'cherry-pick', 'more'),
  'a revert': (w, wt) => w.git(wt, 'revert', '--no-edit', 'HEAD'),
  'git am': (w, wt) => {
    const patch = path.join(w.root, 'more.patch')
    fs.writeFileSync(patch, `${w.git(w.a, 'format-patch', '-1', 'more', '--stdout')}\n`)
    w.git(wt, 'am', patch)
  },
}
for (const [name, make] of Object.entries(COMMITS)) {
  test(`T8.12k a fast-forward merged branch whose commit was made by ${name} is landed work (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    branch(w, 'more')
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    freshWorktree(w)
    make(w, path.join(w.root, 'wt fresh'))
    w.git(w.a, 'merge', '--ff-only', 'fresh')
    const s = surveyOf(w)
    assert.equal(recordOf(s, 'fresh').local.proof, 'M1')
    assert.equal(recordOf(s, 'fresh').unstarted, false)
    assert.ok(s.mergedSet.includes('fresh'))
  })
}

// The finding of #930's review: a branch cut from another feature branch is proven M3 or M2 once that one lands, by its tip and not by its name, and still has
// no commit of its own. `next` is that branch in its worktree, `feature` the one it was cut from; `inNext` runs before `feature` lands.
const LANDINGS = {
  M3: (w) => {
    w.git(w.a, 'merge', '--squash', 'feature')
    w.git(w.a, 'commit', '-m', 'squash feature')
  },
  M2: (w) => {
    w.commit(w.a, { file: 'between.txt', content: 'between\n', msg: 'other trunk work' })
    w.git(w.a, 'cherry-pick', 'main..feature')
  },
}
// Two commits: the squash of a single one has that commit's patch id, which is M2 and not M3.
function featureBranch(w) {
  w.git(w.a, 'checkout', '-b', 'feature')
  for (const n of ['one', 'two']) w.commit(w.a, { file: `${n}.txt`, content: `${n}\n`, msg: `feature ${n}` })
  w.git(w.a, 'checkout', 'main')
}
function nextWorktree(w, { land = LANDINGS.M3, inNext = () => {}, landed = 'feature' } = {}) {
  featureBranch(w)
  const wt = path.join(w.root, 'wt next')
  w.git(w.a, 'worktree', 'add', '-b', 'next', wt, 'feature')
  inNext(wt)
  if (landed !== 'feature') w.git(w.a, 'branch', '-f', 'feature', landed)
  land(w)
  return wt
}

for (const [proof, land] of Object.entries(LANDINGS)) {
  test(`T8.12h a worktree cut from a feature branch that then landed as ${proof} is asked about, dirty or clean (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    const wt = nextWorktree(w, { land })
    const auto = w.cli(w.a, ['survey', '--auto-merged', '--auto-clean'], REST)
    assert.equal(auto.status, 0, auto.stdout + auto.stderr)
    assert.equal(recordOf(auto.json, 'next').local.proof, proof)
    assert.equal(recordOf(auto.json, 'next').unstarted, true)
    assert.deepEqual(auto.json.mergedSet, ['feature'])
    assert.ok(byId(auto.json, `worktree:${realWt(w, 'next')}`))

    fs.writeFileSync(path.join(wt, 'new.txt'), 'not committed yet\n')
    const s = surveyOf(w)
    assert.equal(recordOf(s, 'next').reason, `merged, but may have no commits of its own yet (${proof})`)
    assert.deepEqual(s.unattended, { merged: 'all' })
    assert.deepEqual(buildPlan(s, s.unattended).map((a) => `${a.kind}:${a.target}`), ['delete-local:feature'])
  })
}

// A branch is landed work only when every path it committed still reads that way in its tip, and got there from nowhere else.
const OWN = { file: 'own.txt', content: 'own\n', msg: 'own work' }
const OWN2 = { file: 'own2.txt', content: 'own 2\n', msg: 'second piece' }
// `git rebase -i <onto>` with the todo line of the commit "own work" given another verb.
function rebaseOwn(w, wt, verb, onto = 'main') {
  const editor = path.join(w.root, 'todo-editor')
  fs.writeFileSync(editor, `const fs = require('fs')
const todo = fs.readFileSync(process.argv[2], 'utf8')
const edited = todo.replace(/^pick (.*own work)$/m, '${verb} $1')
if (edited === todo) process.exit(1)
fs.writeFileSync(process.argv[2], edited)
`)
  w.git(wt, '-c', `sequence.editor=node "${editor}"`, 'rebase', '-i', onto)
}
const OFF_TRUNK = {
  'whose own commit had the trunk merged in after it': [false, (w, wt) => {
    w.commit(wt, OWN)
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    w.git(wt, 'merge', '--no-edit', 'main')
  }],
  'whose own commit was rebased onto the trunk': [false, (w, wt) => {
    w.commit(wt, OWN)
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    w.git(wt, 'rebase', 'main')
  }],
  'with no commit of its own, rebased onto the trunk': [true, (w, wt) => {
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    w.git(wt, 'rebase', 'main')
  }],
  'whose own commit had landed before it was moved to other work': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.git(w.a, 'merge', '--ff-only', 'next')
    w.git(w.a, 'checkout', '-b', 'more')
    for (const n of ['three', 'four']) w.commit(w.a, { file: `${n}.txt`, content: `${n}\n`, msg: `more ${n}` })
    w.git(w.a, 'checkout', 'main')
    w.git(wt, 'merge', '--ff-only', 'more')
  }],
  'whose own commit was undone into its files': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.git(wt, 'reset', '--soft', 'HEAD~1')
  }],
  'moved to the feature commit by a cherry-pick that only fast-forwarded': [true, (w, wt) => {
    w.git(wt, 'checkout', '--detach')
    w.git(w.a, 'branch', '-D', 'next')
    w.git(wt, 'checkout', '-b', 'next', 'main')
    w.git(wt, 'cherry-pick', '--ff', 'main..feature')
  }],
  'whose only own commit was dropped by an interactive rebase onto the trunk': [true, (w, wt) => {
    w.commit(wt, OWN)
    rebaseOwn(w, wt, 'drop')
  }],
  'whose only own commit was dropped by an interactive rebase in place': [true, (w, wt) => {
    w.commit(wt, OWN)
    rebaseOwn(w, wt, 'drop', 'HEAD~2')
  }],
  'that lost one of its two own commits to an interactive rebase': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.commit(wt, OWN2)
    rebaseOwn(w, wt, 'drop')
  }],
  'whose own commit a rebase dropped because the trunk had it': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.git(w.a, 'cherry-pick', 'next')
    w.git(wt, 'rebase', 'main')
  }],
  'whose own commit was folded into another by an interactive rebase': [false, (w, wt) => {
    w.commit(wt, OWN)
    rebaseOwn(w, wt, 'fixup')
  }],
  'whose own commit was amended': [false, (w, wt) => {
    w.commit(wt, OWN)
    fs.writeFileSync(path.join(wt, 'own.txt'), 'own, better\n')
    w.git(wt, 'commit', '-a', '--amend', '--no-edit')
  }],
  'that only reworded the feature commit it was cut from': [true, (w, wt) => w.git(wt, 'commit', '--amend', '-m', 'reworded')],
  'whose amend took one own file back out and left another in': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.git(wt, 'rm', '--cached', 'own.txt')
    fs.writeFileSync(path.join(wt, 'own2.txt'), 'own 2\n')
    w.git(wt, 'add', 'own2.txt')
    w.git(wt, 'commit', '--amend', '--no-edit')
  }],
  'that undid the last of its two own commits into its files': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.commit(wt, OWN2)
    w.git(wt, 'reset', '--soft', 'HEAD~1')
  }],
  'whose own commit was reverted': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.git(wt, 'revert', '--no-edit', 'HEAD')
  }],
  'that changed a feature file and changed it back': [true, (w, wt) => {
    w.commit(wt, { file: 'one.txt', content: 'changed\n', msg: 'change it' })
    w.commit(wt, { file: 'one.txt', content: 'one\n', msg: 'change it back' })
  }],
  'whose own commit a rebase dropped because the branch it moved onto had it': [true, (w, wt) => {
    w.git(w.a, 'checkout', '-b', 'more')
    w.commit(w.a, { ...OWN, msg: 'the same work' })
    w.git(w.a, 'checkout', 'main')
    w.commit(wt, OWN)
    w.git(wt, 'rebase', 'more')
  }],
  'whose own commit was overridden by a merge': [true, (w, wt) => {
    w.git(w.a, 'checkout', '-b', 'more')
    w.commit(w.a, { ...OWN, content: 'somebody else\n' })
    w.git(w.a, 'checkout', 'main')
    w.commit(wt, OWN)
    w.git(wt, 'merge', '--no-edit', '-X', 'theirs', 'more')
  }],
  'whose own commit had other work merged in by hand after it': [false, (w, wt) => {
    branch(w, 'more')
    w.commit(wt, OWN)
    w.git(wt, 'merge', '--no-commit', 'more')
    w.git(wt, 'commit', '-m', 'merge more')
  }],
  'whose reflog no longer reaches back to its creation': [true, (w, wt) => {
    w.commit(wt, OWN)
    w.commit(wt, OWN2)
    const log = path.join(w.a, '.git', 'logs', 'refs', 'heads', 'next')
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').slice(1).join('\n'))
  }],
  'that was renamed after its own commit': [false, (w, wt) => {
    w.git(wt, 'branch', '-m', 'draft')
    w.commit(wt, OWN)
    w.git(wt, 'branch', '-m', 'next')
  }],
  'whose own commit is empty': [true, (w, wt) => w.git(wt, 'commit', '--allow-empty', '-m', 'own work')],
  'whose only commit concludes a merge of other work': [true, (w, wt) => {
    branch(w, 'more')
    w.git(wt, 'merge', '--no-commit', 'more')
    w.git(wt, 'commit', '-m', 'merge more')
  }],
  'that picked the feature commits and was then reset onto them': [true, (w, wt) => {
    w.git(wt, 'reset', '--hard', 'main')
    w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
    w.git(wt, 'cherry-pick', '--no-ff', 'feature~1', 'feature')
    w.git(wt, 'reset', '--hard', 'feature')
  }],
  'copied from the feature branch, reflog and all': [true, (w, wt) => {
    w.git(wt, 'checkout', '--detach')
    w.git(w.a, 'branch', '-D', 'next')
    w.git(w.a, 'branch', '-c', 'feature', 'next')
    w.git(wt, 'checkout', 'next')
  }],
}
for (const [name, [unstarted, inNext]] of Object.entries(OFF_TRUNK)) {
  test(`T8.12i a squash-merged branch ${name} is ${unstarted ? 'unstarted' : 'landed work'} (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    const wt = nextWorktree(w, { inNext: (dir) => inNext(w, dir), landed: 'next' })
    fs.writeFileSync(path.join(wt, 'new.txt'), 'not committed yet\n')
    const s = surveyOf(w)
    assert.equal(recordOf(s, 'next').local.proof, 'M3')
    assert.equal(recordOf(s, 'next').unstarted, unstarted)
    assert.deepEqual(s.unattended.worktrees, unstarted ? undefined : { [realWt(w, 'next')]: 'remove' })
  })
}

test('T8.12j a branch pushed with no commits and checked out from origin is unstarted: its copy on origin says nothing about landed work', (t) => {
  const w = world(t)
  w.rules([])
  // `fresh` sits at a trunk commit this machine's trunk was never at: the pull goes straight past it.
  for (const n of ['one', 'two']) w.commit(w.b, { file: `${n}.txt`, content: `${n}\n`, msg: `trunk ${n}` })
  w.git(w.b, 'push', 'origin', 'main', 'main~1:refs/heads/fresh')
  w.git(w.a, 'pull', '--ff-only')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt fresh'), 'fresh')
  const s = surveyOf(w, REST)
  assert.equal(recordOf(s, 'fresh').local.proof, 'M1')
  assert.equal(recordOf(s, 'fresh').unstarted, true)
  assert.deepEqual(s.mergedSet, [])
})

// #1002: the texts used to say `has no commits yet` here, about a commit that is on the trunk.
test('T8.12n a branch committed on the other machine, merged there and checked out here: neither text claims that it has no commits', (t) => {
  const w = world(t)
  w.rules([])
  w.git(w.b, 'checkout', '-b', 'feat')
  w.commit(w.b, { file: 'feat.txt', content: 'feat\n', msg: 'work on feat' })
  w.git(w.b, 'push', '-u', 'origin', 'feat')
  const wt = path.join(w.root, 'wt feat')
  w.git(w.a, 'fetch', 'origin')
  w.git(w.a, 'worktree', 'add', wt, 'feat')
  fs.writeFileSync(path.join(wt, 'new.txt'), 'not committed yet\n')
  w.git(w.b, 'checkout', 'main')
  w.git(w.b, 'merge', '--ff-only', 'feat')
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'pull', '--ff-only')
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'feat').unstarted, true)
  assert.equal(recordOf(s, 'feat').reason, 'merged, but may have no commits of its own yet (M1)')
  const [, remove] = byId(s, `worktree:${realWt(w, 'feat')}`).options
  assert.equal(
    remove.description,
    '1 changed or ignored file will be lost; branch feat, which is merged but may have no commits of its own yet, is deleted with it',
  )
})

test('T8.12l a branch the trunk was pulled straight past is landed work: its tip is on the trunk, though it never was the local trunk tip', (t) => {
  const w = world(t)
  w.rules([])
  freshWorktree(w)
  w.commit(path.join(w.root, 'wt fresh'), OWN)
  w.git(w.a, 'push', 'origin', 'fresh:main')
  w.git(w.b, 'pull', '--ff-only')
  w.commit(w.b, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'pull', '--ff-only')
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'fresh').local.proof, 'M1')
  assert.equal(recordOf(s, 'fresh').unstarted, false)
  assert.deepEqual(s.mergedSet, ['fresh'])
})

test('T8.12m a branch that landed and then followed an unpushed trunk is unstarted, also once that trunk was rebased', (t) => {
  const w = world(t)
  w.rules([])
  freshWorktree(w)
  w.commit(path.join(w.root, 'wt fresh'), OWN)
  w.git(w.a, 'merge', '--ff-only', 'fresh')
  w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later trunk work' })
  w.git(path.join(w.root, 'wt fresh'), 'merge', '--ff-only', 'main')
  w.commit(w.b, { file: 'remote.txt', content: 'remote\n', msg: 'work from the other machine' })
  w.git(w.b, 'push', 'origin', 'main')
  w.git(w.a, 'pull', '--rebase')
  const s = surveyOf(w)
  assert.equal(recordOf(s, 'fresh').local.proof, 'M2')
  assert.equal(recordOf(s, 'fresh').unstarted, true)
})

test('T8.12f a picked Remove still takes an unstarted branch with its worktree, and the question says it may have no commits yet', (t) => {
  const w = world(t)
  w.rules([])
  freshWorktree(w, { dirty: true })
  const s = surveyOf(w)
  const [, remove] = byId(s, `worktree:${realWt(w, 'fresh')}`).options
  assert.equal(remove.description, '1 changed or ignored file will be lost; branch fresh, which is merged but may have no commits of its own yet, is deleted with it')
  const actions = buildPlan(s, { worktrees: { [realWt(w, 'fresh')]: 'remove' } })
  assert.deepEqual(actions.map((a) => [a.kind, a.target, a.force]), [['remove-worktree', realWt(w, 'fresh'), true], ['delete-local', 'fresh', undefined]])
})

test('T8.13 unattended answers are empty when nothing is merged', (t) => {
  const w = world(t)
  branch(w, 'stale', { daysAgo: 40 })
  branch(w, 'feat')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt feat'), 'feat')
  const s = surveyOf(w)
  assert.ok(s.rounds.length > 0)
  assert.deepEqual(s.unattended, {})
  assert.deepEqual(buildPlan(s, s.unattended), [])
})

// #465: Claude Code guards `.git/`, so an unattended session cannot write answers.json into the state dir. Both input channels below need no file.
test('T8.14 plan --answers - reads the answers from stdin, exactly as from a file', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'm1')
  branch(w, 'stale', { daysAgo: 40 })
  const s = surveyOf(w)
  const answers = { merged: 'all', asked: ['stale'] }
  const fromFile = planCli(w, answers)
  assert.equal(fromFile.status, 0, fromFile.stdout + fromFile.stderr)
  const fromStdin = w.cli(w.a, ['plan', '--answers', '-'], {}, { input: JSON.stringify(answers) })
  assert.equal(fromStdin.status, 0, fromStdin.stdout + fromStdin.stderr)
  assert.ok(fromStdin.json.actions.length > 0)
  assert.deepEqual(fromStdin.json, fromFile.json)
  assert.ok(byId(s, 'asked:0'))

  // Not JSON on stdin is bad-answers naming stdin, never a file called `-` resolved against the cwd.
  const garbled = w.cli(w.a, ['plan', '--answers', '-'], {}, { input: 'not json' })
  assert.equal(garbled.status, 2, garbled.stdout + garbled.stderr)
  assert.equal(garbled.json.stop, 'bad-answers')
  assert.equal(garbled.json.detail.file, '-')
})

test('T8.15 plan --unattended plans survey.unattended with no answers given at all', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'm1')
  mergedInWorktree(w, 'm2')
  fs.writeFileSync(path.join(w.root, 'wt m2', 'm2.txt'), 'changed\n') // T8.12's shape: the dirty one's worktree is a question of its own
  branch(w, 'stale', { daysAgo: 40 })
  const s = surveyOf(w)
  assert.deepEqual(s.unattended, { merged: 'all', worktrees: { [realWt(w, 'm2')]: 'remove' } })
  const expected = planCli(w, s.unattended)
  assert.equal(expected.status, 0, expected.stdout + expected.stderr)
  const result = w.cli(w.a, ['plan', '--unattended'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(result.json.actions.length > 0)
  assert.deepEqual(result.json, expected.json)

  // The mirror: --unattended plans only what survey.unattended holds, so nothing merged is an empty plan even with questions open.
  const quiet = world(t)
  quiet.rules([])
  branch(quiet, 'stale', { daysAgo: 40 })
  assert.ok(surveyOf(quiet).rounds.length > 0)
  const empty = quiet.cli(quiet.a, ['plan', '--unattended'])
  assert.equal(empty.status, 0, empty.stdout + empty.stderr)
  assert.deepEqual(empty.json.actions, [])
})

test('T8.16 --unattended belongs to plan alone and never beside --answers', (t) => {
  const w = world(t)
  surveyOf(w)
  for (const args of [['plan', '--unattended', '--answers', '-'], ['survey', '--unattended'], ['apply', '--unattended']]) {
    const result = w.cli(w.a, args, {}, { input: '{}' })
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}`)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^Usage:/)
  }
})

// B2: the carry answer.
function carryWorld(t) {
  const w = world(t)
  w.rules([{ type: 'pull_request' }])
  branch(w, 'm1')
  w.git(w.a, 'merge', '--ff-only', 'm1')
  w.git(w.a, 'push', 'origin', 'main')
  w.commit(w.a, { file: 'ahead.txt', content: 'x\n', msg: 'feat(x): carried' })
  return w
}

test('B2.6 carry "pr" plans one carry-trunk action from the survey, "keep" and absent plan none', (t) => {
  const w = carryWorld(t)
  const s = surveyOf(w)
  assert.ok(s.carry)
  assert.deepEqual(buildPlan(s, { carry: 'pr' }), [
    { kind: 'carry-trunk', target: s.carry.branch, expectTip: s.carry.tip, title: 'feat(x): carried', commits: s.carry.commits },
  ])
  assert.deepEqual(buildPlan(s, { carry: 'keep' }), [])
  assert.deepEqual(buildPlan(s, {}), [])
  assert.equal(planCli(w, { carry: 'pr' }).json.actions[0].kind, 'carry-trunk')
})

test('B2.7 carry "pr" when nothing was offered, or any other value, is bad-answers', (t) => {
  const level = world(t)
  level.rules([{ type: 'pull_request' }])
  const none = surveyOf(level)
  assert.equal(none.carry, null)
  assert.throws(() => buildPlan(none, { carry: 'pr' }), badAnswers)
  assert.equal(planCli(level, { carry: 'pr' }).json.stop, 'bad-answers')

  const s = surveyOf(carryWorld(t))
  assert.throws(() => buildPlan(s, { carry: 'yes' }), badAnswers)
  assert.throws(() => buildPlan(s, { carry: true }), badAnswers)
  assert.throws(() => buildPlan(none, { carry: 'keep-it' }), badAnswers)
})

test('B2.8 the trunk carry sorts after every deletion', (t) => {
  const s = surveyOf(carryWorld(t))
  const kinds = buildPlan(s, { carry: 'pr', merged: 'all' }).map((a) => a.kind)
  assert.deepEqual(kinds, ['delete-local', 'carry-trunk'])
})

// #857: a branch whose PR status nobody could read may have an open PR, so it is never offered for deletion and naming it in an answer is refused —
// whichever way the lookup came to nothing. `stale4` is the branch with the open PR; three lookups before it time out, so its own is never made.
const openPr4 = { sleepMs: 0, exit: 0, stdout: `${JSON.stringify([{ number: 4, state: 'OPEN', headRefOid: 'a'.repeat(40), baseRefName: 'main' }])}\n` }
const noRules = { 'rules/branches': { sleepMs: 0, exit: 0, stdout: '[]' } }
const UNREAD = {
  'three timeouts in a row': { gh: { sleepMs: 60_000, byArgs: { ...noRules, '--head stale4': openPr4 } }, why: 'gh failed' },
  'a failing gh': { gh: { exit: 1, byArgs: noRules }, why: 'gh failed' },
  'an answer that is not JSON': { gh: { stdout: 'not json', byArgs: noRules }, why: 'gh failed' },
  'no gh at all': { gh: null, why: 'gh absent' },
}
for (const [name, { gh, why }] of Object.entries(UNREAD)) {
  test(`T8.17 PR status unread (${name}): no stale, gone or superseded branch is offered, and a pick of one is refused (R48)`, (t) => {
    const w = world(t)
    const stale = ['stale1', 'stale2', 'stale3', 'stale4']
    for (const b of stale) branch(w, b, { daysAgo: 40, push: true })
    branch(w, 'x-gone', { push: true })
    w.git(w.b, 'push', 'origin', '--delete', 'x-gone')
    w.git(w.a, 'fetch', '--prune', 'origin')
    // Superseded: its one file is identical on the trunk, inside a commit that also carries another one.
    branch(w, 'y-sup')
    fs.writeFileSync(path.join(w.a, 'y-sup.txt'), 'y-sup\n')
    w.git(w.a, 'add', 'y-sup.txt')
    w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'squash' })
    w.git(w.a, 'push', 'origin', 'main')
    if (gh) w.stub('gh', gh)

    const result = w.cli(w.a, ['survey', '--auto-merged', '--auto-clean'], name.startsWith('three') ? { GIT_SYNC_GH_TIMEOUT_MS: '700' } : {})
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const s = result.json
    assert.deepEqual(questions(s).filter((q) => /^(asked|superseded|merged)/.test(q.id)), [])
    assert.deepEqual(s.auto, {})
    for (const b of [...stale, 'x-gone']) {
      const rec = s.branches.find((r) => r.name === b)
      assert.equal(rec.bucket, 'protected', b)
      assert.ok(rec.reason.endsWith(`; PR status unknown (${why})`), rec.reason)
    }
    assert.ok(!w.calls().some((c) => name.startsWith('three') && c.argv.includes('stale4')), 'stale4 was looked up after three timeouts')

    const tips = () => w.git(w.a, 'for-each-ref', 'refs/heads', 'refs/remotes/origin')
    const before = tips()
    for (const answers of [{ asked: ['stale4'] }, { asked: ['x-gone'] }, { superseded: ['y-sup'] }]) {
      const planned = planCli(w, answers)
      assert.equal(planned.status, 2, JSON.stringify(answers))
      assert.equal(planned.json.stop, 'bad-answers')
      w.cli(w.a, ['apply'])
    }
    assert.equal(tips(), before)
  })
}

test('T8.18 mirror: once gh answers that there is no PR, or the remote is not GitHub, a stale branch is offered', (t) => {
  for (const host of ['github.com', 'gitlab.com']) {
    const w = world(t, { host })
    branch(w, 'stale', { daysAgo: 40 })
    if (host === 'github.com') w.rules([])
    assert.deepEqual(byId(surveyOf(w), 'asked:0').options.map((o) => o.label), ['stale', 'Keep all'], host)
  }
})
