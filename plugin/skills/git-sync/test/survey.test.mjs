// Tests for the survey (design.md §5, §6): the read-only phase that pairs every local and `origin/` branch into one record, buckets it, and lists the
// linked worktrees and stashes the decision round asks about. Every world here is two clones of one bare origin — `a` is this machine, `b` the other
// one — so "the other box pushed" is a real push, and every proof is a real git history rather than a mock.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { repo, branchRecords, listWorktrees, listStashes, githubSlugOf, prTitleOk } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

// A new branch off `a`'s current `main` with one commit (backdated when `daysAgo` is given), optionally pushed with an upstream, then back to `main`
// so the next fixture step starts from the trunk. The file name carries the branch name so no two fixture branches ever touch the same path.
function branch(w, name, { daysAgo, push = false, dir = w.a } = {}) {
  w.git(dir, 'checkout', '-b', name)
  const tip = w.commit(dir, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  if (push) w.git(dir, 'push', '-u', 'origin', name)
  w.git(dir, 'checkout', 'main')
  return tip
}

function records(w, dir = w.a) {
  const byName = new Map()
  for (const rec of branchRecords(repo(dir, { env: w.env }))) byName.set(rec.name, rec)
  return byName
}

test('T7.1 buckets: merged, active, abandoned, gone-unproven, protected; the trunk and origin/HEAD never appear', (t) => {
  const w = world(t)
  const doneTip = branch(w, 'done-ff', { push: true })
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

  const recs = records(w)
  const done = recs.get('done-ff')
  assert.equal(done.bucket, 'merged')
  assert.equal(done.proof, 'M1')
  assert.equal(done.local.sha, doneTip)
  assert.equal(done.remote.sha, doneTip)
  assert.match(done.reason, /^merged: .*\(M1\)$/)
  assert.equal(done.unpushed, null)

  assert.equal(recs.get('wip').bucket, 'active')
  assert.match(recs.get('wip').reason, /^last commit 1 day ago$/)
  assert.equal(recs.get('old').bucket, 'abandoned')
  assert.equal(recs.get('old').reason, 'last commit 31 days ago, over the 30-day limit')
  assert.equal(recs.get('old').unpushed, null)
  assert.equal(recs.get('young').bucket, 'active')

  const gone = recs.get('gone')
  assert.equal(gone.bucket, 'gone-unproven')
  assert.equal(gone.local.gone, true)
  assert.equal(gone.remote, null)
  assert.equal(gone.reason, 'remote deleted, not provably merged')
  assert.equal(gone.unpushed, null)

  const pr = recs.get('open-pr')
  assert.equal(pr.bucket, 'protected')
  assert.equal(pr.openPr, 9)
  assert.equal(pr.reason, 'open PR #9')

  assert.equal(recs.has('main'), false)
  assert.equal(recs.has('HEAD'), false)
  assert.deepEqual([...recs.keys()].sort(), ['done-ff', 'gone', 'old', 'open-pr', 'wip', 'young'])
})

test('T7.2 git-sync.staleDays=7 makes a 10-day-old branch abandoned', (t) => {
  const w = world(t)
  w.rules([]) // a gh that answers: a branch whose PR status is unknown is protected (R48)
  w.git(w.a, 'config', 'git-sync.staleDays', '7')
  branch(w, 'tenday', { daysAgo: 10 })
  const rec = records(w).get('tenday')
  assert.equal(rec.bucket, 'abandoned')
  assert.equal(rec.reason, 'last commit 10 days ago, over the 7-day limit')
})

test('T7.3 a branch only the other box pushed is a remote-only active record', (t) => {
  const w = world(t)
  const tip = branch(w, 'b-wip', { push: true, dir: w.b })
  w.git(w.a, 'fetch', 'origin')
  const rec = records(w).get('b-wip')
  assert.equal(rec.local, null)
  assert.equal(rec.remote.sha, tip)
  assert.equal(typeof rec.remote.date, 'number')
  assert.equal(rec.bucket, 'active')
  assert.equal(rec.unpushed, null)
  assert.equal(rec.worktree, null)
  assert.equal(rec.openPr, null)
})

test('T7.4 merged only when every present tip is proven (Review Focus 1)', (t) => {
  const w = world(t)
  w.ghKnows({}) // without an answer, no branch with a copy on origin is offered (R83)
  // This box merged `feat`, then the other box pushed one more commit onto origin/feat: the remote tip holds unmerged work.
  branch(w, 'feat', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'feat')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'feat', 'origin/feat')
  w.commit(w.b, { file: 'feat-more.txt', content: 'more\n', msg: 'more feat from b' })
  w.git(w.b, 'push', 'origin', 'feat')
  // A merged branch that was never pushed has only one tip to prove.
  branch(w, 'lm')
  w.git(w.a, 'merge', '--ff-only', 'lm')
  // Local `feat2` is behind origin/feat2, and it is origin's newer tip that got merged: both tips are proven.
  branch(w, 'feat2', { push: true })
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'feat2', 'origin/feat2')
  w.commit(w.b, { file: 'feat2-more.txt', content: 'more\n', msg: 'more feat2 from b' })
  w.git(w.b, 'push', 'origin', 'feat2')
  w.git(w.a, 'fetch', 'origin')
  w.git(w.a, 'merge', '--ff-only', 'origin/feat2')

  const recs = records(w)
  const feat = recs.get('feat')
  assert.notEqual(feat.local.sha, feat.remote.sha)
  assert.notEqual(feat.bucket, 'merged')
  assert.equal(feat.proof, null)
  assert.equal(recs.get('lm').bucket, 'merged')
  assert.equal(recs.get('lm').remote, null)
  const feat2 = recs.get('feat2')
  assert.notEqual(feat2.local.sha, feat2.remote.sha)
  assert.equal(feat2.bucket, 'merged')
  assert.equal(feat2.proof, 'M1')
})

test('T7.5 slashes and punctuation in branch names pair and round-trip exactly (Review Focus 3)', (t) => {
  const w = world(t)
  const names = ['feat/a/b', 'backlog/12', 'fix-#3']
  const tips = Object.fromEntries(names.map((n) => [n, branch(w, n, { push: true })]))
  const recs = records(w)
  assert.deepEqual([...recs.keys()].sort(), [...names].sort())
  for (const n of names) {
    assert.equal(recs.get(n).local.sha, tips[n])
    assert.equal(recs.get(n).remote.sha, tips[n])
    assert.equal(recs.get(n).local.upstream, `origin/${n}`)
    assert.equal(recs.get(n).local.gone, false)
  }
})

