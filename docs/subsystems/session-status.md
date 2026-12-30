# Session status

What a row's status dot means, the limits of the process-liveness gate, and the transcript records that decide the turn. Which files become rows at all is in
[session-scan.md](session-scan.md).

## The status machine (the left dot)

`Session.status` has 4 states, computed in `sessionFromRef` (`server/lib/scan.ts`), whose comments give the reason for each rung. The order is: a held question,
plan or reply window (`question`), a dead process (`idle`), an open permission dialog or an unanswered `AskUserQuestion`/`ExitPlanMode` (`question`), then a 2×2
of `recent` × `turnComplete`:

|                          | recent (< `activeWindowMin`) | stale               |
|--------------------------|------------------------------|---------------------|
| **pending** (no end_turn)| 🟢 `working`                 | 🟡 `incomplete`     |
| **finished** (end_turn, API error or interrupt) | 🟡 `incomplete` | ⚪ `idle` |

`recent` is the age of the last conversational message, **not file mtime**: selecting a session in Claude Code appends timestamp-less
`mode`/`last-prompt`/`custom-title` records that bump mtime with no turn happening.

**A parent parked on a subagent** reads `working` in place of `incomplete` or `idle` (`subagentRunning`). Out of scope: a parent parked on a background
`Bash`/`Monitor` task has the same `end_turn` shape and still reads `idle` — it has no subagent file and no reliable liveness signal.

**`Session.turnOpen` tells the two `incomplete` states apart.** A turn goes silent without being stuck: a command that runs longer than the active window writes
no record until it returns. So `incomplete` does not mean "the turn is over", and a reader that has to know asks this field.
`test/guards/incomplete-status.test.ts` fails for one that does not, but for the exceptions it lists.

**API-error turn ends.** When a request fails for good (usage limit, signed out, server error), Claude Code ends the turn with a synthetic assistant record:
`isApiErrorMessage: true`, an `error` kind, `model: "<synthetic>"`, zero usage, one text block, and a `stop_reason` that is not `end_turn`. The reset time is in
`quotaLimits.resetsAt`; the text is localized. There is no fifth status, because the state behaves like the `incomplete` of an ended turn: nothing is running
and the next move is a prompt. What the row lacks is the reason, so the record also becomes `Session.apiError`, and a stale row reads `idle` with the badge
still on it.

A `server_error` is sometimes retried within the same turn, 3–15 s later. The row then reads `pending` with the badge for a poll or two, and `working` once
the retry's record lands. That flicker is accepted: the alternative, waiting out a timeout, is the false `working` this replaced. Two readers cannot accept it,
because each acts once on what it reads: the desktop hand-over (`server/lib/handover.ts`) and Git Sync (`syncPhase`, `client/src/lib/gitSync.ts`).

**Process-liveness gate.** A cleaned or interrupted session's last record often has no `end_turn`, so on disk it looks `working` though nothing runs. A session
whose cwd no live `claude` process shares is therefore forced to `idle`. Why the pids come from `ps`, and when the probe fails open, is on `probeProcesses` and
the functions above it in `server/lib/scan.ts`. What to know about its answer:

- **Granularity is per-cwd** (claude doesn't hold the `.jsonl` open, and a session started in a terminal need not name its id in its argv), so two sessions in
  the same directory can't be told apart: a dead one there still reads live. A session this dashboard stopped is the exception
  ([spawn](spawn-lifecycle.md#stop-marks-a-stopped-row-reads-dead-even-in-a-shared-cwd)).
- **Two cwd keys, either one is proof of life**, each by exact equality: the newest record's `cwd` and the launch cwd. No containment matching, or one claude
  sitting in `~` would mark every session beneath it live. When the transcript's first 16 KB hold no `cwd`, the newest one stands alone.
- **`projectPath` is the launch directory**, the session's stable identity. Trade-off: a session that *entered* a worktree shows its parent repo, while every
  session *launched* in one (all dashboard and orchestrator spawns) is unaffected.
- **In Docker the gate is off**, because the container cannot see the host's processes ([docker](../workflows/docker.md)).

**Signals** come from the newest record with a `message.role` of `user` or `assistant`. `api-request-blob` records carry a role too, but only replay turns
already recorded (`isConversationRecord`).

### The echo of a local command is not the turn

`/model`, `/context` or `/login` appends user-role records with fresh timestamps, but no turn runs. Read as the newest message they made a finished session
`working` for the active window, then `incomplete`, never `idle`, and a copy of it was refused meanwhile (#854). So the turn state comes from the newest message
that is not such an echo (`turnKind` in `server/lib/transcript-text.ts` has the tags, and the two look-alikes that do open a turn). `lastMessageTs` still counts
the echo, so a finished session reads `incomplete` ("your turn") for the active window after the command.

A compaction writes its boundary, then a summary as a user record (`isCompactSummary`). When the summary is the newest message, the boundary's `trigger`
decides: `manual` (`/compact`) is a finished turn, `auto` runs inside one, and a summary with no boundary reads open.

### An interrupt ends the turn

Esc ends a turn without an assistant record: Claude Code writes a user record whose text starts with `[Request interrupted` and nothing after it until the
user types. So `turnComplete` is true for it, and `interrupted` says why (#939). The text inside a `tool_result` does not count: that is how a parent sees its
subagent's interrupt, and the parent goes on. One reader treats an interrupt as unfinished: the desktop hand-over, because the first turn's work is not done.

### The context figure after a compaction is an estimate

Until a turn has run on the compacted context, no usage record describes it, and the newest one is from before: the bar kept showing 95 % after a `/compact`.
So when a main-chain `compact_boundary` is newer than every usage record, `tokens` is an estimate from the boundary's `postTokens` (`compactedTokens` in
`server/lib/transcript.ts` has the measurement). A boundary without a usable `postTokens` leaves the old figure standing.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - server/lib/config.ts
    - server/lib/title-cache.ts
  kind: subsystem
  verified: ecc8715bd13f0d75051afa114f75b44204c16785
-->
