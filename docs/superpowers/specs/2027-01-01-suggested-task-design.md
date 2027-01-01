# Suggested task in the chat drawer — design

Mockups: [2027-01-01-suggested-task-mockups.html](2027-01-01-suggested-task-mockups.html). Picked: **A, the pinned panel**, and the boards under "The other
states".

## Why

A desktop session can end its turn by proposing a task for a new session. The desktop app draws that as a "Suggested task" card. The dashboard draws a bare
`mcp__ccd_session__start_session` tool line, so a user away from the Mac cannot see the task, read its brief or start it. Two related gaps were found with it:

- The next-step box ("Start the build?") has buttons only while the Stop hook holds the session, ten minutes by default. After that it is plain text in the
  history.
- A link to another session (`#local_<uuid>`) in a closing message goes nowhere in the dashboard.

Measured 2027-01-01 over 21 days of this machine's transcripts: 92 distinct proposals, 50 of them with `use_worktree: true`, none with `context: "fork"`; 56
notes saying the user started a proposal.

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
| the same call, and a result saying the proposal was dismissed | dismissed |
| a `dismiss_task` call whose result says withdrawn | withdrawn |

Matching is on the tool result and the harness's own reminder, never on assistant text. An unknown wording leaves the proposal open.

**What cannot be seen:** a card dismissed with its ✕, or "Do it here" pressed in the app, leaves no record until the session refers to it. Such a proposal stays
on the panel until the user hides it or it is seven days old, which is when the app expires it too.

## API

- `GET /api/sessions/:id/proposals` → open proposals and started ones from the last seven days, newest first. Each has: `taskId`, `title`, `brief`,
  `proposedAt`, `folder` (display text), `newWorktree`, `state` (`open` | `started`), `startedIn` (`dashboard` | `app`), `sessionId` (the transcript id, when
  known), and `blocked` (a reason the dashboard cannot start it, or null). Dismissed, withdrawn, hidden and expired ones are left out.
- `POST /api/sessions/:id/proposals/:taskId/start` → `{ sessionId }`.
- `POST /api/sessions/:id/proposals/:taskId/hide` → 204.

The drawer asks on open and then at its own refresh rate, and only for a session on the desktop surface. Types go in `shared/types.ts` first.

## Starting one

**The request carries two ids and nothing else.** The server reads the brief, the title and the folder from the transcript. A caller can therefore launch only
what a session on this machine proposed, and only where that session ran. This is the one exception to "a folder inside `.worktrees` cannot be launched into",
and `docs/subsystems/spawn.md` must say so.

- **Gates:** the same as `POST /api/spawn`: remote answers on, the write guard, the spawn probe, the launch rail, the account check.
- **Folder:** the proposing session's recorded cwd, through the existing folder check, with its existing refusals for a missing or silent folder.
- **Prompt:** the brief, then a blank line, `Background (from the session that proposed this one):` and the background. The brief goes first because a slash
  command counts only at the start. This text may exceed `PROMPT_CAP` (4,000), so it gets its own cap of 16,000; above that the proposal is `blocked`, never
  cut.
- **Name:** the title, reduced to what `NAME_RE` and `NAME_CAP` allow.
- **Model, effort, permission mode, remote control, account:** the launch form's defaults. The ceiling `spawnMaxPermission` applies.
- **Own worktree:** `use_worktree: true` adds `--worktree <name>`, the name derived from the title plus four random characters. Probed 2027-01-01 with `claude
  -p`: it creates `.claude/worktrees/<name>` on branch `worktree-<name>`, cut from `origin/HEAD` when there is a remote and from `HEAD` when there is none.
  Started from inside a linked worktree it does not nest: the new one lands in the repository's main checkout, under the same `.claude/worktrees/<name>`, and
  starts from `origin/HEAD`, not from the branch of the worktree it was started in.
- **Blocked:** a proposal with `context: "fork"`, a `cwd`, `target`, `host`, `preset`, `environment` or `repository` shows the reason and "start it in the
  desktop app".
- **Base branch:** a `source_branch` cannot be passed to the CLI. The panel then says "asked to start from `<branch>`; this starts from main" and leaves the
  choice to the user. The app was seen dropping the same field on 2026-12-30.

**Once only.** The server keeps, per task id, the session it started or that it was hidden, in a small JSON file beside its other state, so a restart and a
second device agree. The entry is written before the launch and removed if the launch fails. A second start answers 409 with the session already started. A
start also re-reads the transcript first, so one made in the app a moment ago is refused the same way. A start pressed in both places within the same few
seconds can still run twice; the app offers no lock.

## The panel

Board A, in `.chat-pinned` above the composer panels, built from the `.qpanel` family with a `task` modifier.

- **Open:** badge, title, the brief clipped with the plan block's "read all" fold, the folder line, then **start session**, **do it here**, **hide**.
- **do it here** shows only while a reply composer is on screen. It puts `Do it here: <title>` in the composer and does not send, as the next-step choices do;
  text already typed goes to the unsent note.
- **hide** hides it in the dashboard only, and its tooltip says so.
- **Starting:** the button reads "starting…" and the actions are off. A refusal shows in the panel, in the launch form's words.
- **Started:** one line, `started` or `started in the app`, with **open chat** when the session is known. It goes away after the next user message in this
  session.
- **Several:** the newest is open, the others are one line each with **start**.
- The minimise button folds it to one line, as on the other panels. On a phone it starts folded when a question, plan or reply window is also showing.

**Next-step box after the window.** When the last turn has a next-step box, no composer is showing, and the session is a desktop one whose turn is over, a
read-only panel shows the question and its choices, off, with `waiting in the app` and "the reply window closed, so answer this one in the desktop app". The
mock's closing time is dropped: the transcript does not give it reliably.

**Session links.** The server maps the app's `local_<uuid>` to a transcript id from the registry that `archived.ts` already reads, and the chat payload carries
the mapping for links in its messages. A link with no match renders as plain text, not as a dead link.

## Left to the builder

File names, the store's format, the hook's shape, and how the chat payload carries the link map.

**Probed 2027-01-01:** `--worktree` started from inside a linked worktree, which 36 of the 92 proposals need. It works and does not nest (see *Own worktree*),
so the fallback of launching from the main checkout is not needed.

## Testing

- **Fold:** each row of the table above, an error result, a sidechain copy, an `api-request-blob` replay, unknown wording, a file that grows between two reads.
- **Start:** every gate refuses; a body naming a folder or prompt is ignored; a second start is 409; a failed launch leaves it startable; the exact argv with
  and without a worktree; brief before background; 16,000 passes and 16,001 is blocked.
- **Components:** each state on the mock board; `do it here` absent without a composer; typed text kept.
- **Visual:** the panel at 375 and 1280 px, then `/ui-verify` against the mockups as the plan's last task.
- **By hand:** one real proposal started from the phone. Only that shows the whole path works.

## Docs to update

`docs/subsystems/chat.md`, `spawn.md` and `session-surfaces.md`, plus the map in `docs/overview.md` if a module gets its own doc.
