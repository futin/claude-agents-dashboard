// Tests for `report` (design.md §12): turns the state files every earlier phase left behind into one markdown summary — committed commits, the
// trunk's fate, deleted branches with recovery lines, everything that survived and why, pushed branches, stashes, worktrees, and warnings — without
// touching the repo itself. A stopped run reports only what happened before the stop; a partial run (fewer phases than a full one) must never throw.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { world } from './world.mjs'

// Same shape as survey.test.mjs's/apply.test.mjs's own helper: a new branch off `main` with one commit, optionally pushed with an upstream, then
// back to `main` so the next fixture step starts from the trunk.
function branch(w, name, { push = false, dir = w.a, daysAgo } = {}) {
  w.git(dir, 'checkout', '-b', name)
  const tip = w.commit(dir, { file: `${name}.txt`, content: `${name}\n`, msg: `work on ${name}`, daysAgo })
  if (push) w.git(dir, 'push', '-u', 'origin', name)
  w.git(dir, 'checkout', 'main')
  return tip
}

// T11.1/T8.4's world (apply.test.mjs): `name` pushed, fast-forwarded into a's local main, and checked out in its own clean worktree.
function mergedInWorktree(w, name) {
  const tip = branch(w, name, { push: true })
  w.git(w.a, 'merge', '--ff-only', name)
  w.git(w.a, 'worktree', 'add', path.join(w.root, `wt ${name}`), name)
  return tip
}

function surveyOf(w) {
  const result = w.cli(w.a, ['survey'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

function planCli(w, answers) {
  const file = path.join(w.root, 'answers.json')
  fs.writeFileSync(file, JSON.stringify(answers))
  const result = w.cli(w.a, ['plan', '--answers', file])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json.actions
}

// Phases 5 and 6 as the skill runs them. With no discoverable checks verify is `unverified`, which push-trunk still publishes (§10.6).
function publishTrunk(w) {
  assert.equal(w.cli(w.a, ['verify']).status, 0)
  const pushed = w.cli(w.a, ['push-trunk'])
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr)
  return pushed.json
}

function applied(w) {
  const result = w.cli(w.a, ['apply'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

function reportOf(w) {
  const result = w.cli(w.a, ['report'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

// apply.test.mjs's own helpers, copied rather than imported (this suite's convention): a hand-written action list run straight through `apply`,
// and the `[kind, status, reason]` shape most outcome assertions care about.
function appliedPlan(w, actions) {
  const file = path.join(w.root, 'hand plan.json')
  fs.writeFileSync(file, JSON.stringify({ actions }))
  const result = w.cli(w.a, ['apply', '--plan', file])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}
const outcomes = (json) => json.results.map((r) => [r.kind, r.status, r.reason])
const realWt = (w, name) => path.join(fs.realpathSync(w.root), `wt ${name}`)

// stash.test.mjs's own helpers, copied for the same reason: a stash addressed by SHA, its branch's date, and the two action shapes apply expects.
function stash(w, files, flags = []) {
  for (const [file, content] of files) fs.writeFileSync(path.join(w.a, file), content)
  w.git(w.a, 'stash', 'push', ...flags)
  return w.git(w.a, 'rev-parse', 'stash@{0}')
}
const ymd = (w, sha) => w.git(w.a, 'log', '-1', '--date=format-local:%Y%m%d', '--format=%cd', sha)
const branchAction = (sha, baseSha, push = false) => ({ kind: 'stash-branch', target: sha, expectTip: sha, push, baseSha })

// T11.12's world (apply.test.mjs): `m1` merged locally (never published), verify forced red or green by the `npm` stub, then push-trunk run.
function mergedLocallyOnly(t, checks) {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  branch(w, 'm1', { push: true })
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge m1', 'm1')
  fs.writeFileSync(path.join(w.a, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }))
  fs.mkdirSync(path.join(w.a, 'node_modules'), { recursive: true })
  w.stub('npm', checks === 'red' ? { stdout: 'ok\n', byArgs: { 'run test': { exit: 1, stderr: 'boom\n' } } } : { stdout: 'ok\n' })
  surveyOf(w)
  planCli(w, { merged: 'all' })
  w.cli(w.a, ['verify'])
  return w
}

test('T13.1 after a merged branch is fully deleted, ## Deleted carries both recovery lines', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const tip = mergedInWorktree(w, 'm1')
  surveyOf(w)
  planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)
  applied(w)

  const { markdown } = reportOf(w)
  assert.match(markdown, /^# git-sync report/)
  assert.ok(markdown.includes('## Deleted'), markdown)
  assert.ok(markdown.includes(`git branch m1 ${tip}`), markdown)
  assert.ok(markdown.includes(`git push origin ${tip}:refs/heads/m1`), markdown)
  // Fully deleted: nothing of m1 survives to keep.
  assert.ok(!markdown.includes('## Kept'), markdown)
})

test('T13.1b a downgraded repo deletes only the local side: the branch is under ## Deleted and ## Kept', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  const tip = branch(w, 'm1', { push: true })
  w.git(w.a, 'merge', '--ff-only', 'm1')
  w.git(w.a, 'push', 'origin', 'main')
  surveyOf(w)
  assert.deepEqual(planCli(w, { merged: 'all' }).map((a) => [a.kind, a.target]), [['delete-local', 'm1']])
  applied(w)

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Deleted'), ['- m1 (merged) — local', `  \`git branch m1 ${tip}\``], markdown)
  assert.deepEqual(sectionOf(markdown, 'Kept'), ['- m1 (merged): merged: merge or fast-forward (M1)'], markdown)
})

test('T13.2 ## Kept lists an active, a protected and an abandoned branch nobody picked', (t) => {
  const w = world(t)
  branch(w, 'wip', { push: true, daysAgo: 1 })
  branch(w, 'old', { push: true, daysAgo: 31 })
  const prTip = branch(w, 'open-pr', { push: true })
  w.stub('gh', {
    stdout: '[]\n',
    byArgs: { '--head open-pr': { stdout: `${JSON.stringify([{ number: 9, state: 'OPEN', headRefOid: prTip }])}\n` } },
  })
  surveyOf(w)
  planCli(w, {}) // nobody picks anything: every offered branch is left alone
  publishTrunk(w)
  applied(w)

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Kept'), markdown)
  assert.match(markdown, /^- wip \(unmerged\): last commit 1 day ago$/m)
  assert.ok(markdown.includes('- open-pr (protected): open PR #9'), markdown)
  assert.ok(markdown.includes('- old (unmerged): last commit 31 days ago, over the 30-day limit'), markdown)
  assert.ok(!markdown.includes('## Deleted'), markdown)
})

test('T13.3 warnings: a downgraded repo, an unverified repo, and a propagated .nvmrc mismatch', (t) => {
  const gl = world(t, { host: 'gitlab.com' })
  assert.equal(gl.cli(gl.a, ['preflight']).status, 0)
  const glReport = reportOf(gl)
  assert.ok(glReport.markdown.includes('downgraded: trunk not pushed, remote branches untouched'), glReport.markdown)

  const plain = world(t)
  assert.equal(plain.cli(plain.a, ['verify']).status, 0)
  const plainReport = reportOf(plain)
  assert.ok(plainReport.markdown.includes('unverified: no checks found'), plainReport.markdown)

  const nvmrc = world(t)
  fs.writeFileSync(path.join(nvmrc.a, '.nvmrc'), '1\n')
  nvmrc.stub('node', { stdout: 'v22.5.0\n' })
  assert.equal(nvmrc.cli(nvmrc.a, ['verify']).status, 0)
  const nvmrcReport = reportOf(nvmrc)
  assert.ok(nvmrcReport.markdown.includes('.nvmrc wants 1, active node is v22.5.0'), nvmrcReport.markdown)
})

test('T13.4 a run stopped at sync reports the stop and omits every later section', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'f.txt', content: 'from b\n', msg: 'b edits f' })
  w.git(w.b, 'push', 'origin', 'main')
  w.commit(w.a, { file: 'f.txt', content: 'from a\n', msg: 'a edits f' })
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const syncResult = w.cli(w.a, ['sync'])
  assert.equal(syncResult.json.stop, 'rebase-conflict')

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('Stopped at sync: rebase-conflict'), markdown)
  // Minor: the stop line carries its detail too (design.md §11 treats stop+detail as a pair), right after the bare stop code.
  assert.ok(markdown.includes(`Stopped at sync: rebase-conflict — ${JSON.stringify(syncResult.json.detail)}`), markdown)
  assert.ok(!markdown.includes('## Deleted'), markdown)
  assert.ok(!markdown.includes('## Kept'), markdown)
  assert.ok(!markdown.includes('## Trunk'), markdown)
})

test('T13.5 last-report.md is byte-identical to the returned markdown', (t) => {
  const w = world(t)
  branch(w, 'wip', { push: true, daysAgo: 1 })
  surveyOf(w)
  planCli(w, {})
  const { path: reportPath, markdown } = reportOf(w)
  assert.equal(reportPath, path.join(w.ctx(w.a).stateDir, 'last-report.md'))
  assert.equal(fs.readFileSync(reportPath, 'utf8'), markdown)
})

test('T13.6 a commit made on feat after preflight is listed under ## Committed', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const tip = w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later work on feat' })

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Committed'), markdown)
  const shortSha = w.git(w.a, 'rev-parse', '--short', tip)
  assert.ok(markdown.includes(`${shortSha} later work on feat`), markdown)
})

