// Tests for judging and saving a dirty worktree (design.md R77): `inspectWorktree` says whether everything a worktree holds can go into a commit, and
// `saveWorktree` puts it there. What a save does not hold is gone once the worktree is removed, so most cases here are refusals.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { world, issueNode } from './world.mjs'
import { inspectWorktree, repo, saveWorktree } from '../tools/git-sync.mjs'

const ENGINE = fileURLToPath(new URL('../tools/git-sync.mjs', import.meta.url))
const BRANCH = 'backlog/901'
const daysAgo = (days) => Math.floor(Date.now() / 1000) - days * 86_400
const CLOSED_AT = daysAgo(3)
// Built at runtime (R10), as every planted token is.
const AWS_TOKEN = 'AK' + 'IA' + '1234ABCD1234ABCD'

// A world with a worktree of `backlog/901` that has some tracked files. `git` runs in the worktree, `write` makes a file there.
function setup(t, prepare = () => {}) {
  const w = world(t)
  prepare(w)
  fs.mkdirSync(path.join(w.a, 'dir'))
  for (const name of ['one.txt', 'two.txt', 'dir/three.txt']) fs.writeFileSync(path.join(w.a, name), `${name}\n`)
  w.git(w.a, 'add', '-A')
  w.git(w.a, 'commit', '-qm', 'files')
  const wt = path.join(w.root, 'wt 901')
  w.git(w.a, 'worktree', 'add', '-q', '-b', BRANCH, wt)
  const at = (p) => path.join(wt, p)
  const write = (p, content) => {
    fs.mkdirSync(path.dirname(at(p)), { recursive: true })
    fs.writeFileSync(at(p), content)
  }
  const gitDir = w.git(wt, 'rev-parse', '--absolute-git-dir')
  return { w, wt, at, write, gitDir, git: (...args) => w.git(wt, ...args), r: repo(w.a, { env: w.env }) }
}

// Gives everything in the worktree a time 5 days back, directories and links included.
function backdate(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) backdate(p)
    else fs.lutimesSync(p, daysAgo(5), daysAgo(5))
  }
  fs.utimesSync(dir, daysAgo(5), daysAgo(5))
}

// A git call that is expected to stop part-way, such as a merge with a conflict.
const stops = (s, ...args) => assert.throws(() => s.git(...args))
// Bytes, not the trimmed text `w.git` gives.
const blob = (s, spec) => spawnSync('git', ['-C', s.w.a, 'cat-file', 'blob', spec], { env: s.w.env }).stdout
const objects = (s) => s.w.git(s.w.a, 'count-objects', '-v')
const indexBytes = (s) => fs.readFileSync(path.join(s.gitDir, 'index')).toString('base64')
const status = (s) => s.git('--no-optional-locks', 'status', '--porcelain', '-uall')
const exclude = (s, ...lines) => fs.appendFileSync(path.join(s.w.a, '.git', 'info', 'exclude'), `${lines.join('\n')}\n`)
const leftFiles = (s) => [
  ...fs.readdirSync(s.gitDir).filter((n) => n.startsWith('index') && n !== 'index'),
  ...fs.readdirSync(path.join(s.w.a, '.git', 'objects')).filter((n) => n.startsWith('tmp_objdir')),
]

function save(s, now) {
  const snapshot = inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true })
  assert.equal(snapshot.why, undefined)
  return { ...saveWorktree(s.r, BRANCH, snapshot, now), snapshot }
}

function dirty(s) {
  const binary = Buffer.from([0, 255, 13, 10, 0, 128])
  s.write('one.txt', 'changed\n')
  s.write('two.txt', 'staged\n')
  s.git('add', 'two.txt')
  s.write('two.txt', 'changed again\n')
  s.write('new.bin', binary)
  backdate(s.wt)
  return binary
}

test('SW1 a save holds the files, and its second parent the index', (t) => {
  const s = setup(t)
  const binary = dirty(s)
  const head = s.git('rev-parse', 'HEAD')
  const { ref, sha, snapshot } = save(s, new Date('2026-12-30T04:05:06.789Z'))

  assert.equal(ref, `refs/git-sync/saved/${BRANCH}/20261230-040506`)
  assert.equal(s.w.git(s.w.a, 'rev-parse', ref), sha)
  assert.equal(blob(s, `${sha}:one.txt`).toString(), 'changed\n')
  assert.equal(blob(s, `${sha}:two.txt`).toString(), 'changed again\n')
  assert.deepEqual(blob(s, `${sha}:new.bin`), binary)
  assert.equal(blob(s, `${sha}^2:two.txt`).toString(), 'staged\n')
  assert.equal(blob(s, `${sha}^2:one.txt`).toString(), 'one.txt\n')
  assert.equal(s.w.git(s.w.a, 'rev-parse', `${sha}^1`), head)
  assert.equal(s.w.git(s.w.a, 'rev-parse', `${sha}^2^1`), head)
  assert.deepEqual(snapshot, { head, tree: s.git('rev-parse', `${sha}^{tree}`), indexTree: s.git('rev-parse', `${sha}^2^{tree}`) })
  assert.equal(s.git('log', '-1', '--format=%s', sha), `git-sync: saved worktree of ${BRANCH}`)
  assert.equal(s.git('log', '-1', '--format=%s', `${sha}^2`), `git-sync: index of ${BRANCH}`)
})

test('SW2 nothing of the worktree changes', (t) => {
  const s = setup(t)
  dirty(s)
  const look = () => ({ index: indexBytes(s), status: status(s), head: s.git('rev-parse', 'HEAD') })
  const before = look()
  save(s)
  assert.deepEqual(look(), before)
  assert.deepEqual(leftFiles(s), [])
})

test('SW3 a look without store leaves the object store as it was', (t) => {
  const s = setup(t)
  dirty(s)
  const before = objects(s)
  const { head, tree, indexTree } = inspectWorktree(s.r, s.wt, CLOSED_AT)
  assert.equal(objects(s), before)
  assert.deepEqual(leftFiles(s), [])
  assert.deepEqual(inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true }), { head, tree, indexTree })
})

test('SW4 two saves in one second both keep their ref', (t) => {
  const s = setup(t)
  dirty(s)
  const now = new Date()
  const first = save(s, now)
  const second = save(s, now)
  assert.equal(second.ref, `${first.ref}-2`)
  assert.equal(s.w.git(s.w.a, 'rev-parse', first.ref), first.sha)
  assert.equal(s.w.git(s.w.a, 'rev-parse', second.ref), second.sha)
})

// Two commits that both change one.txt, the first on a side branch, so that picking, reverting or merging it stops on a conflict.
function conflicting(s) {
  s.git('checkout', '-q', '-b', 'side')
  s.w.commit(s.wt, { file: 'one.txt', content: 'side\n', msg: 'side' })
  s.w.commit(s.wt, { file: 'two.txt', content: 'side\n', msg: 'side 2' })
  s.git('checkout', '-q', BRANCH)
  s.w.commit(s.wt, { file: 'one.txt', content: 'own\n', msg: 'own' })
}
function resolve(s) {
  s.write('one.txt', 'both\n')
  s.git('add', 'one.txt')
}
const marker = (s, name) => assert.ok(fs.existsSync(path.join(s.gitDir, name)), `${name} is there`)

