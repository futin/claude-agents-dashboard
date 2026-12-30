// Tests for `kaizen.mjs --skill`: which sessions count as runs of a skill (the first real prompt invokes it), newest-N by mtime with live sessions left
// out, and each row's token split, preload breakdown, error groups, output sinks and outcome capture, plus the cohort summary over them. Each world is a
// synthetic projects root of tiny transcripts; the CLI cases spawn the file with HOME pointed at that root's parent, since the projects root is claudeHome()'s
// (plugin/lib/paths.mjs) and CLAUDE_CONFIG_DIR is cleared.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTally, onMainRecord, onSubagentRecord, totalsOf } from '../../../lib/spend-tally.mjs'
import { reviewSkill } from '../kaizen.mjs'

const KAIZEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../kaizen.mjs')
const NOW = Date.parse('2026-11-14T12:00:00Z')
const HOUR = 3600_000

const dirs = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-skill-'))
  dirs.push(home)
  const root = path.join(home, '.claude', 'projects')
  fs.mkdirSync(root, { recursive: true })
  return { home, root }
}

let seq = 0

/**
 * A transcript builder. Records get consecutive timestamps one second apart from `start`; `write()` puts the file under the cwd's project dir and sets
 * its mtime `ageMs` before NOW, so selection order is under the test's control. Pass `id` to write a second copy of a session under another cwd.
 */
