// Tests for `kaizen.mjs --compare`: which of a project's sessions land before and after a date, the cap, the median, and that a session where the
// field path resolves to nothing is counted as missing rather than as 0. Each world is a synthetic projects root of tiny transcripts; the CLI cases
// spawn the file with HOME pointed at that root's parent, since the projects root is claudeHome()'s
// (plugin/lib/paths.mjs) and CLAUDE_CONFIG_DIR is cleared.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSessions, resolveField } from '../kaizen.mjs'

const KAIZEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../kaizen.mjs')

const dirs = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

/** A fresh home with an empty `.claude/projects`; returns both paths. */
function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compare-'))
  dirs.push(home)
  const root = path.join(home, '.claude', 'projects')
  fs.mkdirSync(root, { recursive: true })
  return { home, root }
}

let seq = 0

/**
 * Write one main-session transcript for `cwd` starting at `iso`, with `retries` Bash retries (each an errored call followed by another call of the
 * same tool). `bash: false` writes a session with no Bash call at all, so `byTool.Bash.count` resolves to nothing; `first` is the first prompt's text;
 * `id` writes a second file of a session already written, under another cwd.
 */
function session(root, cwd, iso, retries, { bash = true, first = 'go', id = `s${String(seq++).padStart(4, '0')}` } = {}) {
  const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  const t0 = Date.parse(iso)
  let n = 0
  const ts = () => new Date(t0 + 1000 * n++).toISOString()
  const recs = [{ type: 'user', cwd, timestamp: ts(), message: { role: 'user', content: first } }]
  const call = (name, err) => {
    const tid = `t${seq}_${n}`
    recs.push({ type: 'assistant', cwd, timestamp: ts(), message: { id: `msg_${tid}`, role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: tid, name, input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })
    recs.push({ type: 'user', cwd, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'r', is_error: err }] } })
  }
  const tool = bash ? 'Bash' : 'Read'
  for (let i = 0; i < retries; i++) call(tool, true)
  call(tool, false)
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), recs.map(r => JSON.stringify(r)).join('\n') + '\n')
  return id
}

const day = (d, h = 12) => `2026-${d}T${String(h).padStart(2, '0')}:00:00Z`

test('before/after medians over one project; other projects in the same root are excluded, a same-suffix one too', () => {
  const { root } = world()
  ;[5, 4, 6, 4].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
  ;[1, 0, 2, 1].forEach((r, i) => session(root, '/w/proj', day(`10-0${i + 2}`), r))
  ;[9, 9, 9, 9].forEach((r, i) => session(root, '/w/other', day(`10-0${i + 2}`), r))
  ;[9, 9].forEach((r, i) => session(root, '/w/other', day(`09-2${i + 1}`), r))
  // `my-proj`'s dir name ends in `-proj` too, so only the cwd basename tells it apart.
  ;[9, 9].forEach((r, i) => session(root, '/w/my-proj', day(`10-0${i + 2}`, 6), r))
  const c = compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'errorSignals.retries' })
  assert.equal(c.before.n, 4)
  assert.equal(c.before.median, 4.5)
  assert.equal(c.after.n, 4)
  assert.equal(c.after.median, 1)
  assert.deepEqual(c.after.values.map(v => v.value), [1, 0, 2, 1])
  assert.deepEqual(c.after.values.map(v => v.date), ['2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05'])
})

test('a session where the path resolves to nothing is missing, not 0, and stays out of the median', () => {
  const { root } = world()
  ;[2, 2, 2].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
  session(root, '/w/proj', day('10-02'), 3)
  const none = session(root, '/w/proj', day('10-03'), 0, { bash: false })
  session(root, '/w/proj', day('10-04'), 5)
  const c = compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'byTool.Bash.count' })
  // count = retries + 1 calls: 4 and 6; a 0 counted in would drag the median to 4.
  assert.equal(c.after.n, 2)
  assert.equal(c.after.median, 5)
  assert.deepEqual(c.after.missing, [{ session: none, date: '2026-10-03' }])
})

test('twelve after-sessions: after takes the oldest ten, before the ten immediately preceding', () => {
  const { root } = world()
  for (let i = 0; i < 12; i++) session(root, '/w/proj', day(`09-${String(i + 1).padStart(2, '0')}`), 1)
  for (let i = 0; i < 12; i++) session(root, '/w/proj', day(`10-${String(i + 2).padStart(2, '0')}`), 0)
  const c = compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'errorSignals.retries' })
  assert.equal(c.after.n, 10)
  assert.equal(c.after.values[0].date, '2026-10-02')
  assert.equal(c.after.values[9].date, '2026-10-11')
  assert.equal(c.before.n, 10)
  assert.equal(c.before.values[0].date, '2026-09-03')
  assert.equal(c.before.values[9].date, '2026-09-12')
})

