# Routine runs — the wrapper, the run log and the failure push

What happens once a routine fires: the wrapper that runs it, the run log it appends, the push a failed run raises, and Run now. The job files,
the owner and reconcile are in [routines.md](routines.md).

## The wrapper

`plugin/lib/run-routine.mjs <job> [--trigger schedule|manual] [--only <pin>...]`: plain Node, built-ins only, nothing imported from `server/`. It is the
only process that runs a job. In order:

1. Read `<dir>/<job>.md` and validate it with the same module the server uses. On a `--trigger schedule` fire with a missing, invalid or disabled
   file it appends a `refused` record and exits 0, because the dashboard may have been down when the file changed. A manual run of a disabled
   file is allowed (that is Run now on a paused job); the other two refuse manually too.
2. Take `locks/<job>.lock` by linking a complete temp file into place (it fails on an existing lock, and no reader sees it empty), pid and boot id inside.
   A live pid from this boot whose command line is `run-routine <job>` (or the pre-rename `run-schedule <job>`) makes it append
   `refused` (`running`) and exit **75**, and so does a live pid from this boot whose command line cannot be read: it may be this job's wrapper, and a
   refusal costs one fire where a takeover would run the job twice (#944). Any other lock is stale and taken over, and the reader shows that run as lost.
   `lockHolder` in `shared/routine-file.ts` is the one place that decides this, for the wrapper and for the server.
3. A scheduled fire's slot is the last one at or before the minute it starts in (`slotAt` in `shared/cron.ts`). More than 10 minutes after it, the run is
   marked `late` (never a manual one).
4. Compute the steps — with `--only`, the job's repos it names. A value is a pin's dirName (one repo), or a name or file entry that means one listed pin
   here. A name two listed pins of the job share, or one the file's own list leaves ambiguous, ends the run before its first step with
   `error: "ambiguous pin api"`; a value that is no repo of the job, or any value on a job without `foreach`, ends it with
   `error: "no pin ghost in this job"`. Both exit 1. Then append
   `start`, then per step: run the `when:` gate if the job has one (`bash -c` in the step's cwd and env, its own process
   group, killed at 60 s), then `step-start` — with a `session` only when the step will launch — launch in its own process group, wait (kill at
   `timeout`), `step-end`; then `end`. A gated-out step never mints a session id, exactly like a pin-skipped one, and neither does a step whose
   [account](#the-account) cannot run it or whose cwd is missing: those two checks run in that order before the gate, for every step, gated or not, and fail
   it unlaunched, the second as `no such cwd <path>`. A stop that lands as the gate exits 0
   still ends the step `stopped`, unlaunched.

   **A step ends with everything it started.** When the shell script, the `when:` line or `claude` exits by itself and leaves a process in its group, the
   wrapper sends the group SIGTERM, then SIGKILL after 10 s, and holds the job's lock until then. The step keeps its own result: `timeout` no longer counts, and
   a Stop in that window marks only the run `stopped`. The gate is the exception: a Stop while its leftovers are being ended makes the step `stopped`,
   whatever the gate exited with. A program that must outlive the run has to start its own session (`detached: true` in Node, or what a daemon does by
   itself); `&` and `nohup` do not do that.

   **That holds when the wrapper is killed too.** A SIGKILL skips its timers and its signal handlers, and its lock is stale at once, so the next fire would run
   beside the step it left (#944). Before its first step a run therefore starts one step watcher, `run-routine.mjs --watch-step=<grace ms>`, in a session of
   its own. The wrapper writes the open step's process group to the watcher's stdin, and 0 when the step is over. When that pipe closes with a group open, the
   watcher sends it SIGTERM, then SIGKILL after the same 10 s. In a normal run there is no group left, and it just exits. The lock does not wait for
   this: a fire inside those 10 s takes the stale lock over and can still overlap a step that ignores SIGTERM.
5. Exit 0 if every step passed, **1** if not, and an `end` with `stopped: true` and exit **143**/**130**/**129** on SIGTERM/SIGINT/SIGHUP: the signal goes
   to the current step's process group, which has 10 s to exit before SIGKILL. A usage error is **64**. An error thrown mid-run exits 1 with no `end`
   record, so the run reads as lost.

A step is `ok` when the shell exits 0, or when the claude CLI exits 0, its result has `is_error: false` and no `subtype` but `success`, and the step left no
reason in [`ROUTINE_INCOMPLETE_FILE`](#a-claude-step-that-did-not-do-its-work); `skipped` when its pin is missing or unlisted, or its `when:` gate
exits 10 (`exit: 10`, `why` the reason: the last non-blank stdout line's string `reason` when it is a JSON object, else that line, else `when: exit 10`); otherwise `failed`, which
includes `timeout` and `stopped` — a gate's other exits read `when: exit <n>`, `when: signal <SIG>` or `when: timeout`.
A claude result with `is_error: false` that fails for its subtype has the result's first line as `why`, else the subtype; one that fails for its exit has
`exit <n>` or `signal <SIG>`, since its text is what a finished session said (#1008).
`end.failed` counts every non-ok, non-skipped step, and a run is failed when `failed > 0` or `error` is set.

The claude step is `claude -p --output-format json --session-id <uuid> --name '<job> · HH:MM'` plus the model, effort, permission mode, allowed tools and max turns from the
file, the prompt on stdin. The mode is clamped to `SPAWN_MAX_PERMISSION` by `clampPermission` in `shared/routine-file.ts` (the lower rung wins, an unknown
value ranks as `auto`). With `CLAUDE_BIN` unset the run ends with `end.error` `claude cli not configured`. `--name` (the run's local start time) writes a
`custom-title` record, so the Sessions board leads with the job and shows the project as a pill; every step of one run shares the name. See [spawn](spawn.md#routine-runs-the-other-detached-launch) for how Run now launches it.

### A claude step that did not do its work

A clean exit and result say that the session ended normally, not that the job got done: a session that ends with "stopped, nothing was changed" reads the
same. So the wrapper gives each claude step the path of a file, in a temp folder of its own that is gone after the step, as `ROUTINE_INCOMPLETE_FILE`. When
the session ends and the file's first non-blank line says something, the step is `failed` with that line as `why`, its cost and tokens kept, and the failure push carries
it. No file or an empty one changes nothing, and a result with `is_error: true`, a timeout or a Stop keeps its own
reading; an error subtype or a non-zero exit gives way to the line.

A tool the session runs should write it, not the model, so that the outcome does not hang on how the model words its last message. `git-sync` does: it writes
`git-sync did not finish` when it starts, the stop when it stops, and empties the file only in the report of a complete run. A run that cleaned up but left
the trunk unsynced over uncommitted files is `failed` too, with the paths (`plugin/skills/git-sync/references/design.md` R59, R60).

### The account

Every step of a run, its `when:` gate and script steps included, runs on the dashboard's default [account](accounts.md#names-numbers-and-the-default). The
wrapper reads `accounts.json` itself, once per run, because launchd starts it without the server, and checks the folder again before each step: a step whose
account is signed out, holds another login or does not share `projects` fails with that reason instead of running elsewhere. With no account chosen it runs on the
main login unchecked, as before there were accounts. Where the file cannot be read and there are several logins, every step fails with
`the default account cannot be read from accounts.json`. The wrapper is part of the installed plugin, so a change here reaches routines after `pnpm plugin:sync`.

**The hook marker.** The child gets `CLAUDE_DASHBOARD_ROUTINE=<job>` and `--disallowed-tools AskUserQuestion`. Seven user-global hooks
(`ask-remote`, `plan-remote`, `permission-notify`, `stop-notify`, `stop-failure`, `remote-decision`, `merged-offer`) exit at once on the marker,
so a step is never held
for the answer window and never pushes "finished"; the routine's own failure push is the only one. With the question tool disallowed a step cannot stop to ask,
so a prompt that needs an answer must say what to do instead. The marker is covered in [remote-message](remote-message.md) and
[hooks-setup](../workflows/hooks-setup.md).

## The run log

`runs/<machine>.jsonl`, one JSON object per line, never under git:

| Kind | Fields |
|---|---|
| `start` | `run`, `job`, `machine`, `trigger`, `at`, `slot` (scheduled only), `late`, `steps`, `pid` |
| `step-start` | `run`, `step`, `repo`, `cwd`, `at`, `session` (only when a claude step launched) |
| `step-end` | `run`, `step`, `at`, `ms`, `exit`, `outcome` (`ok`, `failed`, `skipped`, `timeout`, `stopped`), `why`, `tail` (shell, or a step its `when:` gate ended: last 20 lines), `cost`, `tokensIn`, `tokensOut`, `turns`, `model` |
| `end` | `run`, `at`, `ms`, `ok`, `failed`, `skipped`, `stopped`, `error` (only when the run failed before its first step) |
| `refused` | `job`, `at`, `trigger`, `why` (`running`, `file gone`, `invalid: <line>: <message>`, `disabled`; old records may also say `not this machine`), `pid`, `heldBy` |

`server/lib/routine-log.ts` folds the file into `RoutineRun` (`running`, `ok`, `failed`, `lost`, `refused`). **Lost is derived at read time, never
written**: a `start` with no `end` whose pid is dead, or alive but not running `run-routine <job>`, is lost. The age rule (older than the job's timeout
times its steps plus 5 minutes) applies only where the pid cannot be checked, so a laptop that slept mid-run shows `running` until the wrapper ends it, and
an `end` that arrives later supersedes the lost reading. Runs are kept for 181 days (`RUN_RETAIN_DAYS`), except each job's newest one that is not running;
the owner deletes a rotated archive past that.

Secrets in `why`, `tail` and `error` are redacted in the fold; the file on disk keeps them ([routines](routines.md#security)). The wrapper logs at most the last
8,192 characters of a tail. When that cut falls inside its only line the fold shows no `tail`, since a secret there may have lost the name that marks it (#1009).

## The log on a job's row

A row folded open on Routines › Jobs draws the job's newest runs, one line each (`JobFold.tsx`; the line rules are in `client/src/lib/routines.ts`).
Neighbouring lines that repeat each other fold into the newest, under one rule: folding never hides a failure, a cost or a session link.

- A run joins the line above only when both are on the same calendar day of the host's zone, are `ok` and not stopped, have at least one step with every step
  `ok`, and match step for step on repo, folder (two pins can share a name) and output (`tail`).
- Never folded: a running, failed, lost or refused run, a stopped one, one with a skipped step, one with a step that has a session or a cost, and one whose
  start time cannot be read. Output is compared exactly, so a counter in it keeps lines apart: guessing which digits matter could hide a real change.
- The fold asks for 16 runs (`FOLD_RUNS`) and draws at most 8 lines (`FOLD_LINES`). It asks for no more because the answer is fetched again on every poll: 40
  runs of an hourly job over 12 repos were 176 KB (2027-01-02), which puts 16 at about 70 KB, against 13 KB for 3 runs. Where a repeat reaches the oldest
  loaded run and older ones exist, its count reads `3+`.
- What the user opened or closed is kept per run id, for every run the line holds, and a line takes the choice of its newest run that has one. So it survives
  the next poll, also when a newer repeat joins the line or the oldest loaded run drops out of it.

## Notifications

`routine-failed` is the fifth push event, next to the four session ones in [push-delivery](push-delivery.md#the-fifth-event-routine-failed). It sits under the
master switch and the desk or phone routing, has its own Settings checkbox, and is exempt from `requireAfk`, `requireRemoteAnswer` and `requireAutoMode`,
which gate interactive sessions that a 22:00 job does not have.

The owner folds the log on start, on an `fs.watch` of `runs/`, and on every poll, so a push goes out with no browser open. The same fold then checks the
backlog ticks' plan-review caps (the [`tick-capped` push](push-delivery.md#the-backlog-tick-event-tick-capped)). Each run is pushed once, tracked in memory
and in `notified.json`:

| Run | Title | Body |
|---|---|---|
| lost | `<job> · lost` | `started <time>, no end record · machine slept?` |
| refused (any `why` but `running`) | `<job> · not run` | the `why` |
| failed before its first step | `<job> · failed before start` | `end.error` |
| failed | `<job> · <n> of <N> failed` | the first failed step's `why` |

Success never pushes, and neither does a run that ended `stopped` (Stop, or SIGTERM from outside): it is marked seen and nothing is sent. A lost push is not
followed by a second one if the run later ends. On the first start, with `notified.json` absent, every run older than 24 h is marked as notified without
pushing, so installing the feature does not replay history. Only a run that ended (or, lost or refused, started) in the last 7 days can push
(`PUSH_HORIZON_MS`). The click URL is `<publicUrl>/?view=routines&run=<id>`.

## Launching on demand

`POST /api/routines/:name/run` spawns the wrapper detached with `--trigger manual`, with exactly `routineEnv(config)` as its environment, the same list an
installed job gets. It answers `202 {run}` once the wrapper has logged its `start`, or `run: null` when the log had nothing within 2 s. Its `only` holds
dirNames, never names, since two pins can share a name; the wrapper refuses a name that means two pins here. `POST /api/routines/:name/stop` sends SIGTERM to
the pid in the lock file, after the same command-line check the wrapper uses.

<!-- docs-sync:
  sources:
    - plugin/lib/run-routine.mjs
    - server/lib/routine-run.ts
    - server/lib/routine-log.ts
    - server/lib/routine-notify.ts
    - server/lib/routine-store.ts
    - server/lib/notify.ts
    - client/src/components/routines/RunNowPopover.tsx
    - client/src/components/routines/RunsList.tsx
    - client/src/components/routines/JobFold.tsx
    - client/src/lib/routines.ts
    - shared/routine-file.ts
  kind: subsystem
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->
