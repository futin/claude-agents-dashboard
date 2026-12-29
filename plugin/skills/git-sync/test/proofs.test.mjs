// Tests for the merge proofs (design.md §5, M1–M3) that survey and apply lean on to call a branch safe to delete: each case builds `feat` in
// clone `a`, integrates it into `main` by one named method, pushes `main`, fetches, and asks `mergeProof` about `feat`'s tip against `origin/main`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { git, GitError, mergeProof, netDiffContained, supersededProof } from '../tools/git-sync.mjs'
import { world } from './world.mjs'

const REF = 'origin/main'

// `count` commits on a fresh `feat` branched off `a`'s current `main`, one new file each, then back to `main` so the integration step starts there.
// `prefix` keeps file names distinct when a test grows the same branch twice.
function buildFeat(w, count, prefix = 'feat') {
  w.git(w.a, 'checkout', '-b', 'feat')
  for (let i = 1; i <= count; i++) {
    w.commit(w.a, { file: `${prefix}-${i}.txt`, content: `${prefix} ${i}\n`, msg: `${prefix} commit ${i}` })
  }
  const tip = w.git(w.a, 'rev-parse', 'feat')
  w.git(w.a, 'checkout', 'main')
  return tip
}

function pushAndFetch(w) {
  w.git(w.a, 'push', 'origin', 'main')
  w.git(w.a, 'fetch', 'origin')
}

// The squash scenario T5.4, T5.7–T5.9 and T5.11 share: a three-commit `feat` folded into one commit on `main`. `beforeSquash` runs on `main` after `feat`
// is built and before the squash lands — T5.8 uses it to move `main` on between the merge-base and the squash.
function squashWorld(t, { beforeSquash } = {}) {
  const w = world(t)
  const tip = buildFeat(w, 3)
  beforeSquash?.(w)
  w.git(w.a, 'merge', '--squash', 'feat')
  w.git(w.a, 'commit', '-m', 'squash feat')
  pushAndFetch(w)
  return { w, tip }
}

test('T5.1 a fast-forward merge proves M1', (t) => {
  const w = world(t)
  const tip = buildFeat(w, 2)
  w.git(w.a, 'merge', '--ff-only', 'feat')
  pushAndFetch(w)
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M1')
})

test('T5.2 a --no-ff merge proves M1', (t) => {
  const w = world(t)
  const tip = buildFeat(w, 2)
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge feat', 'feat')
  pushAndFetch(w)
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M1')
})

test('T5.3 a rebase-merge (commits cherry-picked onto main, new SHAs) proves M2', (t) => {
  const w = world(t)
  const tip = buildFeat(w, 2)
  // An unrelated commit on main first, so the picks land on a different parent and are guaranteed new SHAs rather than a same-second replay.
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' })
  w.git(w.a, 'cherry-pick', 'feat~1', 'feat')
  pushAndFetch(w)

  assert.equal(w.git(w.a, 'rev-parse', 'feat'), tip, 'feat itself is untouched')
  // Exit 1 is git's "not an ancestor" — the property that makes this an M2 case rather than an M1 case in disguise.
  assert.equal(git(w.a, ['merge-base', '--is-ancestor', tip, REF], { env: w.env }).status, 1, 'the picked commits carry new SHAs')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M2')
})

test('T5.4 a squash merge of a three-commit branch proves M3', (t) => {
  const { w, tip } = squashWorld(t)
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
})