test('T7.5b #946: a tag named like a branch\'s upstream: the upstream keeps its plain name', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'v2')
  w.commit(w.a, { file: 'v2.txt', content: 'v2\n', msg: 'work on v2' })
  w.git(w.a, 'push', '-u', 'origin', 'v2')
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'tag', 'origin/v2', 'main')
  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.json.branches.find((b) => b.name === 'v2').local.upstream, 'origin/v2')
})

test('T7.6 unpushed: local-only, ahead of its upstream, or in sync', (t) => {
  const w = world(t)
  branch(w, 'solo')
  branch(w, 'ahead2', { push: true })
  w.git(w.a, 'checkout', 'ahead2')
  w.commit(w.a, { file: 'ahead2-b.txt', content: 'b\n', msg: 'ahead 1' })
  w.commit(w.a, { file: 'ahead2-c.txt', content: 'c\n', msg: 'ahead 2' })
  w.git(w.a, 'checkout', 'main')
  branch(w, 'wip', { push: true })

  const recs = records(w)
  assert.equal(recs.get('solo').unpushed, 'local-only')
  assert.equal(recs.get('solo').local.upstream, null)
  assert.equal(recs.get('solo').local.ahead, 0)
  assert.equal(recs.get('ahead2').unpushed, 'ahead')
  assert.equal(recs.get('ahead2').local.ahead, 2)
  assert.equal(recs.get('wip').unpushed, null)
  assert.equal(recs.get('wip').local.ahead, 0)
  for (const n of ['solo', 'ahead2', 'wip']) assert.equal(recs.get(n).bucket, 'active')
})

// `m1` merged into this box's local main only, never pushed: proven against the local trunk when the repo may push it (phase 6 publishes it before
// apply re-proves), but a downgraded repo's proofs run against origin/main, which never gets it.
function mergedLocallyOnly(w) {
  branch(w, 'm1')
  w.git(w.a, 'merge', '--ff-only', 'm1')
}

test('T7.7 a downgraded (GitLab) repo: no remote-only records, no unpushed, proofs against origin/<trunk>', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  branch(w, 'b-only', { push: true, dir: w.b })
  w.git(w.a, 'fetch', 'origin')
  branch(w, 'lo')
  mergedLocallyOnly(w)

  const recs = records(w)
  assert.equal(recs.has('b-only'), false)
  assert.equal(recs.get('lo').bucket, 'active')
  assert.equal(recs.get('lo').unpushed, null)
  assert.notEqual(recs.get('m1').bucket, 'merged')
  assert.equal(recs.get('m1').proof, null)

  const gh = world(t)
  mergedLocallyOnly(gh)
  assert.equal(records(gh).get('m1').bucket, 'merged')
})

test('T7.8 worktrees: locked protects, a clean merged one joins mergedSet, a dirty one does not; detached and prunable', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one would read as PR-only and move every proof to origin/main
  branch(w, 'lk')
  branch(w, 'm1')
  w.git(w.a, 'merge', '--ff-only', 'm1')
  branch(w, 'm2')
  w.git(w.a, 'merge', '--ff-only', 'm2')
  branch(w, 'gone-wt')
  const wt = (name) => path.join(w.root, `wt ${name}`)
  w.git(w.a, 'worktree', 'add', wt('lk'), 'lk')
  w.git(w.a, 'worktree', 'lock', wt('lk'))
  w.git(w.a, 'worktree', 'add', wt('m1'), 'm1')
  w.git(w.a, 'worktree', 'add', wt('m2'), 'm2')
  fs.writeFileSync(path.join(wt('m2'), 'm2.txt'), 'changed\n')
  w.git(w.a, 'worktree', 'add', '--detach', wt('det'))
  w.git(w.a, 'worktree', 'add', wt('gone'), 'gone-wt')
  fs.rmSync(wt('gone'), { recursive: true, force: true })

  const r = repo(w.a, { env: w.env })
  const worktrees = listWorktrees(r)
  const byPath = new Map(worktrees.map((x) => [x.path, x]))
  const real = (name) => path.join(fs.realpathSync(w.root), `wt ${name}`)
  assert.equal(worktrees.length, 5) // the main tree is never listed
  assert.equal(byPath.get(real('lk')).locked, true)
  assert.equal(byPath.get(real('lk')).branch, 'lk')
  assert.equal(byPath.get(real('m1')).dirty, 0)
  assert.equal(byPath.get(real('m2')).dirty, 1)
  assert.equal(byPath.get(real('m2')).locked, false)
  assert.equal(byPath.get(real('det')).branch, null)
  assert.match(byPath.get(real('det')).head, /^[0-9a-f]{40}$/)
  assert.equal(byPath.get(real('gone')).prunable, true)
  assert.equal(byPath.get(real('gone')).dirty, 0)
  assert.equal(byPath.get(real('m1')).prunable, false)

  const recs = new Map(branchRecords(r, worktrees).map((rec) => [rec.name, rec]))
  assert.equal(recs.get('lk').bucket, 'protected')
  assert.equal(recs.get('lk').worktree, real('lk'))
  assert.equal(recs.get('m1').bucket, 'merged')
  assert.equal(recs.get('m2').bucket, 'merged')

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(result.json.mergedSet.includes('m1'))
  assert.ok(!result.json.mergedSet.includes('m2'))
  assert.ok(!result.json.mergedSet.includes('lk'))
})

