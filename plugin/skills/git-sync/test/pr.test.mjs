// Tests for the GitHub PR lookup (design.md §5, M4): `prLookup` is the one merge proof that comes from the host instead of the repo's own
// history, and the one signal (an open PR) that keeps a branch out of every deletion bucket regardless of what M1-M3 find. `gh` is always a
// PATH stub here (world.mjs's sandboxed PATH has no real one), so every case is driven by what the stub prints or how it fails.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repo, branchRecords, prLookup, ghStatus } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const BRANCH = 'feat/a'

test('T6.1 a MERGED PR whose head still equals the tip proves merged-at-tip', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 7, state: 'MERGED', headRefOid: tip, baseRefName: 'main' }])}\n` })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'merged-at-tip', number: 7 })
})

test('T6.2 a MERGED PR whose head is some other commit is not proof', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 7, state: 'MERGED', headRefOid: 'd'.repeat(40), baseRefName: 'main' }])}\n` })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'none', number: null })
})

test('T6.2b a MERGED PR whose head is not a full sha is not proof, and that head never reaches git', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 7, state: 'MERGED', headRefOid: 'deadbeefcafe', baseRefName: 'main' }])}\n` })
  const fetches = w.logFetches()

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'none', number: null })
  assert.deepEqual(fetches(), [])
})

test('T6.3 an OPEN PR wins over a MERGED one on the same branch', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', {
    stdout: `${JSON.stringify([
      { number: 7, state: 'MERGED', headRefOid: tip, baseRefName: 'main' },
      { number: 9, state: 'OPEN', headRefOid: tip, baseRefName: 'main' },
    ])}\n`,
  })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'open', number: 9 })
})

test('T6.4 gh not on PATH at all: prLookup is unavailable, ghStatus reads absent', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'unavailable', number: null })
  assert.equal(ghStatus(r), 'absent')
  assert.deepEqual(w.calls(), [])
})

test('T6.5 gh exits non-zero: prLookup is unavailable, ghStatus reads unavailable', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { exit: 1, stderr: 'gh: not authenticated\n' })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'unavailable', number: null })
  assert.equal(ghStatus(r), 'unavailable')
})

test('T6.6 gh prints something that is not JSON: prLookup and ghStatus are both unavailable', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: 'not json\n' })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'unavailable', number: null })
  assert.equal(ghStatus(r), 'unavailable')
})

test('T6.7 a GitLab remote never spawns gh at all', (t) => {
  const w = world(t, { host: 'gitlab.com' })
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: '[]' }) // present and would answer fine — must never be reached

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'none', number: null })
  assert.deepEqual(w.calls(), [])
})

test('T6.8 the branch travels as argv, not a shell string, and the spawn runs in the repo root', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: '[]' })

  prLookup(r, BRANCH, tip)

  const calls = w.calls()
  assert.equal(calls.length, 1)
  const [call] = calls
  const headIdx = call.argv.indexOf('--head')
  assert.notEqual(headIdx, -1)
  assert.equal(call.argv[headIdx + 1], BRANCH)
  // world.mjs: `git rev-parse --show-toplevel` (which `repo()` resolves through) resolves symlinks
  // (e.g. macOS's /tmp -> /private/tmp), so `repo.root` must be compared through the same resolution
  // rather than against w.a's own spelling.
  assert.equal(call.cwd, fs.realpathSync(w.a))
})

test('T6.9 a MERGED PR into a branch other than the trunk (a stacked PR) is not proof (R15)', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.stub('gh', { stdout: `${JSON.stringify([{ number: 7, state: 'MERGED', headRefOid: tip, baseRefName: 'feat/base' }])}\n` })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'none', number: null })
  const [call] = w.calls()
  assert.ok(call.argv[call.argv.indexOf('--json') + 1].split(',').includes('baseRefName'))
})

test('T6.10 a transient gh failure costs only its own branch: later lookups still spawn gh (R17)', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  const open = `${JSON.stringify([{ number: 3, state: 'OPEN', headRefOid: tip, baseRefName: 'main' }])}\n`
  w.stub('gh', { stdout: open, byArgs: { '--head one': { exit: 1, stderr: 'HTTP 502\n', stdout: '' } } })

  assert.deepEqual(prLookup(r, 'one', tip), { state: 'unavailable', number: null })
  assert.deepEqual(prLookup(r, 'two', tip), { state: 'open', number: 3 })
  assert.equal(w.calls().length, 2)
  // One success is enough to say gh works for this root, whichever order the answers came in.
  assert.equal(ghStatus(r), 'ok')
})

test('T6.11 gh absent is deterministic: once seen, later lookups do not look for it again', (t) => {
  const w = world(t)
  const r = repo(w.a, { env: w.env })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  assert.equal(ghStatus(r), 'absent')
  // A stub appearing mid-run is never consulted: the cached ENOENT answers without a spawn.
  w.stub('gh', { stdout: '[]\n' })

  assert.deepEqual(prLookup(r, BRANCH, tip), { state: 'unavailable', number: null })
  assert.deepEqual(w.calls(), [])
})

// #857: a `gh` whose behaviour the branch name picks: `slow*` hangs, `bad*` fails at once, anything else answers with no PRs. A shell script, not
// world.mjs's node stub: every call must reach the log before a short timeout ends it.
function ghByBranch(w) {
  const log = path.join(w.root, 'gh.log')
  const file = path.join(w.root, 'stubs', 'gh')
  const cases = "case \"$*\" in *'--head slow'*) exec /bin/sleep 60;; *'--head bad'*) exit 1;; esac"
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = warm ] && exit 0\necho "$*" >> '${log}'\n${cases}\necho '[]'\n`, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  spawnSync(file, ['warm'])
  return () => fs.readFileSync(log, 'utf8').trim().split('\n').length
}

