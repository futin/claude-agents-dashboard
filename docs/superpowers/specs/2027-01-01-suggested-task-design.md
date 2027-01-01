# Suggested task in the chat drawer — design

Mockups: [2027-01-01-suggested-task-mockups.html](2027-01-01-suggested-task-mockups.html). Picked: **A, the pinned panel**, and the boards under "The other
states".

## Why

A desktop session can end its turn by proposing a task for a new session. The desktop app draws that as a "Suggested task" card. The dashboard draws a bare
`mcp__ccd_session__start_session` tool line, so a user away from the Mac cannot see the task, read its brief or start it. Two related gaps were found with it:

- The next-step box ("Start the build?") has buttons only while the Stop hook holds the session, ten minutes by default. After that it is plain text in the
  history.
- A link to another session (`#local_<uuid>`) in a closing message goes nowhere in the dashboard.

Measured 2027-01-01 over 21 days of `~/.claude/projects`, counting distinct task ids: 60 proposals, 29 of them with `use_worktree: true`, 26 with `false` and 5
without the field, none with `context: "fork"`; for 42 a note says the user started it.

## Goals

1. An open proposal shows as a pinned panel in the chat drawer, at any width, whenever it was made.
2. **start session** launches the brief as a dashboard session, from any device, with no time window.
3. The panel says what became of the proposal, and links to the session it became.
4. An expired next-step box stays readable and says where to answer it.
5. A `#local_…` link opens that session's chat.

## Non-goals

- No pill on the Sessions page (decided 2027-01-01) and no new work in the sessions poll.
- No note back to the proposing session when the new one ends a turn.
- No clearing of the app's own card. Nothing the dashboard can call does that.
- No choice of model, effort or account on the panel. The launch form stays the place for that.

**Failure even if it works:** the same task started twice from the dashboard, or a request that can choose the folder or the text that gets launched.

## Approaches

| Approach | Trade-off | |
|---|---|---|
| The dashboard launches the brief | Works anywhere. Needs a launch path into worktree folders; the app's card stays up | **Picked** |
| Start opens the launch form, filled in | Same server work, one more tap each time | |
| Show only, with Copy brief | Smallest, no double start, no use when away | |

Sending "start it" through the reply window was ruled out: the app starts a session only on words the user typed there, and a relayed reply does not count.

## Reading proposals

A new server module folds the whole transcript incrementally, as `pr-detect.ts` does, because a proposal can be older than the chat's tail page. Sidechain
records and `api-request-blob` replays are skipped. The sources:

| Record | Meaning |
|---|---|
| `start_session` call with `initiation: "own_initiative"`, and a result naming `task_<8 hex>` | a proposal; a call whose result is an error is not one |
| a user record's reminder: `The user started your proposal task_… ("…") as session local_…` | started in the app |
| a `start_session` call with that `proposal_id`, and a result naming `local_…` | started in the app |
| the same call, and a result saying the proposal `was dismissed` (this one is an error result) | closed |
| a `dismiss_task` call whose result says the task is `withdrawn` | closed |
| the same, `was already started` | started in the app, session unknown unless another record names it |
| the same, `is no longer pending` (started, or sent to this session with "Do it here") | closed, unless another record says it was started |
| the same, `had already left the queue` | closed |

**The app's own record comes first for a start.** The reminder rides in the user's next message, so it can come long after the click: over 10 minutes later for
25 of 54 tasks, 7.4 minutes at the median (2027-01-01). The record the app keeps of the started session, `local_<uuid>.json`, holds `spawnedFrom.taskId` from
the beginning. A record that names an open task means it was started in the app, in the list and before a start. Only records touched since the oldest open
proposal are read, off the event loop, and each again only when it changed. A record that cannot be read says nothing. The start time is the reminder's when
there is one, else the record's `createdAt`.

A start wins over a close, whichever comes first. The reminder counts in a user record's own text, which is a plain string in most of
them and a `text` block in the rest, never in a `tool_result`.

Matching is on the tool result and the harness's own reminder, never on assistant text. An unknown wording leaves the proposal open.

**What cannot be seen:** a card dismissed with its ✕, or "Do it here" pressed in the app, leaves no record until the session calls `start_session` or
`dismiss_task` for it. Such a proposal stays
on the panel until the user hides it or it is seven days old, which is when the app expires it too.

## API

- `GET /api/sessions/:id/proposals` → open proposals and started ones from the last seven days, newest first. Each has: `taskId`, `title`, `brief` (the whole
  text a start would send, cut to 16,000 characters for display), `proposedAt`, `project` (the repository's name), `folder` (the checkout's path inside it, or
  null for the main checkout), `newWorktree`, `baseNote` (see *Base branch*, or null), `state` (`open` | `started`), `startedIn` (`dashboard` | `app`),
  `sessionId` (the transcript id, when known), `startError` (why the last start from here failed, or null), and `blocked` (a reason the dashboard cannot start
  it, or null). Closed, hidden and expired ones are left out.
- `POST /api/sessions/:id/proposals/:taskId/start` → 200 `{ sessionId }`.
- `POST /api/sessions/:id/proposals/:taskId/hide` → 204.

