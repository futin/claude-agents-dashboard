// Tests for `kaizen.mjs --subagent <agentType>`: a per-run cohort of one named subagent type, read from each run's own transcript and `.meta.json`
// sidecar under `<project>/<session>/subagents/`. Which runs count (the meta's agentType, newest first by mtime, live ones left out, copies under two
// sessions folded), each row's measured figures, the handback and the outcome captured from it, and the cohort summary. The CLI cases spawn the file
// with HOME pointed at the world's parent, as test/skill-review.test.mjs does.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { reviewSubagent } from '../kaizen.mjs'

const KAIZEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../kaizen.mjs')
const NOW = Date.parse('2026-11-14T12:00:00Z')
const HOUR = 3600_000
const MIN = 60_000

const dirs = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-subagent-'))
  dirs.push(home)
  const root = path.join(home, '.claude', 'projects')
  fs.mkdirSync(root, { recursive: true })
  return { home, root }
}

let seq = 0
const usage = (o = 1) => ({ input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: o })

/**
 * One subagent run. Every record is `isSidechain: true`, one second apart from `start`; `write()` puts the transcript and its meta sidecar under
 * `<root>/<cwd as dir>/<session>/subagents/agent-<agentId>.*` and sets the transcript's mtime `ageMs` before NOW. `meta: null` writes no sidecar,
 * a string writes that text as the sidecar.
 */
