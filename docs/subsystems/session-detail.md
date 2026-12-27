# Session detail

The task list a row folds out of its whole transcript, custom session titles, and the expandable subagent detail. Part of [sessions.md](sessions.md).

## The task list, and why it folds the whole file

`Session.tasks` is the session's own checklist — `SessionTask[]` (`id`, `subject`, `status`, `activeForm`): the executed plan's tasks in plan order (below),
else the `TaskCreate` list in creation order, or `null` when there is neither. The server sends the items only; `done`, `total`, the running tasks and "all
done" come from one pure client helper (`client/src/lib/tasks.ts`, `taskProgress`), which the pill and the [drawer's Tasks card](chat.md) both use, so there is
no second count to keep consistent. No endpoint: the list rides the 3s sessions poll.

**The source is plan-first.** Since Claude Code v2.1.268 the task tools are provided by default only on Claude 3.x, Opus 4–4.7, Sonnet 4–4.6 and Haiku 4.5
([task-tool availability](https://code.claude.com/docs/en/tools.md#task-tool-availability)), and the models run here no longer call them: the last
`TaskCreate` / `TaskUpdate` / `TodoWrite` call on this machine is dated 2026-08-20. Multi-task runs do execute a superpowers plan, so the same fold also reads
the plan's progress from the session's own tool calls, and **when a transcript names a plan the list is that plan's tasks**; `TaskCreate` / `TaskUpdate` is the
fallback. `Session.taskPlan` is the plan's file basename without `.md` (`2026-10-07-plan-progress`) when `tasks` came from a plan, else `null`; the client only
uses it to label the card.

- **Titles come from the plan file, status from the transcript.** Rows are the plan's `## Task N:` / `### Task N:` headings in order (`### Task 5a:` and
  `### Task 7 (conditional):` count; headings inside a fenced block do not), re-read when the file's mtime changes, so an amended plan grows a row on the next
  poll. An id seen in a signal but absent from the headings is appended as `Task <id>` — a finished run whose plan was removed with its worktree still shows
  its done count.
- **Signals count only inside a `tool_use` block's `input`**, never in message text, compaction summaries, skill bodies or tool results, all of which quote
  `Task 1: complete` freely. A Write/Edit is a ledger input on its `file_path` alone, and an Edit's `old_string` is never read.

  | Signal | Reads | Effect |
  | --- | --- | --- |
  | Ledger header `SDD ledger — plan: <p>`, script `task-brief` / `task-start` / `task-done <p> <N>` / `review-package <p>`, or a Skill call of `subagent-driven-development` / `executing-plans` whose `args` has a `.md` token | a Bash command touching `…/sdd/…/progress.md`, a Write/Edit to that path, or the Skill call | names the plan (a `<p>` that is a shell variable never ends in `.md` and is ignored) |
  | Ledger line `Task <N>: complete`, or `task-done <p> <N>` | the same ledger inputs; the script, since its own ledger line only shows in the tool result | N done |
  | Agent `description` containing `Task <N>`, or `task-brief` / `task-start <p> <N>` | the dispatch's `description`, or the script command | N running (the latest one; a late `Review Task 4` never revives a done id) |

- **A plan is its basename.** The same plan is named relative from whichever directory the shell sits in, so state keys on the file name, not the resolved path.
  A relative path resolves against a leading `cd <dir> &&` of the command, else the record's `cwd`, then the session's `projectPath`. A different plan replaces
  the first and resets done/running (a session that runs two plans shows the last); done/running signals seen before any plan signal are held for the first
  plan. A plan token ends at a `printf`'s first literal `\n`, so one `printf` that writes the header and more lines still names its plan.
  A `$NAME` in a plan token takes the last `NAME=value` the same command assigned before it; `$PWD` unassigned is the dir the command runs in. A token
  still carrying a `$` never replaces a path already held for the same plan, so an unexpanded variable cannot blank a plan's headings.
- **Known limits.** Two different plans with the same basename in one session share progress. A run with a plan signal but no `### Task N:` headings and no ids
  falls back to the `TaskCreate` list (no card without one). An inline `executing-plans` run that never writes a ledger line or runs `task-done` shows `0/N`,
  and one that names its plan in no signal shows nothing. Backlog-orchestrate runs and native plan mode are not read. The ledger and script formats are those of
  the superpowers 6.4.1 skills as used here through 2026-10-07; a renamed format degrades to 0 done rather than lying.
- **Measured 2026-10-07, this machine:** of 52 runs since 2026-09-15, 30 resolve a plan and 29 carry a done signal; the fold's done count matches the raw
  ledger's distinct completed ids with no mismatch. Design: [the spec](../superpowers/specs/2026-10-07-plan-progress-design.md).

**It is rebuilt from the transcript, and only the whole file will do.** There is no on-disk task store to read. `readTranscript` sees the last 256 KB, and a
`TaskCreate` is typically written at a session's start, far below that window, so `server/lib/tasks.ts` folds the file from byte 0 — once — and keeps, per file,
the byte offset it reached plus the calls still waiting on a result and the tasks so far. Every later poll reads only the appended bytes; `size === offset`
returns the remembered list without reading the file. Transcripts are append-only, so a file that shrank is a rotated one and starts over. The cache is an LRU
of 256 files (`SESSION_CACHE_MAX`, `jsonl-tail.ts`, shared with the two spend caches behind `/api/spend`): every device polls with
its own `?limit=` (up to `SCAN_CAPS.limit`, 50) and `?project=`, and notify and row lookups add more, so the cap
must exceed that union — an LRU smaller than a cyclic working set re-folds every file in full on every poll (#635). Eviction then reaches only
sessions no device shows, and one that comes back re-folds in full.

**A cold fold never runs on the poll's synchronous path** (#721). `scanSessions` calls `readSessionTasks` row by row, synchronously, so a cold fold of a
multi-megabyte transcript there held the event loop for the whole file. `scanSnapshot` therefore awaits `warmSessionTasks` over exactly the scan's
candidate pool (`scanCandidates` in `scan.ts`, the same selection the scan itself makes) before it scans: the warm folds each file through
`foldLinesInSlices` (`jsonl-tail.ts`, 1 MB slices, each in an event-loop turn of its own) into the same cache entry, and two warms of one file share one fold.
The scan's
own calls then read only what was appended since. The server also kicks `warmDefaultSessionTasks` at startup beside the desktop-store warm, for the
unfiltered default rows, so the first poll after a restart usually finds the folds done.

The scan's other cold reads are warmed the same way, in this order (`warmPoll` in `scan-snapshot.ts`): the root's first listing walk (`warmListing`,
[session-scan](session-scan.md), *A root's first walk is made in slices*), then one 16 KB head per transcript in the lookback
(`warmLaunchCwds` in `transcript.ts` over `lookbackRefs` in `scan.ts`, the list
`scanCandidates`' project pre-filter reads `launchCwd` from), then the folds, then each candidate's 256 KB tail (`warmTranscripts`, into the tail memo the
rows read through `readTranscript`; what lies below a cold tail is [walked in slices](#custom-session-titles) first), then the agent fold of each candidate with an `agent-*.jsonl` written within `SUBAGENT_STALL_MS`
(`parentsWithFreshSubagents` in `scan.ts`, folded by `readAgentsCachedAsync`, #790) — the parents whose fold `subagentRunning` would otherwise run
synchronously — and last those parents' subagent verdicts (`warmSubagentVerdicts` in `scan.ts`, #891): each fresh subagent file is parsed into the verdict
cache [`subagentRunning` reads](session-scan.md), up to a parent's first unfinished one, where that check stops too. They bypass the tail memo, since one large
fan-out would push the listed sessions out of it. Each warm does the same reads into the same cache the scan would, a few files per event-loop turn: it yields
once 8 ms
of work is spent (`sliceClock`). Each warm also opens a file its cache misses asynchronously first (`openAhead`, `server/lib/open-ahead.ts`): on this machine an
on-access scanner held single `openSync` calls 45–102 ms (2026-12-03), and the async open moves that wait to the threadpool, so the read's own open finds the
verdict cached (sync opens then peaked at 23–38 ms). On 2026-12-03 (macOS, 3,700 transcripts, load averages 10–26 on 10 cores) a cold first poll's longest
event-loop block went from 533–660 ms on `main` to 40–113 ms over 16 runs, three of them above 100 ms. The two startup passes go further, since they cover every
project dir and every desktop record: each file gets one asynchronous open and is read through that handle, so nothing in them opens a file on the event loop
(`readCwds` in `transcript.ts`, `warmDesktopStore`). Opening ahead was not enough there: with the scanner busy the second, synchronous open was slow too, and
the cwd pass alone held the server for 15 s of its 22 s (2026-12-23, load average ~60, 355 dirs). On the same day at load 30–50 a cold start went from ~3,570
synchronous opens to ~130, and its first `/api/sessions` answer from 5.0–8.3 s to 2.2–2.4 s (two runs each).

- **A result confirms the call.** A `TaskCreate` becomes a task only when its result carries `toolUseResult.task.id`, and a `TaskUpdate` applies only on
  `success: true` — a call that failed validation changes nothing. A call whose result never arrives (a session killed mid-call) stays pending and is never
  applied.
- **Most of the file is never parsed.** A line is decoded only if it names `TaskCreate` / `TaskUpdate` or one of the plan markers (`progress.md`, `task-brief`,
  `task-start`, `task-done`, `review-package`, an Agent call, the two executing skills), or contains the id of a pending call (a `TaskUpdate`'s
  result says `taskId`, not `Task`). The hit is then checked against the exact block shape, so the words in message text, or a pending id in some other record,
  count for nothing.
- **Only conversation records fold** (`isConversationRecord`, `server/lib/transcript-record.ts`). Claude Code 2.1.302's `api-request-blob` records replay
  each turn with no `cwd`; folded, they nulled a worktree plan's base, so its headings went unread, and re-armed answered `TaskCreate` / `TaskUpdate` ids
  as pending (#698). Records with no `type` still fold.
- **Bytes are split on `0x0A` before decoding**, in the read loop every transcript follower shares (`foldLines` in `server/lib/jsonl-tail.ts`), and a line
  longer than the 1 MB read size is carried across chunks and delivered whole: single records run past it, so a record is assembled rather than stalling the
  fold. Only the file's own unterminated last line waits for the next poll.
- **It never throws.** A missing file is `null`; any other I/O error returns the remembered list and retries on the next poll, since one unreadable transcript
  must not fail the whole `/api/sessions` response.
- **Main transcript only.** Subagent transcripts are not folded and the legacy `TodoWrite` tool is ignored. A list whose tasks were all deleted is `[]`, which
  renders like `null`.

Off the poll, a single-row read — the row endpoint, and notify's `resolveSessionLabelAsync` — goes through `buildSessionRowAsync`
(`server/lib/session-row.ts`), which warms that one transcript and its subagent verdicts in slices first (#790, #834, #891), so its `sessionFromRef` finds the
fold up to date. Measured
2026-10-07 on this machine: the largest transcript, 23,023,739 B with no task records, took 37.6 ms on the first call and 0.1 ms on the second; a 5,883,377 B
transcript holding 4 tasks took 9.9 ms, then 0.0 ms. Design and the record shapes it was measured over:
[the spec](../superpowers/specs/2026-10-07-task-progress-design.md). With the plan markers added the same 23.0 MB transcript's first call took 132–148 ms and the
second under 0.1 ms (measured 2026-10-07; the Agent calls that carry whole dispatch prompts are the new cost; gate 1.5 s).

## Custom session titles

Claude Code writes a session's name as a `custom-title` record in the transcript, and
finding it is harder than it looks: a named session used to show its title for a while and
then silently revert to the project name, for two independent reasons.

**It isn't the newest record.** The record is appended when a session is named *or
selected*, and ordinary work piles on top of it — so it's the newest record only right
after a select. `transcript.ts`'s newest-first scan breaks as soon as its handful of hot
fields are filled, usually within two records, while the title sits deeper.
`findSessionName` moves the lookup out of that loop and only `JSON.parse`s lines that
textually hold the `"custom-title"` marker, so the break stays and an *unnamed* session
never pays a full-window parse on every poll.

**It sinks below the tail window.** `readTranscript` reads only the last 256KB
([more only when no turn fits in that](session-scan.md)); on a busy
session the record ends up far below that (observed 764KB below EOF on a 1.2MB
transcript), where no scan order helps. Widening the window for it is not the fix — transcripts
here run to several megabytes and the scan re-reads every session that changed on every poll. So
`title-cache.ts` searches the tail first (free — those bytes are already decoded) and only
on a miss hunts backward through the rest of the file a chunk at a time, newest hit wins.
The search and its memory live in `record-cache.ts` (`createRecordCache(marker, extract)`),
which `model-identity.ts` reuses for the model attachment that sizes the context window, and
`compact-history.ts` for the newest compaction's `preTokens`.

**The poll's warm hunts for all three in one walk** (#948). `resolve` hunts synchronously, and each cache by itself, so the first read of a long untitled
transcript read the file up to three times in one event-loop turn (40–75 ms for each of the largest files here, 2026-12-26). `warmTranscripts` therefore
awaits `warmRecordCaches` (`record-cache.ts`) before it reads a file that the tail memo does not hold: one walk from the end of the file towards byte 0,
one 512 KB chunk per turn from [the queue the sliced folds share](chat.md), searched for every record not found yet, until all three are found or nothing
is left. Each cache ends up with the entry its own `resolve` would have left, so the read that follows scans nothing. A cache that already knows part of the
file is searched only over the gap. A file that shrinks, is replaced or disappears during the walk leaves no entry, and an answer that another reader left
meanwhile stands. The synchronous hunt remains for a single file that no warm has read.

**What gets remembered is the searched byte range, not just the answer** —
the cache stores `{ value, scannedFrom, size }` per file. A later poll can then
prove its own tail window joins up with the range already covered and skip the disk
entirely. A miss is cached too; otherwise every poll re-scans every untitled session.

Invariants:

- **Coverage never expires** — transcripts are append-only, so "already searched" stays
  true forever. A file that *shrank* was rotated or truncated and drops its entry.
- **The entries do expire, by count** (#721): each cache is an LRU of `RECORD_CACHE_MAX` (4096) files, and `readTranscript` finding a transcript gone drops
  its title, model-identity and compact-history entries (`forgetTranscript` in `transcript.ts`), so a server that runs for weeks holds one entry per
  transcript still on disk, not one per transcript it ever saw. An evicted file that comes back is searched again from its tail.
- **An append that outruns the tail window searches only the gap** (#541): `[size − RECORD_SLACK, tailStart)` against the remembered size, stitched onto the
  covered range — a hit there is newer than anything remembered, a miss keeps the remembered answer. The `RECORD_SLACK` overlap re-reaches a record that was
  still being written at the old size, whose partial line was never parsed. Only a file with no entry, or one that shrank, is scanned from byte 0.
- **A tail hit wins outright** over anything remembered: the tail is the newest bytes, so
  a rename takes effect on the next poll.
- **Chunks overlap by a whole record**, not by the marker's length. The first boundary is
  the tail window's own start, whose straddling record the caller already dropped as a
  partial line — so a record can begin just below the window and carry its marker just
  above it, and a marker-sized overlap would miss it.
- **The backward marker scan decodes latin1**, one char per byte, so string indices stay
  byte-exact no matter what UTF-8 sits around them. Decoding utf8 there would desync every
  offset.
- **`"New session"` is a placeholder, not a title** — an older real title still wins. Nor
  is the marker appearing inside message text: the recovered line fails to parse as a
  `custom-title` record, which is the right answer for a decoy.

## Expandable subagent detail

Click a card, row or tile to open it (or pick it in the split view): the dashboard fetches
`GET /api/sessions/:id` and lists the
subagents that session launched via the `Agent` tool (`Task` in older transcripts; `isAgentLaunch` in `agents.ts`) — type (only when informative:
`agentTypeLabel` in `lib/agentLabel.ts` hides the `general-purpose` catch-all and a missing
type, so that width goes to the description), description, running/done,
duration, tokens (the harness's figure: the subagent's final context size, not its spend — the Analytics
inspector sums the real spend from the subagent transcripts), tool-use count — under a `N running · N finished · N agents` summary.
Served by an incremental byte-offset cache (`agents.ts` / `agents-cache.ts`) so repeat
opens stay cheap. That one pass also feeds the main transcript's spend tally (`spend-tally.ts`) to the drawer's spend card, so a first open reads the main
transcript once for both, not once each (#552). Both drawer routes fold through `readSessionFoldAsync`: a cold or evicted entry is read in slices of at most
`FOLD_CHUNK_BYTES` (1 MiB), each in a turn from [the queue all sliced folds share](chat.md) (`foldTurn`, #891), so a multi-megabyte first open no longer holds
the event loop — and every other request
behind it — for the whole parse (#563). The detail and spend requests a first open fires together share one fold: the second waits on the one in flight
(single-flight per entry) and then folds only what was appended since. The sync `readSessionFold` stays for scan.ts `subagentRunning`, which runs inside the
synchronous scan; it may land before any async slice, and is safe there because every slice resumes from the entry's current byte offset, so no record is
delivered twice. An entry evicted mid-fold finishes as an orphan and answers its own request without being re-inserted. A compaction can replay earlier records verbatim, tool_use ids included, so `applyEvent` drops a launch or `SendMessage` whose id
`ScanState.seen` already holds (#174); without that a replayed launch reads as a second row.

**A background run ends on any terminal `<task-notification>` status** — `completed`, `failed`, `killed` or `stopped` (`TERMINAL_STATUSES` in `agents.ts`),
the four seen in real data (2026-11-14). Its row reads `done` either way: `status` has no failed state, so in the drawer a killed run and a finished one look alike (`endStatus`, below, says which), and a
failed one usually carries no `<usage>`, so its duration falls back to the timestamps. The first terminal notification wins. Any other status leaves the run
open. Before #420 only `completed` closed one, so every failed, killed or stopped run read as running forever and Analytics counted its spend as unknown.

**Resumed agents get their own row.** `SendMessage` to a stopped subagent wakes it for another run — the subagent-driven fix loop does this every round. The
result carries `toolUseResult.resumedAgentId`, and the run completes like a background launch, on a `<task-notification>` keyed by that agentId. `agents.ts`
opens a `resumed: true` row per resume (description from the `SendMessage` `summary`, type from the launch it resumed) and leaves the run it resumed with its
own figures — closing it at the `SendMessage`'s timestamp when no terminal notification had (#420), since the new row takes over its agentId and nothing else
could ever close it.
Without it the launch row reads `done`, so a parent parked on round 2 fell through `subagentRunning` to `incomplete`. Every run writes the same
`agent-<id>.jsonl`, so the Analytics spend skips `resumed` rows — the launch row already claims that whole file.

**Liveness facts for backlog-manager (#588).** Each row also carries `background`, `model`, `lastWriteAt`, `lastTool`, `endStatus` and `blockedReason`, and the
body carries `parentLive`; the drawer draws none of them yet — backlog-manager's subagent list is the consumer, since it cannot mount `~/.claude`. The reducer
derives `background` (async ack, or any resumed row), `endStatus` and `model` (`toolUseResult.resolvedModel`) from the parent transcript; `session-detail.ts`
overlays the rest from the subagent's own files (`subagent-facts.ts`: the meta file's `requestShape` and `model`/`pickedEffortModel` win, then the
transcript's mtime and its last 64 KiB, memoized on size and mtime). The route reads them a few subagents per event-loop turn (`readSubagentFactsAsync`,
#891), and the memo is held per session (the 32 most recently used, `FACTS_SESSIONS_MAX`), all its subagents together: a poll goes through them in the same
order every time, so a cap over subagents would miss on every one once a session has more than the cap. `blockedReason: 'rate-limit'` needs an API-error record
(`isApiErrorMessage`) whose
`error` is `rate_limit` or whose text names 429 / rate limit / usage limit — an ordinary reply that mentions a rate limit never matches. The "didn't finish
before the previous session ended" notification already closes its row, as `stopped`; only its `endStatus` reads `killed`. `parentLive` is `true` when a live
`claude` argv names the session, or when Claude Code's registry (`sessions/<pid>.json` in `~/.claude` and every other [login folder](accounts.md#login-folders))
maps it to a live `claude` pid — the only proof for a plain
terminal `claude` — `false` only when the probe and the registry both answered, and `null` otherwise (Docker's skipped probe included).

`useSessionDetail` keeps polling that endpoint **every 3s for as long as the row stays
open** — not once on expand — because the panel is watching live work. It clears its state
when the selected id changes, so switching rows never flashes the previous session's
agents, and it keeps the last snapshot when a fetch fails rather than blanking the panel — a non-2xx answer and the server's `{ error: true }` body
included (`nextDetail`, `lib/sessionDetail.ts`). `Couldn't read this session.` shows only when the id's *first* answer failed. Like the other poll hooks
it skips a tick while a fetch is out (`createPollSeq`), applies only the newest answer, and bounds each fetch (`pollFetch`).

**The timeline.** Each agent gets a start→finish bar on **one shared time axis**: the
range runs from the earliest launch to the latest end, with `now` standing in for agents
still running (`timeRange` in `lib/sessionDetail.ts`, beside `agentBar` and `agentMeta`). The sharing is the whole point —
overlapping bars are agents that ran in **parallel**, which is what you want to know about
a fan-out and what you cannot see if each bar is scaled to its own duration. `now` is read
per render, so the 3s poll makes running bars grow on their own. An agent with no parsable
start timestamp still gets a row, just no bar.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - server/lib/agents.ts
    - server/lib/agents-cache.ts
    - server/lib/jsonl-tail.ts
    - server/lib/title-cache.ts
    - server/lib/record-cache.ts
    - server/lib/model-identity.ts
    - server/lib/compact-history.ts
    - server/lib/tasks.ts
    - server/lib/plan-progress.ts
    - client/src/lib/tasks.ts
    - client/src/components/SessionDetail.tsx
    - client/src/hooks/useSessionDetail.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
