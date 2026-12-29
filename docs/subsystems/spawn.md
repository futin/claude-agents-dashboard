# Spawning a new session (the fourth session write path)

The Board card's **+ New session** button starts a brand-new Claude Code session from the
dashboard: pick a recent (or pinned) project, write or dictate a prompt, tap `Launch`. The server
spawns a detached, headless `claude -p` in that project's directory; the session
appears in the list a poll or two later (usually under 3s), and from then on it's an
ordinary row — you keep talking to it with the [reply window](remote-message.md) that
already exists for every session.

⚠️ **That last clause has a host-side prerequisite, and it is easy to miss.** The reply
window only holds if the `Stop` entry in `~/.claude/settings.json` carries a `timeout`
high enough to cover it — `"timeout": 630`, exactly as
[remote-message's install step](remote-message.md#install) specifies. The CLI kills a hook
when its `timeout` elapses, so a missing or too-low value ends the held turn mid-wait: the
session simply stops, and a reply that lands afterwards finds nothing (404 → the panel
says "gone"). Nothing about spawning changes that — it inherits the window as-is — but a
launch you intended to keep talking to degrades to one-shot, which is the difference
between this feature and half of it. **Check that entry before relying on the round
trip**; the ask (`PreToolUse`/`AskUserQuestion`) and plan hooks having `630` does not imply
`Stop` does. This is the design spec's Risk 4. Editing that file is a host-side step, on
purpose outside this repo.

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
[spawn-options](spawn-options.md#the-question-tool)). One deliberate exception for both:
the *at-desk* gates do not apply to headless runs — the hooks still offer the turn or the
question and the server's idle sweep skips their holds, because sitting down at the
keyboard gives you no terminal to continue this session in (see
[remote-message](remote-message.md#the-released-status-and-the-idle-sweep)). "For free" means
*inherited*, not *guaranteed*: whatever those hooks are (or aren't) configured to do on
this host is what a spawned session gets — see the `Stop` `timeout` warning at the top.

The cost: a headless run has no TTY, so a permission prompt has nowhere to go. That's
what forces a permission-mode *decision* on every launch
([the ladder](spawn-options.md#the-permission-ladder-and-where-the-ceiling-lives)), rather than leaving it at whatever the CLI defaults to.

The CLI mechanics, Remote Control, Close when done, the suggestion marker, the plugin trim, the own entrypoint label and the permission ladder are in
[spawn-options.md](spawn-options.md). Resuming an ended session, the two-writers measurement behind its guard, and launching in the desktop app are in
[spawn-resume.md](spawn-resume.md).

## A spawned row says `dashboard`

Once the launch is adopted it is an ordinary row — which was the problem: nothing on it
said that this session appears in **no other list**, not the desktop app's sidebar (RC or
not), not `claude.ai`. So `Session.surface`
(`local | dashboard | cloud`) carries that, and a `sdk-cli` transcript — what `-p` writes
— renders a cyan `dashboard` pill on the row and in the chat modal's sidecar facts, until the desktop app imports the session (`desktopOwned`).
A failed hand-over relabels it `hand-over failed` (`handOverFailed`).

It is derived from the transcript's `entrypoint` field, not from this module's store: the
store drops an entry at adoption by charter, and a mark that vanished three seconds after
launch (or on the next `tsx watch` restart) would be worse than none. The consequence is
that `dashboard` means *headless*, not *launched here* — any other SDK launcher on this
machine reads the same, and the pill's claim is still true for it. Full rules, including
why the newest record wins, are in [session-surfaces](session-surfaces.md#what-the-dashboard-says-about-it-the-dashboard-pill).

## Project selection is a membership check, never a path

`SpawnRequest.project` is a `dirName`, resolved through the same `resolveProject`
[configs](configs.md) already uses for its own `dirName` query param, against
`listRecentProjects`'s enumerated list (`server/lib/management.ts`) — never
joined into a filesystem path. That list includes every pinned project whatever its age (#161),
so a pin is what makes a project past `LOOKBACK_HOURS` launchable; the sheet's `Not listed? Show
older projects` disclosure pins one and selects it. A pin does not reach past the list's other filters, though: a cwd Claude made for itself (a
scratchpad, a scratch workspace, a dir under `~/.claude`; `pinResolveOptions` passes `defaultClaudeRoots()`) or one inside a `worktrees` / `.worktrees` dir
(`unlistedReason`) is on no list, pinned or not, so it cannot be launched into. An unknown name is a 400, not a lookup that might escape
somewhere unexpected. The project's `cwd` (read off its own most-recent transcript, not
user input — its launch cwd, not whatever that session later chdir'd into) becomes the
child's working directory; there is no free-text cwd field, on
purpose — it would violate this exact guarantee.

The launch store's charter and stopping a spawned session — the lifecycle, the signal guard, SIGTERM then SIGKILL, `stopState`, `processLive` and the two stop
routes — are in [spawn-lifecycle.md](spawn-lifecycle.md).

## The launch form is a modal

It used to be a `.qpanel` in the wait panels' chrome, but that family is for *holds*, and a launch is a compose surface opened on purpose. So it floats like the
chat modal (`.claude/DESIGN.md` §8.7, mock `#spawn`): `.spawn-back` scrim, a 620 px `.spawn` sheet, full-screen below `md` (768 px — see
[breakpoints](breakpoints.md)).

Inside it is one column read top to bottom, the one shape that needs no second layout for a phone: **open in** (Dashboard or Desktop, only when both are
offered), the account (only when there is [a choice](accounts.md#starting-and-continuing)), project with its `Show older projects` picker, prompt (with its
4 000 counter), name, model / effort / permission as a triplet, **Remote control**, then **Close when done**. The mic is in the foot, beside Cancel and Launch.
Picking Desktop locks the last two at Off and On, because [a desktop launch forces them](spawn-resume.md#launching-in-the-desktop-app). The request names
`surface` only for Desktop and `account` only when that select shows. Two rules are worth stating because they are easy to break:

- **No exit unmounts a launch in flight, and no stray exit drops a typed or dictated prompt.** ✕ goes
  through `close()`, which refuses while `pending` — the same guard `Cancel` has always
  carried; without it a stray tap would unmount the component holding the in-flight
  request's own `pending` flag. Escape, the scrim and the browser's back go through
  `useOverlayExit` ([chat-panels](chat-panels.md#the-pinned-panels-own-shapes)), which also refuses while the prompt holds
  non-whitespace text (#434) or a dictated take is being recorded or transcribed (#945, [dictation](dictation.md)), so only ✕ and `Cancel` discard either;
  the name field alone does not hold the panel open. A refused back arms itself again.
- **The boolean is the board's pill switch**, the `.set-seg` Off/On Settings already
  draws, not a second toggle shape invented for this modal. `remoteControl` still
  defaults ON: a launch from here is phone-first, which is exactly when account
  visibility is wanted. **Close when done** (`oneShot`) is a second row of the same shape, default off and
  not persisted; it is sent only when on, so an untouched form posts the same body as before.

The one thing the modal shows that the panel did not: when the host sets a ceiling, the
permission triplet carries a line under it naming that ceiling
(`host ceiling · <mode> or below (SPAWN_MAX_PERMISSION)`) instead of hiding the reason in
a `title` attribute.
Model and effort start at the per-device Settings defaults (`spawnDefaultModel`/`spawnDefaultEffort`, `client/src/lib/settings.ts`), where `''` means send no
flag and let the CLI decide. A reply goes through `spawnOutcome` (`client/src/lib/spawnResponse.ts`, applied by `useSpawn`): a 403 `read-only from this network`
sets `readOnly` and shows `READ_ONLY_TEXT` instead of a token prompt, a [request-guard](remote-access.md#browser-side-guards) 403 shows the server's own text,
also with no prompt, and a 200 whose body does not parse shows `The launch reply could not be read — check
Sessions before trying again.`, never `Launch failed`, because the server answers 200 only after the launch returned, so the session may be running. Git Sync
drops its `couldn't start` wording for that reply for the same reason, and also when no answer came or a failure carried no text of the server's own
(`mayHaveRun`).

## Routine runs: the other detached launch

[Routines](routines.md)' **Run now** (`POST /api/routines/:name/run`, `server/lib/routine-run.ts`) is the second thing the dashboard initiates, and it is
not a session launch: it spawns the plugin's `run-routine.mjs` wrapper under `process.execPath`, detached with stdio ignored, `--trigger manual`, and the wrapper
is what launches `claude -p` for each step. It goes through `spawn.ts`'s exported `spawnProcess`, so `setSpawner` — the seam this file's tests use — is also the
one seam for it, and nothing about `launch`'s own contract changes. Three differences from a session launch matter here:

- **The environment is `routineEnv(config)` and nothing else** — `PATH`, `HOME`, `USER`, `LOGNAME`, `CLAUDE_BIN`, `SPAWN_MAX_PERMISSION`, `SYNC_PERMISSION_MODE`, `ROUTINE_MACHINE`,
  `ROUTINES_DIR`, `CLAUDE_CODE_ENTRYPOINT` under [`SPAWN_OWN_ENTRYPOINT`](spawn-options.md#own-entrypoint-label), and `CLAUDE_CONFIG_DIR` where the wrapper
  would not settle on the server's
  main login by itself — the same list an installed launchd/cron job bakes, so a manual run and a 22:00 run see one environment. The server's own env, which carries
  `CLAUDE_CODE_ENTRYPOINT` and the markers `launch` strips, never reaches the child.
- **The permission ceiling is the wrapper's, from the baked `SPAWN_MAX_PERMISSION`**, applied with the same clamp as `clampPermission` — except `bypassPermissions`
  is refused outright for a routine, never clamped down (the validator and the wrapper both say so).
- **The row is a normal one afterwards.** Each claude step runs with a `--session-id` the run log records, so its transcript opens in the chat drawer like any
  other; the run is not a `dashboard`-surface spawn and is not in `listLaunching`. The `CLAUDE_DASHBOARD_ROUTINE` marker keeps the [reply window](remote-message.md)
  and the other hooks off it.

## Endpoints

| Method | Path | Codes |
|---|---|---|
| `POST` | `/api/spawn` | Body is `SpawnRequest` (`project`, `prompt`, optional `name`/`model`/`effort`/`permissionMode`/`remoteControl`/`oneShot`/`resume`/`surface`/`trimPlugins`/`keepPlugins`/`account`/`copy`; a malformed `trimPlugins` or `keepPlugins` turns the trim off, never a 400). 200 `{surface:'dashboard', sessionId}`, `{surface:'desktop', sessionId}` (fresh) or `{surface:'desktop'}` (hand-over) (`SpawnResponse`); 400 malformed body / `bad surface` / `bad account` / `bad copy` / `copy` without `resume` and `account` / `account` on a hand-over / unknown project / empty or oversized prompt / bad or unknown `resume` id / non-dashboard resume target / resume target with no recorded cwd, or whose recorded cwd is gone from disk (headless resume only); 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* (headless, or a fresh desktop launch) feature off; 409 resume of a still-running, already-resuming or desktop-held session (`session is still running`, `already resuming`, `session is open in the desktop app`), or an account that cannot be used ([accounts](accounts.md#starting-and-continuing)); 429 `MAX_LAUNCHING` launches already in flight (headless, or a fresh desktop launch) or the desktop rail full (hand-over); 500 spawn threw, or (desktop) `open failed`; 501 `desktop app unavailable` |
| `POST` | `/api/spawn/:id/stop` | 200 `{stopped: true}` for a still-`launching` entry, or `{stopping: true}` if that id has since become a running session (it delegates to `stopSession`); 400 bad id shape; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live launch for that id |
| `POST` | `/api/sessions/:id/stop` | 200 `{stopping: true}` (graceful) or `{stopped: true}` (`{"force": true}`); 400 bad id shape, bad path encoding, *or* a present-but-unparseable body — an absent/empty body is normal; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live session for that id; 405 + `Allow: POST` for any other method |

All three sit behind the same write gate, `refuseWrite` (`api.ts`), that every route behind the write gate
uses — this machine and a trusted tailnet pass with no token, anyone else needs
`ANSWER_TOKEN` (read-only when none is set) — and behind the same remote-answer toggle (below).

**The concurrency cap.** `MAX_LAUNCHING` (4, in `server/lib/spawn.ts` beside the other
caps, read through `launchRailFull()` there) is the headless rail, checked once the request is parsed and before any project or transcript work — with two
exceptions, both awaits that have to come before the count: a trimmed fresh launch resolves its project, its account and the plugin inventory ([§Plugin
trim](spawn-options.md#plugin-trim-trimplugins)), and a copy reads the original's status — (it used to run before the body was read; the
`surface` in the body now decides which rail applies, so the body comes first). The desktop surface has its own rail,
in [spawn-resume](spawn-resume.md#launching-in-the-desktop-app). It is **not** a security boundary — a
caller with launch rights can simply prompt one session into spawning more — it is the
only rail against an *accident*: a retry loop, a flaky phone connection, a double-tap
that beats React's re-render. Each launch is a real `claude` process on the account's real
quota, and nothing else bounds the count: the store's only reaper is a client poll, and
the client's own guard is a `pending` flag in one browser tab.

What it counts is narrow on both axes, and both are deliberate:

- **`'launching'` rows only.** `listLaunching()` also returns `failed` ones — they linger
  for `FAIL_TTL_MS` (5 minutes) purely so the UI can explain itself, and they hold no
  process. Letting them hold a slot would lock a user out of launching for five minutes
  after four transient failures, behind a 429 that explains nothing. The rail bounds
  concurrent *processes*, so it counts those.
- **The pre-adoption window only** — the ~3s until `adoptLaunched` sees the id on disk. So
  it bounds **rapid-fire POSTs**, not live sessions: ten launches a minute apart all
  succeed, because each has left the store before the next arrives. Capping live sessions
  would need the session registry this store deliberately is not. A resume is never adopted, so it counts for its first `RESUME_RAIL_MS` (3s) instead
  (#764, [§Resuming](spawn-resume.md#resuming-an-ended-session-resume)).

`serveSpawn`'s check order: is the switch on (`getState`) → who's asking (`refuseWrite`) → read the body → is the request usable (`parseSpawnRequest`,
pure — it decides fresh-vs-resume *and* headless-vs-desktop) → then, per surface:

- **Headless:** is the feature configured (`probeSpawn`, 404 `spawn unavailable`) → for a trimmed fresh launch only, resolve the project and the account and
  await the plugin inventory ([§Plugin trim](spawn-options.md#plugin-trim-trimplugins)) → for a copy only, await the original's `sessionStatus` → for a resume or a copy, await the answer
  about its folder (`askResumeFolder`) → is anything already in
  flight (`MAX_LAUNCHING`, 429) → the filesystem
  step for the chosen shape: `resolveSpawnProject` (`resolveProject`) for a fresh launch, `resumeTarget` (the transcript hunt plus liveness checks) for a
  resume, `copyTarget` for a copy → which login it runs on (`launchAccount`, 409, [accounts](accounts.md#starting-and-continuing)).
- **Desktop:** `spawnDesktop`; its order is in [spawn-resume.md](spawn-resume.md#launching-in-the-desktop-app).

The write gate used to come *after* the probe, the opposite of `serveTranscribe`'s order; it now comes first, because which probe applies (and which rail)
is in the body. That moves precedence for a headless request, not its codes: a malformed body is 400 where 404 or 429 used to win, and an unauthenticated
caller gets 403 where 404 `spawn unavailable` used to answer. It reveals nothing: `GET /api/health` publishes `spawnAvailable` and `desktopAvailable`
unauthenticated from the same memoised probes, and the 64KB body cap bounds the buffering. Both handlers carry a comment saying so; read both before
reordering either. Parse still runs before any filesystem work (cheapest first), so a fresh request with both a bad prompt and an unknown project reports
the prompt.

Only the prompt, `surface`, `resume`, `account` and `copy` can fail the parse outright. The prompt must be non-blank after trimming, and at most
`PROMPT_CAP` (4000 characters, the same cap `messages.ts`'s `TEXT_CAP` sets for a reply).
An unrecognized `model`, `effort`, `name`, or `permissionMode` is dropped or clamped
rather than rejected, so a client sending a field this server version doesn't recognize —
an older build, or a newer one — still launches with the rest of the request honored. A
`name` must also *start* with a letter or digit, so a name can never itself look like a
flag (`-p` used to pass the charset and become the value of `-n`).
The launch sheet checks the same name rule through `nameProblem` (`client/src/lib/spawnOptions.ts`) and disables Launch with an inline note under
the field, so the server-side drop only bites a client that is not the form.

**Route matching.** `/api/spawn/:id/stop` is a `$`-anchored regex on the pathname, checked above the exact-string `/api/spawn` check in `index.ts`,
like every id-scoped route there.
Every `:id` here decodes through `decodePath`; why a malformed escape answers 400 rather than crashing the process is in [http-server.md](http-server.md).

## Known unknown: soft-denied tool calls with no TTY

`auto` mode was verified to complete headless without stalling — three probes (`git
push`, `sudo -n true`, an out-of-scope `/etc` write) all finished with
`permission_denials: []`, because every one of them was either allowed outright or
refused by the model itself before ever reaching the permission layer. What was **not**
observed, in this implementation or its verification: what happens when the permission
layer itself *denies* a tool call headless, with no TTY to fall back to. That's recorded
here rather than papered over. If a soft-denied call turns out to stall rather than let
the model continue, the practical effect is small — the session simply sits `idle`
instead of finishing, shows up as an ordinary idle row like any stuck session, and the
stop endpoint above ends it. Degrades, does not wedge.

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

- **The remote-answer toggle covers it, like the other three session write paths.**
  `serveSpawn`, `serveSpawnStop` and `serveSessionStop` all answer
  `404 {error: 'remote answers disabled'}` when
  `getState(config).remoteAnswer` is false — flipping the status-plate switch off, or setting
  `REMOTE_ANSWER=false`, turns launching off with it. That is the app's only *runtime*
  kill switch (`CLAUDE_BIN` is restart-scoped), so a switch that excluded the widest write
  path would have been worse than none: the user reaches for the switch when the posture
  changes — leaving the house, joining a café network — and infers coverage. It also kept
  the new panel internally coherent, since the `MicButton` inside `SpawnPanel` POSTs
  `/api/transcribe`, which was already gated: with the pill off, the mic 404'd while the
  Launch button beside it still fired (its error now names the pill, `docs/subsystems/dictation.md`). Note what this is *not*: an auth boundary.
  `REMOTE_ANSWER` defaults to `true`, and anyone who can flip the pill off can flip it back
  on. `HealthResponse.spawnAvailable` stays a pure capability probe (`probeSpawn`,
  `CLAUDE_BIN` alone; an async `claude --version` child, SIGKILLed after 5 s, kicked at server start, #721) and is deliberately *not* ANDed with the toggle — same split
  `transcribe` uses on that same payload, where the mic hides on capability and 404s on
  policy.
  The probe follows `probeTranscribe`'s policy (#764): success is cached for the process, a timeout counts as present (a slow cold start is still a
  binary; one warning is logged), and a spawn error or non-zero exit is retried on the first call at least `PROBE_RETRY_MS` (60 s) later, so one slow
  `claude --version` at boot no longer answers 404 `spawn unavailable` until restart. Callers that arrive mid-probe share one run.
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

- **No `--worktree` isolation.** Would keep a phone-launched session off your dirty
  tree; deferred so v1 has one spawn path, not two.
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
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
