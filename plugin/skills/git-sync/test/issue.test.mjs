// Tests for `--source github` (design.md §5, R66): a branch named after a GitHub issue goes, with its clean worktrees, once that issue is done. That is a fact
// of its own beside the bucket, never a merge proof. `gh` is always world.mjs's stub, so every answer about an issue is planted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repo, ghStatus, issueNumberOf, issueLookup, issueHold, rounds, buildPlan, Stop } from '../tools/git-sync.mjs'
import { world, issueNode, OUTSIDER } from './world.mjs'

const isIssueCall = (call) => call.name === 'gh' && call.argv[1] === 'graphql' && call.argv.some((arg) => /^n\d+=/.test(arg))
const issueCalls = (w) => w.calls().filter(isIssueCall)
// The logins `calls` asks the permission of, one per call (R85).
const askedLogins = (calls) => calls.map((call) => /^repos\/\{owner\}\/\{repo\}\/collaborators\/(.+)\/permission$/.exec(call.argv[1])?.[1]).filter(Boolean)
const askedNumbers = (call) => call.argv.map((arg) => /^n\d+=(\d+)$/.exec(arg)).filter(Boolean).map((m) => Number(m[1]))
const at = (w, name) => path.join(w.root, 'wt', name)
const survey = (w, ...flags) => phase(w, 'survey', ...flags)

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

// One phase through the CLI; it must succeed.
const phase = (w, ...args) => {
  const { status, stderr, stdout, json } = w.cli(w.a, args)
  assert.equal(status, 0, stderr + stdout)
  return json
}
const outcomes = ({ results }) => results.map((r) => [r.kind, r.target, r.status, r.reason])
const branches = (w, dir) => w.git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n')

const openPr = (number) => [{ number, state: 'OPEN', headRefOid: 'a'.repeat(40), baseRefName: 'main' }]
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i)

