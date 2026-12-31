// Tests for M7 (design.md §5, R79): a PR merged into a branch whose own PR later reached the trunk. One level only, and every missing line keeps the branch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { repo, branchRecords } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const ALL = ['--auto-merged', '--auto-clean', '--no-questions']
const LEFT = [['delete-remote', 'skipped', 'not-merged-on-origin'], ['delete-local', 'skipped', 'not-merged-on-origin']]
const GONE = [['delete-remote', 'done', null], ['delete-local', 'done', null]]

function commitFiles(w, dir, files, msg) {
  for (const [file, content] of files) {
    fs.writeFileSync(path.join(dir, file), content)
    w.git(dir, 'add', '-A', '--', file)
  }
  w.git(dir, 'commit', '-m', msg)
  return w.git(dir, 'rev-parse', 'HEAD')
}

// One commit on a's main, published.
function land(w, files, msg) {
  w.git(w.a, 'checkout', 'main')
  const sha = commitFiles(w, w.a, files, msg)
  w.git(w.a, 'push', 'origin', 'main')
  return sha
}

function cliOk(w, args) {
  const result = w.cli(w.a, args)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

const record = (w, name) => branchRecords(repo(w.a, { env: w.env })).find((rec) => rec.name === name)
const pr = (number, headRefOid, extra = {}) => ({ number, state: 'MERGED', headRefOid, baseRefName: 'main', ...extra })
const verdict = (w, name = 'feat/child') => [record(w, name).bucket, record(w, name).proof]

// survey → plan with nothing answered.
function planned(w) {
  cliOk(w, ['survey', ...ALL])
  const answers = path.join(w.root, 'answers.json')
  fs.writeFileSync(answers, '{}')
  cliOk(w, ['plan', '--answers', answers])
}
const applied = (w) => cliOk(w, ['apply']).results.map((r) => [r.kind, r.status, r.reason])

// `child` is merged into `base` as PR #first, and `base` into main as PR #second. Main gets the content as a later review left it, beside another file, so no
// proof of git's own holds. With `ahead`, PR #first has one commit more than the branch.
function addStack(w, { base = 'feat/base', child = 'feat/child', numbers = [7, 8], file = 'child.txt', ahead = false } = {}) {
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'checkout', '-b', base)
  w.git(w.a, 'checkout', '-b', child)
  const tip = commitFiles(w, w.a, [[file, 'child\n']], 'fix: child')
  w.git(w.a, 'push', '-u', 'origin', child)
  let head = tip
  if (ahead) {
    w.git(w.a, 'checkout', '--detach')
    head = commitFiles(w, w.a, [[file, 'child, more\n']], 'fix: more')
  }
  w.git(w.a, 'push', 'origin', `${head}:refs/pull/${numbers[0]}/head`)
  w.git(w.a, 'checkout', base)
  const merge = commitFiles(w, w.a, [[file, ahead ? 'child, more\n' : 'child\n']], `fix: child (#${numbers[0]})`)
  const baseHead = commitFiles(w, w.a, [[file, 'child, after review\n']], 'fix: review')
  w.git(w.a, 'push', 'origin', `${baseHead}:refs/pull/${numbers[1]}/head`)
  const landed = land(w, [[file, 'child, after review\n'], [`other-${file}`, 'other\n']], `feat: base (#${numbers[1]})`)
  w.git(w.a, 'branch', '-D', base)
  const first = pr(numbers[0], head, { baseRefName: base, mergeCommit: { oid: merge } })
  const second = pr(numbers[1], baseHead, { mergeCommit: { oid: landed } })
  return { tip, head, merge, baseHead, first, second }
}

function stacked(t, opts) {
  const w = world(t)
  return { w, ...addStack(w, opts) }
}

const known = ({ w, first, second }, opts) => w.ghKnows({ 'feat/child': [first], 'feat/base': [second] }, opts)
const tipsLeft = (w) => w.git(w.a, 'for-each-ref', '--format=%(refname)', 'refs/heads/feat', 'refs/remotes/origin/feat')

// As `oddReflog` in landed.test.mjs: the branch's reflog without its first entry, so that it no longer says that the branch committed anything.
function dropFirstEntry(w, name) {
  const log = path.join(w.a, '.git', 'logs', 'refs', 'heads', ...name.split('/'))
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').slice(1).join('\n'))
}

test('M7.1 a PR into a branch whose own PR reached the trunk proves the tip, and both sides go', (t) => {
  const s = stacked(t)
  known(s)
  const rec = record(s.w, 'feat/child')
  assert.deepEqual([rec.bucket, rec.proof, rec.local.proof, rec.remote.proof], ['merged', 'M7', 'M7', 'M7'])
  assert.equal(rec.reason, 'merged: PR #7 into feat/base, which PR #8 brought into main (M7)')
  planned(s.w)
  assert.deepEqual(applied(s.w), GONE)
  assert.equal(tipsLeft(s.w), '')
})

