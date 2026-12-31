// Tests for R83 (design.md): GitHub closes an open PR when the branch it is based on is deleted, so no branch on origin goes while one uses it as its base, or
// while that cannot be told. Asked by `survey` and again by `apply` right before the push. `gh` is always world.mjs's stub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { world, issueNode } from './world.mjs'

const BASE = 'feat/base'

function phase(w, ...args) {
  const { status, stderr, stdout, json } = w.cli(w.a, args)
  assert.equal(status, 0, stderr + stdout)
  return json
}

// An open PR from some other branch into `base`.
const childOf = (base, number = 9) => ({ 'feat/child': [{ number, state: 'OPEN', headRefOid: 'a'.repeat(40), baseRefName: base }] })

// A branch with one commit, pushed; with `merged`, landed on the published trunk so git's own proof holds.
function branch(w, name, { merged = true, daysAgo } = {}) {
  w.git(w.a, 'checkout', '-b', name)
  const tip = w.commit(w.a, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  w.git(w.a, 'push', '-u', 'origin', name)
  w.git(w.a, 'checkout', 'main')
  if (merged) {
    w.git(w.a, 'merge', '--ff-only', name)
    w.git(w.a, 'push', 'origin', 'main')
  }
  return tip
}

function plan(w, answers) {
  const file = path.join(w.root, 'answers.json')
  fs.writeFileSync(file, JSON.stringify(answers))
  return phase(w, 'plan', '--answers', file).actions.map((a) => [a.kind, a.target])
}

const record = (survey, name) => survey.branches.find((b) => b.name === name)
const tipOf = (w, dir, ref) => w.git(dir, 'for-each-ref', '--format=%(objectname)', ref)
const localTip = (w, name) => tipOf(w, w.a, `refs/heads/${name}`)
const originTip = (w, name) => tipOf(w, w.origin, `refs/heads/${name}`)
const outcomes = (json) => json.results.map((r) => [r.kind, r.status, r.reason])
const isBaseCall = (call) => call.name === 'gh' && (call.argv.includes('--base') || call.argv.some((arg) => /^d\d+=/.test(arg)))
const BOTH_DONE = [['delete-remote', 'done', null], ['delete-local', 'done', null]]

test('B1 a merged branch that an open PR uses as its base is kept, local and on origin, and the report names the PR', (t) => {
  const w = world(t)
  const tip = branch(w, BASE)
  branch(w, 'feat/free') // the mirror case: no PR is based on it
  w.ghKnows(childOf(BASE))

  const survey = phase(w, 'survey')
  assert.equal(record(survey, BASE).bucket, 'protected')
  assert.match(record(survey, BASE).reason, /merged.*; open PR #9 uses it as its base$/)
  assert.deepEqual(survey.mergedSet, ['feat/free'])
  assert.deepEqual(plan(w, { merged: 'all' }), [['delete-remote', 'feat/free'], ['delete-local', 'feat/free']])

  assert.deepEqual(outcomes(phase(w, 'apply')), BOTH_DONE)
  assert.equal(originTip(w, BASE), tip)
  assert.equal(localTip(w, BASE), tip)
  assert.match(phase(w, 'report').markdown, /- feat\/base \(protected\): .*open PR #9 uses it as its base/)
})

test('B2 a PR into the branch that is closed or merged holds nothing', (t) => {
  const w = world(t)
  branch(w, BASE)
  const done = (number, state) => ({ number, state, headRefOid: 'a'.repeat(40), baseRefName: BASE })
  w.ghKnows({ 'feat/child': [done(9, 'MERGED'), done(10, 'CLOSED')] })

  assert.deepEqual(phase(w, 'survey').mergedSet, [BASE])
  plan(w, { merged: 'all' })
  assert.deepEqual(outcomes(phase(w, 'apply')), BOTH_DONE)
  assert.equal(originTip(w, BASE), '')
})

test('B3 the list cannot be read: the merged branch is kept and the reason says so', (t) => {
  const w = world(t)
  const tip = branch(w, BASE)
  w.ghKnows({}, { baseCall: 'exit' })

  const survey = phase(w, 'survey')
  assert.equal(record(survey, BASE).bucket, 'protected')
  assert.match(record(survey, BASE).reason, /could not read whether an open PR uses it as its base \(gh failed\)$/)
  assert.deepEqual(survey.mergedSet, [])
  assert.match(phase(w, 'report').markdown, /could not read whether an open PR uses it as its base \(gh failed\)/)
  assert.equal(originTip(w, BASE), tip)
})

test('B4 gh absent: a branch with a copy on origin is kept, one that is only local still goes', (t) => {
  const w = world(t)
  branch(w, BASE)
  w.git(w.a, 'branch', 'feat/local', 'main~0')

  const survey = phase(w, 'survey')
  assert.equal(record(survey, BASE).bucket, 'protected')
  assert.match(record(survey, BASE).reason, /could not read whether an open PR uses it as its base \(gh absent\)$/)
  assert.deepEqual(survey.mergedSet, ['feat/local'])
  assert.match(phase(w, 'report').markdown, /gh absent: open-PR protection was off; .*no branch with a copy on origin was deleted/)
})

test('B5 a branch that is only on origin is held the same way', (t) => {
  const w = world(t)
  branch(w, BASE)
  w.git(w.a, 'branch', '-D', BASE)
  w.ghKnows(childOf(BASE))

  const survey = phase(w, 'survey')
  assert.equal(record(survey, BASE).bucket, 'protected')
  assert.deepEqual(survey.mergedSet, [])
})

test('B6 an unmerged branch that an open PR is based on is in no deletion question, superseded or old', (t) => {
  const w = world(t)
  branch(w, BASE, { merged: false, daysAgo: 40 })
  branch(w, 'feat/landed', { merged: false, daysAgo: 40 })
  w.commit(w.a, { file: 'feat/landed.txt', content: 'feat/landed\n', msg: 'the same change on main' })
  w.git(w.a, 'push', 'origin', 'main')
  w.ghKnows({ ...childOf(BASE), 'feat/other': childOf('feat/landed', 11)['feat/child'] })

  const survey = phase(w, 'survey')
  assert.deepEqual([record(survey, BASE).bucket, record(survey, 'feat/landed').bucket], ['protected', 'protected'])
  assert.match(record(survey, 'feat/landed').reason, /open PR #11 uses it as its base$/)
  assert.deepEqual(survey.rounds, [])
})

test('B7 an active branch keeps its bucket and can still be pushed', (t) => {
  const w = world(t)
  branch(w, BASE, { merged: false })
  w.git(w.a, 'checkout', BASE)
  w.commit(w.a, { file: 'more.txt', content: 'more\n', msg: 'more' })
  w.git(w.a, 'checkout', 'main')
  w.ghKnows(childOf(BASE))

  const survey = phase(w, 'survey')
  assert.equal(record(survey, BASE).bucket, 'active')
  assert.match(record(survey, BASE).reason, /; open PR #9 uses it as its base$/)
  assert.deepEqual(plan(w, { push: [BASE] }), [['push-branch', BASE]])
})

test('B8 a done issue does not delete the base of an open PR, nor a branch where that cannot be told', (t) => {
  for (const [prs, options] of [[childOf('fix/12-probe'), {}], [{}, { baseCall: 'exit' }]]) {
    const w = world(t)
    branch(w, 'fix/12-probe', { merged: false, daysAgo: 10 })
    w.ghKnows(prs, { ...options, issues: { 12: issueNode() } })

    const survey = phase(w, 'survey', '--source', 'github')
    assert.deepEqual(survey.issueDoneSet, [])
    assert.match(record(survey, 'fix/12-probe').reason, /uses it as its base/)
  }
})

test('B8b the mirror case of B8: with no PR based on it, the done issue takes the branch', (t) => {
  const w = world(t)
  branch(w, 'fix/12-probe', { merged: false, daysAgo: 10 })
  w.ghKnows({}, { issues: { 12: issueNode() } })

  assert.deepEqual(phase(w, 'survey', '--source', 'github').issueDoneSet, ['fix/12-probe'])
})

test('B9 a downgraded repo deletes nothing on origin: the question is not asked and the local branch goes', (t) => {
  const w = world(t)
  const tip = branch(w, BASE)
  w.git(w.a, 'config', 'git-sync.push', 'false')
  w.ghKnows(childOf(BASE))

  assert.deepEqual(phase(w, 'survey').mergedSet, [BASE])
  plan(w, { merged: 'all' })
  assert.deepEqual(outcomes(phase(w, 'apply')), [['delete-local', 'done', null]])
  assert.equal(originTip(w, BASE), tip)
  assert.deepEqual(w.calls().filter(isBaseCall), [])
})

test('B10 a PR opened on the branch after the plan: apply keeps both copies and the report names it', (t) => {
  const w = world(t)
  const tip = branch(w, BASE)
  w.ghKnows({})
  phase(w, 'survey')
  plan(w, { merged: 'all' })
  w.ghKnows(childOf(BASE))

  const result = phase(w, 'apply')
  assert.deepEqual(outcomes(result), [['delete-remote', 'skipped', 'base-of-open-pr'], ['delete-local', 'skipped', 'base-of-open-pr']])
  assert.equal(originTip(w, BASE), tip)
  assert.equal(localTip(w, BASE), tip)
  assert.match(phase(w, 'report').markdown, /- feat\/base \(merged\): planned delete skipped: base-of-open-pr \(an open PR uses it as its base\): PR #9/)
})

test('B11 the list cannot be read at apply time, gh failing or gone: both copies are kept', (t) => {
  const breakGh = {
    failing: (w) => w.ghKnows({}, { baseCall: 'exit' }),
    absent: (w) => fs.rmSync(path.join(w.root, 'stubs', 'gh')),
  }
  for (const [name, breakIt] of Object.entries(breakGh)) {
    const w = world(t)
    const tip = branch(w, BASE)
    w.ghKnows({})
    phase(w, 'survey')
    plan(w, { merged: 'all' })
    breakIt(w)

    const result = phase(w, 'apply')
    assert.deepEqual(outcomes(result), [['delete-remote', 'skipped', 'pr-base-unknown'], ['delete-local', 'skipped', 'pr-base-unknown']], name)
    assert.equal(originTip(w, BASE), tip, name)
    assert.equal(localTip(w, BASE), tip, name)
    assert.match(phase(w, 'report').markdown, /could not read whether an open PR uses it as its base/, name)
  }
})

test('B12 the lookup asks origin’s own repository, in one call for the group and one right before each deletion', (t) => {
  const w = world(t)
  branch(w, BASE)
  branch(w, 'feat/free')
  w.ghKnows({})

  phase(w, 'survey')
  const [group, ...more] = w.calls().filter(isBaseCall)
  assert.deepEqual(more, [])
  for (const arg of ['owner=example', 'name=demo', `d0=${BASE}`, 'd1=feat/free']) assert.ok(group.argv.includes(arg), arg)

  plan(w, { merged: 'all' })
  phase(w, 'apply')
  const single = w.calls().filter(isBaseCall).slice(1)
  assert.deepEqual(single.map(({ argv }) => [argv[argv.indexOf('--repo') + 1], argv[argv.indexOf('--base') + 1]]), [
    ['example/demo', BASE],
    ['example/demo', 'feat/free'],
  ])
})

test('B13 a group call that fails is asked again branch by branch', (t) => {
  const w = world(t)
  branch(w, BASE)
  branch(w, 'feat/free')
  w.ghKnows(childOf(BASE), { graphql: 'exit' })

  assert.deepEqual(phase(w, 'survey').mergedSet, ['feat/free'])
})