// #946: `<startHead>..v2` reads the tag when a tag has the branch's name, and the tag stands at the start.
test('T13.6b a tag named like the start branch: the run\'s commit is still listed, before sync and after it', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'v2')
  w.git(w.a, 'tag', 'v2')
  ok(w, 'preflight')
  const tip = w.commit(w.a, { file: 'later.txt', content: 'later\n', msg: 'later work on v2' })
  assert.deepEqual(sectionOf(reportOf(w).markdown, 'Committed'), [`- ${short(w, tip)} later work on v2`])
  ok(w, 'sync')
  assert.deepEqual(sectionOf(reportOf(w).markdown, 'Committed'), [`- ${short(w, tip)} later work on v2`])
})

test('T13.7 after a red trunk, a locally-merged branch is kept with a planned-delete-skipped reason', (t) => {
  const w = mergedLocallyOnly(t, 'red')
  const pushed = w.cli(w.a, ['push-trunk']).json
  assert.equal(pushed.reason, 'red')
  applied(w)

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Kept'), markdown)
  assert.ok(markdown.includes('m1 (merged): planned delete skipped: not-merged-on-origin (not provably merged into the trunk on origin)'), markdown)
  assert.ok(!markdown.includes('## Deleted'), markdown)
})

test('T13.8 a partial run (preflight only) never throws and reports just what happened', (t) => {
  const w = world(t)
  assert.equal(w.cli(w.a, ['preflight']).status, 0)

  const result = w.cli(w.a, ['report'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.json.ok, true)
  assert.ok(!result.json.markdown.includes('## Trunk'), result.json.markdown)
  assert.ok(!result.json.markdown.includes('## Deleted'), result.json.markdown)
  assert.ok(!result.json.markdown.includes('## Kept'), result.json.markdown)
})

test('T13.9 a report with no prior phase at all never throws', (t) => {
  const w = world(t)
  const result = w.cli(w.a, ['report'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.json.ok, true)
  assert.match(result.json.markdown, /^# git-sync report\n$/)
})

// Fix round 1 (task-13-review.md): C1/R28, I1/R29, I2, I3, I4/R30.

test('T13.10 C1/R28: a truncated preflight.json is treated as missing, with a named warning, not a crash', (t) => {
  const w = world(t)
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  const file = path.join(w.ctx(w.a).stateDir, 'preflight.json')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 10)) // still exists, but no longer valid JSON

  const result = w.cli(w.a, ['report'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.json.ok, true)
  assert.ok(result.json.markdown.includes('## Warnings'), result.json.markdown)
  assert.ok(result.json.markdown.includes('state file preflight.json unreadable'), result.json.markdown)
  // Treated as though preflight never ran: no commits-since-preflight section to build from a file report can't read.
  assert.ok(!result.json.markdown.includes('## Committed'), result.json.markdown)
})

test('T13.11 I1/R29: a branch name with shell metacharacters is quoted, and round-trips through sh -c', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  const name = "a$(x);'z" // valid per `git check-ref-format --branch`; carries both a command substitution and a literal quote
  const tip = mergedInWorktree(w, name)
  surveyOf(w)
  planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)
  applied(w)

  const { markdown } = reportOf(w)
  const localMatch = markdown.match(/`git branch (.+) ([0-9a-f]{40})`/)
  const remoteMatch = markdown.match(/`git push origin ([0-9a-f]{40}):refs\/heads\/(.+)`/)
  assert.ok(localMatch, markdown)
  assert.ok(remoteMatch, markdown)
  assert.equal(localMatch[2], tip)
  assert.equal(remoteMatch[1], tip)

  // Each captured token is exactly what a reader would paste after `git branch`/`refs/heads/`; feeding it to sh -c as a literal argument must
  // hand back the original branch name unchanged, whatever shell metacharacters it contains.
  for (const token of [localMatch[1], remoteMatch[2]]) {
    const printed = spawnSync('/bin/sh', ['-c', `printf %s ${token}`], { encoding: 'utf8' })
    assert.equal(printed.status, 0, printed.stderr)
    assert.equal(printed.stdout, name)
  }
})

