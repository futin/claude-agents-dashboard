// Tests for the `stage-scan` subcommand (design.md §4 phase 1, §8): `add -A` followed by a
// secret/junk guard over the staged set, restoring the index untouched whenever the guard trips.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { conflictIn, MARKER_CONFLICTS, world } from './world.mjs'
import { gitRaw, GitError, scanStaged } from '../tools/git-sync.mjs'

// Resolved once, the same way world.mjs resolves the real git binary, so the wrapper below can
// proxy through to it for every call it isn't deliberately failing.
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()

// Installs a `git` on PATH, ahead of the world's own sandboxed one, that proxies straight through to the real binary except where told not to
// (fixture-only; nothing in the engine itself is stubbed or bypassed). `failOn` fails any call whose argv holds that exact word, `killParentOn`
// SIGKILLs the engine that made the call, and every call's argv is logged first. `peer` is a git argv another session runs, on the real index, once: during
// the first content read. `calls()` reads that log; `PATH` goes to `w.cli`'s `extraEnv`.
function wrapGit(w, { failOn = null, killParentOn = null, peer = null } = {}) {
  const dir = fs.mkdtempSync(path.join(w.root, 'wrapped-git-'))
  const log = path.join(dir, 'calls.jsonl')
  const script = [
    `#!${process.execPath}`,
    `const { spawnSync } = require('child_process')`,
    `const argv = process.argv.slice(2)`,
    `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n')`,
    `if (argv.includes(${JSON.stringify(failOn)})) {`,
    `  process.stderr.write('simulated git failure\\n')`,
    `  process.exit(1)`,
    `}`,
    `if (argv.includes(${JSON.stringify(killParentOn)})) {`,
    `  process.kill(process.ppid, 'SIGKILL')`,
    `  process.exit(1)`,
    `}`,
    `const peer = ${JSON.stringify(peer)}`,
    `const peerRan = ${JSON.stringify(path.join(dir, 'peer-ran'))}`,
    `if (peer && argv.includes('-U0') && !require('fs').existsSync(peerRan)) {`,
    `  const { GIT_INDEX_FILE, ...env } = process.env`,
    `  const ran = spawnSync(${JSON.stringify(REAL_GIT)}, ['-C', ${JSON.stringify(w.a)}, ...peer], { env })`,
    `  require('fs').writeFileSync(peerRan, String(ran.status))`,
    `}`,
    `const result = spawnSync(${JSON.stringify(REAL_GIT)}, argv, { stdio: 'inherit' })`,
    `process.exit(result.status ?? 1)`,
    '',
  ].join('\n')
  const file = path.join(dir, 'git')
  fs.writeFileSync(file, script, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  const peerStatus = () => fs.readFileSync(path.join(dir, 'peer-ran'), 'utf8')
  return { PATH: `${dir}:${w.env.PATH}`, calls, peerStatus }
}

// `-U0` is what tells the scan's content reads from its other diffs.
const contentReads = (wrapped) => wrapped.calls().filter((argv) => argv.includes('-U0'))
const indexBytes = (w) => fs.readFileSync(path.join(w.a, '.git', 'index')).toString('base64')
const strayIndexFiles = (w) => fs.readdirSync(path.join(w.a, '.git')).filter((n) => n.startsWith('index') && n !== 'index')
// Built at runtime (R10), as every planted token in this file is.
const AWS_TOKEN = 'AK' + 'IA' + '1234ABCD1234ABCD'

test('T3.1 stages everything and reports names, stat, clean:false', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'README.md', content: 'orig\n', msg: 'add readme' })
  fs.writeFileSync(path.join(w.a, 'README.md'), 'updated\n')
  fs.mkdirSync(path.join(w.a, 'src'), { recursive: true })
  fs.writeFileSync(path.join(w.a, 'src', 'a.js'), 'export const a = 1\n')

  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.status, 0)
  assert.equal(result.json.ok, true)
  assert.deepEqual(result.json.staged, ['README.md', 'src/a.js'])
  assert.equal(result.json.clean, false)

  const cached = w.git(w.a, 'diff', '--cached', '--name-only').split('\n').filter(Boolean).sort()
  assert.deepEqual(cached, ['README.md', 'src/a.js'])
  assert.match(result.json.stat, /README\.md/)
  assert.match(result.json.stat, /a\.js/)
})

test('T3.2 secret-shaped paths: .env, a nested .env.local, .env.example alone is fine', (t) => {
  const dotEnv = world(t)
  fs.writeFileSync(path.join(dotEnv.a, '.env'), 'X=1\n')
  const dotEnvResult = dotEnv.cli(dotEnv.a, ['stage-scan'])
  assert.equal(dotEnvResult.json.ok, false)
  assert.equal(dotEnvResult.json.stop, 'secret-or-junk-staged')
  assert.deepEqual(dotEnvResult.json.detail.hits, [{ path: '.env', reason: 'secret-path' }])

  const nested = world(t)
  fs.mkdirSync(path.join(nested.a, 'config'), { recursive: true })
  fs.writeFileSync(path.join(nested.a, 'config', '.env.local'), 'X=1\n')
  const nestedResult = nested.cli(nested.a, ['stage-scan'])
  assert.equal(nestedResult.json.ok, false)
  assert.deepEqual(nestedResult.json.detail.hits, [{ path: 'config/.env.local', reason: 'secret-path' }])

  const example = world(t)
  fs.writeFileSync(path.join(example.a, '.env.example'), 'X=1\n')
  const exampleResult = example.cli(example.a, ['stage-scan'])
  assert.equal(exampleResult.json.ok, true)
  assert.deepEqual(exampleResult.json.staged, ['.env.example'])
})

// R10: planted tokens are built at runtime, split across the concatenation boundary a plain
// string search would key on, so no literal secret-shaped token ever sits whole in this source.
test('T3.3 secret-shaped content, one hit per pattern, planted token never reaches stdout', (t) => {
  const privateKeyLine = '-----BEGIN' + ' RSA PRIVATE KEY-----'
  const pemWorld = world(t)
  fs.writeFileSync(path.join(pemWorld.a, 'key.txt'), `${privateKeyLine}\nMIIBogIBAAKCAQ==\n`)
  const pemResult = pemWorld.cli(pemWorld.a, ['stage-scan'])
  assert.equal(pemResult.json.ok, false)
  assert.deepEqual(pemResult.json.detail.hits, [{ path: 'key.txt', reason: 'secret-content:private-key' }])
  assert.ok(!pemResult.stdout.includes(privateKeyLine))

  const awsToken = 'AK' + 'IA' + '1234ABCD1234ABCD'
  const awsWorld = world(t)
  fs.writeFileSync(path.join(awsWorld.a, 'notes.txt'), `key=${awsToken}\n`)
  const awsResult = awsWorld.cli(awsWorld.a, ['stage-scan'])
  assert.equal(awsResult.json.ok, false)
  assert.deepEqual(awsResult.json.detail.hits, [{ path: 'notes.txt', reason: 'secret-content:aws' }])
  assert.ok(!awsResult.stdout.includes(awsToken))

  const ghToken = 'gh' + 'p_' + 'a'.repeat(36)
  const ghWorld = world(t)
  fs.writeFileSync(path.join(ghWorld.a, 'notes.txt'), `token=${ghToken}\n`)
  const ghResult = ghWorld.cli(ghWorld.a, ['stage-scan'])
  assert.equal(ghResult.json.ok, false)
  assert.deepEqual(ghResult.json.detail.hits, [{ path: 'notes.txt', reason: 'secret-content:github' }])
  assert.ok(!ghResult.stdout.includes(ghToken))

  const anthToken = 'sk-' + 'ant-' + 'a'.repeat(24)
  const anthWorld = world(t)
  fs.writeFileSync(path.join(anthWorld.a, 'notes.txt'), `token=${anthToken}\n`)
  const anthResult = anthWorld.cli(anthWorld.a, ['stage-scan'])
  assert.equal(anthResult.json.ok, false)
  assert.deepEqual(anthResult.json.detail.hits, [{ path: 'notes.txt', reason: 'secret-content:anthropic' }])
  assert.ok(!anthResult.stdout.includes(anthToken))
})

