// Tests for judging and saving a dirty worktree (design.md R76): `inspectWorktree` says whether everything a worktree holds can go into a commit, and
// `saveWorktree` puts it there. What a save does not hold is gone once the worktree is removed, so most cases here are refusals.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { world } from './world.mjs'
import { inspectWorktree, repo, saveWorktree } from '../tools/git-sync.mjs'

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

test('SW10 an edit that a file monitor missed is saved', (t) => {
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

test('SW11 a config that hides untracked files does not hide them from the save', (t) => {
  const s = setup(t)
  s.git('config', 'status.showUntrackedFiles', 'no')
  s.write('new/file.txt', 'new\n')
  backdate(s.wt)
  const { sha } = save(s)
  assert.equal(blob(s, `${sha}:new/file.txt`).toString(), 'new\n')
})

test('SW12 a save whose tree was never stored, or whose ref cannot be written, throws', (t) => {
  const s = setup(t)
  dirty(s)
  const looked = inspectWorktree(s.r, s.wt, CLOSED_AT)
  assert.throws(() => saveWorktree(s.r, BRANCH, looked), /commit-tree/)
  const stored = inspectWorktree(s.r, s.wt, CLOSED_AT, { store: true })
  s.w.git(s.w.a, 'update-ref', `refs/git-sync/saved/${BRANCH}`, 'HEAD')
  assert.throws(() => saveWorktree(s.r, BRANCH, stored), /update-ref/)
})
