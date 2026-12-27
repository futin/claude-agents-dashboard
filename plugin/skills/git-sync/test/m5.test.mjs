// Tests for M5 (design.md §5, R43): a merged PR into the trunk whose final head has the branch's tip as an ancestor — the PR got more commits after the
// local branch last moved, then merged by squash, so no commit of the tip's is on the trunk and no PR head is at or below it. Shaped after
// backlog-manager's execute/464 (#467), execute/469 (#490), execute/503 (#537), execute/541 (#544) and jira-detail-tabs (#579), all classed
// gone-unproven before M5 (2026-12-02).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { repo, branchRecords, prLookup } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const NAME = 'execute/464'
const N = 467

const prJson = (state, headRefOid, { number = N, baseRefName = 'main' } = {}) => ({
  stdout: `${JSON.stringify([{ number, state, headRefOid, baseRefName }])}\n`,
})
const ghSays = (w, answer) => w.stub('gh', { stdout: '[]\n', byArgs: { [`--head ${NAME}`]: answer, 'rules/branches': { stdout: '[]' } } })

// a pushed `tip`, then b pushed one more commit (`head`, the PR's final head) that rewrote the same file, and GitHub squashed the PR onto main.
// GitHub keeps `refs/pull/<n>/head` after the merge (`pull: false` drops it) and, by default, deletes the branch (`keepRemote: true` keeps it).
// a fetches only after that, so with the branch deleted it has never seen `head` — M5 has to fetch it — and its upstream reads `[gone]`.
// `squashExtra` makes the squash carry one more file, as a squash that resolved a conflict on GitHub does, so M3 cannot match even the head.
function grownPr(t, { keepRemote = false, pull = true, state = 'MERGED', baseRefName = 'main', squashExtra = false } = {}) {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', NAME)
  const tip = w.commit(w.a, { file: 'work.txt', content: 'first pass\n', msg: 'feat: first pass' })
  w.git(w.a, 'push', '-u', 'origin', NAME)
  w.git(w.a, 'checkout', 'main')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', NAME, `origin/${NAME}`)
  const head = w.commit(w.b, { file: 'work.txt', content: 'after review\n', msg: 'fix: review round' })
  w.git(w.b, 'push', 'origin', NAME)
  if (pull) w.git(w.origin, 'update-ref', `refs/pull/${N}/head`, head)
  w.git(w.b, 'checkout', 'main')
  if (squashExtra) fs.writeFileSync(path.join(w.b, 'conflict-fix.txt'), 'resolved\n')
  if (squashExtra) w.git(w.b, 'add', 'conflict-fix.txt')
  w.commit(w.b, { file: 'work.txt', content: 'after review\n', msg: `feat: work (#${N})` })
  w.git(w.b, 'push', 'origin', 'main')
  if (!keepRemote) w.git(w.b, 'push', 'origin', '--delete', NAME)
  w.git(w.a, 'fetch', '--prune', 'origin')
  w.git(w.a, 'merge', '--ff-only', 'origin/main')
  ghSays(w, prJson(state, head, { baseRefName }))
  return { w, tip, head }
}

const record = (w) => branchRecords(repo(w.a, { env: w.env })).find((rec) => rec.name === NAME)
const hasCommit = (w, sha) => {
  try {
    w.git(w.a, 'cat-file', '-e', `${sha}^{commit}`)
    return true
  } catch {
    return false
  }
}

test('M5.1 a tip below the head of a PR merged into the trunk is merged (M5), the head fetched from refs/pull/<n>/head', (t) => {
  const { w, tip, head } = grownPr(t)
  assert.equal(hasCommit(w, head), false)
  const fetchHead = path.join(w.a, '.git', 'FETCH_HEAD')
  const before = fs.readFileSync(fetchHead, 'utf8')
  const rec = record(w)
  assert.equal(rec.bucket, 'merged')
  assert.equal(rec.proof, 'M5')
  assert.equal(rec.local.proof, 'M5')
  assert.equal(rec.local.gone, true)
  assert.equal(rec.reason, `merged: PR #${N}, whose head is 1 commit past this tip (M5)`)
  assert.deepEqual(prLookup(repo(w.a, { env: w.env }), NAME, tip), { state: 'merged-above-tip', number: N, behind: 1 })
  // The fetch brought the head's objects in and wrote nothing else: no ref under refs/pull, no FETCH_HEAD rewrite.
  assert.equal(hasCommit(w, head), true)
  assert.equal(w.git(w.a, 'for-each-ref', 'refs/pull'), '')
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), before)
})