test('T3.4 junk paths and the too-large blob-size threshold', (t) => {
  // The seed world's committed .gitignore excludes node_modules/; removing it is what makes this
  // world "no .gitignore" the way the brief means it, so add -A actually stages the junk path.
  const junkPath = world(t)
  fs.rmSync(path.join(junkPath.a, '.gitignore'))
  fs.mkdirSync(path.join(junkPath.a, 'node_modules', 'x'), { recursive: true })
  fs.writeFileSync(path.join(junkPath.a, 'node_modules', 'x', 'index.js'), 'module.exports = {}\n')
  const junkPathResult = junkPath.cli(junkPath.a, ['stage-scan'])
  assert.equal(junkPathResult.json.ok, false)
  assert.deepEqual(junkPathResult.json.detail.hits, [{ path: 'node_modules/', reason: 'junk-path', files: 1 }])

  const dsStore = world(t)
  fs.writeFileSync(path.join(dsStore.a, '.DS_Store'), 'binarylike\n')
  const dsStoreResult = dsStore.cli(dsStore.a, ['stage-scan'])
  assert.equal(dsStoreResult.json.ok, false)
  assert.deepEqual(dsStoreResult.json.detail.hits, [{ path: '.DS_Store', reason: 'junk-path' }])

  const tooLarge = world(t)
  fs.writeFileSync(path.join(tooLarge.a, 'big.bin'), Buffer.alloc(10 * 1024 * 1024 + 1))
  const tooLargeResult = tooLarge.cli(tooLarge.a, ['stage-scan'])
  assert.equal(tooLargeResult.json.ok, false)
  assert.deepEqual(tooLargeResult.json.detail.hits, [{ path: 'big.bin', reason: 'too-large' }])

  const okSize = world(t)
  fs.writeFileSync(path.join(okSize.a, 'ok.bin'), Buffer.alloc(10 * 1024 * 1024))
  const okSizeResult = okSize.cli(okSize.a, ['stage-scan'])
  assert.equal(okSizeResult.json.ok, true)
  assert.deepEqual(okSizeResult.json.staged, ['ok.bin'])
})

test('T3.5 a hit leaves the index exactly as it was: staged-by-hand, unstaged-modified and untracked all survive untouched', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'a.txt', content: 'orig a\n', msg: 'add a' })
  w.commit(w.a, { file: 'b.txt', content: 'orig b\n', msg: 'add b' })

  fs.writeFileSync(path.join(w.a, 'a.txt'), 'staged a\n')
  w.git(w.a, 'add', 'a.txt')

  fs.writeFileSync(path.join(w.a, 'b.txt'), 'unstaged b\n')
  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')

  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'secret-or-junk-staged')

  assert.equal(w.git(w.a, 'diff', '--cached', '--name-only'), 'a.txt')

  const status = w.git(w.a, 'status', '--porcelain')
  assert.match(status, /^M {2}a\.txt$/m, `a.txt should stay staged exactly as before: ${status}`)
  assert.match(status, /^ M b\.txt$/m, `b.txt should stay modified-unstaged: ${status}`)
  assert.match(status, /^\?\? \.env$/m, `.env should stay untracked: ${status}`)
  assert.ok(fs.existsSync(path.join(w.a, '.env')))
  assert.deepEqual(strayIndexFiles(w), [])
})

test('T3.6 clean tree: ok, staged empty, clean:true', (t) => {
  const w = world(t)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true)
  assert.deepEqual(result.json.staged, [])
  assert.equal(result.json.clean, true)
  assert.equal(result.json.stat, '')
})

// Fix round 1, Critical: a hostile `diff.external` (or `GIT_EXTERNAL_DIFF`) must not be able to
// swallow the whole diff body and hide a secret from the content rules. `diff.noprefix` and a
// hostile `color.ui=always` are piled on the same world since none of the three should change the
// outcome (Review Focus 4's "hostile git config" concern).
test('T3.7 hostile diff.external (config and env var) cannot hide a secret from the content scan', (t) => {
  const ghToken = 'gh' + 'p_' + 'a'.repeat(36)

  const configWorld = world(t)
  const externalScript = path.join(configWorld.root, 'silent-diff.sh')
  fs.writeFileSync(externalScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.chmodSync(externalScript, 0o755)
  configWorld.git(configWorld.a, 'config', 'diff.external', externalScript)
  configWorld.git(configWorld.a, 'config', 'diff.noprefix', 'true')
  configWorld.git(configWorld.a, 'config', 'color.ui', 'always')
  fs.writeFileSync(path.join(configWorld.a, 'notes.txt'), `token=${ghToken}\n`)
  const configResult = configWorld.cli(configWorld.a, ['stage-scan'])
  assert.equal(configResult.json.ok, false)
  assert.deepEqual(configResult.json.detail.hits, [{ path: 'notes.txt', reason: 'secret-content:github' }])

  const envWorld = world(t)
  fs.writeFileSync(path.join(envWorld.a, 'notes.txt'), `token=${ghToken}\n`)
  const envResult = envWorld.cli(envWorld.a, ['stage-scan'], { GIT_EXTERNAL_DIFF: externalScript })
  assert.equal(envResult.json.ok, false)
  assert.deepEqual(envResult.json.detail.hits, [{ path: 'notes.txt', reason: 'secret-content:github' }])
})

// Fix round 1, Important: any git failure once `add -A` has run — not just a detected hit — must
// still leave the index alone and emit an ok:false envelope rather than crash. Forced with a PATH
// wrapper that fails only the one diff call that reads `broken.txt`'s content, so `add -A` and the
// listing of names and sizes all run for real first.
test('T3.8 a git failure mid-scan leaves the index alone and still emits an ok:false envelope', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'broken.txt'), 'hello world\n')

  const beforeHead = w.git(w.a, 'rev-parse', 'HEAD')
  const beforeStatus = w.git(w.a, 'status', '--porcelain')

  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapGit(w, { failOn: 'broken.txt' }).PATH })
  assert.equal(result.json.ok, false)
  assert.equal(result.json.cmd, 'stage-scan')
  assert.ok(result.json.stop, 'must emit a stop, not crash')

  assert.equal(w.git(w.a, 'rev-parse', 'HEAD'), beforeHead)
  assert.equal(w.git(w.a, 'diff', '--cached', '--name-only'), '')
  assert.equal(w.git(w.a, 'status', '--porcelain'), beforeStatus)
  assert.deepEqual(strayIndexFiles(w), [])
})

// Fix round 1, Minor: a filename with a space must not desync from its content match: a hit's path
// comes from the staged list, never from a parsed `+++ b/<path>` header.
test('T3.9 a filename with a space still matches its own planted content', (t) => {
  const w = world(t)
  const ghToken = 'gh' + 'p_' + 'a'.repeat(36)
  fs.writeFileSync(path.join(w.a, 'my notes.txt'), `token=${ghToken}\n`)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.deepEqual(result.json.detail.hits, [{ path: 'my notes.txt', reason: 'secret-content:github' }])
})

// R44 (R35 before it): a tree object carries no index flags, so a `write-tree`/`read-tree` round trip drops skip-worktree and assume-unchanged
// bits and loses intent-to-add entries outright. The scan runs on a copy of the index file, so a stop leaves every flag as it was, byte for byte.
function flaggedIndexWorld(t) {
  const w = world(t)
  w.commit(w.a, { file: 'sparse.txt', content: 'tracked sparse\n', msg: 'add sparse' })
  w.commit(w.a, { file: 'creds.conf', content: 'password=placeholder\n', msg: 'add creds' })
  w.git(w.a, 'update-index', '--skip-worktree', 'sparse.txt')
  w.git(w.a, 'update-index', '--assume-unchanged', 'creds.conf')
  fs.writeFileSync(path.join(w.a, 'creds.conf'), 'password=local-only\n')
  fs.writeFileSync(path.join(w.a, 'planned.txt'), 'not yet\n')
  w.git(w.a, 'add', '-N', 'planned.txt')
  return w
}

function indexSnapshot(w) {
  return {
    flags: w.git(w.a, 'ls-files', '-v'),
    stage: w.git(w.a, 'ls-files', '--stage'),
    bytes: fs.readFileSync(path.join(w.a, '.git', 'index')).toString('base64'),
  }
}

test('T3.10 a hit leaves skip-worktree, assume-unchanged and intent-to-add entries byte for byte (R44)', (t) => {
  const w = flaggedIndexWorld(t)
  const before = indexSnapshot(w)
  assert.match(before.flags, /^S sparse\.txt$/m, 'fixture: skip-worktree set')
  assert.match(before.flags, /^h creds\.conf$/m, 'fixture: assume-unchanged set')
  assert.match(before.stage, /\tplanned\.txt$/m, 'fixture: intent-to-add entry present')

  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.stop, 'secret-or-junk-staged')

  assert.deepEqual(indexSnapshot(w), before)
  assert.deepEqual(strayIndexFiles(w), [], 'no index copy left behind')
})

test('T3.11 a scan-failed stop keeps the index flags too (R44)', (t) => {
  const w = flaggedIndexWorld(t)
  const before = indexSnapshot(w)
  fs.writeFileSync(path.join(w.a, 'broken.txt'), 'hello world\n')

  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapGit(w, { failOn: 'broken.txt' }).PATH })
  assert.equal(result.json.stop, 'scan-failed')
  assert.deepEqual(indexSnapshot(w), before)
  assert.deepEqual(strayIndexFiles(w), [])
})