test('T13.12 I3: ## Pushed branches lists a successful push-branch result', (t) => {
  const w = world(t)
  branch(w, 'solo')
  surveyOf(w)
  planCli(w, { push: ['solo'] })
  applied(w)

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Pushed branches'), markdown)
  assert.ok(markdown.includes('- solo: pushed'), markdown)
})

test('T13.13 I2/I3: ## Stashes shows a done branch with a rejected push, and a kept stash with its conflict detail', (t) => {
  const w = world(t)
  // T12.4's "rejected push" fixture: the branch is still made, but the name is already taken on origin by the other box.
  const base1 = w.git(w.a, 'rev-parse', 'HEAD')
  const sha1 = stash(w, [['.gitignore', 'mine\n']])
  const name1 = `stash/main-${ymd(w, sha1)}`
  w.git(w.b, 'checkout', '-b', name1)
  w.commit(w.b, { file: 'theirs.txt', content: 'theirs\n', msg: 'theirs' })
  w.git(w.b, 'push', 'origin', name1)

  // T12.5's "stash-conflict" fixture: the plan's baseSha no longer matches, so the stash is kept.
  w.commit(w.a, { file: 'f.txt', content: 'one\n', msg: 'f' })
  const sha2 = stash(w, [['f.txt', 'stashed\n']])
  const other = w.commit(w.a, { file: 'f.txt', content: 'other\n', msg: 'moves f' })

  const json = appliedPlan(w, [branchAction(sha1, base1, true), branchAction(sha2, other)])
  assert.deepEqual(
    outcomes(json).map((o) => o.slice(0, 2)),
    [
      ['stash-branch', 'done'],
      ['stash-branch', 'skipped'],
    ],
  )

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Stashes'), markdown)
  assert.ok(markdown.includes(`- ${sha1.slice(0, 7)}: branched as ${name1} (push rejected)`), markdown)
  // I2: a non-done stash result carries its detail too, the same as pushedBranchLines/worktreeLines already did.
  assert.ok(markdown.includes(`- ${sha2.slice(0, 7)}: skipped (stash-conflict (the stash could not be applied cleanly; stash kept)):`), markdown)
})

test('T13.13b a stash refused by the scan prints its glossed reason and which file was hit', (t) => {
  const w = world(t)
  const base = w.git(w.a, 'rev-parse', 'HEAD')
  const sha = stash(w, [['.env', 'X=1\n']], ['-u'])
  appliedPlan(w, [branchAction(sha, base, true)])
  const { markdown } = reportOf(w)
  const line = `- ${sha.slice(0, 7)}: skipped (secret-or-junk (the stash holds a secret- or junk-shaped file; stash kept)): .env (secret-path)`
  assert.ok(markdown.includes(line), markdown)
})