| Answer | When |
|---|---|
| 400 | a malformed session or task id; **start** on a `blocked` proposal (`error` is the reason), except where a row below names the cause; the folder is gone |
| 403 | the write guard |
| 404 | remote answers off; spawn unavailable; no such session; a task id this session never proposed |
| 409 `already started` | with `startedIn` and `sessionId` (or null) in the body; also the answer to **hide** on a started task |
| 409 `no longer open` | closed, or older than seven days; for **hide** too. A blocked one can be hidden |
| 429, 503, 500 | the launch rail; a folder whose drive does not answer; the launch or the store failed |

**hide** sits behind the same two gates as the other session writes, the remote-answers switch and the write guard. Hiding twice is 204. A start on a hidden
task is allowed, for a second device whose list is older, and replaces the hide.

The drawer asks on open and then at its own refresh rate, for a session whose `surface` is `local`. That value covers terminal sessions too; they have no such
tool, so their answer is an empty list. Types go in `shared/types.ts` first.

## Starting one

**The request carries two ids and nothing else.** The server reads the brief, the title and the folder from the transcript. A caller can therefore launch only
what a session on this machine proposed, and only where that session ran. This is the one exception to "a folder inside `.worktrees` cannot be launched into",
and `docs/subsystems/spawn.md` must say so.

- **Gates:** the same as `POST /api/spawn`: remote answers on, the write guard, the spawn probe, the launch rail, the account check.
- **Folder:** the cwd stamped on the proposal's own record, as `pr-detect.ts` uses, lifted to the root of the checkout that holds it, because a `cd` can leave
  the shell in a subfolder. First `askFolder` says whether the folder stands. Then the nearest folder upwards that holds a `.git` entry is the root, read from
  disk and not by running `git`; with none, the cwd itself. The answer is kept per cwd, so a poll does not ask again. A folder that is gone or silent still
  lists, named by its path's shape as `repoNameFor` does. `folder` is the root's path inside the main checkout, or its last segment when it lies elsewhere.