test('T3.12 GIT_INDEX_FILE is the index that is copied and, once clean, replaced (R44)', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'a.txt', content: 'a\n', msg: 'add a' })
  const alt = path.join(w.root, 'alt-index')
  fs.copyFileSync(path.join(w.a, '.git', 'index'), alt)
  const altEnv = { GIT_INDEX_FILE: alt }
  spawnSync('git', ['-C', w.a, 'update-index', '--assume-unchanged', 'a.txt'], { env: { ...w.env, ...altEnv } })
  const altBefore = fs.readFileSync(alt).toString('base64')
  const mainBefore = fs.readFileSync(path.join(w.a, '.git', 'index')).toString('base64')
  assert.notEqual(altBefore, mainBefore, 'fixture: the two indexes differ')

  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  const result = w.cli(w.a, ['stage-scan'], altEnv)
  assert.equal(result.json.stop, 'secret-or-junk-staged')
  assert.equal(fs.readFileSync(alt).toString('base64'), altBefore)
  assert.equal(fs.readFileSync(path.join(w.a, '.git', 'index')).toString('base64'), mainBefore)
  assert.deepEqual(fs.readdirSync(w.root).filter((n) => n.startsWith('alt-index') && n !== 'alt-index'), [])

  fs.renameSync(path.join(w.a, '.env'), path.join(w.a, 'plain.txt'))
  assert.equal(w.cli(w.a, ['stage-scan'], altEnv).json.ok, true)
  assert.notEqual(fs.readFileSync(alt).toString('base64'), altBefore)
  assert.equal(fs.readFileSync(path.join(w.a, '.git', 'index')).toString('base64'), mainBefore)
})

// #464: Node's spawnSync caps captured output at 1 MB by default and kills the child past it (ENOBUFS), which the scan used to report as
// `scan-failed`. A diff of many short lines is what crosses the cap here. A staged name list over
// 1 MB would fail through the same `git` helper; it is not tested on its own because it takes thousands of files to build.
test('T3.13 a staged text diff over 1 MB still scans clean', (t) => {
  const w = world(t)
  const lines = []
  for (let i = 0; lines.length * 32 < 2 * 1024 * 1024; i++) lines.push(`export const value${String(i).padStart(8, '0')} = ${i}\n`)
  fs.writeFileSync(path.join(w.a, 'big.js'), lines.join(''))
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, JSON.stringify(result.json))
  assert.deepEqual(result.json.staged, ['big.js'])
})

// #629: the key-file rules T3.2 leaves out. `id_rsa.pub` is refused on purpose — design.md §8 names the rule `id_rsa*`, and a public key
// sitting in the tree is rare enough that a stop the user overrides by hand costs less than a narrower prefix that a renamed private key could slip.
test('T3.14 key-file paths: .pem, .key, id_rsa, id_ed25519 and id_rsa.pub are refused; .env.sample alone is fine', (t) => {
  const keys = world(t)
  const names = ['x.pem', 'deploy.key', 'id_rsa', 'id_ed25519', 'id_rsa.pub']
  for (const name of names) fs.writeFileSync(path.join(keys.a, name), 'k\n')
  const keysResult = keys.cli(keys.a, ['stage-scan'])
  assert.equal(keysResult.json.ok, false)
  assert.equal(keysResult.json.stop, 'secret-or-junk-staged')
  assert.deepEqual(
    keysResult.json.detail.hits,
    [...names].sort().map((p) => ({ path: p, reason: 'secret-path' })),
  )

  const sample = world(t)
  fs.writeFileSync(path.join(sample.a, '.env.sample'), 'X=1\n')
  const sampleResult = sample.cli(sample.a, ['stage-scan'])
  assert.equal(sampleResult.json.ok, true, JSON.stringify(sampleResult.json))
  assert.deepEqual(sampleResult.json.staged, ['.env.sample'])
})

// #629: every alternative of the GitHub content rule, each at its minimum length — T3.3 plants only the classic `ghp_` one. Tokens are built at
// runtime for the reason T3.3 gives (R10).
test('T3.15 every GitHub token shape is refused: gho_, ghp_, ghr_, ghs_, ghu_ and fine-grained github_pat_', (t) => {
  const w = world(t)
  const tokens = {}
  for (const c of 'pousr') tokens[`gh-${c}.txt`] = 'gh' + c + '_' + 'a'.repeat(36)
  tokens['github-pat.txt'] = 'github' + '_pat_' + 'a'.repeat(22)
  for (const [file, token] of Object.entries(tokens)) fs.writeFileSync(path.join(w.a, file), `token=${token}\n`)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.deepEqual(
    result.json.detail.hits,
    Object.keys(tokens).sort().map((p) => ({ path: p, reason: 'secret-content:github' })),
  )
  for (const token of Object.values(tokens)) assert.ok(!result.stdout.includes(token))
})

// Every label a private-key header is written with, and none. Headers are built at runtime for the reason T3.3 gives (R10).
test('T3.15b every private-key header is refused: no label, EC, OPENSSH, ENCRYPTED, DSA and RSA; a public key is not', (t) => {
  const w = world(t)
  const header = (label, kind) => '-----BEGIN ' + label + kind + ' KEY-----'
  const files = {
    'dsa.txt': header('DSA ', 'PRIVATE'),
    'ec.txt': header('EC ', 'PRIVATE'),
    'encrypted.txt': header('ENCRYPTED ', 'PRIVATE'),
    'openssh.txt': header('OPENSSH ', 'PRIVATE'),
    'rsa.txt': header('RSA ', 'PRIVATE'),
    'service-account.json': header('', 'PRIVATE'),
  }
  for (const [file, line] of Object.entries(files)) {
    fs.writeFileSync(path.join(w.a, file), file.endsWith('.json') ? `${JSON.stringify({ private_key: `${line}\nMII=\n` })}\n` : `${line}\nMII=\n`)
  }
  fs.writeFileSync(path.join(w.a, 'public.txt'), `${header('', 'PUBLIC')}\nMII=\n`)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.deepEqual(
    result.json.detail.hits,
    Object.keys(files).map((p) => ({ path: p, reason: 'secret-content:private-key' })),
  )
  for (const line of Object.values(files)) assert.ok(!result.stdout.includes(line))
})

// #766: `-z` output read through `gitOk`'s trim lost the FIRST record's leading whitespace, so a first staged path ` creds.env` was scanned as
// `creds.env` — no diff lines, a 0-byte blob, and the secret went through. A leading space sorts ahead of every letter, so each path here is first.
test('T3.16 a first staged path with a leading space is still scanned for content under its real name', (t) => {
  const w = world(t)
  const awsToken = 'AK' + 'IA' + '1234ABCD1234ABCD'
  fs.writeFileSync(path.join(w.a, ' creds.env'), `key=${awsToken}\n`)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.equal(result.json.stop, 'secret-or-junk-staged')
  assert.deepEqual(result.json.detail.hits, [{ path: ' creds.env', reason: 'secret-content:aws' }])
  assert.ok(!result.stdout.includes(awsToken))
  assert.equal(w.git(w.a, 'diff', '--cached', '--name-only'), '')

  assert.equal(w.git(w.a, 'add', '-A'), '')
  assert.deepEqual(scanStaged(w.ctx(w.a)), [{ path: ' creds.env', reason: 'secret-content:aws' }])
})

test('T3.17 a first staged path with two leading spaces is still sized on its real blob', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '  big.bin'), Buffer.alloc(10 * 1024 * 1024 + 1))
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, false)
  assert.deepEqual(result.json.detail.hits, [{ path: '  big.bin', reason: 'too-large' }])
})

test('T3.18 gitRaw returns stdout byte for byte and still throws GitError on failure', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, ' a'), 'x\n')
  w.git(w.a, 'add', '-A')
  assert.equal(gitRaw(w.a, ['diff', '--cached', '--name-only', '-z'], { env: w.env }), ' a\0')
  assert.throws(() => gitRaw(w.a, ['rev-parse', '--verify', 'no-such-ref'], { env: w.env }), GitError)
})

