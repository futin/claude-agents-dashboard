# Sessions — live monitor, status machine, subagent detail

The default section: every Claude Code session, refreshed on the interval the Settings
page sets (3s by default), sorted most-recent-first. Everything is derived from the
transcript files on disk. `useSessions` also carries the per-device scan knobs as query
params, so a changed row count or window takes effect on the next tick. A tick that finds the previous scan still out is
skipped (`createPollSeq`, `client/src/lib/pollSeq.ts`), so a slow scan can never land after a newer one and step the board backwards. Only a request settling frees
that skip, so each one carries a 30s bound (`pollFetch`, the same file): a hung scan fails there, the rail's foot turns to `disconnected — server stopped?`, and the next
tick's success turns it back. The Routines polls, the PR card and the chat drawer use it as well.
The Sessions-side polls — `useSessions` and the drawer's chat, detail, spend, PR, pending-reply and fallback-row (`useLiveSessionRow`) polls — pause while the tab is hidden and poll at once on
return (`startVisiblePoll`, `client/src/lib/visiblePoll.ts`), so a forgotten or backgrounded tab stops costing the server a scan every 3s. `useSessions` keeps
polling hidden only while Settings → Local › Notify this browser is on (`SessionsView` passes `whileHidden`): the browser banners ride that poll, and their
whole point is a tab you are not looking at (`docs/subsystems/push-notify.md`). GitView's `useSessions` and every drawer poll pause unconditionally.
A scan that throws on the server answers 200 with `error: true` and no rows; `useSessions` keeps the last good rows instead (`acceptSessions`,
`client/src/lib/sessionsPoll.ts`), takes only `launching`, `usage` and `usageStatus` from the new body, and the rail's foot reads `scan failed — showing the last
good snapshot`. With no good snapshot yet the board says the scan failed instead of "Loading…", and GitView's Sync tracking never sees the empty list.

## The page

Two columns on the broad wrap (`SessionsView.tsx`): the list, in one of five **views**, and
a 320px **aside** carrying the Board card. Below `2xl` (1536px, the lock) the aside moves
above the list; **below `md` (768px) the card is replaced outright** by one pinned bar —
see §The phone strip.

The aside carried an **Account** card above it until the rate windows moved into the
shell's header chip: they are true of the account wherever you are standing, not of this
board, and reading them should not mean being on Sessions. See
[account-header](account-header.md).
- **Aside · Board** (`AsideBoard.tsx`) — everything true of the whole board rather than of
  the list: the clock, the [origin badge](remote-access.md), the counts (active, need you,
  rows shown, `claude` processes), the [remote-answers switch](remote-answer.md), and the
  one write action, **New session** ([spawn](spawn.md)). Nothing here filters or orders
  the list — that is the toolbar's job, which is the whole point of the split.
- **Aside · the phone strip** (`sessions/AsideStrip.tsx`) — the same card below `md`
  (768px), collapsed into one bar. See §The phone strip.
- **Toolbar** (`Toolbar.tsx`) — one row: the labelled view switcher on the left; on the
  right one shared track with the filter button, the `Sort: <key> (asc|desc)` label and the
  sort button. Both buttons open a popover (`Popover.tsx`: outside click and Escape close
  it, only one open at a time). The filter button is raised only while a filter is set, and
  then carries a count badge — the raised state means "something is hidden", not "this is a
  button". See §Filter + sort toolbar.
- **The five views** (`components/sessions/`) draw the same filtered, sorted array:
  - **Board** — three columns by what the session wants from you, *Needs you* · *Working*
    · *Quiet*, from `lib/triage.ts`'s `triageGroups`: a hold (or a terminal question)
    outranks the status, so a working session with a permission dialog open sits under
    *Needs you*. A card per session; the open one shows the expanded body inline.
  - **List** — one table; the open row expands underneath itself across every column. Columns: Session (title and pills) · **Project** (`repo ??
    project`, branch under it) · **Model** (`modelLabel`: `claude-opus-5-5` → `Opus 5.5`, date stamp and `[1m]` dropped, an unparsed id shown as is) ·
    Context · State · Activity · Last · Chat. Widths key on the table, not the viewport (container queries on `.s-card.ledger` — the aside and the Width
    setting decide the table's width). Under 950px the Project column collapses to 0px (not `display:none` — an open row's
    `colSpan={9}` would revive it as an unsized phantom) and the Session cell's `.repo-sub` line carries repo and branch, since
    the fixed columns alone sum to ~750px. From 1200px the text columns take percentage widths and
    Session, the one unsized column, takes what is left; before that it took every spare pixel and a wide table drew the rest as a clump on the right.
  - **Split** — a compact list and one inspector (title, meta, Context and Now tiles, then
    the expanded body). The first row is inspected until one is clicked.
  - **Tiles** — every session a metric card with its context percentage as the figure; the
    open tile spans two columns.
  - **Triage** — *Needs you* as hero cards with the hold named and one action (the chat
    drawer), then compact *Working* and *Idle* lists. Nothing expands here.

  Which of the five is showing is **not** persisted: `SessionsView` seeds a plain
  `useState` from Settings › Local › Display → **Default session view**
  (`defaultLayout`, default `board`), and the switcher changes it for as long as the page
  is open. A reload lands back on the setting — trying a shape out costs nothing and never
  silently becomes what every future load opens in. Which cards are open is not persisted
  either (see [view-persistence](view-persistence.md)).

## What a session shows

The atoms in `sessions/atoms.tsx`, in every view that has room for them:

- **Status dot** — one of four states (below).
- **Name + git branch** — a named session leads with its custom title and demotes the
  project to a pill; an unnamed one leads with the project itself (basename of the
  transcript's *first* `cwd` — where the session was launched, not where its shell has
  since wandered). Either way the row also carries its `gitBranch`. A session launched in a linked git worktree also carries `repo`, the main
  checkout's name (`server/lib/worktree-repo.ts`: the worktree's `.git` file, whose `gitdir:` must sit in a dir named `worktrees` — the same rule
  `isListedProjectPath` hides worktrees by — so a bare `proj.git` or a `--separate-git-dir` `/gitdirs/proj` names `proj` too; else the
  `.claude/worktrees/<n>` / `.worktrees/<n>` path shape once the worktree is deleted). `project` stays the worktree folder — pins and the chat drawer key on it. The Project filter files the row under
  `pickerProject` instead, the server's `pickerProjectOf` answer per row (the repo for a worktree, `null` for a dir Claude made for itself);
  `filterProjectOf` reads it and falls back to `repo ?? project` only for an older server. The List view's Project column shows `repo`.
- **Model + CLI version** — what the session is running. Every view shows the model through `lib/modelLabel.ts` (`Opus 5.5`); only the chat drawer's
  facts panel keeps the full id, the one place with room for it.
- **Surface pill** — where the session lives, when that isn't the obvious answer. A headless
  spawn appears in no other list, which is worth saying on the row rather than leaving to be
  rediscovered. `scan.ts`'s `sessionSurface` reads the transcript's own `entrypoint`: only
  `sdk-cli` (a headless `-p` run, which is what a [dashboard spawn](spawn.md) is) and
  `claude-agents-dashboard` (the same spawn under `SPAWN_OWN_ENTRYPOINT`) earn a
  `dashboard` pill, and everything else — an unrecognized or absent value included — is
  `local` and prints nothing at all. The fail direction is deliberate: under-claiming loses a
  pill, while a wrong `dashboard` would say a session is invisible to the desktop app when it
  is sitting in its sidebar. Two flags on a `dashboard` row change what it prints (`surfacePill` takes the whole session, so no render site can forget
  them): a `desktopOwned` row — imported into the desktop app, not yet continued there — prints nothing, since the pill's claim that no other list has the
  session stopped being true at the import, and a `handOverFailed` row reads `hand-over failed` instead.
  `lib/surface.ts` supplies the label and tooltip, and the pill has
  no handler of its own — clicking it toggles the row like the rest of `.r1`. Which surface
  can continue what is mapped in [session surfaces](session-surfaces.md).
- **Context bar + %** — current context tokens vs. the session's window. No record on disk names that window, so it is inferred (#159). The model
  maximum is 1M once context has passed 200k — live, or at the session's newest compaction, whose `compact_boundary` `preTokens` `compact-history.ts`
  finds the same way the title is found below — or when the model id carries `[1m]`. Otherwise it is the model's native window: 1M for Opus, Sonnet,
  Fable and Mythos from 4.6 on, 200k for Haiku, anything older and any id that doesn't parse. The id is the session's own model attachment
  (`{"type":"attachment","attachment":{"type":"model","identity":{"modelId":"claude-opus-5-5"}}}`, newest wins, found by `model-identity.ts`), else
  `message.model`. That maximum is then capped at the session's own `autoCompactWindow` — an `env` `CLAUDE_CODE_AUTO_COMPACT_WINDOW` first, then
  `modelSettings[<model id>].autoCompactWindow` (tried as given, then without `[1m]`), then the top-level setting — read by `compact-window.ts` from its
  user, project, local and managed settings files, as Claude Code caps it — unless context has already passed the cap, which proves it is not in force.
  Missing the per-model entry is what put an Opus 5.5 session at 201k on a 1M gauge: the top-level 200k was the only cap read, and 201k "proved" it gone.
  The settings are pinned per transcript the first time they are resolved, because a session loads its settings once, at start: a later edit moves only
  sessions first seen after it. The pins are bounded: a transcript `readTranscript` finds gone drops its pin, and past `FROZEN_MAX` (4096) the least
  recently read pin is evicted, so that transcript re-resolves on its next read as one first seen after a restart does. The model is not pinned, so a `/model` switch moves the cap with it. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the dashboard's own env overrides all of it. Turns orange/red as it
  fills.
- **Activity line** — the most recent tool call (e.g. `Edit server.ts`,
  `Task Explore: map the codebase`).
- **Task pill** — `7/13` with a mini bar, when the session has built a task list (`TaskCreate` / `TaskUpdate`); a finished list reads `13/13 ✓`, dimmed.
  `TaskPill` renders at **three** sites: last inside `Tags` (Board, Split, Tiles, and Triage's *Needs you* cards), last in `ListView`'s `.name` cell, and
  after the name/branch in Triage's Working and Idle rows (`QRow`) — the last two draw their pieces themselves and never use `Tags`. `QRow` keeps the pill at
  every width, while it drops the branch, gauge and age on a phone, because progress is what a working row is scanned for. It carries no handler, like the other pills, and nothing at all for a session without tasks. The list behind it is
  [below](#the-task-list-and-why-it-folds-the-whole-file).
- **Relative time** — since the last conversational message.
- **Chat button** — the one way into this session's [chat drawer](chat.md), and the place
  it names a hold. It stops the click from reaching the card it sits in, so opening the
  drawer never also toggles the row.
- **Stop control** — a `stopping…` badge beside the activity line, plus a two-stage
  `Stop session` → `Really stop?` pair (and `Force stop` once stopping) in the expanded
  body (`sessions/Expanded.tsx`, shared by every view that opens a session) and in the
  [chat drawer](chat.md)'s sidecar — both render `sessions/SessionStopControl.tsx`. It renders
  only for a session carrying `Session.stopState`, i.e. one this server still holds a
  child handle for; `lib/stopControl.ts` decides every branch. Absent for every other
  row, deliberately — see
  [spawn](spawn.md#stopstate-and-why-it-is-absent-rather-than-false). A live process this
  server holds no handle for (a restart, another launcher) carries `Session.processLive`
  instead and gets no Stop control — see [spawn](spawn.md#processlive-the-live-process-this-server-cannot-signal).

### The task list, and why it folds the whole file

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
of 256 files (`MAX_ENTRIES`): every device polls with its own `?limit=` (up to `SCAN_CAPS.limit`, 50) and `?project=`, and notify and row lookups add more, so
the cap must exceed that union — an LRU smaller than a cyclic working set re-folds every file in full on every poll (#635). Eviction then reaches only
sessions no device shows, and one that comes back re-folds in full.

**A cold fold never runs on the poll's synchronous path** (#721). `scanSessions` calls `readSessionTasks` row by row, synchronously, so a cold fold of a
multi-megabyte transcript there held the event loop for the whole file. `scanSnapshot` therefore awaits `warmSessionTasks` over exactly the scan's
candidate pool (`scanCandidates` in `scan.ts`, the same selection the scan itself makes) before it scans: the warm folds each file through
`foldLinesInSlices` (`jsonl-tail.ts`, 1 MB slices with a yield between them) into the same cache entry, and two warms of one file share one fold. The scan's
own calls then read only what was appended since. The server also kicks `warmDefaultSessionTasks` at startup beside the desktop-store warm, for the
unfiltered default rows, so the first poll after a restart usually finds the folds done.

The scan's other cold reads are warmed the same way, in this order (`warmPoll` in `scan-snapshot.ts`): the root's first listing walk (`warmListing`,
below), then one 16 KB head per transcript in the lookback (`warmLaunchCwds` in `transcript.ts` over `lookbackRefs` in `scan.ts`, the list
`scanCandidates`' project pre-filter reads `launchCwd` from), then the folds, then each candidate's 256 KB tail (`warmTranscripts`, into the tail memo the
rows read through `readTranscript`), then the agent fold of each candidate with an `agent-*.jsonl` written within `SUBAGENT_STALL_MS`
(`parentsWithFreshSubagents` in `scan.ts`, folded by `readAgentsCachedAsync`, #790) — the parents whose fold `subagentRunning` would otherwise run
synchronously. Each warm does the same reads into the same cache the scan would, a few files per event-loop turn: it yields once 8 ms
of work is spent (`sliceClock`). Each warm also opens a file its cache misses asynchronously first (`openAhead`, `server/lib/open-ahead.ts`), as do
the desktop-store warm and the startup cwd warm: on this machine an on-access scanner held single `openSync` calls 45–102 ms (2026-12-03), and the async
open moves that wait to the threadpool, so the read's own open finds the verdict cached (sync opens then peaked at 23–38 ms). On 2026-12-03 (macOS, 3,700
transcripts, load averages 10–26 on 10 cores) a cold first poll's longest event-loop block went from 533–660 ms on `main` to 40–113 ms over 16 runs,
three of them above 100 ms.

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

Off the poll, a single-row read from the row endpoint still folds synchronously: `sessionFromRef` pays a cold fold inline, into the same cache the warm
fills. Notify's `resolveSessionLabelAsync` warms that one transcript in slices first (#790), so its `sessionFromRef` finds the fold up to date. Measured 2026-10-07 on this machine: the largest transcript, 23,023,739 B with no task records, took 37.6 ms on the first call and 0.1 ms on the second;
a 5,883,377 B transcript holding 4 tasks took 9.9 ms, then 0.0 ms. Design and the record shapes it was measured over:
[the spec](../superpowers/specs/2026-10-07-task-progress-design.md).
With the plan markers added the same 23.0 MB transcript's first call took 132–148 ms and the second under 0.1 ms (measured 2026-10-07; the Agent calls that
carry whole dispatch prompts are the new cost; gate 1.5 s).

### The chat button is also where a session says it needs a human

Every hold routes to the same place — the drawer — so they share the one control rather
than competing as separate pills among the printed fields. `chatTab()` in `lib/holds.ts`
maps `holdKind` to a label, so the nearest thing to a blocked session wins — and that
precedence lives in one place, shared with the Board card's hold count, the triage
grouping and the browser notifications instead of being restated per reader:

| `Session` flag | Label | Tone |
| --- | --- | --- |
| `remoteQuestion` | `Answer` | amber, pulsing |
| `remotePlan` | `Plan?` | amber, pulsing |
| `remoteReply` | `Reply?` | amber, pulsing |
| `permissionWait` | `Allow?` | mustard, pulsing — answerable only in that terminal |
| none | `Chat` | outlined, no tint |

Mustard rather than amber for the last one keeps the "needs you, but not here" case visually
apart from the three you can act on from the phone.

### Phantom rows: a session that doesn't exist yet

Every view also renders `SessionsResponse.launching` — sessions [spawn](spawn.md) has
started but whose transcript hasn't appeared on disk yet — at the head of its list (the
Working column, on the board). They are a different kind of thing from every other row
here: nothing about them comes from a transcript, because there isn't one. Each carries
only what the launch request knew — project name, a 120-character prompt preview — plus a
state word: an ink `starting…` (the dot pulses in ink, since green already means working),
or red `failed` with the child's stderr tail (or a synthesized reason) as the activity line.
Where the view draws cards, a phantom is a dashed one — the design's drop-target outline,
for a session that does not exist yet.

Three properties keep them from complicating the rest of this document:

- **Never interactive.** No chat tab, no expand, no hover lift — there is nothing to open.
  A row you cannot click needs none of the status machine below.
- **They disappear by themselves, with no client-side reconciliation.** `serveSessions`
  calls `adoptLaunched(ids)` with the freshly-scanned session ids *before* it calls
  `listLaunching()`, so the poll that first sees the real transcript is the same poll that
  stops sending the phantom. Those ids have passed the `?project=` filter, so a launch into a
  project the filter hides is asked about directly — `launchRowIds` (`scan.ts`) reads its
  transcript under the list's own skips — or it would sit `launching` until the 60s TTL (#471). The row is never rendered twice, and the client never has to
  match one against the other. **One exception, and it is why `LaunchingSession.resume`
  exists:** a [resume](spawn.md#resuming-an-ended-session-resume) launch reuses an existing
  session id, so its transcript is already on disk and seeing it in a scan proves nothing —
  `adoptLaunched` skips those entries deliberately, or the first poll would delete them and
  swallow a failure before it could be rendered. They leave the store by TTL, `stopSession`,
  or a failure instead, and `SessionsView` drops a `launching` resume phantom (the real row
  *is* the progress indicator) while still rendering a `failed` one — `phantomRows` in `client/src/lib/filterSort.ts`.
- **They can outnumber the real rows only briefly.** A `launching` entry that nothing
  adopts is dropped after 60s; a `failed` one after 5 minutes. Both live in RAM only (the
  store in `server/lib/spawn.ts`), so a server restart clears them.

A launching entry also renders when the filtered session list is empty — a fresh dashboard,
or filters that exclude every real row, must still show the launch you just started, which
is why the empty state checks both lists.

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

**It sinks below the tail window.** `readTranscript` reads only the last 256KB; on a busy
session the record ends up far below that (observed 764KB below EOF on a 1.2MB
transcript), where no scan order helps. Widening the window is not the fix — transcripts
here run to several megabytes and the scan re-reads every session that changed on every poll. So
`title-cache.ts` searches the tail first (free — those bytes are already decoded) and only
on a miss hunts backward through the rest of the file a chunk at a time, newest hit wins.
The search and its memory live in `record-cache.ts` (`createRecordCache(marker, extract)`),
which `model-identity.ts` reuses for the model attachment that sizes the context window, and
`compact-history.ts` for the newest compaction's `preTokens`.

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
| **finished** (end_turn or API error) | 🟡 `incomplete` | ⚪ `idle`           |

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
  or an API-error record: see below) is NOT working even if recent — the ball is in the human's court.
- **working** also comes from a **running subagent** (bug-25) — the one cell-override below
  the question rungs and the liveness gate. A parent parked on a dispatched agent writes
  nothing while it waits: a background launch acks and ends its turn (`end_turn`, so the 2×2
  says `idle` once stale), a sync launch sits on its `tool_use` (so it says `incomplete`,
  "stalled"). The subagent writes its own file, `<projectDir>/<id>/subagents/agent-<hex>.jsonl`
  — no sidechain record ever lands in the parent transcript — so `scan.ts` `subagentRunning`
  reads it, only for a row the 2×2 would otherwise leave idle or incomplete. All three must
  hold: an `agent-*.jsonl` written within `SUBAGENT_STALL_MS` (**15 minutes** — longer than the
  Bash tool's 10-minute maximum timeout, so a subagent inside its longest single tool call
  still counts); its newest message mid-turn (a finished subagent ends `end_turn` or on an API-error record); and the
  parent still showing a launch `running` in `readAgentsCached` (a `SendMessage` resume counts — see
  [Expandable subagent detail](#expandable-subagent-detail)) — the veto for Esc, which
  records the launch's `tool_result` but leaves the subagent file fresh and mid-turn. A dead
  process still reads `idle`, and a question still wins. Out of scope: a parent parked on a
  background `Bash`/`Monitor` task has the same `end_turn` shape and still reads `idle` — it
  has no subagent file and no reliable liveness signal.
- **incomplete** (yellow, "pending") — either recent + finished (your turn to reply) or
  stale + unfinished (stalled mid-task).
- **idle** (gray) — stale AND the last turn finished, cleanly or on an API error.

**API-error turn ends.** When a request fails for good (usage limit, signed out, server error), Claude Code ends the turn with a synthetic assistant record:
`isApiErrorMessage: true`, an `error` kind, `model: "<synthetic>"`, zero usage, one text block, and a `stop_reason` that is not `end_turn`. `transcript.ts`
reads the flag, so the turn counts as finished for the session and, through the same `turnComplete`, for each subagent the limit stopped. There is no fifth
status, because the state behaves like `incomplete`: nothing is running and the next move is a prompt. What the row lacks is the reason, so the record also
becomes `Session.apiError` (`kind`, `text`, and `resetsAtMs` from `quotaLimits.resetsAt`, never parsed out of the localized text), absent on every other row.
`.api-err-badge` shows it as visible text in the activity line (`lib/apiError.ts` picks the words). The status alone does not carry the reason: a stale row
reads `idle` with the badge still on it.

A `server_error` is sometimes retried within the same turn, 3–15 s later. The row then reads `pending` with the badge for a poll or two, and `working` once
the retry's record lands. That flicker is accepted: the alternative, waiting out a timeout, is the false `working` this replaced. Two readers cannot accept it, because each acts once on
what it reads: the desktop hand-over ([spawn](spawn.md#launching-in-the-desktop-app)) does not treat an API-error record as settled, and Git Sync
([git-stats](git-stats.md)) keeps a run going while the row has `apiError` and a live process.

**Process-liveness gate (overrides the 2×2):** a cleaned/interrupted session's last
record often has no `end_turn`, so on disk it looks recent + pending = `working` forever
even though nothing runs. So `scan.ts` `probeProcesses()` shells out — `ps -Ao pid=,comm=`
for the pids whose comm ends in `/claude` (or *is* `claude`), then
`lsof -p <pids> -a -d cwd -Fn` for those pids' cwds; a session with **neither** cwd key in
that set is forced to `idle`, no matter the transcript. That one `ps` stdout also yields
`runningClaudeProcs` (the count of matching pids; `null` when `ps` failed, `0` when it ran and
matched nothing), so a probe forks one `ps -Ao pid=,comm=`, not a second one for the count
(`countClaudeProcs`). The same probe runs `ps -Ao pid=,args=` for `processLive` ([spawn](spawn.md#processlive-the-live-process-this-server-cannot-signal)).
`scanSnapshot` likewise takes one listing of the transcript tree per request (`sharedListing`, at most 1 s old — below) and
hands it to both the held-wait sweep and the scan (`ScanOptions.transcripts`).

**The probe is async and shared, and `scanSessions` spawns nothing** (#481). The children run through async `execFile` — both `ps` reads in parallel, `lsof`
after them only when `ps` named a claude pid — each under its own 2 s kill timer (`runProbeChild`; `execFile`'s own `timeout` can report success with empty
stdout on a stalled loop, #168), so a hung `lsof` costs the requests waiting on that probe its timer, never the whole server's event loop. `scanSnapshot`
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
or past `ORIGIN_MAX` least-recently-used (#721, the project pre-filter below). A head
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
RAM-only stop mark per id (`stoppedSessions()`, [spawn](spawn.md#stop-marks-a-stopped-row-reads-dead-even-in-a-shared-cwd)), and a row whose newest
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

**Empty-session filter:** `/clear` (and opening a new session) starts a fresh UUID
transcript holding only `queue-operation`/`attachment`/meta records with no
user/assistant message yet. Its fresh mtime would read recent + `turnComplete`(default) =
`incomplete`, showing a phantom "pending" row beside the real session `/clear` abandoned —
and there's no on-disk link from the new session back to the cleared one to dedupe by. So
`scan.ts` drops any transcript whose `hasMessages` is false (`transcript.ts` =
`newestMessageSeen`, true once a `message.role` user/assistant record appears in the
tail). Nothing to show → not shown. The old session ages to `idle` on its own once stale.

**Slash-command-only filter:** a `/login` (or a `!ls` bang command) run in a fresh terminal
writes a transcript of nothing but local plumbing — a `<local-command-caveat>`, the
`<command-name>` echo, a `<local-command-stdout>` — and stops. No assistant ever answers,
so there are no tokens, but those records *are* `message.role: user` records, so the
empty-session filter above waves them through: fresh mtime + a user newest record =
recent + turn-open = a 0% yellow "your turn" phantom. `transcript.ts` therefore also
exposes `commandOnly`, and `scan.ts` drops it on the same "nothing to show" policy.

It is decided from the newest conversational record (content text starts with
`<command-name|-message|-args>`, `<local-command-*>`, or `<bash-input|stdout|stderr>`)
**plus `tokens === 0`**. The token half is load-bearing in the honest direction: the same
command run at the *end* of a real session leaves usage on an older assistant record, so
that session keeps its row; and a fresh session where you typed a real prompt the assistant
hasn't answered yet also has zero tokens but real content, so it keeps its green row too.

The same "nothing to display" policy drops the dashboard's own token-renewal turns: a
transcript whose `projectPath` is `token-refresh.ts`'s `refreshCwd()`
(`~/.claude/dashboard-refresh`, the dedicated cwd those runs use) is skipped — see
[usage-limits](usage-limits.md).

**Archived-session filter:** "delete" in the Claude Code desktop app's session list is an
**archive** — it flips `isArchived` in the app's own record and never touches the
transcript, so the row used to survive every 3s poll and only vanish once it aged out of
`lookbackHours`. `server/lib/archived.ts` reads the app's store
(`~/Library/Application Support/Claude/claude-code-sessions/<install>/<account>/local_*.json`,
both segments wildcards — a second signed-in account adds a second account dir) and returns
the `cliSessionId` of every archived record. That id, not the app's own `local_<uuid>`
`sessionId`, is what the `.jsonl` is named after; a record without one never started a CLI
run. Un-archiving is free: reopening from the app's Archived list rewrites the record, so
the session comes back on the next poll.

Two properties make it affordable and safe:

- **mtime-keyed cache.** The records are ~200 KB each (they embed
  `remoteMcpServersConfig` with full tool descriptions); parsing all 669 on this machine
  (2026-09-01) costs 4.0s against a 3s poll, while stat-sweeping them costs 3ms. So the sweep re-reads
  only records whose mtime advanced — and archiving rewrites the record, so its mtime moves.
  A record whose mtime is unchanged is never re-read. Within a re-read, a prefix read
  (8 KB, where both top-level fields actually sit) is trusted only to say *"not archived"*;
  hiding a session always costs a real `JSON.parse`, so a false positive in the cheap path
  cannot reach the caller. One shared pass (`classifyRecord`) fills both the archive and the live verdict per record, from at most one prefix read
  and one parse, and the server warms that cache at startup (`warmDesktopStore`, yielding between records) so the first poll after a restart does
  not classify the whole store on the request path — measured 2026-11-25 at 1,646 records, 227 MB, a cold pass of both readers cost ~5.6 s.
  `scanSnapshot` awaits a warm still in flight (`desktopStoreReady`) before it reads the store, so a poll that lands during the warm answers late
  instead of sweeping the rest of the store inline; a second `warmDesktopStore` call while one runs shares it, and one after it settles starts a new pass.
  A poll then sweeps the store **once** (`desktopStoreIds`, #721), taking both the archived and the live set from that one pass; before, each reader
  re-stat-ed every record.
  The two synchronous readers in `api.ts` (the resume refusal and the single-row read) are not gated: they run on a click, not on the poll.
- **Fail open.** Missing store (every non-macOS host), unreadable file, malformed JSON,
  absent flag → empty set, nothing hidden. Wrongly hiding a live session is the harmful
  direction. A transcript with **no** app record — a terminal `claude` run, a dashboard
  spawn — is never filtered: the app's list never showed it, so there is nothing to mirror.
  `desktopLiveSessionIds` reads the same records with the **inverse** fail direction — it names the sessions the app holds open (`Session.desktopOwned`),
  where a false "not owned" admits a second writer, so an absent or odd `isArchived` counts as live. See [session surfaces](session-surfaces.md).

The filter is applied at the **call sites**, not inside `listTranscripts()`: `scan-snapshot.ts` passes
`desktopStoreIds().archived` into `scanSessions`, and `management.ts` passes `archivedSessionIds()` into `listRecentProjects`
([configs](configs.md)), the same injected-Set pattern as `pendingIds`. Two other readers
deliberately keep seeing archived transcripts — `analytics.ts` `listReports` through
the held listing (`sharedListing`, each ref it uses stat-ed again; a kaizen entry must still resolve its transcript), and the `api.ts` id lookups
behind the transcript and chat panels through `resolveTranscript` (a panel already open would 404 for no gain).
`usage-ledger.ts` is unfiltered for the same kind of reason — token history is not rewritten
by a delete — but it no longer calls `listTranscripts` at all: it reads `scan.ts`
`listUsageTranscriptsInSlices` (the yielding form; the sync `listUsageTranscripts` is left to scripts), the top-level files *plus* each session's
`<sessionId>/subagents/*.jsonl`, which is where subagent spend now lives (see
[usage limits](usage-limits.md)). That enumeration walks the tree itself and takes no
`archivedIds` either.

**Candidate pool vs. row cap:** both filters can only be decided *after* parsing, so
`scan.ts` over-fetches — the recency sort takes `maxSessions * 2` candidates and the build
loop breaks at `maxSessions`. Without that, a dropped transcript cost a display slot: two
`/login` phantoms on a `maxSessions: 5` config rendered 3 rows. With no phantoms present the
loop still breaks at the cap, so the common case parses exactly as many transcripts as before.
Archived ids are dropped before the sort, so a deleted session doesn't eat a pool slot either.

**Project filter before the cap.** `?project=` (repeatable; `projectParams` in `api.ts` → `ScanOptions.projects`) narrows the pool *before* the slice, so a
project with no session among the newest `maxSessions` overall still fills its rows; without it the toolbar's Project facet could only hide rows the
payload already had. The pre-filter cannot afford `readTranscript`'s 256 KB tail on every transcript in the lookback (226 at 7 days, 2026-10-21), so it
names each one's project from `launchCwd` — the 16 KB head read, cached per file in `originCache` alongside `resolveOriginCwd` (an LRU of `ORIGIN_MAX`, 4096
files, that drops a transcript found gone, #721). A transcript whose head
holds no cwd yet stays a candidate, and every parsed row is checked against the set again, so the cheap name only decides what gets parsed, never what is
shown. Those still-unknown transcripts get a `maxSessions * 2` pool of their own beside the matching ones' (#481): sharing one pool, a run of recent
headless transcripts with no cwd yet could fill it ahead of every match and leave the filtered board short of rows. The same pass builds `SessionsResponse.projects` — every project in the lookback, plus the rows' own — which is what the picker offers.

**One row per session id, not per file.** An id does not name a file: records are filed under
the project dir derived from the cwd at write time, so a session that `cd`s into a git worktree
keeps its id and starts a *second* `.jsonl` in a second project dir. `scan.ts` `newestPerId`
collapses the candidates to one ref per id (newest file wins) **before** the slice — otherwise
one session spends two pool slots on itself and is pushed as two `Session`s with the same id,
each parsed from a different half, so it can read `working` and `idle` at once. `listTranscripts`
stays the raw per-file enumeration — `analytics.ts` needs every half, and so does the usage
ledger, which gets them through `listUsageTranscriptsInSlices` — and
`findTranscript` is the same reduction for the single-id lookups that resolve an id to a file to
read — a plain `find` would serve the abandoned half to the detail or [chat](chat.md) panel.
It walks the directory names and stats only the matches, because an id lookup needs no other file's mtime.

**Directory mtime cannot replace the per-file stat.** An append does not move it: in 87 of 92 project dirs the newest transcript was more than 1 s newer
than its dir (2026-11-03, WSL2). Knowing a file is still old takes a stat, because any old file can be appended to — so the held listing *tiers* its stats
instead of skipping them (below, #662).

**The readdirs are cached by directory mtime** (`server/lib/dir-cache.ts`, #541). Re-reading directories that had not changed, not the stats, was most of
the walk: on 2026-11-24 (macOS, 366 project dirs, 3,477 top-level transcripts) `listTranscripts` took 57 ms warm, 32 ms of it the `readdirSync` of every project
dir and 8.7 ms the stats. A directory's mtime does move when an entry is added, removed or renamed, so `cachedEntries(dir)` stats the dir and serves the held
entry list while its `mtimeMs` and `ino` are unchanged — and only when that list was read at least `RACY_MS` (2 s) after the mtime, git's "racily clean" rule,
so a coarse-mtime filesystem (1 s on HFS+ and some WSL or network mounts) cannot hide an entry created in the same tick as the read. Re-reading a dir drops
the held lists of child dirs it no longer names. A walk without tiers still stats every file, so there an append to an old file shows on the next walk.
After, on the same machine (2026-11-24, macOS, 367 project dirs, 3,480 top-level transcripts): `listTranscripts` 52 → 16 ms warm median, and
`findTranscript`'s no-refs name walk 35 → 1.2 ms. Two smaller per-poll costs went with it: `subagentRunning` keeps each subagent file's verdict against
its `mtimeMs` and `size` and re-parses only a file that changed (each scan starts with `pruneSubagentVerdicts`, which drops every entry past `SUBAGENT_STALL_MS`, so a session that left the candidate pool does not
keep its entries, #790), and launch adoption's
`launchRowIds` takes the poll's own listing (`sharedListing`, required by its type) instead of walking the tree per launching id.

**The tail scans are memoised by size and mtime** (`readTranscript` in `server/lib/transcript.ts`, #587). After #541 the walk was no longer the cost: the
poll's `readTranscript` over the pool (`maxSessions * 2`, 100 at the default 50) re-read 26.2 MB of 256 KB tails and re-parsed them every 3 s, 158.0 ms warm
against 13.8 ms for the walk (2026-11-27, macOS, 3,481 top-level transcripts), though almost none had changed since the previous poll. `readTranscript` now
stats the file first and reuses the held tail scan when `size` and `mtimeMs` both match; otherwise it reads and replaces it. The entries are kept in
least-recently-used order and capped at `TRANSCRIPT_MEMO_MAX` (1024) — room for the pool, `management.ts`'s per-project-dir parse and the id lookups. Only
the scan is held: the context window and percent are recomputed on every call, because `resolveWindow` reads the env overrides and `frozenCompactWindow`
its own cache, and each call gets a new result object whose nested `activity` and `apiError` are frozen, so no caller can change what the next poll is
served. A call with a non-default `tailBytes` bypasses the memo. The accepted blind spot is a rewrite to the same byte length that also restores the old
mtime; transcripts are append-only, so it does not happen in practice. After, on the same machine (2026-11-27, macOS, 3,483 top-level transcripts): the
same 100 reads 0.6 ms warm with nothing appended — every changed file still costs its full tail read.

**Every request path reads one held listing** (`server/lib/transcript-listing.ts`, #472). The module holds the newest listing of one root and the time it
was taken. `sharedListing(root, nowMs, maxAgeMs)` serves it while it is at most `maxAgeMs` old, otherwise walks once and holds that. `scanSnapshot` passes
`POLL_LISTING_MAX_AGE_MS` (1 s, #587) and reads the age off the probe's clock: under the 3 s poll, so one tab still lists fresh on every poll, while a
second tab and the hub's sessions tile polling inside the same second share one walk, as they share the process probe. Every other reader takes the
default `LISTING_MAX_AGE_MS` (3 s, the default poll interval). Its readers: the `api.ts` id lookups through
`resolveTranscript` (session detail, spend, chat, `sessionExists`, PR, the routine-run resolve, the row endpoint), and every pin and project list —
`readyPinListOptions` (`management.ts`) carries the listing, so a pin toggle's membership check, `pins.json` snapshot and reply share one walk, and
`git-stats.ts`, `git-fetch.ts` and `routine-store.ts` build their `listPinRows` options through it too — one option set, Claude
roots included, so a pin reads the same `listed` in all of them (#580). One pin toggle went from 43–55 ms warm to 7.5–14 ms
(2026-11-15, WSL2, 656 transcripts). `listTranscripts(root)` with no tier state stays the fresh walk (every file stat-ed, readdirs gated by `dir-cache.ts`); `test/guards/transcript-walks.test.ts` pins the few files that may walk the whole tree — a
`listTranscripts(`, `listUsageTranscripts(` or `listUsageTranscriptsInSlices(` call, or a `findTranscript(` given no refs.
`analytics.ts` reads the held listing and stats again only the
refs its reports use, so a report never keys its cache on a lagged size. The usage ledger is the one reader that must not take the held listing: its
window sum drops any event at or before the previous tick, so bytes a lagged listing hides past a tick are lost, not counted late — it keeps its own
untiered walk, once a tick ([usage limits](usage-limits.md)).

**The held listing tiers its stats** (`StatTiers` in `scan.ts`, owned by `transcript-listing.ts`, #662). A file never seen, or last seen with an mtime
within `HOT_AFTER_MS` (7 days) of the walk's clock, is stat-ed on every walk. The rest — the cold tier — is re-stat-ed round-robin: each walk stats
`ceil(cold × elapsed / COLD_CYCLE_MS)` of them, least recently stat-ed first, and the whole cold set once a `COLD_CYCLE_MS` (30 s) has passed since the
previous walk; every other cold file is answered from its remembered ref. A file the readdir no longer names leaves on that walk, and a stat that fails
drops it. Seven days is well above the poll's 48 h default lookback, so at any `LOOKBACK_HOURS` under 168 every row the poll shows is hot (a
longer lookback can show a cold row, whose held size and mtime may then be a cycle old). **Accepted lag:** an append to a transcript idle
for more than 7 days reaches the listing up to 30 s late — a session resumed into one shows its row (and its new mtime) that much later — and the re-stat
that sees it makes it hot again. Readers that go on to read the file (`resolveTranscript`, `readTranscript`, `analytics.ts`) stat it again themselves,
so they never see a lagged size. On 2026-12-01 (macOS, 3,538 top-level transcripts, 311 touched in 7 days) a walk at the poll's 1 s cadence went from
3,538 stats in 13.3 ms (median) to 419 stats — 311 hot plus a 108-file cold slice — in 7.1 ms. `resetListingCache` drops the tier state with the held
listing.

**A root's first walk is made in slices** (`warmListing`, #721). With no tier state yet every file is stat-ed, about 100 ms in one turn over 3,700
transcripts (2026-12-03), so `scanSnapshot`, `warmDefaultSessionTasks` and the startup cwd warm (`warmProjectCwds`) await `warmListing` before their
`sharedListing`: it walks through `listTranscriptsInSlices` (`scan.ts`), yielding between dirs and stats, seeds the tiers exactly as a synchronous first
walk would and holds the result, so the `sharedListing` after it serves that. Concurrent calls for one root share the walk; a held listing inside the max
age, or tiers already seeded, make it a no-op — a seeded walk stats only the hot and due files, which `sharedListing` does in one turn.

`resolveTranscript` takes the held refs for the id, stats each again so size and mtime are current, drops the gone ones and reduces with
`newestPerId`; an id the listing lacks falls back to `findTranscript`'s name walk, so a session created after the listing is found on its first
request. Two accepted lags, each at most 3 s: a split session whose second half starts in a new dir resolves to the old half until the next
listing, and a project whose first transcript is newer than the listing is not yet pinnable (404). `notify.ts` and `handover.ts` stay on
`findTranscript`: they run once per event, not per poll.

**Signals** come from the **newest message record** (newest tail record with
`message.role` of `user`/`assistant`): `transcript.ts` exposes `turnComplete` (default
true; false unless that record is an assistant with `end_turn` or an API-error record), `apiError`, `waitingOnQuestion`, and
`lastMessageTs` (that record's timestamp — the recency signal). Records without a role
(usage-only, meta, last-prompt, queue-operation) are ignored for state, and so are `api-request-blob` records, which carry a role but only replay
turns already recorded (`isConversationRecord` in `transcript.ts`).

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
`FOLD_CHUNK_BYTES` (1 MiB) with a `setImmediate` yield between them, so a multi-megabyte first open no longer holds the event loop — and every other request
behind it — for the whole parse (#563). The detail and spend requests a first open fires together share one fold: the second waits on the one in flight
(single-flight per entry) and then folds only what was appended since. The sync `readSessionFold` stays for scan.ts `subagentRunning`, which runs inside the
synchronous scan; it may land between two async slices, and is safe there because every slice resumes from the entry's current byte offset, so no record is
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
transcript's mtime and its last 64 KiB, memoized on size and mtime). `blockedReason: 'rate-limit'` needs an API-error record (`isApiErrorMessage`) whose
`error` is `rate_limit` or whose text names 429 / rate limit / usage limit — an ordinary reply that mentions a rate limit never matches. The "didn't finish
before the previous session ended" notification already closes its row, as `stopped`; only its `endStatus` reads `killed`. `parentLive` is `true` when a live
`claude` argv names the session, or when Claude Code's registry (`~/.claude/sessions/<pid>.json`) maps it to a live `claude` pid — the only proof for a plain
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

## Filter + sort toolbar

Controls above the list. All client-side but the Project facet, which also rides the poll as `?project=` (see *Project filter before the cap*). The filter and sort halves write the one persisted
`View` (`dashboard.view` — see [view-persistence](view-persistence.md)); the switcher does
not, and is the one control here that survives nothing:

- **View switcher** — Board · List · Split · Tiles · Triage. Owned by `SessionsView` as
  ephemeral state (`layout` / `onLayout` props), seeded from the `defaultLayout` setting.
- **Filter popover** — *Project* (pills from `availableProjects`, the server's lookback-wide `projects`; "All projects" clears. A linked worktree has no
  pill of its own: it files under its repo's (`filterProjectOf`), and a scratchpad or scratch workspace has none at all), *Status* (multi-pick
  pills with the status dot; none picked = all), *Active in the last* (the
  `ACTIVITY_WINDOWS` pill switch), and **Clear all**, disabled when nothing is set.
  `filterCount` counts a facet once however many values it holds, and is the badge on
  the raised filter button.
- **Sort popover** — the four keys (recency / tokens / name / status) with a tick on the
  current one and a one-line hint (`SORT_HINT`), then Ascending / Descending. The track's
  label reads `Sort: Recency (desc)`.

Which cards are open is deliberately not persisted (session IDs churn).

## The phone strip

Below `md` (768px) the aside card costs most of a screen before the first session row — so
`AsideStrip.tsx` replaces it with one 48px bar that pins under the nav. The list then
starts roughly a thumb from the top.

The bar is one tap and a button:

| Part | Collapsed | Open |
|---|---|---|
| the tap | the *needs you* count as an amber pill, and the clock | `BoardBody` — the Board card's facts and the remote-answers switch, under a **Board** title |
| — | the square **+**, always on the bar | opens the [spawn](spawn.md) panel |

It had a second half — the rate-window percentages, opening onto the gauges — until the
account moved to the shell. Those are in the phone nav bar's chip now, readable from every
section rather than only from this list; see [account-header](account-header.md).

Two things are deliberate:

- **The panel is the card's own body**, not a second drawing of it. `AsideBoard.tsx`
  exports `BoardBody` (plus `hasBoard`, so neither shape frames an empty box on a cold
  load); the desktop card is a title and a wrapper around the same element. A field added
  to the card is on the phone for free.
- **`BoardBody` takes `launch={false}` here.** The strip's square **+** never scrolls away,
  so repeating **New session** inside the panel would be one action with two controls.

### Pinned: full-bleed, and travelling with the nav

Pinned, the bar goes edge to edge — `--body-pad` cancelled by a negative margin, radius to
0, the card's lift down to a hairline — so it reads as part of the nav rather than as a card
floating over the list. At rest it is an ordinary card on the board.

Where it pins never moves: `top: var(--mnav-h)`, the bar's resting height. When the bar
auto-hides, `.nav.hid ~ .maincol .s-strip.stuck` lifts the strip by exactly that much, so the
two are always edge to edge. `--mnav-h` is why the phone bar has an explicit height rather
than a padding sum — the pin, the lift and `useStuckStrip`'s threshold all resolve through
that one token.

**The lift is a `transform`, not a moving `top`.** Animating `top` matched the bar frame for
frame under scripted scrolling (`60/60 · 44/44 · 25/25 · 0/0`) and still lagged it visibly
in the hand: the bar animates a transform, which the compositor runs off the main thread,
while `top` is a layout property needing a layout and a paint every frame — and the main
thread is the busy one during a scroll. Same curve on paper, a gap under the bar in
practice.

That fixed pin is also what keeps the *pinned/not* test simple: `lib/stickyStrip.ts` reads a
zero-height **sentinel** parked at the strip's unpinned position and compares it against
`--mnav-h`, with a 2px hysteresis band so a sub-pixel layout cannot flip the class on a
motionless page. `useStuckStrip.ts` wires that to a frame-coalesced `scroll` listener on
`window` — below `xl` (1280px) nothing in the app is a scroll container, so the document is what
moves.

### Why the nav bar waits for `--body-pad`

The two events have to coincide. The strip pins once its own inset above the bar has
scrolled away — `--body-pad`, so **24px** of scroll (14 on compact density). If the bar left
earlier it would be gone while the strip was still flowing, leaving a band of empty board
where the bar had been, and the strip would only snap up and go full-bleed once you scrolled
the rest of the inset. So `useHideOnScroll` now holds the bar until `--body-pad` has actually
passed under it, which is also the more defensible rule on its own terms: before that, no
*content* has gone under the bar for it to be in the way of. Coming back has no floor — up
is always immediate.

Measured at the same scroll position in all three configurations: default `24 / 24`, compact
`14 / 14`, and 125% text scale `24 CSS px = 30 scroll px / 30`.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/archived.ts
    - server/lib/transcript.ts
    - server/lib/config.ts
    - server/lib/agents.ts
    - server/lib/agents-cache.ts
    - server/lib/jsonl-tail.ts
    - server/lib/title-cache.ts
    - server/lib/record-cache.ts
    - server/lib/model-identity.ts
    - server/lib/compact-history.ts
    - server/lib/compact-window.ts
    - server/lib/tasks.ts
    - server/lib/plan-progress.ts
    - client/src/lib/tasks.ts
    - client/src/components/SessionsView.tsx
    - client/src/components/Toolbar.tsx
    - client/src/components/AsideBoard.tsx
    - client/src/components/sessions/AsideStrip.tsx
    - client/src/lib/stickyStrip.ts
    - client/src/hooks/useStuckStrip.ts
    - client/src/hooks/useHideOnScroll.ts
    - client/src/lib/hideOnScroll.ts
    - client/src/lib/contextWarn.ts
    - client/src/components/sessions/atoms.tsx
    - client/src/components/sessions/BoardView.tsx
    - client/src/components/sessions/TriageView.tsx
    - client/src/components/SessionDetail.tsx
    - client/src/lib/triage.ts
    - client/src/lib/holds.ts
    - client/src/hooks/useSessions.ts
    - client/src/hooks/useSessionDetail.ts
    - client/src/lib/filterSort.ts
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->