test('T7.9 stashes: base branch, first parent, tracked plus untracked file counts, newest first', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'f1.txt', content: 'one\n', msg: 'f1' })
  w.commit(w.a, { file: 'f2.txt', content: 'two\n', msg: 'f2' })
  fs.writeFileSync(path.join(w.a, 'f1.txt'), 'one changed\n')
  fs.writeFileSync(path.join(w.a, 'f2.txt'), 'two changed\n')
  w.git(w.a, 'stash', 'push')
  const mainSha = w.git(w.a, 'rev-parse', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')
  const featSha = w.commit(w.a, { file: 'feat.txt', content: 'feat\n', msg: 'feat' })
  fs.writeFileSync(path.join(w.a, 'f1.txt'), 'one on feat\n')
  fs.writeFileSync(path.join(w.a, 'untracked.txt'), 'new\n')
  w.git(w.a, 'stash', 'push', '-u')
  w.git(w.a, 'checkout', '--detach')
  fs.writeFileSync(path.join(w.a, 'f2.txt'), 'two detached\n')
  w.git(w.a, 'stash', 'push')
  w.git(w.a, 'checkout', 'main')

  const stashes = listStashes(repo(w.a, { env: w.env }))
  assert.equal(stashes.length, 3)
  const [detached, feat, main] = stashes
  assert.equal(detached.base, null)
  assert.equal(detached.files, 1)
  assert.equal(feat.sha, w.git(w.a, 'rev-parse', 'stash@{1}'))
  assert.equal(feat.base, 'feat')
  assert.equal(feat.baseSha, featSha)
  assert.equal(feat.files, 2)
  assert.equal(main.sha, w.git(w.a, 'rev-parse', 'stash@{2}'))
  assert.equal(main.base, 'main')
  assert.equal(main.baseSha, mainSha)
  assert.equal(main.files, 2)
  assert.equal(typeof main.date, 'number')
})

// Everything under the common git dir that a write could land in — refs, packed-refs, reflogs, config, HEAD, every index — hashed by path, minus the
// object store (the M3 probe is allowed to leave an unreferenced loose object there, and nothing else).
function snapshot(gitDir) {
  const out = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(gitDir, full)
      if (rel === 'objects') continue
      if (entry.isDirectory()) walk(full)
      else out[rel] = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(gitDir)
  return out
}

test('T7.10 survey is read-only: refs, stashes, worktrees and every index are unchanged; only survey.json is written', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one would read as PR-only and move every proof to origin/main
  // A two-commit squash-merged branch so the M3 probe (the one proof that writes an object) actually runs; one commit would already prove M2.
  branch(w, 'sq')
  w.git(w.a, 'checkout', 'sq')
  w.commit(w.a, { file: 'sq-2.txt', content: 'sq 2\n', msg: 'sq 2' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--squash', 'sq')
  w.git(w.a, 'commit', '-m', 'squash sq')
  branch(w, 'wip', { push: true })
  branch(w, 'b-wip', { push: true, dir: w.b })
  w.git(w.a, 'fetch', 'origin')
  w.commit(w.a, { file: 'f.txt', content: 'f\n', msg: 'f' })
  fs.writeFileSync(path.join(w.a, 'f.txt'), 'f changed\n')
  w.git(w.a, 'stash', 'push')
  const wtPath = path.join(w.root, 'wt wip')
  w.git(w.a, 'worktree', 'add', wtPath, 'wip')
  // Same content, new mtime: a `status` that refreshes the index would rewrite the worktree's index here, which is exactly what must not happen.
  const file = path.join(wtPath, 'wip.txt')
  const later = new Date(Date.now() + 60_000)
  fs.utimesSync(file, later, later)

  const readOnly = () => [
    w.git(w.a, 'for-each-ref'),
    w.git(w.a, 'stash', 'list'),
    w.git(w.a, 'worktree', 'list', '--porcelain'),
  ]
  const gitDir = path.join(w.a, '.git')
  const before = readOnly()
  const filesBefore = snapshot(gitDir)

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)

  assert.deepEqual(readOnly(), before)
  const filesAfter = snapshot(gitDir)
  const added = Object.keys(filesAfter).filter((k) => !(k in filesBefore))
  assert.deepEqual(added, [path.join('git-sync', 'survey.json')])
  for (const [k, hash] of Object.entries(filesBefore)) assert.equal(filesAfter[k], hash, `${k} changed`)

  const s = result.json
  assert.equal(s.ok, true)
  assert.equal(s.cmd, 'survey')
  assert.equal(s.trunk, 'main')
  assert.equal(s.remoteKind, 'github')
  assert.equal(s.pushAllowed, true)
  assert.equal(s.downgraded, false)
  assert.equal(s.staleDays, 30)
  assert.equal(s.gh, 'ok')
  // The decision round is Task 8's (plan.test.mjs); here only that the payload carries it, built from this same survey.
  assert.equal(s.rounds[0][0].id, 'merged')
  assert.deepEqual(s.followups.merged.flat().map((q) => q.id), ['merged-pick:0'])
  assert.equal(s.stashes.length, 1)
  assert.equal(s.worktrees.length, 1)
  const sq = s.branches.find((b) => b.name === 'sq')
  assert.equal(sq.bucket, 'merged')
  assert.equal(sq.proof, 'M3')
  assert.equal(sq.reason, 'merged: squash (M3)')
  assert.deepEqual(s.mergedSet, ['sq'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(gitDir, 'git-sync', 'survey.json'), 'utf8')), s)
})

test('T7.11 a branch checked out in the main tree is protected (§5 "is the current HEAD")', (t) => {
  const w = world(t)
  w.rules([]) // a gh that answers: with the PR status unknown, every branch is protected and this rule goes untested
  branch(w, 'here', { daysAgo: 60 })
  branch(w, 'there', { daysAgo: 60 })
  w.git(w.a, 'checkout', 'here')
  const recs = records(w)
  const here = recs.get('here')
  assert.equal(here.bucket, 'protected')
  assert.equal(here.reason, 'checked out in the main tree')
  assert.equal(here.unpushed, null)
  // The control: the same branch, not checked out, is offered for deletion.
  assert.equal(recs.get('there').bucket, 'abandoned')
})

test('T7.12 a missing proof ref is no proof, never a crash (R12)', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  branch(w, 'm1')
  w.git(w.a, 'merge', '--ff-only', 'm1')
  w.git(w.a, 'update-ref', '-d', 'refs/remotes/origin/main')
  const rec = records(w).get('m1')
  assert.equal(rec.proof, null)
  assert.notEqual(rec.bucket, 'merged')
})