for (const [name, host, pushNote] of [
  ['a pushed branch', 'github.com', ' (pushed)'],
  ['a push the downgraded repo skipped', 'gitlab.com', ' (push skipped: repo downgraded)'],
]) {
  test(`T13.13c ## Stashes: ${name}, a branch nobody asked to push, and a dropped stash`, (t) => {
    const w = world(t, { host })
    const base = w.git(w.a, 'rev-parse', 'HEAD')
    const [pushed, local, dropped] = ['one', 'two', 'three'].map((n) => stash(w, [[`${n}.txt`, `${n}\n`]], ['-u']))
    const json = appliedPlan(w, [
      branchAction(pushed, base, true),
      branchAction(local, base, false),
      { kind: 'stash-drop', target: dropped, expectTip: dropped },
    ])
    assert.deepEqual(json.results.map((r) => r.status), ['done', 'done', 'done'], JSON.stringify(json.results))
    const [first, second] = json.results.map((r) => r.reason)
    assert.notEqual(first, second)
    assert.deepEqual([first, second].map((n) => w.git(w.a, 'show', '--format=', '--name-only', n)), ['one.txt', 'two.txt'])

    const { markdown } = reportOf(w)
    assert.deepEqual(
      sectionOf(markdown, 'Stashes'),
      [
        `- ${pushed.slice(0, 7)}: branched as ${first}${pushNote}`,
        `- ${local.slice(0, 7)}: branched as ${second}`,
        `- ${dropped.slice(0, 7)}: dropped`,
      ],
      markdown,
    )
  })
}

test('T13.14 I3: ## Worktrees lists a removed worktree and a pruned path together', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'm1')
  w.git(w.a, 'worktree', 'add', path.join(w.root, 'wt x'), '-b', 'x')
  fs.rmSync(realWt(w, 'x'), { recursive: true, force: true }) // vanished by hand: apply prunes it before any planned action runs
  surveyOf(w)
  planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)
  applied(w)

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('## Worktrees'), markdown)
  assert.ok(markdown.includes(`- pruned: ${realWt(w, 'x')}`), markdown)
  assert.ok(markdown.includes(`- ${realWt(w, 'm1')}: removed`), markdown)
})

test('T13.15 I4/R30: after a second, no-op apply, ## Kept never claims an already-deleted branch is merely skipped', (t) => {
  const w = world(t)
  w.rules([]) // not about the trunk's ruleset: an unreadable one reads as PR-only and moves every proof to origin/main
  mergedInWorktree(w, 'm1')
  surveyOf(w)
  planCli(w, { merged: 'all' })
  assert.equal(publishTrunk(w).pushed, true)
  applied(w) // fully deletes m1: worktree, remote, local
  const again = applied(w) // §10.10: a second apply with no intervening survey is a no-op
  assert.deepEqual(outcomes(again), [
    ['remove-worktree', 'skipped', 'worktree-gone'],
    ['delete-remote', 'skipped', 'lease-failed'],
    ['delete-local', 'skipped', 'branch-gone'],
  ])

  const { markdown } = reportOf(w)
  // The local side resolved via branch-gone is unambiguous (already gone) and must never read as "skipped: branch-gone" — the opposite of the
  // truth. Only the genuinely ambiguous remote side (lease-failed, R24) still counts as a reason m1 is kept.
  assert.ok(!markdown.includes('branch-gone'), markdown)
  assert.ok(markdown.includes('## Kept'), markdown)
  assert.ok(markdown.includes('- m1 (merged): planned delete skipped: lease-failed (remote branch changed or already gone)'), markdown)
  // This run's own apply.json has no `done` deletes to report (they all happened on the prior run).
  assert.ok(!markdown.includes('## Deleted'), markdown)
})

// #936: `sync` rebases the trunk, so on a run that starts there `startHead..main` read at report time names the pulled commits and gives every local
// commit a new sha. These cases start on `main`, with commits waiting on origin.
function pushFromB(w, ...subjects) {
  for (const msg of subjects) w.commit(w.b, { file: `${msg}.txt`, content: `${msg}\n`, msg })
  w.git(w.b, 'push', 'origin', 'main')
}

function ok(w, ...args) {
  const result = w.cli(w.a, args)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

// The lines under one `## <heading>`, or null when the report has no such section.
function sectionOf(markdown, heading) {
  const lines = markdown.split('\n')
  const from = lines.indexOf(`## ${heading}`)
  if (from === -1) return null
  const rest = lines.slice(from + 1)
  return rest.slice(0, rest.indexOf(''))
}
const short = (w, rev) => w.git(w.a, 'rev-parse', '--short', rev)

test('T13.16 trunk start, clean, 2 commits pulled: no ## Committed section', (t) => {
  const w = world(t)
  pushFromB(w, 'pulled 1', 'pulled 2')
  ok(w, 'preflight')
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  assert.equal(sectionOf(markdown, 'Committed'), null, markdown)
  assert.deepEqual(sectionOf(markdown, 'Trunk'), ['- pulled 2 commits'])
})

test('T13.17 trunk start, 1 commit made in the run and 1 pulled: only the own one, by the sha it has on the trunk now', (t) => {
  const w = world(t)
  pushFromB(w, 'pulled 1')
  ok(w, 'preflight')
  const before = w.commit(w.a, { file: 'own.txt', content: 'own\n', msg: 'own work' })
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  assert.notEqual(w.git(w.a, 'rev-parse', 'main'), before, 'the rebase should have given the commit a new sha')
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, 'main')} own work`], markdown)
  const printed = sectionOf(markdown, 'Committed')[0].split(' ')[1]
  w.git(w.a, 'cat-file', '-e', printed)
  assert.match(w.git(w.a, 'branch', '--contains', printed), /\bmain\b/)
})

test('T13.18 trunk start with an unpushed commit from before the run: that commit is not listed', (t) => {
  const w = world(t)
  pushFromB(w, 'pulled 1')
  w.commit(w.a, { file: 'old.txt', content: 'old\n', msg: 'older local work' })
  ok(w, 'preflight')
  w.commit(w.a, { file: 'own.txt', content: 'own\n', msg: 'own work' })
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, 'main')} own work`], markdown)
})

