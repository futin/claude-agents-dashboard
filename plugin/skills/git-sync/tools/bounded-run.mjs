// bounded-run — the supervisor git-sync puts between itself and a child that has a time limit (design.md §9, R46).
//
//   node bounded-run.mjs <engine pid> <limit ms> <what> <command> [args…]
//
// git-sync starts it as the leader of a new process group, so that a timeout can kill everything the command spawned. That group is also out of reach of
// whoever stops git-sync by signalling git-sync's own group, and git-sync's timer dies with it. So the group carries its own bound: this process kills
// the whole of it once its parent is no longer the engine, or once the limit, which is longer than the engine's own, has passed.
//
// Output and exit code pass through unchanged. It stays until the command's output is closed, not only until the command exits, so a grandchild that still
// holds the output is bounded too. `<what>` names the command in the one message it writes itself, when the command cannot be started.
//
// Known limit: a process that moves itself to another group is not reached.

import os from 'node:os'
import { spawn } from 'node:child_process'

const POLL_MS = 500

const [enginePid, limitMs, what, cmd, ...args] = process.argv.slice(2)

const child = spawn(cmd, args, { stdio: ['inherit', 'pipe', 'pipe'] })

child.on('error', (err) => {
  process.stderr.write(`git-sync: could not run ${what}: ${err.message}\n`)
  process.exitCode = 127
})
// A command ended by a signal has no exit code; 128 + the signal's number is the shell's convention, and never 0.
child.on('close', (code, signal) => {
  process.exitCode ??= code ?? 128 + (os.constants.signals[signal] ?? 0)
})

for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  from.pipe(to, { end: false })
  to.on('error', () => {}) // the reader is gone, so the engine is too: the poll below ends the group
}

// The monotonic clock spawnSync's own timeout runs on, so a clock change cannot make this limit the first to fire. `unref`: the timer never keeps this
// process alive by itself. A negative pid is the group this process leads; started in any other way there is none, and nothing is signalled.
setInterval(() => {
  if (process.ppid === Number(enginePid) && performance.now() < Number(limitMs)) return
  try {
    process.kill(-process.pid, 'SIGKILL')
  } catch {
    process.exitCode = 1
  }
}, POLL_MS).unref()
