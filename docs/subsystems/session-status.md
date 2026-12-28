# Session status

How a row's status dot is computed — the 2×2 of recency and turn state, the overrides, the process-liveness gate — and the transcript signals it reads.
Which files become rows at all is in [session-scan.md](session-scan.md). Part of [sessions.md](sessions.md).

## The status machine (the left dot)

`Session.status` (4 states), computed in `scan.ts` from `transcript.ts` signals.
`question` (blue) overrides everything; otherwise it's a 2×2 of `recent` × `turnComplete`:

`recent` = last **conversational message** (`transcript.ts` `lastMessageTs`) is newer than
`activeWindowMin`. **Not file mtime** — selecting a session in Claude Code appends
timestamp-less `mode`/`last-prompt`/`custom-title` records that bump mtime with no turn
happening, which used to flip idle sessions to `working`. mtime is only a fallback when no
message timestamp exists (and still the coarse `lookbackHours` enumeration filter in
`scan.ts`).

|                          | recent (< `activeWindowMin`) | stale               |
|--------------------------|------------------------------|---------------------|
| **pending** (no end_turn)| 🟢 `working`                 | 🟡 `incomplete`     |
| **finished** (end_turn, API error or interrupt) | 🟡 `incomplete` | ⚪ `idle` |

- **question** (blue) — newest assistant action is an unanswered call to one of
  `transcript.ts`'s `WAIT_TOOLS`: `AskUserQuestion` **or** `ExitPlanMode`. Beats all. Both
  draw an approval surface and neither writes anything further to the transcript until you
  respond, so the unanswered `tool_use` record *is* the wait — readable off disk with no
  hook, unlike a permission dialog.
- **question** also comes from a **held remote wait** — `ScanOptions.pendingIds` (the ids
  from `pending.ts` `pendingSessionIds()`, injected by `api.ts`; `scan.ts` never imports
  the store, so it stays pure). This is the **first** rung of the ladder, above the
  liveness gate: the hook is holding a socket open right now, which beats `lsof`'s
  per-cwd guess, and it beats the transcript too — the wait is registered during
  `PreToolUse`, so the `tool_use` record isn't on disk yet and `waitingOnQuestion` would
  lag the entire wait. Also sets `Session.remoteQuestion`, which is what the row's
  chat tab reads `answer` from (see [remote-answer](remote-answer.md)). Omitted/null
  `pendingIds` ⇒ nothing flagged, statuses byte-for-byte as before.
- **question** also comes from a **held remote plan wait** — `ScanOptions.planIds` (from
  `plans.ts` `planSessionIds()`, injected the same way). Same kind of evidence as
  `pendingIds` — an open socket right now — so it sits immediately below it and still above
  the liveness gate, and sets `Session.remotePlan` (the tab's `plan?` label, see
  [remote-plan](remote-plan.md)). Suppressed when `remoteQuestion` already owns the row, so
  a session can only be flagged for one of the two.
- **question** also comes from a **held turn-end reply window** — `ScanOptions.messageIds`
  (from `messages.ts` `messageSessionIds()`, injected the same way). Same kind of evidence
  again — the `Stop` hook is holding a socket open right now — so it joins the chain
  immediately below `planIds`, still above the liveness gate, and sets
  `Session.remoteReply` (the tab's `reply?` label, see
  [remote-message](remote-message.md)). Suppressed when `remoteQuestion` or `remotePlan`
  already owns the row.
- **question** also comes from an open **terminal permission dialog** ("allow Bash:
  `pnpm dev`?") — `ScanOptions.permissionWaits` (`sessionId → notifiedAt`, from
  `permissions.ts`, injected by `api.ts`). The dialog never reaches the transcript, so
  without the PermissionRequest hook a parked session reads recent + pending = `working`.
  This rung sits **below** the liveness gate (a fire-and-forget notify proves nothing about
  liveness, unlike a held socket) and below `pendingIds`, `planIds` and `messageIds`. It self-clears: a message newer
  than `notifiedAt` means the dialog was answered. Also sets `Session.permissionWait`,
  which puts the row's tab in `allow?` — display-only, see
  [permission-notify](permission-notify.md).
- **working** (green, pulsing) — recent AND the turn is unfinished = machine actively
  churning. **Only this state** counts toward `totals.active`. A finished turn (end_turn,
  an API-error record or an interrupt: see below) is NOT working even if recent — the ball is in the human's court.
