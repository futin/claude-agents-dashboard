// Tests for `--source github` (design.md §5, R66): a branch named after a GitHub issue goes, with its clean worktrees, once that issue is done. That is a fact
// of its own beside the bucket, never a merge proof. `gh` is always world.mjs's stub, so every answer about an issue is planted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repo, ghStatus, issueNumberOf, issueLookup, issueHold, rounds, buildPlan, Stop } from '../tools/git-sync.mjs'
import { world, issueNode } from './world.mjs'

const isIssueCall = (call) => call.name === 'gh' && call.argv[1] === 'graphql' && call.argv.some((arg) => /^n\d+=/.test(arg))
const issueCalls = (w) => w.calls().filter(isIssueCall)
const askedNumbers = (call) => call.argv.map((arg) => /^n\d+=(\d+)$/.exec(arg)).filter(Boolean).map((m) => Number(m[1]))
const at = (w, name) => path.join(w.root, 'wt', name)
const survey = (w, ...flags) => {
  const { status, stderr, json } = w.cli(w.a, ['survey', ...flags])
  assert.equal(status, 0, stderr)
  return json
}

// Commits in one git call, however many: ref (a branch name, or a full ref) to the age of its one commit in days. Each touches a file of its own and starts at
// `from`. A branch made this way has no "Created from" in its reflog, which only a merged one needs (R50).
function plant(w, ages, { from = 'main' } = {}) {
  const base = w.git(w.a, 'rev-parse', from)
  const now = Math.floor(Date.now() / 1000)
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`
  const stream = Object.entries(ages).map(([name, days]) => {
    const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`
    const committer = `committer Git Sync Test <git-sync-test@example.com> ${Math.floor(now - days * 86_400)} +0000`
    return `commit ${ref}\n${committer}\n${data(`work on ${name}`)}from ${base}\nM 100644 inline ${name}.txt\n${data(name)}`
  })
  w.gitIn(w.a, stream.join('\n'), 'fast-import', '--quiet')
}

const openPr = (number) => [{ number, state: 'OPEN', headRefOid: 'a'.repeat(40), baseRefName: 'main' }]
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i)

test('IS1 issueNumberOf: the number that starts the last segment of a branch name, and nothing that only looks like one', () => {
  const names = {
    'backlog/864': 864, 'execute/628': 628, 'fix/127-probe-wildcard-keys': 127, 864: 864, '864-again': 864, 'a/b/12': 12, 'x/999999999': 999999999, 'release/2026-12': 2026,
    'backlog/0864': null, 'backlog/0': null, 'x/1000000000': null, 'fix/2026-12-01-rerun': null, '2026-12-01': null, 'mongoose-9-upgrade': null,
    '864/feature': null, 'backlog/864x': null, 'backlog/864_x': null, 'feat/x': null,
  }
  for (const [name, number] of Object.entries(names)) assert.equal(issueNumberOf(name), number, name)
})

test('IS2 one call for a mixed group: only a completed issue is an object, "not an issue closed as completed" is null, and no answer is no key', (t) => {
  const w = world(t)
  w.ghKnows({}, {
    issues: {
      864: { ...issueNode(), createdAt: '2026-11-01T08:00:00Z', closedAt: '2026-12-01T10:00:30Z' },
      865: { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null },
      866: issueNode({ stateReason: 'NOT_PLANNED' }),
      867: issueNode({ stateReason: 'DUPLICATE' }),
      868: { __typename: 'PullRequest' },
      870: 'gap',
      871: { ...issueNode(), closedAt: 'soon' },
    },
  })

  const answers = issueLookup(repo(w.a, { env: w.env }), range(864, 8))
  assert.deepEqual([...answers], [
    [864, { createdAt: Date.UTC(2026, 10, 1, 8) / 1000, closedAt: Date.UTC(2026, 11, 1, 10, 0, 30) / 1000 }],
    [865, null], [866, null], [867, null], [868, null], [869, null],
  ])

  const calls = w.calls()
  assert.equal(calls.length, 1)
  const [{ argv }] = calls
  for (const arg of ['n0=864', 'owner={owner}', 'name={repo}']) assert.equal(argv[argv.indexOf(arg) - 1], '-F', arg)
})

test('IS3 51 numbers are two calls, the second with one number, and all 51 have an answer', (t) => {
  const w = world(t)
  const numbers = range(1, 51)
  w.ghKnows({}, { issues: Object.fromEntries(numbers.map((n) => [n, issueNode()])) })

  const answers = issueLookup(repo(w.a, { env: w.env }), numbers)
  assert.deepEqual([...answers.keys()], numbers)
  assert.ok([...answers.values()].every((answer) => answer !== null))
  assert.deepEqual(issueCalls(w).map(askedNumbers), [range(1, 50), [51]])
})