function tx(root, { cwd = '/w/proj', start = '2026-11-10T10:00:00Z', id = `s${String(seq++).padStart(4, '0')}` } = {}) {
  const recs = []
  let n = 0
  const t0 = Date.parse(start)
  const ts = () => new Date(t0 + 1000 * n++).toISOString()
  const b = {
    id,
    prompt(content, extra = {}) { recs.push({ type: 'user', cwd, timestamp: ts(), message: { role: 'user', content }, ...extra }); return b },
    meta(content) { return b.prompt(content, { isMeta: true }) },
    attach(attachment) { recs.push({ type: 'attachment', cwd, timestamp: ts(), attachment }); return b },
    /** One assistant turn: optional text, optional tool calls `[name, input, resultText, isError]`, each followed by its result record. */
    turn({ id: mid = `msg_${id}_${n}`, usage = { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }, text, tools = [], model = 'claude-x', copies = 1, sidechain = false } = {}) {
      const content = []
      if (text) content.push({ type: 'text', text })
      // An optional fifth tuple element names the tool_use id, so a subagent's meta sidecar can point at it.
      const calls = tools.map(([name, input, , , useId], i) => ({ type: 'tool_use', id: useId ?? `tu_${id}_${n}_${i}`, name, input }))
      content.push(...calls)
      const at = ts()
      const side = sidechain ? { isSidechain: true } : {}
      for (let c = 0; c < copies; c++) recs.push({ type: 'assistant', cwd, timestamp: at, ...side, message: { id: mid, role: 'assistant', model, content, usage } })
      tools.forEach(([, , out = 'ok', err = false], i) => {
        recs.push({ type: 'user', cwd, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: calls[i].id, content: out, is_error: err }] } })
      })
      return b
    },
    /** A record written as given (with a timestamp of its own unless it is an `api-request-blob`, which carries none). */
    raw(rec) { recs.push(rec.type === 'api-request-blob' ? { cwd, ...rec } : { cwd, timestamp: ts(), ...rec }); return b },
    write(ageMs = 2 * HOUR) {
      const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${id}.jsonl`)
      fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n')
      const m = new Date(NOW - ageMs)
      fs.utimesSync(file, m, m)
      return id
    }
  }
  return b
}

/** One subagent transcript under `<session>/subagents/` — only its usage matters here. `meta`, when given, is written as its `.meta.json` sidecar. */
function subagent(root, cwd, sessionId, usages, meta) {
  const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'), sessionId, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  const lines = usages.map((u, i) => JSON.stringify({ type: 'assistant', isSidechain: true, message: { id: `sub_${i}`, role: 'assistant', model: 'claude-sub', content: [], usage: u } }))
  const name = `agent-a${seq++}`
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), lines.join('\n') + '\n')
  if (meta) fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify(meta))
}

const cmd = (name, args = '') => `<command-message>${name.replace(/^\//, '')}</command-message>\n<command-name>${name}</command-name>\n<command-args>${args}</command-args>`
const review = (root, skill, opts = {}) => reviewSkill({ root, skill, now: NOW, ...opts })

test('a session counts only when its first real prompt invokes the skill, in any of the three spellings', () => {
  const { root } = world()
  const tagged = tx(root).prompt(cmd('/plug:tick', 'groom')).turn().write(1 * HOUR)
  const plain = tx(root).prompt('/tick --dry').turn().write(2 * HOUR)
  const plainPlugin = tx(root).prompt([{ type: 'text', text: '/plug:tick' }]).turn().write(3 * HOUR)
  // A meta record (the local-command caveat) before the prompt is not the prompt.
  const afterMeta = tx(root).meta('<local-command-caveat>Caveat</local-command-caveat>').prompt(cmd('/plug:tick')).turn().write(4 * HOUR)
  tx(root).prompt('please look at x').turn().prompt(cmd('/plug:tick')).turn().write(5 * HOUR)
  tx(root).prompt(cmd('/plug:ticker')).turn().write(6 * HOUR)
  tx(root).prompt('/other:tick-tock').turn().write(7 * HOUR)
  tx(root).prompt('run /plug:tick for me').turn().write(8 * HOUR)
  // The mirror: a meta record that reads like the command is not the prompt either.
  tx(root).meta('/plug:tick').prompt('/other').turn().write(8.5 * HOUR)

  const r = review(root, 'plug:tick')
  assert.deepEqual(r.sessions.map(s => s.id), [tagged, plain, plainPlugin, afterMeta])
  assert.equal(r.sessions[0].args, 'groom')
  assert.equal(r.sessions[1].args, '--dry')
  // The bare name matches any plugin's skill of that name; a different plugin prefix does not match a qualified ask.
  const other = tx(root).prompt(cmd('/zzz:tick')).turn().write(9 * HOUR)
  assert.ok(!review(root, 'plug:tick').sessions.some(s => s.id === other))
  assert.ok(review(root, 'tick').sessions.some(s => s.id === other))
})

test('a plain-words first prompt counts when the reply calls the Skill tool for the skill within its first three turns', () => {
  const { root } = world()
  // "lets run a deep audit" → the model loads the skill itself: the shape 9 of 10 real /audit runs took (2026-11-25).
  const asked = tx(root).prompt('lets run a deep audit').turn({ tools: [['Skill', { skill: 'plug:tick', args: 'deep' }]] }).write(1 * HOUR)
  const thirdTurn = tx(root).prompt('please tick').turn({ tools: [['Bash', { command: 'ls' }]] }).turn({ tools: [['Skill', { skill: 'superpowers:x' }]] })
    .turn({ tools: [['Skill', { skill: 'tick' }]] }).write(2 * HOUR)
  // A turn written as several records (thinking, then the tool call) is one turn, not two.
  const split = tx(root).prompt('tick it').turn({ id: 'm1' }).turn({ id: 'm1' }).turn({ id: 'm1' }).turn({ id: 'm1', tools: [['Skill', { skill: 'tick' }]] })
    .write(2.5 * HOUR)
  // The mirrors: a fourth-turn call, a call after a second typed prompt, a call to another skill, and a typed slash command for another skill
  // whose run then loads this one — that session is a run of the other skill.
  tx(root).prompt('tick later').turn().turn().turn().turn({ tools: [['Skill', { skill: 'tick' }]] }).write(3 * HOUR)
  tx(root).prompt('hello').turn().prompt('now tick').turn({ tools: [['Skill', { skill: 'tick' }]] }).write(4 * HOUR)
  tx(root).prompt('tock please').turn({ tools: [['Skill', { skill: 'plug:tock' }]] }).write(5 * HOUR)
  tx(root).prompt(cmd('/autopilot')).turn({ tools: [['Skill', { skill: 'tick' }]] }).write(6 * HOUR)

  const r = review(root, 'plug:tick')
  assert.deepEqual(r.sessions.map(s => s.id), [asked, thirdTurn, split])
  assert.deepEqual(r.sessions.map(s => s.via), ['skill-tool', 'skill-tool', 'skill-tool'])
  assert.deepEqual(r.sessions.map(s => s.args), ['deep', '', ''])
  // A typed invocation still reads as one, and says so.
  const typed = tx(root).prompt(cmd('/plug:tick', 'groom')).turn().write(0.5 * HOUR)
  assert.equal(review(root, 'tick').sessions.find(s => s.id === typed).via, 'prompt')
})

test('newest N by mtime; a transcript written in the last five minutes is still live and left out, and counted', () => {
  const { root } = world()
  const ids = [3, 1, 4, 2].map(h => [h, tx(root).prompt('/tick').turn().write(h * HOUR)])
  tx(root).prompt('/tick').turn().write(60_000)
  const r = review(root, 'tick', { limit: 2 })
  assert.deepEqual(r.sessions.map(s => s.id), [ids[1][1], ids[3][1]])
  assert.equal(r.skippedActive, 1)
  assert.equal(r.limit, 2)
})

for (const anywhere of [false, true]) {
  const flag = anywhere ? '--skill --anywhere' : '--skill'

  // One second off the limit on each side: the mtime goes through the file system, so a case exactly on it could be off by a fraction of a millisecond.
  test(`${flag}: the live cutoff is five minutes — 4 min 59 s is live, 5 min 1 s is a run`, () => {
    const { root } = world()
    tx(root).prompt('/tick').turn().write(299_000)
    const kept = tx(root).prompt('/tick').turn().write(301_000)
    const r = review(root, 'tick', { anywhere })
    assert.deepEqual(r.sessions.map(s => s.id), [kept])
    assert.equal(r.skippedActive, 1)
  })

  test(`${flag}: summary.byOutcome has each outcome's own median duration, billable, combined and context tokens`, () => {
    const { root } = world()
    const use = (cc, cr, out) => ({ input_tokens: 0, cache_creation_input_tokens: cc, cache_read_input_tokens: cr, output_tokens: out })
    // Records are a second apart: the prompt, the turn with the usage, `extra` turns with none, the turn with the verdict — (extra + 2) seconds.
    const ran = (verdict, extra, cc, cr) => {
      const b = tx(root).prompt(cmd('/tick')).turn({ usage: use(cc, cr, 5) })
      for (let i = 0; i < extra; i++) b.turn({ usage: use(0, 0, 0) })
      b.turn({ usage: use(0, 0, 0), text: `V=${verdict}` }).write()
    }
    ran('ok', 0, 100, 1000)
    ran('ok', 2, 300, 5000)
    ran('ok', 6, 200, 9000)
    ran('bad', 1, 40, 0)
    ran('bad', 9, 60, 100)
    const ctx = anywhere ? 'medianCtxAtInvocation' : 'medianFirstTurnCtx'
    assert.deepEqual(review(root, 'tick', { anywhere, outcome: 'V=(\\w+)' }).summary.byOutcome, {
      ok: { sessions: 3, medianDurationMs: 4000, medianBillable: 205, medianCombined: 5305, [ctx]: 5300 },
      bad: { sessions: 2, medianDurationMs: 7000, medianBillable: 55, medianCombined: 105, [ctx]: 100 }
    })
  })

  test(`${flag}: topSinks is the three largest sinks, largest first, each summed over its calls`, () => {
    const { root } = world()
    tx(root).prompt(cmd('/tick'))
      .turn({ tools: [['Glob', { pattern: '*' }, 'g'.repeat(40)], ['Read', { file_path: '/a/one.ts' }, 'r'.repeat(400)],
        ['Bash', { command: 'ls' }, 'b'.repeat(1200)], ['Grep', { pattern: 'x' }, 'p'.repeat(800)]] })
      .turn({ tools: [['Read', { file_path: '/b/one.ts' }, 'r'.repeat(1200)]] }).write()
    assert.deepEqual(review(root, 'tick', { anywhere }).sessions[0].topSinks,
      [{ key: 'Read:one.ts', approxTokens: 400 }, { key: 'Bash', approxTokens: 300 }, { key: 'Grep', approxTokens: 200 }])
  })
}

/** The cwd of a session that entered a git worktree midway: its transcript goes on in a second project folder. */
const WT = '/w/proj/.worktrees/x'

for (const anywhere of [false, true]) {
  const flag = anywhere ? ' (--anywhere)' : ''

  test(`a session whose transcript is in two project folders is one row, its newest copy, and takes one slot${flag} (#910)`, () => {
    const { root } = world()
    // The worktree copy is the shorter one, so the row's turns say which copy was read.
    const id = tx(root).prompt(cmd('/tick')).turn().turn().turn().write(1 * HOUR)
    tx(root, { id, cwd: '/w/proj/.worktrees/x' }).prompt(cmd('/tick')).turn().write(2 * HOUR)
    const second = tx(root).prompt(cmd('/tick')).turn().write(3 * HOUR)
    const third = tx(root).prompt(cmd('/tick')).turn().write(4 * HOUR)

    const r = review(root, 'tick', { limit: 2, anywhere })
    assert.deepEqual(r.sessions.map(s => s.id), [id, second])
    assert.equal(r.sessions[0].turns, 3)
    assert.equal(r.duplicates, 1)
    assert.equal(r.summary.duplicates, 1)
    assert.equal(r.summary.sessions, 2)
    assert.deepEqual(r.split, [])
    // The mirror: sessions under different ids are never duplicates of each other.
    assert.deepEqual(review(root, 'tick', { limit: 3, anywhere }).sessions.map(s => s.id), [id, second, third])
  })

  test(`the older copy of a session that is still live is not a finished run${flag} (#910)`, () => {
    const { root } = world()
    const id = tx(root).prompt(cmd('/tick')).turn().turn().write(60_000)
    tx(root, { id, cwd: '/w/proj/.worktrees/x' }).prompt(cmd('/tick')).turn().write(2 * HOUR)
    const done = tx(root).prompt(cmd('/tick')).turn().write(3 * HOUR)

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual(r.sessions.map(s => s.id), [done])
    assert.equal(r.skippedActive, 1)
    assert.equal(r.duplicates, 1)
    assert.deepEqual(r.split, [])
  })

  test(`a session that goes on in a second folder is no row: either file is half of it, so it is in split${flag} (#1005)`, () => {
    const { root } = world()
    const id = tx(root, { cwd: WT, start: '2026-11-11T10:00:00Z' }).prompt('carry on').turn().turn().turn().write(1 * HOUR)
    tx(root, { id }).prompt(cmd('/tick')).turn().write(2 * HOUR)

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual(r.sessions, [])
    assert.deepEqual(r.split, [{ session: id, date: '2026-11-10' }])
    assert.deepEqual([r.duplicates, r.skippedActive, r.summary.sessions, r.scanned], [0, 0, 0, 2])
  })

  test(`a session still running in its second folder is live, not a finished run${flag} (#1005)`, () => {
    const { root } = world()
    const id = tx(root, { cwd: WT }).prompt('carry on').turn().write(60_000)
    tx(root, { id }).prompt(cmd('/tick')).turn().write(2 * HOUR)

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual([r.sessions, r.split], [[], []])
    assert.deepEqual([r.skippedActive, r.duplicates], [1, 0])
  })

  test(`two files that invoke the skill at different times are two halves, not copies${flag} (#1005)`, () => {
    const { root } = world()
    const id = tx(root, { cwd: WT, start: '2026-11-11T10:00:00Z' }).prompt(cmd('/tick')).turn().write(1 * HOUR)
    tx(root, { id }).prompt(cmd('/tick')).turn().write(2 * HOUR)

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual(r.sessions, [])
    assert.deepEqual(r.split, [{ session: id, date: '2026-11-10' }])
    assert.equal(r.duplicates, 0)
  })

  test(`two files whose invocations carry no timestamp are not proven copies: split, with no date${flag} (#1005)`, () => {
    const { root } = world()
    const bare = { timestamp: undefined }
    const id = tx(root, { cwd: WT }).prompt(cmd('/tick'), bare).write(1 * HOUR)
    tx(root, { id }).prompt(cmd('/tick'), bare).write(2 * HOUR)
    const alone = tx(root).prompt(cmd('/tick'), bare).turn().write(3 * HOUR)

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual(r.split, [{ session: id, date: null }])
    assert.deepEqual(r.sessions.map(s => s.id), [alone])
  })

  test(`a split session takes no slot under the limit${flag} (#1005)`, () => {
    const { root } = world()
    const id = tx(root, { cwd: WT }).prompt('carry on').turn().write(1 * HOUR)
    tx(root, { id }).prompt(cmd('/tick')).turn().write(2 * HOUR)
    const whole = [3, 4].map(h => tx(root).prompt(cmd('/tick')).turn().write(h * HOUR))

    const r = review(root, 'tick', { limit: 2, anywhere })
    assert.deepEqual(r.sessions.map(s => s.id), whole)
    assert.deepEqual(r.split.map(s => s.session), [id])
  })

  test(`a session in two folders that never invokes the skill is in no count${flag} (#1005)`, () => {
    const { root } = world()
    // One finished, one live: neither ran the skill, so neither is live for it.
    for (const age of [1 * HOUR, 60_000]) {
      const id = tx(root, { cwd: WT }).prompt('carry on').turn().write(age)
      tx(root, { id }).prompt(cmd('/other')).turn().write(2 * HOUR)
    }

    const r = review(root, 'tick', { anywhere })
    assert.deepEqual([r.sessions, r.split, r.skippedActive, r.duplicates], [[], [], 0, 0])
  })
}

test('tokens split main vs subagents by kind; a turn written as several records is counted once', () => {
  const { root } = world()
  const b = tx(root).prompt('/tick')
    .turn({ usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }, copies: 3 })
    .turn({ usage: { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 1100, output_tokens: 7 }, model: 'claude-y' })
  const id = b.write()
  subagent(root, '/w/proj', id, [{ input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 300, output_tokens: 4 }])
  subagent(root, '/w/proj', id, [{ input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, output_tokens: 6 }])
  const [s] = review(root, 'tick').sessions
  assert.deepEqual(s.tokens.main, { input: 11, cacheCreation: 120, cacheRead: 2100, output: 12, billableApprox: 143, combined: 2243 })
  assert.deepEqual(s.tokens.subagents, { count: 2, input: 5, cacheCreation: 30, cacheRead: 350, output: 10, billableApprox: 45, combined: 395 })
  assert.equal(s.tokens.billableApprox, 188)
  assert.equal(s.tokens.combined, 2638)
  assert.equal(s.turns, 2)
  assert.deepEqual(s.models.sort(), ['claude-x', 'claude-y'])
  assert.equal(s.project, 'proj')
})

test('first-turn context and the preload records before it, by kind, hooks keyed by hook name', () => {
  const { root } = world()
  const id = tx(root)
    .attach({ type: 'hook_additional_context', hookName: 'SessionStart', content: 'x'.repeat(400) })
    .attach({ type: 'hook_success', hookName: 'SessionStart:startup', content: '', stdout: 'y'.repeat(4000) })
    .prompt(cmd('/tick'))
    .meta([{ type: 'text', text: 'Base directory for this skill: ' + 'z'.repeat(769) }])
    .attach({ type: 'skill_listing', content: 's'.repeat(2000), names: ['a', 'b'] })
    .attach({ type: 'agent_listing_delta', addedTypes: ['t'], addedLines: ['l'.repeat(800)] })
    .attach({ type: 'instructions', files: [{ path: '/p/CLAUDE.md', type: 'Project', content: 'c'.repeat(1200) }, { path: '/q', type: 'User', content: 'c'.repeat(400) }] })
    .attach({ type: 'hook_additional_context', hookName: 'UserPromptSubmit', content: 'u'.repeat(40) })
    .turn({ usage: { input_tokens: 2, cache_creation_input_tokens: 9000, cache_read_input_tokens: 40000, output_tokens: 50 }, tools: [['Bash', { command: 'ls' }]] })
    .attach({ type: 'skill_listing', content: 's'.repeat(8000) })
    .turn()
    .write()
  const [s] = review(root, 'tick').sessions
  assert.equal(s.id, id)
  assert.equal(s.firstTurnCtx, 49002)
  const byKind = Object.fromEntries(s.preload.map(p => [p.kind, p.approxTokens]))
  assert.deepEqual(byKind, {
    'hook_additional_context:SessionStart': 100,
    'hook_success:SessionStart:startup': 0,
    skill_body: 200,
    skill_listing: 500,
    agent_listing_delta: 200,
    instructions: 400,
    'hook_additional_context:UserPromptSubmit': 10
  })
  // Largest first.
  assert.equal(s.preload[0].kind, 'skill_listing')
})

test('user prompts count only what a person typed; more than one marks the session as human-continued', () => {
  const { root } = world()
  tx(root).prompt('/tick')
    .turn({ tools: [['Bash', { command: 'x' }]] })
    .prompt('<task-notification><task-id>a1</task-id><status>completed</status></task-notification>')
    .turn()
    .write(1 * HOUR)
  tx(root).prompt('/tick').turn().prompt('no, do it the other way').turn().meta('<system-reminder>r</system-reminder>').write(2 * HOUR)
  const r = review(root, 'tick')
  assert.deepEqual(r.sessions.map(s => [s.userPrompts, s.humanContinued]), [[1, false], [2, true]])
  assert.equal(r.summary.humanContinued, 1)
})

test('a typed prompt a compaction replays under its own uuid counts once on the default path (#751)', () => {
  const { root } = world()
  tx(root).prompt('/tick', { uuid: 'u1' }).turn()
    .raw({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } })
    .raw({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary of the session' } })
    .prompt('/tick', { uuid: 'u1' }).turn()
    .write(1 * HOUR)
  const r = review(root, 'tick')
  assert.deepEqual(r.sessions.map(s => [s.userPrompts, s.humanContinued]), [[1, false]])
  assert.equal(r.summary.humanContinued, 0)
})

test('the same text typed under two uuids counts twice on the default path: the key is the uuid, not the text', () => {
  const { root } = world()
  tx(root).prompt('/tick').turn().prompt('yes', { uuid: 'u2' }).turn().prompt('yes', { uuid: 'u3' }).turn().write(1 * HOUR)
  const r = review(root, 'tick')
  assert.deepEqual(r.sessions.map(s => [s.userPrompts, s.humanContinued]), [[3, true]])
})

test('errors group by tool and message prefix with digits and hex folded, with counts and example sessions', () => {
  const { root } = world()
  const a = tx(root).prompt('/tick')
    .turn({ tools: [['Bash', { command: 'x' }, 'Exit code 1\n(eval):1: no matches found: ======', true]] })
    .turn({ tools: [['Read', { file_path: '/a' }, '<tool_use_error>File does not exist. Note: cwd is /w/proj.</tool_use_error>', false]] })
    .write(1 * HOUR)
  const b = tx(root).prompt('/tick')
    .turn({ tools: [['Bash', { command: 'y' }, 'Exit code 2\n(eval):17: no matches found: ======', true]] })
    .turn({ tools: [['Bash', { command: 'z' }, 'Exit code 1\ncommit deadbeef12 rejected', true]] })
    .turn({ tools: [['Bash', { command: 'z' }, 'fine', false]] })
    .write(2 * HOUR)
  const r = review(root, 'tick')
  const rows = r.summary.errors.map(e => [e.tool, e.message, e.count, e.sessions, e.examples])
  assert.deepEqual(rows, [
    ['Bash', 'Exit code N (eval):N: no matches found: ======', 2, 2, [a, b]],
    ['Bash', 'Exit code N commit N rejected', 1, 1, [b]],
    ['Read', 'File does not exist. Note: cwd is /w/proj.', 1, 1, [a]]
  ])
  assert.deepEqual(r.sessions.map(s => s.errors), [2, 2])
})

test('output sinks: Read keyed by file basename, Skill by skill name, the rest by tool', () => {
  const { root } = world()
  tx(root).prompt('/tick')
    .turn({ tools: [['Read', { file_path: '/x/y/SKILL.md' }, 'r'.repeat(400)], ['Read', { file_path: '/z/SKILL.md' }, 'r'.repeat(400)]] })
    .turn({ tools: [['Skill', { skill: 'plug:groom' }, 'k'.repeat(800)], ['Bash', { command: 'a' }, 'b'.repeat(40)]] })
    .write()
  const r = review(root, 'tick')
  assert.deepEqual(r.summary.sinks.map(s => [s.key, s.calls, s.approxTokens]), [['Read:SKILL.md', 2, 200], ['Skill:plug:groom', 1, 200], ['Bash', 1, 10]])
  assert.deepEqual(r.sessions[0].toolCalls, { Read: 2, Skill: 1, Bash: 1 })
})

test('an outcome regex captures its first group from the first tool result or assistant text that matches; summary counts and medians by outcome', () => {
  const { root } = world()
  const decide = (v) => `{"verdict": "${v}", "id": 3}`
  const big = { input_tokens: 0, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 0 }
  tx(root).prompt('/tick').turn({ tools: [['Bash', { command: 'decide' }, decide('idle')]] }).turn({ text: '"verdict": "groom" said nothing' }).write(1 * HOUR)
  tx(root).prompt('/tick').turn({ usage: big, tools: [['Bash', { command: 'decide' }, decide('execute')]] }).write(2 * HOUR)
  tx(root).prompt('/tick').turn({ text: 'verdict was "verdict":"idle"' }).write(3 * HOUR)
  tx(root).prompt('/tick').turn({ text: 'crashed early' }).write(4 * HOUR)
  const r = review(root, 'tick', { outcome: '"verdict":\\s*"(\\w+)"' })
  assert.deepEqual(r.sessions.map(s => s.outcome), ['idle', 'execute', 'idle', null])
  assert.deepEqual(r.summary.outcomes, { idle: 2, execute: 1, '(none)': 1 })
  assert.equal(r.summary.byOutcome.execute.medianBillable, 1000)
  assert.equal(r.summary.byOutcome.idle.sessions, 2)
})

test('summary: counts, date range, projects, token sums and medians', () => {
  const { root } = world()
  const u = (cc) => ({ input_tokens: 0, cache_creation_input_tokens: cc, cache_read_input_tokens: 0, output_tokens: 0 })
  tx(root, { cwd: '/w/a', start: '2026-11-01T10:00:00Z' }).prompt('/tick').turn({ usage: u(100) }).write(1 * HOUR)
  tx(root, { cwd: '/w/b', start: '2026-11-03T10:00:00Z' }).prompt('/tick').turn({ usage: u(300) }).turn({ usage: u(10) }).write(2 * HOUR)
  tx(root, { cwd: '/w/a', start: '2026-11-02T10:00:00Z' }).prompt('/tick').turn({ usage: u(200) }).write(3 * HOUR)
  const { summary } = review(root, 'tick')
  assert.equal(summary.sessions, 3)
  assert.equal(summary.firstStartedAt, '2026-11-01T10:00:00.000Z')
  assert.equal(summary.lastStartedAt, '2026-11-03T10:00:00.000Z')
  assert.deepEqual(summary.projects, { a: 2, b: 1 })
  assert.equal(summary.tokens.main.cacheCreation, 610)
  assert.equal(summary.tokens.billableApprox, 610)
  assert.equal(summary.median.billableApprox, 200)
  assert.equal(summary.median.firstTurnCtx, 200)
  assert.equal(summary.median.turns, 1)
})

test('summary.preload: each kind over the sessions that carried it, by median, largest first and a tie by name', () => {
  const { root } = world()
  const listing = (chars) => ({ type: 'skill_listing', content: 's'.repeat(chars) })
  const hook = (chars) => ({ type: 'hook_additional_context', hookName: 'SessionStart', content: 'h'.repeat(chars) })
  tx(root).attach(listing(400)).attach(hook(4000)).prompt('/tick').turn().write(1 * HOUR)
  tx(root).attach(listing(1200)).attach(hook(80)).prompt('/tick').turn().write(2 * HOUR)
  tx(root).attach(listing(8000)).attach({ type: 'instructions', files: [{ path: '/p/CLAUDE.md', type: 'Project', content: 'c'.repeat(1200) }] })
    .prompt('/tick').turn().write(3 * HOUR)
  const { summary } = review(root, 'tick')
  assert.deepEqual(summary.preload, [
    { kind: 'hook_additional_context:SessionStart', sessions: 2, medianApproxTokens: 510 },
    { kind: 'instructions', sessions: 1, medianApproxTokens: 300 },
    { kind: 'skill_listing', sessions: 3, medianApproxTokens: 300 }
  ])
  assert.equal(summary.median.preloadApproxTokens, 1100)
})

test('no matching session is an empty result, not an error', () => {
  const { root } = world()
  tx(root).prompt('/other').turn().write()
  const r = review(root, 'tick')
  assert.equal(r.sessions.length, 0)
  assert.equal(r.summary.sessions, 0)
})

const cli = (home, args) => {
  const env = { ...process.env, HOME: home }
  delete env.CLAUDE_CONFIG_DIR
  return spawnSync(process.execPath, [KAIZEN, '--skill', ...args], { encoding: 'utf8', env })
}

test('CLI: prints the review as JSON, N and --outcome honoured', () => {
  const { home, root } = world()
  for (let h = 1; h <= 3; h++) tx(root).prompt('/plug:tick').turn({ text: 'verdict=idle' }).write(h * HOUR)
  const r = cli(home, ['plug:tick', '2', '--outcome', 'verdict=(\\w+)'])
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.skill, 'plug:tick')
  assert.equal(out.sessions.length, 2)
  assert.deepEqual(out.summary.outcomes, { idle: 2 })
})

test('CLI: a bad name, N or regex is a usage error with nothing on stdout', () => {
  const { home } = world()
  for (const args of [[], ['bad name'], ['tick', '0'], ['tick', 'x'], ['tick', '5', '--outcome', '('], ['tick', '--outcome']]) {
    const r = cli(home, args)
    assert.notEqual(r.status, 0, args.join(' '))
    assert.equal(r.stdout, '', args.join(' '))
    assert.ok(r.stderr.length > 0, args.join(' '))
  }
})

/* ------------------------------------------------ turns the harness wrote, not a person (#943) */

const REMINDER = '<system-reminder>\nThe date is today.\n</system-reminder>'
// The echo of a local command: the name tag first, where a skill command has the message tag first.
const echo = (name) => `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args></command-args>`
const CI = '<ci-monitor-event>checks failed</ci-monitor-event>'
const HANDBACK = 'Another Claude session sent a message: <agent-message from="a1">done</agent-message>'

for (const anywhere of [false, true]) {
  const flag = anywhere ? ' (--anywhere)' : ''

  const before = {
    'a /model echo and its output': b => b.prompt(echo('model')).prompt('<local-command-stdout>Set model to x</local-command-stdout>').prompt(cmd('/audit', 'deep')),
    'a side-sessions event': b => b.prompt('<side-sessions-event>x</side-sessions-event>').prompt(cmd('/audit', 'deep')),
    'a CI event': b => b.prompt(CI).prompt(cmd('/audit', 'deep')),
    'a record that is only a reminder': b => b.prompt(REMINDER).prompt(cmd('/audit', 'deep')),
    'a reminder in front of a plain /audit': b => b.prompt(`${REMINDER}\n/audit deep`),
    'a reminder in front of the command tags': b => b.prompt(`${REMINDER}\n${cmd('/audit', 'deep')}`)
  }
  for (const [name, add] of Object.entries(before)) {
    test(`${name} before the run does not hide it${flag} (#943)`, () => {
      const { root } = world()
      const id = add(tx(root)).turn().write()
      const r = review(root, 'audit', { anywhere })
      assert.deepEqual(r.sessions.map(s => [s.id, s.args, s.via, s.humanContinued]), [[id, 'deep', 'prompt', false]])
    })
  }

  const untouched = { 'a /model echo': echo('model'), 'a CI event': CI, 'another session\'s hand-back': HANDBACK, 'a shell command\'s output': '<bash-stdout>x</bash-stdout>' }
  for (const [name, text] of Object.entries(untouched)) {
    test(`${name} after the run is not a person continuing it${flag} (#943)`, () => {
      const { root } = world()
      tx(root).prompt(cmd('/audit', 'deep')).turn().prompt(text).write()
      const r = review(root, 'audit', { anywhere })
      assert.deepEqual(r.sessions.map(s => [s.args, s.userPrompts, s.humanContinued]), [['deep', anywhere ? 0 : 1, false]])
      assert.equal(r.summary.humanContinued, 0)
    })
  }

  test(`a typed follow-up and a ! command after the run are a person continuing it${flag} (#943)`, () => {
    for (const text of ['now fix it', '<bash-input>ls</bash-input>', `${REMINDER}\nnow fix it`]) {
      const { root } = world()
      tx(root).prompt(cmd('/audit', 'deep')).turn().prompt(text).turn().write()
      assert.deepEqual(review(root, 'audit', { anywhere }).sessions.map(s => [s.userPrompts, s.humanContinued]), [[anywhere ? 1 : 2, true]], text)
    }
  })

  test(`a typed question that quotes the command tag is not a run${flag} (#943)`, () => {
    const { root } = world()
    tx(root).prompt('what does <command-name>/audit</command-name> mean?').turn().write()
    assert.equal(review(root, 'audit', { anywhere }).summary.sessions, 0)
  })

  test(`a /model echo before another skill's run does not make it a run of this one${flag} (#943)`, () => {
    const { root } = world()
    tx(root).prompt(echo('model')).prompt(cmd('/tock')).turn().write()
    // A local command with the skill's own name is an echo too: nothing ran.
    tx(root).prompt(echo('audit')).prompt('hello').turn().write()
    assert.equal(review(root, 'audit', { anywhere }).summary.sessions, 0)
    assert.equal(review(root, 'tock', { anywhere }).summary.sessions, 1)
  })
}

test('a session that opens with an event the model answers is not a first-prompt run; --anywhere has it (#943)', () => {
  const { root } = world()
  tx(root).prompt(CI).turn().prompt(cmd('/audit', 'deep')).turn().write()
  assert.equal(review(root, 'audit').summary.sessions, 0)
  assert.equal(review(root, 'audit', { anywhere: true }).summary.sessions, 1)
})

/* ------------------------------------------------ --anywhere: the skill invoked at any point on the main chain (#734) */

const anywhere = (root, skill, opts = {}) => review(root, skill, { anywhere: true, ...opts })
const out = (n) => ({ input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: n })
const skillCall = (skill, args) => [['Skill', args === undefined ? { skill } : { skill, args }]]

test('--anywhere: a Skill call in the fifth turn of another skill\'s session is a run; the default cohort does not see it', () => {
  const { root } = world()
  const id = tx(root).prompt(cmd('/brainstorming')).turn().turn().turn().turn().turn({ tools: skillCall('doc-review') }).turn().write()
  assert.equal(review(root, 'doc-review').summary.sessions, 0)
  const r = anywhere(root, 'doc-review')
  assert.equal(r.anywhere, true)
  assert.deepEqual(r.sessions.map(s => s.id), [id])
  assert.equal(r.sessions[0].via, 'skill-tool')
  assert.equal(r.sessions[0].invocations, 1)
})

test('--anywhere: a typed /doc-review as the third typed prompt is a prompt run with its args', () => {
  const { root } = world()
  tx(root).prompt('hello').turn().prompt('more').turn().prompt(cmd('/doc-review', 'plan.md')).turn().write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.via, 'prompt')
  assert.equal(s.args, 'plan.md')
})

test('--anywhere: tokens cover the slice from the invocation; wholeSession keeps the whole-session figure', () => {
  const { root } = world()
  tx(root).prompt('hi').turn({ usage: out(100) }).turn({ usage: out(100) }).turn({ usage: out(100) })
    .turn({ usage: out(10), tools: skillCall('doc-review') }).turn({ usage: out(10) }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.tokens.main.output, 20)
  assert.equal(s.tokens.billableApprox, 20)
  assert.equal(s.wholeSession.combined, 320)
  assert.equal(s.wholeSession.billableApprox, 320)
  assert.equal(s.turns, 2)
})

test('--anywhere: a turn written in several copies inside the slice counts once', () => {
  const { root } = world()
  tx(root).prompt('hi').turn({ usage: out(100) }).turn({ usage: out(10), tools: skillCall('doc-review') }).turn({ usage: out(5), copies: 2 }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.tokens.main.output, 15)
  assert.equal(s.turns, 2)
})

test('--anywhere: a turn is spent on its first record, as in the dashboard\'s tally — a later copy that alone carries usage adds nothing', () => {
  const { root } = world()
  const rec = (id, usage) => ({ type: 'assistant', message: { id, role: 'assistant', model: 'claude-late', content: [], ...(usage ? { usage } : {}) } })
  const slice = [rec('m1'), rec('m1', out(100)), rec('m2', out(7)), rec('m2', out(7)), { ...rec('m3', out(50)), isSidechain: true }]
  const b = tx(root).prompt('/doc-review plan.md')
  for (const r of slice) b.raw(r)
  b.write()
  const [s] = anywhere(root, 'doc-review').sessions
  const tally = createTally()
  for (const r of slice) onMainRecord(tally, r)
  assert.equal(totalsOf(tally).output, 7)
  assert.equal(s.tokens.main.output, 7)
  assert.equal(s.tokens.main.combined, totalsOf(tally).combined)
  assert.equal(s.turns, 1)
  assert.deepEqual(s.models, ['claude-late'])
})

test('--anywhere: a subagent\'s turn written in several records is summed once, as in the dashboard\'s tally', () => {
  const { root } = world()
  const id = tx(root).prompt('/doc-review plan.md').turn({ tools: [['Agent', { description: 'x' }, 'ok', false, 'tu_a']] }).write()
  const rec = (mid, usage) => ({
    type: 'assistant', isSidechain: true, message: { id: mid, role: 'assistant', model: 'claude-sub', content: [], ...(usage ? { usage } : {}) }
  })
  // A subagent spends a turn on the first record that CARRIES usage, unlike the main chain above: `s2`'s bare first record does not use it up.
  const recs = [rec('s1', out(30)), rec('s1', out(30)), rec('s2'), rec('s2', out(5))]
  const dir = path.join(root, '-w-proj', id, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'agent-adup.jsonl'), recs.map(r => JSON.stringify(r)).join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'agent-adup.meta.json'), JSON.stringify({ agentType: 'x', toolUseId: 'tu_a' }))
  const tally = createTally()
  for (const r of recs) onSubagentRecord(tally, r)
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(totalsOf(tally).output, 35)
  assert.equal(s.tokens.subagents.output, 35)
})

