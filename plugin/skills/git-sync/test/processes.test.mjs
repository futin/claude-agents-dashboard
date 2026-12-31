// Tests for naming the processes that hold a worktree (design.md R80): the name, pid, age and port in every place that says a worktree is in use, and never
// an argument. Every process here is started by the test that looks at it, and stopped by that test through its own handle.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { processText, repo, worktreeAt } from '../tools/git-sync.mjs'
import { world, issueNode } from './world.mjs'

const DAY = { GIT_SYNC_WORKTREE_REST_SECS: '86400' }
const SURVEY = ['survey', '--auto-merged', '--auto-clean']

function cliOk(w, args, env) {
  const result = w.cli(w.a, args, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.json
}

// An unused branch in a worktree of its own, merged as it stands, so its reason is where the survey says who is there.
function tree(t) {
  const w = world(t)
  const wt = path.join(fs.realpathSync(w.root), 'wt x')
  w.git(w.a, 'worktree', 'add', '-b', 'claude/x', wt, 'main')
  w.ghKnows({})
  return { w, wt }
}

// A process with its working directory in `dir`, stopped with the test.
async function started(t, dir, command = '/bin/sleep', args = ['120'], opts = {}) {
  const child = spawn(command, args, { cwd: dir, stdio: 'ignore', ...opts })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'spawn')
  return child
}

const sleeper = (child) => `sleep (pid ${child.pid}, under a minute)`

test('P1 a process is written as name, pid, age and port', () => {
  const text = (pid, name, seconds, port) => processText({ pid, name, seconds, port })
  assert.equal(text(41233, 'node', 259200, 3000), 'node (pid 41233, 3 days, port 3000)')
  assert.equal(text(5, 'sleep', 59, null), 'sleep (pid 5, under a minute)')
  assert.equal(text(5, 'sh', 3600, null), 'sh (pid 5, 1 hour)')
  assert.equal(text(5, 'sh', 120, null), 'sh (pid 5, 2 minutes)')
  assert.equal(text(5, 'sh', 60, null), 'sh (pid 5, 1 minute)')
  assert.equal(text(5, 'sh', 7200, null), 'sh (pid 5, 2 hours)')
  assert.equal(text(5, 'sh', 86400, null), 'sh (pid 5, 1 day)')
})

test('P2 a fact that cannot be read is left out', () => {
  assert.equal(processText({ pid: 5, name: null, seconds: null, port: null }), 'process (pid 5)')
})

test('P3 the reason names the process in the worktree', async (t) => {
  const { w, wt } = tree(t)
  const child = await started(t, wt)
  const s = cliOk(w, SURVEY)
  assert.ok(s.branches[0].reason.endsWith(`; a process runs in its worktree: ${sleeper(child)}`), s.branches[0].reason)
  assert.equal(s.worktrees[0].inUse, true)
})

// Ports that have a service name, which `lsof` prints in place of the number unless it is told not to.
const PORTS = [3000, 8080, 8021, 4444]
const LISTEN = `
const net = require('net')
const ports = ${JSON.stringify(PORTS)}
const listen = (i) => {
  if (i === ports.length) return console.log('none')
  const server = net.createServer()
  server.once('error', () => listen(i + 1))
  server.listen(ports[i], '127.0.0.1', () => console.log(ports[i]))
}
listen(0)
setTimeout(() => {}, 120000)
`

