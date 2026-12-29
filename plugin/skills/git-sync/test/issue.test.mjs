// Tests for `--source github` (design.md §5, R66): a branch named after a GitHub issue goes, with its clean worktrees, once that issue is done. That is a fact
// of its own beside the bucket, never a merge proof. `gh` is always world.mjs's stub, so every answer about an issue is planted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repo, ghStatus, issueNumberOf, issueLookup } from '../tools/git-sync.mjs'
import { world, issueNode } from './world.mjs'

const isIssueCall = (call) => call.name === 'gh' && call.argv[1] === 'graphql' && call.argv.some((arg) => /^n\d+=/.test(arg))
const issueCalls = (w) => w.calls().filter(isIssueCall)
const askedNumbers = (call) => call.argv.map((arg) => /^n\d+=(\d+)$/.exec(arg)).filter(Boolean).map((m) => Number(m[1]))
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