test('--anywhere: subagents count only when their meta names a tool_use inside the slice; one with no sidecar is unattributed', () => {
  const { root } = world()
  const id = tx(root).prompt('hi').turn({ usage: out(1), tools: [['Agent', { description: 'early' }, 'ok', false, 'tu_before']] })
    .turn({ usage: out(1), tools: skillCall('doc-review') })
    .turn({ usage: out(1), tools: [['Agent', { description: 'late' }, 'ok', false, 'tu_after']] }).write()
  subagent(root, '/w/proj', id, [out(7)], { agentType: 'doc-reviewer', toolUseId: 'tu_after' })
  subagent(root, '/w/proj', id, [out(50)], { agentType: 'x', toolUseId: 'tu_before' })
  subagent(root, '/w/proj', id, [out(1000)])
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.tokens.subagents.count, 1)
  assert.equal(s.tokens.subagents.output, 7)
  assert.equal(s.tokens.billableApprox, 2 + 7)
  assert.equal(s.subagentsUnattributed, 1)
  assert.equal(s.wholeSession.billableApprox, 3 + 7 + 50 + 1000)
})

test('--anywhere: a compaction replay of the turns before the invocation adds nothing to the slice', () => {
  const { root } = world()
  const u = (n) => ({ ...out(n), input_tokens: 0 })
  const prefix = [
    { type: 'user', uuid: 'u_hi', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { id: 'msg_A', role: 'assistant', model: 'claude-x', usage: u(100), content: [{ type: 'text', text: 'VERDICT: early' }, { type: 'tool_use', id: 'tu_before', name: 'Agent', input: { description: 'early' } }] } },
    { type: 'user', uuid: 'u_r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_before', content: 'boom', is_error: true }] } },
    { type: 'assistant', message: { id: 'msg_S', role: 'assistant', model: 'claude-x', usage: u(10), content: [{ type: 'tool_use', id: 'tu_skill', name: 'Skill', input: { skill: 'doc-review' } }] } },
    { type: 'user', uuid: 'u_r2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_skill', content: 'ok' }] } }
  ]
  const b = tx(root)
  for (const r of prefix) b.raw(r)
  b.raw({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } })
    .raw({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary of the session' } })
  for (const r of prefix) b.raw(r)
  const id = b.turn({ id: 'msg_end', usage: u(1) }).write()
  subagent(root, '/w/proj', id, [out(1000)], { agentType: 'x', toolUseId: 'tu_before' })
  const [s] = anywhere(root, 'doc-review', { outcome: 'VERDICT: (\\w+)' }).sessions
  assert.equal(s.tokens.main.output, 11)
  assert.equal(s.turns, 2)
  assert.equal(s.tokens.subagents.count, 0)
  assert.deepEqual(s.toolCalls, { Skill: 1 })
  assert.equal(s.errors, 0)
  assert.equal(s.userPrompts, 0)
  assert.equal(s.humanContinued, false)
  assert.equal(s.outcome, null)
  assert.equal(s.invocations, 1)
})

