// Tests for `kaizen.mjs --latest` and the CLI's session selection: which transcript `resolveLatest` picks for a cwd, how much of a file
// it reads to decide (#1005), and the path guard, session-id and usage errors the CLI prints. Each world is a synthetic projects root;
// the CLI cases spawn the file with HOME pointed at that root's parent and CLAUDE_CONFIG_DIR cleared, since the projects root is claudeHome()'s
// (plugin/lib/paths.mjs: the variable when set, else $HOME/.claude). The same unit cases run against
// the repo-side twin in test/analytics/session-latest.test.ts.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HEAD_CHUNK_BYTES as W } from '../../../lib/transcript-head.mjs'
import { resolveLatest } from '../kaizen.mjs'

const KAIZEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../kaizen.mjs')

const dirs = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-latest-'))
  dirs.push(home)
  const root = path.join(home, '.claude', 'projects')
  fs.mkdirSync(root, { recursive: true })
  return { home, root }
}

let seq = 0
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000

/** Write `records` as one transcript under the project dir for `dirCwd`, with mtime T0 + `age` seconds. Returns its id and path. */
function transcript(root, dirCwd, records, age, { raw } = {}) {
  const dir = path.join(root, dirCwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  const id = `s${String(seq++).padStart(4, '0')}`
  const file = path.join(dir, `${id}.jsonl`)
  fs.writeFileSync(file, raw ?? records.map(r => JSON.stringify(r)).join('\n') + '\n')
  fs.utimesSync(file, T0 + age, T0 + age)
  return { id, file }
}

const rec = (cwd, extra = {}) => ({ type: 'user', ...(cwd === undefined ? {} : { cwd }), timestamp: '2026-11-01T00:00:00Z', message: { role: 'user', content: 'go' }, ...extra })
/** A first record with no `cwd` key whose serialised line is exactly `bytes` long. */
function padding(bytes) {
  const base = { type: 'user', timestamp: '2026-11-01T00:00:00Z', message: { role: 'user', content: '' } }
  const overhead = JSON.stringify(base).length
  return { ...base, message: { role: 'user', content: 'x'.repeat(bytes - overhead) } }
}
const normal = (root, cwd, age) => transcript(root, cwd, [rec(cwd), rec(cwd)], age)

test('1. an older match behind newer foreign sessions', () => {
  const { root } = world()
  for (let i = 0; i < 3; i++) normal(root, '/w/a', 100 + i)
  const b = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
})

test('2. the newest of several transcripts in the same cwd', () => {
  const { root } = world()
  normal(root, '/w/b', 0)
  const bNew = normal(root, '/w/b', 60)
  const r = resolveLatest({ root, cwd: '/w/b' })
  assert.equal(r.match.id, bNew.id)
})

test('3. a trailing slash on either side still matches; / matches only /', () => {
  let { root } = world()
  let t = transcript(root, '/x/proj', [rec('/x/proj/')], 0)
  assert.equal(resolveLatest({ root, cwd: '/x/proj' }).match?.id, t.id)
  ;({ root } = world())
  t = transcript(root, '/x/proj', [rec('/x/proj')], 0)
  assert.equal(resolveLatest({ root, cwd: '/x/proj/' }).match?.id, t.id)
  ;({ root } = world())
  t = transcript(root, '/', [rec('/')], 0)
  assert.equal(resolveLatest({ root, cwd: '/' }).match?.id, t.id)
  assert.equal(resolveLatest({ root, cwd: '/x' }).match, null)
  ;({ root } = world())
  transcript(root, '/x', [rec('/x/')], 0)
  assert.equal(resolveLatest({ root, cwd: '/' }).match, null)
})

test('4. no match', () => {
  const { root } = world()
  for (let i = 0; i < 5; i++) normal(root, `/w/other${i}`, i)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: null })
})

test('5. the first cwd decides, not any later one', () => {
  let { root } = world()
  transcript(root, '/w/a', [rec('/w/a'), rec('/w/b')], 100)
  const older = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: older.file, id: older.id } })
  ;({ root } = world())
  transcript(root, '/w/a', [rec('/w/a'), rec('/w/b')], 100)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: null })
})

test('6. the first cwd sits past the first chunk', () => {
  const { root } = world()
  const t = transcript(root, '/w/b', [padding(W + 5000), rec('/w/b')], 0)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: t.file, id: t.id } })
})

test('7. the cwd record straddles the chunk edge', () => {
  const { root } = world()
  const pad = padding(W - 100 - 1) // its newline makes the cwd record start at byte W - 100
  const cwdRec = rec('/w/b', { message: { role: 'user', content: 'y'.repeat(300) } })
  const t = transcript(root, '/w/b', [pad, cwdRec], 0)
  const text = fs.readFileSync(t.file, 'utf8')
  assert.equal(text.indexOf('{"type":"user","cwd"'), W - 100)
  assert.ok(W - 100 + JSON.stringify(cwdRec).length > W)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: t.file, id: t.id } })
})

