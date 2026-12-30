# Remote answers (the first session write path)

When a session calls `AskUserQuestion`, the [chat drawer](chat.md) can render its options
as buttons and deliver the pick **into the live session** — tap one on your phone and the
answer reaches the model. This was the first session write path, and nothing is written to
disk here: the store is RAM only. The app's other writes are listed under *Read-only charter*
in the [overview](../overview.md#principles). The same mechanism also holds a *finished* turn open for a free-text follow-up, the third write
path — see [remote-message](remote-message.md). Per-machine hook installation lives in
[remote-answer-setup](../workflows/remote-answer-setup.md).

**This doc is the home of the hold machinery all three holds share** — question, plan and reply. It owns the `lib/idle.ts` `backAtDesk()` policy, the
`holdKind` precedence in `lib/holds.ts`, and the `$`-anchored route matching in `server/index.ts`; the panels' shared chrome is in
[chat-panels](chat-panels.md). [remote-plan](remote-plan.md) and [remote-message](remote-message.md) document only their own deltas and link here for the rest.

## How it works

A `PreToolUse` hook fires on `AskUserQuestion` and offers the question to the dashboard,
holding the tool call while it waits. You answer in the drawer; the hook then allows the
tool call with your picks filled in, which the session records as your answer. Everything
else — dashboard down, nobody answers in time, you hit **answer in the terminal** — falls
through to the normal terminal dialog, so the feature can only ever add an option, never
take one away. If the dashboard isn't running, the probe gives up in under a second.
A session the dashboard started has no such dialog, and works differently at three points: [§Sessions with no dialog](#sessions-with-no-dialog).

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
     ~40ms. Below the threshold the hook exits 0 immediately when the session has a dialog, so at-the-desk behaviour is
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
  `timeout` ceiling the UI warns about above 615s.
- The POST body also carries **`permissionMode`**, which this feature never reads. It exists
  for the [push notifier](push-notify.md)'s auto-mode layer — the mode is visible only inside
  a hook payload, and a registered question is exactly where a push may be worth sending.
  Optional, so an un-upgraded hook keeps working.
- **⚠️ The gates are evaluated when the question is asked, not continuously — but coming
  back to the desk does end the wait.** Walking away after a question landed does not move
  it to the phone: that direction would mean re-deciding mid-wait, which the
  hook can't express. The reverse direction is a plain release, and
  is handled — see [the idle sweep](#the-idle-sweep-coming-back-to-the-desk) below. Before
  that existed, a question raised while you were away stayed parked on the dashboard for
  its whole `answerSecs` window (10 minutes by default) even once you were typing at the
  keyboard, and the only way out was tapping **answer in the terminal** on the panel.
- **The answer is native, because auto mode has to count it.** The hook returns
  `{hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"allow", updatedInput:{…the original input, answers:{"<question text>":"<pick>"}}}}`
  (Claude Code 2.1.85+; several picks are comma-joined), and the session records "Your questions have been answered", as it does for the terminal dialog.
  Until 2026-12-26 it denied the call with a reason naming the choice. The model followed that, but the auto-mode classifier read it as a call the user had
  declined: approving a force-push that way was blocked 3 times out of 3, and natively it ran 3 out of 3 (2026-12-26, headless, throwaway repos). A block is
  still possible after a native answer: the approval covers what the picked option names, so an option should name the action and its target.
- **The deny is the fallback, for picks that cannot be paired safely.** `answers` is keyed by question text, while the server's picks carry an index into the
  questions left after `sanitizeQuestions` dropped malformed ones. The hook pairs them only when the picks' indexes are exactly the tool input's questions and
  every question text is non-empty and unique; otherwise a pick could approve a question nobody answered, so the hook denies with `composeReason`'s prose, which
  names each question and ends with "do not ask again". `test/hooks/hook-decisions.test.ts` pins both shapes and each fallback case.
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

| Method | Path | Codes |
|---|---|---|
| `GET` | `/api/health` | 200 `HealthResponse` = `{ok, ...RemoteAnswerState, origin?, writeAccess?, idleSecs?, answerSecs?, tokenRequired?, desktopAvailable?, launchSurfaceDefault?, suggestionSource?, transcribe?, spawnAvailable?, spawnMaxPermission?, syncPermissionMode?}` (`transcribe` is [dictation](dictation.md)'s engine-availability flag, `desktopAvailable` and the `spawn*`/`sync*` fields are [spawn](spawn.md)'s and `launchSurfaceDefault` and `suggestionSource` are [settings](settings.md) values, all unrelated to the gates) — the hook's probe (all three gates *and* the wait window off one round trip), the pill's read, and the origin badge's source |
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
no locking. Every settle that is **not** `answered`, in a session that has a dialog, also calls `noteTerminalHandoff`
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
while holds exist — so an idle server does no extra IO. It warms the held sessions' transcripts first (`warmTranscripts`, in slices), because it runs before the
poll's own warm and a long cold one would otherwise be searched whole in one turn. Then it asks `scan.ts`'s `lastMessageMs`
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
- **The read is async** (`runChild`, a hard 1 s limit), so a tick never blocks the event loop for the ~40 ms
  `ioreg` takes. A tick that fires while the previous one is still reading does nothing, so reads never overlap. The release decision is made after the
  read lands, against each store's state *then*: an entry answered while the read was pending is not released, and one added meanwhile waits for the
  next tick.
- **Headless holds are exempt**, as in [remote-message](remote-message.md): coming back to
  the desk gives you no dialog to answer in (next section).

## Sessions with no dialog

A [dashboard-spawned](spawn.md) `claude -p` session has the tool ([spawn-options](spawn-options.md#the-question-tool)) but no terminal or app, so the panel is
the question's only channel.

- **Who counts.** The hook sends `headless` (`no_dialog` in `scripts/hook-common.sh`, the Stop hook's test too) and `atDesk`. The server believes `headless` only
  for a session it holds a live child for (`ownsLiveChild`), because another front end without a TTY looks the same to the hook. For anything else an `atDesk`
  question is answered `dismissed` at once, with no push, and that front end shows its own dialog.
- **It is held at the desk too**, and neither sweep ends it: only an answer, a skip or the deadline does. `sweepDecided` reads a grown transcript as "the
  terminal card won", and here there is no card.
- **No answer needs words.** A silent hook makes the CLI fail the call with "Stream closed". So any end but an answer carries `unansweredReason`, which the
  hook returns as a deny: nobody picked an option, nothing was approved, do not ask again now, do the rest and say what still needs a decision.
- **One wait per session.** Once a question ended with nobody there (the deadline, or the hook killed at its own timeout), the next one is not held: it comes
  back at once with the same `timeout` and words saying so, and pushes nothing (`unheldResult`). Otherwise a launch nobody watches would pay the window for
  each question. An answer or a skip never sets it; a reply through the reply window or a resume clears it (`noteUserActive`), and so does a dashboard restart,
  because it lives in RAM. The opening words are a contract with git-sync, which runs its preset when nobody answered and keeps everything on a skip
  (`test/guards/unanswered-prose.test.ts`).
- **The panel says so.** `PendingQuestion.headless` turns the hint into "answer here" and the button into **skip question**.

After a dashboard restart the child handles are gone, so a session still running from before is treated as any other front end: away it is held, at the desk its
question fails with "Stream closed" and it goes on. A resume from the drawer brings it back.

## Invariants

- **`sanitizeQuestions` / `validateAnswer` are tolerant like `parseChatRecord`:** ≤4
  questions × ≤4 options, length caps (question 2000 / label 200 / description 500 / one
  answer 500), malformed parts dropped, empty result → 400 → terminal dialog. A question or description that was cut ends in `…`; a label or header does not,
  because a label goes back to the model as the answer. The "Other…" box's `maxLength` is `QUESTION_OTHER_CAP`
  (`client/src/lib/textCaps.ts`), pinned to `SELECTED_CAP` by `test/guards/client-server-caps.test.ts`, so it never takes an answer the server refuses. Selected
  values are deliberately **not** matched against option labels — that is what makes the
  free-text "Other…" work, mirroring the terminal dialog's always-present Other. So a question takes at most its own option count **+ 1** values (the `+ 1`
  is Other): a 4-option multi-select answered with every option and Other is legal, and an option-less question takes exactly its one Other answer.
- **Route matching:** the `question` and `answer` matches are `$`-anchored on `u.pathname`, and so is the detail route in `index.ts`, which used to
  swallow `/api/sessions/:id/<anything>`; a sub-path no route claims is a 404 JSON.
- **⚠️ Path safety:** unchanged from every other endpoint — `ID_RE` plus resolution
  against the enumerated file names (`resolveTranscript(projectsRoot(), id)`: the held listing, else `findTranscript`'s walk), **never joined into a path**. The store is
  keyed in memory.
- **⚠️ Hook timeout:** the CLI kills a hook at its `timeout`, so `settings.json` needs
  `"timeout": 630` ≥ curl's `--max-time` (window + 15) ≥ the server clamp (600s default,
  range 5s–30min). Each layer fails inward; a mis-set timeout degrades to the terminal
  dialog. Because the window is now editable from Settings, that ceiling is surfaced in the
  UI too: the field offers the server's 5–1800s and warns above 615 (see [settings](settings.md)).
- **The toggle persists to `.remote-answer.json`** (gitignored,
  at the repo root) — needed because `tsx watch` restarts on every edit and a
  switch flipped before walking away must survive that. Deliberately **not** under
  `~/.claude` (read-only in Docker). Fails open: an unwritable path keeps the in-memory
  value and reports `persisted: false`, which the pill shows as `*`. The write is atomic (`writeFileAtomic`, `lib/atomic-write.ts`: a temp file in the same
  directory, then `rename`), so a crash mid-write leaves the previous file whole rather than truncated. A malformed/absent
  file falls back to the env default. The file is read **once per process** (`cached`; a
  read that failed answers the env default for that call and is tried again at the next, #949),
  so hand-editing it while the server runs does nothing until a restart — flip it through
  the pill or `POST /api/remote-answer`, which updates both. It resolves from the repo
  root (`dashboardStateDir()`, `server/lib/paths.ts`), so a server started from another directory reads the same file — or under `DASHBOARD_STATE_DIR`
  when that is set (the Docker image sets it).
- **An `autopilot` run in progress, or a routine step, steps the hook aside** — why, and the deployment order, are in
  [hooks-setup](../workflows/hooks-setup.md#autopilot-runs) and [§Routine runs](../workflows/hooks-setup.md#routine-runs). Here: it exits 0 before the
  `/api/health` probe, so no network call and no pending question; only `running` counts, so the blocker question and the final batched question stay
  answerable from the phone; and a `session_id` outside `[A-Za-z0-9-]` skips the autopilot check.

## Security posture

These POSTs let a caller steer a live agent, and "Other…" free text reaches the model
verbatim. **An answer is also an approval:** auto mode counts it as the user's own, so whoever passes the write gate can approve a push, a merge or a deletion
that a session asks about. The write gate covers **both** POSTs: this machine always passes, a tailnet peer
passes while tailnet trust is on, and anyone else needs `Authorization: Bearer <ANSWER_TOKEN>`
(read-only when no token is set — see [remote-access](remote-access.md)); the `GET question` route stays open
since it reveals no more than the transcript already does. The hook reads the token from
`~/.claude/hooks/dashboard-token` — `$CLAUDE_CONFIG_DIR/hooks/dashboard-token` when that variable is set, the same path the installer writes, with no
fallback to the default (user-created — a server-generated file would fight the
read-only Docker mount; `chmod 600`); it sends the Bearer header only when that file exists, and hands it to curl through a file descriptor
(`-H @/dev/fd/N`), never on curl's argv where any local `ps` could read it for the whole hold (`test/hooks/hooks-token.test.ts`); the browser persists it as `dashboard.answerToken`
and asks for it when a 403 says a token would help. Every client caller reads it through `useAnswerToken`, one module-level store in `client/src/lib/answerToken.ts` with a `storage`
listener, and every write sends it through `postWrite` (`client/src/lib/postWrite.ts`). The one read that sends it is the routine drawer's, whose file comes
back raw only to a peer that may write ([routines](routines.md#security)). `test/guards/client-copies.test.ts` holds `authHeaders` to those two callers — so a token entered in one panel reaches every hook mounted beside it, where twelve
private `usePersistedState` copies once each needed a remount to see it (#200). The token stays in `localStorage` in clear and does not expire, on purpose
(#1009): a script that runs in the dashboard's origin can already send every write from the page itself, so another store or an expiry would not stop it,
while a phone would ask for the token again and again. A refused write logs one stderr line — `rejected write: <METHOD>
<path> from <peer> (bad or missing token)`, or `(read-only, no token set)` when no token could have helped,
method, path and peer class only, never the token, the header or the
query string, and throttled to once per path per minute — because the hooks swallow a 403
(`curl -sf` then `exit 0`), so nothing otherwise distinguished a missing token file from a
feature nobody had switched on. HTTP + a static token is a tripwire, not real auth.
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
  on the laptop without a reload. Renders as an inert `<span>` (not a disabled button)
  when `available` is false, so a config kill switch can't look like a stuck control. Its
  wording is "remote answers", never a device word: the answering surface is any browser
  — laptop, tablet, another tab on this machine — and the switch governs plan send-backs
  and permission decisions as well as plain replies, so naming one device understates it.
  And never "instead of the terminal": on only *allows* remote answers, gate 3 still
  sends desk-time questions to the terminal.
  A flip that does not happen leaves the switch where it was and says why, with one mark at a time and its reason as the tooltip: `failed` (the hook's `error`,
  worded by `failedWriteText`), then `read-only`, then `token?`. Polls do not clear `error`; the next toggle does. Settings › Shared draws the same three
  from its own `useRemoteAnswer`, as a warning under its Remote answers row ([settings](settings.md)).
- **`usePendingQuestion`** — like `usePendingPlan` and `usePendingMessage`, a thin wrapper over `usePendingReply` (`client/src/hooks/usePendingReply.ts`),
  whose every transition is a pure function in `client/src/lib/pendingReply.ts` — polls the question endpoint at the configured refresh rate
  (`useSettings().settings.refreshMs`, same cadence as `useSessionChat`; the response is a
  ~50-byte in-memory lookup). A tick is skipped while a poll is out, an answer a newer one superseded is dropped (`createPollSeq`), and each request carries
  `pollFetch`'s 30s bound. An accepted dismiss forces a read at once, so a poll sent before it is superseded and cannot put the dismissed panel back; a
  dismiss answered 404/409 forces none, since an immediate empty answer would take the `gone` note away. Phase is
  `idle → submitting → submitted | gone`, tracked against the current `questionId` so a
  new question resets the panel and a stale banner never leaks across questions.
  404/409 → `gone` ("answered in the terminal, or it expired"), 403 `bad token` → the token prompt (`components/TokenPrompt.tsx`, the one copy every write panel
  shows). A 403 from the request guard (host not allowed, or a cross-site request) shows its own text and no prompt
  (`refusalKind`, `client/src/lib/writeRefusal.ts`).
  A 403 `read-only from this network` shows `READ_ONLY_TEXT` in place of the prompt, as every write panel does ([chat](chat-panels.md#the-pinned-panels-own-shapes));
  the switch shows a `read-only` mark.
- **Visible without the drawer.** `QuestionPanel` only exists inside `ChatDrawer`, so a held question flags its row instead: `pendingIds` gives it
  `status: 'question'` and `Session.remoteQuestion` ([session-status](session-status.md)), and the row's chat button (`sessions/atoms.tsx`) pulses amber
  `Answer` — first in the `holdKind` precedence (`lib/holds.ts`) that `chatTab()` reads, so a question outranks every other hold (see
  [sessions](sessions.md#the-chat-button-is-also-where-a-session-says-it-needs-a-human)). The scan reads only a copied key `Set`, never the store's own.
- **`QuestionPanel` is the one full rendering of a held question**, pinned over the transcript ([chat-panels](chat-panels.md)). The `AskUserQuestion` tool_use
  lands in the transcript about 1s into the hold (probe, Claude Code 2.1.302, 2026-10-19); the drawer folds that copy until the hold ends, and a held
  `ExitPlanMode`'s the same way (`client/src/lib/heldBody.ts`). The panel is fed **only** by the pending store's
  structured options, never by re-parsing that markdown. Submit is gated until every
  question has a pick (no tap-to-send: no fat-finger sends from a phone). The answer
  will **not** appear as a chat message — `parseChatRecord` drops `tool_result` blocks by
  design — so the banner bridges the gap until the model's follow-up arrives on the
  normal 3s tail.
- **It minimises**, like the plan and reply panels: [chat-panels](chat-panels.md#the-pinned-panels-own-shapes).
- **A typed "Other" answer survives its question (#889).** Typed text goes away only when the server accepted it or the person removes it. A question that
  is answered elsewhere, expires or gives way to a new one while Other is picked with text in it leaves that text in a note above the panel (`UnsentNote`):
  `This text was not sent.`, the text (several answers a blank line apart), **copy** and **discard**. So does a send refused with 404 or 409. The next question
  starts empty under the note, a second unsent text goes below the first, and the note holds the drawer open until **discard**
  ([chat-panels](chat-panels.md)). An accepted
  answer never leaves one, also when the poll drops the question before the server's yes is in, and it never takes away the text of an older question, even
  the same words (`keepUnsent` and `dropSent` in `lib/pendingReply.ts`). The note lives in the open drawer, so ✕ or a page reload ends it.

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
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
