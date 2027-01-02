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
The state move waits until the new wrapper is installed and no `.lock` is held, so no wrapper still writes to the old folder.

### Per machine since 2026-11-09

Job files used to live in a git-synced folder (`~/claude-global/routines/`) shared by every machine, with a `machines:` key saying where each one installed.
They are now per machine: the job folder is `jobs/` inside the state root (`~/.claude/routines/jobs`; inside legacy `~/.claude/schedules` or
`ROUTINES_STATE_ROOT` when those apply), resolved by `routineDirs` in `server/lib/routine-config.ts` and the same way by `plugin/lib/run-routine.mjs`. A
job runs where its file lives, so there is no `machines:` key (a leftover line is a parse error) and no `not-this-machine` refusal. A set `ROUTINES_DIR`
(or the old `SCHEDULES_DIR`) is honoured verbatim: no fallback and no import.

**The one-time import** (`server/lib/routine-import.ts`, owner only, at boot) copies the job files of the old shared folder into `jobs/`, every copy with
`enabled: false`, and leaves the old folder as it is. It runs once, so a job deleted later stays deleted. A set `ROUTINES_DIR` (or `SCHEDULES_DIR`) skips it;
one that still names the old folder also warns at boot, because files that carry `machines:` do not load.
Restart the owner before `pnpm plugin:sync`: the other way round, the old installed jobs fire the new wrapper against the old folder.