test('T7.13 M4 fills in only for a single tip M1–M3 left unproven', (t) => {
  const w = world(t)
  // Unmerged locally; GitHub says its PR merged at exactly this tip (a server-side squash no local proof can see).
  const ghTip = branch(w, 'gh-sq', { push: true })
  // This box merged `half`, the other box pushed one more commit, and that newer origin tip is the merged PR's head.
  branch(w, 'half', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'half')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'half', 'origin/half')
  const halfRemote = w.commit(w.b, { file: 'half-more.txt', content: 'more\n', msg: 'more half from b' })
  w.git(w.b, 'push', 'origin', 'half')
  // Local and remote diverged and neither is merged: one PR head can never cover both.
  branch(w, 'split', { push: true })
  w.git(w.a, 'checkout', 'split')
  w.commit(w.a, { file: 'split-local.txt', content: 'l\n', msg: 'split local' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', '-b', 'split', 'origin/split')
  const splitRemote = w.commit(w.b, { file: 'split-remote.txt', content: 'r\n', msg: 'split remote' })
  w.git(w.b, 'push', 'origin', 'split')
  w.git(w.a, 'fetch', 'origin')
  const merged = (number, headRefOid) => ({ stdout: `${JSON.stringify([{ number, state: 'MERGED', headRefOid, baseRefName: 'main' }])}\n` })
  w.stub('gh', {
    stdout: '[]\n',
    byArgs: { '--head gh-sq': merged(4, ghTip), '--head half': merged(5, halfRemote), '--head split': merged(6, splitRemote) },
  })

  const recs = records(w)
  assert.equal(recs.get('gh-sq').bucket, 'merged')
  assert.equal(recs.get('gh-sq').proof, 'M4')
  assert.equal(recs.get('gh-sq').reason, 'merged: PR #4 (M4)')
  assert.equal(recs.get('half').bucket, 'merged')
  assert.equal(recs.get('half').proof, 'M1')
  assert.equal(recs.get('split').proof, null)
  assert.notEqual(recs.get('split').bucket, 'merged')
  // #598: each tip carries its own proof, so the plan can tell apply that `half`'s remote copy rests on M4 while its local tip rests on M1.
  assert.equal(recs.get('half').local.proof, 'M1')
  assert.equal(recs.get('half').remote.proof, 'M4')
  assert.equal(recs.get('gh-sq').local.proof, 'M4')
  assert.equal(recs.get('gh-sq').remote.proof, 'M4')
  assert.equal(recs.get('split').local.proof, null)
  assert.equal(recs.get('split').remote.proof, null)
})

// A merged branch `name` checked out in its own linked worktree under the world root, returning the worktree's realpath (how git reports it).
function mergedInWorktree(w, name) {
  branch(w, name)
  w.git(w.a, 'merge', '--ff-only', name)
  const wtPath = path.join(w.root, `wt ${name}`)
  w.git(w.a, 'worktree', 'add', wtPath, name)
  return path.join(fs.realpathSync(w.root), `wt ${name}`)
}

test('T7.14 ignored files count as dirty unless they sit under a junk directory (R14)', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one would read as PR-only and move every proof to origin/main
  w.commit(w.a, { file: '.gitignore', content: 'node_modules/\n.env\nsecrets/\n', msg: 'ignore more' })
  const env = mergedInWorktree(w, 'env')
  fs.writeFileSync(path.join(env, '.env'), 'TOKEN=local\n')
  const junk = mergedInWorktree(w, 'junk')
  fs.mkdirSync(path.join(junk, 'node_modules'))
  fs.writeFileSync(path.join(junk, 'node_modules', 'x.js'), 'x\n')
  const nested = mergedInWorktree(w, 'nested')
  fs.mkdirSync(path.join(nested, 'pkg', 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(nested, 'pkg', 'node_modules', 'dep', 'index.js'), 'dep\n')
  // An ignored directory is one status entry however many files it holds, and its contents are the user's, not junk.
  const secrets = mergedInWorktree(w, 'secrets')
  fs.mkdirSync(path.join(secrets, 'secrets'))
  fs.writeFileSync(path.join(secrets, 'secrets', 'a.key'), 'a\n')
  fs.writeFileSync(path.join(secrets, 'secrets', 'b.key'), 'b\n')

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const dirty = Object.fromEntries(result.json.worktrees.map((wt) => [wt.path, wt.dirty]))
  assert.equal(dirty[env], 1)
  assert.equal(dirty[junk], 0)
  assert.equal(dirty[nested], 0)
  assert.equal(dirty[secrets], 1)
  assert.deepEqual([...result.json.mergedSet].sort(), ['junk', 'nested'])
  for (const name of ['env', 'junk', 'nested', 'secrets']) assert.equal(result.json.branches.find((b) => b.name === name).bucket, 'merged')
})

test('T7.15 a branch checked out in several worktrees: protected if any is locked, in mergedSet only if all are clean', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one would read as PR-only and move every proof to origin/main
  const lockedDirty = mergedInWorktree(w, 'multi')
  w.git(w.a, 'worktree', 'lock', lockedDirty)
  fs.writeFileSync(path.join(lockedDirty, 'multi.txt'), 'changed\n')
  w.git(w.a, 'worktree', 'add', '-f', path.join(w.root, 'wt multi 2'), 'multi')
  const dirtyFirst = mergedInWorktree(w, 'twice')
  fs.writeFileSync(path.join(dirtyFirst, 'twice.txt'), 'changed\n')
  w.git(w.a, 'worktree', 'add', '-f', path.join(w.root, 'wt twice 2'), 'twice')

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const rec = (name) => result.json.branches.find((b) => b.name === name)
  assert.equal(rec('multi').bucket, 'protected')
  assert.equal(rec('multi').reason, 'checked out in a locked worktree')
  assert.equal(rec('twice').bucket, 'merged')
  assert.deepEqual(result.json.mergedSet, [])
})

test('T7.16 a branch mid-rebase or mid-bisect in a linked worktree is still checked out there, so protected', (t) => {
  const w = world(t)
  // `rb` and main both change the same file, so the rebase stops on a conflict and the worktree's HEAD goes detached.
  const rbWt = mergedInWorktree(w, 'rb')
  w.commit(rbWt, { file: 'shared.txt', content: 'from rb\n', msg: 'rb side' })
  w.commit(w.a, { file: 'shared.txt', content: 'from main\n', msg: 'main side' })
  assert.throws(() => w.git(rbWt, 'rebase', 'main'))
  // Bisecting `bs` against main checks out a detached midpoint in its worktree.
  const bsWt = mergedInWorktree(w, 'bs')
  w.commit(bsWt, { file: 'bs-2.txt', content: '2\n', msg: 'bs 2' })
  w.commit(bsWt, { file: 'bs-3.txt', content: '3\n', msg: 'bs 3' })
  w.git(bsWt, 'bisect', 'start', 'bs', 'main')

  const r = repo(w.a, { env: w.env })
  const worktrees = listWorktrees(r)
  const byPath = new Map(worktrees.map((x) => [x.path, x]))
  assert.equal(byPath.get(rbWt).branch, 'rb')
  assert.equal(byPath.get(bsWt).branch, 'bs')
  const recs = new Map(branchRecords(r, worktrees).map((rec) => [rec.name, rec]))
  assert.equal(recs.get('rb').bucket, 'protected')
  assert.equal(recs.get('rb').worktree, rbWt)
  assert.equal(recs.get('rb').reason, 'mid-rebase in a worktree')
  assert.equal(recs.get('bs').bucket, 'protected')
  assert.equal(recs.get('bs').reason, 'mid-bisect in a worktree')
})