test('under the cap, before takes as many sessions as after has, and never fewer than three', () => {
  // The nearest three (1, 2, 3) read unlike the five older ones (9), so a before side that reaches back too far moves the median.
  const beside = (afterCount) => {
    const { root } = world()
    ;[9, 9, 9, 9, 9, 1, 2, 3].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
    for (let i = 0; i < afterCount; i++) session(root, '/w/proj', day(`10-0${i + 2}`), 0)
    return compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'errorSignals.retries' })
  }
  const two = beside(2)
  assert.equal(two.after.n, 2)
  assert.equal(two.before.n, 3)
  assert.deepEqual(two.before.values.map(v => [v.date, v.value]), [['2026-09-26', 1], ['2026-09-27', 2], ['2026-09-28', 3]])
  assert.equal(two.before.median, 2)
  const five = beside(5)
  assert.equal(five.after.n, 5)
  assert.equal(five.before.n, 5)
  assert.deepEqual(five.before.values.map(v => v.value), [9, 9, 1, 2, 3])
  assert.equal(five.before.median, 3)
})

test('a session starting on the since date itself counts as before, the next midnight as after', () => {
  const { root } = world()
  const onDay = session(root, '/w/proj', day('10-01', 23), 7)
  const midnight = session(root, '/w/proj', '2026-10-02T00:00:00Z', 1)
  const c = compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'errorSignals.retries' })
  assert.deepEqual(c.before.values.map(v => v.session), [onDay])
  assert.deepEqual(c.after.values.map(v => v.session), [midnight])
})

/** Three before-sessions with 2 retries each, then whatever `add(root)` writes; the comparison over `errorSignals.retries`. */
function compared(add, project = 'proj') {
  const { root } = world()
  for (let i = 0; i < 3; i++) session(root, `/w/${project}`, day(`09-2${i + 1}`), 2)
  const added = add(root)
  return { added, c: compareSessions({ root, project, since: '2026-10-01', fieldPath: 'errorSignals.retries' }) }
}

for (const [size, chars] of [['100,000-character', 100_000], ['3 MB', 3 * 1024 * 1024]]) {
  test(`a session with a ${size} first prompt is placed on its side of the date, not dropped (#869)`, () => {
    const { added, c } = compared(root => session(root, '/w/proj', day('10-02'), 1, { first: 'x'.repeat(chars) }))
    assert.deepEqual(c.after.values, [{ session: added, date: '2026-10-02', value: 1 }])
    assert.equal(c.before.n, 3)
    assert.equal(c.unplaced, 0)
  })
}

test('a multi-byte character cut by the 64 KB read edge survives: the session is placed (#869)', () => {
  const EDGE = 64 * 1024
  const { c } = compared(root => {
    const dir = path.join(root, '-w-proj-')
    // The `é` that ends the cwd's basename starts on the chunk's last byte, so a chunk decoded on its own would misread the project.
    const line = (pad) => JSON.stringify({ type: 'user', timestamp: day('10-02'), message: { role: 'user', content: 'é'.repeat(1000) + 'x'.repeat(pad) }, cwd: '/w/projé' })
    const at = (s) => Buffer.from(s).lastIndexOf(Buffer.from('é'))
    const text = line(EDGE - 1 - at(line(0)))
    assert.equal(at(text), EDGE - 1)
    const id = 's-edge'
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), text + '\n')
    return id
  }, 'projé')
  assert.deepEqual(c.after.values.map(v => v.session), ['s-edge'])
  assert.equal(c.unplaced, 0)
})