// `git submodule` is a shell script that needs more programs than the world's PATH has.
function submodule(s, ...args) {
  const env = { ...s.w.env, PATH: `${s.w.env.PATH}:/usr/bin:/bin` }
  const res = spawnSync('git', ['-C', s.wt, '-c', 'protocol.file.allow=always', 'submodule', ...args], { env, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
}
function addSubmodule(s) {
  submodule(s, 'add', '-q', s.w.origin, 'sub')
  s.git('commit', '-qm', 'submodule')
}
function nestedRepo(s, dir) {
  s.w.git(s.w.root, 'init', '-q', s.at(dir))
  s.w.commit(s.at(dir), { file: 'inner.txt', content: 'inner\n', msg: 'inner' })
}

const OPERATION = 'is in the middle of a git operation'
const NESTED = 'holds a nested repository or submodule'
const HIDDEN = 'has an edit hidden from git'
const LATE = 'has a file changed after the issue closed'
const REFUSED = 'holds a secret, junk or too large file'
const UNCHECKED = 'could not be checked'

// Each: the case, its `why`, what to do before all files get old times, and what to do after.
const REFUSALS = [
  ['a merge stopped before its commit', OPERATION, (s) => {
    conflicting(s)
    stops(s, 'merge', 'side')
    resolve(s)
    marker(s, 'MERGE_HEAD')
  }],
  ['a cherry-pick stopped before its commit', OPERATION, (s) => {
    conflicting(s)
    stops(s, 'cherry-pick', 'side~1')
    resolve(s)
    marker(s, 'CHERRY_PICK_HEAD')
  }],
  ['a cherry-pick of two commits with one still to do', OPERATION, (s) => {
    conflicting(s)
    stops(s, 'cherry-pick', 'side~2..side')
    resolve(s)
    s.git('commit', '-qm', 'picked')
    marker(s, 'sequencer')
  }],
  ['a revert stopped before its commit', OPERATION, (s) => {
    conflicting(s)
    stops(s, 'revert', '--no-edit', 'side~1')
    resolve(s)
    marker(s, 'REVERT_HEAD')
  }],
  ['a bisect just started', OPERATION, (s) => {
    s.git('bisect', 'start')
    assert.equal(s.git('symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`)
  }],
  ['a squash merge that put earlier edits aside and stopped before its commit', OPERATION, (s) => {
    conflicting(s)
    s.write('dir/three.txt', 'earlier edit\n')
    stops(s, 'merge', '--squash', '--autostash', 'side~1')
    resolve(s)
    marker(s, 'MERGE_AUTOSTASH')
    assert.ok(!fs.existsSync(path.join(s.gitDir, 'MERGE_HEAD')))
    assert.equal(fs.readFileSync(s.at('dir/three.txt'), 'utf8'), 'dir/three.txt\n')
  }],
  ['an ignored .env main lacks', 'has ignored files', (s) => {
    exclude(s, '.env')
    s.write('.env', 'X=1\n')
  }],
  ['an unmerged index', 'has unmerged files', (s) => {
    const id = s.git('rev-parse', 'HEAD:one.txt')
    s.w.gitIn(s.wt, `0 ${'0'.repeat(40)}\tone.txt\n100644 ${id} 1\tone.txt\n100644 ${id} 2\tone.txt\n100644 ${id} 3\tone.txt\n`, 'update-index', '--index-info')
  }],
  ['an initialised submodule', NESTED, addSubmodule],
  ['a submodule whose files are gone and whose repository is still there', NESTED, (s) => {
    addSubmodule(s)
    submodule(s, 'deinit', '-q', '-f', 'sub')
    assert.deepEqual(fs.readdirSync(s.at('sub')), [])
  }],
  ['files in the directory of a submodule that was never initialised', NESTED, (s) => {
    s.git('update-index', '--add', '--cacheinfo', `160000,${s.git('rev-parse', 'HEAD')},sub`)
    s.git('commit', '-qm', 'gitlink')
    s.write('sub/work.txt', 'work\n')
    assert.equal(status(s), '')
  }],
  ['an untracked nested repository with a commit', NESTED, (s) => nestedRepo(s, 'nested')],
  ['an untracked nested repository without a commit', NESTED, (s) => s.w.git(s.w.root, 'init', '-q', s.at('nested'))],
  ['a repository made in a tracked directory', NESTED, (s) => nestedRepo(s, 'dir')],
  ['a directory .Git, which git skips where case does not count', NESTED, (s) => {
    s.git('config', 'core.ignorecase', 'true')
    s.write('dir/.Git/notes.txt', 'notes\n')
    assert.equal(status(s), '')
  }],
  ['a file .GIT, which git skips where case does not count', NESTED, (s) => {
    s.git('config', 'core.ignorecase', 'true')
    s.write('dir/.GIT', 'notes\n')
    assert.equal(status(s), '')
  }],
  ['a gitlink staged in the index', NESTED, (s) => {
    s.git('update-index', '--add', '--cacheinfo', `160000,${s.git('rev-parse', 'HEAD')},link`)
  }],
  ['an assume-unchanged file changed', HIDDEN, (s) => {
    s.git('update-index', '--assume-unchanged', 'one.txt')
    s.write('one.txt', 'hidden\n')
  }],
  ['a skip-worktree file changed', HIDDEN, (s) => {
    s.git('update-index', '--skip-worktree', 'one.txt')
    s.write('one.txt', 'hidden\n')
  }],
  ['a flagged file with a quote and a line break in its name changed', HIDDEN, (s) => {
    s.w.commit(s.wt, { file: '"a\nb\\', content: 'x\n', msg: 'odd name' })
    s.git('update-index', '--assume-unchanged', '"a\nb\\')
    s.write('"a\nb\\', 'hidden\n')
  }],
  ['a flagged file that became a link', HIDDEN, (s) => {
    s.git('update-index', '--assume-unchanged', 'one.txt')
    fs.rmSync(s.at('one.txt'))
    fs.symlinkSync('two.txt', s.at('one.txt'))
  }],
  ['a file touched after closing', LATE, (s) => s.write('one.txt', 'changed\n'), (s) => fs.utimesSync(s.at('one.txt'), daysAgo(1), daysAgo(1))],
  ['a file touched one second after closing', LATE, (s) => s.write('one.txt', 'changed\n'), (s) =>
    fs.utimesSync(s.at('one.txt'), CLOSED_AT + 1, CLOSED_AT + 1)],
  ['a deleted file whose directory was touched after closing', LATE, (s) => fs.rmSync(s.at('dir/three.txt')), (s) =>
    fs.utimesSync(s.at('dir'), daysAgo(1), daysAgo(1))],
  ['a key in a changed file', REFUSED, (s) => s.write('one.txt', `${AWS_TOKEN}\n`)],
  ['a key staged and then removed from the file', REFUSED, (s) => {
    s.write('one.txt', `${AWS_TOKEN}\n`)
    s.git('add', 'one.txt')
    s.write('one.txt', 'clean\n')
  }],
  ['an untracked junk directory', REFUSED, (s) => s.write('venv/x.py', 'x\n')],
  ['a file over the size limit', REFUSED, (s) => s.write('big.bin', Buffer.alloc(10 * 1024 * 1024 + 1))],
  ['a git that fails on ls-files', UNCHECKED, (s) => s.write('one.txt', 'changed\n'), (s) => s.w.failGit('ls-files -v -s -z')],
  ['an edit outside the sparse checkout, which `add -A` leaves out without an error', UNCHECKED, (s) => {
    s.w.commit(s.wt, { file: 'kept/k.txt', content: 'k\n', msg: 'kept' })
    s.git('sparse-checkout', 'set', 'kept')
    s.write('dir/three.txt', 'edited\n')
    s.git('add', '-A')
    assert.match(status(s), /^ ?M dir\/three\.txt$/)
  }],
  ['a worktree whose own config points git at another directory', UNCHECKED, (s) => {
    const other = path.join(s.w.root, 'other')
    fs.cpSync(s.wt, other, { recursive: true })
    s.git('config', 'extensions.worktreeConfig', 'true')
    s.git('config', '--worktree', 'core.worktree', other)
    s.write('one.txt', 'changed\n')
    s.write('new.txt', 'new\n')
    assert.equal(status(s), '')
  }],
  ['an edit of the same size in a file whose time is 0', UNCHECKED, (s) => {
    s.git('config', 'core.trustctime', 'false')
    fs.utimesSync(s.at('one.txt'), 0, 0)
    s.git('update-index', '--refresh')
    s.write('one.txt', 'eno.txt\n')
  }, (s) => {
    fs.utimesSync(s.at('one.txt'), 0, 0)
    assert.equal(status(s), '')
  }],
  ['an untracked file outside the sparse checkout', UNCHECKED, (s) => {
    s.w.commit(s.wt, { file: 'kept/k.txt', content: 'k\n', msg: 'kept' })
    s.git('sparse-checkout', 'set', 'kept')
    s.write('dir/new.txt', 'new\n')
  }],
]

for (const [name, why, before, after] of REFUSALS) {
  test(`SW5 each refusal gives its reason and stores nothing: ${name}`, (t) => {
    const s = setup(t)
    before(s)
    backdate(s.wt)
    const [count, index] = [objects(s), indexBytes(s)]
    after?.(s)
    assert.deepEqual(inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true }), { why })
    assert.equal(objects(s), count)
    assert.equal(indexBytes(s), index)
    assert.deepEqual(leftFiles(s), [])
  })
}

test('SW5 each refusal gives its reason and stores nothing: no closing time, and a directory that is no worktree', (t) => {
  const s = setup(t)
  dirty(s)
  assert.deepEqual(inspectWorktree(s.r, s.wt, undefined), { why: UNCHECKED })
  assert.deepEqual(inspectWorktree(s.r, s.w.a, CLOSED_AT), { why: UNCHECKED })
  assert.deepEqual(inspectWorktree(s.r, s.at('dir'), CLOSED_AT), { why: UNCHECKED })
})

const REFTABLE = spawnSync('git', ['refs', 'migrate', '-h'], { encoding: 'utf8' })
const noReftable = /--ref-format/.test(REFTABLE.stdout + REFTABLE.stderr) ? false : 'this git has no `refs migrate`'
for (const [name, args] of [['CHERRY_PICK_HEAD', ['cherry-pick', 'side~1']], ['MERGE_AUTOSTASH', ['merge', '--squash', '--autostash', 'side~1']]]) {
  test(`SW5 each refusal gives its reason and stores nothing: ${name} in a repo that keeps its refs in a table`, { skip: noReftable }, (t) => {
    const s = setup(t, (w) => w.git(w.a, 'refs', 'migrate', '--ref-format=reftable'))
    conflicting(s)
    if (name === 'MERGE_AUTOSTASH') s.write('dir/three.txt', 'earlier edit\n')
    stops(s, ...args)
    resolve(s)
    backdate(s.wt)
    assert.ok(!fs.existsSync(path.join(s.gitDir, name)))
    const count = objects(s)
    assert.deepEqual(inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true }), { why: OPERATION })
    assert.equal(objects(s), count)
  })
}

