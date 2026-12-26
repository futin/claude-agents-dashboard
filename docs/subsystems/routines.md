# Routines (the Routines section)

Jobs are markdown files in a folder on this machine (default `~/.claude/routines/jobs/`, never synced). The dashboard turns them into launchd jobs (macOS) or
crontab lines (WSL), shows the ledger and the run log, and pushes a phone notification when one fails. **No scheduler runs in the server.** The OS fires
a plain-Node wrapper, `plugin/lib/run-routine.mjs`; the server installs jobs, launches one on demand and reads what the wrapper wrote. A server that is
down at 22:00 costs nothing: the job still runs, and the run shows up in the log when the server is back.

The design spec is `docs/superpowers/specs/2026-10-19-scheduled-workflows-design.md`. Where this page and the spec differ, the code and this page win;
each difference is an "Amended 2026-10-20 in implementation:" note in the spec.

**After merging a change under `plugin/` (the wrapper, `plugin/lib/*`), run `pnpm plugin:sync`.** The installed plugin is a snapshot, not a link, so
launchd and cron keep running the old wrapper until it is reinstalled; `scripts/sync-plugin.ts` then POSTs `/api/routines/reconcile {apply: true}` to a
running server so the baked wrapper path moves with the new versioned directory. `PUBLISHED_PATHS` includes `lib`, or a wrapper edit would never count as
a change.

## Renamed from Schedules (2026-10-23)

The section was called Schedules until 2026-10-23. Every name moved, and every name that persists outside the repo is still read under its old
spelling, so a machine set up before the rename keeps working untouched — the WSL machine included — until its owner moves it:

