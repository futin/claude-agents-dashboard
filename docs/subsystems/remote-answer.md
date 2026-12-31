# Remote answers (the first session write path)

When a session calls `AskUserQuestion`, the [chat drawer](chat.md) shows its options as buttons and delivers the pick **into the live session**. The store is
RAM only. Installing the hook on a machine is in [remote-answer-setup](../workflows/remote-answer-setup.md).

**This doc is the home of the hold machinery all three holds share** — question, plan and reply. [remote-plan](remote-plan.md) and
[remote-message](remote-message.md) document only their own deltas and link here for the rest.

## How it works

A `PreToolUse` hook fires on `AskUserQuestion` and offers the question to the dashboard,
holding the tool call while it waits. You answer in the drawer; the hook then allows the
tool call with your picks filled in, which the session records as your answer. Everything
else — dashboard down, nobody answers in time, you hit **answer in the terminal** — falls
through to the normal terminal dialog, so the feature can only ever add an option, never
take one away.
A session the dashboard started has no such dialog, and works differently at three points: [§Sessions with no dialog](#sessions-with-no-dialog).

- **Three gates, because a question can't be in both places.** The terminal dialog
  renders only once the hook exits, so "visible in the terminal" and "answerable from the
  phone" are mutually exclusive for one tool call. `ask-remote-hook.sh` checks, in this order: the `REMOTE_ANSWER` kill switch, the runtime toggle, and whether
  the keyboard is idle. **Unreadable idle counts as at-desk** — never hide the dialog on a guess, which also means non-macOS effectively opts out unless the
  threshold is `0` (skip the check, always wait). The idle threshold and the answer window come from Settings, and an exported env var wins over them:
  [configuration](../workflows/configuration.md#hook-side-remote-answers).
- **⚠️ The gates are evaluated when the question is asked, not continuously.** Walking away after a question landed does not move
  it to the phone: that direction would mean re-deciding mid-wait, which the
  hook can't express. The reverse direction is a plain release: [the idle sweep](#the-idle-sweep-coming-back-to-the-desk).
- **The answer is native, because auto mode has to count it.** The hook returns
  `{hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"allow", updatedInput:{…the original input, answers:{"<question text>":"<pick>"}}}}`
  (Claude Code 2.1.85+; several picks are comma-joined), and the session records "Your questions have been answered", as it does for the terminal dialog.
  Until 2026-12-26 it denied the call with a reason naming the choice. The model followed that, but the auto-mode classifier read it as a call the user had
  declined: approving a force-push that way was blocked 3 times out of 3, and natively it ran 3 out of 3 (2026-12-26, headless, throwaway repos). A block is
  still possible after a native answer: the approval covers what the picked option names, so an option should name the action and its target.
- **The deny is the fallback, for picks that cannot be paired safely.** `answers` is keyed by question text, so the hook pairs only when that is unambiguous;
  otherwise a pick could approve a question nobody answered.
- **One long-held request, not register-then-poll.** The held socket closing *is* the
  liveness signal (`res.on('close')` → `cancel`), so a killed hook or an interrupted
  session reaps its entry immediately; polling could not tell "between polls" from "dead"
  without TTL guesswork. A server restart resets the held socket → curl fails → terminal
  dialog. One failure path.

## The hook's side of the wire

The hook scripts are installed per machine and may be older than the server, so what they read and send is a contract:

- `GET /api/health` answers all gates and the wait window in one round trip: `remoteAnswer` (kill switch and toggle together), `idleSecs`, `answerSecs`.
- `POST /api/questions/wait` takes `sessionId`, `toolInput`, `timeoutMs`, `permissionMode`, `headless` and `atDesk`, and is held until the wait ends. The 200
  carries `status` (`answered`, or anything else for "no answer"), `reason` and `answers`, and `unansweredReason` where no dialog can take over.
  `permissionMode` is only for the [push notifier](push-notify.md): the mode is visible nowhere but in a hook payload. It is optional, as an older hook omits it.
- Any other status (400 no usable question, 403 the write gate, 404 unknown session or feature off) makes the hook exit 0, which hands over to the terminal dialog.

## State machine

One entry per session — the CLI only ever has one question open (`server/lib/pending.ts`):

```
register ─┬─ answer(questionId ok) ──→ answered   (reason + structured answers)
          ├─ answer(dismiss:true) ───→ dismissed  ("answer in the terminal")
          ├─ sweepDecided(movedOn) ──→ dismissed  (the terminal card answered it)
          ├─ reapIdle() ─────────────→ released   (you came back to the keyboard)
          ├─ deadline timer ─────────→ timeout
          ├─ register again ─────────→ superseded (self-heals a re-asked question)
          └─ held socket closed ─────→ cancelled  (no resolve — nobody is listening)
```

**The sweep is the *only* signal that the terminal card won** — it is not belt-and-braces
for the socket-close path. The question card renders *concurrently* with the hook, and when
you answer it there the CLI discards the hook's output without killing it: `curl` stays
connected, so no socket closes and no verdict ever arrives. Left alone the entry would sit
out its whole deadline while the dashboard kept offering picks nothing will read, and an
answer POSTed in that window would settle into an orphaned response. `sweepDecided(movedOn)`
releases it instead, on the scan tick, by asking
whether the transcript has grown past the entry's `askedAt`. That is deliberately
`lastMessageTs` and not `lastTimestamp`: hook and queue records bump the file without a turn
happening, and treating one of those as a decision would yank a live question out of the
dashboard.

## The idle sweep: coming back to the desk

Walking away is what sent the question to your phone, so walking back should bring it home. Every 5 s one timer, shared by all three stores, releases the held
entries once the keyboard is in use again, and the terminal dialog appears with nothing to tap (`server/lib/wait-store.ts`; the at-desk policy is
`backAtDesk()` in `server/lib/idle.ts`).

`sweepDecided` does **not** cover this: it fires on the *transcript* growing past `askedAt`, and typing at the keyboard does
not grow the transcript. The two sweeps answer different questions — "did the terminal card
already decide this?" versus "is the user back?".

## Sessions with no dialog

A [dashboard-spawned](spawn.md) `claude -p` session has the tool ([spawn-options](spawn-options.md#the-question-tool)) but no terminal or app, so the panel is
the question's only channel.

- **Who counts.** The hook sends `headless` (`no_dialog` in `scripts/hook-common.sh`, the Stop hook's test too) and `atDesk`. The server believes `headless` only
  for a session it holds a live child for (`ownsLiveChild`), because another front end without a TTY looks the same to the hook. For anything else an `atDesk`
  question is answered `dismissed` at once, with no push, and that front end shows its own dialog.
- **It is held at the desk too**, and neither sweep ends it: only an answer, a skip or the deadline does.
- **No answer needs words.** A silent hook makes the CLI fail the call with "Stream closed". So any end but an answer carries `unansweredReason`, which the
  hook returns as a deny.
- **One wait per session.** Once a question ended with nobody there, the next one is not held: it comes back at once with the same `timeout` and pushes nothing.
  Otherwise a launch nobody watches would pay the window for each question. The user acting on the session, or a dashboard restart, clears it.
- **The opening words of `unansweredReason` are a contract with git-sync**, which runs its preset when nobody answered and keeps everything on a skip
  (`test/guards/unanswered-prose.test.ts`).

After a dashboard restart the child handles are gone, so a session still running from before is treated as any other front end: away it is held, at the desk its
question fails with "Stream closed" and it goes on. A resume from the drawer brings it back.

## Invariants

- **⚠️ Hook timeout:** the CLI kills a hook at its `timeout`, so `settings.json` needs
  `"timeout": 630` ≥ curl's `--max-time` (window + 15) ≥ the server clamp (600s default,
  range 5s–30min). Each layer fails inward; a mis-set timeout degrades to the terminal
  dialog. Because the window is now editable from Settings, that ceiling is surfaced in the
  UI too: the field offers the server's 5–1800s and warns above 615.
- **The toggle's file, `.remote-answer.json`, is read once per process**, so hand-editing it while the server runs does nothing until a restart — flip it
  through the pill or `POST /api/remote-answer`, which updates both. It sits at the repo root, or under `DASHBOARD_STATE_DIR` when that is set (the Docker
  image sets it), and never under `~/.claude`, which is read-only in Docker.
- **An `autopilot` run in progress, or a routine step, steps the hook aside** — why, and the deployment order, are in
  [hooks-setup](../workflows/hooks-setup.md#autopilot-runs) and [§Routine runs](../workflows/hooks-setup.md#routine-runs). Here: it exits 0 before the
  `/api/health` probe, so no network call and no pending question; only `running` counts, so the blocker question and the final batched question stay
  answerable from the phone.

## Security posture

These POSTs let a caller steer a live agent, and "Other…" free text reaches the model
verbatim. **An answer is also an approval:** auto mode counts it as the user's own, so whoever passes the write gate can approve a push, a merge or a deletion
that a session asks about. The [write gate](remote-access.md#who-may-write) covers **both** POSTs; the `GET question` route stays open
since it reveals no more than the transcript already does.

The hook reads the token from `~/.claude/hooks/dashboard-token` — `$CLAUDE_CONFIG_DIR/hooks/dashboard-token` when that variable is set, with no
fallback to the default (user-created — a server-generated file would fight the
read-only Docker mount; `chmod 600`). It hands the header to curl through a file descriptor, never on curl's argv, where any local `ps` could read it for the
whole hold (`test/hooks/hooks-token.test.ts`). The hooks swallow a 403, so the server's `rejected write:` line on stderr is the only sign of a missing or wrong
token file.

The browser keeps the token in `localStorage`, in clear and with no expiry, on purpose (#1009): a script that runs in the dashboard's origin can already send
every write from the page itself, so another store or an expiry would not stop it, while a phone would ask for the token again and again.

HTTP + a static token is a tripwire, not real auth.
`REMOTE_ANSWER=false` turns the feature off server-side. Over a tailnet the network
itself is the perimeter, so `ANSWER_TOKEN` can stay empty unless you share the tailnet —
then turn tailnet trust off and use the token; behind a *public* tunnel it is the minimum
(see [remote-access](remote-access.md)).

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
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->