test('T13.19 trunk start, the own commit has the same change as a pulled one: listed as already on origin/main', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'same.txt', content: 'same\n', msg: 'same change, made on b' })
  w.git(w.b, 'push', 'origin', 'main')
  ok(w, 'preflight')
  const own = w.commit(w.a, { file: 'same.txt', content: 'same\n', msg: 'same change, made here' })
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  assert.equal(w.git(w.a, 'rev-parse', 'main'), w.git(w.a, 'rev-parse', 'origin/main'))
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, own)} same change, made here (already on origin/main)`], markdown)
})

test('T13.20 trunk start, 2 own commits with one subject and one second: both listed, each with its own sha', (t) => {
  const w = world(t)
  pushFromB(w, 'pulled 1')
  // The third twin is older than the run: it has the same author, date and subject, and must not lend its sha to an own commit.
  const twin = (file) => {
    fs.writeFileSync(path.join(w.a, file), `${file}\n`)
    w.git(w.a, 'add', file)
    w.git(w.a, 'commit', '--date=2026-12-01T10:00:00Z', '-m', 'twin')
  }
  twin('0.txt')
  ok(w, 'preflight')
  twin('1.txt')
  twin('2.txt')
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, 'main')} twin`, `- ${short(w, 'main~1')} twin`], markdown)
})

test('T13.21 a carried PR-only trunk: the own commit is still listed after apply reset the trunk', (t) => {
  const w = world(t)
  w.stub('gh', {
    byArgs: {
      'rules/branches': { stdout: JSON.stringify([{ type: 'pull_request' }]) },
      'pr list': { stdout: '[]' },
      'pr create': { stdout: 'https://github.com/o/r/pull/7\n' },
    },
  })
  pushFromB(w, 'pulled 1')
  ok(w, 'preflight')
  w.commit(w.a, { file: 'own.txt', content: 'own\n', msg: 'own work' })
  ok(w, 'sync')
  const sha = short(w, 'main')
  surveyOf(w)
  planCli(w, { carry: 'pr' })
  publishTrunk(w)
  assert.deepEqual(outcomes(applied(w)), [['carry-trunk', 'done', 'carried']])
  assert.equal(w.git(w.a, 'rev-parse', 'main'), w.git(w.a, 'rev-parse', 'origin/main'))

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${sha} own work`], markdown)
})

test('T13.22 trunk start, sync stopped with rebase-conflict after an own commit: that commit is listed', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'f.txt', content: 'from b\n', msg: 'b edits f' })
  w.git(w.b, 'push', 'origin', 'main')
  ok(w, 'preflight')
  const own = w.commit(w.a, { file: 'f.txt', content: 'from a\n', msg: 'a edits f' })
  assert.equal(w.cli(w.a, ['sync']).json.stop, 'rebase-conflict')

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, own)} a edits f`], markdown)
})

test('T13.23 trunk start, the own commit was dropped for a change origin has reverted since: the line says it was not found there', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'same.txt', content: 'same\n', msg: 'same change, made on b' })
  w.git(w.b, 'revert', '--no-edit', 'HEAD')
  w.git(w.b, 'push', 'origin', 'main')
  ok(w, 'preflight')
  const own = w.commit(w.a, { file: 'same.txt', content: 'same\n', msg: 'same change, made here' })
  ok(w, 'sync')

  const { markdown } = reportOf(w)
  const note = '(dropped by the rebase as already applied, but its change was not found on origin/main)'
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, own)} same change, made here ${note}`], markdown)
})

// B5: the report for a trunk that only accepts PRs, and for the commits `carry-trunk` moved off it. Each case writes the state files the earlier phases
// would have left, since the report is a pure render of them and the worlds that make a real carry are already built in apply.test.mjs.
function writeStates(w, states) {
  const dir = w.ctx(w.a).stateDir
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, state] of Object.entries(states)) fs.writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify({ ok: true, cmd: name, ...state })}\n`)
}
const prOnlyPush = { pushed: false, reason: 'pr-only', ahead: null, detail: 'ruleset' }
const carryOf = (title) => ({ branch: 'sync/main-20261015-1030', tip: 'a'.repeat(40), ahead: 2, commits: [], title })
function surveyPrOnly(trunkAhead, carry, reason = 'ruleset') {
  return { trunk: 'main', trunkPrOnly: true, trunkPrOnlyReason: reason, trunkAhead, carry, branches: [], downgraded: false }
}
const carried = (extra) => ({ kind: 'carry-trunk', target: 'sync/main-20261015-1030', status: 'done', reason: 'carried', tip: 'a'.repeat(40), ...extra })