test('--anywhere: a typed prompt after the invocation, replayed by a later compaction, counts once', () => {
  const { root } = world()
  const slice = [
    { type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-x', usage: out(1), content: [{ type: 'tool_use', id: 'tu_skill', name: 'Skill', input: { skill: 'doc-review' } }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_skill', content: 'ok' }] } },
    { type: 'user', uuid: 'u3', message: { role: 'user', content: 'now fix it' } },
    { type: 'assistant', message: { id: 'm2', role: 'assistant', model: 'claude-x', usage: out(1), content: [{ type: 'text', text: 'fixed' }] } }
  ]
  const b = tx(root).prompt('hi', { uuid: 'u1' })
  for (const r of slice) b.raw(r)
  b.raw({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } })
    .raw({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary of the session' } })
    .prompt('hi', { uuid: 'u1' })
  for (const r of slice) b.raw(r)
  b.turn({ id: 'm3', usage: out(10) }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.userPrompts, 1)
  assert.equal(s.tokens.main.output, 12)
  assert.equal(s.turns, 3)
})

test('--anywhere: an invoking turn split over two records, its text block first, still counts in the slice', () => {
  const { root } = world()
  const usage = out(10)
  tx(root).prompt('hi').turn({ usage: out(100) })
    .raw({ type: 'assistant', message: { id: 'msg_S', role: 'assistant', model: 'claude-x', usage, content: [{ type: 'text', text: 'reviewing' }] } })
    .raw({ type: 'assistant', message: { id: 'msg_S', role: 'assistant', model: 'claude-x', usage, content: [{ type: 'tool_use', id: 'tu_skill', name: 'Skill', input: { skill: 'doc-review' } }] } })
    .turn({ usage: out(1) }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.tokens.main.output, 11)
  assert.equal(s.turns, 2)
})

