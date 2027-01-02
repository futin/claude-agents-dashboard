# Spawn lifecycle

What the launch store keeps, and the limits of stopping a spawned session. Part of [spawn.md](spawn.md). The states and their transitions, the four ways a
launch fails, and the stop and escalation rules are on the code that enforces them, `server/lib/spawn.ts`.

## The store's charter — deliberately narrow

`server/lib/spawn.ts` keeps a RAM-only map of launches. Its job: **explain the first few seconds of a launch, report ones that never became a real session, and
hold the live child's handle for as long as the child lives**, which is what makes a later stop possible. It is explicitly not a session registry: the
transcript stays the single source of truth, the same division that keeps `pending.ts`/`plans.ts`/`messages.ts` small.

## Stopping a spawned session

The rule the whole feature rests on: **only ever signal a process this server spawned and still holds a handle to.** No pid from a request body, no `ps` scan.
Every stop of a running session goes through one guarded helper, `signalGroup`, whose four clauses are each load-bearing (a pid of 0 would signal this dashboard
*and the terminal that started it*).

**A resumed session is not stoppable for its first `LAUNCH_TTL_MS` (60 s), accepted and stated.** Its id names a transcript that existed *before* its child did,
so seeing it in a scan proves nothing about the process, and adopting it on the first poll would swallow a launch failure the user never got to see. It becomes
stoppable when the TTL passes.

**One id can name two children**, because a resume reuses the transcript's id. The CLI does *not* refuse a second writer on one transcript, so `serveSpawn`'s
409 and the store's `ownedBy` check are the only things standing there ([two writers](spawn-resume.md#two-writers-on-one-transcript-21259)).

**Measured, not assumed** (2026-09-05, this machine, one real `claude -p` per run):

| Signal to `-pgid` | Group at signal time | Fully reaped in |
|---|---|---|
| `SIGTERM` | 6 processes — the CLI, Playwright MCP, 2 codegraph binaries, 2 node | **1101 ms** |
| `SIGKILL` | 6 processes, same shape | **585 ms** |

So the group signal does reach MCP servers and tool grandchildren, and the CLI honours SIGTERM comfortably inside the 5-second `STOP_GRACE_MS`: the escalation
to SIGKILL is cover for a hang, not the normal path.

⚠️ **The restart hole stands.** The handle lives only in this process's RAM. `detached: true` + `unref()` is deliberate — `pnpm dev` runs `tsx
watch` and restarts the API on every file save, and a long unattended run should survive
that — so there is **no shutdown reaper**, and killing spawned children on restart would be a
regression, not a fix. Persisting pids instead was refused: pids are reused, a stale record
is indistinguishable from a live one, and the failure mode is signalling an innocent process.
After a restart the row simply carries no `stopState` and shows no button; ending that
process is a terminal job (`kill <pid>`). Until then it can still end by itself: at its next turn end it
is no longer held for a reply, because a headless hold needs a child this server owns ([remote-message](remote-message.md), #781).

### Stop marks: a stopped row reads dead even in a shared cwd

A Stop mid-turn leaves the transcript recent and unfinished, and the scan's liveness gate is per cwd ([session-status](session-status.md)), so when another
`claude` runs in the same folder the row read `working` until `ACTIVE_WINDOW_MIN` passed. So the store keeps a mark per session it stopped (`stopped`,
`server/lib/spawn.ts`), and the scan reads the row as dead until a record newer than the mark lands. The marks are RAM-only on purpose: a restart drops them,
and the row falls back to the per-cwd gate for at most the rest of one active window.

### `processLive`, the live process this server cannot signal

`stopState` covers exactly the children this process still holds a handle for. Any other live headless `claude -p` (an orchestrator or routine run, a second
dashboard, or **anything spawned before the last restart**) used to get the resume composer once its turn ended, whose POST then met the `ps` scan's 409. A
pending background `Monitor` is the usual reason the process outlives its turn. `Session.processLive` marks such a row, from the ids in every live `claude`
argv, and the drawer shows a note in the composer's place.

- **There is no Stop control for these rows.** Signalling a pid read off `ps` is a new security surface (pid reuse, killing by pattern).
- **It fails open.** With no probe the mark is absent, and the server-side 409 stays the safety net.
- **A session started with `--continue`, or picked from the `--resume` list or by title, has no id in its argv** and is not found this way.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/api.ts
    - server/lib/scan.ts
    - client/src/components/sessions/SessionStopControl.tsx
    - client/src/hooks/useStopSession.ts
    - client/src/lib/stopControl.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