test('T7.17 a local refs/heads/HEAD never becomes a record', (t) => {
  const w = world(t)
  // Created after `real`: once refs/heads/HEAD exists, any later git command that resolves plain `HEAD` fails as ambiguous.
  branch(w, 'real')
  w.git(w.a, 'update-ref', 'refs/heads/HEAD', w.git(w.a, 'rev-parse', 'main'))
  assert.deepEqual([...records(w).keys()], ['real'])
})

test('T7.18 ahead counts against origin/<name> when it exists, whatever the upstream says', (t) => {
  const w = world(t)
  // Pushed without -u: no upstream, but origin/nou exists and the local copy is one commit past it.
  branch(w, 'nou')
  w.git(w.a, 'push', 'origin', 'nou')
  w.git(w.a, 'checkout', 'nou')
  w.commit(w.a, { file: 'nou-2.txt', content: '2\n', msg: 'nou 2' })
  w.git(w.a, 'checkout', 'main')
  // Tracks origin/main rather than origin/tm, and is in sync with origin/tm.
  branch(w, 'tm', { push: true })
  w.git(w.a, 'branch', '--set-upstream-to=origin/main', 'tm')

  const recs = records(w)
  assert.equal(recs.get('nou').local.upstream, null)
  assert.equal(recs.get('nou').local.ahead, 1)
  assert.equal(recs.get('nou').unpushed, 'ahead')
  assert.equal(recs.get('tm').local.ahead, 0)
  assert.equal(recs.get('tm').unpushed, null)
})

test('T7.19 a prunable worktree whose directory still exists counts as dirty', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one would read as PR-only and move every proof to origin/main
  const wtPath = mergedInWorktree(w, 'orphan')
  fs.writeFileSync(path.join(wtPath, 'notes.txt'), 'mine\n')
  fs.rmSync(path.join(wtPath, '.git'))

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const wt = result.json.worktrees.find((x) => x.path === wtPath)
  assert.equal(wt.prunable, true)
  assert.equal(wt.dirty, 1)
  // The precondition the next line leans on: `orphan` is proven merged, so only the dirty prunable worktree keeps it out of the deletion set.
  const orphan = result.json.branches.find((b) => b.name === 'orphan')
  assert.equal(orphan.bucket, 'merged')
  assert.equal(orphan.proof, 'M1')
  assert.deepEqual(result.json.mergedSet, [])
})

test('T7.20 a gh failure on one branch leaves it unmerged and flagged, and never costs the next branch its open-PR protection (R17)', (t) => {
  const w = world(t)
  // Both are fast-forward merged into main (M1); `flaky` sorts first, so its failed lookup runs before `open-y`'s.
  for (const name of ['flaky', 'open-y']) {
    branch(w, name)
    w.git(w.a, 'merge', '--ff-only', name)
  }
  const open = `${JSON.stringify([{ number: 8, state: 'OPEN', headRefOid: 'x', baseRefName: 'main' }])}\n`
  w.stub('gh', { stdout: open, byArgs: { '--head flaky': { exit: 1, stderr: 'HTTP 502\n', stdout: '' } } })

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stderr)
  const recs = new Map(result.json.branches.map((rec) => [rec.name, rec]))
  assert.equal(recs.get('open-y').bucket, 'protected')
  assert.equal(recs.get('open-y').reason, 'open PR #8')
  const flaky = recs.get('flaky')
  assert.equal(flaky.bucket, 'active')
  assert.equal(flaky.proof, null)
  assert.match(flaky.reason, /PR status unknown \(gh failed\)$/)
  assert.equal(flaky.unpushed, 'local-only')
  assert.deepEqual(result.json.mergedSet, [])
})

test('T7.21 gh absent: an M1-merged branch stays merged and the payload says gh is absent (R17)', (t) => {
  const w = world(t)
  branch(w, 'done')
  w.git(w.a, 'merge', '--ff-only', 'done')
  // gh absent reads as a PR-only trunk, whose proofs run against origin/main — so the merge has to be there, not only in the local trunk.
  w.git(w.a, 'push', 'origin', 'main')

  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.gh, 'absent')
  assert.equal(result.json.trunkPrOnly, true)
  const [done] = result.json.branches
  assert.equal(done.bucket, 'merged')
  assert.equal(done.proof, 'M1')
  assert.deepEqual(result.json.mergedSet, ['done'])
})

test('T7.22 a branch mid-rebase or mid-bisect in the main tree is protected even though HEAD reads detached', (t) => {
  const w = world(t)
  // `mr` conflicts with main on shared.txt, so rebasing it in the main tree stops with HEAD detached.
  branch(w, 'mr')
  w.git(w.a, 'checkout', 'mr')
  w.commit(w.a, { file: 'shared.txt', content: 'from mr\n', msg: 'mr side' })
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'shared.txt', content: 'from main\n', msg: 'main side' })
  w.git(w.a, 'checkout', 'mr')
  assert.throws(() => w.git(w.a, 'rebase', 'main'))
  assert.equal(records(w).get('mr').reason, 'mid-rebase in the main tree')
  assert.equal(records(w).get('mr').bucket, 'protected')
  w.git(w.a, 'rebase', '--abort')
  w.git(w.a, 'checkout', 'main')

  // Bisecting from `bs` detaches HEAD at a midpoint; BISECT_START remembers `bs` as the branch to return to.
  branch(w, 'bs')
  w.git(w.a, 'checkout', 'bs')
  w.commit(w.a, { file: 'bs-2.txt', content: '2\n', msg: 'bs 2' })
  w.commit(w.a, { file: 'bs-3.txt', content: '3\n', msg: 'bs 3' })
  w.git(w.a, 'bisect', 'start', 'bs', 'main')
  const bs = records(w).get('bs')
  assert.equal(bs.bucket, 'protected')
  assert.equal(bs.reason, 'mid-bisect in the main tree')
})