// #858: the path rules keep content from entering a commit, and a deletion adds none — refusing it blocked the very cleanup the rules ask for.
test('T3.19 deleting a committed .env and a committed node_modules file is allowed, and staged lists both', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  w.commit(w.a, { file: '.env', content: 'X=1\n', msg: 'add env' })
  w.commit(w.a, { file: 'node_modules/x/index.js', content: 'module.exports = {}\n', msg: 'add junk' })
  w.git(w.a, 'rm', '-q', '--cached', '.gitignore')
  w.git(w.a, 'commit', '-q', '-m', 'drop gitignore')
  fs.rmSync(path.join(w.a, '.env'))
  fs.rmSync(path.join(w.a, 'node_modules'), { recursive: true })

  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, JSON.stringify(result.json))
  assert.deepEqual(result.json.staged, ['.env', 'node_modules/x/index.js'])
  assert.equal(result.json.clean, false)
  assert.equal(w.git(w.a, 'diff', '--cached', '--name-status'), 'D\t.env\nD\tnode_modules/x/index.js')
})

test('T3.20 a deleted .env next to a new .env.local: only the new one is a hit', (t) => {
  const w = world(t)
  w.commit(w.a, { file: '.env', content: 'X=1\n', msg: 'add env' })
  fs.rmSync(path.join(w.a, '.env'))
  fs.writeFileSync(path.join(w.a, '.env.local'), 'SOMETHING=else entirely\n')
  const result = w.cli(w.a, ['stage-scan'])
  assert.deepEqual(result.json.detail?.hits, [{ path: '.env.local', reason: 'secret-path' }])
})

test('T3.21 a rename is judged by its new name: away from .env passes, to .env is refused', (t) => {
  const away = world(t)
  away.commit(away.a, { file: '.env', content: 'X=1\n', msg: 'add env' })
  // Off, so the old name is listed as a deletion of its own rather than folded into the rename.
  away.git(away.a, 'config', 'diff.renames', 'false')
  away.git(away.a, 'mv', '.env', 'plain.txt')
  const awayResult = away.cli(away.a, ['stage-scan'])
  assert.equal(awayResult.json.ok, true, JSON.stringify(awayResult.json))
  assert.deepEqual(awayResult.json.staged, ['.env', 'plain.txt'])

  const to = world(t)
  to.commit(to.a, { file: 'a.txt', content: 'X=1\n', msg: 'add a' })
  to.git(to.a, 'mv', 'a.txt', '.env')
  assert.deepEqual(to.cli(to.a, ['stage-scan']).json.detail?.hits, [{ path: '.env', reason: 'secret-path' }])
})

test('T3.22 removing the line that holds a token is allowed', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'notes.txt', content: `one\nkey=${AWS_TOKEN}\ntwo\n`, msg: 'add notes' })
  fs.writeFileSync(path.join(w.a, 'notes.txt'), 'one\ntwo\n')
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, JSON.stringify(result.json))
  assert.deepEqual(result.json.staged, ['notes.txt'])
})

test('T3.23 every Python junk directory is refused, at the root and nested', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  const files = ['.venv/a.py', '__pycache__/b.pyc', 'pkg/__pycache__/c.pyc', 'venv/d.py']
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(w.a, file)), { recursive: true })
    fs.writeFileSync(path.join(w.a, file), 'x\n')
  }
  const result = w.cli(w.a, ['stage-scan'])
  const dirs = ['.venv/', '__pycache__/', 'pkg/__pycache__/', 'venv/']
  assert.deepEqual(result.json.detail?.hits, dirs.map((p) => ({ path: p, reason: 'junk-path', files: 1 })))
})

test('T3.24 a path a path rule refused is not read: .env holding a token is one secret-path hit', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '.env'), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: '.env', reason: 'secret-path' }])
})

test('T3.25 the size rule runs before the content read: an oversized text file is too-large and is never diffed', (t) => {
  const w = world(t)
  const line = `key=${AWS_TOKEN}\n`
  fs.writeFileSync(path.join(w.a, 'big.txt'), line + 'x'.repeat(10 * 1024 * 1024 + 1 - line.length))
  const wrapped = wrapGit(w)
  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.deepEqual(result.json.detail?.hits, [{ path: 'big.txt', reason: 'too-large' }])
  assert.ok(wrapped.calls().length > 0, 'fixture: the wrapper logged the run')
  assert.deepEqual(contentReads(wrapped).filter((argv) => argv.includes('big.txt')), [])
})

test('T3.26 1,000 small files take at most 20 git launches', (t) => {
  const w = world(t)
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(w.a, `f${i}.txt`), `${i}\n`)
  const wrapped = wrapGit(w)
  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.equal(result.json.ok, true, JSON.stringify(result.json).slice(0, 500))
  assert.equal(result.json.staged.length, 1000)
  const launches = wrapped.calls().length
  assert.ok(launches > 0 && launches <= 20, `${launches} git launches`)
  assert.equal(contentReads(wrapped).length, 2, 'batches of 500')
})

test('T3.27 a token in the last of 600 files is found and named', (t) => {
  const w = world(t)
  for (let i = 0; i < 599; i++) fs.writeFileSync(path.join(w.a, `f${String(i).padStart(3, '0')}.txt`), `${i}\n`)
  fs.writeFileSync(path.join(w.a, 'z-last.txt'), `key=${AWS_TOKEN}\n`)
  const wrapped = wrapGit(w)
  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.deepEqual(result.json.detail?.hits, [{ path: 'z-last.txt', reason: 'secret-content:aws' }])
  assert.ok(contentReads(wrapped).length <= 102, 'only the matching batch is read again path by path')
})

test('T3.28 a path starting with ":" is read as a path, not as pathspec magic', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, ':x.txt'), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: ':x.txt', reason: 'secret-content:aws' }])
})

test('T3.29 a killed scan leaves the index byte-identical, and so does the next run', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'a.txt', content: 'a\n', msg: 'add a' })
  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  fs.writeFileSync(path.join(w.a, 'notes.txt'), 'plain\n')
  const before = indexBytes(w)

  const killed = w.cli(w.a, ['stage-scan'], { PATH: wrapGit(w, { killParentOn: '-U0' }).PATH })
  assert.equal(killed.status, null, 'fixture: the engine died mid-scan')
  assert.equal(killed.stdout, '')
  assert.equal(indexBytes(w), before)

  // A kill during `add -A` itself leaves git's lock on the copy as well.
  fs.writeFileSync(path.join(w.a, '.git', 'index.git-sync-scan.lock'), 'torn')
  const next = w.cli(w.a, ['stage-scan'])
  assert.equal(next.json.stop, 'secret-or-junk-staged', JSON.stringify(next.json))
  assert.equal(indexBytes(w), before)
  assert.deepEqual(strayIndexFiles(w), [])
})

test('T3.30 a repo with no index file: a hit creates none, a clean scan creates it', (t) => {
  const w = world(t)
  const index = path.join(w.a, '.git', 'index')
  fs.rmSync(index)
  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: '.env', reason: 'secret-path' }])
  assert.ok(!fs.existsSync(index))
  assert.deepEqual(strayIndexFiles(w), [])

  fs.renameSync(path.join(w.a, '.env'), path.join(w.a, 'plain.txt'))
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, ['plain.txt'])
  assert.equal(w.git(w.a, 'diff', '--cached', '--name-only'), 'plain.txt')
  assert.deepEqual(strayIndexFiles(w), [])
})

// `add -A` on the real index used to refuse while another git process held `index.lock`; the rename must not slip past that lock.
test('T3.31 a held index.lock still stops a clean scan as scan-failed, index untouched', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'plain.txt'), 'x\n')
  const before = indexBytes(w)
  fs.writeFileSync(path.join(w.a, '.git', 'index.lock'), '')
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.stop, 'scan-failed')
  assert.match(result.json.detail.message, /index\.lock/)
  assert.equal(indexBytes(w), before)
  assert.deepEqual(strayIndexFiles(w), ['index.lock'])
})

// Reading many paths in one diff lets git pair them up: with `diff.renames=copies` a new copy of a changed file would print only its differences.
test('T3.32 diff.renames=copies cannot hide a token that arrives in a copy of another staged file', (t) => {
  const w = world(t)
  const body = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('') + `key=${AWS_TOKEN}\n`
  w.commit(w.a, { file: 'a.txt', content: body, msg: 'add a' })
  w.git(w.a, 'config', 'diff.renames', 'copies')
  fs.writeFileSync(path.join(w.a, 'a.txt'), body + 'one more\n')
  fs.writeFileSync(path.join(w.a, 'b.txt'), body)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'b.txt', reason: 'secret-content:aws' }])
})

// The diff prints the removed lines too, so a batch sized on the new blobs alone could pass SPAWN_MAX_BUFFER where one path never would.
test('T3.33 the committed versions count towards a batch: two shrunken 20 MB files are read apart', (t) => {
  const w = world(t)
  for (const file of ['a.txt', 'b.txt']) w.commit(w.a, { file, content: 'x\n'.repeat(10 * 1024 * 1024), msg: `add ${file}` })
  for (const file of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(w.a, file), 'small\n')
  const wrapped = wrapGit(w)
  assert.equal(w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH }).json.ok, true)
  assert.deepEqual(contentReads(wrapped).map((argv) => argv.slice(argv.indexOf('--') + 1)), [['a.txt'], ['b.txt']])
})