test('--anywhere: two invocations count 2 and the slice starts at the first', () => {
  const { root } = world()
  tx(root).prompt('hi').turn({ usage: out(100) }).turn({ usage: out(1), tools: skillCall('doc-review', 'a') }).turn({ usage: out(1) })
    .turn({ usage: out(1), tools: skillCall('doc-review', 'b') }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.invocations, 2)
  assert.equal(s.args, 'a')
  assert.equal(s.turns, 3)
  assert.equal(s.tokens.main.output, 3)
})

test('--anywhere: ctxAtInvocation is the first turn at or after the invocation, and the row carries no preload', () => {
  const { root } = world()
  const big = { input_tokens: 1000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000, output_tokens: 1 }
  tx(root).prompt('hi').turn({ usage: big }).prompt(cmd('/doc-review'))
    .turn({ usage: { input_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 1 } }).write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.ctxAtInvocation, 15)
  for (const k of ['preload', 'preloadApproxTokens', 'firstTurnCtx']) assert.ok(!(k in s), k)
})

test('--anywhere: a qualified name matches itself and the bare command, never another plugin\'s skill of that name', () => {
  const { root } = world()
  const qualified = tx(root).prompt('x').turn({ tools: skillCall('backlog-manager:doc-review') }).write(1 * HOUR)
  const bare = tx(root).prompt('x').turn().prompt('/doc-review').turn().write(2 * HOUR)
  tx(root).prompt('x').turn({ tools: skillCall('other:doc-review') }).write(3 * HOUR)
  assert.deepEqual(anywhere(root, 'backlog-manager:doc-review').sessions.map(s => s.id), [qualified, bare])
})

