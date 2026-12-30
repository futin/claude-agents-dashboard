# Remote messages (the `Reply?` tab)

When a session's turn ends while you are away, the [chat drawer](chat.md) can hold that
turn open for a short window and let you send free text back from your phone — the model
reads it as your next instruction and continues, exactly as if you had typed a follow-up at
the terminal. No reply, and the session just stops, same as it always has.

Mechanically this is [remote-answer](remote-answer.md) with a different hook event and a
different resolution shape: a hook holds something open, the browser resolves it, the hook
feeds your answer back into the model. Here the "something" is the whole turn rather than
one tool call, and the hook *blocks the stop with your text as the reason* instead of
filling in a call's answer. Read that doc first; only the differences are below.

**A reply is an instruction, not an approval.** The CLI hands `reason` to the model as hook output, and there is no native way in for it as there is for a
question, so auto mode does not count "push it" sent this way as the user's own words (0 pushes in 3 runs, 2026-12-26). Rule 6 of the
[remote-decision banner](remote-plan.md#the-away-mode-alternative-skip-plan-mode-entirely) has the session confirm such an action with one
`AskUserQuestion`, whose [answer does count](remote-answer.md#how-it-works).

## ⚠️ The block is top-level JSON, not `hookSpecificOutput`

`AskUserQuestion`'s answer and `ExitPlanMode`'s deny both nest under `hookSpecificOutput` (see
[remote-answer](remote-answer.md) and [remote-plan](remote-plan.md)). A `Stop` hook's block
does not:

```json
{"decision": "block", "reason": "…"}
```

exit 0. The CLI reads `decision === "block"` at the top level and feeds `reason` into the
model's next messages. `test/hooks/hook-decisions.test.ts` pins that output for an `answered` wait. The `hookSpecificOutput` shape for `Stop` exists too, but it only
carries `additionalContext` — background the model may or may not act on, not an
instruction it continues with. This was confirmed by grepping the installed CLI binary
(2.1.233) rather than trusting its docs, after two documentation lookups gave contradictory
shapes for a Stop block. Get the nesting wrong and the failure is silent, exactly like the
`PermissionRequest` trap `remote-plan.md` documents: the hook exits 0, the JSON is ignored,
and the turn just stops.

## Why `Stop`, not `PreToolUse`

A question or a plan holds one specific `tool_use` open — there is a call waiting for a
decision. A finished turn has no call to hold: `Stop` fires once the model has nothing left
to do, carrying `session_id`, `permission_mode`, `stop_hook_active`, `last_assistant_message`,
`background_tasks`, `session_crons` on stdin (also verified against the 2.1.233 binary).
There is nothing to *deny*, so the mechanism differs in kind, not just in shape: blocking a
`Stop` re-opens the turn, with `reason` delivered as the model's next message, rather than
cancelling a call the model already made.

One guard predates this feature and still runs first: `background_tasks`/`session_crons` in
flight means the turn is not really "done," so the hook exits 0 before even probing the
dashboard — no notify, no hold.

**`stop_hook_active` does not short-circuit the hold**, which is the one place this hook
stops mirroring its own past self. The plain notify path (`notify_fallback`) still exits
early on a re-fire, preserving the original push behaviour — but a phone conversation *is* a
sequence of re-fired, blocked stops, so the hold path holds on every one of them regardless.
`stopHookActive` still rides into the `/api/messages/wait` body, read for exactly one thing:
`serveMessageWait` skips the `stop` push when it's true, because you're already in the
drawer replying and do not need telling the turn finished again.

**⚠️ The CLI caps consecutive blocks at 8** (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`,
env-raisable). Past the cap it force-ends the turn regardless of what the hook returns, so a
phone conversation tops out at 8 replies per stretch. Documented as an accepted limit, not
worked around — and no longer a dead end for dashboard-spawned sessions: once the window is
over (capped out, expired, or dismissed), the drawer offers the
[resume composer](spawn-resume.md#resuming-an-ended-session-resume) instead, which relaunches the
same session with your follow-up.

## The pieces

| Piece | What it does |
|---|---|
| `scripts/stop-notify-hook.sh` | Extended in place, not duplicated — a second hook would race the notify POST and double-push. Away + remote answers on → holds; otherwise the pre-feature `notify_fallback` path (`POST /api/notify/event`), byte-for-byte unchanged. Failed wait POST (non-2xx) also falls back to plain notify POST. Headless sessions (no controlling TTY — `ps -o tty=` prints `??`; the dashboard's own `-p` launches — **and** not a front-end named in the interactive-entrypoint allowlist) skip the at-desk gate and hold regardless of idle, sending `headless: true` in the wait body. Sessions an orchestrator run owns (`BM_ORCH_RUN` set in the environment) never hold at all: the check sits just after the `remoteAnswer` gate and takes `notify_fallback`, so the finished-turn push still goes out — the run spawned the process to work one item unattended and is blocking on its exit, so nobody is going to reply. Any other headless session the server did not spawn is declined server-side (below, #781), so the marker now only saves the round trip. A one-shot launch (`CLAUDE_DASHBOARD_ONESHOT` set — the Git Sync button, or the spawn form's *Close when done*) takes the same `notify_fallback` exit just after it, a separate marker because its owner is the person at the launch form rather than a run. The dashboard's token-renewal turn (`CLAUDE_DASHBOARD_REFRESH` set) is a bare `exit 0` before the health probe — no hold and no push, since nobody started it; `serveMessageWait` answers a refresh-cwd transcript `dismissed` as the server-side backstop (#178) |
| `POST /api/messages/wait` | `serveMessageWait` — held open until an answer, a dismiss, the deadline, an idle release, or a supersede |
| `GET /api/sessions/:id/message` | `serveSessionMessage` — what the browser polls, at the configured refresh rate (`usePendingMessage` reads `refreshMs` from `useSettings` through `usePendingReply`, the poll all three reply hooks share) |
| `POST /api/sessions/:id/message-answer` | `serveSessionMessageAnswer` — `{messageId, text}` or `{messageId, dismiss: true}`. Behind the remote-answer switch and the write gate (a session write path) |
| `server/lib/messages.ts` | RAM-only store; same state machine as `pending.ts`/`plans.ts` with an injected `resolve`, plus the idle-release reaper below |
| `scan.ts` `ScanOptions.messageIds` | sets `Session.remoteReply` and forces `status: 'question'` (blue) |
| chat button + `MessagePanel` | the `Reply?` label on the row's chat button (same amber `answer` tone as `Answer`/`Plan?`, just different text) and the pinned drawer composer |
| `MicButton` | optional mic in the composer's action row — records, transcribes locally, and hands text back for you to edit before you tap send; see [dictation](dictation.md) |
| `server/lib/remote-message-prose.ts` | the one owner of the prose: `wrapRemoteMessage` (what `composeReason` returns) and `unwrapRemoteMessage`, both built from the same two constants. Imports nothing |
| `chat.ts` `parseChatRecord` | calls `unwrapRemoteMessage` on `isMeta` records so the delivered follow-up shows in the drawer as an ordinary user message — see below |

## Seeing what you sent

The reply reaches the model as a Stop **block**, not a user turn, and the CLI records that
as an `isMeta` user record: `Stop hook feedback:` followed by the whole `composeReason`
string. `chat.ts` drops `isMeta` records, so before this was handled the message you had
just typed on your phone never appeared in the drawer you typed it into — you saw the reply
to a prompt that wasn't there.

So `chat.ts` carries an anchored pattern for that one shape, strips the preamble and the
away-mode postamble, and emits your text alone as a normal user message. No marker: a
message you sent is a message you sent, however it got there. The wrapping and the
unwrapping both live in `remote-message-prose.ts`, a leaf module with no imports — so the
chat read path does not pull in this store, and the two directions derive from one pair of
constants instead of being kept in step by a test. Anchored at both ends, so anything else
**fails closed**: the record goes back to being dropped, never shown half-unwrapped. See
[chat](chat.md).

The wording is frozen by the transcripts already on disk: every past follow-up carries it,
so changing it would make all of them stop unwrapping in the drawer. A change to it is a
compatibility decision, not a copy edit — `test/chat/remote-message-prose.test.ts` pins the exact
bytes.

## Why a third parallel store

Same reasoning [remote-plan](remote-plan.md) already gives for keeping plans out of
`pending.ts`: a different payload and different verdicts (free text vs. structured picks vs.
reject-only prose) would force a discriminated union through a module whose whole value is
being small and exhaustively tested. `messages.ts` stays parallel for the same reason, and
joins the other two in the same one place: `POST /api/remote-answer` off calls all three —
`dismissAll() + dismissAllPlans() + dismissAllMessages()` in `serveRemoteAnswerToggle` —
because a held reply window is exactly as remote as a held question or plan.

## The `released` status and the idle sweep

Coming back to the keyboard has to end every held turn quickly without you touching the
drawer — walking away is what opened the window, so walking back should close it. The one
5-second `setInterval` in `lib/wait-store.ts` (started on the first `register` in any of the three stores, cleared once all of them are empty,
`unref()`d so it can't hold the process open) releases this store's holds by these rules — the same ones its own `sweepIdle()` applies:

⚠️ **This reaper was originally unique to this store, and that was a bug in the other two.**
Held questions and plans had no equivalent, so a question raised while you were away sat
parked on the dashboard for its full `answerSecs` window even once you were back at the
keyboard. All three stores now share one reaper (`lib/wait-store.ts`); the shared half of the
policy lives in `lib/idle.ts` as `backAtDesk()` and is documented once, in
[the idle sweep](remote-answer.md#the-idle-sweep-coming-back-to-the-desk). What stays here
is the headless exemption, which the question store shares and the plan store does not have.

1. No entries → no-op; an idle server never spawns `ioreg`.
2. `backAtDesk()` says you are not back — see
   [the idle sweep](remote-answer.md#the-idle-sweep-coming-back-to-the-desk) for the
   threshold and both fail directions → no-op.
3. Otherwise (`backAtDesk()` says you are back) → every open **terminal-backed** entry
   settles as `released` — the reading is async, so only the ones still held when it lands; each hook's held `/api/messages/wait` call returns with that
   status, exits 0, and the session stops — within ~5s of the first keystroke.

**Headless holds are exempt from the sweep.** "Back at the keyboard" ends a hold because
you can type the follow-up in the terminal instead — but a [dashboard-spawned](spawn.md)
`claude -p` session has no terminal, so the desk gives you no other channel and releasing
its window would orphan the session mid-conversation. The hook (`no_dialog` in
`scripts/hook-common.sh`, shared with the question hook) detects the missing controlling TTY (`??` from `ps -o tty=`, verified both ways: a detached spawn reads `??`,
a pty session reads its tty name) and sends `headless: true`; unreadable TTY output fails
to "terminal", so a session is never exempted on a guess. One headless case never reaches
the sweep at all: an orchestrator-owned session (`BM_ORCH_RUN`) is turned away hook-side
before the hold opens, so what the exemption covers is only headless holds that exist.
A one-shot launch (`CLAUDE_DASHBOARD_ONESHOT`, [spawn](spawn-options.md#close-when-done-oneshot)) is turned away the same way, unless it is a desktop launch's
first turn (`CLAUDE_DASHBOARD_HANDOVER`, [spawn-resume](spawn-resume.md#launching-in-the-desktop-app)): that one holds like a desktop-app turn, with
`headless: false`, so the idle gate applies and the sweep releases it. The dashboard's own
token-renewal turn (`CLAUDE_DASHBOARD_REFRESH`, [usage-limits](usage-limits.md)), which skips the push too.
A routine step (`CLAUDE_DASHBOARD_ROUTINE=<job>`, set by the [routine wrapper](routine-runs.md#the-wrapper)) is turned away before the hold opens as well, and
skips the push: the Stop hook exits on the marker, so a step is never held for `answerSecs` and never reports "finished" (`test/hooks/hooks-routine-marker.test.ts`).

**A headless hold opens only for a session this server spawned (#781).** Every marker above names one caller, and every new tool that runs `claude -p`
(audit-manager's `/improve` rounds were the fourth) held for the full `answerSecs` at every Stop until someone added its marker. An env var cannot carry
"the dashboard started me": children inherit it, so it leaks to every `claude -p` a dashboard child starts. The server can tell instead —
`serveMessageWait` asks `ownsLiveChild(sessionId)` ([spawn](spawn.md)), which is true while the launch store holds a live child for that id in `launching`
or `running` (a resumed turn stays `launching` for `LAUNCH_TTL_MS`, so the running-only `hasLiveChild` would turn a short reply turn away). A
`headless: true` wait that fails it is not registered: the server sends the plain "finished" push (none on a `stopHookActive` stop) and answers
`dismissed`, so the hook exits 0 in one round trip. A terminal-backed wait is unchanged, whoever started it. Trade-off: after a dashboard restart the
handles are gone, so a still-running dashboard child stops normally at its next Stop instead of holding — Resume from the drawer still works. A front-end
with no pty that is interactive (only `claude-desktop` is measured) belongs on the hook's entrypoint list, not here.

⚠️ **A missing TTY is not the same thing as a missing place to type,** and the TTY test
alone got that wrong for a whole front-end. The desktop app runs the CLI with no pty
(measured on CLI 2.1.237: `ps -o tty=` → `??`, `CLAUDE_CODE_ENTRYPOINT=claude-desktop`) and
still puts a composer in front of you. Classified headless, every desktop turn parked on
the dashboard whatever your idle time said, and the sweep — which exempts headless holds by
design — then had no way to let go of it: the hold ran to `answerSecs` or until someone
replied from a phone. So the TTY verdict is now qualified by the entrypoint:

```bash
case "$CLAUDE_CODE_ENTRYPOINT" in claude-desktop) return 1 ;; esac   # no_dialog: this one has a dialog
```

`sdk-cli` is what a dashboard-spawned `-p` child stamps ([spawn](spawn.md) deletes the
inherited value precisely so it cannot stamp anything else; `sessionSurface`, scan.ts) — or
`claude-agents-dashboard` under `SPAWN_OWN_ENTRYPOINT`, which is not on the list either, so
the child's missing TTY still makes it headless.
The list holds only values measured to be interactive, so an unfamiliar entrypoint leaves
the TTY verdict standing and a new headless front-end still fails closed — the same
direction as the unreadable-TTY case above. `serveMessageWait` accepts it
only as a strict `=== true` (the same fail-soft rule as spawn's `remoteControl` — and a
caller "lying" headless only opts its own hold out of the release; the deadline still caps
it), `register` stamps the entry, and `sweepIdle` releases only unstamped ones. The same
gate is skipped hook-side, so the window *opens* at the desk too, not just survives it.
While only headless holds exist, `sweepIdle` and the shared reaper's tick return before reading idle at all — no
`ioreg` spawns for holds it could never release. Everything else still ends a headless
hold: the deadline, an answer, a dismiss, a supersede, and `dismissAll` (the remote-answer
toggle flipping off clears headless holds too, deliberately — the switch means "stop
accepting remote input", which a headless session is not excused from).

`released` is never pushed into the model — it is not an `answered` result, so the hook
never prints a block. It differs from `dismissed` (you chose "let it stop" from the panel)
only in who triggered it; both end the session the same way. Tests inject the idle reader
(`setIdleReader`) so nothing in `test/chat/messages.test.ts` spawns a real `ioreg`.

## Endpoints

Handlers `serveMessageWait` / `serveSessionMessage` / `serveSessionMessageAnswer` in `api.ts`:

| Method | Path | Codes |
|---|---|---|
| `POST` | `/api/messages/wait` | held → 200 `MessageWaitResult`; 400 malformed / bad `sessionId`; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 feature off; 405 non-POST |
| `GET` | `/api/sessions/:id/message` | 200 `SessionMessage` (`pending: null` when idle); 400 bad id |
| `POST` | `/api/sessions/:id/message-answer` | 200; 400 malformed / bad id; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 nothing waiting; 409 a *different* window is open now; 405 non-POST |

**⚠️ No `sessionExists` on the wait**, unlike `serveQuestionWait`/`servePlanWait`. A `Stop`
hook fires as the turn ends — exactly when the transcript may not yet be flushed for the
scan to find it — so rejecting on an unknown session would drop the common case. Same
reasoning as `serveNotifyEvent`. The id is still shape-checked (`ID_RE`) and never joined
into a path; the store is keyed in memory, same as the other two.

**Route matching:** `/message` and `/message-answer` are `$`-anchored on the pathname in `index.ts`, like the `:id` detail route and the chat,
question and plan routes.

## Invariants

- **Text is required to answer.** A blank `text` (after trimming) is `malformed`, the same
  reasoning as a feedback-less plan reject: a bare send gives the model nothing to continue
  with. `dismiss: true` is the deliberate alternative to sending text, not a fallback for it.
- **`TEXT_CAP = 4000`.** `answer()` truncates before composing the reason, so the cap bounds
  your text specifically, not the fixed prose wrapped around it. `MessagePanel`'s box and its dictation append stop at `MESSAGE_TEXT_CAP`
  (`client/src/lib/textCaps.ts`), pinned to `TEXT_CAP` by `test/guards/client-server-caps.test.ts`, so the box never takes text the server would slice.
- **`composeReason` carries the away-mode reminder, not just the text.** The
  [remote-decision](remote-plan.md#the-away-mode-alternative-skip-plan-mode-entirely)
  `UserPromptSubmit` injection does not fire on a hook-continued turn, so the "put decisions
  through `AskUserQuestion`, don't end on a prose question, prefer already-permitted tools"
  reminder has nowhere else to ride — it is baked into every composed reason instead.
- **One entry per session**, same as the other two stores: a re-`register` supersedes rather
  than queues, so a retried or duplicated hook releases the older waiter instead of leaking
  it.
- **RAM-only.** A restart drops every hold; the parked sessions simply stop — the same
  degrade-never-wedge posture as `pending.ts`/`plans.ts`.
- **An `autopilot` run in progress does not hold.** `stop-notify-hook.sh` reads `~/.claude/autopilot/<session_id>.json` (written by the `autopilot` CLI) right
  after it parses `session_id`. With `status` `running` (or `blocked` with `blockPasses` 0, which the CLI's Stop guard blocks too; the two
  PreToolUse/PermissionRequest hooks must not count it) and `stop_hook_active` exactly false (the turn autopilot's guard blocks) it exits 0 silently: no hold,
  no "finished" push. A missing flag is not false: autopilot does not block then, so the stop reaches the phone as usual. With `running` and `stop_hook_active`
  true (the second Stop, which ends the turn) it sets the flag to false, so `notify_fallback` and the hold body's `stopHookActive` treat it as a first stop and
  the server pushes (`server/api.ts` only pushes when that field is not true) — a run that dies mid-way must still reach the phone. The reason is that hooks on
  one event run in parallel and the CLI applies a block only after every one has returned, so a 600 s hold here would stall every guard block. Every other
  status, a missing file and a malformed one keep today's behaviour; the hook never writes the file, and a `session_id` outside `[A-Za-z0-9-]` skips the check.
  Deployment order: on each machine the dashboard checkout must be pulled together with the autopilot CLI (`sync.sh pull`), or a `running` run still idles on
  every denied question.

## Security posture

This is a wider surface than the question and plan session write paths ([spawn](spawn.md), added
since, is wider still — it starts a session rather than steering one). A question or a plan is only
steerable from the phone when the session *asked* for one; a reply window opens at the end
of **every** AFK turn, so from the moment you step away, the model's next instruction on any
session can come from whoever can reach these POSTs — not just whoever answers something a
session raised. The posture itself is unchanged, not new: the write gate covers
`/api/messages/wait` and `/api/sessions/:id/message-answer` exactly as it covers the question
and plan POSTs (see [remote-answer](remote-answer.md#security-posture)), and the tailnet is
still the intended perimeter — if you share the tailnet, turn tailnet trust off and use the token, and treat it as the
minimum behind a public tunnel. What changes is how much a leaked token, or an unwanted LAN
guest, can do with it: previously "answer a question that already exists," now "hand a
parked session brand-new instructions."

## Install

Same symlink as [push-notify-setup](../workflows/push-notify-setup.md) — existing installs
gain this feature by pulling, since the hook is extended in place rather than replaced.
`pnpm hooks:install` does it for you ([hooks-setup](../workflows/hooks-setup.md)); by hand:

```bash
ln -s "$PWD/scripts/stop-notify-hook.sh" ~/.claude/hooks/stop-notify.sh
```

but the `Stop` entry in `~/.claude/settings.json` now needs a `timeout`, which it did not
before:

```json
{ "type": "command", "command": "bash \"$HOME/.claude/hooks/stop-notify.sh\"", "timeout": 630 }
```

Before this feature the hook never waited — it POSTed with a 1s cap and exited, so no
`timeout` was necessary. Now it can hold for up to the answer window (600s by default), and the CLI
kills a hook at its configured `timeout` — so `630` (window + margin) is required, same
number and same reasoning as the ask/plan hooks. Miss it and a held turn dies mid-wait: the
session stops early, exactly as if the gates had failed, and a Send that lands after that
finds nothing (404 → the panel shows "gone"). Degrades, never wedges.

`MessagePanel` minimises like the other two holds, through the shared `PanelHead` /
`MinimisedPanel` chrome — see [chat-panels](chat-panels.md#the-pinned-panels-own-shapes). Its stub carries the
countdown (`closes in 42s`), formatted by `fmtLeft()`, which now lives in
`lib/panelCollapse.ts` so the stub and the expanded hint cannot drift apart. Per-panel
state (minimised or not), reset on a new `messageId`, never persisted. A dictated take goes on while the panel is minimised, with its stop button in a row
of its own ([dictation](dictation.md)). The countdown runs on the poll's `remainingMs` (the server's own time left), anchored to the browser's clock
on receipt by `replyDeadlineMs` and re-anchored each poll, never on `expiresAt` against `Date.now()`: a phone whose clock runs ahead would otherwise read
`closes in 0s` while the session still holds. An older server without `remainingMs` falls back to `expiresAt`.

The typed follow-up is not the panel's: `ChatDrawer` holds one text for this composer and for the resume composer, so a window that ends mid-sentence leaves
it in the resume box, or in the next window, and with neither on screen a note in the drawer shows it, with **copy** and **discard** (#889, #945). Only an accepted send or resume empties it, and only
of what was sent, or that **discard**; **let it stop** keeps it. ✕ or a page reload ends it. Escape, the backdrop and Back do not: the text holds the drawer
open with a box or without one ([chat-panels](chat-panels.md#the-pinned-panels-own-shapes)).

A tap on a next-step row puts that row's reply in the box. Text the user typed there moves to a note above the panel first, with **copy** and **discard**
(`UnsentNote`, as for a [question](remote-answer.md)); another row's reply is not typed text and is just replaced. `ChatDrawer` holds the note too, so it
outlives the send and the window, and it keeps the drawer open until **discard** (#889).

<!-- docs-sync:
  sources:
    - server/lib/messages.ts
    - server/lib/wait-store.ts
    - server/lib/remote-message-prose.ts
    - server/api.ts
    - server/index.ts
    - server/lib/scan.ts
    - scripts/stop-notify-hook.sh
    - client/src/components/MessagePanel.tsx
    - client/src/lib/panelCollapse.ts
    - client/src/hooks/usePendingMessage.ts
    - client/src/lib/holds.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