test('8. a foreign file whose cwd sits past the first chunk does not match', () => {
  const { root } = world()
  transcript(root, '/w/a', [padding(W + 5000), rec('/w/a')], 100)
  const b = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
})

test('9. a file with no cwd anywhere is passed over, smaller than a chunk or bigger', () => {
  let { root } = world()
  transcript(root, '/w/none', [rec(undefined), rec(undefined)], 100)
  let b = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
  ;({ root } = world())
  transcript(root, '/w/none', [padding(W + 5000), rec(undefined)], 100)
  b = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
  ;({ root } = world())
  transcript(root, '/w/none', [rec(undefined), rec(undefined)], 100)
  transcript(root, '/w/none2', [padding(W + 5000), rec(undefined)], 90)
  b = normal(root, '/w/b', 10)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
})

test('10. empty and unreadable files are skipped without throwing', () => {
  const { root } = world()
  transcript(root, '/w/b', [], 100, { raw: '' })
  const locked = process.getuid?.() === 0 ? null : transcript(root, '/w/b', [rec('/w/b')], 90)
  if (locked) fs.chmodSync(locked.file, 0o000)
  const b = normal(root, '/w/b', 10)
  try {
    assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: b.file, id: b.id } })
  } finally {
    if (locked) fs.chmodSync(locked.file, 0o644)
  }
})

test('11. an empty or missing root', () => {
  const { root } = world()
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: null })
  assert.deepEqual(resolveLatest({ root: path.join(root, 'nope'), cwd: '/w/b' }), { match: null })
})

/** What `fn` read: the bytes `fs.readSync` returned, and how often it called `fs.readFileSync`. */
function reads(fn) {
  const { readSync, readFileSync } = fs
  const seen = { bytes: 0, wholeFiles: 0 }
  fs.readSync = (...args) => { const n = readSync(...args); seen.bytes += n; return n }
  fs.readFileSync = (...args) => { seen.wholeFiles++; return readFileSync(...args) }
  try { return { result: fn(), ...seen } } finally { Object.assign(fs, { readSync, readFileSync }) }
}
/** 2 MB of records after the head, so a read that does not stop there shows. */
const bulk = (extra) => Array.from({ length: 40 }, () => ({ type: 'user', message: { role: 'user', content: 'z'.repeat(55_000) }, ...extra }))

test('12. a first record longer than a chunk: the read stops at the cwd and opens no subagent transcript (#1005)', () => {
  const { root } = world()
  const t = transcript(root, '/w/b', [padding(70_000), rec('/w/b'), ...bulk({ cwd: '/w/b' })], 0)
  assert.ok(fs.statSync(t.file).size > 70_000 + 2 * 1024 * 1024)
  const sub = path.join(path.dirname(t.file), t.id, 'subagents')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), JSON.stringify(rec('/w/b', { isSidechain: true })) + '\n')
  const r = reads(() => resolveLatest({ root, cwd: '/w/b' }))
  assert.deepEqual(r.result, { match: { file: t.file, id: t.id } })
  assert.equal(r.wholeFiles, 0)
  assert.ok(r.bytes > 0 && r.bytes <= 3 * 65_536, `${r.bytes} bytes read`)
})

test('13. an empty cwd is not an answer: the next record that has one decides (#1005)', () => {
  const { root } = world()
  const t = transcript(root, '/w/b', [rec(''), rec('/w/b')], 0)
  assert.deepEqual(resolveLatest({ root, cwd: '/w/b' }), { match: { file: t.file, id: t.id } })
})

test('14. a file with a cwd and no timestamp anywhere is not read past the chunk that holds the cwd (#1005)', () => {
  const { root } = world()
  const t = transcript(root, '/w/b', [{ ...rec('/w/b'), timestamp: undefined }, ...bulk()], 0)
  assert.ok(!fs.readFileSync(t.file, 'utf8').includes('timestamp'))
  const r = reads(() => resolveLatest({ root, cwd: '/w/b' }))
  assert.equal(r.result.match?.id, t.id)
  assert.equal(r.wholeFiles, 0)
  assert.ok(r.bytes > 0 && r.bytes <= 65_536, `${r.bytes} bytes read`)
})

/* ------------------------------------------------ CLI, spawned */