test('SW6 a `git mv` with old times passes, and the save holds the new name only', (t) => {
  const s = setup(t)
  s.git('mv', 'one.txt', 'renamed.txt')
  backdate(s.wt)
  const { snapshot } = save(s)
  assert.deepEqual(s.git('ls-tree', '-r', '--name-only', snapshot.tree).split('\n'), ['.gitignore', 'dir/three.txt', 'renamed.txt', 'two.txt'])
})

test('SW7 a symlink out of the worktree is saved as a link', (t) => {
  const s = setup(t)
  fs.symlinkSync('../a/one.txt', s.at('out'))
  backdate(s.wt)
  const { sha } = save(s)
  assert.match(s.git('ls-tree', sha, 'out'), /^120000 blob /)
  assert.equal(blob(s, `${sha}:out`).toString(), '../a/one.txt')
})

const NO_CHANGE = [
  ['flagged files left as they are', (s) => {
    fs.symlinkSync('two.txt', s.at('link'))
    s.git('add', 'link')
    s.git('commit', '-qm', 'link')
    s.git('update-index', '--assume-unchanged', 'one.txt', 'link')
    s.git('update-index', '--skip-worktree', 'two.txt')
  }],
  ['an ignored node_modules/', (s) => s.write('node_modules/x/index.js', 'x\n')],
  ['an ignored directory named in git-sync.disposable', (s) => {
    exclude(s, 'scratch/')
    s.w.git(s.w.a, 'config', '--add', 'git-sync.disposable', 'scratch')
    s.write('scratch/x.txt', 'x\n')
  }],
  ['an ignored file the main tree has with the same content', (s) => {
    exclude(s, '.env')
    s.write('.env', 'X=1\n')
    fs.writeFileSync(path.join(s.w.a, '.env'), 'X=1\n')
  }],
  ['a deleted file under an untouched directory', (s) => fs.rmSync(s.at('dir/three.txt'))],
  ['a file changed in the very second of the closing', (s) => s.write('one.txt', 'changed\n'), (s) =>
    fs.utimesSync(s.at('one.txt'), CLOSED_AT + 0.9, CLOSED_AT + 0.9)],
]

for (const [name, before, after] of NO_CHANGE) {
  test(`SW8 what is no change passes: ${name}`, (t) => {
    const s = setup(t)
    before(s)
    backdate(s.wt)
    after?.(s)
    const { why, tree } = inspectWorktree(repo(s.w.a, { env: s.w.env }), s.wt, CLOSED_AT)
    assert.equal(why, undefined)
    assert.match(tree, /^[0-9a-f]{40}$/)
  })
}