test('--anywhere: a Skill call inside a sidechain record is not a run', () => {
  const { root } = world()
  tx(root).prompt('x').turn({ sidechain: true, tools: skillCall('doc-review') }).turn().write()
  assert.equal(anywhere(root, 'doc-review').summary.sessions, 0)
})

test('--anywhere: a transcript without the skill name is skipped but still counted as scanned', () => {
  const { root } = world()
  tx(root).prompt('nothing here').turn().write(1 * HOUR)
  tx(root).prompt('x').turn({ tools: skillCall('doc-review') }).write(2 * HOUR)
  const r = anywhere(root, 'doc-review')
  assert.equal(r.scanned, 2)
  assert.equal(r.summary.sessions, 1)
})

test('without --anywhere a row keeps exactly today\'s keys', () => {
  const { root } = world()
  tx(root).prompt('/tick').turn().write()
  const r = review(root, 'tick')
  assert.ok(!('anywhere' in r))
  assert.deepEqual(Object.keys(r.sessions[0]), ['id', 'project', 'startedAt', 'durationMs', 'args', 'via', 'userPrompts', 'humanContinued', 'models', 'turns',
    'tokens', 'firstTurnCtx', 'preload', 'preloadApproxTokens', 'toolCalls', 'errors', 'topSinks'])
})