| Old | New | How the old one is still honoured |
|---|---|---|
| `SCHEDULES_DIR`, `SCHEDULE_MACHINE`, `SCHEDULES_OWNER`, `SCHEDULES_STATE_ROOT` | `ROUTINES_*`, `ROUTINE_MACHINE` | `loadConfig` and the wrapper read the old name when the new one is unset; the new one wins |
| `~/claude-global/schedules`, `~/claude-global/routines` | `~/.claude/routines/jobs` | no longer read as the job folder; the one-time import copies them in, see [Per machine since 2026-11-09](#per-machine-since-2026-11-09) |
| `~/.claude/schedules` | `~/.claude/routines` | read while only it exists; the owner renames it on start (`migrateLegacyState`) |
| `com.claude-dashboard.schedule.<name>` | `com.claude-dashboard.routine.<name>` | reconcile boots out and deletes each old-label plist, then installs the new one; a running one waits as `pending · running` |
| `# >>> claude-dashboard schedules >>>` block | `# >>> claude-dashboard routines >>>` | reconcile reads an old-marker block and replaces it in place |
| `run-schedule.mjs`, `CLAUDE_DASHBOARD_SCHEDULE` | `run-routine.mjs`, `CLAUDE_DASHBOARD_ROUTINE` | a still-running old wrapper counts as live; the hooks stay quiet under either marker |
| `schedule-failed` notify key, `?view=schedules`, `schedulesTab` / `scheduleWindow` / landing `schedules` | the `routine*` spellings | read and mapped to the new name |

The run log's `trigger: 'schedule'` value is not a name of the section — it means "fired by its cron" — and did not change.

The state move waits for two things: the new wrapper must be installed (`run-routine.mjs` found), or an old wrapper would go on appending to the old run
log; and no `.lock` may be held, or a running job would. So the order on each machine was: merge, `pnpm plugin:sync`, restart the owner server. Renaming
the `.env` keys is optional and can come any time after.

### Per machine since 2026-11-09

Job files used to live in a git-synced folder (`~/claude-global/routines/`) shared by every machine, with a `machines:` key saying where each one installed.
They are now per machine: the job folder is `jobs/` inside the state root (`~/.claude/routines/jobs`; inside legacy `~/.claude/schedules` or
`ROUTINES_STATE_ROOT` when those apply), resolved by `routineDirs` in `server/lib/routine-config.ts` and the same way by `plugin/lib/run-routine.mjs`. A
job runs where its file lives, so there is no `machines:` key (a leftover line is a parse error) and no `not-this-machine` refusal. A set `ROUTINES_DIR`
(or the old `SCHEDULES_DIR`) is honoured verbatim: no fallback and no import.

**The one-time import** (`server/lib/routine-import.ts`, boot step `job import` in `routine-boot.ts`, owner only, after the owner claim and before the
lock sweep) copies the old shared folder in once. The source is the first of `~/claude-global/routines`, `~/claude-global/schedules` (`OLD_SHARED_DIRS`)
that is a folder. Every copied file has its `machines:` key removed, `enabled: false` set, and `cwd: ~/claude-global` added when it had neither `cwd:` nor
`foreach:` (the old default was the folder's parent, the new one is home); everything else, comments included, is kept, and a file that does not parse is
still copied so it can be fixed in the drawer. The copy goes into `<state root>/.jobs-import.tmp` and is renamed to `jobs/`, so a crash leaves no
half-filled folder. `<state root>/jobs-imported.json` (`{at, from, count}`) records that it ran, and it never runs again, so a job deleted later stays
deleted. It is skipped (the result names why: `explicit-dir`, `explicit-old`, `done`, `overlap`, `jobs-exist`, `no-old`) when `ROUTINES_DIR` is set, when
the marker exists, when `jobs/` would overlap an old folder, when `jobs/` already exists (the marker is written with `count: 0`), or when there is no old
folder. A set `ROUTINES_DIR` (or `SCHEDULES_DIR`) that names one of the old shared folders is `explicit-old`: still honoured, still no import, but boot
prints a warning on stderr, since those files carry `machines:` and none of them loads. `overlap` logs a line too; the other skips are silent. The old
folder is left untouched; deleting `schedules/` from `~/claude-global` is the user's own follow-up.

**Rollout order on each machine:** merge; remove any `ROUTINES_DIR=` / `SCHEDULES_DIR=` line naming `~/claude-global/…` from the owner checkout's `.env`
(otherwise the import is skipped and every job fails to parse); restart the owner server (it imports, everything is disabled, and its reconcile removes
every installed OS job); then `pnpm plugin:sync`; then re-enable what should run here. With `plugin:sync` first, the old installed jobs would fire the new
wrapper against the old folder.

| Path | Holds | Written by |
|---|---|---|
| `ROUTINES_DIR` (default `jobs/` in the state root) | `<name>.md`, one job per file; per machine, never synced | the user, the editor drawer (owner only), the one-time import |
| `~/.claude/routines/` (the *state root*) | everything below, machine-local, never under git | |
| `jobs/` | the default job folder | see above |
| `jobs-imported.json` | `{at, from, count}`, the marker that the one-time import ran | the owner (`importSharedJobs`) |
| `runs/<machine>.jsonl` | the append-only run log; rotated to `<machine>.<yyyymmdd>.jsonl` at 20 MB, an archive deleted once past retention | the wrapper (appends), the owner (rotates, prunes) |
| `locks/<job>.lock` | the job lock: pid and boot id | the wrapper; the owner sweeps dead ones on start |
| `launchd/` | the plists' stdout and stderr files (mac) | reconcile creates it, launchd writes the files in it |
| `pins.json` | `[{dirName, name, path, listed}]` in pin order, what `foreach:` resolves against | the owner, on start and when pins change |
| `owner.json` | `{pid, bootId, cwd, port, at}`, the owner claim | the owner |
| `notified.json` | `{seen: {<run id>: <ms>}, floor?}`, the runs already pushed, pruned at 7 days | the owner |
| `cron.env` | the baked environment, WSL only (0600) | reconcile |

`ROUTINES_STATE_ROOT` moves the whole state root; it is a verification seam, see [Test seams](#test-seams).

## The job file

One file per job. The name is the filename without `.md`, matches `[a-z0-9-]+`, and is the launchd label suffix (`com.claude-dashboard.routine.<name>`)
and the log key. `runs`, `validate`, `reconcile` and `reveal` are reserved, because they are route segments. A route given a name outside the pattern
answers `400 {error: 'bad name'}` before touching the disk.

```markdown
---
cron: "0 22 * * *"
run: claude
foreach: pinned
model: opus
permission-mode: acceptEdits
timeout: 30m
---
/git-sync
```

| Key | Meaning |
|---|---|
| `cron` | five fields, local time of the machine that runs it, or `manual` (never installed; Run now only) |
| `run` | `shell` (the body's first fenced `bash` block, run as `bash -e <tmpfile>`) or `claude` (the body is the prompt; one line starting with `/` is a skill) |
| `foreach` | absent: one step in `cwd`; `pinned`: one sequential step per pinned repo; `[a, b]`: only those pins, by name (`dirName` when two pins share a basename) |
| `cwd` | only without `foreach`; default is the user's home folder |
| `enabled` | absent means true; `PATCH` rewrites only this line |
| `model`, `effort`, `allowed-tools`, `max-turns` | claude only, passed through to the CLI |
| `permission-mode` | claude only: `plan`, `acceptEdits` or `auto`, never anything else (`bypassPermissions` is refused, not clamped); absent means the baked `SYNC_PERMISSION_MODE` |
| `timeout` | `30s`, `30m` or `2h`; the wrapper kills the step after it; default 60m |
| `when` | claude only (an error on a `shell` job: `when is only for run: claude`): one shell line the wrapper runs before minting the session — exit 0 launches, 10 skips the step, anything else fails it; its own 60 s limit, never `timeout`. Read raw: no unquoting, no ` #` comment cut |

`when:` is a pre-spawn gate, so a tick with nothing to do costs a `node` call, not a Claude session. backlog-manager's tick jobs carry its peek verdict
(spec: backlog-manager `docs/superpowers/specs/2026-11-14-tick-session-review-fixes-design.md` §Fix 1b):

```yaml
when: node "$(node -p "require(process.env.HOME+'/.claude/plugins/installed_plugins.json').plugins['backlog-manager@backlog-manager-marketplace'][0].installPath")/skills/backlog-tick/tools/tick.mjs" decide --peek
```

The gate repeats every `decide` flag the job's prompt carries (`--max-prs`, `--max-plans`, `--base`, `--lock-ttl`) in the same values, or it skips ticks
the session would have worked. The wrapper does not parse the prompt to enforce that; the job file is the one place both lines live.

An unknown key is a validation error naming the key. A cron that launchd cannot express (day-of-month and weekday both restricted: cron ORs them, launchd
ANDs them) is an error when the validating machine is `mac` (`parseJob(name, text, machine)`). Step values and ranges are expanded into a list of `StartCalendarInterval` dicts. The parser, the
writer and the validator are `shared/routine-file.ts` and `shared/cron.ts`, which the server, the client and the wrapper all run; the wrapper's copies are
generated (`pnpm plugin:gen` writes `plugin/lib/*.mjs` from the list in `scripts/gen-plugin-lib.ts`, which also carries `shared/markdown-fence.ts` and
kaizen's seven server modules, and `test/guards/plugin-manifest.test.ts` regenerates and compares, so an edit to the `.ts` without regenerating fails CI).
Every reader of a job file's frontmatter — `parseJob`, the drawer's form (`client/src/lib/routineForm.ts`) and the Repos helper (`readForeach`, `setRepos`)
— finds the fence and a key line through `frontmatterFence` and `frontmatterKeyIndex` in `shared/frontmatter.ts`, so a BOM, CRLF or `foreach : pinned`
reads the same in the drawer as the server runs it. The form, `readForeach` and the drawer's permission note (`permissionNote`) take a key's value from
`readKey` in `shared/routine-file.ts`, which cuts the comment, takes off the quotes and leaves a `when:` line raw by the same rule `parseJob` uses.

A `foreach` name that is not pinned on the running machine is skipped there (`skipped: not pinned`). A pin that is unlisted or has no path is skipped with
`pin unlisted`. No `pins.json` ends a fan-out run before its first step with `end.error` `no pins snapshot`.

## Machine identity

The machine name no longer decides where a job installs (a job runs where its file lives); it picks launchd or cron, names the run log and gates the
launchd day-of-month rule.

`ROUTINE_MACHINE` (`mac` or `wsl`) if set; any other value is shown as `bad ROUTINE_MACHINE` on the chip and installs nothing. Otherwise the detection
`~/claude-global/bootstrap.sh` uses: Darwin is `mac`, everything else is `wsl`. The wrapper resolves it from the same variable, baked into its
environment, so a file and its installed job always agree. `server/lib/routine-config.ts` holds it, and the three folders, as pure functions of `Config`
and an injectable host.

## The owner

Pins, settings and the write routes are per checkout, and a second server from a worktree on another port is routine. Only one server per machine may
install OS jobs, write `pins.json` or sweep locks, so a server opts in with `ROUTINES_OWNER=true` and then takes `owner.json` if it is absent or its pid is
dead, from another boot, or reused by a process that is not a dashboard server (`server/index.ts`) — SIGKILL leaves the file behind. A pid whose
command line cannot be read counts as live. A second opted-in server that finds a live owner runs read-only.

| Server | `GET /api/routines` `owner` | Writes | Pushes |
|---|---|---|---|
| owner | `'owner'` | all | yes, and keeps `notified.json` |
| opted in, lost the claim | `{ownedBy: '<cwd>:<port>'}` | `409 not-owner` | no |
| not opted in | `{ownedBy: ''}` | `409 not-owner` | no |
| uses `ROUTINES_STATE_ROOT` | `{ownedBy: 'seam'}` | `409 not-owner` | no |

A non-owner serves jobs, runs and stats, the client hides every write control, and it never writes under the state root. The owner releases `owner.json`
on clean exit and on SIGINT, SIGTERM or SIGHUP (`stopRoutines`); a crash leaves a dead pid the next start takes over. `startRoutines` (`routine-boot.ts`) does,
in order and each step failing on its own without taking `listen` down: job import, lock sweep, pins snapshot, log rotation (rotate, then prune archives), first reconcile, reconcile watchers, then
the runs watcher that seeds and folds the log for pushes. The pins snapshot is started, not awaited: `writePinsSnapshotWhenReady` reads the pin rows only
once the startup warms `server/index.ts` kicks first have settled (#662), so the steps after it do not wait on them. The wrapper never rotates, so on every write to `runs/` the watcher runs log rotation again before it
folds: a server that stays up does not let the live file grow past 20 MB until its next restart.

## Reconcile: files in, OS jobs out

`routine-reconcile.ts` plans a pure diff and applies it idempotently. **Desired** is every valid file with `enabled: true` and a `cron` other than `manual` (the plan's removal reason for a manual file is `manual`, checked before `disabled`). **Installed** is, on mac, every plist under `~/Library/LaunchAgents/` labelled `com.claude-dashboard.routine.*`, with `launchctl print
gui/<uid>/<label>` saying whether it is loaded (exit 0 loaded, any other exit not); on WSL, every line between the two marker comments of the user's crontab:

```
# >>> claude-dashboard routines >>>
# <<< claude-dashboard routines <<<
```

Checks run in this order, and the first that applies ends planning: not-owner, bad machine, plugin not installed (`no-plugin`), a control character in a
baked value, then the diff. The diff yields changes of kind `install` (why `new` or `not loaded`), `update` (why `changed` or `env changed`), `remove` (why
the skip reason or `file gone`) and `pending`. The chip state is one of:

| State | Meaning |
|---|---|
| `in-sync` | nothing to do |
| `drift` | at least one install, update or remove is outstanding, e.g. launchd refused a plist; re-read from the OS, never remembered past the plan cache below |
| `failed` | an apply errored, planning could not proceed, or a crontab line is too long; `error` says why |
| `pending` | the only outstanding changes are deferred because the job is running |
| `no-claude` | the only outstanding changes are claude jobs held back because `CLAUDE_BIN` is unset |
| `not-owner`, `no-plugin`, `bad-machine` | the check that stopped it |
| `cron-down` | WSL only: `pgrep -x cron\|crond` found nothing, so installed lines fire nothing |

**Plan cache.** `GET /api/routines` plans through `planReconcileCached` (spec `2026-11-14-poll-path-probes-design.md` A5): concurrent polls share one
plan in flight, and a plan younger than 5 s (`PLAN_TTL_MS`) is served as is, so two tabs do not each fork a `launchctl print` per plist. An apply leaves its
post-apply plan cached; the reconcile watchers drop the cache the moment they fire, before their debounce. A plan that started before a drop, or before an
apply's plan, still answers its own callers but is not cached. `POST /api/routines/reconcile` always plans fresh. Within one plan the `launchctl print`
calls run together.

**Pending.** `bootout` kills a running job, so an update or remove of a job whose lock is held is deferred as `pending · running` and re-runs when the
runs watcher sees the `end`. Two further reasons are deferred rather than applied: `claude cli not configured` (a claude job on a machine without
`CLAUDE_BIN`; it installs nothing) and `crontab line too long` (below, which also makes the state `failed`).

**mac apply.** Write the plist (`StartCalendarInterval` from the cron, `ProgramArguments` = absolute `node`, the installed wrapper, the job name;
`WorkingDirectory` = the routines folder; stdout and stderr under `launchd/`), then `launchctl bootout` and `bootstrap gui/<uid> <plist>`.
`launchd/` is created first, because launchd never creates a log path's parent: without it every fire fails before exec and nothing is logged.

**wsl apply.** Rewrite only the marker block with `crontab -`, the rest of the crontab byte-identical. Unrecognised lines inside the block are removed. A
START marker with no END marker, or a `crontab -l` error other than "no crontab for", is `failed` and nothing is written. Each job line is

```
<cron> . '<state>/cron.env' && exec '<node>' '<wrapper>' '<job>'
```

and the environment is not on the line: `<state>/cron.env` (0600, written to a temp file and renamed) holds one `export K='v'` per key, with `'` written as
`'\''`. A line over **990 bytes** is refused (state `failed`, error `crontab line too long: <names>`, because some crons truncate near 1000). A control
character (`\n`, `\r`, `\0` or any other C0 character except tab) in a baked value is refused as `bad value in <KEY>` and also fails the state. A change in
the env file's content counts as an `update`.

**The baked environment.** `routineEnv(config)` builds one list for both an installed job and a `/run` spawn: `PATH`, `HOME`, `USER` and `LOGNAME` as the server sees them,
`CLAUDE_BIN`, `SPAWN_MAX_PERMISSION`, `SYNC_PERMISSION_MODE`, `ROUTINE_MACHINE` and `ROUTINES_DIR`, plus `CLAUDE_CODE_ENTRYPOINT=claude-agents-dashboard`
only under `SPAWN_OWN_ENTRYPOINT` ([spawn](spawn-options.md#own-entrypoint-label)); toggling it reaches installed jobs at the next reconcile.
`CLAUDE_CONFIG_DIR` is added only when the server's own folder is neither `~/.claude` nor a `~/.claude-*`: the wrapper finds those itself, and any other login
it could not know of. `.env` values live in `Config`, never in
`process.env`, so nothing reaches a child unless it is baked; without this `git`, `gh`, `pnpm` and the CLI's own plugin launches exit 127 under launchd
and cron, which hand a job no shell rc. `USER` (with `LOGNAME`, falling back to the OS account name when the server has neither) is what the `claude`
CLI looks its claude.ai login up by in the macOS Keychain; without it every claude step fails `Not logged in · Please run /login`. `RUN_ROUTINE_GRACE_MS` is a wrapper test seam and is not baked.

**Triggers.** Reconciles never overlap: one runs at a time and a trigger during one queues a single trailing re-run. They run on server start, on a
change in the routines folder, on a change to `installed_plugins.json` (a `pnpm plugin:sync` moves the wrapper's versioned directory), on `runs/` writes
while something is pending, after every save, toggle or delete, from the Reconcile button's Apply and from `pnpm plugin:sync`. `fs.watch` events are debounced
500 ms, because several files can land at once.

The wrapper path baked in is the **installed** plugin's `lib/run-routine.mjs`, never the repo checkout's. It is `lib/`, not `bin/`, because Claude Code
puts every plugin's `bin/` on the Bash PATH of every session.

A run — the wrapper, the run log, the failure push and Run now — is in [routine-runs.md](routine-runs.md).

## HTTP surface

Write routes are gate-only writes ([who may write](remote-access.md#who-may-write)) and answer `409 not-owner` from a non-owner.

| Route | Does | Errors |
|---|---|---|
| `GET /api/routines` | `{machine, dir, owner, reconcile: {state, drift, error, at}, jobs, timeZone}`, `timeZone` the host's IANA zone, on whose clock the client renders every routine time | |
| `GET /api/routines/runs?days=&job=&outcome=&runner=` | folded runs, newest first, plus `stats` for the window and the one before; `days` outside 7/30/90 reads as 30, stats ignore `outcome` | `400 bad outcome` |
| `GET /api/routines/:name` | the raw text and the parsed job | `404 no such job` |
| `PUT /api/routines/:name` | `{text, mtimeMs?}`: validate, write atomically, reconcile; `200 {job, reconcile}`. `mtimeMs` is the file's mtime when the editor opened it; a different mtime on disk refuses the write, checked on arrival and again right before the rename | `400` on a non-number `mtimeMs`, `409 {error: 'changed'}`, `422 {errors}`, `404` (also for a file deleted while the save ran), `500 validate failed` (pins unreadable), `500 write failed` |
| `POST /api/routines` | `{name, text}`, as PUT | `409 exists`, `422`, `500 validate failed`, `500 write failed` |
| `PATCH /api/routines/:name` | `{enabled: boolean}`: rewrite only the `enabled:` line, reconcile; `200 {job, reconcile}` | `422` on an unparseable file, `404`, `409 {error: 'changed'}` |
| `DELETE /api/routines/:name` | remove the file, reconcile, `200 {reconcile}`; the log stays | `404`, `500 delete failed` |
| `POST /api/routines/validate` | `{text, name?}` → `{errors, summary, nextAt}`, `nextAt` the schedule's next fire on the host's clock (null when invalid or manual), which the Schedule hint shows; read-only, outside the write gate | `500 validate failed` (pins unreadable) |
| `POST /api/routines/reconcile` | `{apply?}` → the plan; applies when `apply` | |
| `POST /api/routines/reveal` | `{name?}`: open the folder, or reveal that job's file, with `open` / `open -R`; macOS only | `400 expected {name?: string}` for a body that is not a JSON object (malformed, empty, over the cap — the connection closes), `501 reveal needs macOS`, `404 no routines folder` or `no such job`, `500 open failed` |
| `POST /api/routines/:name/run` | see [Launching on demand](routine-runs.md#launching-on-demand) | `400 bad body`, `bad-only`; `404`; `409 already-running`, `no-plugin`, `invalid`, `not-owner`; `500 spawn-failed` |
| `POST /api/routines/:name/stop` | `204` | `409 not-running` |
| `GET /api/sessions/:id/row` | one `Session` row for any id a transcript resolves, no lookback, so a run older than the Sessions window opens in the ChatDrawer | `400 bad id`, `404 no such session`, `500 transcript unreadable` |

The owner's pin routes rewrite `pins.json` after every pin change, so a fan-out job that fires straight after reads the current list.

## The Routines page

`RoutinesView` (`client/src/components/routines/`) owns the poll (`useRoutines`), the one write helper (`useRoutineWrite`, which re-polls after every
success) and the drawer; Jobs and Runs are the rail's sub-items (`routinesTab`).
The drawer guards unsaved edits: while it is dirty, Escape, the backdrop and the browser's Back all leave it open, with no prompt, and only Save, Delete or
Cancel leave. A New job drawer counts as dirty from the start. Its Kind cards never erase text: each kind keeps its own while the drawer is
open (its template the first time), a tap on the selected card does nothing, and Save writes the selected kind's alone (#889). Back re-arms after a refusal (`useBackClose`'s `rearm`), since that press spent the history entry.
A poll that lacks an open edit drawer's job (renamed or deleted elsewhere; a rename reads as a delete here) does not close it from
`RoutinesView` (#434): the drawer stays mounted on the last row it saw with `gone` set, and decides by the same rule — clean, it closes on its own; dirty,
it stays open with Save disabled and a note that the file is gone on disk, so the edits can be copied out before Cancel. A row that comes back clears
`gone`, and the `diskChanged` mtime check covers any change. That check only sees a change a poll has already delivered, so Save also sends the `mtimeMs` it
opened with and the server answers `409 changed` when the file moved since (#510); the drawer prints `the file changed on disk since it was opened`. The
server checks the mtime again at the write, since validation can wait seconds for the startup warms: a file edited meanwhile is `409 changed` too, and one
deleted meanwhile answers `404` instead of coming back (#860). A Reload that
fails says so in the drawer's disk-change warning, with the edits kept and Reload still there. Of two Reloads out at once only the newer one lands.

- **Jobs:** the stats band and the ledger, one row per file, which folds open to the job's stats and last three runs; a lost run counts as failed.
- **Reconcile** (owner only, Jobs page) applies nothing on its first click: it POSTs `/api/routines/reconcile` without `apply` and shows the dry plan
  under the toolbar (`.rtn-plan`, built by `reconcilePreview`: each change's action, name and why, or `Nothing to do`). **Apply** POSTs `{apply: true}`,
  which re-plans on the server, and closes the plan; **Cancel** closes it. Apply is disabled when only `pending` changes are planned.
- **Runs:** `RunsList`, grouped by day, filtered by outcome, runner and job; a fan-out run is one row with its steps folded, failed steps open. `SessionLink`
  fetches the row and opens the ChatDrawer, and its failure shows beside the link that was clicked. A run's error line, and a step's error line, duration,
  name and `run again` offer, read the same in Runs and in a job fold: both call `runErrLine`, `stepErrText`, `stepTook`, `stepName` and `canRunAgain` in
  `client/src/lib/routines.ts` (Runs adds `runRowErr`, a one-step run's fallback to its step's error). An ok step with output shows its last line
  instead, muted (`.rtn-out`, `stepOutLine`), so a shell routine's printed outcome reads without opening the log; `stepNote` and `runRowNote` pick
  between the two, and a one-step run's row (a fan-out of one included) carries its step's line.
- **Drawer:** `JobDrawer` shows one text two ways, switched by a `Form | File` seg in its header (Form by default). Form is `JobRows`: one summary row per
  setting the job's `run:` kind shows (Schedule, Repos, Script or Prompt, Model, Permission, Limits, Tools), one opened at a time, each control
  writing only the lines its field owns through the registry in `client/src/lib/routineForm.ts` (Schedule's six presets live in `ScheduleControl`; what a preset click or an edit shows and writes is `routineForm.ts`'s `schedulePick` / `scheduleEdit`).
  The Schedule hint's next fire is `nextFire` in `client/src/lib/routines.ts`: the host's `nextAt` wins, and the browser-zone reading only fills in until
  it arrives. Every routine time on the page — the hint, the ledger's Next and last-run lines, the Runs list's day groups and clocks, a fold's kicker —
  renders on the host's clock (`/api/routines`' `timeZone`), so it agrees with the cron text beside it when the browser sits in another zone.
  Limits owns `max-turns`, `timeout` and, on a claude job, `when:` as a plain Gate input that reads and writes the line raw (a summary of `gated` when
  set). A `/validate` error shows inside the row that owns its line and turns that row's summary red; the rest show under the rows. A value the form cannot show
  reads `edit in File`. File is the raw textarea. The text is validated on each keystroke (debounced) in both views; a New job's **Save and install**
  writes `enabled: true` and **Save, keep paused** writes `false`, a New job whose schedule is Manual has a single **Save** (`enabled: true`; nothing
  installs either way), and an edit has one **Save and reconcile**, which writes the text as it stands.
  In both views, a claude job that runs at `acceptEdits` or `auto` shows one amber note, `permissionNote` (`client/src/lib/routines.ts`), under the
  form or the textarea; the Permission row carries no copy of its own (#672). The mode is the runner's own pick (`routinePermission` in
  `client/src/lib/routines.ts`): the file's `permission-mode`, else the host's `SYNC_PERMISSION_MODE`, clamped to `SPAWN_MAX_PERMISSION`, both read
  off `/api/health`. `plan` shows nothing.
- **Run now:** `RunNowPopover` lists the job's pins with each one's last outcome (a sheet on a phone). A pin is identified by its dirName, never its name, which
  two pins can share: the popover's Run and a step's `run again` (`runAgainOnly`, which finds the pin by the step's cwd) are `/run` with `only: [dirName]`, and
  a last outcome is looked up by the pin's path. A name stands in for a folder only where it cannot start a run in another one: a step whose folder is no
  pin's, or not known to be one because the pins are not read yet, offers no `run again`, and an outcome found by name (the repo may have moved) shows on the
  row but is left out of "Run the N failed". Where two rows have the same name, each shows its path beside it, in the drawer's repo chips too, and the
  drawer writes such a pick as its dirName (`fileEntry`). `matchPin` in `shared/routine-file.ts` is the one lookup of a file entry, for the validation, the
  wrapper and the client. "Run now on one repo" and `run again` are offered while the job file has a `foreach`, whatever its last run looked like.
  `test/guards/pin-identity.test.ts` reads the source line by line and fails on the usual spellings of a lookup by name outside the functions it lists, and on
  a component's own `foreach` null test. Its cases show which spellings it catches; any other passes it, such as a destructured name or a lookup split over
  lines.

Write controls render only for the owner. They stay drawn but disabled when the network is read-only or the Answer token is missing, with the reason in
`.git-sync-note`. `routineWindow` (7, 30 or 90, default 30) is a device setting ([settings](settings.md)), and so are `routinesTab` and the Runs filters
(`routineRunFilters`), so a reload keeps all three. A deep link
`?view=routines&run=<id>` lands on Runs with that run's fold open, and `?view=routines` alone on Jobs ([view-persistence](view-persistence.md)). The
scroll to that run waits until it is in the list, so widening the window or clearing a filter still reaches it; until then a muted note says
`The linked run is not in the last <n>d[ that match the filters].` (`focusRunNote`), with a `Clear filters` link when a filter is set.
A job fold's `all runs →` link (`JobFold`) switches the rail to Runs, filtered to that job.
Writes in flight are a set of keys (`run:<name>`, `toggle:<name>` …; `busyAdd` / `busyRemove`), so each control stays disabled until its own write settles,
however many overlap, and `send` refuses a key already in flight without fetching. A step's `session →` stays a button after a failed open, with the
failure text beside it; the next click clears it and retries.
All class names are `.rtn-` prefixed and colours are theme tokens.

## Security

- Job files are code. The folder is the user's own, the wrapper runs as the user, and nothing in the dashboard elevates. The write routes are
  behind the write gate, so a tailnet viewer without trust can read jobs and runs but not create, edit, toggle, run, stop, reveal or reconcile.
- `bypassPermissions` is rejected by the validator and again by the wrapper.
- A plist's `ProgramArguments` are absolute paths and the job name, and a crontab line quotes every value; nothing from a file body reaches a shell line.
  A shell body runs as a file through `bash -e <tmpfile>`, never `sh -c` interpolation.
- Names are checked against `[a-z0-9-]+` (`NAME_RE` in `shared/routine-file.ts`, the one copy: `test/guards/routine-name.test.ts`) before they
  touch a path, and the routines folder and the wrapper's path come from config and the installed
  plugin, never from a request.

## Test seams

- `ROUTINES_STATE_ROOT` points the state root somewhere else so a test or a verification run never touches `~/.claude/routines/`. A server using it is
  never an owner (`ownedBy: 'seam'`), so it can read but never install anything.
- `RUN_ROUTINE_GRACE_MS` shortens the wrapper's 10 s TERM-to-KILL grace in tests; it is a process-env variable and is never baked into a job.
- `RUN_ROUTINE_WHEN_TIMEOUT_MS` shortens the 60 s `when:` gate limit the same way, and is never baked either.
- `setRoutineRunner` (reconcile's launcher for `launchctl`, `crontab`, `pgrep`) and `setSpawner` (the same seam `spawn.ts` uses) are how every server
  test fakes the OS; `startRoutines` takes its `deps` for the same reason; the log reader and `Probe` (pid liveness) take injected readers.

<!-- docs-sync:
  sources:
    - server/lib/routine-config.ts
    - server/lib/routine-store.ts
    - server/lib/routine-reconcile.ts
    - server/lib/routine-run.ts
    - server/lib/routine-log.ts
    - server/lib/routine-notify.ts
    - server/lib/routine-boot.ts
    - server/lib/routine-import.ts
    - server/lib/open-folder.ts
    - server/lib/notify.ts
    - server/api.ts
    - server/index.ts
    - shared/types.ts
    - shared/cron.ts
    - shared/routine-file.ts
    - plugin/lib/run-routine.mjs
    - scripts/sync-plugin.ts
    - scripts/gen-plugin-lib.ts
    - client/src/components/routines/RoutinesView.tsx
    - client/src/hooks/useRoutines.ts
    - client/src/hooks/useRoutineRuns.ts
    - client/src/hooks/useRoutineWrite.ts
    - client/src/lib/routines.ts
    - client/src/lib/deepLink.ts
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->