test('B5.1 a carried trunk reports the branch, the PR URL and the reset line that undoes the trunk move', (t) => {
  const w = world(t)
  const title = 'chore(git-sync): carry 2 local main commits'
  writeStates(w, {
    survey: surveyPrOnly(2, carryOf(title)),
    'push-trunk': prOnlyPush,
    apply: { results: [carried({ pr: 'https://github.com/o/r/pull/12' })], pruned: [] },
  })

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('- not pushed: pr-only (the trunk only accepts pull requests here) (ruleset)'), markdown)
  assert.ok(markdown.includes('- carried to sync/main-20261015-1030: https://github.com/o/r/pull/12'), markdown)
  assert.ok(markdown.includes(`\`git reset --keep ${'a'.repeat(40)}\` (run on main)`), markdown)
  assert.ok(!markdown.includes('## Warnings'), markdown)
})

test('B5.2 a carry with no PR URL prints the gh line to open it by hand, with the title shell-quoted', (t) => {
  const w = world(t)
  const title = "chore(git-sync): it's $(whoami)"
  writeStates(w, {
    survey: surveyPrOnly(2, carryOf(title)),
    'push-trunk': prOnlyPush,
    apply: { results: [carried({ pr: null, detail: 'gh pr create failed: HTTP 502' })], pruned: [] },
  })

  const { markdown } = reportOf(w)
  const line = `gh pr create --base main --head sync/main-20261015-1030 --title 'chore(git-sync): it'\\''s $(whoami)'`
  assert.ok(markdown.includes(`open it by hand: ${line}`), markdown)
  assert.ok(markdown.includes('gh pr create failed: HTTP 502'), markdown)
  assert.ok(markdown.includes(`git reset --keep ${'a'.repeat(40)}`), markdown)
  // The hand-open line must survive sh: running it through `echo` proves the quoting leaves `$(whoami)` unexpanded.
  const echoed = spawnSync('sh', ['-c', `echo ${line.slice(line.indexOf('--title ') + 8)}`], { encoding: 'utf8' })
  assert.equal(echoed.stdout.trim(), "chore(git-sync): it's $(whoami)")
})

test('B5.3 a PR-only trunk ahead of origin with no done carry warns that the commits stay unpushed', (t) => {
  for (const results of [undefined, [{ kind: 'carry-trunk', target: 'sync/main-20261015-1030', status: 'skipped', reason: 'trunk-moved' }]]) {
    const w = world(t)
    writeStates(w, {
      survey: surveyPrOnly(3, carryOf('chore(git-sync): carry 3 local main commits')),
      'push-trunk': prOnlyPush,
      ...(results ? { apply: { results, pruned: [] } } : {}),
    })

    const { markdown } = reportOf(w)
    assert.ok(markdown.includes('## Warnings\n3 local main commit(s) stay unpushed: main only accepts pull requests here\n'), markdown)
    assert.ok(!markdown.includes('carried to'), markdown)
  }
})

test('B5.4 a carry that was skipped or failed is listed under ## Trunk with its glossed reason', (t) => {
  const cases = [
    ['skipped', 'trunk-moved', undefined, 'trunk-moved (the trunk moved since the survey)'],
    ['skipped', 'network-timeout', undefined, 'network-timeout (a network call timed out earlier in this run)'],
    ['skipped', 'not-on-trunk', undefined, 'not-on-trunk (HEAD is not on the trunk)'],
    ['skipped', 'trunk-diverged', undefined, 'trunk-diverged (the local trunk no longer descends from origin)'],
    ['skipped', 'branch-exists', undefined, 'branch-exists (the carry branch name is already taken)'],
    ['failed', 'push-failed', 'rejected by hook', 'push-failed (the carry branch could not be pushed)'],
    ['failed', 'reset-failed', 'dirty tree', 'reset-failed (the trunk could not be moved back; the carry branch is on origin)'],
  ]
  for (const [status, reason, detail, text] of cases) {
    const w = world(t)
    writeStates(w, {
      survey: surveyPrOnly(2, carryOf('chore(git-sync): carry 2 local main commits')),
      'push-trunk': prOnlyPush,
      apply: { results: [{ kind: 'carry-trunk', target: 'sync/main-20261015-1030', status, reason, ...(detail ? { detail } : {}) }], pruned: [] },
    })

    const { markdown } = reportOf(w)
    assert.ok(markdown.includes(`- carry to sync/main-20261015-1030: ${status} (${text})${detail ? `: ${detail}` : ''}`), markdown)
    assert.ok(markdown.includes('2 local main commit(s) stay unpushed'), markdown)
  }
})

test('B5.5 an unreadable ruleset warns that the trunk was treated as PR-only', (t) => {
  for (const reason of ['gh-absent', 'gh-failed']) {
    const w = world(t)
    writeStates(w, { survey: surveyPrOnly(0, null, reason), 'push-trunk': prOnlyPush })

    const { markdown } = reportOf(w)
    assert.ok(markdown.includes(`could not read main's rules (${reason}): treated as PR-only`), markdown)
    assert.ok(!markdown.includes('commit(s) stay unpushed'), markdown)
  }
  // A readable ruleset that says PR-only is not a read failure.
  const ok = world(t)
  writeStates(ok, { survey: surveyPrOnly(0, null, 'ruleset'), 'push-trunk': prOnlyPush })
  assert.ok(!reportOf(ok).markdown.includes('could not read'), 'ruleset')
})