test('--anywhere: a Skill turn written twice, and replayed in an api-request-blob, is one invocation', () => {
  const { root } = world()
  const call = { type: 'tool_use', id: 'tu_once', name: 'Skill', input: { skill: 'doc-review' } }
  tx(root).prompt('x').turn({ copies: 2, tools: [['Skill', { skill: 'doc-review' }, 'ok', false, 'tu_once']] })
    .raw({ type: 'api-request-blob', message: { id: 'blob', role: 'assistant', content: [call] } }).turn().write()
  assert.equal(anywhere(root, 'doc-review').sessions[0].invocations, 1)
})

test('--anywhere: userPrompts counts typed prompts after the invocation; one marks the session as human-continued', () => {
  const { root } = world()
  const none = tx(root).prompt('x').turn({ tools: skillCall('doc-review') }).turn().write(1 * HOUR)
  const one = tx(root).prompt('x').turn({ tools: skillCall('doc-review') }).prompt('thanks, now fix it').turn().write(2 * HOUR)
  // A typed /doc-review is the invocation itself, not a prompt after it.
  const typed = tx(root).prompt('x').turn().prompt(cmd('/doc-review')).turn().write(3 * HOUR)
  const rows = Object.fromEntries(anywhere(root, 'doc-review').sessions.map(s => [s.id, s]))
  assert.equal(rows[typed].userPrompts, 0)
  assert.equal(rows[typed].humanContinued, false)
  assert.equal(rows[none].userPrompts, 0)
  assert.equal(rows[none].humanContinued, false)
  assert.equal(rows[one].userPrompts, 1)
  assert.equal(rows[one].humanContinued, true)
})