function lookups(t, branches) {
  const w = world(t)
  const callCount = ghByBranch(w)
  const r = repo(w.a, { env: { ...w.env, GIT_SYNC_GH_TIMEOUT_MS: '500' } })
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  const states = branches.map((branch) => prLookup(r, branch, tip).state)
  return { states, calls: callCount() }
}

test('T6.12 gh hangs for 6 branches: 3 calls, then no more, and all 6 are unavailable (R47)', (t) => {
  const { states, calls } = lookups(t, ['slow1', 'slow2', 'slow3', 'slow4', 'slow5', 'slow6'])
  assert.equal(calls, 3)
  assert.deepEqual(states, Array(6).fill('unavailable'))
})

test('T6.13 only timeouts in a row count: an answer or a quick failure between them starts the count again', (t) => {
  for (const between of ['ok', 'bad']) {
    const { states, calls } = lookups(t, ['slow1', 'slow2', `${between}1`, 'slow3', 'slow4', `${between}2`])
    assert.equal(calls, 6, between)
    const answer = between === 'ok' ? 'none' : 'unavailable'
    assert.deepEqual(states, ['unavailable', 'unavailable', answer, 'unavailable', 'unavailable', answer])
  }
})

test('T6.14 quick failures never stop the lookups: 6 failing branches are 6 calls (R17)', (t) => {
  const { states, calls } = lookups(t, ['bad1', 'bad2', 'bad3', 'bad4', 'bad5', 'bad6'])
  assert.equal(calls, 6)
  assert.deepEqual(states, Array(6).fill('unavailable'))
})

// #1003, R62: the survey asks for the pull requests of many branches in one call. `branches` makes `names` on `a`, all at `tip`.
function branches(w, names, tip) {
  w.gitIn(w.a, names.map((name) => `create refs/heads/${name} ${tip}\n`).join(''), 'update-ref', '--stdin')
}

const asked = (w, word) => w.calls().filter((c) => c.name === 'gh' && c.argv.includes(word)).length