test('P4 a listening port is named, and no argument ever is', async (t) => {
  const { w, wt } = tree(t)
  const child = await started(t, wt, process.execPath, ['-e', LISTEN, 'secret-token-abc'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const port = String((await once(child.stdout, 'data'))[0]).trim()
  if (port === 'none') return t.skip(`none of the ports ${PORTS.join(', ')} is free`)
  const survey = w.cli(w.a, [...SURVEY, '--no-questions'])
  assert.equal(survey.status, 0, survey.stdout + survey.stderr)
  const { reason } = survey.json.branches[0]
  assert.ok(reason.includes(`port ${port}`), reason)
  assert.ok(reason.includes(`node (pid ${child.pid}`), reason)
  const report = w.cli(w.a, ['report'])
  assert.equal(report.status, 0, report.stdout + report.stderr)
  assert.ok(report.stdout.includes(`port ${port}`), report.stdout)
  assert.ok(!survey.stdout.includes('secret-token-abc'), survey.stdout)
  assert.ok(!report.stdout.includes('secret-token-abc'), report.stdout)
})

test('P5 a detached worktree in use gets its own line under Not asked', async (t) => {
  const { w, wt } = tree(t)
  w.git(wt, 'checkout', '--detach')
  const child = await started(t, wt)
  cliOk(w, [...SURVEY, '--no-questions'])
  const { markdown } = cliOk(w, ['report'])
  const short = w.git(wt, 'rev-parse', 'HEAD').slice(0, 7)
  assert.ok(markdown.includes(`worktree kept: ${wt} (detached at ${short}, clean) — a process runs there: ${sleeper(child)}`), markdown)
})

test('P6 the skipped removal says who', async (t) => {
  const { w, wt } = tree(t)
  cliOk(w, SURVEY)
  const answers = path.join(w.root, 'answers.json')
  fs.writeFileSync(answers, '{}')
  cliOk(w, ['plan', '--answers', answers])
  const child = await started(t, wt)
  const { results } = cliOk(w, ['apply'])
  const removal = results.find((r) => r.kind === 'remove-worktree')
  assert.deepEqual([removal.status, removal.reason, removal.detail], ['skipped', 'worktree-in-use', sleeper(child)])
  const { markdown } = cliOk(w, ['report'])
  const line = markdown.split('\n').find((l) => l.startsWith(`- ${wt}: skipped`))
  assert.ok(line?.endsWith(`: ${sleeper(child)}`), markdown)
})

test('P7 three at most, oldest first', async (t) => {
  const { w, wt } = tree(t)
  const children = []
  for (let i = 0; i < 4; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1100)) // an age is in whole seconds
    children.push(await started(t, wt))
  }
  const s = cliOk(w, SURVEY)
  const named = children.slice(0, 3)
  assert.deepEqual(s.worktrees[0].processes.map((p) => p.pid), named.map((c) => c.pid))
  assert.ok(s.branches[0].reason.endsWith(`; a process runs in its worktree: ${named.map(sleeper).join(', ')}`), s.branches[0].reason)
})

// Linux reads the same facts from /proc, where no stub can stand.
test('P8 facts that cannot be read are left out in a survey', { skip: process.platform === 'linux' }, async (t) => {
  const { w, wt } = tree(t)
  w.stub('ps', { exit: 1 })
  const child = await started(t, wt)
  const s = cliOk(w, SURVEY)
  assert.ok(s.branches[0].reason.endsWith(`; a process runs in its worktree: process (pid ${child.pid})`), s.branches[0].reason)
  assert.equal(s.worktrees[0].inUse, true)
})

// `ps -o comm=` on macOS prints argv[0], which a process may rewrite to hold anything at all.
test('P9 a process that rewrote its argument list is named by its program alone', async (t) => {
  const { w, wt } = tree(t)
  const child = await started(t, wt, '/bin/sleep', ['120'], { argv0: 'server --token=secret-token-abc' })
  const survey = w.cli(w.a, SURVEY)
  assert.equal(survey.status, 0, survey.stdout + survey.stderr)
  assert.ok(survey.json.branches[0].reason.endsWith(`: ${sleeper(child)}`), survey.json.branches[0].reason)
  assert.ok(!survey.stdout.includes('secret-token-abc'), survey.stdout)
})

// A missing `rested` reads as idle, and an idle worktree's files may go under a standing answer.
test('P10 the worktree that apply looks at again says whether anyone used it lately', (t) => {
  const { w, wt } = tree(t)
  const look = () => worktreeAt(repo(w.a, { env: { ...w.env, ...DAY } }), wt)
  assert.equal(look().rested, false)
  const then = Date.now() / 1000 - 25 * 3600
  const gitDirs = path.join(w.a, '.git', 'worktrees')
  for (const file of fs.readdirSync(gitDirs, { recursive: true })) fs.utimesSync(path.join(gitDirs, file), then, then)
  assert.equal(look().rested, true)
})