- **working** also comes from a **running subagent** (bug-25) — the one cell-override below
  the question rungs and the liveness gate. A parent parked on a dispatched agent writes
  nothing while it waits: a background launch acks and ends its turn (`end_turn`, so the 2×2
  says `idle` once stale), a sync launch sits on its `tool_use` (so it says `incomplete`,
  "stalled"). The subagent writes its own file, `<projectDir>/<id>/subagents/agent-<hex>.jsonl`
  — no sidechain record ever lands in the parent transcript — so `scan.ts` `subagentRunning`
  reads it, only for a row the 2×2 would otherwise leave idle or incomplete. All three must
  hold: an `agent-*.jsonl` written within `SUBAGENT_STALL_MS` (**15 minutes** — longer than the
  Bash tool's 10-minute maximum timeout, so a subagent inside its longest single tool call
  still counts); its newest message mid-turn (a finished subagent ends `end_turn`, on an API-error record or on an interrupt); and the
  parent still showing a launch `running` in `readAgentsCached` (a `SendMessage` resume counts — see
  [Expandable subagent detail](session-detail.md#expandable-subagent-detail)) — the veto for Esc, which
  records the launch's `tool_result` but leaves the subagent file fresh and mid-turn. A dead
  process still reads `idle`, and a question still wins. Out of scope: a parent parked on a
  background `Bash`/`Monitor` task has the same `end_turn` shape and still reads `idle` — it
  has no subagent file and no reliable liveness signal.
- **incomplete** (yellow, "pending") — either recent + finished (your turn to reply) or
  stale + unfinished (stalled mid-task).
- **idle** (gray) — stale AND the last turn finished, cleanly, on an API error or on an interrupt.

**`Session.turnOpen` tells the two `incomplete` states apart.** It is `true` on the stale + unfinished one, and absent (never `false`) on every other row. A turn
goes silent without being stuck: a command that runs longer than the active window writes no record until it returns. So `incomplete` does not mean "the turn is
over", and a reader that has to know asks this field. Git Sync does, together with a live process, to keep a run going ([git-view](git-view.md)); forgetting the
run offered a second sync beside the first (#940). The Git view's session join does the same, to count the agent as working on its
branch (#971). `test/guards/incomplete-status.test.ts` fails for a comparison with `incomplete` that does not name
`turnOpen` in the same function. Its exceptions, each with its reason, are the resume, hand-over and copy rules.

**API-error turn ends.** When a request fails for good (usage limit, signed out, server error), Claude Code ends the turn with a synthetic assistant record:
`isApiErrorMessage: true`, an `error` kind, `model: "<synthetic>"`, zero usage, one text block, and a `stop_reason` that is not `end_turn`. `transcript.ts`
reads the flag, so the turn counts as finished for the session and, through the same `turnComplete`, for each subagent the limit stopped. There is no fifth
status, because the state behaves like the `incomplete` of an ended turn: nothing is running and the next move is a prompt. What the row lacks is the reason, so the record also
becomes `Session.apiError` (`kind`, `text`, and `resetsAtMs` from `quotaLimits.resetsAt`, never parsed out of the localized text), absent on every other row.
`.api-err-badge` shows it as visible text in the activity line (`lib/apiError.ts` picks the words). The status alone does not carry the reason: a stale row
reads `idle` with the badge still on it.

A `server_error` is sometimes retried within the same turn, 3–15 s later. The row then reads `pending` with the badge for a poll or two, and `working` once
the retry's record lands. That flicker is accepted: the alternative, waiting out a timeout, is the false `working` this replaced. Two readers cannot accept it, because each acts once on
what it reads: the desktop hand-over ([spawn](spawn-resume.md#launching-in-the-desktop-app)) does not treat an API-error record as settled, and Git Sync
([git-stats](git-stats.md)) keeps a run going while the row has `apiError` and a live process, as it does for an open turn (`turnOpen`, above).

**Process-liveness gate (overrides the 2×2):** a cleaned/interrupted session's last
record often has no `end_turn`, so on disk it looks recent + pending = `working` forever
even though nothing runs. So `scan.ts` `probeProcesses()` shells out — `ps -Ao pid=,comm=`
for the pids whose comm ends in `/claude` (or *is* `claude`), then
`lsof -p <pids> -a -d cwd -Fn` for those pids' cwds; a session with **neither** cwd key in
that set is forced to `idle`, no matter the transcript. That one `ps` stdout also yields
`runningClaudeProcs` (the count of matching pids; `null` when `ps` failed, `0` when it ran and
matched nothing), so a probe forks one `ps -Ao pid=,comm=`, not a second one for the count
(`countClaudeProcs`). The same probe runs `ps -Ao pid=,args=` for `processLive` ([spawn](spawn-lifecycle.md#processlive-the-live-process-this-server-cannot-signal)).
`scanSnapshot` likewise takes one listing of the transcript tree per request (`sharedListing`, at most 1 s old —
[session-scan](session-scan.md), *Every request path reads one held listing*) and
hands it to both the held-wait sweep and the scan (`ScanOptions.transcripts`).

**The probe is async and shared, and `scanSessions` spawns nothing** (#481). The children run through async `runChild` — both `ps` reads in parallel, `lsof`
after them only when `ps` named a claude pid — each under its own 2 s kill timer (`runProbeChild`; `execFile`'s own `timeout` can report success with empty
stdout on a stalled loop, #168, and never settles while a child ignores the signal, #862), so a hung `lsof` costs the requests waiting on that probe its timer, never the whole server's event loop. `scanSnapshot`
awaits `sharedProcProbe` (`scan-snapshot.ts`): a call while a probe runs joins it, and one within `PROBE_TTL_MS` (1 s) of its completion reuses its answer,
so two tabs and the hub tile polling in the same second fork one set of children. The detail route awaits it too, for `parentLive`. The TTL sits under the 3 s client poll, so a single tab still gets a fresh
probe on every poll; serving the last probe while refreshing behind it was rejected, because a just-launched session would read `idle` for a whole poll. The
result reaches the scan as `ScanOptions.proc`, and `scanSessions` itself never forks. The one synchronous probe left is `liveSessionIds()`, the resume
guard's ([spawn](spawn.md)): it runs on a rare POST and must see a session launched a moment ago, which a cached probe could miss.

**Two cwd keys, either one is proof of life.** `lsof` reports the *process* cwd, and a
transcript's newest `cwd` drifts away from it in both directions, so neither value is reliable
alone (bug-7). *Shell drift:* a `cd` inside a Bash tool call moves the cwd stamped on every
later record while the claude process never chdir'd — the launch cwd is the one `lsof` matches.
*Process drift:* entering a git worktree mid-session chdir's the process itself — now the
newest cwd is the accurate one and the launch cwd is stale. So `readTranscript` returns both:
`cwd` (newest record) and `originCwd` (oldest record carrying one), and the gate matches on
either, still by **exact** equality per key — no containment matching, or one claude sitting in
`~` would mark every session beneath it live. `originCwd` costs a second read only when it has
to: an untruncated tail already holds the whole file, so the oldest decoded line *is* the first
record. Only a truncated tail triggers `readHead(file, HEAD_BYTES)` (16 KB — a little over 2×
the worst first-`cwd` offset measured across every transcript on this machine on 2026-09-02, 7,837 B), and
that answer is memoized per path and invalidated only when the file **shrinks** (rotation or
truncation) — the same invalidation rule, for the same reason, as `title-cache.ts`. The entry itself goes when `readTranscript` finds the transcript gone,
or past `ORIGIN_MAX` least-recently-used (#721; the project pre-filter fills the same cache, [session-scan](session-scan.md), *Project filter before
the cap*). A head
window holding no `cwd` yields `originCwd: null` and falls open to the newest cwd alone, which
is exactly the pre-bug-7 behaviour. `projectPath` (and so the row's project pill and the
Settings project filter) is `originCwd ?? cwd` — the launch directory, which is the session's
stable identity and never a fragment like `open`. Trade-off: a session that *entered* a
worktree shows its parent repo, while every session *launched* in one (all dashboard and
orchestrator spawns) is unaffected. The pid list comes from `ps` because
`lsof -c` matches the *binary's filename*, and the native installer runs a version-named file
(`~/.local/share/claude/versions/2.1.250`) behind a `claude` symlink — lsof saw `2.1.250`, so
every session under that installer read dead (bug-12). Capital-`C` `Claude.app` (the desktop
shell, not the CLI) still doesn't match. **Granularity is per-cwd** (claude doesn't hold the
`.jsonl` open and exposes no session id in argv/env), so two sessions in the same directory
can't be told apart — a dead one there still reads live. One exception narrows that for sessions this dashboard stops: the spawn store keeps a
RAM-only stop mark per id (`stoppedSessions()`, [spawn](spawn-lifecycle.md#stop-marks-a-stopped-row-reads-dead-even-in-a-shared-cwd)), and a row whose newest
record is no newer than its mark is dead whatever `lsof` says. Before it, a Stop mid-turn in a folder another `claude` shared read `working` for the
whole active window, and the drawer withheld resume until it aged out. Probe is fail-open, returning `null`
(gate skipped) when `ps` fails, when `ps` matches **no** claude pid at all — an unrecognized
future launcher must not condemn every session — or when `lsof` yields no cwd. An `lsof` that
exits non-zero but still printed cwds is used as a partial set (`usableLsofStdout`) — it warns
and exits 1 on processes it may not inspect, so that output is complete about a subset. A
*killed* `lsof` (its 2 s kill timer, or any signal) is not: its stdout is truncated mid-stream, and
a short set would mark live sessions dead, so that path fails open too. Split into pure
`parsePsClaudePids` / `parseLsofCwds` / `composeLiveCwds` so all of that is testable without
spawning. Injectable via `ScanOptions.proc`, or per field via `ScanOptions.liveCwds` for tests; `skipProcScan` also disables it.

**Docker:** the dashboard container only has its own process namespace —
`ps`/`lsof` inside it can never see the host's real `claude` CLI process, so the
gate would force every session to `idle` even while genuinely working. `config.ts`
`isDockerContainer()` detects `/.dockerenv` and defaults `skipProcScan: true` in that
case (override with `SKIP_PROC_SCAN` env either way); `sharedProcProbe` (`scan-snapshot.ts`) then answers `null` without forking, so the scan gets
no `proc` and fails open. See [docker](../workflows/docker.md).

**Signals** come from the **newest message record** (newest tail record with
`message.role` of `user`/`assistant`): `transcript.ts` exposes `lastMessageTs` (that record's timestamp — the recency signal), and `turnComplete` (default
true; false unless the record is an assistant with `end_turn`, an API-error record or an interrupt), `interrupted`, `apiError` and `waitingOnQuestion`, which
skip the echo of a local command (next section). Records without a role
(usage-only, meta, last-prompt, queue-operation) are ignored for state, and so are `api-request-blob` records, which carry a role but only replay
turns already recorded (`isConversationRecord` in `transcript.ts`).

### The echo of a local command is not the turn

`/model`, `/context` or `/login` appends user-role records with fresh timestamps, but no turn runs. Read as the newest message they made a finished session
`working` for the active window, then `incomplete`, never `idle`, and a copy of it was refused meanwhile (#854). So the turn state comes from the newest message
that is not such an echo: a user record whose text starts with `<command-name>` or `<local-command-…>`. A finished session reads `incomplete` ("your turn") for
the active window after the command, because `lastMessageTs` still counts it, and `idle` after that; a command typed during a turn leaves the turn open; an
API error stays on the row until the next turn. Two look-alikes do open a turn (2026-12-24): a record that starts with `<command-message>` is a skill or prompt
command (777 of 777 were followed by a turn), and the model answers a `!` command, `<bash-input>` (115 of 121).

A compaction writes its boundary, then a summary as a user record (`isCompactSummary`). When the summary is the newest message, the boundary's `trigger` decides:
`manual` (`/compact`) is a finished turn, `auto` runs inside one, and a summary with no boundary reads open.

### An interrupt ends the turn

Esc ends a turn without an assistant record: Claude Code writes a user record whose text starts with `[Request interrupted` and nothing after it until the
user types. Read as a prompt it kept the row `working` for the active window, and a copy of the session was refused meanwhile (#939). So `turnComplete` is true
for it, and `interrupted` says why: the row reads `incomplete` ("your turn") while recent, then `idle`. The same holds for a subagent's file, whose newest
message is then no longer mid-turn. The text inside a `tool_result` does not count: that is how a parent sees its subagent's interrupt, and the parent goes on.
One reader treats an interrupt as unfinished: the desktop hand-over ([spawn](spawn-resume.md#launching-in-the-desktop-app)), because the first turn's work is
not done. `isInterruptText` in `transcript-text.ts` is the one test for the text under `server/`, and `test/guards/turn-end.test.ts` keeps it so.

### The context figure after a compaction is an estimate

Until a turn has run on the compacted context, no usage record describes it, and the newest one is from before: the bar kept showing 95 % after a `/compact`.
So when a main-chain `compact_boundary` is newer than every usage record, `tokens` is the boundary's `postTokens` plus the usage of the session's first turn,
never more than its `preTokens`. `postTokens` alone would be about a third of the truth: it leaves out the system prompt, the tools and the files attached
again, and the next real turn read 3.1 times as much (median of 1,182 compactions, 2026-12-24). With the first turn added, the estimate lands within 0.90 to 1.14 of
it. The first turn is read once per file, from its first 2 MiB. A boundary without a usable `postTokens` leaves the old figure standing.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - server/lib/config.ts
    - server/lib/title-cache.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
