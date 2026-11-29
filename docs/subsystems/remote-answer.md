# Remote answers (the first session write path)

When a session calls `AskUserQuestion`, the [chat drawer](chat.md) can render its options
as buttons and deliver the pick **into the live session** — tap one on your phone and the
answer reaches the model. This is the single deliberate exception to the app's read-only
charter — and even here nothing is written to disk: the store is RAM only. The same
mechanism also holds a *finished* turn open for a free-text follow-up, the third write
path — see [remote-message](remote-message.md). Per-machine hook installation lives in
[remote-answer-setup](../workflows/remote-answer-setup.md).

**This doc is the home of the hold machinery all three holds share** — question, plan and reply. It owns the `lib/idle.ts` `backAtDesk()` policy, the
`PanelHead` / `MinimisedPanel` chrome and `lib/panelCollapse.ts`, the `holdKind` precedence in `lib/holds.ts`, and the `$`-anchored route-order trap in
`server/index.ts`. [remote-plan](remote-plan.md) and [remote-message](remote-message.md) document only their own deltas and link here for the rest.

## How it works

A `PreToolUse` hook fires on `AskUserQuestion` and offers the question to the dashboard,
holding the tool call while it waits. You answer in the drawer; the hook then denies the
tool call with a reason naming your choice, which the model reads and acts on. Everything
else — dashboard down, nobody answers in time, you hit **answer in the terminal** — falls
through to the normal terminal dialog, so the feature can only ever add an option, never
take one away. If the dashboard isn't running, the probe gives up in under a second.

- **Three gates, because a question can't be in both places.** The terminal dialog
  renders only once the hook exits, so "visible in the terminal" and "answerable from the
  phone" are mutually exclusive for one tool call. Three gates arbitrate — each with a
  single job, checked in this order by `ask-remote-hook.sh`:
  1. `REMOTE_ANSWER` env (`config.remoteAnswer` → `state.available`) — is the feature
     there at all? A hard kill switch; the toggle endpoint 409s while it's false.
  2. The **toggle** (`lib/remoteState.ts` → `state.enabled`) — accepting remote answers
     right now? Flipped from the status-plate switch or the [Settings tab](settings.md) (both read
     the same `/api/health` poll, so they never disagree). Switching it off also releases
     every hold in all three stores — `dismissAll() + dismissAllPlans() +
     dismissAllMessages()` — so waits already held are handed back instead of parked until
     their deadlines (~25ms measured).
  3. **Keyboard idle** — actually away? macOS `ioreg -c IOHIDSystem` `HIDIdleTime`,
     ~40ms. Below the threshold the hook exits 0 immediately, so at-the-desk behaviour is
     byte-for-byte the pre-hook behaviour. **Unreadable idle counts as at-desk** — never
     hide the dialog on a guess, which also means non-macOS effectively opts out unless the
     threshold is `0` (skip the check, always wait). Unreadable and non-numeric idle are both pinned by `test/hooks/hook-decisions.test.ts`.

     The threshold resolves as `${CLAUDE_DASHBOARD_IDLE_SECS:-<idleSecs from /api/health>}`,
     falling back to 60 — so Settings → Away after drives it, an explicitly exported env var
     still wins, and an unreachable or older server behaves exactly as before. See
     [settings](settings.md) for the override trap that comes with that ordering.

  `state.remoteAnswer` (= `available && enabled`) is the only field the hook *acts* on from
  `/api/health`; the rest exists so the pill can explain *why* it's off, while `idleSecs` rides
  along for gate 3 and `answerSecs` for the wait that follows it. With everything on, sitting at
  your keyboard behaves exactly as before the hook existed — remote answering only engages once
  you've actually stepped away.

  Once the gates pass, **`answerSecs` sizes the wait** — how long the question stays answerable
  here before the hook gives up and the terminal dialog appears. Same three-fallback resolution
  as the threshold (`${CLAUDE_DASHBOARD_ANSWER_TIMEOUT:-<answerSecs from /api/health>}`, then
  600), so it is Settings → **Answer window**, and it drives `curl --max-time` *and* the
  `timeoutMs` the server arms its own deadline with. See [settings](settings.md) for the hook
  `timeout` ceiling the UI warns about above 600s.
