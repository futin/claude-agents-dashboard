# Resuming and the desktop app

Continuing an ended dashboard session (`resume`), the two-writers measurement its guard rests on, and launching into the Claude desktop app
(`surface: 'desktop'`). Part of [spawn.md](spawn.md).

## Two writers on one transcript (2.1.259)

Everything the resume guard ([§Resuming an ended session](#resuming-an-ended-session-resume)) does rests on one measured fact: **the CLI has no lock of
its own.** Measured 2026-09-05 against 2.1.259, two probe sessions, same method as the
2.1.233 mechanics.

- A second `claude -p --resume <id>` against a *live* id starts normally, appends to the
  same `<id>.jsonl`, prints its result and exits 0. No refusal, no lock, no new transcript.
- **During the post-turn linger this is benign**: the second writer's records chain onto
  the first's last uuid, one valid linear chain, and the first writes nothing more.
- **Mid-turn it forks the chain.** With the first process running sequential tool calls,
  one record ends up with two `parentUuid` children and both processes keep appending to
  the one file in write order, so the branches physically interleave. The CLI also injects
  its own `"Continue from where you left off."` prompt when the transcript it loaded ends
  on a `tool_use` with no result.
- **No byte-level corruption.** Appends are whole-line; nothing is torn or overwritten.
- **The damage is silent branch loss.** A later `--resume` chains onto the last record in
  *file* order and loads only that branch: the other branch's whole exchange stays in the
  file and is gone from the conversation forever.
- **And the dashboard then disagrees with the CLI about what the conversation is.** No
  reader here follows `parentUuid`, so the chat drawer renders both branches as one linear thread and the token figures sum two divergent contexts.

Fixing this is a guard, not a repair — there is nothing to un-fork afterwards.

## Resuming an ended session (`resume`)

A dashboard session whose turn is over is not a dead end: the chat drawer's **resume composer** POSTs `/api/spawn` with `SpawnRequest.resume: <sessionId>` and
relaunches the same session. The refusals and their order are `resumeTarget`'s (`server/lib/resume-target.ts`); the client's gate (`resumeEligible`) is UX, not
the boundary.

Measured against the CLI (2.1.233), same method as [spawn-options §Verified against the CLI](spawn-options.md#verified-against-the-cli-21233):

- **Plain `--resume <id>` keeps the session id and appends to the same transcript.** The
  resumed run's JSON result reports the *original* `session_id`, the same `.jsonl` grows,
  and the model demonstrably recalls the earlier turns. That is what makes the feature
  cheap: the existing row wakes up on the next poll, and nothing downstream needed teaching.
- **`--session-id` must NOT accompany `--resume`** — the CLI refuses the pair outright unless `--fork-session` is added, and a fork (new id, new row) is exactly
  what resume must not do.

What a resume may continue, and how it runs:

- **`dashboard`-surface only.** A terminal session is terminal-owned, and resuming one here could race a still-open interactive session on the same transcript.
- **Never a live one.** Three questions, because none of them answers the whole set: a held question, plan or reply window; `hasLiveChild`, exact but scoped to
  children this process spawned; and a `ps` argv scan (`liveSessionIds`), inexact but unscoped. A `ps` that cannot run never refuses. **No check can see a
  session whose argv carries no id at all.** A post-turn `claude -p` lingers (measured 90s+) holding no socket, so a row that reads `incomplete` can still be
  alive.
- **The folder must still exist** (headless only): an `/improve` round's worktree, removed when its loop ends, is the common case. A folder whose drive does not
  answer is a 503 and not tried, because starting a process in it would hold the server until the drive answers.
- **`name` and `--remote-control` are forced off**: renaming or account-registering a *resumed* session are unverified CLI combos, so they are never sent.
- **An unnamed `effort` or `permissionMode` falls back to the session's own, not the CLI's or parse's** (`server/lib/resume-modes.ts`): a bare `--resume` runs
  at the CLI default effort (medium on 2.1.295 and 2.1.303), and `auto` would give a `plan` session more permissions than it was launched with (#674, #764).
  `model` gets no such fallback; whether a bare `--resume` keeps the session's model is unmeasured.

⚠️ **The transcript's `entrypoint` decides resumability, and the *child's environment* decides the entrypoint**, so `launch()` strips `CLAUDE_CODE_ENTRYPOINT`
from the env it hands the child (`spawnEnv`, `server/lib/spawn.ts`). A child that inherited it stamps `claude-desktop` instead of `sdk-cli`, loses the
`dashboard` pill and refuses to resume, and the wrong stamp is silent until the day a resume fails. The stamp is in the file, not recomputed: transcripts
written before the fix stay unresumable.

## Continuing on another account, and copies

`resume` with `account` continues the same session on another login: every check above holds, and only the child's config folder changes,
plus `--allow-account-switch` when the user moved the session to an account it did not run on before ([accounts](accounts.md#starting-and-continuing)). Without `account` a reply stays on the account the session is on.

`copy: true` starts a **new** session from it instead, for one the desktop app or a terminal holds. The original's file is only read, so its surface and a
lingering process do not matter; the scanned status must be `idle` or `incomplete`, because a copy made mid-turn would start from half an answer (`copyTarget`).
The copy keeps the original's permission mode and plugin trim, the latter in a file of its own.

## Launching in the desktop app

`SpawnRequest.surface: 'desktop'` ends with the work in the Claude desktop app, through its `claude://resume` link. The links are undocumented and mapped in
[session-surfaces](session-surfaces.md#the-desktop-apps-claude-links--the-way-in-that-does-exist).

- **Absent `surface` is `dashboard`, always.** The `launchSurfaceDefault` setting only preselects the launch form; the server never applies it to a request, so
  an API caller never inherits it. A present-but-unknown value is 400, not a silent headless launch.
- **Two shapes.** A `resume` is the **hand-over**: `claude://resume?session=<id>`, which carries no prompt and no folder. A fresh launch runs headless first,
  next.
- **A fresh launch runs its first turn here, then hands over** (`server/lib/handover.ts`). The app's `claude://code/new?folder=&q=` link cannot start work
  unattended: on app 4.4212.0 it puts the prompt in the composer as an unsent draft, behind the app's own per-folder "Trust this workspace?" prompt, which is
  separate from the CLI's `hasTrustDialogAccepted` (measured 2026-10-30; the 2026-10-29 probe that saw it send was a folder the app already trusted). The resume
  link is imported with no trust prompt.
  - **The first turn is kept short** (`DESKTOP_KICKOFF_PROMPT`): without it a long task ran its whole first turn headless and reached the app only when it
    finished. The resume link carries no prompt, so nothing can continue the work unattended once the turn ends.
    **`--system-prompt-snapshot off` goes with it, and is load-bearing:** by default the CLI records the rendered system prompt, appended text included,
    and replays it on every resume. Measured on 2.1.319 (2026-11-10): a session started with an appended marker and resumed without the flag still quoted
    the marker, and one started with the snapshot off answered `NONE`. Without `off`, every turn in the app would carry the "stop early" instruction. A CLI
    older than the snapshot flag refuses the unknown option, and the launch then fails like any other bad launch.
  - **Away, the first turn holds for a phone reply** (`CLAUDE_DASHBOARD_HANDOVER=<session id>`, honoured by the Stop hook only for that id). The kickoff is the
    one launch without [the question tool](spawn-options.md#the-question-tool), so its question is prose, and the one channel that reaches a phone is the Stop
    hook's [reply window](remote-message.md). At the desk the hook ends the turn, so the hand-over fires at once; away it holds, and coming back releases it.
    The hold must register within the settle poll (≥ `HANDOVER_POLL_MS` after the `end_turn` record); the hook does that in well under a second.
  - **The settle poll** is there for a Stop hook that blocks the stop: that starts another turn right after the `end_turn` record, and the link fired then
    would put the app's writer on a transcript mid-turn, which forks it ([§Two writers](#two-writers-on-one-transcript-21259)). After the settle, the child
    is in its post-turn linger, where the second writer is benign; the watch never signals it.
  - **In memory only.** A server restart drops every watch; the session then stays a dashboard one, which the drawer can hand over by hand.
- **The link goes through `open` as one argv entry**, no shell: these routes are reachable from LAN and the tailnet. The remote-answer toggle and the write gate
  cover a desktop launch too, because they decide who may make this Mac do things.
- **The app's own `claude` child carries no id in its argv**, so the `ps` scan cannot see it. Only the app's registry says that it holds a session
  (`desktopLiveSessionIds`, `server/lib/archived.ts`), which is why both a headless resume and a hand-over end with that check (409 `session is open in the
  desktop app`). The app writes the record seconds after the link fires; an in-memory mark (`server/lib/desktop.ts`) refuses a second writer until then.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/api.ts
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - shared/types.ts
    - client/src/components/ResumePanel.tsx
    - client/src/components/ChatDrawer.tsx
    - client/src/components/SessionsView.tsx
    - client/src/lib/resume.ts
  kind: subsystem
  verified: ecc8715bd13f0d75051afa114f75b44204c16785
-->