test('T3.34 a merge that finishes during the scan stops it as scan-failed and keeps the index the merge wrote', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-q', '-b', 'peer')
  w.commit(w.a, { file: 'peer.txt', content: 'peer\n', msg: 'peer work' })
  w.git(w.a, 'checkout', '-q', 'main')
  fs.writeFileSync(path.join(w.a, 'plain.txt'), 'x\n')
  const before = indexBytes(w)
  const wrapped = wrapGit(w, { peer: ['merge', '--ff-only', 'peer'] })

  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.equal(wrapped.peerStatus(), '0', 'fixture: the merge ran during the scan')
  assert.notEqual(indexBytes(w), before, 'fixture: the merge wrote the index')
  assert.equal(result.json.stop, 'scan-failed', JSON.stringify(result.json))
  assert.match(result.json.detail.message, /changed during the scan/)
  assert.equal(w.git(w.a, 'status', '--porcelain'), '?? plain.txt')
  assert.deepEqual(strayIndexFiles(w), [])

  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, ['plain.txt'], 'the next run stages on top of the merge')
})

test('T3.35 an index that appears during the scan of a repo without one is kept', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.git', 'index'))
  fs.writeFileSync(path.join(w.a, 'plain.txt'), 'x\n')
  const wrapped = wrapGit(w, { peer: ['read-tree', 'HEAD'] })
  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.equal(wrapped.peerStatus(), '0', 'fixture: read-tree ran during the scan')
  assert.equal(result.json.stop, 'scan-failed', JSON.stringify(result.json))
  assert.equal(w.git(w.a, 'ls-files'), '.gitignore')
  assert.deepEqual(strayIndexFiles(w), [])
})

// A repository inside `w.a` at `name`, committed there as a submodule entry and then moved to a new commit.
function movedSubmodule(w, name) {
  const dir = path.join(w.a, name)
  w.git(w.a, 'init', '-q', dir)
  w.commit(dir, { file: 'in.txt', content: 'one\n', msg: 'one' })
  w.git(w.a, '-c', 'advice.addEmbeddedRepo=false', 'add', name)
  w.git(w.a, 'commit', '-q', '-m', 'add submodule')
  w.commit(dir, { file: 'in.txt', content: 'two\n', msg: 'two' })
}

test('T3.36 no diff setting hides a staged submodule: a moved one at .env is refused, elsewhere it is allowed and listed', (t) => {
  for (const [key, value] of [['diff.ignoreSubmodules', 'all'], ['diff.submodule', 'log']]) {
    const secret = world(t)
    movedSubmodule(secret, '.env')
    secret.git(secret.a, 'config', key, value)
    assert.deepEqual(secret.cli(secret.a, ['stage-scan']).json.detail?.hits, [{ path: '.env', reason: 'secret-path' }], key)

    const plain = world(t)
    movedSubmodule(plain, 'lib')
    plain.git(plain.a, 'config', key, value)
    const result = plain.cli(plain.a, ['stage-scan'])
    assert.equal(result.json.ok, true, JSON.stringify(result.json))
    assert.deepEqual(result.json.staged, ['lib'], key)
  }
})

// `git diff` reads an unchanged working-tree file in place of its missing blob, so only the size read can see that it is gone.
test('T3.37 a staged file whose blob is missing stops the scan as scan-failed, never as 0 bytes', (t) => {
  const w = world(t)
  const file = path.join(w.a, 'big.txt')
  fs.writeFileSync(file, 'x\n'.repeat(5.5 * 1024 * 1024))
  // Older than the index, so git trusts the entry and `add -A` does not write the blob again.
  fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  w.git(w.a, 'add', 'big.txt')
  const id = w.git(w.a, 'rev-parse', ':big.txt')
  fs.rmSync(path.join(w.a, '.git', 'objects', id.slice(0, 2), id.slice(2)))
  const before = indexBytes(w)

  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.stop, 'scan-failed', JSON.stringify(result.json))
  assert.match(result.json.detail.message, new RegExp(id))
  assert.equal(indexBytes(w), before)
})

// Stages `content` under a name given as bytes. macOS cannot create such a file, so the entry is skip-worktree, which `add -A` leaves alone.
function stageBytesName(w, name, content) {
  const id = w.gitIn(w.a, content, 'hash-object', '-w', '--stdin')
  w.gitIn(w.a, Buffer.concat([Buffer.from(`100644 ${id}\t`), name, Buffer.from('\0')]), 'update-index', '-z', '--index-info')
  w.gitIn(w.a, Buffer.concat([name, Buffer.from('\0')]), 'update-index', '-z', '--skip-worktree', '--stdin')
}

test('T3.38 a name that is not valid UTF-8 cannot be read back, so it stops the scan instead of passing unread', (t) => {
  const w = world(t)
  stageBytesName(w, Buffer.from('caf\xe9.txt', 'latin1'), `key=${AWS_TOKEN}\n`)
  fs.writeFileSync(path.join(w.a, 'plain.txt'), 'x\n')
  const before = indexBytes(w)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.stop, 'scan-failed', JSON.stringify(result.json))
  assert.match(result.json.detail.message, /1 of 2 staged diffs.*not valid UTF-8: caf\uFFFD\.txt/)
  assert.ok(!result.stdout.includes(AWS_TOKEN))
  assert.equal(indexBytes(w), before)
})

test('T3.39 a decomposed name is read under its own spelling with core.precomposeunicode on', (t) => {
  const w = world(t)
  w.git(w.a, 'config', 'core.precomposeunicode', 'true')
  const name = 'cafe\u0301.txt'
  stageBytesName(w, Buffer.from(name), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: name, reason: 'secret-content:aws' }])
})

test('T3.40 a file that became a symlink, and a file that replaced a directory, are read without a miscount', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'link', content: 'x\n', msg: 'add link' })
  for (const file of ['dir/a.txt', 'dir/b.txt']) w.commit(w.a, { file, content: 'x\n', msg: `add ${file}` })
  fs.rmSync(path.join(w.a, 'link'))
  fs.symlinkSync('elsewhere', path.join(w.a, 'link'))
  fs.rmSync(path.join(w.a, 'dir'), { recursive: true })
  fs.writeFileSync(path.join(w.a, 'dir'), 'plain\n')
  fs.writeFileSync(path.join(w.a, 'empty.txt'), '')
  fs.writeFileSync(path.join(w.a, 'blob.bin'), Buffer.from([0, 1, 2]))
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, JSON.stringify(result.json))

  fs.writeFileSync(path.join(w.a, 'dir'), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'dir', reason: 'secret-content:aws' }])
})

// #850: git prints one "Binary files differ" line for each of these, so a content read without `--text` saw no added line in them.
const BINARY_TO_GIT = [
  { name: '-diff', file: 'dump.sql', attributes: '*.sql -diff\n' },
  { name: 'binary', file: 'dump.sql', attributes: '*.sql binary\n' },
  { name: 'a diff driver with binary = true', file: 'dump.sql', attributes: '*.sql diff=foo\n', config: ['diff.foo.binary', 'true'] },
  { name: 'NUL bytes', file: 'dump.bin', lead: '\0\0\0\n' },
]

test('T3.41 a token in a file git calls binary is refused; the same file without one passes and its stat still says Bin', async (t) => {
  for (const { name, file, attributes, config, lead = '' } of BINARY_TO_GIT) {
    await t.test(name, (t) => {
      const w = world(t)
      if (config) w.git(w.a, 'config', ...config)
      if (attributes) w.commit(w.a, { file: '.gitattributes', content: attributes, msg: 'attributes' })

      fs.writeFileSync(path.join(w.a, file), `${lead}key=${AWS_TOKEN}\n`)
      const refused = w.cli(w.a, ['stage-scan'])
      assert.equal(refused.json.stop, 'secret-or-junk-staged', JSON.stringify(refused.json))
      assert.deepEqual(refused.json.detail.hits, [{ path: file, reason: 'secret-content:aws' }])
      assert.ok(!refused.stdout.includes(AWS_TOKEN))

      fs.writeFileSync(path.join(w.a, file), `${lead}key=none\n`)
      const clean = w.cli(w.a, ['stage-scan'])
      assert.equal(clean.json.ok, true, JSON.stringify(clean.json))
      assert.match(clean.json.stat, new RegExp(`${file.replace('.', '\\.')} +\\| +Bin 0 -> `))
    })
  }
})