test('M5.2 per tip: the local tip below the PR head is M5 whatever proves the remote tip at that head (M3 or M4)', (t) => {
  for (const [squashExtra, remoteProof] of [[false, 'M3'], [true, 'M4']]) {
    const { w, head } = grownPr(t, { keepRemote: true, squashExtra })
    const rec = record(w)
    assert.equal(rec.remote.sha, head)
    assert.equal(rec.bucket, 'merged', remoteProof)
    assert.equal(rec.proof, 'M5')
    assert.equal(rec.local.proof, 'M5')
    assert.equal(rec.remote.proof, remoteProof)
  }
})

test('M5.3 an open PR keeps the branch protected', (t) => {
  const { w, head } = grownPr(t, { state: 'OPEN' })
  const rec = record(w)
  assert.equal(rec.bucket, 'protected')
  assert.equal(rec.reason, `open PR #${N}`)
  assert.equal(rec.proof, null)
  assert.equal(hasCommit(w, head), false)
})

test('M5.4 a PR closed without merging proves nothing', (t) => {
  const { w } = grownPr(t, { state: 'CLOSED' })
  const rec = record(w)
  assert.equal(rec.proof, null)
  assert.equal(rec.bucket, 'gone-unproven')
})

test('M5.5 a PR merged into another base proves nothing (R15)', (t) => {
  const { w, head } = grownPr(t, { baseRefName: 'develop' })
  const rec = record(w)
  assert.equal(rec.proof, null)
  assert.equal(rec.bucket, 'gone-unproven')
  // Judged out by its base before any fetch.
  assert.equal(hasCommit(w, head), false)
})

test('M5.6 a tip that moved on past what the PR holds proves nothing', (t) => {
  const { w, head } = grownPr(t)
  w.git(w.a, 'checkout', NAME)
  w.commit(w.a, { file: 'local-only.txt', content: 'not in the PR\n', msg: 'wip: never pushed' })
  w.git(w.a, 'checkout', 'main')
  const rec = record(w)
  assert.equal(rec.proof, null)
  assert.equal(rec.bucket, 'gone-unproven')
  // The head was fetched and judged; the tip just isn't below it.
  assert.equal(hasCommit(w, head), true)
})

test('M5.7 a PR head that cannot be fetched proves nothing', (t) => {
  const { w } = grownPr(t, { pull: false })
  const rec = record(w)
  assert.equal(rec.proof, null)
  assert.equal(rec.bucket, 'gone-unproven')
})

// #857: a failed fetch is not asked again for the branch's other tip.
test('M5.7b a PR head that cannot be fetched is fetched once for a branch with two unproven tips', (t) => {
  const { w } = grownPr(t, { keepRemote: true, squashExtra: true })
  ghSays(w, prJson('MERGED', 'd'.repeat(40)))
  const fetches = w.logFetches()
  const rec = record(w)
  assert.notEqual(rec.local.sha, rec.remote.sha)
  assert.equal(rec.proof, null)
  assert.equal(fetches().length, 1, fetches().join('\n'))
})

test('M5.7c after one PR-head fetch that timed out, no other PR head is fetched; after one that only failed, the next still is', (t) => {
  for (const [hang, expected] of [[true, 1], [false, 2]]) {
    const { w, tip } = grownPr(t)
    const fetches = w.logFetches({ hang })
    // The short limit is for the hanging fetch only: a real one may need longer on a loaded machine.
    const r = repo(w.a, { env: { ...w.env, ...(hang ? { GIT_SYNC_GIT_NET_TIMEOUT_MS: '1000' } : {}) } })
    for (const number of [501, 502]) {
      ghSays(w, prJson('MERGED', 'd'.repeat(40), { number }))
      assert.equal(prLookup(r, NAME, tip).state, 'none')
    }
    assert.equal(fetches().length, expected, `hang: ${hang}`)
  }
})

test('M5.8 a PR number that is not a positive integer never reaches a refspec', (t) => {
  const { w, tip, head } = grownPr(t)
  for (const number of ['467', -467, 0, 4.5]) {
    ghSays(w, prJson('MERGED', head, { number }))
    assert.equal(prLookup(repo(w.a, { env: w.env }), NAME, tip).state, 'none', String(number))
  }
  assert.equal(hasCommit(w, head), false)
})