test('SW9 an edit of the same size in the second the index was written is saved', (t) => {
  const s = setup(t)
  const at = daysAgo(5)
  s.write('one.txt', 'aaaa\n')
  backdate(s.wt)
  s.git('add', 'one.txt')
  s.write('one.txt', 'bbbb\n')
  backdate(s.wt)
  // git compares ctime too, and a test cannot set that back.
  s.git('config', 'core.trustctime', 'false')
  fs.utimesSync(path.join(s.gitDir, 'index'), at, at)
  assert.equal(status(s), 'MM one.txt')

  const { sha } = save(s)
  assert.equal(blob(s, `${sha}:one.txt`).toString(), 'bbbb\n')
  assert.equal(blob(s, `${sha}^2:one.txt`).toString(), 'aaaa\n')
})

test('SW9b an edit that a file monitor missed is saved', (t) => {
  const s = setup(t)
  const hook = path.join(s.w.root, 'monitor')
  fs.writeFileSync(hook, `#!/bin/sh\nprintf 'token\\0'\n`, { mode: 0o755 })
  s.git('config', 'core.fsmonitor', `'${hook}'`)
  s.git('config', 'core.fsmonitorHookVersion', '2')
  s.git('status')
  s.git('update-index', '--fsmonitor-valid', 'one.txt')
  s.write('one.txt', 'changed\n')
  backdate(s.wt)
  assert.equal(status(s), '')
  const { sha } = save(s)
  assert.equal(blob(s, `${sha}:one.txt`).toString(), 'changed\n')
})

test('SW9c a config that hides untracked files does not hide them from the save', (t) => {
  const s = setup(t)
  s.git('config', 'status.showUntrackedFiles', 'no')
  s.write('new/file.txt', 'new\n')
  backdate(s.wt)
  const { sha } = save(s)
  assert.equal(blob(s, `${sha}:new/file.txt`).toString(), 'new\n')
})

test('SW9d a save whose tree was never stored, or whose ref cannot be written, throws', (t) => {
  const s = setup(t)
  dirty(s)
  const looked = inspectWorktree(s.r, s.wt, CLOSED_AT)
  assert.throws(() => saveWorktree(s.r, BRANCH, looked), /commit-tree/)
  const stored = inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true })
  s.w.git(s.w.a, 'update-ref', `refs/git-sync/saved/${BRANCH}`, 'HEAD')
  assert.throws(() => saveWorktree(s.r, BRANCH, stored), /update-ref/)
})

// From here on the whole way through the CLI (R77): issue 901 was closed 3 days ago, and its branch still has a worktree with edits.
const DAY = { GIT_SYNC_WORKTREE_REST_SECS: '86400' }
const SURVEY = ['survey', '--source', 'github', '--no-questions']
const CLOSED = 'issue #901 closed, but its worktree'