// R52: `add -A` hashes every file into the object store before a rule has judged it, so the scan writes into a quarantine directory of its own, and only
// the objects of a clean scan are moved into the repo's store.
const objectsDir = (dir) => path.join(dir, '.git', 'objects')
const quarantineDir = (dir) => path.join(objectsDir(dir), 'tmp_objdir-git-sync')
const looseObject = (dir, id) => path.join(objectsDir(dir), id.slice(0, 2), id.slice(2))
const hasObject = (w, id) => spawnSync(REAL_GIT, ['-C', w.a, 'cat-file', '-e', id], { env: w.env }).status === 0
const showBytes = (w, dir, spec) => spawnSync(REAL_GIT, ['-C', dir, 'show', spec], { env: w.env, maxBuffer: 64 * 1024 * 1024 }).stdout
// A `peer` for `wrapGit` that runs a shell command during the scan, in the repo root.
const peerShell = (command) => ['-c', `alias.peer-shell=!${command}`, 'peer-shell']

function objectCounts(w) {
  const lines = w.git(w.a, 'count-objects', '-v').split('\n')
  return Object.fromEntries(lines.map((line) => line.split(': ')).filter(([key]) => ['count', 'size', 'in-pack', 'size-pack', 'garbage'].includes(key)))
}

// A clean scan, then the commit phase 1 makes from it: the file must read back from the repo's own store exactly as it was on disk.
function assertScansAndCommits(w, dir, file, content) {
  fs.writeFileSync(path.join(dir, file), content)
  const result = w.cli(dir, ['stage-scan'])
  assert.equal(result.json.ok, true, JSON.stringify(result.json))
  assert.deepEqual(result.json.staged, [file])
  assert.ok(!fs.existsSync(quarantineDir(dir)), 'no quarantine left behind')
  assert.equal(w.git(dir, 'fsck', '--full'), '')
  w.git(dir, 'commit', '-q', '-m', `add ${file}`)
  assert.ok(showBytes(w, dir, `HEAD:${file}`).equals(Buffer.from(content)), `${file} reads back byte for byte`)
}

test('T3.42 repeated refusals of a changing 11 MB file, and a scan that fails, add nothing to the object store (R52)', (t) => {
  const w = world(t)
  const before = objectCounts(w)
  for (let run = 0; run < 3; run += 1) {
    fs.writeFileSync(path.join(w.a, 'big.log'), randomBytes(11 * 1024 * 1024))
    assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'big.log', reason: 'too-large' }])
    assert.deepEqual(objectCounts(w), before, `after refusal ${run + 1}`)
    assert.ok(!fs.existsSync(quarantineDir(w.a)), 'no quarantine left behind')
  }

  fs.rmSync(path.join(w.a, 'big.log'))
  fs.writeFileSync(path.join(w.a, 'broken.txt'), 'hello world\n')
  assert.equal(w.cli(w.a, ['stage-scan'], { PATH: wrapGit(w, { failOn: 'broken.txt' }).PATH }).json.stop, 'scan-failed')
  assert.deepEqual(objectCounts(w), before, 'after a failed scan')
  assert.ok(!fs.existsSync(quarantineDir(w.a)))
})

test('T3.43 a planted token in a refused .env cannot be read back by its blob id (R52)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '.env'), `KEY=${AWS_TOKEN}\n`)
  const id = w.git(w.a, 'hash-object', '.env')
  assert.equal(w.cli(w.a, ['stage-scan']).json.stop, 'secret-or-junk-staged')
  assert.ok(!hasObject(w, id))
})

test('T3.44 a clean scan moves its objects into the repo: a loose one, and the pack git streams a file over core.bigFileThreshold into (R52)', (t) => {
  const w = world(t)
  assertScansAndCommits(w, w.a, 'small.txt', 'small\n')

  w.git(w.a, 'config', 'core.bigFileThreshold', '1m')
  const packs = () => fs.readdirSync(path.join(objectsDir(w.a), 'pack')).filter((name) => name.endsWith('.pack'))
  const before = packs().length
  assertScansAndCommits(w, w.a, 'big.bin', randomBytes(3 * 1024 * 1024))
  assert.equal(packs().length, before + 1, 'fixture: git wrote the big file as a pack')
})

test('T3.45 an object the repo already has is kept as it is, also when it arrives during the scan (R52)', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'a.txt', content: 'same\n', msg: 'add a' })
  const known = looseObject(w.a, w.git(w.a, 'rev-parse', 'HEAD:a.txt'))
  const { ino } = fs.statSync(known)
  const bytes = fs.readFileSync(known)
  fs.writeFileSync(path.join(w.a, 'copy.txt'), 'same\n')
  assert.equal(w.cli(w.a, ['stage-scan']).json.ok, true)
  assert.equal(fs.statSync(known).ino, ino)
  assert.ok(fs.readFileSync(known).equals(bytes))

  // `cp` rather than a second `hash-object`: the file only has to be there, and another inode, when the move comes to it.
  fs.writeFileSync(path.join(w.a, 'late.txt'), 'late\n')
  const id = w.git(w.a, 'hash-object', 'late.txt')
  const late = looseObject(w.a, id)
  const quarantined = path.join(quarantineDir(w.a), id.slice(0, 2), id.slice(2))
  const inoFile = path.join(w.root, 'late-ino')
  const peer = peerShell(`/bin/mkdir -p '${path.dirname(late)}' && /bin/cp '${quarantined}' '${late}' && /bin/ls -i '${late}' > '${inoFile}'`)
  const wrapped = wrapGit(w, { peer })
  assert.equal(w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH }).json.ok, true)
  assert.equal(wrapped.peerStatus(), '0', 'fixture: the object arrived during the scan')
  assert.equal(fs.statSync(late).ino, Number(fs.readFileSync(inoFile, 'utf8').trim().split(' ')[0]))
  assert.equal(w.git(w.a, 'show', ':late.txt'), 'late')
})

test('T3.46 a killed scan leaves one quarantine, which the next run deletes without keeping its objects (R52)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '.env'), `KEY=${AWS_TOKEN}\n`)
  fs.writeFileSync(path.join(w.a, 'notes.txt'), 'plain\n')
  const id = w.git(w.a, 'hash-object', '.env')
  const killed = w.cli(w.a, ['stage-scan'], { PATH: wrapGit(w, { killParentOn: '-U0' }).PATH })
  assert.equal(killed.status, null, 'fixture: the engine died mid-scan')
  assert.ok(fs.existsSync(quarantineDir(w.a)), 'fixture: the kill left the quarantine')
  assert.ok(!hasObject(w, id))

  fs.rmSync(path.join(w.a, '.env'))
  const next = w.cli(w.a, ['stage-scan'])
  assert.deepEqual(next.json.staged, ['notes.txt'], JSON.stringify(next.json))
  assert.ok(!fs.existsSync(quarantineDir(w.a)))
  assert.ok(!hasObject(w, id))
  assert.equal(w.git(w.a, 'show', ':notes.txt'), 'plain')
})

test('T3.47 a repo path with ":" and a space, and a repo that borrows objects from another, scan clean and commit (R52)', (t) => {
  const w = world(t)
  const colon = path.join(w.root, 'a:b c')
  fs.renameSync(w.a, colon)
  assertScansAndCommits(w, colon, 'n.txt', 'new\n')

  const shared = path.join(w.root, 'shared')
  w.git(w.root, 'clone', '-q', '--shared', colon, shared)
  assertScansAndCommits(w, shared, 'one.txt', 'one\n')
  // Git resolves a relative entry against the store that names it, which here is one step away from the quarantine.
  fs.writeFileSync(path.join(objectsDir(shared), 'info', 'alternates'), '../../../a:b c/.git/objects\n')
  assertScansAndCommits(w, shared, 'two.txt', 'two\n')
})

test('T3.48 moved objects and their new directories keep the mode git gave them under core.sharedRepository (R52)', (t) => {
  const w = world(t)
  w.git(w.a, 'config', 'core.sharedRepository', 'group')
  const modes = (id) => [path.dirname(looseObject(w.a, id)), looseObject(w.a, id)].map((p) => (fs.statSync(p).mode & 0o7777).toString(8))
  fs.writeFileSync(path.join(w.a, 'by-git.txt'), 'by git\n')
  fs.writeFileSync(path.join(w.a, 'by-scan.txt'), 'by scan\n')
  const byScan = w.git(w.a, 'hash-object', 'by-scan.txt')
  assert.ok(!fs.existsSync(path.dirname(looseObject(w.a, byScan))), 'fixture: the scan has to make the directory')
  const byGit = w.git(w.a, 'hash-object', '-w', 'by-git.txt')
  assert.equal(w.cli(w.a, ['stage-scan']).json.ok, true)
  assert.deepEqual(modes(byScan), modes(byGit))
})