test('T5.5 a squash merge followed by one more commit on the branch proves nothing', (t) => {
  const { w } = squashWorld(t)
  w.git(w.a, 'checkout', 'feat')
  const tip = w.commit(w.a, { file: 'late.txt', content: 'late\n', msg: 'after the squash' })
  w.git(w.a, 'checkout', 'main')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

test('T5.6 a never-integrated branch proves nothing; a branch sitting on the merge-base proves M1', (t) => {
  const w = world(t)
  const base = w.git(w.a, 'rev-parse', 'main')
  w.git(w.a, 'branch', 'empty', base)
  const tip = buildFeat(w, 2)
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' })
  pushAndFetch(w)

  const ctx = w.ctx(w.a)
  assert.equal(mergeProof(ctx, tip, REF), null)
  assert.equal(mergeProof(ctx, w.git(w.a, 'rev-parse', 'empty'), REF), 'M1')
})

test('T5.7 commit.gpgsign with a broken gpg.program leaves M3 intact and creates no ref', (t) => {
  const { w, tip } = squashWorld(t)
  // git's commit-tree stopped reading commit.gpgSign long ago (confirmed on 2.50), so the signing half of this cannot go red on a current git; it
  // still pins that the probe creates no ref and that M3 survives the config on any git that does sign.
  // Appended only after the fixture's own commits, which would otherwise hit the broken signer themselves.
  fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg\n')

  const refsBefore = w.git(w.a, 'for-each-ref')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
  assert.equal(w.git(w.a, 'for-each-ref'), refsBefore)
})

test('T5.8 main gaining an unrelated commit between the merge-base and the squash still proves M3', (t) => {
  const { w, tip } = squashWorld(t, {
    beforeSquash: (w) => w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' }),
  })
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
})

test('T5.9 hostile diff and display config changes no proof', (t) => {
  const { w, tip: squashedTip } = squashWorld(t)
  w.git(w.a, 'checkout', 'feat')
  const lateTip = w.commit(w.a, { file: 'late.txt', content: 'late\n', msg: 'after the squash' })
  w.git(w.a, 'checkout', 'main')

  fs.appendFileSync(
    w.env.GIT_CONFIG_GLOBAL,
    '[diff]\n\texternal = /nonexistent/difftool\n\tnoprefix = true\n\tmnemonicPrefix = true\n\tcontext = 0\n\talgorithm = histogram\n' +
      '\trenames = copies\n[color]\n\tui = always\n[core]\n\tquotePath = true\n',
  )

  const ctx = w.ctx(w.a)
  assert.equal(mergeProof(ctx, squashedTip, REF), 'M3')
  assert.equal(mergeProof(ctx, lateTip, REF), null)
})

test('T5.10 a squash onto a trunk that changed the lines around the hunk misses M3 (the safe direction), whatever diff.context says', (t) => {
  // One world per config: within a process a proof is kept for its commits (R63), so a second question in the same repo would be answered from memory.
  for (const context of [null, 0]) assert.equal(missedSquash(t, context), null, `diff.context=${context}`)
})

function missedSquash(t, context) {
  const w = world(t)
  const lines = (edit) => Array.from({ length: 20 }, (_, i) => edit(i + 1) ?? String(i + 1)).join('\n') + '\n'
  w.commit(w.a, { file: 'shared.txt', content: lines(() => null), msg: 'shared file' })
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat')
  w.commit(w.a, { file: 'shared.txt', content: lines((n) => (n === 9 ? 'nine' : null)), msg: 'feat edits line 9' })
  const tip = w.commit(w.a, { file: 'feat-new.txt', content: 'new\n', msg: 'feat adds a file' })
  w.git(w.a, 'checkout', 'main')
  // Line 6 sits inside line 9's three-line context window but far enough away that the squash below still merges cleanly.
  w.commit(w.a, { file: 'shared.txt', content: lines((n) => (n === 6 ? 'six' : null)), msg: 'main edits line 6' })
  w.git(w.a, 'merge', '--squash', 'feat')
  w.git(w.a, 'commit', '-m', 'squash feat')
  pushAndFetch(w)

  // A zero-context diff would make the two patches identical; patch ids must not follow the user's diff.context.
  if (context !== null) fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, `[diff]\n\tcontext = ${context}\n`)
  return mergeProof(w.ctx(w.a), tip, REF)
}

test('T5.11 a machine with no configured identity still proves M3', (t) => {
  const { w, tip } = squashWorld(t)
  // Strip the fixture's identity and forbid git from guessing one, so a commit-tree relying on the user's own name would fail outright.
  const config = fs.readFileSync(w.env.GIT_CONFIG_GLOBAL, 'utf8').replace(/\[user\]\n(\t.*\n)+/, '')
  fs.writeFileSync(w.env.GIT_CONFIG_GLOBAL, `${config}[user]\n\tuseConfigOnly = true\n`)
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
})

test('T5.12 a branch whose only commit outside the trunk is a merge carrying its own content is not proven by cherry', (t) => {
  const w = world(t)
  // p and q each land on main by --no-ff merge; feat then merges the same two tips itself, adding a file inside that merge commit. The trunk holds
  // both parents but never the merge, and `git cherry` skips merges, so its list for feat comes back empty rather than a `+`.
  w.git(w.a, 'checkout', '-b', 'p')
  const p = w.commit(w.a, { file: 'p.txt', content: 'p\n', msg: 'p' })
  w.git(w.a, 'checkout', '-b', 'q', 'main')
  w.commit(w.a, { file: 'q.txt', content: 'q\n', msg: 'q' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge p', 'p')
  w.git(w.a, 'merge', '--no-ff', '-m', 'merge q', 'q')
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat', p)
  w.git(w.a, 'merge', '--no-ff', '--no-commit', 'q')
  fs.writeFileSync(`${w.a}/only-in-the-merge.txt`, 'resolution\n')
  w.git(w.a, 'add', 'only-in-the-merge.txt')
  w.git(w.a, 'commit', '-m', 'merge q into feat, plus content')
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')

  assert.equal(w.git(w.a, 'cherry', REF, tip), '', 'precondition: cherry has nothing to say about a merge-only range')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

test('T5.13 a branch whose commits cancel out proves nothing, even against a trunk holding an empty commit', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  w.commit(w.a, { file: 'tmp.txt', content: 'tmp\n', msg: 'add tmp' })
  w.git(w.a, 'rm', '-q', 'tmp.txt')
  w.git(w.a, 'commit', '-m', 'remove tmp')
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'commit', '--allow-empty', '-m', 'empty marker')
  pushAndFetch(w)
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

// Ruling R11: patch ids hash diffs with all whitespace stripped (and, before git 2.39, without file modes), so cherry can call two patches
// equivalent while the trees differ. Every M2/M3 answer must also pass a containment gate that is exact about both.

test('T5.14 a picked commit plus a merge carrying its own content is not proven by M2 (R11b)', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '-b', 'feat')
  const a = w.commit(w.a, { file: 'a.txt', content: 'a\n', msg: 'A' })
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'z.txt', content: 'z\n', msg: 'Z' })
  // The everyday "merge main into the branch, fix the build in the merge" pattern: evil.txt exists only in feat's merge commit.
  w.git(w.a, 'checkout', 'feat')
  w.git(w.a, 'merge', '--no-ff', '--no-commit', 'main')
  fs.writeFileSync(`${w.a}/evil.txt`, 'only in the merge\n')
  w.git(w.a, 'add', 'evil.txt')
  w.git(w.a, 'commit', '-m', 'merge main, plus a fix')
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'cherry-pick', a)
  pushAndFetch(w)

  assert.equal(w.git(w.a, 'cherry', REF, tip).split('\n').filter((l) => l.startsWith('+')).length, 0, 'precondition: cherry sees no + commit')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

// A Python function whose last line's indentation decides whether it runs inside the `if`. `indent` is that line's leading whitespace.
const pyFile = (indent) => `def f(x):\n    if x:\n        a()\n${indent}b()\n`

test('T5.15 a behaviour-changing whitespace edit, picked with different whitespace, is not proven by M2', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'f.py', content: pyFile('    '), msg: 'f.py' })
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat')
  const tip = w.commit(w.a, { file: 'f.py', content: pyFile('        '), msg: 'call b() only when x' })
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'f.py', content: pyFile('\t'), msg: 'call b() only when x (as picked, reindented)' })
  pushAndFetch(w)

  assert.equal(w.git(w.a, 'cherry', REF, tip).slice(0, 1), '-', 'precondition: cherry calls the two patches equivalent')
  // A user's apply.ignoreWhitespace must not make the gate as whitespace-blind as cherry.
  fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, '[apply]\n\tignoreWhitespace = change\n')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