test('B5.5b a GitHub survey with gh absent warns that open-PR protection was off; any other survey does not', (t) => {
  const reportFor = (remoteKind, gh, downgraded = false) => {
    const w = world(t)
    writeStates(w, { survey: { ...surveyPrOnly(0, null, 'no-rule'), trunkPrOnly: false, remoteKind, gh, downgraded } })
    return reportOf(w).markdown
  }
  const warningsOf = (markdown) => markdown.split('## Warnings\n')[1]?.split('\n## ')[0].trim()
  const off = 'gh absent: open-PR protection was off; merged branches were judged by git proofs only'
  const absent = reportFor('github', 'absent')
  assert.equal(warningsOf(absent), `${off}; no branch with a copy on origin was deleted`, absent)
  // A downgraded repo deletes nothing on origin anyway, so there the second half would say nothing.
  const downgraded = reportFor('github', 'absent', true)
  assert.ok(warningsOf(downgraded).split('\n').includes(off), downgraded)

  for (const [remoteKind, gh] of [['github', 'ok'], ['github', 'unavailable'], ['other', 'absent']]) {
    const markdown = reportFor(remoteKind, gh)
    assert.ok(!markdown.includes('open-PR protection was off'), `${remoteKind}, ${gh}: ${markdown}`)
  }
})

test('B5.6 a run on a trunk that takes pushes reports exactly what it did before PR-only existed', (t) => {
  const w = world(t)
  writeStates(w, {
    survey: {
      trunk: 'main',
      trunkPrOnly: false,
      trunkPrOnlyReason: 'no-rule',
      trunkAhead: 2,
      carry: null,
      remoteKind: 'github',
      gh: 'present',
      downgraded: false,
      branches: [],
    },
    'push-trunk': { pushed: true, reason: null, ahead: 2 },
    apply: { results: [], pruned: [] },
  })

  assert.equal(reportOf(w).markdown, '# git-sync report\n\n## Trunk\n- pushed\n')
})

// #942: one code stood for both, so a moved branch was reported as a moved trunk.
test('T13.16 a branch that moved after the survey reads as the branch, a trunk that moved as the trunk', (t) => {
  const w = world(t)
  const main = w.git(w.a, 'rev-parse', 'main')
  branch(w, 'p')
  const tip = w.commit(w.a, { file: 'local.txt', content: 'x\n', msg: 'local' })
  w.commit(w.a, { file: 'later.txt', content: 'x\n', msg: 'later' })
  appliedPlan(w, [
    { kind: 'push-branch', target: 'p', expectTip: main },
    { kind: 'carry-trunk', target: 'sync/main-20261015-1200', expectTip: tip, title: 'chore: carry', commits: [] },
  ])
  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('- p: skipped (tip-moved (the branch moved since the survey))'), markdown)
  assert.ok(markdown.includes('- carry to sync/main-20261015-1200: skipped (trunk-moved (the trunk moved since the survey))'), markdown)
})

// #942: a failed install leaves no check to print, so the report said `red` and never why.
for (const [trunk, rules, push] of [
  ['a trunk that takes pushes', [], '- not pushed: red (checks are red)'],
  ['a PR-only trunk', [{ type: 'pull_request' }], '- not pushed: pr-only (the trunk only accepts pull requests here)'],
]) {
  test(`T13.17 a failed install prints its own install: FAIL line on ${trunk}`, (t) => {
    const w = world(t)
    w.rules(rules)
    fs.writeFileSync(path.join(w.a, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }))
    w.git(w.a, 'add', 'package.json')
    w.commit(w.a, { file: 'pnpm-lock.yaml', content: 'v: 1\n', msg: 'node project' })
    w.stub('pnpm', { exit: 1 })
    surveyOf(w)
    const { install, status } = w.cli(w.a, ['verify']).json
    assert.equal(status, 'red')
    w.cli(w.a, ['push-trunk'])
    const { markdown } = reportOf(w)
    assert.ok(markdown.includes(`\n- install: FAIL (pnpm install --frozen-lockfile; log ${install.log})\n${push}`), markdown)
  })
}

test('T13.18 an install that timed out says timeout, and a good one or none prints no line', (t) => {
  const install = { command: 'npm ci', exit: 0, timedOut: false, log: '/s/check-install.log', reason: 'lockfile-changed' }
  for (const [state, line] of [
    [{ ...install, exit: null, timedOut: true }, '- install: timeout (npm ci; log /s/check-install.log)'],
    [{ ...install, exit: 0, timedOut: true }, '- install: timeout (npm ci; log /s/check-install.log)'],
    [install, null],
    [null, null],
  ]) {
    const w = world(t)
    writeStates(w, { verify: { sha: 'a'.repeat(40), status: line ? 'red' : 'green', install: state, checks: [], warnings: [] }, sync: { pulled: 0 } })
    const { markdown } = reportOf(w)
    if (line) assert.ok(markdown.includes(`${line}\n`), markdown)
    else assert.ok(!markdown.includes('install'), markdown)
  }
})

// #980: the verdict words are what the user reads instead of the check logs. A check that ran out of time says so whatever its exit is.
test('T13.24 ## Trunk prints the pulled count and one verdict per check: pass, FAIL or timeout', (t) => {
  const checks = [
    { name: 'typecheck', exit: 0, timedOut: false },
    { name: 'lint', exit: 1, timedOut: false },
    { name: 'test', exit: null, timedOut: true },
    { name: 'slow', exit: 0, timedOut: true },
  ]
  const w = world(t)
  for (const [pulled, line] of [
    [0, '- pulled 0 commits'],
    [1, '- pulled 1 commit'],
    [2, '- pulled 2 commits'],
  ]) {
    writeStates(w, { sync: { pulled }, verify: { sha: 'a'.repeat(40), status: 'red', install: null, checks, warnings: [] } })
    const { markdown } = reportOf(w)
    assert.deepEqual(sectionOf(markdown, 'Trunk'), [line, '- typecheck: pass', '- lint: FAIL', '- test: timeout', '- slow: timeout'], markdown)
  }
})