function surveyCli(w, flags = []) {
  const result = w.cli(w.a, ['survey', ...flags])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

const planApply = (w, answers) => applyPlanned(w, w.cli(w.a, ['plan', '--answers', '-'], {}, { input: JSON.stringify(answers) }))

// Applies the plan that the `plan` call behind `result` just wrote.
function applyPlanned(w, result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const applied = w.cli(w.a, ['apply'])
  assert.equal(applied.status, 0, applied.stdout + applied.stderr)
  return { actions: result.json.actions, results: applied.json.results.map((r) => [r.kind, r.status, r.reason]) }
}

const localTip = (w) => w.git(w.a, 'for-each-ref', '--format=%(objectname)', `refs/heads/${NAME}`)

test('M5.9 apply re-proves M5 live and deletes the branch', (t) => {
  const { w } = grownPr(t)
  assert.deepEqual(surveyCli(w).mergedSet, [NAME])
  const { actions, results } = planApply(w, { merged: 'all' })
  assert.deepEqual(actions.map((a) => [a.kind, a.basis, a.proof]), [['delete-local', 'merged', 'M5']])
  assert.deepEqual(results, [['delete-local', 'done', null]])
  assert.equal(localTip(w), '')
})

test('M5.10 mirror: a PR no longer merged at apply time keeps the branch', (t) => {
  const { w, tip, head } = grownPr(t)
  surveyCli(w)
  ghSays(w, prJson('CLOSED', head))
  const { results } = planApply(w, { merged: 'all' })
  assert.deepEqual(results, [['delete-local', 'skipped', 'not-merged-on-origin']])
  assert.equal(localTip(w), tip)
})

test('M5.11 --auto-merged deletes an M5 branch with nothing answered', (t) => {
  const { w } = grownPr(t)
  assert.deepEqual(surveyCli(w, ['--auto-merged']).auto, { merged: 'all' })
  const { actions, results } = planApply(w, {})
  assert.deepEqual(actions.map((a) => [a.kind, a.basis, a.proof]), [['delete-local', 'merged', 'M5']])
  assert.deepEqual(results, [['delete-local', 'done', null]])
  assert.equal(localTip(w), '')
})

test('M5.11b plan --unattended deletes an M5 branch', (t) => {
  const { w } = grownPr(t)
  const surveyed = surveyCli(w)
  assert.deepEqual(surveyed.unattended, { merged: 'all' })
  assert.deepEqual(surveyed.auto, {})
  const { actions, results } = applyPlanned(w, w.cli(w.a, ['plan', '--unattended']))
  assert.deepEqual(actions.map((a) => [a.kind, a.basis, a.proof]), [['delete-local', 'merged', 'M5']])
  assert.deepEqual(results, [['delete-local', 'done', null]])
  assert.equal(localTip(w), '')
})

test('M5.11c --auto-merged still asks about the dirty worktree of an M5 branch, and touches neither', (t) => {
  const { w, tip } = grownPr(t)
  const wt = path.join(w.root, 'wt m5')
  w.git(w.a, 'worktree', 'add', wt, NAME)
  fs.writeFileSync(path.join(wt, 'scratch.txt'), 'uncommitted\n')
  const dirty = surveyCli(w, ['--auto-merged'])
  assert.equal(dirty.branches.find((b) => b.name === NAME).bucket, 'merged')
  assert.deepEqual(dirty.mergedSet, [])
  assert.deepEqual(dirty.auto, {})
  const asked = dirty.rounds.flat().map((q) => q.id)
  assert.ok(asked.some((id) => id.startsWith('worktree:') && id.endsWith('wt m5')), asked.join(', '))
  // Nothing was answered for it, so the plan built from the auto answers alone touches neither the tree nor the branch.
  const { actions } = planApply(w, {})
  assert.deepEqual(actions, [])
  assert.equal(localTip(w), tip)
  assert.equal(fs.readFileSync(path.join(wt, 'scratch.txt'), 'utf8'), 'uncommitted\n')
})

// #942, R54: the re-proof of a deletion is a network call too.
test('M5.12 a PR-head fetch that times out in a re-proof ends the network part of apply', (t) => {
  const { w, tip } = grownPr(t, { keepRemote: true })
  ghSays(w, prJson('MERGED', 'd'.repeat(40)))
  w.git(w.a, 'push', 'origin', 'main:other')
  const other = w.git(w.a, 'rev-parse', 'main')
  const file = path.join(w.root, 'hand plan.json')
  fs.writeFileSync(file, JSON.stringify({ actions: [
    { kind: 'delete-remote', target: NAME, expectTip: tip, basis: 'merged', proof: 'M5' },
    { kind: 'delete-remote', target: 'other', expectTip: other, basis: 'picked' },
  ] }))
  const fetches = w.logFetches({ hang: true })
  const { json } = w.cli(w.a, ['apply', '--plan', file], { GIT_SYNC_GIT_NET_TIMEOUT_MS: '1000' })
  assert.equal(fetches().length, 1)
  assert.deepEqual(json.results.map((r) => [r.target, r.status, r.reason]), [
    [NAME, 'skipped', 'not-merged-on-origin'],
    ['other', 'skipped', 'network-timeout'],
  ])
  assert.equal(w.git(w.origin, 'rev-parse', 'refs/heads/other'), other)
})