test('T5.16 a behaviour-changing whitespace edit, squashed with different whitespace, is not proven by M3', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'f.py', content: pyFile('    '), msg: 'f.py' })
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat')
  w.commit(w.a, { file: 'g.py', content: 'g = 1\n', msg: 'add g' })
  const tip = w.commit(w.a, { file: 'f.py', content: pyFile('        '), msg: 'call b() only when x' })
  w.git(w.a, 'checkout', 'main')
  // A hand-made "squash" of both commits that re-indents the moved line differently.
  fs.writeFileSync(`${w.a}/g.py`, 'g = 1\n')
  w.git(w.a, 'add', 'g.py')
  w.commit(w.a, { file: 'f.py', content: pyFile('\t'), msg: 'squash feat (reindented)' })
  pushAndFetch(w)

  assert.match(w.git(w.a, 'cherry', REF, tip), /^\+/m, 'precondition: no per-commit match, so M2 is out and M3 is the path under test')
  // A user's apply.ignoreWhitespace must not make the gate as whitespace-blind as cherry.
  fs.appendFileSync(w.env.GIT_CONFIG_GLOBAL, '[apply]\n\tignoreWhitespace = change\n')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

test('T5.17 a branch that changed a file and its exec bit, where the trunk only got the content, proves nothing', (t) => {
  const w = world(t)
  w.commit(w.a, { file: 'run.sh', content: 'echo hi\n', msg: 'run.sh' })
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat')
  fs.writeFileSync(`${w.a}/run.sh`, 'echo hello\n')
  fs.chmodSync(`${w.a}/run.sh`, 0o755)
  w.git(w.a, 'add', 'run.sh')
  w.git(w.a, 'commit', '-m', 'say hello, make it executable')
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'run.sh', content: 'echo hello\n', msg: 'say hello' })
  pushAndFetch(w)

  const ctx = w.ctx(w.a)
  assert.equal(mergeProof(ctx, tip, REF), null)
  // The gate alone, since a git ≥ 2.39 cherry already sees the mode and would mask a gate that ignored it; a 2.34 cherry does not.
  const base = w.git(w.a, 'merge-base', REF, tip)
  assert.equal(netDiffContained(ctx, base, tip, REF), false)
})

