// bounded-run — the supervisor git-sync puts between itself and a child that has a time limit (design.md §9, R46).
//
//   node bounded-run.mjs <engine pid> <limit ms> <what> <command> [args…]
//
// git-sync starts it as the leader of a new process group, so that a timeout can kill everything the command spawned. That group is also out of reach of
// whoever stops git-sync by signalling git-sync's own group, and git-sync's timer dies with it. So the group carries its own bound: this process kills
// the whole of it once its parent is no longer the engine, or once the limit, which is longer than the engine's own, has passed.
//
// Output and exit code pass through unchanged. It stays until the command's output is closed, not only until the command exits, so a grandchild that still
// holds the output is bounded too. `<what>` names the command in the one message this file writes itself, when the command cannot be started.
//
// The command is started by a second copy of this file (`--run`), because only `spawnSync` tells every death by signal from a clean exit: for a signal Node
// has no name for (SIGEMT on macOS, a real-time signal on Linux) an async child reports code 0 and no signal. The supervisor needs its timer, so it
// cannot wait in `spawnSync` itself.
//
// Known limit: a process that moves itself to another group is not reached.

import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const POLL_MS = 500

// A command ended by a signal has no exit code; 128 + the signal's number is the shell's convention. A signal with no name is a plain 128, never 0.
const exitCodeOf = (code, signal) => code ?? 128 + (os.constants.signals[signal] ?? 0)

if (process.argv[2] === '--run') runCommand(...process.argv.slice(3))
else supervise(...process.argv.slice(2))

function runCommand(what, cmd, ...args) {
  const { status, signal, error } = spawnSync(cmd, args, { stdio: 'inherit' })
  if (error) process.stderr.write(`git-sync: could not run ${what}: spawn ${cmd} ${error.code}\n`)
  process.exitCode = error ? 127 : exitCodeOf(status, signal)
}

function supervise(enginePid, limitMs, what, cmd, ...args) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--run', what, cmd, ...args], { stdio: ['inherit', 'pipe', 'pipe'] })

  child.on('close', (code, signal) => {
    process.exitCode = exitCodeOf(code, signal)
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
}