function phase(w, args, env) {
  const { status, stdout, stderr, json } = w.cli(w.a, args, env)
  assert.equal(status, 0, stdout + stderr)
  return json
}
const outcomes = ({ results }) => results.map((r) => [r.kind, r.target, r.status, r.reason])
const savedRefs = (w) => {
  const out = w.git(w.a, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/git-sync/')
  return out.split('\n').filter(Boolean).map((line) => line.split(' '))
}
const heads = (w, dir) => w.git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n')
const record = (s) => s.branches.find((b) => b.name === BRANCH)
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')

function tree(w, name) {
  const wt = path.join(fs.realpathSync(w.root), name)
  w.git(w.a, 'worktree', 'add', '-q', '-f', wt, BRANCH)
  return wt
}
// Writes a file into a worktree, with a time before the closing as everything there gets.
function edit(wt, file = 'one.txt', content = 'edited\n') {
  fs.writeFileSync(path.join(wt, file), content)
  backdate(wt)
}

// `backlog/901` in the worktree `<root>/wt x`, its one commit `days` old, with one edit there. `merged`: that commit is on the trunk, and on origin's too
// unless `published` is false. `unstarted`: the branch has no commit of its own. `pushed`: origin has the branch.
function leftover(t, { days = 10, merged = false, published = true, unstarted = false, pushed = false } = {}) {
  const w = world(t)
  const { git, a } = w
  fs.appendFileSync(path.join(a, '.git', 'info', 'exclude'), '.env\n')
  for (const name of ['one', 'two']) w.commit(a, { file: `${name}.txt`, content: `${name}\n`, msg: name, daysAgo: 20 })
  git(a, 'push', '-q', 'origin', 'main')
  git(a, 'switch', '-q', '-c', BRANCH)
  if (!unstarted) w.commit(a, { file: 'work.txt', content: 'work\n', msg: 'work', daysAgo: days })
  git(a, 'switch', '-q', 'main')
  if (merged) git(a, 'merge', '-q', '--ff-only', BRANCH)
  if (merged && published) git(a, 'push', '-q', 'origin', 'main')
  if (pushed) git(a, 'push', '-q', 'origin', BRANCH)
  const wt = tree(w, 'wt x')
  edit(wt)
  w.ghKnows({}, { issues: { 901: issueNode() } })
  return { w, wt, tip: git(a, 'rev-parse', BRANCH) }
}
async function processIn(t, dir) {
  const child = spawn('/bin/sleep', ['120'], { cwd: dir, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'spawn')
}
function planned(w) {
  phase(w, SURVEY)
  return phase(w, ['plan']).actions
}

test('SW10 a dirty worktree of a done issue is saved, removed, and its branch deleted', (t) => {
  const { w, wt, tip } = leftover(t)
  edit(wt, 'new.txt', 'new\n')
  const asking = phase(w, ['survey', '--source', 'github'])
  assert.deepEqual([asking.rounds, asking.unattended, asking.auto], [[], {}, { issueDone: [BRANCH] }])
  const s = phase(w, SURVEY)
  assert.deepEqual([s.issueDoneSet, s.mergedSet, s.rounds, s.unasked], [[BRANCH], [], [], []])
  assert.deepEqual(savedRefs(w), [], 'a survey saves nothing')

  assert.deepEqual(phase(w, ['plan']).actions, [
    { kind: 'remove-worktree', target: wt, expectTip: tip, force: true, expectDirty: 2, basis: 'issue-done', issue: 901, branch: BRANCH, save: true },
    { kind: 'delete-local', target: BRANCH, expectTip: tip, basis: 'issue-done', issue: 901 },
  ])
  const applied = phase(w, ['apply'])
  assert.deepEqual(outcomes(applied), [['remove-worktree', wt, 'done', null], ['delete-local', BRANCH, 'done', null]])
  const [[ref, sha], ...more] = savedRefs(w)
  assert.deepEqual(more, [])
  assert.match(ref, /^refs\/git-sync\/saved\/backlog\/901\/\d{8}-\d{6}$/)
  assert.deepEqual(applied.results[0].saved, { ref, sha })
  assert.equal(fs.existsSync(wt), false)
  assert.deepEqual(heads(w, w.a), ['main'])
  assert.equal(w.git(w.a, 'show', `${ref}:one.txt`), 'edited')
  assert.equal(w.git(w.a, 'show', `${ref}:new.txt`), 'new')
  assert.equal(w.git(w.a, 'rev-parse', `${ref}^1`), tip)
})

test('SW11 the report and the log say where the edits went', (t) => {
  const { w, wt } = leftover(t)
  planned(w)
  phase(w, ['apply'])
  const [[ref, sha]] = savedRefs(w)
  const { markdown } = phase(w, ['report'])
  assert.ok(markdown.includes(`\n- ${wt}: removed, its edits saved as ${ref}\n  \`git worktree add '${wt}' ${sha}\`\n`), markdown)
  const lines = read(w.a, '.git/git-sync/deleted.log').trim().split('\n').map((line) => line.split('\t'))
  assert.deepEqual(lines.map((f) => [f.length, f[2], f[3]]), [[5, BRANCH, 'saved'], [5, BRANCH, 'local']])
  assert.equal(lines[0][4], sha)
})

test('SW12 a path with a space gives a command that works', (t) => {
  const { w, wt } = leftover(t)
  planned(w)
  phase(w, ['apply'])
  assert.equal(fs.existsSync(wt), false)
  const line = /^ {2}`(git worktree add .*)`$/m.exec(phase(w, ['report']).markdown)[1]
  const res = spawnSync('/bin/sh', ['-c', line], { cwd: w.a, env: w.env, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(read(wt, 'one.txt'), 'edited\n')
})

// Each case fails one line. A branch 45 days old is abandoned, and the reason of one of those also gets R75's own words about who uses its worktree.
const OPEN = { ...issueNode(), state: 'OPEN', stateReason: null, closedAt: null }
const KEEPS = {
  'a file newer than the closing': {
    spoil: ({ wt }) => fs.utimesSync(path.join(wt, 'one.txt'), daysAgo(2), daysAgo(2)), why: `${CLOSED} has a file changed after the issue closed`,
  },
  'a key': { spoil: ({ wt }) => edit(wt, 'notes.txt', `key ${AWS_TOKEN}\n`), why: `${CLOSED} holds a secret, junk or too large file` },
  'an ignored file': { spoil: ({ wt }) => edit(wt, '.env', 'KEY=1\n'), why: `${CLOSED} has ignored files` },
  'a worktree used recently': { env: DAY, why: `${CLOSED} was used in the last 24 hours` },
  'a process in it': { spoil: ({ wt }, t) => processIn(t, wt), why: new RegExp(`limit; ${CLOSED} is in use: sleep \\(pid \\d+, under a minute\\)$`) },
  'an open issue': { spoil: ({ w }) => w.ghKnows({}, { issues: { 901: OPEN } }), why: null },
  'no --source github': { flags: ['survey', '--no-questions'], why: null },
}
for (const [name, { spoil = () => {}, env, flags = SURVEY, why }] of Object.entries(KEEPS)) {
  test(`SW13 each line alone keeps the worktree and branch, and writes no ref: ${name}`, async (t) => {
    const x = leftover(t, { days: 45 })
    await spoil(x, t)
    const s = phase(x.w, flags, env)
    const { reason } = record(s)
    assert.deepEqual(s.issueDoneSet ?? [], [])
    if (why instanceof RegExp) assert.match(reason, why)
    else if (why !== null) assert.ok(reason.endsWith(`limit; ${why}`), reason)
    else assert.doesNotMatch(reason, /issue #/)
    assert.deepEqual(phase(x.w, ['plan'], env).actions, [])
    phase(x.w, ['apply'], env)
    assert.deepEqual([fs.existsSync(x.wt), heads(x.w, x.w.a), savedRefs(x.w)], [true, [BRANCH, 'main'], []])
  })
}

test('SW14 one worktree that cannot be saved keeps the whole branch', (t) => {
  const { w, wt } = leftover(t)
  const second = tree(w, 'wt y')
  edit(second, 'notes.txt', 'fine\n')
  assert.deepEqual(phase(w, SURVEY).issueDoneSet, [BRANCH], 'two that can be saved')
  edit(second, 'notes.txt', `key ${AWS_TOKEN}\n`)
  const s = phase(w, SURVEY)
  assert.deepEqual(s.issueDoneSet, [])
  assert.ok(record(s).reason.endsWith(`${CLOSED} holds a secret, junk or too large file`), record(s).reason)
  assert.deepEqual(phase(w, ['plan']).actions, [])
  phase(w, ['apply'])
  assert.deepEqual([fs.existsSync(wt), fs.existsSync(second), savedRefs(w)], [true, true, []])
})

test('SW14 a clean second worktree that a process runs in, or that was used recently, keeps the whole branch', async (t) => {
  const { w, wt } = leftover(t)
  const second = tree(w, 'wt y')
  assert.deepEqual(phase(w, SURVEY).issueDoneSet, [BRANCH], 'a clean one that nobody uses')

  const gitDir = w.git(wt, 'rev-parse', '--absolute-git-dir')
  for (const file of fs.readdirSync(gitDir, { recursive: true })) fs.utimesSync(path.join(gitDir, file), daysAgo(5), daysAgo(5))
  const used = phase(w, SURVEY, DAY)
  assert.deepEqual([used.worktrees.map((x) => x.rested), used.issueDoneSet], [[true, false], []])
  assert.ok(record(used).reason.endsWith(`${CLOSED} was used in the last 24 hours`), record(used).reason)

  await processIn(t, second)
  const s = phase(w, SURVEY)
  assert.deepEqual(s.issueDoneSet, [])
  assert.match(record(s).reason, /its worktree is in use: sleep/)
  assert.deepEqual(phase(w, ['plan']).actions, [])
  phase(w, ['apply'])
  assert.deepEqual([fs.existsSync(wt), fs.existsSync(second), savedRefs(w)], [true, true, []])
})

test('SW15 a merged branch with a dirty worktree is saved on the merged basis, both sides go', (t) => {
  const { w, wt, tip } = leftover(t, { merged: true, pushed: true })
  const clean = tree(w, 'wt y')
  const s = phase(w, ['survey', '--source', 'github'])
  assert.deepEqual([record(s).bucket, s.issueDoneSet, s.mergedSet, s.rounds, s.unattended], ['merged', [BRANCH], [], [], {}])
  const proven = { basis: 'merged', proof: 'M1' }
  assert.deepEqual(phase(w, ['plan']).actions, [
    { kind: 'remove-worktree', target: wt, expectTip: tip, force: true, expectDirty: 1, ...proven, issue: 901, branch: BRANCH, save: true },
    { kind: 'remove-worktree', target: clean, expectTip: tip, force: false, expectDirty: 0, ...proven, issue: 901, branch: BRANCH },
    { kind: 'delete-remote', target: BRANCH, expectTip: tip, ...proven, localTip: tip },
    { kind: 'delete-local', target: BRANCH, expectTip: tip, ...proven },
  ])
  assert.deepEqual(outcomes(phase(w, ['apply'])).map((o) => o.slice(2)), Array(4).fill(['done', null]))
  assert.equal(savedRefs(w).length, 1)
  assert.deepEqual([wt, clean].map((dir) => fs.existsSync(dir)), [false, false])
  assert.deepEqual([heads(w, w.a), heads(w, w.origin)], [['main'], ['main']])
})

test('SW16 a merge that is only on the local trunk keeps it', (t) => {
  const { w, wt } = leftover(t, { merged: true, published: false, pushed: true })
  assert.equal(planned(w).length, 3)
  assert.deepEqual(outcomes(phase(w, ['apply'])), [
    ['remove-worktree', wt, 'skipped', 'not-merged-on-origin'], ['delete-remote', BRANCH, 'skipped', 'not-merged-on-origin'],
    ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
  ])
  assert.deepEqual([read(wt, 'one.txt'), savedRefs(w)], ['edited\n', []])
})

test('SW17 a merged branch that may hold a commit found nowhere else is kept', (t) => {
  const { w, wt } = leftover(t, { unstarted: true })
  const before = phase(w, SURVEY)
  assert.deepEqual([record(before).unstarted, record(before).empty, before.issueDoneSet], [true, true, [BRANCH]], 'without such a commit it is done')
  w.commit(wt, { file: 'only.txt', content: 'only here\n', msg: 'only here' })
  w.git(wt, 'reset', '-q', '--hard', 'HEAD~1')
  edit(wt)
  const s = phase(w, SURVEY)
  assert.deepEqual([record(s).unstarted, record(s).empty, s.issueDoneSet], [true, false, []])
  assert.ok(record(s).reason.endsWith('; issue #901 closed, but the branch or its worktree may hold a commit found nowhere else'), record(s).reason)
  assert.deepEqual(phase(w, ['plan']).actions, [])
})

for (const call of ['commit-tree', 'update-ref']) {
  test(`SW18 a save that cannot be written removes nothing: ${call}`, (t) => {
    const { w, wt } = leftover(t)
    planned(w)
    w.hookGit(call, { before: `echo 'fatal: planted failure' >&2; exit 128` })
    const applied = phase(w, ['apply'])
    assert.deepEqual(outcomes(applied), [
      ['remove-worktree', wt, 'failed', 'save-failed'], ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
    ])
    assert.match(applied.results[0].detail, /planted failure/)
    assert.ok(!('saved' in applied.results[0]))
    assert.deepEqual([read(wt, 'one.txt'), savedRefs(w)], ['edited\n', []])
    assert.ok(phase(w, ['report']).markdown.includes(`- ${wt}: failed (save-failed (saving its edits failed)): `))
  })
}

const REOPENED = { ...OPEN, stateReason: 'REOPENED' }
const AGAIN = {
  'the issue was reopened': { change: ({ w }) => w.ghKnows({}, { issues: { 901: REOPENED } }), reason: 'issue-not-confirmed' },
  'the worktree was used': { env: DAY, reason: 'worktree-used-recently', text: 'used in the last 24 hours' },
  'a secret came into a changed file': {
    change: ({ wt }) => edit(wt, 'one.txt', `key ${AWS_TOKEN}\n`), reason: 'not-saveable', text: 'its edits cannot be saved',
    detail: 'holds a secret, junk or too large file',
  },
}
for (const [name, { change = () => {}, env, reason, text, detail }] of Object.entries(AGAIN)) {
  test(`SW19 apply looks again: ${name}`, (t) => {
    const x = leftover(t)
    planned(x.w)
    change(x)
    const now = read(x.wt, 'one.txt')
    const applied = phase(x.w, ['apply'], env)
    assert.deepEqual(outcomes(applied), [['remove-worktree', x.wt, 'skipped', reason], ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree']])
    assert.equal(applied.results[0].detail, detail)
    assert.deepEqual([read(x.wt, 'one.txt'), savedRefs(x.w)], [now, []])
    const line = `- ${x.wt}: skipped (${reason} (${text}))${detail ? `: ${detail}` : ''}\n`
    if (text) assert.ok(phase(x.w, ['report']).markdown.includes(line), line)
  })
}

// What somebody does between the save and the removal. A file gets an old time, so that only the look at the one thing that changed can see it.
const written = (file, text) => `echo '${text}' > '${file}'; /usr/bin/touch -t 202601010000 '${file}'`
const gitIn = (w, dir, args) => `'${w.root}/bin/git' -C '${dir}' ${args}`
const BETWEEN = {
  'a tracked file': { act: ({ wt }) => written(`${wt}/one.txt`, 'later'), check: ({ wt }) => assert.equal(read(wt, 'one.txt'), 'later\n') },
  'a new ignored file': { act: ({ wt }) => written(`${wt}/.env`, 'KEY=1'), check: ({ wt }) => assert.equal(read(wt, '.env'), 'KEY=1\n') },
  'only the index': {
    act: ({ w, wt }) => gitIn(w, wt, 'add one.txt'), check: ({ w, wt }) => assert.equal(w.git(wt, 'diff', '--cached', '--name-only'), 'one.txt'),
  },
  'a lock': { act: ({ w, wt }) => gitIn(w, w.a, `worktree lock '${wt}'`) },
  'another branch': { act: ({ w, wt }) => gitIn(w, wt, 'checkout -q -b other'), left: 'removal-skipped' },
  'a process': {
    act: ({ w, wt }) => `(cd '${wt}' && exec /bin/sleep 60) </dev/null >/dev/null 2>&1 & echo $! > '${w.root}/sleep.pid'`,
    end: ({ w }) => process.kill(Number(read(w.root, 'sleep.pid')), 'SIGKILL'),
  },
}
for (const [name, { act, check = () => {}, end = () => {}, left = 'checked-out-in-worktree' }] of Object.entries(BETWEEN)) {
  test(`SW20 a change between the save and the removal keeps the worktree: ${name}`, (t) => {
    const x = leftover(t)
    planned(x.w)
    x.w.hookGit('update-ref', { after: act(x) })
    let applied
    try {
      applied = phase(x.w, ['apply'])
    } finally {
      end(x)
    }
    assert.deepEqual(outcomes(applied), [['remove-worktree', x.wt, 'skipped', 'worktree-changed'], ['delete-local', BRANCH, 'skipped', left]])
    assert.ok(fs.existsSync(path.join(x.wt, 'one.txt')))
    check(x)
    const [[ref, sha]] = savedRefs(x.w)
    assert.deepEqual(applied.results[0].saved, { ref, sha })
    assert.equal(x.w.git(x.w.a, 'show', `${ref}:one.txt`), 'edited')
    const { markdown } = phase(x.w, ['report'])
    const lines = `\n- ${x.wt}: skipped (worktree-changed); a copy is saved as ${ref}\n  \`git worktree add '${x.wt}' ${sha}\`\n`
    assert.ok(markdown.includes(lines), markdown)
  })
}

// Runs `act` in place of or before the first `worktree list` after the save, which is part of the last look.
function atLastLook(w, act) {
  const flag = path.join(w.root, 'saved')
  w.hookGit('update-ref', { after: `: > '${flag}'` })
  const stub = path.join(w.root, 'stubs', 'git')
  const lines = `\nif [ -e '${flag}' ]; then case " $* " in *' worktree list '*) rm '${flag}'; ${act};; esac; fi\n`
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('\n', lines))
}

test('SW20 a second edit to a changed file during the last look keeps the worktree', (t) => {
  const { w, wt } = leftover(t)
  planned(w)
  atLastLook(w, written(`${wt}/one.txt`, 'later'))
  const applied = phase(w, ['apply'])
  assert.deepEqual(outcomes(applied), [
    ['remove-worktree', wt, 'skipped', 'worktree-changed'], ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
  ])
  assert.equal(read(wt, 'one.txt'), 'later\n')
  assert.equal(w.git(w.a, 'show', `${applied.results[0].saved.ref}:one.txt`), 'edited')
})

test('SW20 an error after the save still names the copy', (t) => {
  const { w, wt } = leftover(t)
  planned(w)
  atLastLook(w, 'exit 128')
  const applied = phase(w, ['apply'])
  const [[ref, sha]] = savedRefs(w)
  assert.deepEqual(outcomes(applied)[0], ['remove-worktree', wt, 'failed', 'git-failed'])
  assert.deepEqual(applied.results[0].saved, { ref, sha })
  assert.equal(read(wt, 'one.txt'), 'edited\n')
})

test('SW21 neither copy of the branch goes when its removal did not run', (t) => {
  const { w, wt } = leftover(t, { merged: true, pushed: true })
  planned(w)
  w.ghKnows({}, { issues: { 901: REOPENED } })
  assert.deepEqual(outcomes(phase(w, ['apply'])), [
    ['remove-worktree', wt, 'skipped', 'issue-not-confirmed'], ['delete-remote', BRANCH, 'skipped', 'checked-out-in-worktree'],
    ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
  ])
  assert.deepEqual([heads(w, w.a), heads(w, w.origin)], [[BRANCH, 'main'], [BRANCH, 'main']])
  assert.deepEqual([read(wt, 'one.txt'), savedRefs(w)], ['edited\n', []])
})

test('SW21 neither copy goes when the worktree left the branch with its edits', (t) => {
  const { w, wt, tip } = leftover(t, { merged: true, pushed: true })
  planned(w)
  w.git(wt, 'checkout', '-q', '--detach')
  assert.deepEqual(outcomes(phase(w, ['apply'])), [
    ['remove-worktree', wt, 'skipped', 'head-moved'], ['delete-remote', BRANCH, 'skipped', 'removal-skipped'],
    ['delete-local', BRANCH, 'skipped', 'removal-skipped'],
  ])
  assert.deepEqual([w.git(w.a, 'rev-parse', BRANCH), w.git(w.origin, 'rev-parse', BRANCH)], [tip, tip])
  assert.deepEqual([read(wt, 'one.txt'), savedRefs(w)], ['edited\n', []])
  assert.ok(phase(w, ['report']).markdown.includes('removal-skipped (the removal of its worktree did not run)'))
})

// A second worktree of the branch, clean when the plan was made. While it stays, for whatever reason, so do both copies of the branch.
const both = (w) => [w.git(w.a, 'rev-parse', BRANCH), w.git(w.origin, 'rev-parse', BRANCH)]
const ageMarks = (w) => {
  const dir = path.join(w.a, '.git', 'worktrees')
  for (const file of fs.readdirSync(dir, { recursive: true })) fs.utimesSync(path.join(dir, file), daysAgo(2), daysAgo(2))
}
const LEFT = {
  'to another branch, with a commit': (w, dir) => {
    w.git(dir, 'checkout', '-q', '-b', 'other')
    w.commit(dir, { file: 'more.txt', content: 'more\n', msg: 'more' })
  },
  'to no branch': (w, dir) => w.git(dir, 'checkout', '-q', '--detach'),
}
for (const merged of [false, true]) {
  const basis = merged ? 'merged' : 'issue-done'
  for (const [name, leave] of Object.entries(LEFT)) {
    test(`SW21 neither copy goes when a clean second worktree left the branch ${name}: ${basis}`, (t) => {
      const { w, wt, tip } = leftover(t, { merged, pushed: true })
      const clean = tree(w, 'wt y')
      assert.deepEqual(planned(w).map((a) => [a.kind, a.basis]).slice(1, 3), [['remove-worktree', basis], ['delete-remote', basis]])
      leave(w, clean)
      assert.deepEqual(outcomes(phase(w, ['apply'])), [
        ['remove-worktree', wt, 'done', null], ['remove-worktree', clean, 'skipped', 'head-moved'],
        ['delete-remote', BRANCH, 'skipped', 'removal-skipped'], ['delete-local', BRANCH, 'skipped', 'removal-skipped'],
      ])
      assert.deepEqual([both(w), fs.existsSync(clean)], [[tip, tip], true])
    })
  }

  test(`SW21 a clean second worktree used since the plan stays, and the branch with it: ${basis}`, (t) => {
    const { w, wt, tip } = leftover(t, { merged, pushed: true })
    const clean = tree(w, 'wt y')
    ageMarks(w)
    phase(w, SURVEY, DAY)
    assert.equal(phase(w, ['plan'], DAY).actions.length, 4)
    w.commit(clean, { file: 'only.txt', content: 'only here\n', msg: 'only here' })
    const only = w.git(clean, 'rev-parse', 'HEAD')
    w.git(clean, 'reset', '-q', '--hard', 'HEAD~1')
    assert.deepEqual(outcomes(phase(w, ['apply'], DAY)), [
      ['remove-worktree', wt, 'done', null], ['remove-worktree', clean, 'skipped', 'worktree-used-recently'],
      ['delete-remote', BRANCH, 'skipped', 'checked-out-in-worktree'], ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
    ])
    assert.deepEqual(both(w), [tip, tip])
    assert.ok(w.git(clean, 'reflog', '--format=%H').split('\n').includes(only))
  })
}

test('SW21 a clean second worktree stays when the issue was reopened, on the merged basis too', (t) => {
  const { w, wt } = leftover(t, { merged: true, pushed: true })
  const clean = tree(w, 'wt y')
  planned(w)
  w.ghKnows({}, { issues: { 901: REOPENED } })
  const removals = outcomes(phase(w, ['apply'])).slice(0, 2)
  assert.deepEqual(removals, [wt, clean].map((dir) => ['remove-worktree', dir, 'skipped', 'issue-not-confirmed']))
})

// The survey and each look run git in the worktree, and none of that may count as somebody's use of it.
test('SW22 with the real 24 hours, a worktree left alone for longer goes', (t) => {
  const { w, wt } = leftover(t)
  ageMarks(w)
  assert.deepEqual(phase(w, SURVEY, DAY).issueDoneSet, [BRANCH])
  phase(w, ['plan'], DAY)
  assert.deepEqual(outcomes(phase(w, ['apply'], DAY)), [['remove-worktree', wt, 'done', null], ['delete-local', BRANCH, 'done', null]])
})

test('SW23 apply refuses a plan that would remove edits without the save, or that lacks what the save is checked by', (t) => {
  const { w, wt, tip } = leftover(t, { merged: true, pushed: true })
  tree(w, 'wt y')
  const actions = planned(w)
  const file = path.join(w.root, 'plan.json')
  const bad = [
    [0, { issue: undefined }, /\bissue\b/], [0, { issue: '901' }, /\bissue\b/], [0, { branch: undefined }, /\bbranch\b/], [0, { branch: '' }, /\bbranch\b/],
    [0, { save: 'true' }, /\bsave\b/], [0, { save: false }, /\bsave\b/], [0, { save: undefined, basis: 'issue-done' }, /\bsave\b/],
    [1, { issue: undefined }, /\bissue\b/], [2, { localTip: undefined }, /\blocalTip\b/], [2, { localTip: 'main' }, /\blocalTip\b/],
  ]
  for (const [i, change, why] of bad) {
    fs.writeFileSync(file, JSON.stringify({ actions: actions.map((a, k) => (k === i ? { ...a, ...change } : a)) }))
    const { status, json } = w.cli(w.a, ['apply', '--plan', file])
    assert.deepEqual([status, json.stop], [2, 'bad-plan'], JSON.stringify(change))
    assert.match(json.detail.why, why)
  }
  assert.deepEqual([read(wt, 'one.txt'), savedRefs(w), w.git(w.origin, 'rev-parse', BRANCH)], ['edited\n', [], tip])
})

// A missing index file is an empty one to git, and `write-tree` even writes it again, so a look that loses its copy would save a tree without files.
const loseCopyAt = (w, nth) => {
  const count = path.join(w.root, 'write-trees')
  w.hookGit('write-tree', { before: `echo x >> '${count}'; [ $(($(/usr/bin/wc -l < '${count}') % 2)) = ${nth % 2} ] && /bin/rm -f "$GIT_INDEX_FILE"` })
}
for (const [name, nth] of [['the index', 1], ['the files', 2]]) {
  for (const store of [true, false]) {
    test(`SW24 a look whose index copy goes right before the write-tree of ${name} refuses, ${store ? 'storing' : 'comparing'}`, (t) => {
      const s = setup(t)
      dirty(s)
      const before = objects(s)
      loseCopyAt(s.w, nth)
      assert.deepEqual(inspectWorktree(s.r, s.wt, CLOSED_AT, { store }), { why: UNCHECKED })
      assert.equal(read(s.w.root, 'write-trees'), 'x\n'.repeat(nth), 'fixture: the copy went at that call')
      assert.equal(objects(s), before)
      assert.deepEqual(leftFiles(s), [])
    })
  }

  test(`SW24 apply keeps a worktree when the index copy goes right before the write-tree of ${name} in every look`, (t) => {
    const { w, wt } = leftover(t)
    planned(w)
    loseCopyAt(w, nth)
    const applied = phase(w, ['apply'])
    assert.deepEqual(outcomes(applied), [
      ['remove-worktree', wt, 'skipped', 'not-saveable'], ['delete-local', BRANCH, 'skipped', 'checked-out-in-worktree'],
    ])
    assert.equal(applied.results[0].detail, UNCHECKED)
    assert.deepEqual([read(wt, 'one.txt'), savedRefs(w)], ['edited\n', []])
  })
}

test('SW25 two looks at one worktree share no name', (t) => {
  const s = setup(t)
  dirty(s)
  const log = path.join(s.w.root, 'names')
  s.w.hookGit('write-tree', { before: `echo "$GIT_INDEX_FILE" >> '${log}'; echo "$GIT_OBJECT_DIRECTORY" >> '${log}'` })
  const names = () => {
    inspectWorktree(s.r, s.wt, CLOSED_AT)
    const seen = new Set(read(s.w.root, 'names').split('\n').filter(Boolean))
    fs.rmSync(log)
    return seen
  }
  const [first, second] = [names(), names()]
  assert.deepEqual([first.size, second.size], [2, 2])
  assert.deepEqual([...first].filter((name) => second.has(name)), [])
})

// The whole second run happens inside the first one's look, right before each `write-tree`, without the variables the first run gave its git.
for (const other of [SURVEY, ['stage-scan']]) {
  test(`SW25 a ${other[0]} that runs during every look of apply takes nothing from it`, (t) => {
    const { w, wt } = leftover(t)
    planned(w)
    const log = path.join(w.root, 'inner')
    const inner = ['/usr/bin/env', '-u', 'GIT_INDEX_FILE', '-u', 'GIT_OBJECT_DIRECTORY', 'INNER=1', process.execPath, ENGINE, ...other, '--cwd', w.a]
    w.hookGit('write-tree', { before: `[ -n "$INNER" ] || { ${inner.map((x) => `'${x}'`).join(' ')} > /dev/null; echo $? >> '${log}'; }` })
    const applied = phase(w, ['apply'])
    assert.equal(read(w.root, 'inner'), '0\n'.repeat(4), 'fixture: the other run worked, twice in each look')
    assert.deepEqual(outcomes(applied), [['remove-worktree', wt, 'done', null], ['delete-local', BRANCH, 'done', null]])
    assert.deepEqual(w.git(w.a, 'ls-tree', '--name-only', applied.results[0].saved.ref).split('\n'), ['.gitignore', 'one.txt', 'two.txt', 'work.txt'])
    assert.equal(w.git(w.a, 'show', `${applied.results[0].saved.ref}:one.txt`), 'edited')
  })
}

const lookDirs = (w) => fs.readdirSync(path.join(w.a, '.git', 'objects')).filter((n) => n.startsWith('tmp_objdir-git-sync-save-')).sort()

test('SW26 what a killed look leaves goes with the next look, and a live process keeps its own', (t) => {
  const { w, wt } = leftover(t)
  const live = `tmp_objdir-git-sync-save-${process.pid}-0a0a0a0a`
  fs.mkdirSync(path.join(w.a, '.git', 'objects', live))
  w.hookGit('write-tree', { before: 'kill -9 $PPID' })
  for (let i = 0; i < 2; i++) {
    assert.equal(w.cli(w.a, SURVEY).status, null, 'fixture: the engine died in the look')
    assert.equal(lookDirs(w).length, 2, 'one leftover, however many runs were killed')
  }
  fs.rmSync(path.join(w.root, 'stubs', 'git'))
  planned(w)
  assert.deepEqual(lookDirs(w), [live])
  assert.deepEqual(outcomes(phase(w, ['apply']))[0], ['remove-worktree', wt, 'done', null])
  assert.deepEqual(lookDirs(w), [live])
})

test('SW26 a look sweeps only the leftovers of looks, and one that cannot be deleted stops nothing', (t) => {
  const s = setup(t)
  dirty(s)
  const at = (name) => path.join(s.w.a, '.git', 'objects', name)
  // The pid of a process that is gone, and this process's own, which a killed look can have had before.
  const [stuck, own] = [spawnSync('/usr/bin/true').pid, process.pid].map((pid) => at(`tmp_objdir-git-sync-save-${pid}-0a0a0a0a`))
  const scan = at('tmp_objdir-git-sync')
  for (const dir of [stuck, own, scan]) {
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'index'), 'x')
  }
  fs.chmodSync(stuck, 0o555)
  try {
    assert.equal(inspectWorktree(s.r, s.wt, CLOSED_AT).why, undefined)
    assert.deepEqual([stuck, own, scan].map((dir) => fs.existsSync(dir)), [true, false, true])
  } finally {
    fs.chmodSync(stuck, 0o755)
  }
})