test('T5.18 the gate accepts a contained change, leaves the real index and tree alone, and ignores hostile diff/apply config', (t) => {
  const w = world(t)
  // Trailing whitespace in the base line the branch rewrites: reverse-applying re-adds it, which `apply.whitespace=error-all` would reject.
  w.commit(w.a, { file: 'w.txt', content: 'x  \n', msg: 'w.txt with trailing spaces' })
  pushAndFetch(w)
  w.git(w.a, 'checkout', '-b', 'feat')
  w.commit(w.a, { file: 'w.txt', content: 'y\n', msg: 'rewrite w' })
  const tip = w.commit(w.a, { file: 'v.txt', content: 'v\n', msg: 'add v' })
  w.git(w.a, 'checkout', 'main')
  w.git(w.a, 'merge', '--squash', 'feat')
  w.git(w.a, 'commit', '-m', 'squash feat')
  pushAndFetch(w)

  fs.appendFileSync(
    w.env.GIT_CONFIG_GLOBAL,
    '[diff]\n\tnoprefix = true\n\trelative = true\n\tcontext = 0\n\tignoreSubmodules = all\n\tsuppressBlankEmpty = true\n' +
      '[apply]\n\tignoreWhitespace = change\n\twhitespace = error-all\n',
  )
  const ctx = w.ctx(w.a)
  const indexBefore = fs.readFileSync(`${ctx.gitDir}/index`)
  const base = w.git(w.a, 'merge-base', REF, tip)

  assert.equal(netDiffContained(ctx, base, tip, REF), true)
  assert.equal(netDiffContained(ctx, base, base, REF), true, 'an empty net diff is trivially contained')
  assert.equal(mergeProof(ctx, tip, REF), 'M3')
  assert.deepEqual(fs.readFileSync(`${ctx.gitDir}/index`), indexBefore)
  assert.equal(w.git(w.a, 'status', '--porcelain'), '')
})

// #936: a file with one block twice, where a change to the second copy leaves it identical to the first. `git apply` takes a hunk at any line where
// its context fits, so after a revert the first copy still answers for the second.
const block = (line) => `a\nb\nc\n${line}d\ne\nf\n`
const twoBlocks = (second) => `top\n${block('new\n')}middle\n${block(second)}end\n`

function pickedIntoSecondBlock(t) {
  const w = world(t)
  w.commit(w.a, { file: 'f.txt', content: twoBlocks(''), msg: 'f.txt' })
  w.git(w.a, 'push', 'origin', 'main')
  w.git(w.a, 'checkout', '-b', 'feat')
  const tip = w.commit(w.a, { file: 'f.txt', content: twoBlocks('new\n'), msg: 'new in the second block' })
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' })
  w.git(w.a, 'cherry-pick', tip)
  return { w, tip }
}

test('T5.19 a change picked and then reverted on the trunk is not contained, though an identical block elsewhere in the file still holds it', (t) => {
  const { w, tip } = pickedIntoSecondBlock(t)
  w.git(w.a, 'revert', '--no-edit', 'HEAD')
  pushAndFetch(w)

  assert.equal(w.git(w.a, 'show', `${REF}:f.txt`), twoBlocks('').trim(), 'precondition: the trunk does not hold the change')
  assert.equal(w.git(w.a, 'cherry', REF, tip).slice(0, 1), '-', 'precondition: cherry calls it picked')
  const ctx = w.ctx(w.a)
  assert.equal(netDiffContained(ctx, `${tip}^`, tip, REF), false)
  assert.equal(mergeProof(ctx, tip, REF), null)
})