function run(root, { agentType = 'doc-reviewer', agentId = `a${seq++}`, session = `sess${seq++}`, cwd = '/w/proj', start = '2026-11-10T10:00:00Z', meta = {} } = {}) {
  const recs = []
  let n = 0
  const t0 = Date.parse(start)
  const ts = () => new Date(t0 + 1000 * n++).toISOString()
  const side = { isSidechain: true, agentId, cwd }
  recs.push({ ...side, type: 'user', timestamp: ts(), message: { role: 'user', content: 'Review the plan.' } })
  const b = {
    agentId,
    /** One assistant turn: optional text, tool calls `[name, input, resultText, isError]`, each followed by its result record. */
    turn({ id = `msg_${agentId}_${n}`, use = usage(), tools = [], text, model = 'claude-sub' } = {}) {
      const content = []
      if (text) content.push({ type: 'text', text })
      const calls = tools.map(([name, input], i) => ({ type: 'tool_use', id: `tu_${agentId}_${n}_${i}`, name, input }))
      content.push(...calls)
      recs.push({ ...side, type: 'assistant', timestamp: ts(), message: { id, role: 'assistant', model, content, usage: use } })
      tools.forEach(([, , out = 'ok', err = false], i) => {
        recs.push({ ...side, type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: calls[i].id, content: out, is_error: err }] } })
      })
      return b
    },
    handback(message) { return b.turn({ tools: [['SubagentHandback', { message }]] }) },
    write(ageMs = 2 * HOUR) {
      const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'), session, 'subagents')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `agent-${agentId}.jsonl`)
      fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n')
      if (meta !== null) {
        fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`),
          typeof meta === 'string' ? meta : JSON.stringify({ agentType, description: 'Review plan', toolUseId: 'toolu_x', finished: true, ...meta }))
      }
      const m = new Date(NOW - ageMs)
      fs.utimesSync(file, m, m)
      return agentId
    }
  }
  return b
}

const review = (root, agentType, opts = {}) => reviewSubagent({ root, agentType, now: NOW, ...opts })

test('only runs whose meta names the agent type count, newest first', () => {
  const { root } = world()
  const older = run(root).turn().write(2 * HOUR)
  const newer = run(root).turn().write(1 * HOUR)
  run(root, { agentType: 'general-purpose' }).turn().write(0.5 * HOUR)
  const r = review(root, 'doc-reviewer')
  assert.deepEqual(r.runs.map(x => x.agentId), [newer, older])
  assert.equal(r.agentType, 'doc-reviewer')
  assert.equal(r.scanned, 3)
})

test('the same agentId and first timestamp under two sessions is one run; a different first timestamp is another', () => {
  const { root } = world()
  run(root, { agentId: 'dup' }).turn().write(1 * HOUR)
  run(root, { agentId: 'dup' }).turn().write(2 * HOUR)
  assert.equal(review(root, 'doc-reviewer').runs.length, 1)
  assert.equal(review(root, 'doc-reviewer').duplicates, 1)
  const { root: root2 } = world()
  run(root2, { agentId: 'dup' }).turn().write(1 * HOUR)
  run(root2, { agentId: 'dup', start: '2026-11-10T11:00:00Z' }).turn().write(2 * HOUR)
  const r2 = review(root2, 'doc-reviewer')
  assert.equal(r2.runs.length, 2)
  assert.equal(r2.duplicates, 0)
})

test('handback is the SubagentHandback message; --outcome reads the verdict from it', () => {
  const { root } = world()
  run(root).turn().handback('APPROVE WITH FIXES\n[I] something').write(1 * HOUR)
  run(root).turn().write(2 * HOUR)
  const r = review(root, 'doc-reviewer', { outcome: '^(APPROVE WITH FIXES|APPROVE)' })
  assert.equal(r.runs[0].handback, 'APPROVE WITH FIXES\n[I] something')
  assert.equal(r.runs[0].outcome, 'APPROVE WITH FIXES')
  assert.equal(r.runs[1].handback, null)
  assert.equal(r.runs[1].outcome, null)
  assert.deepEqual(r.summary.outcomes, { 'APPROVE WITH FIXES': 1, '(none)': 1 })
})

test('reads split whole from ranged, sized at chars ÷ 4', () => {
  const { root } = world()
  run(root).turn({ tools: [['Read', { file_path: '/a.md' }, 'x'.repeat(400)], ['Read', { file_path: '/b.md', offset: 10 }, 'y'.repeat(80)]] }).write()
  assert.deepEqual(review(root, 'doc-reviewer').runs[0].reads, { whole: 1, ranged: 1, wholeApproxTokens: 100, rangedApproxTokens: 20 })
})

test('sidechain records count: turns by distinct message.id, tool calls by name', () => {
  const { root } = world()
  run(root).turn({ tools: [['Read', { file_path: '/a' }], ['Grep', { pattern: 'x' }]] }).turn({ tools: [['Read', { file_path: '/b' }]] }).turn().write()
  const [x] = review(root, 'doc-reviewer').runs
  assert.equal(x.turns, 3)
  assert.deepEqual(x.toolCalls, { Read: 2, Grep: 1 })
})

test('tokenTurns: each result\'s tokens times the turns after it', () => {
  const { root } = world()
  run(root).turn({ tools: [['Read', { file_path: '/a' }, 'x'.repeat(400)]] }).turn({ tools: [['Grep', { pattern: 'p' }, 'y'.repeat(40)]] }).turn().write()
  assert.equal(review(root, 'doc-reviewer').runs[0].tokenTurns, 210)
})

test('row fields: tokens, duration, errors, a cut handback, requested and measured models, top sink', () => {
  const { root } = world()
  const use = { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 11, output_tokens: 13 }
  const long = 'APPROVE ' + 'z'.repeat(580) + ' TAILMARK'
  // Records: :00 prompt, :01 turn + :02 error result, :03 handback turn + :04 its result, then a final record at :30.
  const b = run(root, { meta: { model: 'sonnet' } })
    .turn({ use, tools: [['Bash', { command: 'false' }, 'boom'.repeat(50), true]] })
    .turn({ use, tools: [['SubagentHandback', { message: long }]] })
  b.turn({ id: 'late', use: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } })
  b.write()
  // Rewrite the last record's timestamp to :30 so durationMs is a round number the test chose.
  const file = fs.readdirSync(path.join(root, '-w-proj'), { recursive: true }).find(f => f.endsWith('.jsonl'))
  const full = path.join(root, '-w-proj', file)
  const lines = fs.readFileSync(full, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  lines.at(-1).timestamp = '2026-11-10T10:00:30.000Z'
  fs.writeFileSync(full, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  fs.utimesSync(full, new Date(NOW - 2 * HOUR), new Date(NOW - 2 * HOUR))

  const r = review(root, 'doc-reviewer', { outcome: 'TAILMARK' })
  const [x] = r.runs
  assert.deepEqual(x.tokens, { input: 10, cacheCreation: 14, cacheRead: 22, output: 26, billableApprox: 50, combined: 72 })
  assert.equal(x.startedAt, '2026-11-10T10:00:00.000Z')
  assert.equal(x.durationMs, 30000)
  assert.equal(x.errors, 1)
  assert.equal(x.handback.length, 500)
  assert.equal(x.outcome, 'TAILMARK')
  assert.equal(x.requestedModel, 'sonnet')
  assert.deepEqual(x.models, ['claude-sub'])
  assert.equal(x.topSinks[0].key, 'Bash')
  assert.equal(x.project, 'proj')
  assert.equal(x.description, 'Review plan')
  assert.equal(x.finished, true)

  const { root: root2 } = world()
  run(root2, { meta: { pickedEffortModel: 'claude-x' } }).turn().write()
  run(root2, { meta: { finished: 'yes' } }).turn().write(3 * HOUR)
  const [y, z] = review(root2, 'doc-reviewer').runs
  assert.equal(y.requestedModel, 'claude-x')
  assert.equal(z.requestedModel, null)
  assert.equal(z.finished, null)
})

test('summary: medians, projects, models and summed reads; no outcomes without --outcome', () => {
  const { root } = world()
  const o = (n) => ({ input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: n })
  run(root, { cwd: '/w/a' }).turn({ use: o(10), tools: [['Read', { file_path: '/a' }, 'x'.repeat(40)]] }).write(1 * HOUR)
  run(root, { cwd: '/w/a' }).turn({ use: o(30), model: 'claude-y' }).write(2 * HOUR)
  run(root, { cwd: '/w/b' }).turn({ use: o(50), tools: [['Read', { file_path: '/b', limit: 5 }, 'y'.repeat(8)]] }).write(3 * HOUR)
  const { summary } = review(root, 'doc-reviewer')
  assert.equal(summary.runs, 3)
  assert.equal(summary.median.billableApprox, 30)
  assert.deepEqual(summary.projects, { a: 2, b: 1 })
  assert.deepEqual(summary.models, { 'claude-sub': 2, 'claude-y': 1 })
  assert.deepEqual(summary.reads, { whole: 1, ranged: 1, wholeApproxTokens: 10, rangedApproxTokens: 2 })
  assert.equal(summary.tokens.billableApprox, 90)
  assert.ok(!('outcomes' in summary))
})

test('summary.byOutcome: runs and the median duration, billable and combined tokens of each outcome on its own', () => {
  const { root } = world()
  const o = (out, cr) => ({ input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: cr, output_tokens: out })
  // Records are a second apart: the prompt, `extra` turns with no usage, the turn with the usage and the handback, its result — (extra + 2) seconds.
  const handed = (message, extra, out, cr) => {
    const b = run(root)
    for (let i = 0; i < extra; i++) b.turn({ use: o(0, 0) })
    b.turn({ use: o(out, cr), tools: [['SubagentHandback', { message }]] }).write()
  }
  handed('APPROVE', 0, 100, 1000)
  handed('APPROVE', 1, 300, 5000)
  handed('APPROVE', 4, 800, 2000)
  handed('REVISE', 0, 40, 0)
  handed('REVISE', 6, 60, 100)
  run(root).turn({ use: o(7, 0) }).write()
  const { summary } = review(root, 'doc-reviewer', { outcome: '^(APPROVE|REVISE)' })
  assert.deepEqual(summary.byOutcome, {
    APPROVE: { runs: 3, medianDurationMs: 3000, medianBillable: 300, medianCombined: 2800 },
    REVISE: { runs: 2, medianDurationMs: 5000, medianBillable: 50, medianCombined: 100 },
    '(none)': { runs: 1, medianDurationMs: 1000, medianBillable: 7, medianCombined: 7 }
  })
})

test('the outcome is read from the handback only, never from tool results', () => {
  const { root } = world()
  run(root).turn({ tools: [['Read', { file_path: '/a' }, 'APPROVE']] }).turn({ text: 'APPROVE' }).write()
  assert.equal(review(root, 'doc-reviewer', { outcome: '^(APPROVE)' }).runs[0].outcome, null)
})

test('a run written in the last five minutes is live: left out and counted', () => {
  const { root } = world()
  run(root).turn().write(1 * MIN)
  const kept = run(root).turn().write(1 * HOUR)
  const r = review(root, 'doc-reviewer')
  assert.equal(r.skippedActive, 1)
  assert.deepEqual(r.runs.map(x => x.agentId), [kept])
})

// One second off the limit on each side: the mtime goes through the file system, so a case exactly on it could be off by a fraction of a millisecond.
test('--subagent: the live cutoff is five minutes — 4 min 59 s is live, 5 min 1 s is a run', () => {
  const { root } = world()
  run(root).turn().write(5 * MIN - 1000)
  const kept = run(root).turn().write(5 * MIN + 1000)
  const r = review(root, 'doc-reviewer')
  assert.deepEqual(r.runs.map(x => x.agentId), [kept])
  assert.equal(r.skippedActive, 1)
})

test('--subagent: topSinks is the three largest sinks, largest first, each summed over its calls', () => {
  const { root } = world()
  run(root)
    .turn({ tools: [['Glob', { pattern: '*' }, 'g'.repeat(40)], ['Read', { file_path: '/a/one.ts' }, 'r'.repeat(400)],
      ['Bash', { command: 'ls' }, 'b'.repeat(1200)], ['Grep', { pattern: 'x' }, 'p'.repeat(800)]] })
    .turn({ tools: [['Read', { file_path: '/b/one.ts' }, 'r'.repeat(1200)]] }).write()
  assert.deepEqual(review(root, 'doc-reviewer').runs[0].topSinks,
    [{ key: 'Read:one.ts', approxTokens: 400 }, { key: 'Bash', approxTokens: 300 }, { key: 'Grep', approxTokens: 200 }])
})

test('a meta file that is not JSON is skipped without throwing; N caps the kept runs', () => {
  const { root } = world()
  run(root, { meta: '{not json' }).turn().write(1 * HOUR)
  run(root).turn().write(2 * HOUR)
  run(root).turn().write(3 * HOUR)
  assert.equal(review(root, 'doc-reviewer').runs.length, 2)
  assert.equal(review(root, 'doc-reviewer', { limit: 1 }).runs.length, 1)
})

const cli = (home, args) => {
  const env = { ...process.env, HOME: home }
  delete env.CLAUDE_CONFIG_DIR
  return spawnSync(process.execPath, [KAIZEN, '--subagent', ...args], { encoding: 'utf8', env })
}

test('CLI: a missing or bad type or N, or --outcome with no value, is a usage error; a good call prints JSON', () => {
  const { home, root } = world()
  run(root).turn().handback('APPROVE').write()
  for (const args of [[], ['a b'], ['x', '0'], ['doc-reviewer', '--outcome']]) {
    const r = cli(home, args)
    assert.equal(r.status, 1, args.join(' '))
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /usage: node kaizen\.mjs --subagent <agentType>/)
  }
  const ok = cli(home, ['doc-reviewer', '5'])
  assert.equal(ok.status, 0, ok.stderr)
  const out = JSON.parse(ok.stdout)
  assert.equal(out.runs.length, 1)
  assert.equal(out.runs[0].handback, 'APPROVE')
  assert.ok(!('outcomes' in out.summary))
})

test('CLI: --outcome reaches the review, and a pattern that does not compile is refused by name', () => {
  const { home, root } = world()
  run(root).turn().handback('APPROVE').write()
  const ok = cli(home, ['doc-reviewer', '5', '--outcome', '^(APPROVE)'])
  assert.equal(ok.status, 0, ok.stderr)
  const out = JSON.parse(ok.stdout)
  assert.deepEqual(out.summary.outcomes, { APPROVE: 1 })
  assert.equal(out.runs[0].outcome, 'APPROVE')
  const bad = cli(home, ['doc-reviewer', '--outcome', '('])
  assert.equal(bad.status, 1)
  assert.equal(bad.stdout, '')
  assert.match(bad.stderr, /invalid --outcome regex/)
})