- **Prompt:** the brief (the tool's `prompt`), then a blank line, `Background (from the session that proposed this one):` and the background. The brief goes
  first because a slash command counts only at the start. This text may exceed `PROMPT_CAP` (4,000), so it gets its own cap of 16,000; above that the proposal
  is `blocked`, never cut. The longest of the 60 was 4,789.
- **Name:** the title, with each run of characters `NAME_RE` refuses replaced, with the spaces around it, by one space, anything before the first letter or
  digit dropped, and the rest cut to `NAME_CAP` and trimmed: ``Fix #12: the `ledger` import`` becomes `Fix 12 the ledger import`. Nothing left means no `-n`.
- **The rest is fixed on the server**, to what an untouched launch form sends: no model and no effort flag, permission `auto` clamped by `spawnMaxPermission`,
  remote control on, not one-shot, no plugin trim, the account `launchAccount` picks when none is named. Settings a browser keeps for itself do not reach it.
- **Own worktree:** `use_worktree: true`, or the field left out by a session that was itself in a worktree, which is the app's own default. It adds `--worktree
  <name>`: the title in lower case, each run of other characters than `a-z0-9` a `-`, cut to 32, no `-` at either end, then `-` and four random characters, or
  `task-` and the four when nothing is left. Probed 2027-01-01 with `claude
  -p`: it creates `.claude/worktrees/<name>` on branch `worktree-<name>`, cut from `origin/HEAD` when there is a remote and from `HEAD` when there is none.
  Started from inside a linked worktree it does not nest: the new one lands in the repository's main checkout, under the same `.claude/worktrees/<name>`, and
  starts from `origin/HEAD`, not from the branch of the worktree it was started in.
- **Blocked:** a proposal with `context: "fork"`, a `cwd`, `target`, `host`, `preset`, `environment` or `repository` shows the reason
  and points to the desktop app. `target: "local"` is no reason.
- **Base branch:** the CLI takes none, so a new worktree starts from `origin`'s default branch, or, with no such remote, from the
  commit the proposing checkout is on (probed 2027-01-01). The panel says so when that may surprise: a `source_branch` was asked for, or the proposing session
  was itself in a worktree of a repository that has an `origin`. The app drops `source_branch` from a card too, by its own result text.
- **Ignored fields:** `name`, `branch_name` (the CLI names the branch), `model`, `effort`, `permission_mode` and `wake_when_done`. None of the 60 set a model,
  effort or permission mode.

**Once only.** The server keeps, per task id, the session it started or that it was hidden, in a small JSON file beside its other state, so a restart and a
second device agree. The entry is written before the launch. The check, the write and `launch()` are one synchronous step after the last await, as the launch
rail's count is. A second start answers 409 with the session already started.

- **A failed launch** shows up later, through the launch store. The entry then turns into a failed one that keeps the reason, so every device sees it and a
  restart does not lose it. The task is open again with that `startError` until the next start or hide. This happens when the launch entry reads `failed` and no
  transcript has its id (a session that ran and ended badly stays started), or when it is over a minute old, the launch store no longer knows it and no
  transcript has its id (a folder that could not be read is no such answer), which also covers a server restart. That last case has no reason
  of its own, so it reads `The session did not start.`
- **The file:** missing reads as empty. Unreadable or malformed answers every start and hide with a 500 and marks the proposals `blocked`, because guessing
  could start a task twice. A write that fails refuses that start before anything is launched. Entries over eight days old go at the next write.

 A start also re-reads the transcript and the app's records first, so one made in the app a moment ago is refused the same way. A start pressed in both places
 within the same few seconds can still run twice; the app offers no lock.

## The panel

Board A, in `.chat-pinned` above the composer panels, built from the `.qpanel` family with a `task` modifier.

- **Open:** badge, title, the brief clipped with the plan block's "read all" fold, the folder line, then **start session**, **do it here**, **hide**.
- **do it here** shows only while a reply composer is on screen. It puts `Do it here: <title>` in the composer and does not send, as the next-step choices do;
  text already typed goes to the unsent note.
- **hide** hides it in the dashboard only, and its tooltip says so.
- **Starting:** the button reads "starting…" and the actions are off. A refusal shows in the panel, as the server
  words it. On either 409 the panel asks for the list again, which turns it into the started line or takes it away.
- **Started:** one line, `started` or `started in the app`, with **open chat** when the session is known. The server leaves it out once the user has typed a
  message in this session after the start, or seven days after it. The app's reminder rides in the user's next message, so the record that marks a start never
  counts as that message. Typed means `turnKind` says so, which leaves out reminders and the app's own `<side-sessions-event>` notes.
- **Several:** the newest is open, the others are one line each with **start**. There is no maximum; the pinned layer scrolls, as it does today.
- The minimise button folds it to one line, as on the other panels. On a phone it starts folded when a question, plan or reply window is also showing.

| Copy | Text |
|---|---|
| badge; hint | `suggested task`; `runs as its own session` |
| folder line | `in <project>`, then ` · <folder>` in a linked worktree; with a worktree of its own, `in a new worktree of <project>` |
| `baseNote`, source asked | `asked to start from <branch>, which the dashboard can’t choose` |
| `baseNote`, session in a worktree | `starts from the default branch, not from this session’s branch` |
| hide tooltip | `Hides it in this dashboard only. The desktop app keeps its card.` |
| blocked: fork | `This task needs the whole conversation. Start it in the desktop app.` |
| blocked: another place | `This task runs somewhere else. Start it in the desktop app.` |
| blocked: too long | `This task’s text is over 16,000 characters. Start it in the desktop app.` |
| blocked: no folder on record | `This task’s folder is unknown. Start it in the desktop app.` |
| blocked: no launching | `This dashboard can’t start sessions. Start it in the desktop app.` |
| blocked: remote answers off | `Remote answers are off, so nothing can be started here.` |
| start refused: folder gone | `The folder this task was proposed in can’t be found.` |
| start refused: folder silent | `The folder this task was proposed in did not answer. Try again in a moment.` |
| blocked: store | `The dashboard can’t read its list of started tasks. Start it in the desktop app.` |

The mock board has no drawing of Starting, Blocked or a refusal. Starting keeps the open panel; the other two add one line in the panel's refusal style, and a
blocked one has no **start session** button.

**Next-step box after the window.** When the last turn has a next-step box, no composer is showing, and the row reads `surface: local` with its turn over, a
read-only panel shows the question and its choices, off, with `waiting in the app` and "no reply window is open, so answer this one in the desktop app". The
mock's wording is changed: at the desk no window ever opened, and the transcript does not say which it was.

**Session links.** The server maps the app's `local_<uuid>` to a transcript id from the registry that `archived.ts` already reads, and the chat payload carries
the mapping for links in its messages. A link with no match renders as plain text, not as a dead link.

## Left to the builder

File names, the store's format, the hook's shape, and how the chat payload carries the link map.

**Probed 2027-01-01:** with `--session-id` the transcript keeps that id under `--worktree`. And `--worktree` started from inside a linked worktree, which about
half of the 60 proposals need. It works and does not nest (see *Own worktree*), so the fallback of launching from the main checkout is not needed.

## Testing

- **Fold:** each row of the table above, an error result, a sidechain copy, an `api-request-blob` replay, unknown wording, an app record that names the task
  before any reminder does, a file that grows between two reads, a reminder quoted in a tool result, a typed message in the record that carries the reminder and
  in the next one.
- **Start:** every gate refuses; a body naming a folder or prompt is ignored; a second start is 409; a launch that fails at once, one that
  fails later and one lost to a restart each leave it startable; a missing, malformed and unwritable store; every answer in the table; the exact argv with
  and without a worktree; brief before background; 16,000 characters of the whole text pass and 16,001 are blocked.
- **Components:** each state on the mock board; `do it here` absent without a composer; typed text kept.
- **Visual:** the panel at 375 and 1280 px, then `/ui-verify` against the mockups as the plan's last task.
- **By hand:** one real proposal started from the phone. Only that shows the whole path works.

## Docs to update

`docs/subsystems/chat.md`, `spawn.md` and `session-surfaces.md`, plus the map in `docs/overview.md` if a module gets its own doc.