test('T5.20 a picked change stays contained when the trunk then edits other lines of the file and moves it, bytes that are not UTF-8 included', (t) => {
  const { w, tip } = pickedIntoSecondBlock(t)
  // 0xe9 and 0xff are no valid UTF-8, so this file only survives the gate's own read and write as bytes.
  fs.writeFileSync(`${w.a}/f.txt`, Buffer.concat([Buffer.from([0xe9, 0x0a, 0xff, 0x0a]), Buffer.from(twoBlocks('new\n')), Buffer.from('more\n')]))
  w.git(w.a, 'commit', '-am', 'lines above and below')
  pushAndFetch(w)

  const ctx = w.ctx(w.a)
  assert.equal(netDiffContained(ctx, `${tip}^`, tip, REF), true)
  assert.equal(mergeProof(ctx, tip, REF), 'M2')
})

test('T5.21 a branch with no history in common with the trunk, such as gh-pages, is neither merged nor superseded', (t) => {
  const w = world(t)
  w.git(w.a, 'checkout', '--orphan', 'pages')
  w.git(w.a, 'rm', '-rf', '.')
  const tip = w.commit(w.a, { file: 'index.html', content: 'site\n', msg: 'publish the site' })
  w.git(w.a, 'checkout', 'main')

  const ctx = w.ctx(w.a)
  assert.equal(git(w.a, ['merge-base', REF, tip], { env: ctx.env }).status, 1, 'precondition: no common ancestor')
  assert.equal(mergeProof(ctx, tip, REF), null)
  assert.equal(supersededProof(ctx, tip, REF), null)
})

// #1003, R63: `feat` changes every file of `files` (path to `[base, tip]`) and is squash-merged; `later` then puts each file's content on the trunk as it is
// now. The files that differ from `feat` there are the ones the place check has to read.
function squashedFiles(t, files, later) {
  const w = world(t)
  const write = (side) => {
    for (const [name, content] of Object.entries(side)) fs.writeFileSync(`${w.a}/${name}`, content)
    w.git(w.a, 'add', '-A')
  }
  const sideOf = (i) => Object.fromEntries(Object.entries(files).map(([name, sides]) => [name, sides[i]]))
  write(sideOf(0))
  w.git(w.a, 'commit', '-m', 'base')
  w.git(w.a, 'checkout', '-b', 'feat')
  w.commit(w.a, { file: 'feat.txt', content: 'feat\n', msg: 'feat, first commit' }) // a second commit, so the squash is M3 and not M2
  write(sideOf(1))
  w.git(w.a, 'commit', '-m', 'feat')
  const tip = w.git(w.a, 'rev-parse', 'HEAD')
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' })
  w.git(w.a, 'merge', '--squash', 'feat')
  w.git(w.a, 'commit', '-m', 'squash feat')
  write(later)
  w.git(w.a, 'commit', '-m', 'later trunk work')
  pushAndFetch(w)
  return { w, tip }
}