| Path | Holds | Written by |
|---|---|---|
| `ROUTINES_DIR` (default `jobs/` in the state root) | `<name>.md`, one job per file; per machine, never synced | the user, the editor drawer (owner only), the one-time import |
| `~/.claude/routines/` (the *state root*) | everything below, machine-local, never under git | |
| `jobs/` | the default job folder | see above |
| `jobs-imported.json` | `{at, from, count}`, the marker that the one-time import ran | the owner (`importSharedJobs`) |
| `runs/<machine>.jsonl` | the append-only run log; rotated to `<machine>.<yyyymmdd>.jsonl` at 20 MB, an archive deleted once past retention | the wrapper (appends), the owner (rotates, prunes) |
| `locks/<job>.lock` | the job lock: `{pid, bootId, job}` | the wrapper; the owner sweeps dead ones on start |
| `launchd/` | the plists' stdout and stderr files (mac) | reconcile creates it, launchd writes the files in it |
| `pins.json` | `[{dirName, name, path, listed}]` in pin order, what `foreach:` resolves against | the owner, on start and when pins change |
| `owner.json` | `{pid, bootId, cwd, port, at}`, the owner claim | the owner |
| `notified.json` | `{seen: {<run id>: <ms>}, floor?}`, the runs already pushed, pruned at 7 days | the owner |
| `tick-capped.json` | the [`tick-capped`](push-delivery.md#the-backlog-tick-event-tick-capped) episodes already pushed | the owner |
| `cron.env` | the baked environment, WSL only (0600) | reconcile |

`ROUTINES_STATE_ROOT` moves the whole state root; it is a verification seam, see [Test seams](#test-seams).

## The job file

One file per job. The name is the filename without `.md`, matches `[a-z0-9-]+`, and is the launchd label suffix (`com.claude-dashboard.routine.<name>`)
and the log key. `runs`, `validate`, `reconcile` and `reveal` are reserved, because they are route segments.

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
| `run` | `shell` (the body's first fenced `bash` block, run as `bash -e <tmpfile>`; see the fence rule below) or `claude` (the body is the prompt; one line starting with `/` is a skill) |
| `foreach` | absent: one step in `cwd`; `pinned`: one sequential step per pinned repo; `[a, b]`: only those pins, by name (`dirName` when two pins share a basename, or the name has a comma or a ` #` in it, which the list has no escape for) |
| `cwd` | only without `foreach`; default is the user's home folder |
| `enabled` | absent means true; `PATCH` rewrites only this line |
| `model`, `effort`, `allowed-tools`, `max-turns` | claude only, passed through to the CLI; a tool name with a comma or a ` #` cannot be written, and the drawer refuses it |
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

The `bash` block opens with three or more backticks and `bash`, and ends at the first line of exactly as many backticks, both at the margin. A script that
itself holds a line of three backticks (a heredoc that writes Markdown) needs the longer fence, or that line would end it there and the rest would never run,
with no error (#938). The drawer's Script box picks the length: one more than the script's longest line of only backticks, and it never shortens a fence. The
rule is `scriptBlock` and `scriptFenceLength` in `shared/routine-file.ts`; the parser and the form both use it.

**Run `pnpm plugin:sync` before saving a job with a longer fence.** An installed plugin from before this rule does not see that fence. It refuses the job
(```` shell job needs a ```bash block ````), unless the script holds a closed three-backtick `bash` block of its own at the margin (a heredoc with a `bash`
sample): then it runs that inner block as the job, with no error.

An unknown key is a validation error naming the key. A cron that narrows both day-of-month and weekday is an error when the validating machine is `mac`
(`parseJob(name, text, machine)`), however the fields are written. With `*/2 * 1-5` cron fires only on days that match both, but launchd starts a job when
either key matches, so that cron has no launchd form. `1 * 1`, where cron fires on either, is refused too, to keep the rule one sentence.

The parser, the writer and the validator are `shared/routine-file.ts` and `shared/cron.ts`, which the server, the client and the wrapper all run; the
wrapper's copies are generated (`pnpm plugin:gen`).

A `foreach` name that is not pinned on the running machine is skipped there (`skipped: not pinned`). A pin that is unlisted or has no path is skipped with
`pin unlisted`. No `pins.json` ends a fan-out run before its first step with `end.error` `no pins snapshot`.

## Machine identity

The machine name no longer decides where a job installs (a job runs where its file lives); it picks launchd or cron, names the run log and gates the
launchd day-of-month rule.

`ROUTINE_MACHINE` (`mac` or `wsl`) if set; any other value is shown as `bad ROUTINE_MACHINE` on the chip and installs nothing. Otherwise the detection
`~/claude-global/bootstrap.sh` uses: Darwin is `mac`, everything else is `wsl`. The wrapper resolves it from the same variable, baked into its
environment, so a file and its installed job always agree.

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

A non-owner serves jobs, runs and stats, and it never writes under the state root. The owner releases `owner.json` on clean exit and on SIGINT, SIGTERM or
SIGHUP; a crash leaves a dead pid the next start takes over.

## Reconcile: files in, OS jobs out

`server/lib/routine-reconcile.ts` plans a pure diff and applies it idempotently. **Desired** is every valid file with `enabled: true` and a `cron` other than
`manual`. **Installed** is, on mac, every plist under `~/Library/LaunchAgents/` labelled `com.claude-dashboard.routine.*`; on WSL, every line between the two
marker comments of the user's crontab:

```
# >>> claude-dashboard routines >>>
# <<< claude-dashboard routines <<<
```

The chip state is one of:

| State | Meaning |
|---|---|
| `in-sync` | nothing to do |
| `drift` | at least one install, update or remove is outstanding, e.g. launchd refused a plist; re-read from the OS, never remembered past the 5 s plan cache |
| `failed` | an apply errored, planning could not proceed, a job file could not be read, or a crontab line is too long; `error` says why |
| `pending` | the only outstanding changes are deferred because the job is running |
| `no-claude` | the only outstanding changes are claude jobs held back because `CLAUDE_BIN` is unset |
| `not-owner`, `no-plugin`, `bad-machine` | the check that stopped it |
| `cron-down` | WSL only: `pgrep -x cron\|crond` found nothing, so installed lines fire nothing |

**Pending.** On mac, `bootout` kills a running job, so an update or remove of a job whose lock is held is deferred as `pending · running` and re-runs when the
runs watcher sees the `end`. On WSL a crontab line is rewritten under a running job, which it does not touch. Two further reasons are deferred rather than
applied: `claude cli not configured` (a claude job on a machine without `CLAUDE_BIN`; it installs nothing) and `crontab line too long` (below, which also makes
the state `failed`).

**A failed read is not an absence.** A job is removed as `file gone` only when its file is not there. When the routines folder, `LaunchAgents` or an installed
plist is there but cannot be read, the plan stops as `failed` and nothing is changed. A job file that cannot be read holds its own job as
`pending · file unreadable`, installed as it was, while the other jobs are applied; the state is `failed` and `error` names the file. A lock that cannot be
read counts as held. Nothing retries by itself: the next reconcile reads again.

**wsl apply.** Rewrite only the marker block with `crontab -`, the rest of the crontab byte-identical. Unrecognised lines inside the block are removed. A
START marker with no END marker, or a `crontab -l` error other than "no crontab for", is `failed` and nothing is written. Each job line is

```
<cron> . '<state>/cron.env' && exec '<node>' '<wrapper>' '<job>'
```

and the environment is not on the line: `<state>/cron.env` (0600) holds one `export K='v'` per key, with `'` written as `'\''`. A line over **990 bytes** is
refused (state `failed`, error `crontab line too long: <names>`, because some crons truncate near 1000). A control character (`\n`, `\r`, `\0` or any other C0
character except tab) in a baked value is refused as `bad value in <KEY>` and also fails the state.

**The baked environment.** `routineEnv(config)` builds one list for both an installed job and a `/run` spawn: `PATH`, `HOME`, `USER` and `LOGNAME` as the server sees them,
`CLAUDE_BIN`, `SPAWN_MAX_PERMISSION`, `SYNC_PERMISSION_MODE`, `ROUTINE_MACHINE` and `ROUTINES_DIR`, plus `CLAUDE_CODE_ENTRYPOINT=claude-agents-dashboard`
only under `SPAWN_OWN_ENTRYPOINT` ([spawn](spawn-options.md#own-entrypoint-label)); toggling it reaches installed jobs at the next reconcile.
`CLAUDE_CONFIG_DIR` is added only where the wrapper would not settle on the server's main login by itself. `.env` values live in `Config`, never in
`process.env`, so nothing reaches a child unless it is baked.

The wrapper path baked in is the **installed** plugin's `lib/run-routine.mjs`, never the repo checkout's. It is `lib/`, not `bin/`, because Claude Code
puts every plugin's `bin/` on the Bash PATH of every session.

A run — the wrapper, the run log, the failure push and Run now — is in [routine-runs.md](routine-runs.md).

The write routes are gate-only writes ([who may write](remote-access.md#who-may-write)) and answer `409 not-owner` from a non-owner.

## Security

- Job files are code. The folder is the user's own, the wrapper runs as the user, and nothing in the dashboard elevates. The write routes are
  behind the write gate, so a tailnet viewer without trust can read jobs and runs but not create, edit, toggle, run, stop, reveal or reconcile.
- `bypassPermissions` is rejected by the validator and again by the wrapper.
- A plist's `ProgramArguments` are absolute paths and the job name, and a crontab line quotes every value; nothing from a file body reaches a shell line.
  A shell body runs as a file through `bash -e <tmpfile>`, never `sh -c` interpolation.
- Names are checked against `[a-z0-9-]+` (`NAME_RE` in `shared/routine-file.ts`; no file under `server/` keeps a copy: `test/guards/routine-name.test.ts`)
  before they touch a path, and the routines folder and the wrapper's path come from config and the installed plugin, never from a request.
- **A job file and what a run printed can hold secrets, so they leave the server redacted** (#1009). `GET /api/routines` is redacted for every peer, this
  machine included. `GET /api/routines/:name` is raw only for a peer that may write, because the editor saves what it loaded; everyone else gets
  `redacted: true` and `mtimeMs: 0`, which no file has, so a page that saves that text anyway gets `409 changed`. Only secret-shaped strings are found, so a
  secret with neither a telling name nor a known form still shows. `test/guards/config-secrets.test.ts` holds every route to this.

## Test seams

- `ROUTINES_STATE_ROOT` points the state root somewhere else so a test or a verification run never touches `~/.claude/routines/`. A server using it is
  never an owner (`ownedBy: 'seam'`), so it can read but never install anything.
- `RUN_ROUTINE_GRACE_MS` shortens the wrapper's 10 s TERM-to-KILL grace in tests; it is a process-env variable and is never baked into a job.
- `RUN_ROUTINE_WHEN_TIMEOUT_MS` shortens the 60 s `when:` gate limit the same way, and is never baked either.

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
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
