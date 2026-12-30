# Spawn lifecycle

The launch store — what it keeps and for how long — and stopping a spawned session: the lifecycle, the one signal helper, the grace and escalation, and the
two stop routes. Part of [spawn.md](spawn.md).

## The store's charter — deliberately narrow

`server/lib/spawn.ts` keeps a RAM-only map of launches still being watched. Its entire
job: **explain the first few seconds of a launch, and report ones that never became a
real session.** It is explicitly not a session registry — the transcript stays the
single source of truth, the same division that keeps `pending.ts`/`plans.ts`/
`messages.ts` small.

- **Two *public* states.** `LaunchingSession.state` is `'launching' | 'failed'` — there
  is still no `'adopted'` value on the wire. Internally the entry now has a third,
  `'running'`, which adoption transitions it *into* rather than deleting it (see
  [Stopping a spawned session](#stopping-a-spawned-session)); `listLaunching` skips those
  entirely and `toPublic` is never called for one, so the shared contract is unchanged.
  `serveSessions` calls `adoptLaunched(ids)` with the freshly-scanned session ids before
  it calls `listLaunching()`, so an id that just showed up on disk stops being reported as
  `launching` in the same response. A `launching` non-resume entry the filtered rows did not
  cover is checked against its own transcript (`launchRowIds`, `scan.ts`) and adopted when it
  makes a row, so a `?project=` or `?account=` filter that hides it cannot hold it to the TTL (#471).
- **No reaper — unlike the other three stores.** `pending.ts`, `plans.ts`, and
  `messages.ts` each run their own timer, because something has to fire even when
  nobody is reading. This store has no timer at all: `listLaunching(now)`
  (`spawn.ts`) evaluates expiry lazily, on the same call the client already makes
  every 3 seconds. `LAUNCH_TTL_MS` (60s) ends a `launching` entry nothing ever adopted —
  *promoting* it to `running` if its child is still alive, deleting it only if the child
  is gone; `FAIL_TTL_MS` (5 min) drops a `failed` one so a phone that never looks doesn't
  accumulate them. Nothing needs to fire without a reader, so nothing does. The one
  exception is the SIGKILL escalation a stop arms — `unref()`ed, and cleared the moment
  the child exits on its own.
- **Failure is idempotent and can arrive from four places.** A synchronous throw from
  the spawner, the child's own `'error'` event (e.g. a typo'd `CLAUDE_BIN` — an async
  ENOENT the cached probe can't catch), an `'error'` on the `stdin`/`stderr` streams
  themselves (each stream is its own `EventEmitter`; an unhandled `'error'` there takes
  the whole dashboard process down independently of the child's own handler), and a
  nonzero or signal-killed `'exit'`. All four route through the same `fail()`
  (`spawn.ts`), which no-ops if the entry is already gone — so a failure event
  arriving after a stop can never resurrect a deleted entry. A `running` entry is
  **deleted before `fail()` is consulted at all**: a session that worked for an hour and
  then exited nonzero is over, not a launch that failed, and reporting it as one would put
  a red phantom row on the board for something that plainly worked.
- **A clean exit is left alone.** Exit code 0 before adoption doesn't mark the entry
  failed — a fast run (a one-line haiku prompt, say) can finish before the next scan
  ever sees it, and at that point the transcript is what matters, not the exit. The
  entry just sits `launching` until adoption or the TTL catches it — and both drop it
  rather than promote it, since its child is already dead: a `running` entry for a dead
  child was never removed, and kept the desktop hand-over waiting out `HANDOVER_MAX_MS` (#521).
- **`PROMPT_PREVIEW_CAP` (120 chars) and `STDERR_TAIL_CAP` (2048 chars) bound the
  store's memory** regardless of prompt length or how much a crashing process writes to
  stderr. The full, untruncated prompt still reaches the child's stdin — only the
  store's own display copy is cut.

## Stopping a spawned session

**A session this dashboard spawned can be stopped from its row, at any point in its life** —
not just during the ~3s pre-adoption window the original endpoint reached. Expand the row and
the control is under the panel: `Stop session`, then `Really stop?`. The chat drawer's sidecar carries the same control
(`sessions/SessionStopControl.tsx`, see [chat](chat.md)).

### The lifecycle: `launching → running → gone`

The store keeps the live `ChildProcess` handle for as long as the child lives. That is the
whole of the widening, and it is what makes a later stop possible at all.

| From | To | Trigger |
|---|---|---|
| `launching` | `running` | `adoptLaunched(ids)` sees the id on disk — **non-resume launches only**, **and the child is still alive** |
| `launching` | deleted | `adoptLaunched(ids)` sees the id on disk with the child already gone (#521) |
| `launching` | `running` | `listLaunching(now)` passes `LAUNCH_TTL_MS` **and the child is still alive** |
| `launching` | deleted | past `LAUNCH_TTL_MS` with the child already gone |
| `launching` | deleted | the child of a **resume** entry exits 0 (#675) — a fresh launch's clean exit waits for adoption or the TTL instead |
| `running` | deleted | the child's `'exit'`/`'close'`, whatever the code |

**Two routes in, and the split is load-bearing.** A resume's id names a transcript that
existed *before* its child did, so seeing it in a scan proves nothing about the process —
adopting on the first poll would swallow a launch failure the user never got to see. Resume
entries therefore keep their `adoptLaunched` skip and reach `running` from the TTL end
instead. **Consequence, accepted and stated: a resumed session is not stoppable for its
first `LAUNCH_TTL_MS` (60 s).** The TTL route also stops a non-resume launch the scan window
never happened to show from silently losing its handle.

A `running` entry is never reported by `listLaunching` (it already has a real row from the
scan — a second one would be a phantom) and is never TTL'd (its handle is the point; it
leaves when the child exits, not when a clock runs out).

**One id can name two children, so no handler trusts an id alone.** A resume reuses the
transcript's id on purpose, and the store is keyed by id — it cannot hold two entries for
one session. Every handler `launch` registers closes over the *id* and re-looks the entry up
when it fires, so a first child's late `'exit'` would otherwise reach whatever entry that id
names by then and delete it, taking a live, working session's handle with it. Two guards:

- `serveSpawn` refuses the second launch in the first place — `hasLiveChild(rid)` → 409
  `session is still running`. A held question/plan/reply socket was never the only way to be
  alive; a session mid-tool-call, or lingering after its turn, holds nothing at all.
- `dropIfRunning` and `fail` take the child they were registered for and no-op unless
  `entry.child === child`. Defence in depth, and it makes every handler immune to id reuse
  rather than only the path the guard covers.

What the CLI itself does with two writers on one transcript is measured — it does
*not* refuse, so these guards are the only thing standing there
([two writers](spawn-resume.md#two-writers-on-one-transcript-21259)).

### One guarded helper does every signal

`signalGroup` is the only thing that signals a process *group*, and it refuses unless
**all four** hold. (It is not the only signal in the codebase: `stopSession`'s `launching`
branch kills the handle alone — see [The two routes](#the-two-routes).)

| Clause | Why |
|---|---|
| `typeof pid === 'number'` | an absent pid coerces to 0 — see the next row |
| **`pid > 1`** | POSIX `kill(0, sig)` signals **every process in the caller's own group** — with a pid of 0 that is this dashboard *and the terminal that started it*. `1` is init. |
| `exitCode === null` | the child has not already been reaped |
| `signalCode === null` | …nor already been killed; each code covers a different kind of death, so either alone misreads the other as still-alive |

The pid is negated in exactly one line, so `process.kill(-pid, …)` reaches the CLI *and*
everything it started. `test/spawn/spawn.test.ts` mutation-proves both the `pid > 1` clause and the
liveness clause: with `pid > 1` removed, the suite goes red showing the killer called with
`pid: -0`.

The rule the whole feature rests on: **only ever signal a process this server spawned and
still holds a handle to.** No pid from a request body, no `ps` scan.

### SIGTERM, then SIGKILL after `STOP_GRACE_MS`

`stopSession` records the request, SIGTERMs the group and arms a 5-second escalation to
SIGKILL. A second tap is idempotent — it re-signals nothing and does not push the deadline
back. `escalateStop` fires only if the entry still exists, is `running`, was actually asked
to stop, the grace has elapsed, and the child is still alive.

**The armed timer is never vetoed by the wall clock.** Its callback passes `escalateStop` the due time (`stopRequestedAtMs + STOP_GRACE_MS`) instead of
re-reading `Date.now()`: timers run on the loop's monotonic clock, and a wall clock read even a few ms ahead of it — an early fire, a WSL2 clock step — used to
fail the grace check, drop the SIGKILL, and leave a SIGTERM-ignoring CLI saying `stopping…` until Force stop (bug-28). As a backstop that does not depend on one
timer, `stopStates()` — run by every 3-second sessions poll — calls `escalateStop` for each `stopping` entry whose child is still alive, so any escalation lost
some other way finishes on the next poll. Both steps log one `[dashboard] stop:` line (the group SIGTERM with id and pid; the escalation's SIGKILL or its
refusal), so a repeat is decidable from the server output rather than transcript forensics.

`STOP_GRACE_MS` is an exported constant, not a config setting, for the reason `LAUNCH_TTL_MS`
and `MAX_LAUNCHING` are: an env var would drag `.env.example`, `README.md`,
`docs/workflows/configuration.md` and `config.ts` along for a number nobody tunes. 5 seconds,
not 30: the grace is not "let real work finish" — the user pressed Stop — it is only "let the
CLI flush and exit on SIGTERM before we SIGKILL it".

**Measured, not assumed** (2026-09-05, this machine, one real `claude -p` per run):

| Signal to `-pgid` | Group at signal time | Fully reaped in |
|---|---|---|
| `SIGTERM` | 6 processes — the CLI, Playwright MCP, 2 codegraph binaries, 2 node | **1101 ms** |
| `SIGKILL` | 6 processes, same shape | **585 ms** |

So the group negation does reach MCP servers and tool grandchildren, and the CLI honours
SIGTERM comfortably inside the 5-second grace — the escalation is cover for a hang, not the
normal path. This closes the "grandchildren survive a stop" gap the pre-adoption endpoint
documented as the spec's Risk 3.

### `stopState`, and why it is absent rather than false

`stopStates()` is injected into the scan the same way `messageSessionIds()` is, and
`Session.stopState` is set only for ids it holds. **Absent means not stoppable**, which is
the honest encoding for three real cases: a terminal-started session (nothing here ever had
its pid), a resume inside its 60-second window, and anything spawned before the last
dashboard restart. The UI renders no Stop control in any of them — offering one that could
not work would be worse than offering none.

### Stop marks: a stopped row reads dead even in a shared cwd

A Stop mid-turn leaves the transcript recent and unfinished, and the scan's liveness gate is per cwd ([session-status](session-status.md)), so when another `claude`
runs in the same folder the row read `working` until `ACTIVE_WINDOW_MIN` passed, and the drawer offers resume only to `idle`/`incomplete`. So the store
keeps `stopped: Map<sessionId, ms>`: `dropIfRunning` stamps the exit time when the entry had a graceful (`stopRequestedAtMs`) or force (`forceStopped`)
stop behind it, and a stop of a still-`launching` entry stamps the stop time, since no exit handler sees that entry again. `stoppedSessions(now, ttlMs)`
prunes marks older than the active window and hands the rest to the scan as `ScanOptions.stoppedAt`, from both `scanSnapshot` and the row-by-id route
(`serveSessionRow`, whose `liveCwds` is null so nothing else there could say the process is gone). A row is dead while its newest record is no newer than
its mark; a resume writes newer records, and `launch` drops the id's mark outright. A session that exits on its own gets no mark. RAM-only on purpose: a
restart drops the marks, and the row falls back to the per-cwd gate for at most the rest of one active window.

Note one poll of latency by construction: `serveSessions` scans *then* adopts, so a freshly
spawned row carries no `stopState` until the following poll. That ordering exists so a launch
is never reported as both a `launching` phantom and a real row in one response.

⚠️ **The restart hole stands, and is now surfaced instead of hidden.** The handle lives only
in this process's RAM. `detached: true` + `unref()` is deliberate — `pnpm dev` runs `tsx
watch` and restarts the API on every file save, and a long unattended run should survive
that — so there is **no shutdown reaper**, and killing spawned children on restart would be a
regression, not a fix. Persisting pids instead was refused: pids are reused, a stale record
is indistinguishable from a live one, and the failure mode is signalling an innocent process.
After a restart the row simply carries no `stopState` and shows no button; ending that
process is a terminal job (`kill <pid>`). Until then it can still end by itself: at its next turn end it
is no longer held for a reply, because a headless hold needs a child this server owns ([remote-message](remote-message.md), #781).

### `processLive`, the live process this server cannot signal

`stopState` covers exactly the children this process still holds a handle for. Any other live headless `claude -p` — an orchestrator or routine run, a second dashboard,
or **anything spawned before the last restart** (`tsx watch` restarts the dev API on every server-side edit) — carries no `stopState`, reads `idle`/`incomplete` once its
turn ends, and used to get the resume composer, whose POST then met the `ps` scan's 409. A pending background `Monitor` is the usual reason the process outlives its turn.

The poll's shared process probe (`probeProcesses`, [session-status](session-status.md)) therefore runs the same `ps -Ao pid=,args=` scan beside its other two children
(`skipProcScan` skips it, an injected `ScanOptions.liveSessionIds` replaces it) and `sessionFromRef` sets `Session.processLive` to `true` for a `dashboard` row with no `stopState` whose id is in it. Absent,
never `false`, like `stopState`, and absent on a `null` probe: that fails open, so the server-side 409 stays the safety net. `resumeEligible` returns `false` for it, and
`ChatDrawer` shows a `still running` note in the composer's place (`stillRunningNote`); the composer returns by itself on the first poll after the process exits. A row whose folder is gone gets the
folder's note instead ([spawn-resume](spawn-resume.md)): the exit would not bring its composer back. A session the desktop
app holds (`desktopOwned`) gets no such note, because its composer does not return; the hand-over line says who has it. The
409 itself reaches the user as the same plain sentence (`resumeErrorText`), for the up-to-3s gap between a poll and a click. There is no Stop control for these rows:
signalling a pid read off `ps` is a new security surface (pid reuse, killing by pattern). A copy's argv also names its original (`--resume <original>
--fork-session`); `parsePsSessionIds` does not count that id, so the original does not read as live. It reads the short `-r <id>` as `--resume <id>`. A session
started with `--continue`, or picked from the `--resume` list or by title, has no id in its argv and is not found this way.

### The two routes

`POST /api/sessions/:id/stop` is what the button calls. `POST /api/spawn/:id/stop` keeps its
route and its documented behaviour but now delegates to the same `stopSession`, so there are
two endpoints and one behaviour.

- An **absent or empty body is normal**, not a 400 — the common request is a bare POST. Only
  a body that is present *and* unparseable is refused.
- `force` is honoured on a strict `=== true`, the same rule `remoteControl` and the dismiss
  flag follow. `{"force":"yes"}` takes the graceful path: a coerced truthy value is not
  evidence the caller meant to skip the grace and SIGKILL.
- `'not-found'` → 404, `'stopped'` → 200 `{stopped:true}`, `'stopping'` → 200 `{stopping:true}`.

Stopping a still-`launching` entry is unchanged: SIGTERM the *handle* (not the group) and
delete the entry immediately, so a launch the user stopped vanishes rather than lingering as
a `failed` row for `FAIL_TTL_MS`, labelled as an error they never actually hit.

Client side, `stopOutcome` (`client/src/lib/stopControl.ts`) words a stop POST's result for `useStopSession`: no answer shows `NETWORK_TEXT` and leaves the
token flag alone, a read-only 403 shows `READ_ONLY_TEXT` with no token prompt, and any other non-2xx shows the server's own reason.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/api.ts
    - server/lib/scan.ts
    - client/src/components/sessions/SessionStopControl.tsx
    - client/src/hooks/useStopSession.ts
    - client/src/lib/stopControl.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
