// End-to-end runs of the whole skill flow (Task 14), every phase through the CLI in SKILL.md's order, with the one step the model owns — writing the
// commit message and running `git commit -F -` with it on stdin — done here exactly as SKILL.md tells the model to. T14.4 is one world holding one of each thing
// the flow acts on; T14.5 runs the same flow again on the result and proves a second run on a tidy repo changes nothing (§10.10).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { world } from './world.mjs'

// A new branch off a's current HEAD with one commit, optionally pushed with an upstream, then back to `main` (plan.test.mjs's shape).
function branch(w, name, { push = false, daysAgo } = {}) {
  w.git(w.a, 'checkout', '-b', name)
  const tip = w.commit(w.a, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  if (push) w.git(w.a, 'push', '-u', 'origin', name)
  w.git(w.a, 'checkout', 'main')
  return tip
}

// The T14.4 world. On a: `old` pushed and 31 days stale; `solo` never pushed; `m1` pushed, fast-forwarded into a's local main (unpushed, so sync
// rebases it onto b's commit and survey has to prove it M2 against the local trunk) and checked out in its own clean worktree; one `-u` stash on
// main; `node_modules/` present; and a checked out on `feat` with an untracked file. On b: one commit to main, pushed, carrying the `package.json`
// whose `test` script verify runs against the npm stub.
function setup(t) {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  branch(w, 'old', { push: true, daysAgo: 31 })
  branch(w, 'solo')
  branch(w, 'm1', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'm1')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt m1'), 'm1')
  fs.writeFileSync(path.join(w.a, 'wip.txt'), 'stashed work\n')
  w.git(w.a, 'stash', 'push', '-u')
  const stashSha = w.git(w.a, 'rev-parse', 'stash@{0}')
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.git(w.a, 'checkout', '-b', 'feat')
  fs.writeFileSync(path.join(w.a, 'feat.txt'), 'uncommitted feature work\n')

  const bSha = w.commit(w.b, { file: 'package.json', content: `${JSON.stringify({ scripts: { test: 'x' } })}\n`, msg: 'add package.json' })
  w.git(w.b, 'push', 'origin', 'main')
  w.stub('npm', { stdout: 'ok\n' })
  return { w, stashSha, bSha }
}

function step(w, args, input) {
  const result = w.cli(w.a, args, {}, { input })
  assert.equal(result.status, 0, `${args[0]}: ${result.stdout}${result.stderr}`)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.cmd, args[0])
  return result.json
}

// SKILL.md's phases 0–8 in order. Phase 1's commit is the model's: only when stage-scan left something staged, `git commit -F -` with the message
// on stdin. Phase 4's answers go to `plan --answers -` on stdin, or `answers` is 'unattended' and `plan --unattended` takes the survey's own. Neither
// writes a file: Claude Code guards `.git/`, where the state dir sits (R41).
function run(w, answers) {
  const out = {}
  out.preflight = step(w, ['preflight'])
  out.stageScan = step(w, ['stage-scan'])
  if (!out.stageScan.clean) w.gitIn(w.a, `feat: ${out.stageScan.staged.join(', ')}\n`, 'commit', '-F', '-')
  out.sync = step(w, ['sync'])
  out.survey = step(w, ['survey'])
  out.plan = answers === 'unattended' ? step(w, ['plan', '--unattended']) : step(w, ['plan', '--answers', '-'], JSON.stringify(answers))
  out.verify = step(w, ['verify'])
  out.pushTrunk = step(w, ['push-trunk'])
  out.apply = step(w, ['apply'])
  out.report = step(w, ['report'])
  return out
}

const lines = (s) => s.split('\n').filter(Boolean)
const refs = (w, dir) => lines(w.git(dir, 'for-each-ref', '--format=%(refname) %(objectname)'))
const originHas = (w, name) => refs(w, w.origin).some((l) => l.startsWith(`refs/heads/${name} `))
const localHas = (w, name) => refs(w, w.a).some((l) => l.startsWith(`refs/heads/${name} `))

