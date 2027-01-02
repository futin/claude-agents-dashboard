# Spawning a new session (the fourth session write path)

`POST /api/spawn` starts a detached, headless `claude -p` in a recent or pinned project; the **+ New session** form is its main caller. From the next poll on it
is an ordinary row, and you keep talking to it with the [reply window](remote-message.md) that already exists for every session.

⚠️ **That last clause has a host-side prerequisite, and it is easy to miss.** The reply window only holds if the `Stop` entry in `~/.claude/settings.json`
carries `"timeout": 630`, as [remote-message's install step](remote-message.md#install) specifies. The CLI kills a hook when its `timeout` elapses, so a missing
or too-low value ends the held turn mid-wait: the session simply stops, and a launch you meant to keep talking to degrades to one-shot. The ask and plan hooks
having `630` does not imply `Stop` does.

The three earlier session write paths — [remote-answer](remote-answer.md),
[remote-plan](remote-plan.md), [remote-message](remote-message.md) — are all
**hook-held**: a session is already running, a hook blocks on something, the browser
resolves it. The dashboard has never *initiated* anything; it has only ever answered
what a session raised. Spawn inverts that, and that inversion is the whole security
story below — this turns a read-mostly monitor into a remote code-execution surface.
The mitigating argument is that remote-message already lets a phone hand a *running*
session brand-new instructions, so the marginal capability here is "without needing one
to already be running" rather than a wholly new class of power — but the feature still
ships off by default, and the ceiling on how much damage it can do lives on the host,
never in the browser.

## Why headless `-p`, not a terminal

`open -a Terminal`/`osascript` would give you a session you can walk up to and type
into. It also needs the Mac awake with a live GUI session — and away from the machine,
which is the only case this feature exists for, you cannot see or drive a TUI at all.
Headless `-p` runs anywhere the server itself runs, writes an ordinary transcript like
any other session, and — because it fires the same global hooks a terminal session
does — inherits the `Stop` reply window for free. `AskUserQuestion` is not free: `-p` leaves
the tool out, and two flags put it back (see
[spawn-options](spawn-options.md#the-question-tool)). "For free" means *inherited*, not *guaranteed*: whatever those hooks are configured to do on this host is
what a spawned session gets. The at-desk gates are the one exception: they do not apply to headless runs, because sitting down at the keyboard gives you no
terminal to continue this session in ([remote-message](remote-message.md#the-released-status-and-the-idle-sweep)).

The cost: a headless run has no TTY, so a permission prompt has nowhere to go. That's
what forces a permission-mode *decision* on every launch
([the ladder](spawn-options.md#the-permission-ladder-and-where-the-ceiling-lives)), rather than leaving it at whatever the CLI defaults to.

The CLI mechanics, Remote Control, Close when done, the suggestion marker, the plugin trim, the own entrypoint label and the permission ladder are in
[spawn-options.md](spawn-options.md). Resuming an ended session, the two-writers measurement behind its guard, and launching in the desktop app are in
[spawn-resume.md](spawn-resume.md).

## A spawned row says `dashboard`

The pill says that this session appears in **no other list**, not the desktop app's sidebar, not `claude.ai`. It means *headless*, not *launched here*: it is
derived from the transcript's `entrypoint`, because the launch store forgets an entry when its child exits or the server restarts, and a mark that vanished then
would be worse than none. Full rules are in [session-surfaces](session-surfaces.md#what-the-dashboard-says-about-it-the-dashboard-pill).

## Project selection is a membership check, never a path

`SpawnRequest.project` is a `dirName` matched against the enumerated project list (`resolveProject`, `server/lib/management.ts`), never joined into a filesystem
path. There is no free-text cwd field, on purpose: it would break this exact guarantee. The child runs in the project's launch cwd, read off its own transcript.
A pin is what makes a project past `LOOKBACK_HOURS` launchable (#161), but it does not reach past the list's other filters: a cwd Claude made for itself or one
inside a `worktrees` / `.worktrees` dir is on no list, pinned or not, so it cannot be launched into. The one exception is a
[proposed task](#starting-a-proposed-task), whose folder comes from a transcript and not from the request.

The launch store's charter and stopping a spawned session are in [spawn-lifecycle.md](spawn-lifecycle.md).

## Starting a proposed task

A desktop session can end a turn by proposing a task for a new session; the [chat drawer](chat.md#suggested-tasks) shows it and can start it here.

| Method | Path | Codes |
|---|---|---|
| `GET` | `/api/sessions/:id/proposals` | 200 `SessionProposals`, newest first: open ones and started ones still shown; 400 bad id or path encoding; 404 unknown session; 500 the read failed |
| `POST` | `/api/sessions/:id/proposals/:taskId/start` | 200 `{sessionId}`; 400 bad id, task id or path encoding, a blocked task (`error` is the reason), or its folder is gone; 403 write gate; 404 remote answers off, spawn unavailable, unknown session, or a task this session never proposed; 409 `already started` (with `startedIn` and `sessionId` or null), `no longer open` (closed or over seven days old), or an account that cannot be used; 429 launch rail full; 500 the store cannot be read, or the write or launch failed; 503 the folder did not answer |
| `POST` | `/api/sessions/:id/proposals/:taskId/hide` | 204, also the second time; 400 ids; 403 write gate; 404 remote answers off, unknown session or task; both 409s above (a blocked task can be hidden); 500 the store cannot be read or written |

Any other method on the two `POST` routes is 405. A start on a hidden task is allowed, for a second device whose list is older.

**The request carries two ids and nothing else, and the body is never read.** The brief, the title and the folder come from the transcript, so a caller can
launch only what a session on this machine proposed, and only where that session ran. Both writes sit behind the remote-answer toggle and the write gate, and a
start also behind the spawn probe, the launch rail and the account check, as `POST /api/spawn` does.

- **Folder:** the root of the checkout holding the cwd stamped on the proposal's record (the nearest folder upwards with a `.git` entry, read from disk), else
  the cwd. It may be a linked worktree.
- **Prompt:** the brief, then the background under its own heading. The brief goes first because a slash command counts only at the start. It has its own cap of
  16,000 characters instead of the form's 4,000; over that the task is blocked, never cut (the longest of 60 seen was 4,789, 2027-01-01).
- **The rest is fixed on the server**, to what an untouched launch form sends: permission `auto` clamped by `SPAWN_MAX_PERMISSION`, no model or effort,
  remote control on, not one-shot, no plugin trim, the default account. The name is the title cut to what a session name allows.
- **Own worktree:** when the proposal asked for one, or left it out and the proposing session was in a worktree, the argv ends `--worktree <name>`. The CLI
  creates `.claude/worktrees/<name>` in the main checkout, without nesting, on a new branch cut from `origin/HEAD`, or from `HEAD` with no remote (probed
  2027-01-01). It takes no base branch, so the panel says so where that may surprise.
- **Blocked:** a task that needs the whole conversation or names another place (`cwd`, `host`, `preset`, `environment`, `repository`, a non-local `target`), an
  over-long or folderless one, and, while they last, remote answers off, spawn unavailable or an unreadable store.
- **Ignored:** the proposal's `name`, `branch_name`, `model`, `effort`, `permission_mode` and `wake_when_done`.

**Once only.** `.started-tasks.json` in the dashboard's state dir records, per task id, the session started or that the task was hidden, so a restart and a
second device agree. A start reads the transcript and the app's records again first, then checks, writes the entry and launches with no await between. A start
made in the app is seen from the app's record of the new session (`spawnedFrom.taskId`), a field Anthropic does not document; without it the start shows only
once the app's [reminder](chat.md#suggested-tasks) arrives.

- **A failed launch** reopens the task with a `startError`, until the next start or hide. A launch the store saw fail is written down with its reason, unless a
  transcript has its id: that session ran, so its task stays started and its chat shows how it ended. One that is over a
  minute old, unknown to the launch store and without a transcript (a restart, say) is worked out on each read, not written, since a slow transcript can
  still come.
- **A missing file is empty. An unreadable or malformed one** fails every start and hide with a 500 and shows every open task as blocked, because guessing could
  start a task twice. Repair or remove the file; removing it forgets what was started and hidden. A write that fails launches nothing. Entries over eight days
  old go at the next write.
- **Not covered:** a start pressed here and in the app within the same few seconds can run twice, and two dashboards sharing a state dir take no lock.

## Routine runs: the other detached launch

[Routines](routines.md)' **Run now** (`server/lib/routine-run.ts`) is the second thing the dashboard initiates, and it is not a session launch: it spawns the
plugin's `run-routine.mjs` wrapper, detached, and the wrapper launches `claude -p` for each step. Three differences from a session launch matter here:

- **The environment is `routineEnv(config)` and nothing else** (`server/lib/routine-config.ts`), the same list an installed launchd/cron job bakes, so a manual
  run and a 22:00 run see one environment. The server's own env, which can carry `CLAUDE_CODE_ENTRYPOINT` and the markers `launch` strips, never reaches the
  child.
- **The permission ceiling is the wrapper's, from the baked `SPAWN_MAX_PERMISSION`**, and `bypassPermissions` is refused outright for a routine.
- **The run is not in the launch store**, so it has no Stop control of a spawned session, and the `CLAUDE_DASHBOARD_ROUTINE` marker keeps the
  [reply window](remote-message.md) and the other hooks off it.

## Endpoints

| Method | Path | Codes |
|---|---|---|
| `POST` | `/api/spawn` | Body is `SpawnRequest` (`project`, `prompt`, optional `name`/`model`/`effort`/`permissionMode`/`remoteControl`/`oneShot`/`resume`/`surface`/`trimPlugins`/`keepPlugins`/`account`/`copy`; a malformed `trimPlugins` or `keepPlugins` turns the trim off, never a 400). 200 `{surface:'dashboard', sessionId}`, `{surface:'desktop', sessionId}` (fresh) or `{surface:'desktop'}` (hand-over) (`SpawnResponse`); 400 malformed body / `bad surface` / `bad account` / `bad copy` / `copy` without `resume` and `account` / `account` on a hand-over / unknown project / empty or oversized prompt / bad or unknown `resume` id / non-dashboard resume target / resume target with no recorded cwd, or whose recorded cwd is gone from disk (headless resume only); 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* (headless, or a fresh desktop launch) feature off; 409 resume of a still-running, already-resuming or desktop-held session (`session is still running`, `already resuming`, `session is open in the desktop app`), or an account that cannot be used ([accounts](accounts.md#starting-and-continuing)); 429 `MAX_LAUNCHING` launches already in flight (headless, or a fresh desktop launch) or the desktop rail full (hand-over); 500 spawn threw, or (desktop) `open failed`; 501 `desktop app unavailable`; 503 the resume target's folder did not answer (headless resume or copy) |
| `POST` | `/api/spawn/:id/stop` | 200 `{stopped: true}` for a still-`launching` entry, or `{stopping: true}` if that id has since become a running session (it delegates to `stopSession`); 400 bad id shape; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live launch for that id |
| `POST` | `/api/sessions/:id/stop` | 200 `{stopping: true}` (graceful) or `{stopped: true}` (`{"force": true}`); 400 bad id shape, bad path encoding, *or* a present-but-unparseable body — an absent/empty body is normal; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live session for that id; 405 + `Allow: POST` for any other method |

All three sit behind the same write gate, `refuseWrite` (`api.ts`), and the remote-answer toggle ([§Security posture](#security-posture)). Only the prompt,
`surface`, `resume`, `account` and `copy` can fail the parse; any other field the server does not recognise is dropped or clamped, so an older or a newer client
still launches. The check order, and why the write gate precedes the probe, is on `serveSpawn` and `serveTranscribe`: read both comments before reordering
either.

**The concurrency cap** (`MAX_LAUNCHING`, `server/lib/spawn.ts`) is not a security boundary: a caller with launch rights can simply prompt one session into
spawning more. It is the only rail against an *accident* (a retry loop, a double-tap), and it bounds rapid-fire POSTs, not live sessions.

## Known unknown: soft-denied tool calls with no TTY

`auto` mode was verified to complete headless without stalling: three probes (`git push`, `sudo -n true`, an out-of-scope `/etc` write) all finished with
`permission_denials: []`, because every one of them was either allowed outright or refused by the model itself before ever reaching the permission layer. What
was **not** observed is what happens when the permission layer itself *denies* a tool call in `auto`, headless. If such a call turns out to stall, the session
simply sits `idle` like any stuck session and the stop endpoint ends it. Degrades, does not wedge.

## Security posture

This is the widest write surface in the app, in the same plain terms
[remote-message](remote-message.md#security-posture) uses for its own: with the feature
on, anyone the write gate trusts — every device on your tailnet while tailnet trust is on
(the default), or anyone holding a leaked `ANSWER_TOKEN` — can start a real Claude Code session — running real tools, in a real
project directory — on this machine. That is a materially different thing from the
other three session write paths, which can only ever act on a session that is already running
and already asked for something. It is the honest reading of what "spawn" means, not an
edge case of it.

Four things bound it, and none of them is new machinery — they're the same posture the
rest of the app already takes, aimed at a bigger target:

- **The remote-answer toggle covers it, like the other three session write paths.** With the status-plate switch off, or `REMOTE_ANSWER=false`, every `POST`
  named here answers 404. That is the app's only *runtime* kill switch (`CLAUDE_BIN` is restart-scoped), so a switch that excluded the widest write path would have been
  worse than none: the user reaches for it when the posture changes (leaving the house, joining a café network) and infers coverage. It is *not* an auth
  boundary: it defaults to on, and anyone who can flip it off can flip it back on. `HealthResponse.spawnAvailable` stays a pure capability probe and is
  deliberately *not* ANDed with the toggle.
- **Off by default.** `CLAUDE_BIN` is empty out of the box — the same "unset means off"
  rule `NTFY_TOPIC` and `WHISPER_MODEL` already follow. A fresh clone cannot spawn
  anything until an operator deliberately names a binary. Empty switches off launching only: account sign-in and login renewal still run the `claude` on
  `PATH` (`claudeCommand`, `server/lib/config.ts`).
- **The ceiling, not the request, decides how much damage a launch can do.**
  `SPAWN_MAX_PERMISSION` defaults to `auto` — real tool use, but not
  `bypassPermissions`. Reaching fully unsandboxed execution needs the host owner to
  raise the ceiling on purpose; the browser can never ask its way there.
- **The write gate, same as the other three.** This machine and a trusted tailnet pass;
  a LAN client needs `ANSWER_TOKEN`, and is read-only with none set. The tailnet remains the
  intended perimeter — if you share it, turn tailnet trust off and use the token, and treat
  the token as the minimum behind a public tunnel. See [remote-access](remote-access.md).

The [plugin trim](spawn-options.md#plugin-trim-trimplugins) adds no reach. A request can only name plugins to keep, as charset-checked names, so a trim can only switch
plugins off. The `--settings` path is chosen by the server under its own state dir, and `parseSpawnRequest` drops a client-sent `settingsFile`.

## Accepted limits (deferred on purpose)

Each of the following was considered during design and deliberately left out of this
feature rather than overlooked — the next reader shouldn't re-litigate them without a
new reason:

- **No `--worktree` option on the launch form or `POST /api/spawn`.** It would keep a phone-launched session off your dirty tree. Only a
  [proposed task](#starting-a-proposed-task) gets one, when the proposal calls for it.
- **No budget cap (`--max-budget-usd`).** A real rail on an unattended run; not shipped
  unless a runaway actually happens.
- **No streamed output.** The transcript is the output, and the chat drawer already
  renders it — `--output-format stream-json` would be a second rendering path for the
  same bytes.
- **No launch form on an existing session row.** A row starts something only through **Continue on …** and **Continue a copy on …**, which send a fixed line on
  another account ([accounts](accounts.md#starting-and-continuing)); the copy is a new session. A free-typed follow-up to an *ended* dashboard session goes
  through its chat drawer ([resume](spawn-resume.md#resuming-an-ended-session-resume)).
- **A stopped launch and an orphaned one are not symmetric.** See [the stop endpoint's
  restart hole](spawn-lifecycle.md#stopping-a-spawned-session) — a detached child
  outlives a server restart by design, but the store that could `stop` it does not.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/api.ts
    - server/index.ts
    - server/lib/config.ts
    - client/src/components/SpawnPanel.tsx
    - client/src/components/sessions/atoms.tsx
    - client/src/hooks/useSpawn.ts
    - client/src/lib/spawnOptions.ts
    - client/src/lib/surface.ts
    - server/lib/proposals.ts
    - server/lib/started-tasks.ts
    - server/lib/task-launch.ts
    - server/lib/task-folder.ts
    - server/lib/archived.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