const numbered = (edits = {}) => Array.from({ length: 20 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'

test('T5.22 a squash of 200 files, each edited elsewhere on the trunk since, is M3 with at most 10 cat-file launches (R63)', (t) => {
  const names = Array.from({ length: 200 }, (_, i) => `f${i}.txt`)
  const files = Object.fromEntries(names.map((name) => [name, [numbered({ 1: name }), numbered({ 1: name, 4: `feat ${name}` })]]))
  const later = Object.fromEntries(names.map((name) => [name, numbered({ 1: name, 4: `feat ${name}`, 18: 'trunk' })]))
  const { w, tip } = squashedFiles(t, files, later)
  const launches = w.logGit()
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
  assert.equal(launches('merge-file'), 200, 'fixture: every file differs from the branch, so each one is compared')
  assert.ok(launches('cat-file') > 0 && launches('cat-file') <= 10, `${launches('cat-file')} cat-file launches`)
})

test('T5.23 one file of many whose change is no longer in its own place makes the whole branch unproven (R63)', (t) => {
  const names = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`)
  const files = Object.fromEntries(names.map((name) => [name, [numbered(), numbered({ 4: 'feat' })]]))
  const later = Object.fromEntries(names.map((name) => [name, numbered({ 4: 'feat', 18: 'trunk' })]))
  files['f15.txt'] = [twoBlocks(''), twoBlocks('new\n')]
  const inPlace = squashedFiles(t, files, { ...later, 'f15.txt': `${twoBlocks('new\n')}more\n` })
  assert.equal(mergeProof(inPlace.w.ctx(inPlace.w.a), inPlace.tip, REF), 'M3')
  const taken = squashedFiles(t, files, { ...later, 'f15.txt': twoBlocks('') })
  assert.equal(mergeProof(taken.w.ctx(taken.w.a), taken.tip, REF), null)
})

test('T5.24 what a file holds never shifts the read of the next one: no final newline, no UTF-8, a batch header, an empty line at the end; a NUL byte is no proof', (t) => {
  const header = `${'a'.repeat(40)} blob 5\nhello\n${'b'.repeat(40)} missing\n`
  const wrap = (before, after = '') => (edits) => Buffer.concat([Buffer.from(before, 'latin1'), Buffer.from(numbered(edits)), Buffer.from(after, 'latin1')])
  const kinds = {
    'a-no-newline.txt': wrap('', 'the end'),
    'b-latin1.txt': wrap('\xe9\n\xff\xfe\n'),
    'c-header.txt': wrap(header, header),
    'd-blank.txt': wrap('\n\n', '\n\n'),
    'e-last.txt': wrap(''),
  }
  const build = (makers) => {
    const each = (edits) => Object.fromEntries(Object.entries(makers).map(([name, make]) => [name, make(edits)]))
    const [base, tip] = [each({}), each({ 4: 'feat' })]
    const files = Object.fromEntries(Object.keys(makers).map((name) => [name, [base[name], tip[name]]]))
    return squashedFiles(t, files, each({ 4: 'feat', 18: 'trunk' }))
  }
  const text = build(kinds)
  assert.equal(mergeProof(text.w.ctx(text.w.a), text.tip, REF), 'M3')
  const binary = build({ ...kinds, 'c-nul.bin': wrap('\0') })
  assert.equal(mergeProof(binary.w.ctx(binary.w.a), binary.tip, REF), null)
})

test('T5.25 a branch that moves a submodule the trunk has moved on since is not proven', (t) => {
  const w = world(t)
  const link = (sha) => {
    w.git(w.a, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`)
    w.git(w.a, 'commit', '-m', `sub at ${sha.slice(0, 4)}`)
    return w.git(w.a, 'rev-parse', 'HEAD')
  }
  link('1'.repeat(40))
  w.git(w.a, 'checkout', '-b', 'feat')
  const tip = link('2'.repeat(40))
  w.git(w.a, 'checkout', 'main')
  w.commit(w.a, { file: 'other.txt', content: 'other\n', msg: 'unrelated main work' })
  w.git(w.a, 'cherry-pick', tip)
  link('3'.repeat(40))
  pushAndFetch(w)
  assert.equal(w.git(w.a, 'cherry', REF, tip).slice(0, 1), '-', 'precondition: cherry calls it picked')
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), null)
})

test('T5.26 a proof is kept for its commits, not for the name of the ref, and a git error is not kept (R63)', (t) => {
  const { w, tip } = squashWorld(t)
  const ctx = w.ctx(w.a)
  const launches = w.logGit()
  assert.equal(mergeProof(ctx, tip, REF), 'M3')
  const once = launches('cherry')
  assert.equal(mergeProof(ctx, tip, REF), 'M3')
  assert.equal(launches('cherry'), once, 'the second question starts no proof')

  w.git(w.a, 'update-ref', 'refs/remotes/origin/main', w.git(w.a, 'rev-parse', `${tip}~3`))
  assert.equal(mergeProof(ctx, tip, REF), null, 'the ref moved to a commit without the change')
  w.git(w.a, 'update-ref', '-d', 'refs/remotes/origin/main')
  assert.throws(() => mergeProof(ctx, tip, REF), GitError)
  w.git(w.a, 'fetch', 'origin')
  assert.equal(mergeProof(ctx, tip, REF), 'M3')
})

test('T5.27 a file whose three versions pass the size of one batch is still compared, beside a small one', (t) => {
  const big = (edits) => `${numbered(edits)}${`${'x'.repeat(99)}\n`.repeat(120_000)}`
  const files = { 'big.txt': [big(), big({ 4: 'feat' })], 'small.txt': [numbered(), numbered({ 4: 'feat' })] }
  const { w, tip } = squashedFiles(t, files, { 'big.txt': big({ 4: 'feat', 18: 'trunk' }), 'small.txt': numbered({ 4: 'feat', 18: 'trunk' }) })
  assert.equal(mergeProof(w.ctx(w.a), tip, REF), 'M3')
})