// The survey says it for an issue branch too, where the closed issue alone would have removed the worktree.
test('P11 a done issue whose worktree is in use says who', async (t) => {
  const w = world(t)
  const wt = path.join(fs.realpathSync(w.root), 'wt 7')
  w.git(w.a, 'worktree', 'add', '-b', 'fix/7-thing', wt, 'main')
  w.commit(wt, { file: 'seven.txt', content: 'seven\n', msg: 'seven', daysAgo: 20 })
  w.ghKnows({}, { issues: { 7: issueNode() } })
  const child = await started(t, wt)
  const s = cliOk(w, [...SURVEY, '--source', 'github'])
  const rec = s.branches.find((b) => b.name === 'fix/7-thing')
  assert.equal(rec.issue.why, `issue #7 closed, but its worktree is in use: ${sleeper(child)}`)
  assert.equal(rec.reason.split(sleeper(child)).length, 2, rec.reason)
})

// Node hands a new title to the system as well: to argv on both, and on Linux to the name in `/proc/<pid>/comm`.
test('P12 a process that renamed itself is named by its program alone', async (t) => {
  const { w, wt } = tree(t)
  const script = "process.title = 'key=s3cretvalue --and-more'; console.log('renamed'); setTimeout(() => {}, 120000)"
  const child = await started(t, wt, process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
  await once(child.stdout, 'data')
  const survey = w.cli(w.a, SURVEY)
  assert.equal(survey.status, 0, survey.stdout + survey.stderr)
  assert.ok(survey.json.branches[0].reason.endsWith(`: node (pid ${child.pid}, under a minute)`), survey.json.branches[0].reason)
  assert.ok(!survey.stdout.includes('s3cret'), survey.stdout)
})

// A program installed as `claude/versions/<n>`, behind a `claude` link, runs a file named by its version. A copy of node stands in for it.
function release(w, ...parts) {
  const file = path.join(w.root, ...parts)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.copyFileSync(process.execPath, file, fs.constants.COPYFILE_FICLONE)
  return file
}
const idle = (t, dir, file, opts) => started(t, dir, file, ['-e', 'setTimeout(() => {}, 120000)'], opts)

function names(w) {
  const survey = w.cli(w.a, SURVEY)
  assert.equal(survey.status, 0, survey.stdout + survey.stderr)
  return { stdout: survey.stdout, byPid: new Map(survey.json.worktrees[0].processes.map((p) => [p.pid, p.name])) }
}

test('P13 a file under claude/versions is named claude, through its link or run directly', async (t) => {
  const { w, wt } = tree(t)
  const file = release(w, 'share', 'claude', 'versions', '2.1.0')
  const link = path.join(w.root, 'linked', 'claude')
  fs.mkdirSync(path.dirname(link))
  fs.symlinkSync(file, link)
  const linked = await idle(t, wt, link)
  const direct = await idle(t, wt, file)
  const { byPid } = names(w)
  assert.deepEqual([byPid.get(linked.pid), byPid.get(direct.pid)], ['claude', 'claude'])
})

test('P14 a version alone is no name: claude when the process calls itself claude, else no name, and argv never', async (t) => {
  const { w, wt } = tree(t)
  const file = release(w, 'other', '3.2.1')
  // A title is argv on macOS and `/proc/<pid>/comm` on Linux.
  const titled = "process.title = 'claude'; console.log('titled'); setTimeout(() => {}, 120000)"
  const asClaude = await started(t, wt, file, ['-e', titled], { stdio: ['ignore', 'pipe', 'ignore'] })
  await once(asClaude.stdout, 'data')
  const other = await idle(t, wt, file, { argv0: 'tool --token=secret-token-abc' })
  const { byPid, stdout } = names(w)
  assert.deepEqual([byPid.get(asClaude.pid), byPid.get(other.pid)], ['claude', null])
  assert.ok(stdout.includes(`process (pid ${other.pid}, under a minute)`), stdout)
  assert.ok(!stdout.includes('secret-token-abc'), stdout)
})