test("M7.2 a tip below the first PR's head is proven too", (t) => {
  const s = stacked(t, { ahead: true })
  assert.notEqual(s.head, s.tip)
  known(s)
  assert.deepEqual(verdict(s.w), ['merged', 'M7'])
})

test('M7.3 a branch renamed before its PR is proven through the commit lookup', (t) => {
  const s = stacked(t)
  s.w.ghKnows({ 'feat/base': [s.second] }, { commits: { [s.tip]: [s.first] } })
  assert.deepEqual(verdict(s.w), ['merged', 'M7'])
  planned(s.w)
  assert.deepEqual(applied(s.w), GONE)
})

test('M7.4 no proof: every line that is missing', (t) => {
  const s = stacked(t)
  const { w, tip, merge, first, second } = s
  const seed = w.git(w.a, 'rev-list', '--max-parents=0', 'main')
  const names = (one, two) => ({ 'feat/child': one, 'feat/base': two })
  const cases = {
    'the second PR is open': [names([first], [{ ...second, state: 'OPEN' }])],
    'the second PR is into another branch, two levels': [
      { ...names([first], [{ ...second, baseRefName: 'feat/other' }]), 'feat/other': [pr(9, second.headRefOid)] },
    ],
    'the second head is without the merge commit': [names([first], [{ ...second, headRefOid: seed }])],
    'the first PR is closed': [names([{ ...first, state: 'CLOSED' }], [second])],
    'the first head does not hold the tip': [names([{ ...first, headRefOid: merge }], [second])],
    'the first PR has no merge commit': [names([{ ...first, mergeCommit: null }], [second])],
    'the base has no PR': [names([first], [])],
    'the base gets no answer': [names([first], [second]), { graphql: 'exit' }],
    'the commit lookup fails and the first PR is only there': [names([], [second]), { commits: { [tip]: [first] }, commitCall: 'exit' }],
  }
  for (const [name, [prs, opts]] of Object.entries(cases)) {
    w.ghKnows(prs, opts)
    assert.deepEqual(verdict(w), ['active', null], name)
  }
})

test('M7.5 an open PR of the branch wins', (t) => {
  const s = stacked(t)
  s.w.ghKnows({ 'feat/child': [s.first, pr(10, s.tip, { state: 'OPEN' })], 'feat/base': [s.second] })
  assert.equal(record(s.w, 'feat/child').bucket, 'protected')
})

test('M7.6 apply asks again', (t) => {
  const s = stacked(t)
  known(s)
  planned(s.w)
  s.w.ghKnows({})
  assert.deepEqual(applied(s.w), LEFT)
  s.w.ghKnows({ 'feat/child': [s.first] })
  assert.deepEqual(applied(s.w), LEFT, "the base's PR alone is gone")
})

test('M7.8 a proof through the branch\'s own PR counts as its own work', (t) => {
  const s = stacked(t)
  dropFirstEntry(s.w, 'feat/child')
  known(s)
  const rec = record(s.w, 'feat/child')
  assert.deepEqual([rec.bucket, rec.proof, rec.unstarted], ['merged', 'M7', false])
  // Its own name has a stacked PR too, one that does not hold the tip; the proof comes from another branch's.
  s.w.ghKnows({ 'feat/child': [{ ...s.first, number: 6, headRefOid: s.merge }], 'feat/base': [s.second] }, { commits: { [s.tip]: [s.first] } })
  const other = record(s.w, 'feat/child')
  assert.deepEqual([other.proof, other.unstarted], ['M7', true], "another branch's PR does not say that this one was started")
})

test('M7.7 the base branches are asked about in one call', (t) => {
  const s = stacked(t)
  const other = addStack(s.w, { base: 'feat/base2', child: 'feat/child2', numbers: [11, 12], file: 'two.txt' })
  s.w.ghKnows({ 'feat/child': [s.first], 'feat/base': [s.second], 'feat/child2': [other.first], 'feat/base2': [other.second] })
  assert.deepEqual([verdict(s.w), verdict(s.w, 'feat/child2')], [['merged', 'M7'], ['merged', 'M7']])
  const before = s.w.calls().length
  branchRecords(repo(s.w.a, { env: s.w.env }))
  const argv = s.w.calls().slice(before).filter((c) => c.name === 'gh').map((c) => c.argv)
  const asked = (call, base) => call.some((arg) => new RegExp(`^b\\d+=${base}$`).test(arg))
  assert.equal(argv.filter((call) => asked(call, 'feat/base') || asked(call, 'feat/base2')).length, 1)
  assert.equal(argv.filter((call) => asked(call, 'feat/base') && asked(call, 'feat/base2')).length, 1)
  assert.equal(argv.filter((call) => call[0] === 'pr' && call.includes('--head')).length, 0)
})
