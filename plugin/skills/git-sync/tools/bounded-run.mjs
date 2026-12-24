// bounded-run — the supervisor git-sync puts between itself and a child that has a time limit (design.md §9, R46).
//
//   node bounded-run.mjs <engine pid> <limit ms> <what> <command> [args…]
//
// git-sync starts it as the leader of a new process group, so that a timeout can kill everything the command spawned. That group is also out of reach of
// whoever stops git-sync by signalling git-sync's own group, and git-sync's timer dies with it. So the group carries its own bound: this process kills
// the whole of it once its parent is no longer the engine, or once the limit, which is longer than the engine's own, has passed.
//
// The command writes straight to pipes this process copies on unchanged. This process stays until those are closed, not only until the command exits, so a
// grandchild that still holds the output is bounded too. `<what>` names the command in the one message this file writes itself, when it cannot be started.
//
// The command is started by a second copy of this file (`--run`), because only `spawnSync` tells every death by signal from a clean exit: for a signal Node
// has no name for (SIGEMT on macOS, a real-time signal on Linux) an async child reports code 0 and no signal. The supervisor needs its timer, so it
// cannot wait in `spawnSync` itself. That copy can be killed the same way, so its own exit code proves nothing either: it writes the command's result to
// a pipe, fd 3, and a 0 counts only when it came through there. Node marks the fds it inherits close-on-exec at startup, so the command never holds fd 3.
//
// The exit code of this process, when nothing kills it:
//   - the command exited by itself: its exit code
//   - a signal ended the command: 128 + the signal's number, or a plain 128 when Node has no name for the signal
//   - the system refused to start the command: 127
//   - the `--run` copy ended with no result written: 128 + the number of the signal that ended it, a plain 128 when there is no name for that signal, or its
//     own exit code when it failed by itself, never 0. How the command ended is not known then.
//   - the `--run` copy could not be started: 1, from the uncaught error
// When its group is killed, at either limit or because the engine is gone, this process dies with it by SIGKILL and has no exit code.
//
// Known limits: a process that moves itself to another group is not reached, and neither is one that still runs, with its output closed, when this process
// ends.

import fs from 'node:fs'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const POLL_MS = 500

const RESULT_FD = 3

// The shell's convention for a death by signal, which has no exit code of its own. `signal` is null when Node has no name for it.
const signalExitCode = (signal) => 128 + (os.constants.signals[signal] ?? 0)

if (process.argv[2] === '--run') runCommand(...process.argv.slice(3))
else supervise(...process.argv.slice(2))

function runCommand(what, cmd, ...args) {
  const { status, signal, error } = spawnSync(cmd, args, { stdio: 'inherit' })
  if (error) process.stderr.write(`git-sync: could not run ${what}: spawn ${cmd} ${error.code}\n`)
  fs.writeSync(RESULT_FD, String(error ? 127 : (status ?? signalExitCode(signal))))
}

function supervise(enginePid, limitMs, what, cmd, ...args) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--run', what, cmd, ...args], { stdio: ['inherit', 'pipe', 'pipe', 'pipe'] })

  let result = ''
  child.stdio[RESULT_FD].on('data', (chunk) => (result += chunk))

  child.on('close', (code, signal) => {
    process.exitCode = result === '' ? code || signalExitCode(signal) : Number(result)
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
      // Not a group leader. The exit code stays the command's.
    }
  }, POLL_MS).unref()
}