test('IS4 a group that fails is not asked again, and the next group still is', (t) => {
  const w = world(t)
  w.ghKnows({}, { issueCall: 'exit' })

  assert.equal(issueLookup(repo(w.a, { env: w.env }), range(1, 51)).size, 0)
  assert.equal(w.calls().length, 2)
})

test('IS5 nothing starts for a remote that is not GitHub or once gh was found absent, and a gh that always hangs is asked three times (R47)', (t) => {
  const lab = world(t, { host: 'gitlab.com' })
  lab.ghKnows({}, { issues: { 864: issueNode() } })
  assert.equal(issueLookup(repo(lab.a, { env: lab.env }), [864]).size, 0)
  assert.deepEqual(lab.calls(), [])

  const none = world(t)
  const r = repo(none.a, { env: none.env })
  assert.equal(ghStatus(r), 'absent')
  none.ghKnows({}, { issues: { 864: issueNode() } })
  assert.equal(issueLookup(r, [864]).size, 0)
  assert.deepEqual(none.calls(), [])

  // A shell script, not the node stub: every call must reach the log before a short timeout ends it.
  const slow = world(t)
  const log = path.join(slow.root, 'gh.log')
  const file = path.join(slow.root, 'stubs', 'gh')
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = warm ] && exit 0\necho "$1 $2" >> '${log}'\nexec /bin/sleep 60\n`, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  spawnSync(file, ['warm'])
  assert.equal(issueLookup(repo(slow.a, { env: { ...slow.env, GIT_SYNC_GH_TIMEOUT_MS: '500' } }), range(1, 201)).size, 0)
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), Array(3).fill('api graphql'))
})

const FRESH = (n) => `issue #${n} closed less than 24 hours ago`
const LATE = (n) => `issue #${n} closed, but the branch has a later commit`
const EARLY = (n) => `issue #${n} closed, but the branch is older than the issue`
const DIRTY = (n) => `issue #${n} closed, but its worktree has uncommitted or ignored files`

test('IS6 issueHold: a day after the closing, both ends of the issue included, the first reason that applies', () => {
  const closed = { createdAt: 500000, closedAt: 1000000 }
  const cases = [
    [1086400, [1000000], null], [1086400, [500000], null], [1086400, [1000001], LATE(7)], [1086400, [499999], EARLY(7)],
    [1086400, [600000, 1000001], LATE(7)], [1086400, [499999, 1000001], LATE(7)],
    [1086399, [600000], FRESH(7)], [1086399, [1000001], FRESH(7)],
    [999000, [600000], FRESH(7)], // a clock behind GitHub's
  ]
  for (const [now, dates, want] of cases) assert.equal(issueHold(7, closed, dates, now), want, `${now} ${dates}`)
})

test('IS7 survey --source github: only a branch that passes every line is done, a kept one says why, and without the flag nothing is there', (t) => {
  const w = world(t)
  const { git, a } = w
  // Merged and unstarted are told apart by the reflog, so these two are made the way a user makes them.
  git(a, 'switch', '-c', 'landed/820')
  w.commit(a, { file: 'landed.txt', content: 'landed\n', msg: 'landed', daysAgo: 10 })
  git(a, 'switch', 'main')
  git(a, 'merge', '--ff-only', 'landed/820')
  git(a, 'worktree', 'add', '-b', 'new/821', at(w, '821'), 'main')
  plant(w, {
    'done/801': 10, 'done/802': 10, 'done/803': 10, 'done/804': 45, 'done/805': 10, 'open/811': 10, 'gone/812': 10, 'fresh/813': 10, 'late/814': 1, 'late/815': 10,
    'early/816': 100, 'review/817': 10, 'lock/818': 10, 'refs/tmp/819': 10, 'dirty/822': 10, 'twice/823': 10, 'late/801-again': 1, plain: 10,
  })
  plant(w, { 'refs/tmp/815': 1 }, { from: 'late/815' })
  git(a, 'push', 'origin', 'main', 'done/803', 'refs/tmp/819:refs/heads/other/819', 'refs/tmp/815:refs/heads/late/815')
  for (const name of ['done/802', 'done/804', 'done/805', 'lock/818', 'dirty/822', 'twice/823']) git(a, 'worktree', 'add', at(w, name.split('/')[1]), name)
  git(a, 'worktree', 'add', '-f', at(w, '823-dirty'), 'twice/823')
  fs.rmSync(at(w, '805'), { recursive: true })
  git(a, 'worktree', 'lock', at(w, '818'))
  fs.appendFileSync(path.join(a, '.git/info/exclude'), '.env\n')
  fs.writeFileSync(path.join(at(w, '822'), '.env'), 'KEY=1\n')
  fs.writeFileSync(path.join(at(w, '823-dirty'), 'notes.txt'), 'notes\n')
  const issues = Object.fromEntries(range(801, 23).map((n) => [n, issueNode()]))
  delete issues[812]
  w.ghKnows({ 'review/817': openPr(5) }, {
    issues: { ...issues, 811: { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null }, 813: issueNode({ closedDaysAgo: 0.5 }) },
  })

  const s = survey(w, '--source', 'github')
  const recs = new Map(s.branches.map((b) => [b.name, b]))
  assert.deepEqual(s.issueDoneSet, ['done/801', 'done/802', 'done/803', 'done/804', 'done/805'])
  assert.deepEqual(s.issueWarnings, [])
  assert.deepEqual(s.autoModes, { merged: false, clean: false, source: 'github' })
  const kept = {
    'open/811': null, 'gone/812': null, 'fresh/813': FRESH(813), 'late/814': LATE(814), 'late/815': LATE(815), 'early/816': EARLY(816), 'review/817': null,
    'lock/818': null, 'other/819': null, 'landed/820': null, 'new/821': null, 'dirty/822': DIRTY(822), 'twice/823': DIRTY(823), 'late/801-again': LATE(801),
  }
  for (const [name, why] of Object.entries(kept)) {
    const rec = recs.get(name)
    assert.deepEqual(rec.issue, { number: Number(/\d+/.exec(name)[0]), done: false, why }, name)
    if (why === null) assert.doesNotMatch(rec.reason, /issue #/, name)
    else assert.ok(rec.reason.endsWith(`; ${why}`), `${name}: ${rec.reason}`)
  }
  for (const name of s.issueDoneSet) {
    assert.deepEqual(recs.get(name).issue, { number: Number(name.slice(5)), done: true, why: null }, name)
    assert.doesNotMatch(recs.get(name).reason, /issue #/, name)
  }
  assert.ok(!('issue' in recs.get('plain')))
  const buckets = {
    'done/804': 'abandoned', 'early/816': 'abandoned', 'review/817': 'protected', 'lock/818': 'protected', 'landed/820': 'merged', 'new/821': 'merged',
  }
  for (const [name, bucket] of Object.entries(buckets)) assert.equal(recs.get(name).bucket, bucket, name)
  assert.ok(s.mergedSet.includes('landed/820'))
  assert.equal(recs.get('new/821').unstarted, true)
  assert.deepEqual(issueCalls(w).map((call) => askedNumbers(call).sort()), [[...range(801, 5), ...range(811, 8), 822, 823]], '819, 820 and 821 are not asked')

  const plain = survey(w)
  assert.ok(!('issueDoneSet' in plain) && !('issueWarnings' in plain))
  assert.ok(plain.branches.every((b) => !('issue' in b) && !/issue #/.test(b.reason)))
  assert.deepEqual(plain.autoModes, { merged: false, clean: false })
  assert.equal(issueCalls(w).length, 1)
})

test('IS8 a branch whose pull requests could not be read is not done, whatever its issue says', (t) => {
  const w = world(t)
  plant(w, { 'fix/801': 10, 'fix/802': 1 })
  w.ghKnows({}, { graphql: 'exit', prList: 'exit', issues: { 801: issueNode(), 802: issueNode() } })

  const s = survey(w, '--source', 'github')
  assert.deepEqual(s.issueDoneSet, [])
  assert.deepEqual(s.branches.map(({ bucket, reason, issue }) => ({ bucket, reason, issue })), [
    { bucket: 'active', reason: 'recent; PR status unknown (gh failed)', issue: { number: 801, done: false, why: null } },
    { bucket: 'active', reason: `recent; PR status unknown (gh failed); ${LATE(802)}`, issue: { number: 802, done: false, why: LATE(802) } },
  ])
})

test('IS9 the survey says when the issue check was off and how many issues got no answer', (t) => {
  const lab = world(t, { host: 'gitlab.com' })
  plant(lab, { 'fix/801': 10 })
  lab.ghKnows({}, { issues: { 801: issueNode() } })
  const off = survey(lab, '--source', 'github')
  assert.deepEqual(off.issueWarnings, ['issue check was off: origin is not on GitHub'])
  assert.deepEqual([off.issueDoneSet, off.branches[0].issue], [[], { number: 801, done: false, why: null }])
  assert.deepEqual(lab.calls(), [])

  const w = world(t)
  assert.deepEqual(survey(w, '--source', 'github').issueWarnings, ['issue check was off: gh absent'], 'no branch but the trunk')
  plant(w, { 'a/801': 10, 'b/801': 10, 'c/802': 10, 'd/803': 10 })
  const absent = survey(w, '--source', 'github')
  assert.deepEqual([absent.issueWarnings, absent.issueDoneSet], [['issue check was off: gh absent'], []])
  assert.deepEqual(w.calls(), [])

  w.ghKnows({}, { issueCall: 'exit' })
  const failed = survey(w, '--source', 'github')
  assert.deepEqual([failed.issueWarnings, failed.issueDoneSet], [['issue check gave no answer for 3 issue(s)'], []])

  w.ghKnows({}, { issues: { 801: issueNode(), 802: 'gap', 803: issueNode() } })
  const gap = survey(w, '--source', 'github')
  assert.deepEqual([gap.issueWarnings, gap.issueDoneSet], [['issue check gave no answer for 1 issue(s)'], ['a/801', 'b/801', 'd/803']])
})

test('IS10 --source takes the one value github, spaced or with an equals sign, and belongs to survey', (t) => {
  const w = world(t)
  const wrong = [
    ['survey', '--source'], ['survey', '--source', 'gitlab'], ['survey', '--source=gitlab'], ['survey', '--source='], ['survey', '--source', '--auto-clean'],
    ['plan', '--source', 'github'], ['preflight', '--source=github'],
  ]
  for (const args of wrong) {
    const { status, stdout, stderr } = w.cli(w.a, args)
    assert.deepEqual([status, stdout], [1, ''], args.join(' '))
    assert.match(stderr, /^Usage: .*\[--source github\]/, args.join(' '))
    assert.match(stderr, /--source belongs to survey and takes one value: github\n$/, args.join(' '))
  }
  w.ghKnows({})
  assert.deepEqual(survey(w, '--source=github', '--auto-clean').autoModes, { merged: false, clean: true, source: 'github' })
})

const [LOCAL, REMOTE, HEAD] = ['1', '2', '3'].map((c) => c.repeat(40))
const WT = '/wt/864'
// One done branch in one clean worktree, as `survey` hands it to `rounds` and `buildPlan`; `rec` and `top` change the record and the survey around it.
const doneSurvey = (rec = {}, top = {}) => ({
  trunk: 'main', downgraded: false, carry: null, stashes: [], mergedSet: [], issueDoneSet: ['backlog/864'], issueWarnings: [],
  branches: [{
    name: 'backlog/864', bucket: 'abandoned', proof: null, reason: 'r', unpushed: null, superseded: null, offTrunk: 1,
    local: { sha: LOCAL, date: 0, upstream: null, gone: false, ahead: 1 }, remote: { sha: REMOTE, date: 0 },
    issue: { number: 864, done: true, why: null }, ...rec,
  }],
  worktrees: [{ path: WT, branch: 'backlog/864', head: HEAD, dirty: 0, locked: false, prunable: false, inProgress: null }],
  ...top,
})
const ALL_MODES = { merged: true, clean: true, source: 'github' }
const DONE_ACTIONS = [
  { kind: 'remove-worktree', target: WT, expectTip: HEAD, force: false, expectDirty: 0, basis: 'issue-done', issue: 864, branch: 'backlog/864' },
  { kind: 'delete-remote', target: 'backlog/864', expectTip: REMOTE, basis: 'issue-done', issue: 864, localTip: LOCAL },
  { kind: 'delete-local', target: 'backlog/864', expectTip: LOCAL, basis: 'issue-done', issue: 864 },
]

test('IS11 a done branch is in no question whatever its bucket, and goes once: worktree, remote copy, local branch', () => {
  const local = { sha: LOCAL, date: 0, upstream: null, gone: false, ahead: 0 }
  const cases = [
    [{}, DONE_ACTIONS],
    [{ bucket: 'superseded', superseded: { files: 1 }, offTrunk: null }, DONE_ACTIONS],
    [{ bucket: 'active', unpushed: 'ahead' }, DONE_ACTIONS],
    [{ bucket: 'gone-unproven', local: { ...local, gone: true, ahead: null }, remote: null }, [DONE_ACTIONS[0], DONE_ACTIONS[2]]],
    [{ bucket: 'active', unpushed: 'local-only', local, remote: null }, [DONE_ACTIONS[0], DONE_ACTIONS[2]]],
  ]
  for (const [rec, want] of cases) {
    const sv = doneSurvey(rec)
    const r = rounds(sv, ALL_MODES)
    const label = JSON.stringify(rec)
    assert.deepEqual(r.auto, { issueDone: ['backlog/864'] }, label)
    assert.deepEqual([r.rounds, r.unattended], [[], {}], label)
    assert.deepEqual(buildPlan(sv, r.auto), want, label)
  }
  assert.ok(!('issueDone' in rounds(doneSurvey({}, { issueDoneSet: [] }), ALL_MODES).auto))
})

test('IS12 bad-answers: issueDone names only the set, and no other answer may name a branch of the set or its worktree', () => {
  const stopped = (why) => (err) => err instanceof Stop && err.stop === 'bad-answers' && err.detail.why === why
  const other = { ...doneSurvey().branches[0], name: 'feat/x', issue: undefined }
  const sv = doneSurvey({}, { branches: [...doneSurvey().branches, other] })
  assert.throws(() => buildPlan(sv, { issueDone: ['feat/x'] }), stopped('issueDone names a branch it was not offered'))
  const buckets = { superseded: { bucket: 'superseded' }, asked: { bucket: 'abandoned' }, push: { bucket: 'active', unpushed: 'ahead' } }
  for (const [key, rec] of Object.entries(buckets)) {
    assert.throws(() => buildPlan(doneSurvey(rec), { [key]: ['backlog/864'] }), stopped(`${key} names a branch it was not offered`), key)
  }
  assert.throws(() => buildPlan(doneSurvey(), { worktrees: { [WT]: 'remove' } }), stopped('worktrees names something it was not offered'))
})

test('IS13 a downgraded repo keeps the copy on origin', () => {
  assert.deepEqual(buildPlan(doneSurvey({}, { downgraded: true }), { issueDone: ['backlog/864'] }), [DONE_ACTIONS[0], DONE_ACTIONS[2]])
})

test('IS14 through the CLI: a merged branch keeps its own question and basis whatever its issue says, and the done ones are in no question', (t) => {
  const w = world(t)
  const { git, a } = w
  git(a, 'switch', '-c', 'landed/820')
  w.commit(a, { file: 'landed.txt', content: 'landed\n', msg: 'landed', daysAgo: 10 })
  git(a, 'switch', 'main')
  git(a, 'merge', '--ff-only', 'landed/820')
  plant(w, { 'old/830': 45, 'solo/831': 10, 'tree/832': 10 })
  git(a, 'push', 'origin', 'main', 'tree/832')
  git(a, 'worktree', 'add', at(w, '832'), 'tree/832')
  w.ghKnows({}, { issues: { 820: issueNode(), 830: issueNode(), 831: issueNode(), 832: issueNode() } })
  // Every branch and worktree the questions name, as an option label or in a `worktree:` id.
  const named = (s) => s.rounds.flat().flatMap((q) => [...q.options.map((o) => o.label), q.id])
  const plan = (answers) => {
    const { status, json, stderr } = w.cli(a, ['plan', '--answers', '-'], {}, { input: JSON.stringify(answers) })
    assert.equal(status, 0, stderr)
    return json.actions
  }
  const tree = fs.realpathSync(at(w, '832'))

  const s = survey(w, '--source', 'github')
  assert.deepEqual([s.mergedSet, s.issueDoneSet], [['landed/820'], ['old/830', 'solo/831', 'tree/832']])
  assert.deepEqual(named(s).filter((x) => /830|831|832/.test(x)), [])
  const kept = plan({ merged: 'none' })
  assert.deepEqual(kept.map((x) => [x.kind, x.target, x.basis]), [
    ['remove-worktree', tree, 'issue-done'], ['delete-remote', 'tree/832', 'issue-done'],
    ['delete-local', 'old/830', 'issue-done'], ['delete-local', 'solo/831', 'issue-done'], ['delete-local', 'tree/832', 'issue-done'],
  ])
  assert.deepEqual(plan({ merged: 'all' }).filter((x) => x.target === 'landed/820').map((x) => [x.kind, x.basis]), [['delete-local', 'merged']])

  const asked = named(survey(w))
  for (const name of ['old/830', 'solo/831', `worktree:${tree}`]) assert.ok(asked.includes(name), name)
})