test('a transcript with no cwd or no usable timestamp is left out and counted in unplaced (#869)', () => {
  const put = (root, id, rec) => fs.writeFileSync(path.join(root, '-w-proj', `${id}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' }, ...rec }) + '\n')
  const { c } = compared(root => { session(root, '/w/proj', day('10-02'), 1); put(root, 'nocwd', { timestamp: day('10-03') }) })
  assert.equal(c.unplaced, 1)
  assert.deepEqual([c.before.median, c.after.median], [2, 1])
  assert.equal(c.after.n, 1)
  assert.equal(compared(root => { put(root, 'nots', { cwd: '/w/proj' }); put(root, 'badts', { cwd: '/w/proj', timestamp: 'soon' }) }).c.unplaced, 2)
})

test('a transcript whose cwd names another project is not unplaced, with or without a timestamp (#869)', () => {
  const { c } = compared(root => {
    session(root, '/w/my-proj', day('10-02'), 9)
    fs.writeFileSync(path.join(root, '-w-my-proj', 'nots.jsonl'), JSON.stringify({ type: 'user', cwd: '/w/my-proj', message: { role: 'user', content: 'go' } }) + '\n')
  })
  assert.equal(c.unplaced, 0)
  assert.equal(c.after.n, 0)
})

test('when no session can be placed at all, the error says how many were left out (#869)', () => {
  const { root } = world()
  fs.mkdirSync(path.join(root, '-w-proj'))
  fs.writeFileSync(path.join(root, '-w-proj', 'nocwd.jsonl'), JSON.stringify({ timestamp: day('10-03') }) + '\n')
  assert.throws(() => compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'errorSignals.retries' }), /no main-session transcripts found for project proj \(1 .*could not be placed: no cwd or no timestamp\)/)
})

/* ------------------------------------------------ a session split over two folders (#943) */

const WT = '/w/proj/.claude/worktrees/x'
/** `perTurn.count` of a session is its retries + 1, one turn per call. */
const turnsOf = (root) => compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'perTurn.count' })

test('a session whose transcript is in two folders is on neither side and is listed in split', () => {
  const { root } = world()
  const id = session(root, '/w/proj', day('10-02'), 2)
  session(root, WT, day('10-03'), 39, { id })
  const whole = session(root, '/w/proj', day('10-04'), 4)
  const c = turnsOf(root)
  assert.deepEqual(c.after.values, [{ session: whole, date: '2026-10-04', value: 5 }])
  assert.deepEqual([c.after.n, c.after.median, c.after.missing, c.unplaced], [1, 5, [], 0])
  assert.deepEqual(c.split, [{ session: id, date: '2026-10-02' }])
})

test('split carries the start of the earliest copy, also when that is the worktree\'s', () => {
  const { root } = world()
  const id = session(root, '/w/proj', day('10-02'), 2)
  session(root, WT, day('09-28'), 39, { id })
  session(root, '/w/proj', day('10-04'), 4)
  const c = turnsOf(root)
  assert.deepEqual([c.before.n, c.after.n], [0, 1])
  assert.deepEqual(c.split, [{ session: id, date: '2026-09-28' }])
})

test('a split session is left out before the cap: the ten whole sessions fill the side', () => {
  const { root } = world()
  const id = session(root, '/w/proj', day('10-02'), 2)
  session(root, WT, day('10-03'), 39, { id })
  const whole = Array.from({ length: 10 }, (_, i) => session(root, '/w/proj', day(`10-${String(i + 4).padStart(2, '0')}`), 1))
  const c = turnsOf(root)
  assert.deepEqual(c.after.values.map(v => v.session), whole)
  assert.deepEqual(c.split.map(s => s.session), [id])
})

test('two project folders that both hold a copy list the session once', () => {
  const { root } = world()
  const id = session(root, '/w/proj', day('10-02'), 2)
  session(root, '/v/proj', day('10-03'), 3, { id })
  session(root, '/w/proj', day('10-04'), 4)
  assert.deepEqual(turnsOf(root).split, [{ session: id, date: '2026-10-02' }])
})

test('a session only in a worktree\'s folder, and one split over another project\'s folders, are not in split', () => {
  const { root } = world()
  session(root, WT, day('10-02'), 9)
  const other = session(root, '/w/other', day('10-02'), 2)
  session(root, '/w/other/.claude/worktrees/x', day('10-03'), 2, { id: other })
  // Its folder name ends in `-proj` too, so only the cwd says it is another project's.
  const mine = session(root, '/w/my-proj', day('10-02'), 2)
  session(root, '/w/my-proj/.claude/worktrees/x', day('10-03'), 2, { id: mine })
  const whole = session(root, '/w/proj', day('10-04'), 4)
  const c = turnsOf(root)
  assert.deepEqual(c.after.values.map(v => v.session), [whole])
  assert.deepEqual(c.split, [])
})

test('when every session is split, the error says how many were left out', () => {
  const { root } = world()
  const id = session(root, '/w/proj', day('10-02'), 2)
  session(root, WT, day('10-03'), 3, { id })
  assert.throws(() => turnsOf(root), /no main-session transcripts found for project proj \(1 split over two folders\)/)
  fs.writeFileSync(path.join(root, '-w-proj', 'nocwd.jsonl'), JSON.stringify({ timestamp: day('10-03') }) + '\n')
  assert.throws(() => turnsOf(root), /\(1 in its folders could not be placed: no cwd or no timestamp; 1 split over two folders\)/)
})

// resolveField's three array arms: a numeric index, the byTool element whose `tool` matches, and the bySubagent element whose `type` matches.
test('resolveField: a numeric segment indexes an array, and an index out of range is missing', () => {
  assert.equal(resolveField({ list: [{ v: 1 }, { v: 7 }] }, 'list.1.v'), 7)
  assert.equal(resolveField({ list: [{ v: 1 }] }, 'list.5.v'), null)
})

test('resolveField: a bySubagent segment picks the element by type, and a type the session never ran is missing', () => {
  const a = { bySubagent: [{ type: 'Explore', tokens: 1200 }, { type: 'Plan', tokens: 300 }] }
  assert.equal(resolveField(a, 'bySubagent.Explore.tokens'), 1200)
  assert.equal(resolveField(a, 'bySubagent.Missing.tokens'), null)
  assert.equal(resolveField(a, 'bySubagent.Explore.type'), null, 'a path ending on a string is not a number')
})

test('resolveField: a byTool segment picks the element by tool', () => {
  assert.equal(resolveField({ byTool: [{ tool: 'Bash', count: 3 }] }, 'byTool.Bash.count'), 3)
})

test('resolveField: a NaN or Infinity leaf is missing', () => {
  assert.equal(resolveField({ x: NaN }, 'x'), null)
  assert.equal(resolveField({ x: Infinity }, 'x'), null)
})

/** A main-session transcript for `cwd` at `iso` whose one call is a synchronous Explore subagent that reports `tokens` total tokens. */
function exploreSession(root, cwd, iso, tokens) {
  const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  const id = `s${String(seq++).padStart(4, '0')}`
  const t0 = Date.parse(iso)
  const ts = (k) => new Date(t0 + 1000 * k).toISOString()
  const recs = [
    { type: 'user', cwd, timestamp: ts(0), message: { role: 'user', content: 'go' } },
    { type: 'assistant', cwd, timestamp: ts(1), message: { id: `msg_${id}`, role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: `t_${id}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'look' } }], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'user', cwd, timestamp: ts(2), toolUseResult: { status: 'completed', agentId: `a_${id}`, totalTokens: tokens }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t_${id}`, content: 'done' }] } }
  ]
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), recs.map(r => JSON.stringify(r)).join('\n') + '\n')
  return id
}

test('compareSessions: bySubagent.Explore.tokens resolves on the side whose sessions ran an Explore subagent', () => {
  const { root } = world()
  ;[1, 1, 1].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
  exploreSession(root, '/w/proj', day('10-02'), 1200)
  exploreSession(root, '/w/proj', day('10-03'), 1800)
  const c = compareSessions({ root, project: 'proj', since: '2026-10-01', fieldPath: 'bySubagent.Explore.tokens' })
  assert.ok(c.after.n > 0, 'the Explore sessions resolve the path')
  assert.deepEqual(c.after.values.map(v => v.value), [1200, 1800])
  assert.equal(c.before.n, 0, 'sessions with no subagent are missing, not 0')
})

const cli = (home, args) => {
  const env = { ...process.env, HOME: home }
  delete env.CLAUDE_CONFIG_DIR
  return spawnSync(process.execPath, [KAIZEN, '--compare', ...args], { encoding: 'utf8', env })
}

test('CLI: prints the comparison as JSON', () => {
  const { home, root } = world()
  ;[1, 1, 1].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
  const r = cli(home, ['proj', '2026-10-01', 'errorSignals.retries'])
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.field, 'errorSignals.retries')
  assert.equal(out.before.n, 3)
  assert.equal(out.after.n, 0)
})

test('CLI: a field path that resolves in no session exits non-zero and names the path', () => {
  const { home, root } = world()
  ;[1, 1, 1].forEach((r, i) => session(root, '/w/proj', day(`09-2${i + 1}`), r))
  const r = cli(home, ['proj', '2026-10-01', 'errorSignals.nope'])
  assert.notEqual(r.status, 0)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /errorSignals\.nope/)
})

test('CLI: a bad date or missing arguments is a usage error with nothing on stdout', () => {
  const { home } = world()
  for (const args of [['proj', '2026-13-45', 'errorSignals.retries'], ['proj', '10/01/2026', 'errorSignals.retries'], ['proj', '2026-10-01'], []]) {
    const r = cli(home, args)
    assert.notEqual(r.status, 0, args.join(' '))
    assert.equal(r.stdout, '', args.join(' '))
    assert.ok(r.stderr.length > 0, args.join(' '))
  }
})
