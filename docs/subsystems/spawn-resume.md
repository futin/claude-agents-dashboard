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
  reader here follows `parentUuid` (`isSidechain` is the only chain field anything touches
  — `server/lib/analyze.ts`, `server/lib/chat.ts`), so the chat drawer renders both
  branches as one linear thread and the token figures sum two divergent contexts.

Fixing this is a guard, not a repair — there is nothing to un-fork afterwards.

## Resuming an ended session (`resume`)

The spawn path's first extension, and the one its own accepted-limits list predicted: a
dashboard session whose turn is over — the [reply window](remote-message.md) expired, was
released, or hit the CLI's 8-block cap — is not a dead end anymore. The chat drawer of an
ended `dashboard`-surface session offers a **resume composer** (`ResumePanel`): type a
follow-up, tap *resume session*, and `POST /api/spawn` relaunches the same session with
`SpawnRequest.resume: <sessionId>`. Text begun in the reply window is already in the box ([remote-message](remote-message.md)).

Measured against the CLI (2.1.233), same method as [spawn-options §Verified against the CLI](spawn-options.md#verified-against-the-cli-21233):

- **Plain `--resume <id>` keeps the session id and appends to the same transcript.** The
  resumed run's JSON result reports the *original* `session_id`, the same `.jsonl` grows,
  and the model demonstrably recalls the earlier turns. That is what makes the feature
  cheap: the existing row wakes up on the next poll, the open drawer live-tails the
  continuation, and nothing downstream needed teaching.
- **`--session-id` must NOT accompany `--resume`** — the CLI refuses the pair outright
  unless `--fork-session` is added, and a fork (new id, new row) is exactly what resume
  must not do. `buildSpawnArgs` therefore swaps `--session-id <id>` for `--resume <id>`
  and changes nothing else, but for the [account switch](#continuing-on-another-account-and-copies).

The request reuses the launch machinery wholesale — same toggle/probe/token/cap gates,
same permission ladder and ceiling, prompt still stdin-only — with these differences:

- **`resume` rejects when present-but-malformed** (400 `bad resume id`), the opposite of
  the cosmetic fields' drop-don't-reject rule: silently ignoring it would start a fresh
  session somewhere the user never asked for.
- **Membership check against enumerated transcripts, never a path.** The id is matched
  through `resolveTranscript(projectsRoot(), rid)` (`server/lib/transcript-listing.ts` over the held listing, else `scan.ts` `findTranscript` — the enumerated file names
  compared with that id, newest file winning, so a session split across two project dirs
  resolves to the half it is actually writing); `unknown session` otherwise. The child's
  cwd is the *transcript's own* `cwd` — `body.project` is ignored.
- **`dashboard`-surface only** (`sessionSurface(entrypoint) === 'dashboard'`, i.e.
  `sdk-cli` or `claude-agents-dashboard`): a terminal session is terminal-owned, and resuming one here could race a
  still-open interactive session on the same transcript. 400 `only dashboard sessions can
  be resumed`.
- **The folder must still exist** (headless only). A recorded `cwd` that is no longer a directory — an `/improve` round's worktree, removed when its
  loop ends, is the common case — is 400 `FOLDER_GONE` up front. Without the check the child spawned into it and Node reported the missing cwd as
  `spawn claude ENOENT` on a red failed row. A hand-over carries no folder and skips it.
  The drawer says so before anything is typed: the scan asks the same module (`server/lib/session-folder.ts`) and sends `Session.folderGone`, and the
  drawer then shows a note (`goneNote`) where the composer would be, on a terminal or app session too, with typed text kept in the unsent note. *Continue on another
  account* goes as well. "Open in desktop app" stays. The refusal still answers a folder removed between two polls,
  or one on a drive that did not answer the poll in time.
  The ask is `askResumeFolder`, awaited before the cap is counted. It waits 3 s, outside the poll's queue, so a dead drive elsewhere cannot refuse this session. A
  folder that does not answer is 503 `FOLDER_SILENT` and not tried: starting a process in it would hold the server until the drive answers.
- **Alive sessions 409.** Three questions, because a held socket is only one way to be
  alive and none of the three answers the whole set (`session is still running` for all of
  them; a resume already in flight for that id is `already resuming` instead):
  1. a held question, plan, or reply window (`getPending*`);
  2. `hasLiveChild(rid)` — the launch store, **exact but scoped to children this process
     spawned**: a post-turn `claude -p` lingers (measured 90s+) holding no socket at all,
     and the store still knows it is up;
  3. `liveSessionIds()` (`server/lib/scan.ts`) — a `ps -Ao pid=,args=` scan for
     `--session-id <id>` / `--resume <id>` / `-r <id>`, **inexact but unscoped**: the fallback for a
     session started from a terminal, from a second dashboard, or before the last restart,
     none of which the store can see. It returns `null` when `ps` cannot run, and a `null`
     never refuses — the opposite direction from the live-cwd gate's fail-open, which only costs a
     badge colour. Neither check can see a session whose argv carries no id at all. A fork's `--resume` id does not count (`parsePsSessionIds`): a
     fork only reads that session. It forks its own synchronous `ps` on each resume POST rather
     than read the poll's shared probe, which can be up to 1 s old and miss a session launched inside that second.

  The client-side gate (`resumeEligible`, `client/src/lib/resume.ts`) hides the composer
  while anything is held, while `working`, whenever `Session.folderGone` or `Session.stopState` is present
  (the second: this server holds a live child), and whenever `Session.processLive` is
  ([spawn-lifecycle](spawn-lifecycle.md#processlive-the-live-process-this-server-cannot-signal)) —
  but the server checks are the boundary, the gate is UX. `incomplete` stays eligible on purpose: it is the ordinary "your turn" state and
  the reason the feature exists.
- **`name` and `--remote-control` are forced off** on a resume: renaming or
  account-registering a *resumed* session are unverified CLI combos, so they are never
  sent. `oneShot` is forced off too, so a resumed turn holds for a reply ([§Close when done](spawn-options.md#close-when-done-oneshot)).
  `model`/`effort`/`permissionMode` pass through as usual when the request names them. `resumeLaunchModes` (`server/lib/resume-modes.ts`) applies the two
  fallbacks below.
- **An unnamed `effort` falls back to the session's own, not the CLI's.** `claude -p --resume` with no `--effort` runs at the CLI default, medium on
  2.1.295 and 2.1.303 (read off this machine's transcripts 2026-10-25: six sessions launched at high dropped to medium at the first resume). The
  composer sends no effort, so the server reads the newest main-chain assistant record's `effort` (`lastSessionEffort`, `server/lib/transcript.ts`)
  and passes it when it is one of `EFFORTS`. A request that names an effort wins; a transcript whose tail (256KB, grown to 4MB while it holds none) has no such record gets no flag,
  as before. `model` gets no such fallback; whether a bare `--resume` keeps the session's model is unmeasured.
- **An unnamed `permissionMode` falls back to the session's own, under today's ceiling** (#674). Parse turns an absent mode into `auto`, so a session
  launched as `plan` or `acceptEdits` used to come back from a composer follow-up with more permissions, and a `bypassPermissions` one with fewer. The
  server reads the CLI's `permissionMode` off the newest top-level main-chain `user` record in that same growing tail, else the first in the 16KB head (a long
  `-p` turn can push the launch prompt out of the tail) — `lastSessionPermissionMode`, `server/lib/transcript.ts` — and, when it is one of
  `PERMISSION_MODES`, passes `clampPermission(recorded, spawnMaxPermission)`: a session launched under a higher ceiling resumes at today's. A recorded
  `default` or `dontAsk` resumes at `plan` (#764): those sessions ran with a person approving each tool, or with no tool past the read-only ones, so
  parse's `auto` was an escalation, and `plan` is the one rung that grants nothing they lacked — the dashboard's plan approval still drives it. A request
  that names a mode wins; an unknown value or no record keeps parse's `auto`-or-ceiling, as before (`resumePermission`, `server/lib/spawn.ts`).

**The store treats a resume entry specially.** Its id names a transcript that already
exists, so `adoptLaunched` skips it — adoption-on-scan would delete the entry on the first
poll and swallow any failure before the UI could render it. A resume entry leaves the
store the ordinary ways instead: a clean (code 0) exit while still `launching` — its transcript was on disk before the child started, so nothing is left to
adopt (#675) — `LAUNCH_TTL_MS` (60s) while `launching`, `FAIL_TTL_MS`
after a failure, or `stopSession`. Two visible consequences: a `launching` resume whose child is still running holds one
of the `MAX_LAUNCHING` slots for its first `RESUME_RAIL_MS` (3s) only — it counts toward the accident rail, since it is a real process, for the same
window a fresh launch holds before adoption, then leaves the count while its entry lives on for the per-id 409 `already resuming` and the TTL (#764;
counting it for its whole `launching` life let a few long resumes a minute answer the next launch 429) — and the client (`SessionsView`, through `phantomRows` in `client/src/lib/filterSort.ts`) hides a
`launching` resume phantom — the real row is the progress indicator — while still
rendering a `failed` one, which is the only signal a broken resume gets
(`LaunchingSession.resume` carries the flag across the contract).

⚠️ **The transcript's `entrypoint` decides resumability, and the *child's environment*
decides the entrypoint** — so `launch()` strips `CLAUDE_CODE_ENTRYPOINT` from the env it
hands the child. A server started from inside another Claude Code context (a desktop-app
terminal, a Claude-driven shell) carries that marker, and a child that inherited it
stamped it into the transcript instead of `sdk-cli` — losing the `dashboard` pill and
refusing to resume. Observed directly during this feature's verification (with the
variable: `claude-desktop`; without: `sdk-cli`), then fixed at the spawn site rather than
left as a "run from a plain shell" footnote, because the wrong stamp is silent until the
day a resume fails. The strip covers only sessions this dashboard launches: transcripts
written *before* the fix by a marker-carrying server stay `local` and stay unresumable —
the stamp is in the file, not recomputed.

The two server errors the drawer words, `open failed` and `session is still running`, are typed by `shared/types.ts`'s `SpawnError`, which `server/api.ts`
sends through too, so rewording one on either side fails the typecheck (`client/src/lib/resume.ts`).

## Continuing on another account, and copies

`resume` with `account` continues the same session on another login: every check above holds, and only the child's config folder changes,
plus `--allow-account-switch` when the user moved the session to an account it did not run on before ([accounts](accounts.md#starting-and-continuing)). Without `account` a reply stays on the account the session is on.

`copy: true` starts a **new** session from it instead, for one the desktop app or a terminal holds. `copyTarget` (`server/lib/resume-target.ts`) keeps the
checks for an unknown session, a missing or gone folder and the three held windows. It replaces the surface and process checks with one of its own: the scanned
status must be `idle` or `incomplete`, else 409 `session is still running`, also when the scan has no reading. The original's file is only read. A second copy of one
session onto one account while the first is launching is 409 `already resuming`. The copy keeps the original's permission mode and plugin trim, the latter in
a file of its own.

## Launching in the desktop app

`SpawnRequest.surface` is `'dashboard'` (headless `claude -p`, [spawn](spawn.md)) or `'desktop'`: the same route ends with the work in the Claude desktop
app, through its `claude://resume` link, and `SpawnResponse` is the union `{surface:'dashboard'; sessionId} | {surface:'desktop'; sessionId?}`. Spec:
`docs/superpowers/specs/2026-10-29-desktop-launch-design.md`; the links themselves are mapped in
[session-surfaces](session-surfaces.md#the-desktop-apps-claude-links--the-way-in-that-does-exist).

- **Absent `surface` is `dashboard`, always.** The `launchSurfaceDefault` setting only preselects the launch form; the server never applies it to a
  request, so an API caller never inherits it. A present-but-unknown value is 400 `bad surface`, not a silent headless launch.
- **Two shapes.** A `resume` fires `claude://resume?session=<id>` (`resumeUrl`) — the **hand-over**, which carries no prompt and no folder, so `prompt`
  is ignored and the target's cwd is not required. `parseSpawnRequest` still validates the id (400 `bad resume id`). A fresh launch runs headless first,
  next.
- **A fresh launch runs its first turn here, then hands over** (`launchForDesktop` in `server/api.ts`, `server/lib/handover.ts`). The app's
  `claude://code/new?folder=&q=` link cannot start work unattended: on app 4.4212.0 it puts the prompt in the composer as an unsent draft, behind the app's
  own per-folder "Trust this workspace?" prompt, which is separate from the CLI's `hasTrustDialogAccepted` (measured 2026-10-30 in
  `~/Library/Logs/Claude/main.log`; the 2026-10-29 probe that saw it send was a folder the app already trusted). So the launch is an ordinary headless one
  — `probeSpawn` 404, `MAX_LAUNCHING` 429, `resolveSpawnProject` 400, `launch()` — with `oneShot` forced on and `remoteControl` forced off, while `name`,
  `model`, `effort` and `permissionMode` (under the ceiling) apply as they do headless. The 200 carries the `sessionId`, so the client opens the chat drawer
  on the first turn. `watchHandOver(id)` then polls every `HANDOVER_POLL_MS` (3000): once the transcript's newest message is an `end_turn`
  (`readTranscript().turnComplete`, `hasMessages`, no `apiError`: a server error's retry can land after the settle poll; not `interrupted`: the user stopped the work before it was done) and the file is unchanged on the next poll, it takes a rail slot and the hand-over mark
  (`reserveDesktopLaunch(id)`) and fires `claude://resume?session=<id>`, which the app imports with no trust prompt.
  - **The first turn is kept short** (`SpawnInput.kickoff`, set only by `launchForDesktop`; `parseSpawnRequest` never reads it from a body). Without it a
    long task ran its whole first turn headless and reached the app only when it finished. The child gets `--append-system-prompt
    DESKTOP_KICKOFF_PROMPT`: answer a quick question outright, otherwise reply with a short plan and end the turn, so the hand-over fires within seconds and
    the work starts when the user says go, in the app or from the phone (next). The resume link carries no prompt, so nothing can continue the work unattended once the turn ends.
    **`--system-prompt-snapshot off` goes with it, and is load-bearing:** by default the CLI records the rendered system prompt, appended text included,
    and replays it on every resume. Measured on 2.1.319 (2026-11-10): a session started with an appended marker and resumed without the flag still quoted
    the marker, and one started with the snapshot off answered `NONE`. Without `off`, every turn in the app would carry the "stop early" instruction. A CLI
    older than the snapshot flag refuses the unknown option, and the launch then fails like any other bad launch.
  - **Away, the first turn holds for a phone reply** (`CLAUDE_DASHBOARD_HANDOVER=<session id>`, set by `spawnEnv` only on a `kickoff` launch; the hook honours it only for that id, so a `claude -p`
    the session starts inherits nothing from it). The kickoff is
    the one launch without [the question tool](spawn-options.md#the-question-tool), so its question is prose, and the one channel
    that reaches a phone is the Stop hook's [reply window](remote-message.md). One-shot alone turns that away; the marker overrides it and makes the hook
    treat the child as a desktop turn, not a headless one: at the desk it pushes "finished" and ends, so the hand-over fires as before; away it holds
    with `headless: false`, so coming back releases it through the idle sweep. While the hold is open `stepHandOver` waits (`getPendingMessage`) and
    resets its settle: a reply continues the work in this child, and the hand-over fires once that turn ends and you are back. The hold must register
    within the settle poll (≥ `HANDOVER_POLL_MS` after the `end_turn` record); the hook does that in well under a second.
  - **The settle poll** is there for a Stop hook that blocks the stop: that starts another turn right after the `end_turn` record, and the link fired then
    would put the app's writer on a transcript mid-turn, which forks it ([§Two writers](#two-writers-on-one-transcript-21259)). After the settle, the child
    is in its post-turn linger, where the second writer is benign; the watch never signals it.
  - **It gives up**, leaving an ordinary dashboard session the drawer can hand over by hand, when: the launch entry is `failed`; the entry has left the
    store with no finished turn (stopped from the dashboard, or crashed — the store is read *before* the transcript, so a child that finished and exited
    still hands over); the mark is already held (the drawer's hand-over got there first); `open` fails (the mark is released); or `HANDOVER_MAX_MS` (2 h)
    passes. A full rail waits for the next poll instead. Three of those are failures the launch form's promise makes worth reporting, and mark the row
    `Session.handOverFailed` (an in-memory set, `handOverFailedIds()`): `open` failing, `HANDOVER_MAX_MS` passing, and the watch itself throwing. The other
    three mark nothing: a failed launch already shows on its row, no turn ended for a stopped or crashed session (the two cannot be told apart here), and a
    held mark means the drawer got there first. The mark goes on a 200 from the hand-over or on a headless resume, and a failed retry keeps it.
  - **In memory only.** A server restart drops every watch; the session then stays a dashboard one.
- **The link goes through `open` as one argv entry** (`runChildOk('open', [url])`, a hard 5s limit, no shell): these routes are reachable from LAN and the
  tailnet. This is a launched local program, not a new outbound kind (`.claude/CLAUDE.md` Code rules).
- **Check order** is `desktopAvailable` (501) first for both shapes. A hand-over then runs `resumeTarget` (`server/lib/resume-target.ts`) → rail; the slot is taken only after the request is
  known to be launchable, so a refused request never holds a place the next one needs. `resumeTarget` is the headless resume's check chain extracted and
  shared, plus one more 409 at its end (below); a hand-over additionally checks the mark, see next.
- **Availability.** `desktopAvailable()` is true on macOS (`process.platform === 'darwin'`) **and** a `stat` of `/Applications/Claude.app` succeeding,
  a yes memoised for the process and a no asked again, so an app installed later is found without a restart; it deliberately avoids `open -Ra`, so the
  probe launches nothing. Off macOS, or without the app, the route answers 501
  `desktop app unavailable`, and `HealthResponse.desktopAvailable` is false so the launch form never offers the surface. The probe is capability only,
  like `spawnAvailable`: the remote-answer toggle and the write gate cover a desktop launch too, because they decide who may make this Mac do things.
- **The rail** (`server/lib/desktop.ts`): at most `DESKTOP_RAIL_MAX` (4) `claude://` links inside `DESKTOP_WINDOW_MS` (5000), in memory, counting both
  hand-overs from the drawer and the watch's own. A fifth drawer hand-over is 429 `too many launches in flight`; a fifth watch waits a poll. It is a
  separate count from `MAX_LAUNCHING` because a link has no child to count: the app opens a window per link, so an unbounded burst would flood the screen,
  and a failed `open` gives its place back (`releaseDesktopLaunch`).
- **The hand-over mark.** Each hand-over also marks its session id for the same window (`handOverInFlight`), checked *before* the rail, so a second tap
  or a second device in the seconds before the app writes its registry record is 409 `already resuming` rather than a second `open`. Headless resume
  answers the same text from the launch store (`listLaunching`); a hand-over leaves nothing there, hence the mark. A failed `open` releases the mark too,
  so the retry the failure line invites is not refused.
- **409 `session is open in the desktop app`.** The last check in `resumeTarget`, and it therefore also refuses a *headless* resume: `desktopLiveSessionIds()`
  (`server/lib/archived.ts`) names the sessions the app holds in a non-archived registry record. The app's `claude` child carries no id in its argv, so
  the `ps` scan cannot see it, and a second writer on the transcript is what both paths must avoid ([session-surfaces](session-surfaces.md)). The client
  mirrors it: `resumeEligible` is false for `Session.desktopOwned`, and the drawer's hand-over button reads `Already open in the desktop app`.
- **500 `open failed`** when `open` rejects or times out; the client shows the fixed line `Couldn't open the desktop app.` (`handOverErrorText`).
  Any other throw before it (project resolution, transcript read) is 500 `spawn failed`, as headless.
- **The row is the headless one until the hand-over.** A fresh desktop launch is a launch-store entry and a `dashboard` row like any other; once the app
  imports it, the scan marks it `desktopOwned`. The `.spawn-done` line says where it is going. If the hand-over gives up on a failure, the row's pill reads
  `hand-over failed` and the drawer says so (beside the head button, next): the form has closed by then, so the row is the only place left to report it.
- **"Open in desktop app" is a head button, not a panel.** On a headless `dashboard` session the drawer head carries `.chat-desktop` (inside
  `.chat-desktop-wrap`, before the close button) when the health poll reports `desktopAvailable`; it POSTs `{resume: <id>, surface: 'desktop', prompt: ''}` to
  `/api/spawn`, the hand-over to the app. `handOverState` (`client/src/lib/resume.ts`) decides what the button says:
  `hidden` (host cannot open the app, or the session is not `dashboard`), `offer` (turn over, nothing held, not `desktopOwned`), `stop-first` (a held
  question/plan/reply, `stopState`, `processLive`, or any status but `idle`/`incomplete`) and `owned` (`Session.desktopOwned`). Only `offer` enables it. A
  `role="status"` line (`.chat-desktop-note`, worded by `handOverNote` in the same file) sits beside it: `Stop it first` or `Already open in the desktop app` for the two disabled states,
  `Opened in the desktop app.` after a 200, `Couldn't open the desktop app.` for the 500 `open failed` (`handOverErrorText`),
  `This dashboard needs its answer token.` when it refused the browser's answer token (`needsToken`), and any other refusal as the
  server worded it (the 409s). On a `Session.handOverFailed` row it also carries `Couldn't move this session to the desktop app, so it stayed here.`
  (`handOverFailedText`): on an `offer` row after those results, so a retry's own outcome is never hidden, and on a `stop-first` row ahead of `Stop it first`.
  It is UX, not the boundary: the server re-checks and 409s. The button is separate from the resume composer on purpose. For an
  idle, unowned `dashboard` row both show, so the user picks the surface; once the session is `desktopOwned` neither is offered (`resumeEligible` is false, and
  `handOverState` says `owned`). The composer is also withdrawn the moment a hand-over succeeds, before the row turns `desktopOwned` (the app writes its
  registry record seconds later), so a second writer is never one tap away. The Sessions, Git and Routines drawers all pass `desktopAvailable` from the health
  poll.
- **What the client offers.** `offeredSurfaces` (`client/src/lib/launchSurface.ts`) offers a surface only on a literal `true` from `/api/health`, and desktop
  only with `spawnAvailable` too, since its first turn runs headless; with nothing offered, both `New session` entry points hide (`canOpenLaunchForm`).
  Picking Desktop in the form fixes the two toggles a desktop launch forces: remote control Off, Close when done On.
- **Older servers.** `parseSpawnResponse` (`client/src/lib/spawnResponse.ts`) reads a `{surface:'desktop'}` body without an id as a success (a hand-over,
  or an older server) and a bare `{sessionId}` as `dashboard`.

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
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
