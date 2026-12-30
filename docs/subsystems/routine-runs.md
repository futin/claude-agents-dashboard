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
   `lockHolder` in `shared/routine-file.ts` is the one place that decides this, as `live`, `stale` or `unknown`, for the wrapper and for the server: the lock
   sweep removes only a `stale` lock, Stop signals only a `live` holder, and reconcile treats anything but `stale` as a running job. The boot id is
   `sysctl -n kern.bootsessionuuid` on mac and `/proc/sys/kernel/random/boot_id` on WSL: a UUID per boot, never the boot time, which macOS moves with the
   wall clock, so that a live lock read as another boot's (#853). A lock still holding the old all-digits id counts as this boot's, and the pid and
   command-line test decides. The wrapper and the server (`bootId()` in `routine-store.ts`) both run
   `sysctl` with a 2 s timeout and memoise the first non-null id for the process, since the boot id cannot change under a running process (#721); a null
   is not kept, so a failed read is retried. `test/guards/exec-timeout.test.ts` fails on an `execFileSync` in either file without a `timeout` and `killSignal: 'SIGKILL'`,
   and on a boot id compared by hand in any file under `server/`, `shared/` or `plugin/lib/`. In the same folders it fails on a call of `isWrapperCommand`,
   `sameBoot` or `wrapperAlive` outside `shared/routine-file.ts`, except the calls its `PART_CALLS` lists, which judge no lock. That is all it sees of a second
   lock decision: one that calls none of the three, such as a bare `process.kill(pid, 0)` on a lock's pid, passes, so ask `lockHolder`.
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
value ranks as `auto`), the one function the drawer's permission note also calls. With `CLAUDE_BIN` unset the run ends with `end.error`
`claude cli not configured`. `--name` (the run's local start time) writes a `custom-title` record, so the Sessions board leads with the job and shows the
project as a pill; every step of one run shares the name. See [spawn](spawn.md#routine-runs-the-other-detached-launch) for how Run now launches it.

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

**The hook marker.** The child gets `CLAUDE_DASHBOARD_ROUTINE=<job>` and `--disallowed-tools AskUserQuestion`. Six user-global hooks
(`ask-remote`, `plan-remote`, `permission-notify`, `stop-notify`, `stop-failure`, `remote-decision`) exit at once on the marker, so a step is never held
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
an `end` that arrives later supersedes the lost reading. A dead answer is confirmed by a re-read: the wrapper appends `end` before it exits, so a read
that probed a pid dead syncs the log once more, and an `end` that landed between the first sync and the probe makes the run `ok`/`failed` in that same
read — never a transient `lost`, nor its push. A refusal gets the id `refused-<machine>-<job>-<epoch ms>`. The reader is incremental, keeping an
inode and byte offset per file: a file rotation renamed keeps its offset under the new name, a file that vanished or shrank in place rebuilds the whole
fold from 0, and a torn last line stays unread until its newline arrives.

The fold is bounded (spec `2026-11-14-poll-path-probes-design.md` A4, A6, A7). The liveness answer is memoised per run: `false` for good, `true` and
`null` for 10 s (`LIVENESS_TTL_MS`), so a poll does not fork a `ps` per unfinished run; the `ps` itself has a 2 s timeout. Retention is 181 days
(`RUN_RETAIN_DAYS`, twice the 90-day window for `prev`, plus one): a rotated archive stamped before the cutoff is not read unless the reader already
tracks it, and the owner deletes it (`pruneArchives`, with each log rotation). A tracked archive that vanishes past the cutoff is dropped without the
rebuild a vanished file otherwise costs, since every run in it is one the fold forgets anyway. After each read, runs that started before the cutoff are dropped from the fold, except each job's newest run that is
not running, of any state, which is its `last` row. A finished run is built once and reused until a record for it arrives. Stats are over 7, 30 or 90 whole local days (`ROUTINE_WINDOWS`), built from
calendar arithmetic so a DST change cannot shift a run across a day, with the previous window of the same length beside it; refusals are not runs.

## Notifications

`routine-failed` is the fifth push event, next to the four session ones in [push-delivery](push-delivery.md#the-fifth-event-routine-failed). It sits under the
master switch and the desk or phone routing, has its own Settings checkbox, and is exempt from `requireAfk`, `requireRemoteAnswer` and `requireAutoMode`,
which gate interactive sessions that a 22:00 job does not have. `sendRoutineEvent` in `notify.ts` takes the run instead of a session id.

The owner folds the log on start, on an `fs.watch` of `runs/`, and on every poll, so a push goes out with no browser open. The same fold then checks the
backlog ticks' plan-review caps (`foldTickCaps`, the [`tick-capped` push](push-delivery.md#the-backlog-tick-event-tick-capped)), each in its own try/catch so
one failing never stops the other. `notifyRoutineRuns` pushes each run once, tracked in memory and in `notified.json`:

| Run | Title | Body |
|---|---|---|
| lost | `<job> · lost` | `started <time>, no end record · machine slept?` |
| refused (any `why` but `running`) | `<job> · not run` | the `why` |
| failed before its first step | `<job> · failed before start` | `end.error` |
| failed | `<job> · <n> of <N> failed` | the first failed step's `why` |

Success never pushes, and neither does a run that ended `stopped` (Stop, or SIGTERM from outside): it is marked seen and nothing is sent. A lost push is not
followed by a second one if the run later ends. On the first start, with `notified.json` absent, `seedRoutineNotify` marks every run older than 24 h as
notified without pushing, so installing the feature does not replay history. The click URL is `<publicUrl>/?view=routines&run=<id>`.

The fold reaches back 181 days, far past the push horizon, so the dedupe is bounded by age, not by count. Only a run whose end, or for a lost
or refused run whose start, falls within `PUSH_HORIZON_MS` (7 days) can push. Each id in `notified.json` carries that time and is pruned once it passes the
same 7 days, so the ledger always covers every run the fold can offer. The 2000-id cap is a backstop: past it the oldest ids go and `floor` rises to the
newest dropped time, and nothing at or before `floor` pushes. The first shape, a plain `{ids: [...]}` list, is read as ids stamped with the load time.

## Launching on demand

`POST /api/routines/:name/run` spawns the wrapper detached with `--trigger manual` through `spawn.ts`'s `spawnProcess`, with exactly `routineEnv(config)` as
its environment, then reads the run id back from the log for up to 2 s (`READBACK_MS`) and answers `202 {run}` (`RoutineRunResponse`); `run` is `null` if the
log had nothing yet, and the page then says under the toolbar that the job has not reported a start (`runNowNote`). A wrapper that could not be spawned at all
is `500 spawn-failed`, at once.
Only records carrying the spawned child's pid count, because two overlapping requests can both pass the lock check before either wrapper locks: the one whose
wrapper loses the lock answers `409 already-running` from that wrapper's `refused` record instead of the other's run id. Any other refusal still reads as
`run: null`, and so does this one against an installed wrapper older than the `pid` on `refused`.
A missing or empty body, or a body without `only`, is a whole run. An `only` that is not an array of non-empty strings, is `[]`, has more than 200 entries
(`ONLY_MAX`), or has an element starting with `--` or containing a control character is `400 bad-only` and nothing spawns (one leading `-` is a dirName);
a body that is not valid JSON is `400 bad body`. The client sends dirNames, since two pins can share a name; a name that means two pins here passes this
check and is refused by the wrapper.
`POST /api/routines/:name/stop` sends SIGTERM to the pid in the lock file after the same command-line check the wrapper uses.

**Run now:** `RunNowPopover` lists the job's pins with each one's last outcome (a sheet on a phone). A pin is identified by its dirName, never its name, which
two pins can share: the popover's Run and a step's `run again` (`runAgainOnly`, which finds the pin by the step's cwd) are `/run` with `only: [dirName]`, and
a last outcome is looked up by the pin's path. A name stands in for a folder only where it cannot start a run in another one: a step whose folder is no
pin's, or not known to be one because the pins are not read yet, offers no `run again`, and an outcome found by name (the repo may have moved) shows on the
row but is left out of "Run the N failed". Where two rows have the same name, each shows its path beside it, in the
[job drawer](routines.md#the-routines-page)'s repo chips too, and the drawer writes such a pick as its dirName (`fileEntry`), as it
does a name that a `[a, b]` list cannot hold (`isListable`: a comma, a ` #`, quotes around it). `matchPin` in
`shared/routine-file.ts` is the one lookup of a file entry, for the validation, the wrapper and the client. "Run now on one repo" and `run again` are offered
while the job file has a `foreach`, whatever its last run looked like. `test/guards/pin-identity.test.ts` reads the source line by line and fails on the usual
spellings of a lookup by name outside the functions it lists, and on a component's own `foreach` null test. Its cases show which spellings it catches; any other
passes it, such as a destructured name or a lookup split over lines.

**Runs:** `RunsList`, grouped by day, filtered by outcome, runner and job; a fan-out run is one row with its steps folded, failed steps open. The page holds the
newest 100 runs, because the list goes out again on every poll and the window grows with the log (#1007). When more match, the legend says
`showing 100 of <matched>` beside `Show 100 more`, up to the server's 1000; from there it says to pick a job or a shorter window. A changed filter or window
starts at 100 again, and a linked run older than the page is sent with it (`focus`). `SessionLink`
fetches the row and opens the ChatDrawer, and its failure shows beside the link that was clicked. A run's error line, and a step's error line, duration,
name and `run again` offer, read the same in Runs and in a job fold: both call `runErrLine`, `stepErrText`, `stepTook`, `stepName` and `canRunAgain` in
`client/src/lib/routines.ts` (Runs adds `runRowErr`, a one-step run's fallback to its step's error). An ok step with output shows its last line
instead, muted (`.rtn-out`, `stepOutLine`), so a shell routine's printed outcome reads without opening the log; `stepNote` and `runRowNote` pick
between the two, and a one-step run's row (a fan-out of one included) carries its step's line. That line is all of a `tail` the server sends: the fold
(`server/lib/routine-log.ts`) cuts it to the last non-blank line, at most 500 characters, and the log file keeps the whole tail. Secrets are redacted in the
fold, before the cut, in `tail`, `why` and `error` alike; the file on disk keeps them ([routines](routines.md#security)). Of a line longer than the 8,192
characters the wrapper logs, the fold shows the end, since a secret where the wrapper cut it may have lost its name.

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
    - client/src/lib/routines.ts
    - shared/routine-file.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