- The POST body also carries **`permissionMode`**, which this feature never reads. It exists
  for the [push notifier](push-notify.md)'s auto-mode layer — the mode is visible only inside
  a hook payload, and a registered question is exactly where a push may be worth sending.
  Optional, so an un-upgraded hook keeps working.
- **⚠️ The gates are evaluated when the question is asked, not continuously — but coming
  back to the desk does end the wait.** Walking away after a question landed does not move
  it to the phone: that direction would mean re-deciding mid-wait, which the
  deny-with-reason mechanism can't express. The reverse direction is a plain release, and
  is handled — see [the idle sweep](#the-idle-sweep-coming-back-to-the-desk) below. Before
  that existed, a question raised while you were away stayed parked on the dashboard for
  its whole `answerSecs` window (10 minutes by default) even once you were typing at the
  keyboard, and the only way out was tapping **answer in the terminal** on the panel.
- **Why deny-with-reason.** No hook (and nothing else outside the CLI) can *supply* an
  answer to `AskUserQuestion` — `updatedInput` is documented for Bash/Edit/Write only.
  The one supported injection is a `PreToolUse` hook returning
  `{hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"deny",
  permissionDecisionReason:"<prose>"}}`: the tool call is cancelled and the reason is fed
  to the model, which then continues with the stated choice. `composeReason` therefore
  always ends with "do not ask again" — a denied question is otherwise an invitation to
  re-ask. `test/hooks/hook-decisions.test.ts` pins that shape and the `answered` status it is printed for.
- **The mechanism is isolated on purpose.** The server returns structured `answers`
  *plus* a ready-made `reason`; the hook only echoes `reason`. Swapping in a native
  answer path later means editing step 3 of `scripts/ask-remote-hook.sh` and nothing
  else.
- **Flow.** hook probes `GET /api/health` (1s cap) → `POST /api/questions/wait` **held
  open** → browser polls `GET /api/sessions/:id/question` →
  `POST /api/sessions/:id/answer` resolves the held response → hook prints the deny JSON.
  **Every** other outcome exits 0, which lets the terminal dialog appear: dashboard down,
  `REMOTE_ANSWER=false`, malformed anything, 403, no usable questions, timeout,
  dismissed, superseded, server restarted mid-wait.
- **The push rides on the same POST.** `serveQuestionWait` ends with
  `maybeSend(config, 'question', …)` — placed *after* registration on purpose, so a request
  that was refused (bad token, unknown session, no usable questions) never sends a push. It
  returns immediately; the held response above is unaffected either way. See
  [push-notify](push-notify.md).
- **One long-held request, not register-then-poll.** The held socket closing *is* the
  liveness signal (`res.on('close')` → `cancel`), so a killed hook or an interrupted
  session reaps its entry immediately; polling could not tell "between polls" from "dead"
  without TTL guesswork. A server restart resets the held socket → curl fails → terminal
  dialog. One failure path.

## Endpoints

Handlers `serveHealth` / `serveQuestionWait` / `serveSessionQuestion` /
`serveSessionAnswer` in `api.ts`:

| Method | Path | Codes |
|---|---|---|
| `GET` | `/api/health` | 200 `HealthResponse` = `{ok, ...RemoteAnswerState, origin?, writeAccess?, idleSecs?, answerSecs?, tokenRequired?, desktopAvailable?, launchSurfaceDefault?, transcribe?, spawnAvailable?, spawnMaxPermission?, syncPermissionMode?}` (`transcribe` is [dictation](dictation.md)'s engine-availability flag, `desktopAvailable` and the `spawn*`/`sync*` fields are [spawn](spawn.md)'s and `launchSurfaceDefault` is a [settings](settings.md) value, all unrelated to the gates) — the hook's probe (all three gates *and* the wait window off one round trip), the pill's read, and the origin badge's source |
| `POST` | `/api/remote-answer` | `{enabled}` → 200 `{...state, released}`; 400 non-boolean; 403 refused by the write gate (`bad token`, or `read-only from this network`); 409 `REMOTE_ANSWER=false`; 405 non-POST |
| `POST` | `/api/questions/wait` | held → 200 `WaitResult`; 400 malformed / no usable questions; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 unknown session or feature off; 405 non-POST |
| `GET` | `/api/sessions/:id/question` | 200 `SessionQuestion` (`pending: null` when idle); 400 bad id |
| `POST` | `/api/sessions/:id/answer` | 200; 400 malformed; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 nothing waiting (answered elsewhere / expired / hook gone); 409 a *different* question is waiting now; 405 non-POST |

## State machine

`lib/pending.ts`, pure + unit-tested via an injected `resolve`, so no HTTP types leak in.
One entry per session — the CLI only ever has one question open:

```
register ─┬─ answer(questionId ok) ──→ answered   (reason + structured answers)
          ├─ answer(dismiss:true) ───→ dismissed  ("answer in the terminal")
          ├─ sweepDecided(movedOn) ──→ dismissed  (the terminal card answered it)
          ├─ sweepIdle() ────────────→ released   (you came back to the keyboard)
          ├─ deadline timer ─────────→ timeout
          ├─ register again ─────────→ superseded (self-heals a re-asked question)
          └─ held socket closed ─────→ cancelled  (no resolve — nobody is listening)
```

Every transition deletes the entry and fires `resolve` **at most once**. The timer is the
guaranteed reaper, which is also the stale-answer guard: a late submit finds nothing →
404. A `cancel` with a stale `questionId` is a no-op, so a late socket close can't evict
a newer wait. Node is single-threaded and `answer` validates-deletes-resolves
synchronously, so two tabs racing means the first wins and the second gets a clean 404 —
no locking. Every settle that is **not** `answered` also calls `noteTerminalHandoff`
(`lib/permissions.ts`): the terminal dialog is about to take over and will report itself as
a permission event seconds later, and that record suppresses the push for it — a prompt you
chose to walk over and answer is not news (see [push-notify](push-notify.md)).

**The sweep is the *only* signal that the terminal card won** — it is not belt-and-braces
for the socket-close path. The question card renders *concurrently* with the hook, and when
you answer it there the CLI discards the hook's output without killing it: `curl` stays
connected, so no socket closes and no verdict ever arrives. Left alone the entry would sit
out its whole deadline while the dashboard kept offering picks nothing will read, and an
answer POSTed in that window would settle into an orphaned response. `sweepDecided(movedOn)`
releases it instead. `lib/scan-snapshot.ts`'s `sweepTerminalDecisions` drives it off the scan tick and only
while holds exist — so an idle server does no extra IO — asking `scan.ts`'s `lastMessageMs`
whether the transcript has grown past the entry's `askedAt`. That is deliberately
`lastMessageTs` and not `lastTimestamp`: hook and queue records bump the file without a turn
happening, and treating one of those as a decision would yank a live question out of the
dashboard. It settles as `dismissed`, which is correct in both worlds — an orphaned hook
ignores it, and a hook still listening falls through to its card.

## The idle sweep: coming back to the desk

Walking away is what sent the question to your phone, so walking back should bring it home.
One 5-second `setInterval` in `lib/wait-store.ts`, shared by all three stores (armed on the first `register` in any of them, cleared once every store
is empty, `unref()`d so it can't hold the process open), settles every held question as `released`; the hook's `/api/questions/wait` returns, exits 0, and the terminal
dialog appears — within ~5s of the first keystroke, with nothing to tap.

`sweepDecided` does **not** cover this, and that is why the gap existed unnoticed for so
long: it fires on the *transcript* growing past `askedAt`, and typing at the keyboard does
not grow the transcript. The two sweeps answer different questions — "did the terminal card
already decide this?" versus "is the user back?".

- **`released`, not `dismissed`.** Both end the wait identically and the hook treats every
  non-`answered` status alike; the distinct status records who triggered it, matching
  `messages.ts`.
- **The policy is shared, the sweep is not.** `lib/idle.ts` owns `backAtDesk()` — the
  threshold read, the `ioreg` reading, the `setIdleReader` test seam, and both fail
  directions (unreadable idle → stay held, never guess; `idleSecs === 0` → the idle gate is
  off everywhere else, so it's off here too). Unreadable idle failing to "held" is the
  opposite direction from the notifier's own predicate (see
  [push-notify](push-notify.md#fail-directions)), because a wrong guess here ends a hold early
  instead of merely sending an extra ping. The comparison itself is `idle.ts`'s
  `atDesk`, shared with callers that already hold an idle reading; the zero-threshold check
  runs *before* the read, so that case never spawns `ioreg`. Each store still declares *what* is releasable and *which*
  status it settles as — `createWaitStore`'s `releasable` and `released` options — and keeps its own `sweepIdle()` export; the interval is one, and
  asks `backAtDesk()` at most once per tick across all three stores, where three intervals each spawned their own `ioreg`. This layout is the
  fix for the bug itself: the sweep first lived only in `messages.ts`, and questions and
  plans were simply never given one.
- **Callers check they have something releasable before asking**, so an idle server never
  spawns `ioreg`.
- **The read is async** (`execFile`, 1 s timeout — spec `2026-11-14-poll-path-probes-design.md` A1), so a tick never blocks the event loop for the ~40 ms
  `ioreg` takes. A tick that fires while the previous one is still reading does nothing, so reads never overlap. The release decision is made after the
  read lands, against each store's state *then*: an entry answered while the read was pending is not released, and one added meanwhile waits for the
  next tick.
- **No headless exemption here**, unlike [remote-message](remote-message.md). A reply window
  is the only channel a [dashboard-spawned](spawn.md) `claude -p` session has, so releasing
  one orphans it — a question is not: `ask-remote-hook.sh` does no TTY detection at all, so
  a headless session's question already falls through to the CLI's own handling whenever
  you are at the desk. Releasing it lands in the same place.

## Invariants

- **`sanitizeQuestions` / `validateAnswer` are tolerant like `parseChatRecord`:** ≤4
  questions × ≤4 options, length caps (question 2000 / label 200 / description 500 / one
  answer 500), malformed parts dropped, empty result → 400 → terminal dialog. The "Other…" box's `maxLength` is `QUESTION_OTHER_CAP`
  (`client/src/lib/textCaps.ts`), pinned to `SELECTED_CAP` by `test/guards/client-server-caps.test.ts`, so it never takes an answer the server refuses. Selected
  values are deliberately **not** matched against option labels — that is what makes the
  free-text "Other…" work, mirroring the terminal dialog's always-present Other. So a question takes at most its own option count **+ 1** values (the `+ 1`
  is Other): a 4-option multi-select answered with every option and Other is legal, and an option-less question takes exactly its one Other answer.
- **⚠️ Route order:** the detail regex `/^\/api\/sessions\/([^/?]+)/` in `index.ts`
  swallows `/api/sessions/:id/<anything>` — the `question` and `answer` matches **must**
  stay above it (same trap as the chat route). They are `$`-anchored on `u.pathname` so
  it can't recur.
- **⚠️ Path safety:** unchanged from every other endpoint — `ID_RE` plus resolution
  against the enumerated file names (`resolveTranscript(projectsRoot(), id)`: the held listing, else `findTranscript`'s walk), **never joined into a path**. The store is
  keyed in memory.
- **⚠️ Hook timeout:** the CLI kills a hook at its `timeout`, so `settings.json` needs
  `"timeout": 630` ≥ curl's `--max-time` (window + 15) ≥ the server clamp (600s default,
  range 5s–30min). Each layer fails inward; a mis-set timeout degrades to the terminal
  dialog. Because the window is now editable from Settings, that ceiling is surfaced in the
  UI too: the field offers the server's 5–1800s and warns above 600 (see [settings](settings.md)).
- **The toggle persists to `.remote-answer.json`** (gitignored,
  at the repo root) — needed because `tsx watch` restarts on every edit and a
  switch flipped before walking away must survive that. Deliberately **not** under
  `~/.claude` (read-only in Docker). Fails open: an unwritable path keeps the in-memory
  value and reports `persisted: false`, which the pill shows as `*`. The write is atomic (`writeFileAtomic`, `lib/atomic-write.ts`: a temp file in the same
  directory, then `rename`), so a crash mid-write leaves the previous file whole rather than truncated. A malformed/absent
  file falls back to the env default. The file is read **once per process** (`cached`),
  so hand-editing it while the server runs does nothing until a restart — flip it through
  the pill or `POST /api/remote-answer`, which updates both. It resolves from the repo
  root (`dashboardStateDir()`, `server/lib/paths.ts`), so a server started from another directory reads the same file — or under `DASHBOARD_STATE_DIR`
  when that is set (the Docker image sets it).
- **An `autopilot` run in progress steps the hook aside.** `ask-remote-hook.sh` reads `~/.claude/autopilot/<session_id>.json` (written by the `autopilot` CLI in
  claude-global) and exits 0 silently when its `status` is `running`, before the `/api/health` probe, so the session costs no network call and never registers a
  pending question. Hooks on one event run in parallel and the CLI applies a deny only after every one has returned, so without this the autopilot gate's deny
  would idle for up to `answerSecs` and push a question to the phone for a run that must not ask. Only `running` counts: `blocked`, `wrap-up`, `done`, `off`, a
  missing file and a malformed one all keep today's behaviour, so the blocker question and the final batched question stay answerable from the phone. The hook
  never writes the file, and a `session_id` outside `[A-Za-z0-9-]` skips the check. Deployment order: on each machine the dashboard checkout must be pulled
  together with the autopilot CLI (`sync.sh pull`), or a `running` run still idles on every denied question.
- **A routine step steps the hook aside too.** `ask-remote-hook.sh` exits 0 right after its `CLAUDECODE` check when `CLAUDE_DASHBOARD_ROUTINE` (or the
  pre-rename `CLAUDE_DASHBOARD_SCHEDULE`) is set, before the session id is even parsed: the [routine wrapper](routines.md#the-wrapper) stamps it on an
  unattended child, so there is nobody to hold a question for (`test/hooks/hooks-routine-marker.test.ts`).

## Security posture

These POSTs let a caller steer a live agent, and "Other…" free text reaches the model
verbatim. The write gate covers **both** POSTs: this machine always passes, a tailnet peer
passes while tailnet trust is on, and anyone else needs `Authorization: Bearer <ANSWER_TOKEN>`
(read-only when no token is set — see [remote-access](remote-access.md)); the `GET question` route stays open
since it reveals no more than the transcript already does. The hook reads the token from
`~/.claude/hooks/dashboard-token` — `$CLAUDE_CONFIG_DIR/hooks/dashboard-token` when that variable is set, the same path the installer writes, with no
fallback to the default (user-created — a server-generated file would fight the
read-only Docker mount; `chmod 600`); it sends the Bearer header only when that file exists, and hands it to curl through a file descriptor
(`-H @/dev/fd/N`), never on curl's argv where any local `ps` could read it for the whole hold (`test/hooks/hooks-token.test.ts`); the browser persists it as `dashboard.answerToken`
and asks for it when a 403 says a token would help. Every client caller reads it through `useAnswerToken`, one module-level store in `client/src/lib/answerToken.ts` with a `storage`
listener, and every write sends it through `postWrite` (`client/src/lib/postWrite.ts`), the one caller of that file's `authHeaders` — so a token entered in one panel reaches every hook mounted beside it, where twelve
private `usePersistedState` copies once each needed a remount to see it (#200). A refused write logs one stderr line — `rejected write: <METHOD>
<path> from <peer> (bad or missing token)`, or `(read-only, no token set)` when no token could have helped,
method, path and peer class only, never the token, the header or the
query string, and throttled to once per path per minute — because the hooks swallow a 403
(`curl -sf` then `exit 0`), so nothing otherwise distinguished a missing token file from a
feature nobody had switched on. HTTP + a static token is a tripwire, not real auth.
Ahead of any route, `server/lib/request-guard.ts` 403s an unrecognised `Host` (DNS rebinding) and a cross-site browser write, so with the token empty a page
on another origin still cannot reach these POSTs; the hooks' `curl` sends neither `Sec-Fetch-Site` nor `Origin` and passes (see [remote-access](remote-access.md)).
`REMOTE_ANSWER=false` turns the feature off server-side. Over a tailnet the network
itself is the perimeter, so `ANSWER_TOKEN` can stay empty unless you share the tailnet —
then turn tailnet trust off and use the token; behind a *public* tunnel it is the minimum
(see [remote-access](remote-access.md)).

## Client surfaces

- **The switch** (`RemoteAnswerToggle`) sits in the Board card of the sessions aside (`AsideBoard.tsx`), next to
  the connection-origin badge. `SessionsView` owns the `useRemoteAnswer` call and passes
  the control down, so the badge, the switch and the launch panel share one
  `/api/health` poll instead of starting three (see [remote-access](remote-access.md)).
  It is drawn as a real track-and-knob switch rather than the dot pill the badge still
  uses, because it is the one control in that plate you flip rather than read; `role=
  "switch"` + `aria-checked` carry the same distinction to a screen reader. Polled every
  15s, not fetched once,
  because the *other* surface can flip it — turning it on from your phone should show up
  on the laptop without a reload. The read follows the `pollSeq` rule (a tick skipped while one is out, only the newest
  answer applied), and a successful toggle forces a read that supersedes one in flight, so a health answer sent before the
  flip cannot put the old state back. Renders as an inert `<span>` (not a disabled button)
  when `available` is false, so a config kill switch can't look like a stuck control. Its
  wording is "remote answers", never a device word: the answering surface is any browser
  — laptop, tablet, another tab on this machine — and the switch governs plan send-backs
  and permission decisions as well as plain replies, so naming one device understates it.
  And never "instead of the terminal": on only *allows* remote answers, gate 3 still
  sends desk-time questions to the terminal.
- **`usePendingQuestion`** — like `usePendingPlan` and `usePendingMessage`, a thin wrapper over `usePendingReply` (`client/src/hooks/usePendingReply.ts`),
  whose every transition is a pure function in `client/src/lib/pendingReply.ts` — polls the question endpoint at the configured refresh rate
  (`useSettings().settings.refreshMs`, same cadence as `useSessionChat`; the response is a
  ~50-byte in-memory lookup). A tick is skipped while a poll is out, an answer a newer one superseded is dropped (`createPollSeq`), and each request carries
  `pollFetch`'s 30s bound. The reset-on-new-question effect is deliberately kept in its
  own `useEffect` keyed on `id` alone, while the poll's effect also depends on `refreshMs` —
  retuning the rate restarts the interval, and that must not wipe the panel of a question
  already on screen. Phase is
  `idle → submitting → submitted | gone`, tracked against the current `questionId` so a
  new question resets the panel and a stale banner never leaks across questions.
  404/409 → `gone` ("answered in the terminal, or it expired"), 403 → the token prompt (`components/TokenPrompt.tsx`, the one copy all five panels show).
  A 403 whose body is `read-only from this network` sets `readOnly` instead (`refusalKind` in `client/src/lib/writeRefusal.ts`, which `postWrite` in
  `client/src/lib/postWrite.ts` applies to the one read of every write's reply): no token can unlock that
  network, so the panel shows `READ_ONLY_TEXT` where the prompt would be. The plan and reply panels do the same, and the switch shows a `read-only` mark.
- **Visible without the drawer.** `QuestionPanel` only exists inside `ChatDrawer`, so a
  held question used to be invisible unless you already had that exact session's drawer
  open, and the transcript-derived blue dot can't cover it (the wait is registered during
  `PreToolUse`, before the `tool_use` record is written). So `scanSnapshot` (`lib/scan-snapshot.ts`, behind `serveSessions`) passes
  `pendingSessionIds()` into `scanSessions` as `pendingIds`: a flagged session gets
  `status: 'question'` plus `Session.remoteQuestion`, and the row's chat button (`sessions/atoms.tsx`) goes into
  a pulsing amber `Answer` — first in the `holdKind` precedence (`lib/holds.ts`) that
  `chatTab()` reads, so a question outranks every
  other hold (see [sessions](sessions.md#the-chat-button-is-also-where-a-session-says-it-needs-a-human)). The store is still RAM-only and still read-only
  here — the scan only reads the key set, and gets a copied `Set`, never the store's own.
  `scan.ts` does not import `pending.ts` (injection keeps it pure and testable).
- **`QuestionPanel` is the one full rendering of a held question** — pinned between `.chat-body` and
  `.chat-foot`. The `AskUserQuestion` tool_use is absent from the transcript only at registration: it lands about 1s into the hold (probe, Claude Code
  2.1.302, 2026-10-19), and the 3s tail then draws it as a `.cmsg-plan` body too. While the hold lasts, `client/src/lib/heldBody.ts` names the newest such
  message and the drawer renders its `<details>` closed — summary still clickable — so the question shows once; it reopens as history when the hold ends.
  A held `ExitPlanMode` folds the same way, since `PlanPanel` renders the plan. It is fed **only** by the pending store's
  structured options, never by re-parsing that markdown. Submit is gated until every
  question has a pick (no tap-to-send: no fat-finger sends from a phone). The deny reason
  will **not** appear as a chat message — `parseChatRecord` drops `tool_result` blocks by
  design — so the banner bridges the gap until the model's follow-up arrives on the
  normal 3s tail.
- **It minimises.** The panel is capped at `56vh` (`62vh` on a phone), so a two- or
  three-question ask squeezes the `.chat-body` above it to a few lines — exactly when the
  reader needs to scroll the transcript back to *decide* what to answer. The caret in
  `PanelHead` collapses the panel to a one-line `.qpanel.min` stub (badge +
  `collapsedSummary()` text + caret), which drops the `vh` cap and hands the height back to
  the chat. The chrome (`components/PanelChrome.tsx`) and the stub text
  (`lib/panelCollapse.ts`) are shared with `PlanPanel` and `MessagePanel`, so the caret sits
  in the same corner in all three.
  State is **per panel and per ask**: it lives in the panel's own `useState` and is reset by
  the same effect that clears the draft on a new `questionId`. Deliberately **not**
  persisted — a collapsed panel that survived a reload, or outlived the question it was
  hiding, is a wait you can miss. There is no auto-collapse heuristic for the same reason.

<!-- docs-sync:
  sources:
    - server/lib/pending.ts
    - server/lib/wait-store.ts
    - server/lib/scan-snapshot.ts
    - server/lib/idle.ts
    - server/lib/remoteState.ts
    - server/api.ts
    - server/index.ts
    - scripts/ask-remote-hook.sh
    - client/src/components/QuestionPanel.tsx
    - client/src/components/PanelChrome.tsx
    - client/src/lib/panelCollapse.ts
    - client/src/components/RemoteAnswerToggle.tsx
    - client/src/hooks/usePendingQuestion.ts
    - client/src/hooks/usePendingReply.ts
    - client/src/lib/pendingReply.ts
    - client/src/hooks/useRemoteAnswer.ts
    - client/src/hooks/useAnswerToken.ts
    - client/src/lib/answerToken.ts
    - client/src/components/sessions/atoms.tsx
    - client/src/lib/holds.ts
  kind: subsystem
  verified: 7b75ae1917c8e25249c5d0ab4e16f13da9a22b82
-->