// The same words over the state `verify` itself writes, so the hand-written one above cannot drift from it.
test('T13.25 after a real verify, a red check prints FAIL and a green one pass', (t) => {
  for (const [checks, line] of [
    ['red', '- test: FAIL'],
    ['green', '- test: pass'],
  ]) {
    const { markdown } = reportOf(mergedLocallyOnly(t, checks))
    assert.deepEqual(sectionOf(markdown, 'Trunk'), [line], markdown)
  }
})

// #1002, R67: the same lines used to be printed as commits of the run when no `sync` had saved the list.
test('T13.26 a signed commit under log.showSignature=true is one line under ## Committed, before a sync', (t) => {
  const w = world(t)
  w.signCommits()
  ok(w, 'preflight')
  const tip = w.commit(w.a, { file: 'signed.txt', content: 'x\n', msg: 'fix: signed one' })
  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Committed'), [`- ${short(w, tip)} fix: signed one`])
  assert.doesNotMatch(markdown, /gpg:/)
})

// R70: a run nobody is asked anything in still owes the user what it would have asked, or work left lying around is never heard of again.
test('T13.27 survey --no-questions asks nothing, keeps the uncommitted file, and the report lists what it left alone', (t) => {
  const w = world(t)
  w.rules([])
  branch(w, 'wip', { daysAgo: 3 })
  branch(w, 'old', { push: true, daysAgo: 31 })
  mergedInWorktree(w, 'dirty')
  const file = path.join(w.root, 'wt dirty', 'only-copy.txt')
  fs.writeFileSync(file, 'only copy\n')
  mergedInWorktree(w, 'clean')

  const survey = w.cli(w.a, ['survey', '--auto-merged', '--auto-clean', '--no-questions'])
  assert.equal(survey.status, 0, survey.stdout + survey.stderr)
  assert.deepEqual(survey.json.rounds, [])
  // `--unattended` is what a session without AskUserQuestion runs: in this mode it must not take the dirty worktree either.
  const plan = w.cli(w.a, ['plan', '--unattended'])
  assert.equal(plan.status, 0, plan.stdout + plan.stderr)
  publishTrunk(w)
  applied(w)

  const { markdown } = reportOf(w)
  assert.equal(fs.readFileSync(file, 'utf8'), 'only copy\n')
  assert.ok(markdown.includes('git branch clean '), markdown)
  const section = markdown.slice(markdown.indexOf('## Not asked'), markdown.indexOf('## Worktrees'))
  assert.equal(section.trim(), [
    '## Not asked',
    '- unmerged, not deleted: old',
    '- unmerged, not pushed: wip',
    `- worktree kept: ${realWt(w, 'dirty')} (on dirty, 1 changed file)`,
  ].join('\n'))
})

test('T13.28 a run stopped at sync over a merge commit with changes of its own names the stop (R76)', (t) => {
  const w = world(t)
  w.commit(w.b, { file: 'b.txt', content: 'b\n', msg: 'from b' })
  w.git(w.b, 'push', 'origin', 'main')
  assert.equal(w.cli(w.a, ['preflight']).status, 0)
  w.git(w.a, 'checkout', '-b', 'side')
  w.commit(w.a, { file: 'side.txt', content: 'side\n', msg: 'side work' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '--no-commit', 'side')
  w.commit(w.a, { file: 'fix.txt', content: 'fix\n', msg: 'merge side with a fix' })
  assert.equal(w.cli(w.a, ['sync']).json.stop, 'merge-not-kept')

  const { markdown } = reportOf(w)
  assert.ok(markdown.includes('Stopped at sync: merge-not-kept'), markdown)
  assert.ok(markdown.includes('merge side with a fix'), markdown)
})

test('R81.1 only directories that are no worktree and hold none are listed, and all stay', (t) => {
  const w = world(t)
  const root = fs.realpathSync(w.a)
  const at = (...parts) => path.join(root, ...parts)
  fs.mkdirSync(at('.worktrees', 'old'), { recursive: true })
  fs.writeFileSync(at('.worktrees', 'old', 'file.txt'), 'left behind\n')
  w.git(w.a, 'worktree', 'add', '-b', 'live', at('.worktrees', 'feat', 'live'))
  fs.mkdirSync(at('.claude', 'worktrees', 'gone'), { recursive: true })
  fs.writeFileSync(at('.worktrees', 'note.txt'), 'a note\n')
  const elsewhere = path.join(w.root, 'elsewhere')
  fs.mkdirSync(elsewhere)
  fs.symlinkSync(elsewhere, at('.worktrees', 'link'))

  const { markdown } = reportOf(w)
  assert.deepEqual(sectionOf(markdown, 'Not worktrees'), [`- ${at('.claude', 'worktrees', 'gone')}`, `- ${at('.worktrees', 'old')}`])
  for (const kept of [['.worktrees', 'old', 'file.txt'], ['.worktrees', 'feat', 'live'], ['.claude', 'worktrees', 'gone'], ['.worktrees', 'note.txt'],
    ['.worktrees', 'link']]) {
    assert.ok(fs.existsSync(at(...kept)), at(...kept))
  }
})

test('R81.2 no such directory, no section', (t) => {
  const w = world(t)
  assert.doesNotMatch(reportOf(w).markdown, /## Not worktrees/)

  w.git(w.a, 'worktree', 'add', '-b', 'live', path.join(w.a, '.worktrees', 'live'))
  assert.doesNotMatch(reportOf(w).markdown, /## Not worktrees/)
})