function run(home, args, cwd = home, configDir) {
  const env = { ...process.env, HOME: home }
  delete env.CLAUDE_CONFIG_DIR
  if (configDir !== undefined) env.CLAUDE_CONFIG_DIR = configDir
  const r = spawnSync(process.execPath, [KAIZEN, ...args], { cwd, env, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

/** A world with one real project dir (realpath'd, since macOS tmpdir is /var → /private/var) and one transcript recorded there. */
function cliWorld() {
  const { home, root } = world()
  const proj = path.join(home, 'work', 'proj-b')
  fs.mkdirSync(proj, { recursive: true })
  const cwd = fs.realpathSync(proj)
  const t = normal(root, cwd, 10)
  normal(root, '/w/elsewhere', 100)
  return { home, root, cwd, t }
}

test('15. --latest from the project dir prints that session', () => {
  const { home, cwd, t } = cliWorld()
  const r = run(home, ['--latest'], cwd)
  assert.equal(r.code, 0, r.err)
  const a = JSON.parse(r.out)
  assert.equal(a.cwd, cwd)
  assert.equal(a.id, t.id)
  assert.match(r.err, new RegExp(`\\[kaizen\\] --latest resolved to session ${t.id}`))
})

test('16. --latest from a dir with no transcripts exits 1', () => {
  const { home } = cliWorld()
  const empty = path.join(home, 'work', 'empty')
  fs.mkdirSync(empty, { recursive: true })
  const real = fs.realpathSync(empty)
  const r = run(home, ['--latest'], real)
  assert.equal(r.code, 1)
  assert.equal(r.err.trim(), `no transcript found for cwd ${real}`)
})

test('17. the path guard', () => {
  const { home, t } = cliWorld()
  for (const p of [`${home}/../x.jsonl`, `${home}/x.json`]) {
    const r = run(home, [p])
    assert.equal(r.code, 1, p)
    assert.equal(r.err.trim(), 'path must be an absolute .jsonl file')
  }
  const missing = `${home}/missing.jsonl`
  const r = run(home, [missing])
  assert.equal(r.code, 1)
  assert.equal(r.err.trim(), `could not read transcript: ${missing}`)
  const ok = run(home, [t.file])
  assert.equal(ok.code, 0, ok.err)
  assert.equal(JSON.parse(ok.out).file, t.file)
})

test('18. the session id', () => {
  const { home, t } = cliWorld()
  for (const bad of ['bad/id', 'a b']) {
    const r = run(home, [bad])
    assert.equal(r.code, 1, bad)
    assert.equal(r.err.trim(), 'invalid session id')
  }
  const absent = run(home, ['nope'])
  assert.equal(absent.code, 1)
  assert.equal(absent.err.trim(), 'session not found: nope')
  const ok = run(home, [t.id])
  assert.equal(ok.code, 0, ok.err)
  assert.equal(JSON.parse(ok.out).id, t.id)
})

test('19. no argument prints the usage', () => {
  const { home } = cliWorld()
  const r = run(home, [])
  assert.equal(r.code, 1)
  assert.ok(r.err.startsWith('usage: node kaizen.mjs'), r.err)
})

test('20. CLAUDE_CONFIG_DIR is the Claude root: an empty one finds nothing, one holding the projects dir finds the session (#617)', () => {
  const { home, cwd, t } = cliWorld()
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-cfg-'))
  dirs.push(empty)
  const none = run(home, ['--latest'], cwd, empty)
  assert.equal(none.code, 1)
  assert.equal(none.err.trim(), `no transcript found for cwd ${cwd}`)
  // The same transcripts, moved under a custom root with HOME pointing nowhere useful: found through the variable alone.
  const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-cfg-'))
  dirs.push(custom)
  fs.renameSync(path.join(home, '.claude', 'projects'), path.join(custom, 'projects'))
  const found = run(home, ['--latest'], cwd, custom)
  assert.equal(found.code, 0, found.err)
  assert.equal(JSON.parse(found.out).id, t.id)
  const blank = run(home, ['--latest'], cwd, '   ')
  assert.equal(blank.code, 1, 'a whitespace-only value counts as unset, so $HOME/.claude (now empty) is read')
})

test('21. an id split across two project dirs resolves to the newer half, whichever dir readdir lists first (#635)', () => {
  // A worktree session can leave `<id>.jsonl` under two project dirs; the server (`newestPerId`, server/lib/scan.ts) and `pnpm session-analytics`
  // both read the newer one. Both orderings run, so the case cannot pass on readdir order alone.
  for (const newerDir of ['/w/a', '/w/z']) {
    const { home, root } = world()
    const id = 'split-session'
    const halves = {}
    for (const [dirCwd, age] of [['/w/a', newerDir === '/w/a' ? 50 : 10], ['/w/z', newerDir === '/w/z' ? 50 : 10]]) {
      const dir = path.join(root, dirCwd.replace(/[^A-Za-z0-9]/g, '-'))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${id}.jsonl`)
      fs.writeFileSync(file, [rec(dirCwd, { message: { role: 'user', content: `half in ${dirCwd}` } }), rec(dirCwd)].map(r => JSON.stringify(r)).join('\n') + '\n')
      fs.utimesSync(file, T0 + age, T0 + age)
      halves[dirCwd] = file
    }
    const r = run(home, [id])
    assert.equal(r.code, 0, r.err)
    const out = JSON.parse(r.out)
    assert.equal(out.id, id)
    assert.equal(out.file, halves[newerDir], `newer half is ${newerDir}`)
  }
})