// #935: `offTrunk` is what deleting the branch would lose, the commits on its present tips that `origin/<trunk>` does not hold; `ahead` is what a push would
// send. The two differ whenever the comparison itself is what goes, so each world below is one where `ahead` alone would mislead.
function more(w, dir, name, n, { daysAgo } = {}) {
  w.git(dir, 'checkout', name)
  for (let i = 0; i < n; i++) w.commit(dir, { file: `${name}-more-${i}.txt`, content: `${i}\n`, msg: `${name} more ${i}`, daysAgo })
}
const optionText = (s, name) => s.rounds.flat().filter((q) => /^(asked|superseded):/.test(q.id)).flatMap((q) => q.options).find((o) => o.label === name).description

// `shared`: two commits on both sides, and one more that only the other box pushed. All 40 days old, so it is abandoned.
function sharedWorld(t, opts) {
  const w = world(t, opts)
  if (!opts) w.rules([])
  branch(w, 'shared', { daysAgo: 40 })
  more(w, w.a, 'shared', 1, { daysAgo: 40 })
  w.git(w.a, 'push', '-u', 'origin', 'shared')
  w.git(w.a, 'checkout', 'main')
  w.git(w.b, 'fetch', 'origin')
  w.git(w.b, 'checkout', 'shared')
  w.commit(w.b, { file: 'theirs.txt', content: 'theirs\n', msg: 'theirs', daysAgo: 40 })
  w.git(w.b, 'push', 'origin', 'shared')
  w.git(w.a, 'fetch', 'origin')
  return w
}

test('T7.23 offTrunk counts the unmerged commits of a branch whose upstream is gone, and ahead is null, not 0', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'gone')
  more(w, w.a, 'gone', 2)
  w.git(w.a, 'push', '-u', 'origin', 'gone')
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'push', 'origin', '--delete', 'gone')
  const s = surveyOf(w)
  const rec = s.branches.find((b) => b.name === 'gone')
  assert.equal(rec.bucket, 'gone-unproven')
  assert.equal(rec.local.ahead, null)
  assert.equal(rec.offTrunk, 3)
  assert.match(optionText(s, 'gone'), /, 3 commits not on origin\/main, local only, /)
  assert.doesNotMatch(optionText(s, 'gone'), /ahead/)
})

test('T7.24 offTrunk covers the local and the remote tip, each commit once', (t) => {
  const s = surveyOf(sharedWorld(t))
  const rec = s.branches.find((b) => b.name === 'shared')
  assert.equal(rec.bucket, 'abandoned')
  assert.equal(rec.offTrunk, 3)
  assert.match(optionText(s, 'shared'), /, 3 commits not on origin\/main, local\+remote, /)
})

test('T7.25 offTrunk of a local-only or a remote-only branch counts the one tip it has', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'solo', { daysAgo: 40 })
  branch(w, 'theirs', { daysAgo: 40, push: true, dir: w.b })
  w.git(w.a, 'fetch', 'origin')
  const s = surveyOf(w)
  assert.match(optionText(s, 'solo'), /, 1 commit not on origin\/main, local only, /)
  assert.match(optionText(s, 'theirs'), /, 1 commit not on origin\/main, remote only, /)
})

test('T7.26 offTrunk in a downgraded repo covers the local tip only, since the remote copy is kept', (t) => {
  const s = surveyOf(sharedWorld(t, { host: 'gitlab.com' }))
  assert.equal(s.downgraded, true)
  assert.equal(s.branches.find((b) => b.name === 'shared').offTrunk, 2)
  assert.match(optionText(s, 'shared'), /, 2 commits not on origin\/main, local\+remote \(remote kept\), /)
})

test('T7.27 offTrunk is null without origin/<trunk>: the survey still answers and the option names no count', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'solo', { daysAgo: 40 })
  w.git(w.a, 'update-ref', '-d', 'refs/remotes/origin/main')
  const s = surveyOf(w)
  assert.equal(s.branches.find((b) => b.name === 'solo').offTrunk, null)
  assert.match(optionText(s, 'solo'), /^40d old, local only, /)
})

test('T7.28 offTrunk is null on a record no question offers for deletion without a proof', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'done')
  w.git(w.a, 'merge', '--ff-only', 'done')
  branch(w, 'wip')
  const recs = records(w)
  assert.deepEqual([recs.get('done').bucket, recs.get('done').offTrunk], ['merged', null])
  assert.deepEqual([recs.get('wip').bucket, recs.get('wip').offTrunk], ['active', null])
})

// B1: the survey reads the trunk's ruleset once, so later phases know whether a push to the trunk can land at all.
const apiCalls = (w) => w.calls().filter((c) => c.name === 'gh' && c.argv.includes('api'))
const surveyOf = (w) => {
  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

test('B1.1 a pull_request rule on the trunk makes it PR-only', (t) => {
  const w = world(t)
  w.rules([{ type: 'pull_request' }])
  const s = surveyOf(w)
  assert.equal(s.trunkPrOnly, true)
  assert.equal(s.trunkPrOnlyReason, 'ruleset')
  assert.equal(s.carry, null)
})

test('B1.2 rules without a pull_request rule, or none at all, leave the trunk pushable', (t) => {
  const w = world(t)
  w.rules([{ type: 'deletion' }, { type: 'non_fast_forward' }])
  const s = surveyOf(w)
  assert.equal(s.trunkPrOnly, false)
  assert.equal(s.trunkPrOnlyReason, 'no-rule')
  const e = world(t)
  e.rules([])
  const none = surveyOf(e)
  assert.equal(none.trunkPrOnly, false)
  assert.equal(none.trunkPrOnlyReason, 'no-rule')
})

test('B1.3 gh absent on a GitHub remote reads as PR-only', (t) => {
  const w = world(t)
  const s = surveyOf(w)
  assert.equal(s.trunkPrOnly, true)
  assert.equal(s.trunkPrOnlyReason, 'gh-absent')
})

test('B1.4 a failing rules call, or an answer that is not an array, reads as PR-only', (t) => {
  const w = world(t)
  w.stub('gh', { stdout: '[]', byArgs: { api: { exit: 1, stderr: 'HTTP 404' } } })
  const failed = surveyOf(w)
  assert.equal(failed.trunkPrOnly, true)
  assert.equal(failed.trunkPrOnlyReason, 'gh-failed')

  const o = world(t)
  o.stub('gh', { stdout: '[]', byArgs: { api: { stdout: '{"message":"x"}' } } })
  const obj = surveyOf(o)
  assert.equal(obj.trunkPrOnly, true)
  assert.equal(obj.trunkPrOnlyReason, 'gh-failed')

  const j = world(t)
  j.stub('gh', { stdout: '[]', byArgs: { api: { stdout: 'not json' } } })
  assert.equal(surveyOf(j).trunkPrOnlyReason, 'gh-failed')
})

test('B1.5 a non-GitHub remote is never PR-only and never asks gh', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  w.rules([{ type: 'pull_request' }])
  const s = surveyOf(w)
  assert.equal(s.trunkPrOnly, false)
  assert.equal(s.trunkPrOnlyReason, 'not-github')
  assert.equal(apiCalls(w).length, 0)
})