test('--anywhere: at and startedAt are the invocation\'s timestamp; durationMs runs from it to the last record', () => {
  const { root } = world()
  // Records at :00 (prompt), :01–:04 (turns), :05 (the Skill turn), :06 (its result), :07–:09 (turns).
  tx(root, { start: '2026-11-10T10:00:00Z' }).prompt('x').turn().turn().turn().turn().turn({ tools: skillCall('doc-review') }).turn().turn().turn().write()
  const [s] = anywhere(root, 'doc-review').sessions
  assert.equal(s.at, '2026-11-10T10:00:05.000Z')
  assert.equal(s.startedAt, '2026-11-10T10:00:05.000Z')
  assert.equal(s.durationMs, 4000)
})

test('--anywhere: the summary is computed over slice rows, with ctxAtInvocation and no preload', () => {
  const { root } = world()
  const pre = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 999 }
  tx(root, { cwd: '/w/a' }).prompt('x').turn({ usage: pre }).turn({ usage: out(10), tools: skillCall('doc-review') }).write(1 * HOUR)
  tx(root, { cwd: '/w/a' }).prompt('x').turn({ usage: pre }).turn({ usage: out(20), model: 'claude-y', tools: skillCall('doc-review') }).write(2 * HOUR)
  tx(root, { cwd: '/w/b' }).prompt('x').turn({ usage: pre }).turn({ usage: out(60), tools: skillCall('doc-review') }).write(3 * HOUR)
  const r = anywhere(root, 'doc-review', { outcome: 'never-matches' })
  const { summary } = r
  assert.equal(summary.median.billableApprox, 20)
  assert.deepEqual(summary.projects, { a: 2, b: 1 })
  assert.deepEqual(summary.models, { 'claude-x': 2, 'claude-y': 1 })
  assert.ok('ctxAtInvocation' in summary.median)
  assert.ok(!('firstTurnCtx' in summary.median))
  assert.ok(!('preloadApproxTokens' in summary.median))
  assert.ok(!('preload' in summary))
  assert.ok('medianCtxAtInvocation' in summary.byOutcome['(none)'])
  assert.ok(!('medianFirstTurnCtx' in summary.byOutcome['(none)']))
  assert.equal(r.anywhere, true)
  assert.ok(r.notes.some(n => n.includes('wholeSession')))
})

test('CLI: --anywhere once is accepted in any position after the name; twice is a usage error', () => {
  const { home, root } = world()
  tx(root).prompt('x').turn({ text: 'v', tools: skillCall('x') }).write()
  const ok = cli(home, ['x', '10', '--anywhere', '--outcome', 'v'])
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).anywhere, true)
  for (const args of [['x', '--anywhere', '--anywhere'], ['--anywhere', 'x']]) {
    const r = cli(home, args)
    assert.equal(r.status, 1, args.join(' '))
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /usage: node kaizen\.mjs --skill .*\[--anywhere\]/)
  }
})

/** Runs `fn` and returns how many times it called JSON.parse. */
function countParses(fn) {
  const orig = JSON.parse
  let n = 0
  JSON.parse = (...a) => { n++; return orig(...a) }
  try { fn() } finally { JSON.parse = orig }
  return n
}

test('--anywhere: a session that only has the skill in its listing is not a run, is counted as scanned and is never parsed (#869)', () => {
  const { root } = world()
  tx(root).attach({ type: 'skill_listing', content: '- backlog-manager:doc-review: Independent review. Use for /doc-review.\n- x' }).prompt('go').turn().write()
  let r
  assert.equal(countParses(() => { r = anywhere(root, 'doc-review') }), 0)
  assert.equal(r.scanned, 1)
  assert.equal(r.summary.sessions, 0)
})

test('--anywhere: every shape an invocation has passes the raw-text prefilter (#869)', () => {
  const shapes = {
    'Skill call': b => b.turn({ tools: skillCall('doc-review') }),
    'qualified Skill call': b => b.turn({ tools: skillCall('backlog-manager:doc-review') }),
    'command tag': b => b.prompt('<command-message>doc-review</command-message>\n<command-name>/doc-review</command-name>'),
    'command tag, no slash': b => b.prompt('<command-message>doc-review</command-message>\n<command-name>doc-review</command-name>'),
    'qualified command tag': b => b.prompt(cmd('/backlog-manager:doc-review')),
    'command tag, line breaks and a tab': b => b.prompt('<command-message>doc-review</command-message>\n<command-name>\n/doc-review\t\n</command-name>'),
    'plain string': b => b.prompt('/doc-review args'),
    'plain string, nothing after it': b => b.prompt('/doc-review'),
    'plain string, white space around it': b => b.prompt('\n\t /backlog-manager:doc-review\nargs'),
    'text block': b => b.prompt([{ type: 'text', text: '/doc-review args' }]),
    'vertical tab, written as a \\u escape': b => b.prompt('/doc-review\vargs'),
    'right after a reminder': b => b.prompt('<system-reminder>r</system-reminder>/doc-review args'),
    'after a reminder and line breaks': b => b.prompt('<system-reminder>r</system-reminder>\n\n\t/backlog-manager:doc-review args'),
    'right before a reminder': b => b.prompt('/doc-review<system-reminder>r</system-reminder>')
  }
  for (const [name, add] of Object.entries(shapes)) {
    const { root } = world()
    const id = add(tx(root).prompt('x').turn()).turn().write()
    assert.deepEqual(anywhere(root, 'doc-review').sessions.map(s => s.id), [id], name)
    assert.equal(anywhere(root, 'backlog-manager:doc-review').sessions.length, 1, `${name}, asked for by its qualified name`)
  }
})

test('--anywhere: a longer name that starts with the skill\'s is another skill, and a dot in the name is literal (#869)', () => {
  const { root } = world()
  tx(root).prompt('x').turn({ tools: skillCall('doc-review-extra') }).prompt('/doc-review-extra').turn().prompt(cmd('/doc-review-extra')).turn().write()
  let r
  assert.equal(countParses(() => { r = anywhere(root, 'doc-review') }), 0)
  assert.equal(r.summary.sessions, 0)
  tx(root).attach({ type: 'skill_listing', content: 'a.b' }).prompt('x').turn({ tools: skillCall('axb') }).write()
  assert.equal(countParses(() => { r = anywhere(root, 'a.b') }), 0)
})

test('CLI: --anywhere reports progress on stderr every 500 transcripts, and stdout stays pure JSON (#869)', () => {
  const { home, root } = world()
  tx(root).prompt('/x').turn().write(1 * HOUR)
  for (let i = 0; i < 500; i++) tx(root).prompt('go').write(2 * HOUR)
  const r = cli(home, ['x', '--anywhere'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.stderr.trim().split('\n'), ['[kaizen] --anywhere: read 500 of 501 transcripts, 1 run found'])
  assert.equal(JSON.parse(r.stdout).scanned, 501)
  assert.equal(cli(home, ['x']).stderr, '', 'the default cohort reads heads only and stays silent')
})