// `git diff` reads the working-tree file in place of a missing blob, so a scan whose objects went away still finds nothing wrong.
test('T3.49 objects that vanish from the quarantine during the scan stop it as scan-failed, never an index that names them (R52)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'plain.txt'), 'x\n')
  const id = w.git(w.a, 'hash-object', 'plain.txt')
  const before = indexBytes(w)
  const wrapped = wrapGit(w, { peer: peerShell(`/bin/rm -r '${path.join(quarantineDir(w.a), id.slice(0, 2))}'`) })
  const result = w.cli(w.a, ['stage-scan'], { PATH: wrapped.PATH })
  assert.equal(wrapped.peerStatus(), '0', 'fixture: the object went away during the scan')
  assert.equal(result.json.stop, 'scan-failed', JSON.stringify(result.json))
  assert.match(result.json.detail.message, new RegExp(`tmp_objdir-git-sync/${id.slice(0, 2)}`))
  assert.equal(indexBytes(w), before)
})

// #942, R57: a forgotten `node_modules/` was one hit per file, so the refusal alone was megabytes of JSON for the model to read.
test('T3.50 grouped hits: 3,000 files under node_modules/ are one hit that counts them, after the secret one', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  for (let i = 0; i < 3000; i++) {
    const dir = path.join(w.a, 'node_modules', `pkg${i % 30}`)
    if (i < 30) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `f${i}.js`), 'x\n')
  }
  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  const { json, stdout } = w.cli(w.a, ['stage-scan'])
  assert.deepEqual(json.detail, {
    hits: [{ path: '.env', reason: 'secret-path' }, { path: 'node_modules/', reason: 'junk-path', files: 3000 }],
  })
  assert.ok(Buffer.byteLength(stdout) < 2048, `${Buffer.byteLength(stdout)} bytes`)
})

test('T3.51 capped hits: 60 secret files are 50 hits and more: 10, and exactly 50 are no more', (t) => {
  for (const [count, more] of [[60, 10], [50, undefined]]) {
    const w = world(t)
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(w.a, `k${String(i).padStart(2, '0')}.pem`), 'x\n')
    const { detail } = w.cli(w.a, ['stage-scan']).json
    assert.equal(detail.hits.length, 50)
    assert.deepEqual(detail.hits[0], { path: 'k00.pem', reason: 'secret-path' })
    assert.equal(detail.more, more)
  }
})

test('T3.52 a secret comes before every junk hit, so the cap never hides it, also one inside a junk directory', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  for (let i = 0; i < 55; i++) {
    const dir = path.join(w.a, `a${String(i).padStart(2, '0')}`, 'node_modules')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'f.js'), 'x\n')
  }
  fs.writeFileSync(path.join(w.a, 'a54', 'node_modules', 'tls.key'), 'x\n')
  fs.writeFileSync(path.join(w.a, 'z.txt'), `key=${AWS_TOKEN}\n`)
  const { hits, more } = w.cli(w.a, ['stage-scan']).json.detail
  assert.deepEqual(hits.slice(0, 3), [
    { path: 'a54/node_modules/tls.key', reason: 'secret-path' },
    { path: 'z.txt', reason: 'secret-content:aws' },
    { path: 'a00/node_modules/', reason: 'junk-path', files: 1 },
  ])
  assert.deepEqual([hits.length, more], [50, 7])
})

test('T3.53 junk that is no directory keeps its own path: a .DS_Store, and a symlink named node_modules', (t) => {
  const w = world(t)
  fs.mkdirSync(path.join(w.a, 'docs'))
  fs.writeFileSync(path.join(w.a, 'docs', '.DS_Store'), 'x\n')
  fs.symlinkSync('../elsewhere', path.join(w.a, 'node_modules'))
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail.hits, [
    { path: 'docs/.DS_Store', reason: 'junk-path' },
    { path: 'node_modules', reason: 'junk-path' },
  ])
})

// #1003, R64: what `add -A` cannot change is judged before it runs, so a refused file is not compressed first. Mode 000 is how a test sees that git never
// opened the file: `add -A` fails on one it cannot read.
const MIB = 1024 * 1024
function sparseFile(file, bytes, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  fs.truncateSync(file, bytes)
  fs.chmodSync(file, mode)
}

test('T3.54 an untracked 25 MiB file is too-large without being read, and the other files are still scanned (R64)', (t) => {
  const w = world(t)
  sparseFile(path.join(w.a, 'dump.bin'), 25 * MIB, 0o000)
  fs.writeFileSync(path.join(w.a, 'a.txt'), `key=${AWS_TOKEN}\n`)
  fs.writeFileSync(path.join(w.a, 'z.txt'), 'plain\n')
  const before = indexBytes(w)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail, {
    hits: [{ path: 'a.txt', reason: 'secret-content:aws' }, { path: 'dump.bin', reason: 'too-large' }],
  })
  assert.equal(indexBytes(w), before)
})

test('T3.55 a 25 MiB file under a Git LFS filter is judged by its pointer and passes; an unset filter does not exempt it (R52, R64)', (t) => {
  const w = world(t)
  w.git(w.a, 'config', 'filter.lfs.clean', '/bin/cat >/dev/null; echo pointer')
  fs.writeFileSync(path.join(w.a, '.gitattributes'), '*.bin filter=lfs\nraw.bin -filter\n')
  sparseFile(path.join(w.a, 'model.bin'), 25 * MIB)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, ['.gitattributes', 'model.bin'])
  assert.equal(w.git(w.a, 'show', ':model.bin'), 'pointer')

  sparseFile(path.join(w.a, 'raw.bin'), 25 * MIB, 0o000)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'raw.bin', reason: 'too-large' }])
})

test('T3.56 a committed 25 MiB file: touched is no hit, unstaged by hand is no hit, grown past twice its size is one (R64)', (t) => {
  const w = world(t)
  const file = path.join(w.a, 'data.bin')
  sparseFile(file, 25 * MIB)
  w.git(w.a, 'add', 'data.bin')
  w.git(w.a, 'commit', '-m', 'data')
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, [])

  w.git(w.a, 'rm', '--cached', '-q', 'data.bin')
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, [], 'add -A puts the committed version back')

  sparseFile(file, 51 * MIB, 0o000)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'data.bin', reason: 'too-large' }])
})

test('T3.57 between 10 and 20 MiB the size on disk proves nothing: CRLF text that shrinks below the limit passes, an 11 MiB file is too-large (R64)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '.gitattributes'), '*.txt text\n')
  fs.writeFileSync(path.join(w.a, 'crlf.txt'), '\r\n'.repeat(9 * MIB))
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, ['.gitattributes', 'crlf.txt'])
  sparseFile(path.join(w.a, 'mid.bin'), 11 * MIB)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'mid.bin', reason: 'too-large' }])
})

test('T3.58 an untracked junk directory is refused without being read: the secret in it, its count and the other files as before (R57, R64)', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  for (let i = 0; i < 299; i++) sparseFile(path.join(w.a, 'node_modules', `p${i % 20}`, `f${i}.js`), 1, i === 7 ? 0o000 : 0o644)
  fs.writeFileSync(path.join(w.a, 'node_modules', '.env'), 'X=1\n')
  fs.symlinkSync('../p1/f1.js', path.join(w.a, 'node_modules', 'bin'))
  fs.writeFileSync(path.join(w.a, 'b.txt'), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail, {
    hits: [
      { path: 'b.txt', reason: 'secret-content:aws' },
      { path: 'node_modules/.env', reason: 'secret-path' },
      { path: 'node_modules/', reason: 'junk-path', files: 301 },
    ],
  })
})

test('T3.59 a junk directory with a committed file goes through the add: a changed one and a new one are one entry of 2, an unchanged one is none (R64)', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  sparseFile(path.join(w.a, 'node_modules', 'a'), 1)
  w.git(w.a, 'add', '-A')
  w.git(w.a, 'commit', '-m', 'junk')
  w.git(w.a, 'rm', '--cached', '-q', 'node_modules/a')
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.staged, [], 'in HEAD and unchanged, so the add brings nothing')

  sparseFile(path.join(w.a, 'node_modules', 'a'), 2)
  sparseFile(path.join(w.a, 'node_modules', 'b'), 1)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'node_modules/', reason: 'junk-path', files: 2 }])
})

test('T3.60 a large file staged earlier in a small version is judged by what is on disk now, and its name goes first (R64)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'grown.txt'), `key=${AWS_TOKEN}\n`)
  fs.writeFileSync(path.join(w.a, 'tls.key'), 'x\n')
  w.git(w.a, 'add', '-A')
  sparseFile(path.join(w.a, 'grown.txt'), 25 * MIB, 0o000)
  sparseFile(path.join(w.a, 'tls.key'), 25 * MIB, 0o000)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [
    { path: 'tls.key', reason: 'secret-path' },
    { path: 'grown.txt', reason: 'too-large' },
  ])
})