test('B1.6 a downgraded GitHub repo (git-sync.push=false) is never PR-only and never asks gh', (t) => {
  const w = world(t)
  w.rules([{ type: 'pull_request' }])
  w.git(w.a, 'config', 'git-sync.push', 'false')
  const s = surveyOf(w)
  assert.equal(s.trunkPrOnly, false)
  assert.equal(s.trunkPrOnlyReason, 'downgraded')
  assert.equal(apiCalls(w).length, 0)
})

test('B1.7 one rules call per survey, against the origin slug and the trunk; githubSlugOf parses both URL shapes', (t) => {
  const w = world(t)
  w.rules([])
  surveyOf(w)
  const calls = apiCalls(w)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].argv.includes('repos/example/demo/rules/branches/main'), calls[0].argv.join(' '))

  const urlOf = (url) => {
    const x = world(t)
    x.git(x.a, 'config', 'remote.origin.url', url)
    return githubSlugOf(x.ctx(x.a))
  }
  assert.equal(urlOf('https://github.com/o/r.git'), 'o/r')
  assert.equal(urlOf('git@github.com:o/r.git'), 'o/r')
  assert.equal(urlOf('https://github.com/o/r'), 'o/r')
  assert.equal(urlOf('https://github.com/o/r/'), 'o/r')
  assert.equal(urlOf('https://gitlab.com/o/r.git'), null)
})

test('B1.8 trunkAhead counts local trunk commits missing from origin/<trunk>', (t) => {
  const w = world(t)
  w.rules([])
  assert.equal(surveyOf(w).trunkAhead, 0)
  w.commit(w.a, { file: 'one.txt', content: '1\n', msg: 'one' })
  w.commit(w.a, { file: 'two.txt', content: '2\n', msg: 'two' })
  assert.equal(surveyOf(w).trunkAhead, 2)
})

test('B1.9 a branch merged only into unpushed trunk commits is not merged when the trunk is PR-only, and still is when it is not', (t) => {
  const w = world(t)
  w.rules([{ type: 'pull_request' }])
  mergedLocallyOnly(w)
  const prOnly = surveyOf(w).branches.find((b) => b.name === 'm1')
  assert.notEqual(prOnly.bucket, 'merged')
  assert.equal(prOnly.proof, null)

  const open = world(t)
  open.rules([])
  mergedLocallyOnly(open)
  assert.equal(surveyOf(open).branches.find((b) => b.name === 'm1').bucket, 'merged')
})

// B2: a PR-only trunk with local-only commits offers to carry them to a branch and a PR.
const PR_ONLY = [{ type: 'pull_request' }]
const aheadWorld = (t, msgs, rules = PR_ONLY) => {
  const w = world(t)
  w.rules(rules)
  msgs.forEach((msg, i) => w.commit(w.a, { file: `ahead-${i}.txt`, content: `${i}\n`, msg }))
  return w
}

test('B2.1 a PR-only trunk ahead of origin carries a branch, tip, commits oldest first, a title and the first question', (t) => {
  const w = aheadWorld(t, ['first change', 'second change'])
  const tip = w.git(w.a, 'rev-parse', 'main')
  const s = surveyOf(w)
  assert.match(s.carry.branch, /^sync\/main-\d{8}-\d{4}$/)
  assert.equal(s.carry.ahead, 2)
  assert.equal(s.carry.tip, tip)
  assert.deepEqual(s.carry.commits.map((c) => c.subject), ['first change', 'second change'])
  assert.equal(s.carry.commits[1].sha, tip)
  assert.equal(s.carry.title, 'chore(git-sync): carry 2 local main commits')
  const q = s.rounds[0][0]
  assert.equal(q.id, 'carry')
  assert.equal(q.header, 'PR-only')
  assert.equal(q.multiSelect, false)
  assert.equal(q.question, `main only accepts pull requests here and 2 local commits are not on origin. Move them to ${s.carry.branch} and open a PR?`)
  assert.deepEqual(q.options, [
    { label: 'Open a PR', description: `push ${s.carry.branch}, reset local main to origin/main, open "chore(git-sync): carry 2 local main commits"` },
    { label: 'Leave on main', description: 'keep them local; nothing is pushed' },
  ])
})

test('B2.2 the title is the lone commit subject only when it passes the PR-title rule', (t) => {
  assert.equal(surveyOf(aheadWorld(t, ['fix(api): x'])).carry.title, 'fix(api): x')
  assert.equal(surveyOf(aheadWorld(t, ['WIP stuff'])).carry.title, 'chore(git-sync): carry 1 local main commits')
  assert.equal(surveyOf(aheadWorld(t, ['chore!: x'])).carry.title, 'chore(git-sync): carry 1 local main commits')
  const one = surveyOf(aheadWorld(t, ['fix(api): x']))
  assert.match(one.rounds[0][0].question, /^main only accepts pull requests here and 1 local commit is not on origin\./)
})

test('B2.3 no carry when the trunk is not ahead, or not PR-only', (t) => {
  const level = world(t)
  level.rules(PR_ONLY)
  const s = surveyOf(level)
  assert.equal(s.trunkPrOnly, true)
  assert.equal(s.carry, null)
  assert.ok(!s.rounds.flat().some((q) => q.id === 'carry'))

  const open = aheadWorld(t, ['feat: x'], [])
  const o = surveyOf(open)
  assert.equal(o.trunkAhead, 1)
  assert.equal(o.carry, null)
  assert.ok(!o.rounds.flat().some((q) => q.id === 'carry'))
})

test('B2.4 unattended never answers the carry question', (t) => {
  const s = surveyOf(aheadWorld(t, ['feat: x']))
  assert.ok(s.rounds.flat().some((q) => q.id === 'carry'))
  assert.ok(!Object.hasOwn(s.unattended, 'carry'))
})