function firstRun(t) {
  const { w, stashSha, bSha } = setup(t)
  const out = run(w, { merged: 'all', asked: ['old'], push: ['solo', 'feat'], stashes: { [stashSha]: 'branch-local' } })
  return { w, stashSha, bSha, out }
}

test('T14.4 end to end: commit, sync, survey, plan, verify, push-trunk, apply, report on one world', (t) => {
  const { w, stashSha, bSha, out } = firstRun(t)

  assert.equal(out.preflight.startBranch, 'feat')
  assert.equal(out.preflight.dirty, true)
  assert.deepEqual(out.stageScan.staged, ['feat.txt'])
  assert.equal(out.sync.switchedFrom, 'feat')
  assert.equal(out.sync.pulled, 1)
  assert.deepEqual(out.survey.mergedSet, ['m1'])
  assert.deepEqual(out.survey.stashes.map((s) => s.sha), [stashSha])
  assert.equal(out.verify.status, 'green')
  assert.equal(out.pushTrunk.pushed, true)
  assert.ok(out.apply.results.every((r) => r.status === 'done'), JSON.stringify(out.apply.results))

  // a is on the trunk, level with origin, and the trunk holds b's commit.
  assert.equal(w.git(w.a, 'symbolic-ref', '--short', 'HEAD'), 'main')
  const mainSha = w.git(w.a, 'rev-parse', 'refs/heads/main')
  assert.equal(w.git(w.a, 'rev-parse', 'refs/remotes/origin/main'), mainSha)
  assert.equal(w.git(w.origin, 'rev-parse', 'refs/heads/main'), mainSha)
  w.git(w.a, 'merge-base', '--is-ancestor', bSha, mainSha)

  for (const name of ['m1', 'old']) {
    assert.ok(!localHas(w, name), `${name} still local`)
    assert.ok(!originHas(w, name), `${name} still on origin`)
  }
  for (const name of ['solo', 'feat']) assert.ok(originHas(w, name), `${name} not on origin`)
  const stashBranches = lines(w.git(w.a, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/stash/'))
  assert.equal(stashBranches.length, 1)
  assert.match(stashBranches[0], /^stash\/main-\d{8}$/)
  assert.equal(w.git(w.a, 'stash', 'list'), '')
  assert.equal(lines(w.git(w.a, 'worktree', 'list', '--porcelain')).filter((l) => l.startsWith('worktree ')).length, 1)

  assert.doesNotMatch(out.report.markdown, /Stopped at/)
  assert.match(out.report.markdown, /## Deleted/)
})

test('T14.5 idempotence: a second run on the result changes nothing', (t) => {
  const { w } = firstRun(t)
  const snapshot = () => ({
    refs: refs(w, w.a),
    stashes: w.git(w.a, 'stash', 'list'),
    worktrees: w.git(w.a, 'worktree', 'list', '--porcelain'),
    origin: refs(w, w.origin),
  })
  const before = snapshot()

  const out = run(w, {})
  assert.equal(out.stageScan.clean, true)
  assert.equal(out.sync.pulled, 0)
  assert.equal(out.pushTrunk.pushed, false)
  assert.equal(out.pushTrunk.reason, 'nothing-to-push')

  // One question left: pushing the local-only stash branch the first run made. R19 pads a lone candidate with its `Push none` sentinel, so the only
  // real option is that branch.
  const questions = out.survey.rounds.flat()
  assert.deepEqual(questions.map((q) => q.id), ['push:0'])
  const [stashBranch] = lines(w.git(w.a, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/stash/'))
  assert.deepEqual(questions[0].options.map((o) => o.label), [stashBranch, 'Push none'])
  assert.equal(out.survey.branches.find((b) => b.name === stashBranch).unpushed, 'local-only')
  assert.deepEqual(out.survey.followups.merged, [])

  assert.deepEqual(out.plan.actions, [])
  assert.deepEqual(out.apply.results, [])
  assert.deepEqual(snapshot(), before)
})

// #930: another session made a worktree and is editing in it, with nothing committed, when an unattended run comes by.
test('T14.6 an unattended run leaves a dirty worktree whose branch has no commits yet, and removes merged work beside it (R50)', (t) => {
  const w = world(t)
  w.rules([])
  const wt = path.join(w.root, 'wt fresh')
  w.git(w.a, 'worktree', 'add', '-b', 'fresh', wt)
  fs.writeFileSync(path.join(wt, 'new.txt'), 'the only copy\n')
  branch(w, 'done')
  w.git(w.a, 'merge', '--ff-only', 'done')

  const out = run(w, 'unattended')
  assert.deepEqual(out.survey.unattended, { merged: 'all' })
  assert.deepEqual(out.apply.results.map((r) => [r.kind, r.target, r.status]), [['delete-local', 'done', 'done']])
  assert.equal(fs.readFileSync(path.join(wt, 'new.txt'), 'utf8'), 'the only copy\n')
  assert.ok(localHas(w, 'fresh'))
  assert.match(out.report.markdown, /fresh.*no commits of its own yet \(M1\)/)
})

// The same worktree cut from a trunk commit not pushed yet: `sync` rebases that commit, so the branch's tip is proven M2 and is no longer on the trunk.
for (const trunkLog of ['with', 'without']) {
  test(`T14.7 a worktree cut from an unpushed trunk commit that sync rebased is kept too, ${trunkLog} the trunk's reflog (R50)`, (t) => {
    const w = world(t)
    w.rules([])
    w.commit(w.a, { file: 'local.txt', content: 'local\n', msg: 'local trunk work' })
    const wt = path.join(w.root, 'wt fresh')
    w.git(w.a, 'worktree', 'add', '-b', 'fresh', wt)
    fs.writeFileSync(path.join(wt, 'new.txt'), 'the only copy\n')
    w.commit(w.b, { file: 'remote.txt', content: 'remote\n', msg: 'work from the other machine' })
    w.git(w.b, 'push', 'origin', 'main')
    if (trunkLog === 'without') fs.rmSync(path.join(w.a, '.git', 'logs', 'refs', 'heads', 'main'))

    const out = run(w, 'unattended')
    const fresh = out.survey.branches.find((b) => b.name === 'fresh')
    assert.equal(fresh.proof, 'M2')
    assert.equal(fresh.unstarted, true)
    assert.equal(fresh.reason, 'no commits of its own yet (M2)')
    assert.deepEqual(out.survey.unattended, {})
    assert.deepEqual(out.apply.results, [])
    assert.equal(fs.readFileSync(path.join(wt, 'new.txt'), 'utf8'), 'the only copy\n')
  })
}

test('T14.8 a dirty worktree cut from a feature branch that was then squash-merged is kept, and the feature branch goes (R50)', (t) => {
  const w = world(t)
  w.rules([])
  w.git(w.a, 'checkout', '-b', 'feature')
  for (const n of ['one', 'two']) w.commit(w.a, { file: `${n}.txt`, content: `${n}\n`, msg: `feature ${n}` }) // two, or the squash is M2
  w.git(w.a, 'checkout', 'main')
  const wt = path.join(w.root, 'wt next')
  w.git(w.a, 'worktree', 'add', '-b', 'next', wt, 'feature')
  fs.writeFileSync(path.join(wt, 'new.txt'), 'the only copy\n')
  w.git(w.a, 'merge', '--squash', 'feature')
  w.git(w.a, 'commit', '-m', 'squash feature')

  const out = run(w, 'unattended')
  assert.deepEqual(out.apply.results.map((r) => [r.kind, r.target, r.status]), [['delete-local', 'feature', 'done']])
  assert.equal(fs.readFileSync(path.join(wt, 'new.txt'), 'utf8'), 'the only copy\n')
  assert.ok(localHas(w, 'next'))
  assert.match(out.report.markdown, /next.*no commits of its own yet \(M3\)/)
})

// A PR-only trunk with two local commits on it. One gh stub carries every call the flow makes (a second `stub` call would overwrite the first): the
// rules read says PR-only, `pr list` finds nothing, `pr create` prints the PR's URL.
const PR_URL = 'https://github.com/example/repo/pull/7'
function prOnlyWorld(t) {
  const w = world(t)
  w.stub('gh', {
    byArgs: {
      'rules/branches': { stdout: JSON.stringify([{ type: 'pull_request' }]) },
      'pr list': { stdout: '[]' },
      'pr create': { stdout: `${PR_URL}\n` },
    },
  })
  const tip = w.commit(w.a, { file: 'one.txt', content: '1\n', msg: 'feat: first local' })
  w.commit(w.a, { file: 'two.txt', content: '2\n', msg: 'fix: second local' })
  return { w, tip }
}

test('B6.1 a PR-only trunk with local commits: answering `pr` carries them to a branch on origin, resets the trunk and reports the PR', (t) => {
  const { w } = prOnlyWorld(t)
  const base = w.git(w.origin, 'rev-parse', 'refs/heads/main')
  const localTip = w.git(w.a, 'rev-parse', 'refs/heads/main')
  const out = run(w, { carry: 'pr' })

  assert.equal(out.survey.trunkPrOnly, true)
  assert.equal(out.survey.trunkPrOnlyReason, 'ruleset')
  assert.equal(out.survey.trunkAhead, 2)
  assert.deepEqual(out.survey.rounds.flat().map((q) => q.id), ['carry'])
  assert.equal(out.pushTrunk.pushed, false)
  assert.equal(out.pushTrunk.reason, 'pr-only')
  assert.deepEqual(out.apply.results.map((r) => [r.kind, r.status, r.reason]), [['carry-trunk', 'done', 'carried']])

  const branch = out.survey.carry.branch
  assert.match(branch, /^sync\/main-\d{8}-\d{4}$/)
  assert.equal(w.git(w.origin, 'rev-parse', `refs/heads/${branch}`), localTip)
  assert.equal(w.git(w.origin, 'rev-parse', 'refs/heads/main'), base, 'origin main is untouched')
  assert.equal(w.git(w.a, 'rev-parse', 'refs/heads/main'), base, 'local main equals origin')
  assert.equal(w.git(w.a, 'symbolic-ref', '--short', 'HEAD'), 'main')
  assert.ok(w.calls().some((c) => c.name === 'gh' && c.argv.includes('pr') && c.argv.includes('create')), 'gh pr create ran')

  assert.ok(out.report.markdown.includes(PR_URL), out.report.markdown)
  assert.ok(out.report.markdown.includes(`git reset --keep ${localTip}`), 'the report prints the way back')
  assert.doesNotMatch(out.report.markdown, /stay unpushed/)
})

test('B6.2 the same world with no answer pushes nothing and warns the commits stay unpushed', (t) => {
  const { w } = prOnlyWorld(t)
  const originBefore = refs(w, w.origin)
  const localTip = w.git(w.a, 'rev-parse', 'refs/heads/main')
  const out = run(w, {})

  assert.deepEqual(out.plan.actions, [])
  assert.deepEqual(out.apply.results, [])
  assert.equal(out.pushTrunk.pushed, false)
  assert.equal(out.pushTrunk.reason, 'pr-only')
  assert.deepEqual(refs(w, w.origin), originBefore)
  assert.equal(w.git(w.a, 'rev-parse', 'refs/heads/main'), localTip, 'local main keeps its commits')
  assert.ok(!w.calls().some((c) => c.name === 'gh' && c.argv.includes('create')), 'gh pr create never ran')
  assert.match(out.report.markdown, /2 local main commit\(s\) stay unpushed/)
})