test('T3.61 names that are pathspec magic, hold a newline or sort by bytes: only the large file is left out, and a repo with no commit works (R64)', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '--orphan', 'fresh')
  w.git(w.a, 'rm', '-rfq', '.')
  const large = [':(top)*', 'n\nl.bin', '\u{1F600}.bin', '\uFB01.bin']
  for (const name of large) sparseFile(path.join(w.a, name), 25 * MIB, 0o000)
  fs.writeFileSync(path.join(w.a, 'x.txt'), `key=${AWS_TOKEN}\n`)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [
    { path: 'x.txt', reason: 'secret-content:aws' },
    ...[':(top)*', 'n\nl.bin', '\uFB01.bin', '\u{1F600}.bin'].map((p) => ({ path: p, reason: 'too-large' })),
  ])
})

test('T3.62 a nested repository in a junk directory still goes through the add, as one of its files, and one with no commit fails it (R64)', (t) => {
  const w = world(t)
  fs.rmSync(path.join(w.a, '.gitignore'))
  sparseFile(path.join(w.a, 'node_modules', 'f.js'), 1)
  const nested = path.join(w.a, 'node_modules', 'pkg')
  w.git(w.root, 'init', '-q', nested)
  w.commit(nested, { file: 'n.txt', content: 'n\n', msg: 'nested' })
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail?.hits, [{ path: 'node_modules/', reason: 'junk-path', files: 2 }])
  w.git(w.root, 'init', '-q', path.join(w.a, 'node_modules', 'empty'))
  const { stop, detail } = w.cli(w.a, ['stage-scan']).json
  assert.equal(stop, 'scan-failed')
  assert.match(detail.message, /'node_modules\/empty\/' does not have a commit checked out/)
})

test('T3.63 when git refuses the narrowed add, the full one runs: a sparse checkout with no tracked file on disk (R64)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, '.gitignore'), '# nothing\n')
  w.git(w.a, 'commit', '-am', 'ignore nothing')
  w.git(w.a, 'config', 'core.sparseCheckout', 'true')
  fs.mkdirSync(path.join(w.a, '.git', 'info'), { recursive: true })
  fs.writeFileSync(path.join(w.a, '.git', 'info', 'sparse-checkout'), '/node_modules/\n')
  w.git(w.a, 'read-tree', '-mu', 'HEAD')
  sparseFile(path.join(w.a, 'node_modules', 'f.js'), 1)
  assert.deepEqual(w.cli(w.a, ['stage-scan']).json.detail, { hits: [{ path: 'node_modules/', reason: 'junk-path', files: 1 }] })
})

// Overwrites `file`, whose content git has just written into the index, with `content` of the same size, and gives the file and the index one mtime: what an
// edit in the second of the last index write leaves. git itself sees the edit, because the file is as new as the index. The ctime cannot be set, so git is
// told not to look at it.
function editInTheSecondOfTheIndex(w, file, content) {
  const second = 1_700_000_000
  const [onDisk, index] = [path.join(w.a, file), path.join(w.a, '.git', 'index')]
  w.git(w.a, 'config', 'core.trustctime', 'false')
  fs.utimesSync(onDisk, second, second)
  w.git(w.a, 'update-index', '--refresh')
  assert.equal(fs.statSync(onDisk).size, Buffer.byteLength(content), 'the edit keeps the size')
  fs.writeFileSync(onDisk, content)
  fs.utimesSync(onDisk, second, second)
  fs.utimesSync(index, second, second)
  assert.equal(w.git(w.a, 'diff-files', '--name-only'), file, 'git sees the edit through the index itself')
}

test('T3.64 a staged file edited at the same size in the second of the index write is staged as it is on disk (R44)', (t) => {
  const w = world(t)
  fs.writeFileSync(path.join(w.a, 'f.txt'), 'aaaa\n')
  w.git(w.a, 'add', 'f.txt')
  editInTheSecondOfTheIndex(w, 'f.txt', 'bbbb\n')

  const result = w.cli(w.a, ['stage-scan'])
  assert.deepEqual(result.json.staged, ['f.txt'])
  assert.equal(w.git(w.a, 'show', ':f.txt'), 'bbbb')
  assert.equal(w.git(w.a, 'status', '--porcelain'), 'A  f.txt')
})

test('T3.65 a committed file edited like that is staged, not reported as a clean tree (R44)', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'f.txt', content: 'aaaa\n', msg: 'add f' })
  editInTheSecondOfTheIndex(w, 'f.txt', 'bbbb\n')

  const result = w.cli(w.a, ['stage-scan'])
  assert.deepEqual([result.json.staged, result.json.clean], [['f.txt'], false])
  assert.equal(w.git(w.a, 'show', ':f.txt'), 'bbbb')
  assert.equal(w.git(w.a, 'status', '--porcelain'), 'M  f.txt')
})

// #1083 (R84): `add -A` turns the three entries of an unresolved conflict into one that holds the file as it is on disk, markers included.
for (const kind of [...MARKER_CONFLICTS, 'modify/delete stash pop']) {
  test(`T3.66 unmerged-files: a conflicted ${kind} stops the scan and stays a conflict (R84)`, (t) => {
    const w = world(t)
    conflictIn(w, kind)
    const unmerged = w.git(w.a, 'ls-files', '-u')
    const counts = objectCounts(w)
    const before = indexBytes(w)

    const result = w.cli(w.a, ['stage-scan'])
    assert.equal(indexBytes(w), before)
    assert.equal(result.status, 2, result.stdout + result.stderr)
    assert.equal(result.json.stop, 'unmerged-files')
    assert.deepEqual(result.json.detail, { files: ['f.txt'] })
    assert.equal(w.git(w.a, 'ls-files', '-u'), unmerged)
    assert.deepEqual(strayIndexFiles(w), [])
    assert.ok(!fs.existsSync(quarantineDir(w.a)))
    assert.deepEqual(objectCounts(w), counts)
  })
}

test('T3.67 unmerged files come before the secret scan: with an untracked .env beside one, the stop is unmerged-files (R84)', (t) => {
  const w = world(t)
  conflictIn(w, 'stash pop')
  fs.writeFileSync(path.join(w.a, '.env'), 'X=1\n')
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.stop, 'unmerged-files')
  assert.deepEqual(result.json.detail, { files: ['f.txt'] })
})

// Writes the entries of an unmerged file straight into the index: its base, ours and theirs, all one blob.
function unmergeInIndex(w, names) {
  const id = w.gitIn(w.a, 'x\n', 'hash-object', '-w', '--stdin')
  w.gitIn(w.a, names.flatMap((name) => [1, 2, 3].map((stage) => `100644 ${id} ${stage}\t${name}\n`)).join(''), 'update-index', '--index-info')
}

test('T3.68 each unmerged file is listed once, also one with spaces in its name, and at most 50 with the rest counted (R84)', (t) => {
  const two = world(t)
  unmergeInIndex(two, [' a b.txt', 'c.txt'])
  assert.deepEqual(two.cli(two.a, ['stage-scan']).json.detail, { files: [' a b.txt', 'c.txt'] })

  const names = Array.from({ length: 51 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`)
  const many = world(t)
  unmergeInIndex(many, names)
  assert.deepEqual(many.cli(many.a, ['stage-scan']).json.detail, { files: names.slice(0, 50), more: 1 })

  const fifty = world(t)
  unmergeInIndex(fifty, names.slice(0, 50))
  assert.deepEqual(fifty.cli(fifty.a, ['stage-scan']).json.detail, { files: names.slice(0, 50) })
})

test('T3.69 a conflict that was resolved and added scans clean (R84)', (t) => {
  const w = world(t)
  conflictIn(w, 'stash pop')
  fs.writeFileSync(path.join(w.a, 'f.txt'), 'resolved\n')
  w.git(w.a, 'add', 'f.txt')
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, result.stdout + result.stderr)
  assert.deepEqual(result.json.staged, ['f.txt'])
})

test('T3.70 text that quotes conflict markers is no conflict: a committed file that gains them and a new one both pass (R84)', (t) => {
  const w = world(t)
  const quoted = '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n'
  w.commit(w.a, { file: 'doc.md', content: 'doc\n', msg: 'add doc' })
  fs.writeFileSync(path.join(w.a, 'doc.md'), `doc\n${quoted}`)
  fs.writeFileSync(path.join(w.a, 'new.md'), quoted)
  const result = w.cli(w.a, ['stage-scan'])
  assert.equal(result.json.ok, true, result.stdout + result.stderr)
  assert.deepEqual(result.json.staged, ['doc.md', 'new.md'])
})