test('B2.5 prTitleOk is the repo PR-title rule', () => {
  for (const ok of ['feat: a', 'fix(x-1): a', 'perf!: a', 'docs(y): a']) assert.equal(prTitleOk(ok), true, ok)
  for (const no of ['chore!: a', 'Feat: a', 'feat(X): a', 'feat a', 'revert: a']) assert.equal(prTitleOk(no), false, no)
})

// #1003, R62. Branches of every bucket among 120 names: `b040` is merged by its PR at the tip, `b119` (the third group) has an open one,
// `b000` is the trunk's tip.
test('T7.29 120 branches are 3 graphql calls, one more for their commits (R74), and no pr list call, and every record equals the one-call-per-branch answer', (t) => {
  const w = world(t)
  const main = w.git(w.a, 'rev-parse', 'main')
  const old = branch(w, 'tmp-old', { daysAgo: 40 })
  const fresh = branch(w, 'tmp-fresh')
  w.git(w.a, 'branch', '-D', 'tmp-old', 'tmp-fresh')
  const names = Array.from({ length: 120 }, (_, i) => `b${String(i).padStart(3, '0')}`)
  const tipOf = (i) => (i === 0 ? main : i % 2 ? old : fresh)
  w.gitIn(w.a, names.map((name, i) => `create refs/heads/${name} ${tipOf(i)}\n`).join(''), 'update-ref', '--stdin')
  const prs = {
    b040: [{ number: 40, state: 'MERGED', headRefOid: fresh, baseRefName: 'main' }],
    b042: [{ number: 42, state: 'MERGED', headRefOid: fresh, baseRefName: 'feat/base' }],
    b119: [{ number: 118, state: 'MERGED', headRefOid: old, baseRefName: 'main' }, { number: 119, state: 'OPEN', headRefOid: old, baseRefName: 'main' }],
  }
  const count = (word) => w.calls().filter((c) => c.argv.includes(word)).length

  w.ghKnows(prs)
  const batched = branchRecords(repo(w.a, { env: w.env }))
  assert.deepEqual([count('graphql'), count('list')], [4, 0])
  const byName = new Map(batched.map((rec) => [rec.name, rec]))
  assert.deepEqual(['b000', 'b001', 'b002', 'b040', 'b042', 'b119'].map((name) => byName.get(name).bucket), ['merged', 'abandoned', 'active', 'merged', 'active', 'protected'])
  assert.equal(byName.get('b040').proof, 'M4')
  assert.equal(byName.get('b119').openPr, 119)

  w.ghKnows(prs, { graphql: 'exit' })
  assert.deepEqual(branchRecords(repo(w.a, { env: w.env })), batched)
  assert.deepEqual([count('graphql'), count('list')], [8, 120])
})

test('T7.30 a partial clone whose downloads hang waits for one timeout, not one per branch, and offers no unproven branch as merged (R65)', (t) => {
  const w = world(t)
  const lines = (n, edits = {}) => Array.from({ length: 20 }, (_, i) => `${n} ${i} ${edits[i] ?? ''}\n`).join('')
  const names = ['s1', 's2', 's3', 's4', 's5']
  for (const n of names) w.commit(w.b, { file: `${n}.txt`, content: lines(n), msg: `add ${n}` })
  w.git(w.b, 'push', 'origin', 'main')
  for (const n of names) {
    w.git(w.b, 'checkout', '-q', '-b', n, 'origin/main')
    w.commit(w.b, { file: `${n}.txt`, content: lines(n, { 2: 'x' }), msg: 'one' })
    w.commit(w.b, { file: `${n}.txt`, content: lines(n, { 2: 'x', 3: 'y' }), msg: 'two' })
    w.git(w.b, 'push', 'origin', n)
  }
  w.git(w.b, 'checkout', '-q', 'main')
  for (const n of names) {
    w.commit(w.b, { file: `${n}.txt`, content: lines(n, { 2: 'x', 3: 'y' }), msg: `squash ${n}` })
    w.commit(w.b, { file: `${n}.txt`, content: lines(n, { 2: 'x', 3: 'y', 15: 'later' }), msg: `${n} later` })
  }
  w.git(w.b, 'push', 'origin', 'main')

  const p = w.partialClone()
  for (const n of names) w.git(p.dir, 'branch', '-q', n, `origin/${n}`)
  const slow = path.join(w.root, 'slow')
  fs.cpSync(p.dir, slow, { recursive: true })
  const buckets = (json) => names.map((n) => json.branches.find((b) => b.name === n)?.bucket)
  assert.deepEqual(buckets(w.cli(p.dir, ['survey']).json), names.map(() => 'merged'), 'with downloads that work')

  p.serve(0)
  const start = Date.now()
  const { json } = w.cli(slow, ['survey'], { GIT_SYNC_GIT_NET_TIMEOUT_MS: '3000' })
  const took = Date.now() - start
  assert.deepEqual(buckets(json).filter((bucket) => bucket === 'merged'), [])
  assert.equal(p.pids().length, 1)
  assert.ok(took >= 3000 && took < 20_000, `${took} ms`)
})

// #1002, R67: with `log.showSignature` on, git prints the verifier's lines on stdout before each signed commit, and each one read as a commit of its own.
test('B2.10 a signed commit under log.showSignature=true is carried as one commit, with its own subject as the title', (t) => {
  const w = world(t)
  w.rules(PR_ONLY)
  w.signCommits()
  const sha = w.commit(w.a, { file: 'signed.txt', content: 'x\n', msg: 'fix: signed one' })
  assert.match(w.git(w.a, 'log', '-1'), /^gpg: Signature made/m, 'precondition: git prints the signature lines')
  const { carry } = surveyOf(w)
  assert.deepEqual(carry.commits, [{ sha, subject: 'fix: signed one' }])
  assert.equal(carry.title, 'fix: signed one')
})

test('T7.31 a signed commit under log.showSignature=true still reads in the reflog as the branch\'s own landed work (R50, R67)', (t) => {
  const w = world(t)
  w.rules([])
  w.signCommits()
  branch(w, 'feat')
  w.git(w.a, 'merge', '--ff-only', 'feat')
  const feat = surveyOf(w).branches.find((b) => b.name === 'feat')
  assert.equal(feat.bucket, 'merged')
  assert.equal(feat.unstarted, false)
})