test('IS1 issueNumberOf: the number that starts the last segment of a branch name, and nothing that only looks like one', () => {
  const names = {
    'backlog/864': 864, 'execute/628': 628, 'fix/127-probe-wildcard-keys': 127, 864: 864, '864-again': 864, 'a/b/12': 12, 'x/999999999': 999999999,
    'release/2026-12': 2026,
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
    [864, { createdAt: Date.UTC(2026, 10, 1, 8) / 1000, closedAt: Date.UTC(2026, 11, 1, 10, 0, 30) / 1000, byWriter: true }],
    [865, null], [866, null], [867, null], [868, null], [869, null],
  ])

  const calls = w.calls()
  assert.equal(calls.length, 2, 'the group, and the permission of its one closer')
  assert.deepEqual(askedLogins(calls), ['maintainer'])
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

const STRANGER = (n) => `issue #${n} closed, but not by someone with write access`
const FRESH = (n) => `issue #${n} closed less than 24 hours ago`
const LATE = (n) => `issue #${n} closed, but the branch has a later commit`
const EARLY = (n) => `issue #${n} closed, but the branch is older than the issue`
const IGNORED = (n) => `issue #${n} closed, but its worktree has ignored files`
const EDITED = (n) => `issue #${n} closed, but its worktree has a file changed after the issue closed`

test('IS6 issueHold: closed by a writer, a day after the closing, both ends of the issue included, the first reason that applies', () => {
  const closed = { createdAt: 500000, closedAt: 1000000, byWriter: true }
  const cases = [
    [1086400, [1000000], null], [1086400, [500000], null], [1086400, [1000001], LATE(7)], [1086400, [499999], EARLY(7)],
    [1086400, [600000, 1000001], LATE(7)], [1086400, [499999, 1000001], LATE(7)],
    [1086399, [600000], FRESH(7)], [1086399, [1000001], FRESH(7)],
    [999000, [600000], FRESH(7)], // a clock behind GitHub's
  ]
  for (const [now, dates, want] of cases) assert.equal(issueHold(7, closed, dates, now), want, `${now} ${dates}`)
  // R85: only an exact yes counts, and it comes first.
  for (const byWriter of [false, undefined, 'write']) {
    for (const [now, dates] of cases) assert.equal(issueHold(7, { ...closed, byWriter }, dates, now), STRANGER(7), `${byWriter} ${now} ${dates}`)
  }
})

test('IS7 survey --source github: only a branch that passes every line is done, a kept one says why, and no flag adds nothing', (t) => {
  const w = world(t)
  const { git, a } = w
  // Merged and unstarted are told apart by the reflog, so these two are made the way a user makes them.
  git(a, 'switch', '-c', 'landed/820')
  w.commit(a, { file: 'landed.txt', content: 'landed\n', msg: 'landed', daysAgo: 10 })
  git(a, 'switch', 'main')
  git(a, 'merge', '--ff-only', 'landed/820')
  git(a, 'worktree', 'add', '-b', 'new/821', at(w, '821'), 'main')
  plant(w, {
    'done/801': 10, 'done/802': 10, 'done/803': 10, 'done/804': 45, 'done/805': 10, 'open/811': 10, 'gone/812': 10, 'fresh/813': 10, 'late/814': 1,
    'late/815': 10, 'early/816': 100, 'review/817': 10, 'lock/818': 10, 'refs/tmp/819': 10, 'dirty/822': 10, 'twice/823': 10, 'late/801-again': 1, plain: 10,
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
  assert.deepEqual(s.issueDoneSet, ['done/801', 'done/802', 'done/803', 'done/804', 'done/805', 'other/819'])
  assert.deepEqual(s.issueWarnings, [])
  assert.deepEqual(s.autoModes, { merged: false, clean: false, source: 'github' })
  const kept = {
    'open/811': null, 'gone/812': null, 'fresh/813': FRESH(813), 'late/814': LATE(814), 'late/815': LATE(815), 'early/816': EARLY(816), 'review/817': null,
    'lock/818': null, 'landed/820': null, 'new/821': null, 'dirty/822': IGNORED(822), 'twice/823': EDITED(823), 'late/801-again': LATE(801),
  }
  for (const [name, why] of Object.entries(kept)) {
    const rec = recs.get(name)
    assert.deepEqual(rec.issue, { number: Number(/\d+/.exec(name)[0]), done: false, why }, name)
    if (why === null) assert.doesNotMatch(rec.reason, /issue #/, name)
    else assert.ok(rec.reason.endsWith(`; ${why}`), `${name}: ${rec.reason}`)
  }
  for (const name of s.issueDoneSet) {
    assert.deepEqual(recs.get(name).issue, { number: Number(/\d+/.exec(name)[0]), done: true, why: null }, name)
    assert.doesNotMatch(recs.get(name).reason, /issue #/, name)
  }
  assert.ok(!('issue' in recs.get('plain')))
  const buckets = {
    'done/804': 'abandoned', 'early/816': 'abandoned', 'review/817': 'protected', 'lock/818': 'protected', 'landed/820': 'merged', 'new/821': 'merged',
  }
  for (const [name, bucket] of Object.entries(buckets)) assert.equal(recs.get(name).bucket, bucket, name)
  assert.ok(s.mergedSet.includes('landed/820'))
  assert.equal(recs.get('new/821').unstarted, true)
  assert.deepEqual(issueCalls(w).map((call) => askedNumbers(call).sort()), [[...range(801, 5), ...range(811, 9), 822, 823]], '820 and 821 are not asked')
  const onOrigin = phase(w, 'plan').actions.filter((x) => x.target === 'other/819')
  const tip819 = git(a, 'rev-parse', 'refs/tmp/819')
  assert.deepEqual(onOrigin, [{ kind: 'delete-remote', target: 'other/819', expectTip: tip819, basis: 'issue-done', issue: 819, localTip: null }])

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
    { bucket: 'active', reason: 'last commit 10 days ago; PR status unknown (gh failed)', issue: { number: 801, done: false, why: null } },
    { bucket: 'active', reason: `last commit 1 day ago; PR status unknown (gh failed); ${LATE(802)}`, issue: { number: 802, done: false, why: LATE(802) } },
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

test('IS15 apply refuses a plan whose issue-done action lacks what it is checked by, and deletes nothing', (t) => {
  const w = world(t)
  plant(w, { 'backlog/864': 10 })
  w.git(w.a, 'push', 'origin', 'backlog/864')
  w.ghKnows({}, { issues: { 864: issueNode() } })
  const tip = w.git(w.a, 'rev-parse', 'backlog/864')
  const file = path.join(w.root, 'plan.json')
  const apply = (action) => {
    fs.writeFileSync(file, JSON.stringify({ actions: [{ target: 'backlog/864', expectTip: tip, basis: 'issue-done', issue: 864, ...action }] }))
    return w.cli(w.a, ['apply', '--plan', file])
  }
  const bad = [
    [{ kind: 'delete-local', issue: undefined }, /\bissue\b/], [{ kind: 'delete-local', issue: 0 }, /\bissue\b/],
    [{ kind: 'delete-local', issue: '864' }, /\bissue\b/],
    [{ kind: 'delete-remote' }, /\blocalTip\b/], [{ kind: 'delete-remote', localTip: 'main' }, /\blocalTip\b/],
    [{ kind: 'delete-remote', basis: 'merged', localTip: 'main' }, /\blocalTip\b/], [{ kind: 'delete-remote', basis: 'picked', localTip: 7 }, /\blocalTip\b/],
    [{ kind: 'remove-worktree', target: at(w, '864') }, /\bbranch\b/], [{ kind: 'remove-worktree', branch: 'backlog/864', issue: 1.5 }, /\bissue\b/],
  ]
  for (const [action, why] of bad) {
    const { status, json } = apply(action)
    assert.deepEqual([status, json.stop], [2, 'bad-plan'], JSON.stringify(action))
    assert.match(json.detail.why, why)
  }
  assert.deepEqual([branches(w, w.a), branches(w, w.origin)], [['backlog/864', 'main'], ['backlog/864', 'main']])

  assert.deepEqual(outcomes(apply({ kind: 'delete-local' }).json), [['delete-local', 'backlog/864', 'done', null]])
  assert.deepEqual(branches(w, w.a), ['main'])
})

test('IS16 the whole way: worktree, origin copy and branch go, each with its recovery line, for one issue call and one PR call per branch', (t) => {
  // The copy on origin costs one call more: is an open PR based on it (R83)? The closer of both issues costs one for the whole phase (R85).
  const w = world(t)
  const { git, a } = w
  plant(w, { 'backlog/864': 10, 'backlog/865': 10 })
  git(a, 'push', 'origin', 'backlog/864')
  for (const n of ['864', '865']) git(a, 'worktree', 'add', at(w, n), `backlog/${n}`)
  fs.rmSync(at(w, '865'), { recursive: true })
  w.ghKnows({}, { issues: { 864: issueNode(), 865: issueNode() } })
  const [tip, tip865] = ['backlog/864', 'backlog/865'].map((name) => git(a, 'rev-parse', name))
  const tree = fs.realpathSync(at(w, '864'))

  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, ['backlog/864', 'backlog/865'])
  phase(w, 'plan')
  const before = w.calls().length
  const applied = phase(w, 'apply')
  assert.deepEqual(outcomes(applied), [
    ['remove-worktree', tree, 'done', null], ['delete-remote', 'backlog/864', 'done', null],
    ['delete-local', 'backlog/864', 'done', null], ['delete-local', 'backlog/865', 'done', null],
  ])
  const calls = w.calls().slice(before)
  assert.deepEqual(calls.filter(isIssueCall).map(askedNumbers), [[864], [865]])
  assert.deepEqual(askedLogins(calls), ['maintainer'])
  const prCalls = calls.filter((call) => !isIssueCall(call) && askedLogins([call]).length === 0)
  assert.deepEqual(prCalls.map((call) => call.argv.slice(0, 2)), [['pr', 'list'], ['pr', 'list'], ['pr', 'list']])
  assert.deepEqual(prCalls.filter((call) => call.argv.includes('--base')).map((call) => call.argv[call.argv.indexOf('--base') + 1]), ['backlog/864'])
  assert.equal(fs.existsSync(tree), false)
  assert.deepEqual([branches(w, a), branches(w, w.origin)], [['main'], ['main']])
  const log = fs.readFileSync(path.join(a, '.git/git-sync/deleted.log'), 'utf8').trim().split('\n').map((line) => line.split('\t').slice(2))
  assert.deepEqual(log, [['backlog/864', 'remote', tip], ['backlog/864', 'local', tip], ['backlog/865', 'local', tip865]])

  const { markdown } = phase(w, 'report')
  for (const lines of [
    `- backlog/864 (issue #864 closed) — remote\n  \`git push origin ${tip}:refs/heads/backlog/864\`\n`,
    `- backlog/864 (issue #864 closed) — local\n  \`git branch backlog/864 ${tip}\`\n`,
    `- backlog/865 (issue #865 closed) — local\n  \`git branch backlog/865 ${tip865}\`\n`,
  ]) assert.ok(markdown.includes(lines), `${lines}\nis not in\n${markdown}`)
})

test('IS17 what changed since the plan keeps the branch, its worktree and its copy on origin, each with the reason', (t) => {
  const w = world(t)
  const { git, a, b } = w
  const names = range(831, 10).map((n) => `a/${n}`)
  plant(w, Object.fromEntries(names.map((name) => [name, 10])))
  git(a, 'push', 'origin', ...names)
  for (const n of ['836', '840']) git(a, 'worktree', 'add', at(w, n), `a/${n}`)
  const issues = Object.fromEntries(range(831, 10).map((n) => [n, issueNode()]))
  w.ghKnows({}, { issues })
  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, names)
  phase(w, 'plan')

  w.ghKnows({ 'a/832': openPr(7) }, {
    issues: {
      ...issues, 831: { ...issueNode(), state: 'OPEN', stateReason: 'REOPENED', closedAt: null }, 833: issueNode({ closedDaysAgo: 1 / 24 }), 834: 'gap',
    },
  })
  plant(w, { 'a/835': 5 }, { from: 'a/835' })
  fs.writeFileSync(path.join(at(w, '836'), 'notes.txt'), 'notes\n')
  git(a, 'switch', 'a/837')
  git(b, 'fetch', 'origin')
  git(b, 'switch', 'a/838')
  w.commit(b, { file: 'more.txt', content: 'more\n', msg: 'more' })
  git(b, 'push', 'origin', 'a/838')
  git(a, 'branch', '-D', 'a/839')
  git(at(w, '840'), 'checkout', '-b', 'other')

  const applied = phase(w, 'apply')
  const [tree836, tree840] = ['836', '840'].map((n) => fs.realpathSync(at(w, n)))
  const result = (kind, target) => outcomes(applied).find((r) => r[0] === kind && r[1] === target).slice(2)
  assert.deepEqual(result('remove-worktree', tree836), ['skipped', 'worktree-changed'])
  assert.deepEqual(result('remove-worktree', tree840), ['skipped', 'head-moved'])
  const unconfirmed = ['skipped', 'issue-not-confirmed']
  const [DONE, MOVED, HELD, PROTECTED] = [['done', null], ['skipped', 'tip-moved'], ['skipped', 'checked-out-in-worktree'], ['skipped', 'protected']]
  const want = {
    'a/831': [unconfirmed, unconfirmed], 'a/832': [unconfirmed, unconfirmed], 'a/833': [unconfirmed, unconfirmed], 'a/834': [unconfirmed, unconfirmed],
    'a/835': [MOVED, MOVED], 'a/836': [HELD, HELD], 'a/837': [PROTECTED, PROTECTED], 'a/838': [['skipped', 'lease-failed'], DONE],
    'a/839': [DONE, ['skipped', 'branch-gone']], 'a/840': [DONE, DONE],
  }
  for (const [name, both] of Object.entries(want)) assert.deepEqual([result('delete-remote', name), result('delete-local', name)], both, name)
  assert.deepEqual(branches(w, a), ['a/831', 'a/832', 'a/833', 'a/834', 'a/835', 'a/836', 'a/837', 'main', 'other'])
  assert.deepEqual(branches(w, w.origin), ['a/831', 'a/832', 'a/833', 'a/834', 'a/835', 'a/836', 'a/837', 'a/838', 'main'])
  assert.equal(fs.readFileSync(path.join(tree836, 'notes.txt'), 'utf8'), 'notes\n')
  assert.equal(git(tree840, 'branch', '--show-current'), 'other')

  const { markdown } = phase(w, 'report')
  const line = '- a/831 (unmerged): planned delete skipped: issue-not-confirmed (GitHub did not confirm again that its issue is done and no PR is open)\n'
  assert.ok(markdown.includes(line), markdown)
})

test('IS17b apply sees what somebody does while it waits for GitHub: a new ignored file and a new commit both survive', (t) => {
  const w = world(t)
  const { git, a } = w
  plant(w, { 'c/851': 10, 'c/852': 10 })
  plant(w, { 'refs/tmp/852': 5 }, { from: 'c/852' })
  const later = git(a, 'rev-parse', 'refs/tmp/852')
  git(a, 'push', 'origin', 'c/851', 'c/852')
  git(a, 'worktree', 'add', at(w, '851'), 'c/851')
  fs.appendFileSync(path.join(a, '.git/info/exclude'), '.env\n')
  w.ghKnows({}, { issues: { 851: issueNode(), 852: issueNode() } })
  survey(w, '--source', 'github')
  phase(w, 'plan')
  // The stub itself is the somebody: it acts when `apply` asks about the issue, which is the only call still to come. git's own `worktree remove` would not
  // stop at an ignored file.
  const env = path.join(at(w, '851'), '.env')
  const gh = path.join(w.root, 'stubs/gh')
  const acts = `
if (process.argv.includes('n0=851')) require('fs').writeFileSync(${JSON.stringify(env)}, 'KEY=1')
if (process.argv.includes('n0=852')) require('child_process').execFileSync('git', ['-C', ${JSON.stringify(a)}, 'update-ref', 'refs/heads/c/852', '${later}'])
`
  fs.writeFileSync(gh, fs.readFileSync(gh, 'utf8').replace('\n', acts))

  assert.deepEqual(outcomes(phase(w, 'apply')).map(([kind, , status, reason]) => [kind, status, reason]), [
    ['remove-worktree', 'skipped', 'worktree-changed'], ['delete-remote', 'skipped', 'checked-out-in-worktree'], ['delete-remote', 'skipped', 'tip-moved'],
    ['delete-local', 'skipped', 'checked-out-in-worktree'], ['delete-local', 'skipped', 'tip-moved'],
  ])
  assert.equal(fs.readFileSync(env, 'utf8'), 'KEY=1')
  assert.equal(git(a, 'rev-parse', 'c/852'), later)
})

test('IS18 gh gone between plan and apply: nothing is confirmed, so nothing goes', (t) => {
  const w = world(t)
  plant(w, { 'backlog/864': 10 })
  w.git(w.a, 'push', 'origin', 'backlog/864')
  w.git(w.a, 'worktree', 'add', at(w, '864'), 'backlog/864')
  w.ghKnows({}, { issues: { 864: issueNode() } })
  survey(w, '--source', 'github')
  phase(w, 'plan')
  fs.rmSync(path.join(w.root, 'stubs/gh'))

  assert.deepEqual(outcomes(phase(w, 'apply')).map(([kind, , status, reason]) => [kind, status, reason]), [
    ['remove-worktree', 'skipped', 'issue-not-confirmed'], ['delete-remote', 'skipped', 'pr-base-unknown'],
    ['delete-local', 'skipped', 'checked-out-in-worktree'],
  ])
  assert.deepEqual([branches(w, w.a), branches(w, w.origin)], [['backlog/864', 'main'], ['backlog/864', 'main']])
  assert.ok(fs.existsSync(at(w, '864')))
})

test('IS19 the report warns about the issues that got no answer', (t) => {
  const w = world(t)
  plant(w, { 'backlog/864': 10 })
  w.ghKnows({}, { issues: { 864: 'gap' } })
  survey(w, '--source', 'github')
  const warnings = phase(w, 'report').markdown.split('## Warnings\n')[1].split('\n## ')[0]
  assert.ok(warnings.split('\n').includes('issue check gave no answer for 1 issue(s)'), warnings)
})

// SKILL.md's phases as the nightly routine runs them, with nobody there to answer.
const nightly = (w) => {
  phase(w, 'preflight')
  assert.equal(phase(w, 'stage-scan').clean, true)
  phase(w, 'sync')
  phase(w, 'survey', '--auto-merged', '--auto-clean', '--source', 'github')
  const { actions } = phase(w, 'plan', '--unattended')
  for (const name of ['verify', 'push-trunk']) phase(w, name)
  return { actions, outcomes: outcomes(phase(w, 'apply')).sort(), markdown: phase(w, 'report').markdown }
}

// `landed` is merged, 801 is active and 802 abandoned with a clean worktree, 803 has a file nobody committed, and the issue of 804 is open.
function nightWorld(t) {
  const w = world(t)
  const { git, a } = w
  w.rules([])
  git(a, 'switch', '-c', 'landed')
  w.commit(a, { file: 'landed.txt', content: 'landed\n', msg: 'landed', daysAgo: 10 })
  git(a, 'switch', 'main')
  git(a, 'merge', '--ff-only', 'landed')
  plant(w, { 'feat/801': 10, 'feat/802': 45, 'feat/803': 10, 'feat/804': 10 })
  git(a, 'push', 'origin', 'main', 'feat/801', 'feat/802')
  for (const n of ['802', '803']) git(a, 'worktree', 'add', at(w, n), `feat/${n}`)
  fs.writeFileSync(path.join(at(w, '803'), 'notes.txt'), 'only copy\n')
  const open = { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null }
  w.ghKnows({}, { issues: { 801: issueNode(), 802: issueNode(), 803: issueNode(), 804: open, 805: issueNode() } })
  return { w, tree: fs.realpathSync(at(w, '802')) }
}

test('IS20 a whole nightly run: what is merged or done goes, once, and a second run has nothing to do', (t) => {
  const { w, tree } = nightWorld(t)
  const first = nightly(w)
  assert.deepEqual(first.outcomes, [
    ['delete-local', 'feat/801', 'done', null], ['delete-local', 'feat/802', 'done', null], ['delete-local', 'landed', 'done', null],
    ['delete-remote', 'feat/801', 'done', null], ['delete-remote', 'feat/802', 'done', null], ['remove-worktree', tree, 'done', null],
  ])
  assert.equal(first.actions.length, first.outcomes.length)
  assert.deepEqual([branches(w, w.a), branches(w, w.origin)], [['feat/803', 'feat/804', 'main'], ['main']])
  assert.equal(fs.existsSync(tree), false)
  assert.equal(fs.readFileSync(path.join(at(w, '803'), 'notes.txt'), 'utf8'), 'only copy\n')

  const second = nightly(w)
  assert.deepEqual([second.actions, second.outcomes], [[], []])
  assert.doesNotMatch(second.markdown, /issue check/)
})

test('IS20b the same night where nothing may be pushed: origin keeps its copies, and a later commit there keeps the branch', (t) => {
  const { w, tree } = nightWorld(t)
  w.git(w.a, 'config', 'git-sync.push', 'false')
  plant(w, { 'feat/805': 10 })
  plant(w, { 'refs/tmp/805': 1 }, { from: 'feat/805' })
  w.git(w.a, 'push', 'origin', 'refs/tmp/805:refs/heads/feat/805')
  assert.deepEqual(nightly(w).outcomes, [
    ['delete-local', 'feat/801', 'done', null], ['delete-local', 'feat/802', 'done', null], ['delete-local', 'landed', 'done', null],
    ['remove-worktree', tree, 'done', null],
  ])
  assert.deepEqual(branches(w, w.a), ['feat/803', 'feat/804', 'feat/805', 'main'])
  assert.deepEqual(branches(w, w.origin), ['feat/801', 'feat/802', 'feat/805', 'main'])

  // The copies left on origin come back every night, so they must not turn into actions that can never run.
  survey(w, '--auto-merged', '--auto-clean', '--source', 'github')
  assert.deepEqual(phase(w, 'plan', '--unattended').actions, [])
})

// The way SKILL.md phase 4 gives to a user who wants to keep one of these branches after the plan was written.
test('IS21 survey without the flag and plan again: the done branch is kept', (t) => {
  const w = world(t)
  plant(w, { 'backlog/864': 10 })
  w.ghKnows({}, { issues: { 864: issueNode() } })
  survey(w, '--source', 'github')
  assert.deepEqual(phase(w, 'plan').actions.map((a) => [a.kind, a.target]), [['delete-local', 'backlog/864']])
  survey(w)
  assert.deepEqual(phase(w, 'plan').actions, [])
  phase(w, 'apply')
  assert.deepEqual(branches(w, w.a), ['backlog/864', 'main'])
})

// A branch that is on origin and nowhere else here: planted, pushed, and the local ref dropped. Returns name to sha.
function onlyOnOrigin(w, ages) {
  plant(w, ages)
  const names = Object.keys(ages)
  const tips = Object.fromEntries(names.map((name) => [name, w.git(w.a, 'rev-parse', name)]))
  w.git(w.a, 'push', 'origin', ...names)
  w.git(w.a, 'branch', '-D', ...names)
  return tips
}

test('IS22 a done branch only on origin goes, with its recovery line', (t) => {
  const w = world(t)
  const { git, a } = w
  const { 'backlog/901': tip } = onlyOnOrigin(w, { 'backlog/901': 10 })
  w.ghKnows({}, { issues: { 901: issueNode() } })

  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, ['backlog/901'])
  assert.deepEqual(phase(w, 'plan').actions, [
    { kind: 'delete-remote', target: 'backlog/901', expectTip: tip, basis: 'issue-done', issue: 901, localTip: null },
  ])
  assert.deepEqual(outcomes(phase(w, 'apply')), [['delete-remote', 'backlog/901', 'done', null]])
  assert.deepEqual(branches(w, w.origin), ['main'])

  const { markdown } = phase(w, 'report')
  const lines = `- backlog/901 (issue #901 closed) — remote\n  \`git push origin ${tip}:refs/heads/backlog/901\`\n`
  assert.ok(markdown.includes(lines), markdown)
  const log = fs.readFileSync(path.join(a, '.git/git-sync/deleted.log'), 'utf8').trim().split('\n').map((line) => line.split('\t').slice(2))
  assert.deepEqual(log, [['backlog/901', 'remote', tip]])
  assert.equal(git(w.origin, 'for-each-ref', 'refs/heads/backlog/901'), '')
})

test('IS23 every other line keeps it', (t) => {
  const w = world(t)
  const { git, a } = w
  // Merged: on the trunk, so it is the merged question's, whatever its issue says.
  git(a, 'switch', '-c', 'landed/907')
  w.commit(a, { file: 'landed.txt', content: 'landed\n', msg: 'landed', daysAgo: 10 })
  git(a, 'switch', 'main')
  git(a, 'merge', '--ff-only', 'landed/907')
  git(a, 'push', 'origin', 'main', 'landed/907')
  git(a, 'branch', '-D', 'landed/907')
  onlyOnOrigin(w, { 'open/902': 10, 'fresh/903': 10, 'late/904': 1, 'review/905': 10, 'gap/906': 10 })
  const kept = ['fresh/903', 'gap/906', 'landed/907', 'late/904', 'open/902', 'review/905']
  const open = { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null }
  const issues = { 902: open, 903: issueNode({ closedDaysAgo: 2 / 24 }), 904: issueNode(), 905: issueNode(), 906: 'gap', 907: issueNode() }
  w.ghKnows({ 'review/905': openPr(5) }, { issues })
  const stays = (label) => {
    assert.deepEqual(phase(w, 'plan').actions, [], label)
    phase(w, 'apply')
    assert.deepEqual(branches(w, w.origin), [...kept, 'main'].sort(), label)
  }

  const s = survey(w, '--source', 'github')
  assert.deepEqual(s.issueDoneSet, [])
  const recs = new Map(s.branches.map((b) => [b.name, b]))
  const why = { 'fresh/903': FRESH(903), 'late/904': LATE(904), 'open/902': null, 'review/905': null, 'gap/906': null, 'landed/907': null }
  for (const [name, reason] of Object.entries(why)) assert.deepEqual(recs.get(name).issue, { number: Number(name.slice(-3)), done: false, why: reason }, name)
  assert.equal(recs.get('review/905').bucket, 'protected')
  assert.equal(recs.get('landed/907').bucket, 'merged')
  assert.deepEqual(issueCalls(w).map((call) => askedNumbers(call).sort()), [[902, 903, 904, 906]], 'a protected or merged one is not asked')
  stays('by its own line')
  const merged = w.cli(a, ['plan', '--answers', '-'], {}, { input: JSON.stringify({ merged: 'all' }) })
  assert.deepEqual(merged.json.actions.map((x) => [x.kind, x.target, x.basis]), [['delete-remote', 'landed/907', 'merged']])

  // No answer about the PRs: every issue answers as done, and still nothing goes.
  w.ghKnows({}, { graphql: 'exit', prList: 'exit', issues: { ...issues, 902: issueNode(), 903: issueNode() } })
  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, [])
  stays('no PR answer')

  w.ghKnows({}, { issues: { ...issues, 902: issueNode(), 903: issueNode(), 905: issueNode() } })
  assert.ok(!('issueDoneSet' in survey(w)))
  stays('no --source github')
})

test('IS24 a local branch made since the survey keeps the remote one', (t) => {
  const w = world(t)
  const { git, a } = w
  const { 'backlog/901': tip } = onlyOnOrigin(w, { 'backlog/901': 10 })
  w.ghKnows({}, { issues: { 901: issueNode() } })
  survey(w, '--source', 'github')
  phase(w, 'plan')
  git(a, 'branch', 'backlog/901', tip)

  assert.deepEqual(outcomes(phase(w, 'apply')), [['delete-remote', 'backlog/901', 'skipped', 'local-branch-appeared']])
  assert.deepEqual(branches(w, w.origin), ['backlog/901', 'main'])
  const { markdown } = phase(w, 'report')
  const line = 'planned delete skipped: local-branch-appeared (a local branch of that name has appeared since the survey)\n'
  assert.ok(markdown.includes(line), markdown)
})

test('IS25 a downgraded repo keeps it', (t) => {
  const w = world(t)
  onlyOnOrigin(w, { 'backlog/901': 10 })
  w.git(w.a, 'config', 'git-sync.push', 'false')
  w.ghKnows({}, { issues: { 901: issueNode() } })

  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, [])
  assert.deepEqual(phase(w, 'plan').actions, [])
  phase(w, 'apply')
  assert.deepEqual(branches(w, w.origin), ['backlog/901', 'main'])
})

// R85: GitHub lets the author of an issue close it without any access to the repo, so a closing counts only when its actor may write.
test('IS26 mixed closers: only a person who may write gives byWriter true, and whoever is known not to count gives false', (t) => {
  const w = world(t)
  const user = (login) => ({ closer: { __typename: 'User', login } })
  const noEvent = { ...issueNode(), timelineItems: { nodes: [] } }
  w.ghKnows({}, {
    issues: {
      901: issueNode(user('boss')), 902: issueNode(user('dev_co')), 903: issueNode(user('triager')), 904: issueNode(user('nobody')),
      905: issueNode({ closer: { __typename: 'Bot', login: 'boss' } }), 906: issueNode({ closer: null }), 907: noEvent,
      908: issueNode({ ...user('boss'), closedAs: 'NOT_PLANNED' }), 909: { ...issueNode(), timelineItems: null },
    },
    permissions: { boss: 'admin', dev_co: 'write', triager: 'read', nobody: 'none' },
  })

  const answers = issueLookup(repo(w.a, { env: w.env }), range(901, 9))
  assert.deepEqual([...answers].map(([n, { byWriter }]) => [n, byWriter]), [
    [901, true], [902, true], [903, false], [904, false], [905, false], [906, false], [907, false], [908, false],
  ], 'and a closing GitHub left out of its answer has no key')
  assert.deepEqual(askedLogins(w.calls()), ['boss', 'dev_co', 'triager', 'nobody'])
})

test('IS27 a permission that cannot be read is no answer: that number has no key, the others keep theirs, and survey warns', (t) => {
  const w = world(t)
  plant(w, { 'fix/901': 10, 'fix/902': 10, 'fix/903': 10 })
  const open = { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null }
  w.ghKnows({}, { issues: { 901: issueNode(), 902: issueNode({ closer: null }), 903: open }, permissionCall: 'exit' })

  const answers = issueLookup(repo(w.a, { env: w.env }), [901, 902, 903])
  assert.deepEqual([...answers].map(([n, answer]) => [n, answer && answer.byWriter]), [[902, false], [903, null]])

  const s = survey(w, '--source', 'github')
  assert.deepEqual([s.issueDoneSet, s.issueWarnings], [[], ['issue check gave no answer for 1 issue(s)']])
  assert.deepEqual(s.branches.find((b) => b.name === 'fix/901').issue, { number: 901, done: false, why: null })
})

test('IS28 one permission call per login, a failed one included, and none for a login that is no GitHub name', (t) => {
  for (const permissionCall of ['ok', 'exit']) {
    const w = world(t)
    const closer = { __typename: 'User', login: 'a/../b' }
    w.ghKnows({}, { issues: { 901: issueNode(), 902: issueNode(), 903: issueNode(), 904: issueNode({ closer }) }, permissionCall })
    const r = repo(w.a, { env: w.env })

    const known = permissionCall === 'ok' ? [901, 902, 903] : []
    assert.deepEqual([...issueLookup(r, range(901, 4)).keys()], known, permissionCall)
    assert.deepEqual([...issueLookup(r, [901]).keys()], known.slice(0, 1), permissionCall)
    assert.deepEqual(askedLogins(w.calls()), ['maintainer'], permissionCall)
  }
})

test('IS29 survey --source github: a branch whose issue an outsider closed is kept, and its reason says so', (t) => {
  const w = world(t)
  plant(w, { 'fix/123-foo': 10, 'fix/124-bar': 10 })
  w.git(w.a, 'push', 'origin', 'fix/123-foo')
  w.ghKnows({}, { issues: { 123: issueNode({ closer: OUTSIDER }), 124: issueNode() } })

  const s = survey(w, '--source', 'github')
  assert.deepEqual([s.issueDoneSet, s.issueWarnings], [['fix/124-bar'], []])
  const rec = s.branches.find((b) => b.name === 'fix/123-foo')
  assert.deepEqual(rec.issue, { number: 123, done: false, why: STRANGER(123) })
  assert.ok(rec.reason.endsWith(`; ${STRANGER(123)}`), rec.reason)
  assert.deepEqual(phase(w, 'plan').actions.map((x) => x.target), ['fix/124-bar'])
})

test('IS30 an outsider closes the issue again between plan and apply: the worktree, the copy on origin and the local branch all stay', (t) => {
  const w = world(t)
  const { git, a } = w
  plant(w, { 'd/861': 10, 'd/862': 10 })
  git(a, 'push', 'origin', 'd/862')
  git(a, 'worktree', 'add', at(w, '861'), 'd/861')
  w.ghKnows({}, { issues: { 861: issueNode(), 862: issueNode() } })
  assert.deepEqual(survey(w, '--source', 'github').issueDoneSet, ['d/861', 'd/862'])
  phase(w, 'plan')
  w.ghKnows({}, { issues: { 861: issueNode({ closer: OUTSIDER }), 862: issueNode({ closer: OUTSIDER }) } })

  const tree = fs.realpathSync(at(w, '861'))
  assert.deepEqual(outcomes(phase(w, 'apply')), [
    ['remove-worktree', tree, 'skipped', 'issue-not-confirmed'], ['delete-remote', 'd/862', 'skipped', 'issue-not-confirmed'],
    ['delete-local', 'd/861', 'skipped', 'checked-out-in-worktree'], ['delete-local', 'd/862', 'skipped', 'issue-not-confirmed'],
  ])
  assert.ok(fs.existsSync(tree))
  assert.deepEqual([branches(w, a), branches(w, w.origin)], [['d/861', 'd/862', 'main'], ['d/862', 'main']])
})