test('T6.15 a gh that always hangs, asked for 6 branches at once: 3 calls in all, the group call among them, and all 6 are unavailable (R47, R62)', (t) => {
  const w = world(t)
  const log = path.join(w.root, 'gh.log')
  const file = path.join(w.root, 'stubs', 'gh')
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = warm ] && exit 0\necho "$1 $2" >> '${log}'\nexec /bin/sleep 60\n`, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  spawnSync(file, ['warm'])
  branches(w, ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'], w.git(w.a, 'rev-parse', 'HEAD'))

  const recs = branchRecords(repo(w.a, { env: { ...w.env, GIT_SYNC_GH_TIMEOUT_MS: '500' } }))
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['api graphql', 'pr list', 'pr list'])
  assert.deepEqual(recs.map((r) => /PR status unknown \(gh failed\)/.test(r.reason)), Array(6).fill(true))
})

test('T6.16 a group call that fails, an answer with errors and an answer with a field missing all fall back to one call per branch (R17, R62)', (t) => {
  for (const graphql of ['exit', 'errors', 'no-nodes']) {
    const w = world(t)
    const tip = w.git(w.a, 'rev-parse', 'HEAD')
    const names = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']
    branches(w, names, tip)
    w.ghKnows({ b3: [{ number: 3, state: 'OPEN', headRefOid: tip, baseRefName: 'main' }] }, { graphql })
    const recs = branchRecords(repo(w.a, { env: w.env }))
    assert.deepEqual([asked(w, 'graphql'), asked(w, 'list')], [1, 6], graphql)
    assert.deepEqual(recs.map((r) => r.openPr), [null, null, 3, null, null, null], graphql)
    assert.ok(recs.every((r) => !/PR status unknown/.test(r.reason)), graphql)
  }
})

test('T6.17 branch names reach gh only as raw string variables: "true", a number, a leading "@" and a quote arrive unchanged, none in the query', (t) => {
  const w = world(t)
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  const names = ['true', '12', '@file', 'say-"hi"']
  branches(w, names, tip)
  w.ghKnows(Object.fromEntries(names.map((name, i) => [name, [{ number: i + 1, state: 'OPEN', headRefOid: tip, baseRefName: 'main' }]])))
  const recs = branchRecords(repo(w.a, { env: w.env }))
  assert.deepEqual(Object.fromEntries(recs.map((r) => [r.name, r.openPr])), { true: 1, 12: 2, '@file': 3, 'say-"hi"': 4 })

  assert.equal(asked(w, 'list'), 0)
  const [{ argv, cwd }] = w.calls()
  assert.equal(cwd, fs.realpathSync(w.a))
  for (const name of names) {
    const i = argv.findIndex((arg) => /^b\d+=/.test(arg) && arg.slice(arg.indexOf('=') + 1) === name)
    assert.equal(argv[i - 1], '-f', name) // `-F` would read a file for `@file` and send `true` and `12` as no string
  }
  const query = argv.find((arg) => arg.startsWith('query='))
  assert.ok(!/say-|@file/.test(query), query)
  // `gh` fills these from the repo `gh pr list` picks, which in a fork is not `origin`.
  for (const arg of ['owner={owner}', 'name={repo}']) assert.equal(argv[argv.indexOf(arg) - 1], '-F', arg)
})

test('T6.18 no gh, or a remote that is not GitHub, starts nothing for a group; prLookup still asks live after one (R16)', (t) => {
  const none = world(t)
  branches(none, ['b1', 'b2'], none.git(none.a, 'rev-parse', 'HEAD'))
  assert.ok(branchRecords(repo(none.a, { env: none.env })).every((r) => /gh absent/.test(r.reason) || r.proof !== null))
  assert.equal(ghStatus(repo(none.a, { env: none.env })), 'absent')

  const lab = world(t, { host: 'gitlab.com' })
  branches(lab, ['b1', 'b2'], lab.git(lab.a, 'rev-parse', 'HEAD'))
  lab.ghKnows({})
  branchRecords(repo(lab.a, { env: lab.env }))
  assert.deepEqual(lab.calls(), [])

  const live = world(t)
  const tip = live.git(live.a, 'rev-parse', 'HEAD')
  branches(live, ['b1'], tip)
  live.ghKnows({})
  const r = repo(live.a, { env: live.env })
  assert.equal(branchRecords(r)[0].openPr, null)
  live.ghKnows({ b1: [{ number: 8, state: 'OPEN', headRefOid: tip, baseRefName: 'main' }] })
  assert.deepEqual(prLookup(r, 'b1', tip), { state: 'open', number: 8 })
})
