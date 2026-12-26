# Remote plan verdicts (the `Plan?` tab)

When a session calls `ExitPlanMode`, the [chat drawer](chat.md) can render the proposed
plan and let you **send it back with feedback** from your phone. The model reads the
feedback, revises, and proposes again — all without you at the desk.

Mechanically this is [remote-answer](remote-answer.md) with a different payload: a hook
holds the tool call open, the browser resolves it, the hook denies with a reason. Read
that doc first; only the differences are below.

## ⚠️ You cannot approve a plan from here

Not a policy choice, not a missing feature — the CLI refuses it. `ExitPlanMode` declares
`requiresUserInteraction()`, and the hook-decision path drops a plain `allow` for any such
tool:

```js
if (g.behavior === "allow") {
  let y = g.updatedInput ?? f ?? t;
  if (!g.updatedInput && e.requiresUserInteraction?.()) return null;   // allow discarded
```

The engine states the rule outright in its control-protocol schema: `requires_user_interaction`
is "True when one-tap Approve/Deny must not be offered: the tool's approval card IS the
user-interaction surface". So approval stays on the card, and this subsystem is
**reject-only** by construction.

There is an `updatedInput` branch that skips the guard. Do not route an approval through
it — the guard is the point, and a smuggled approval would break the moment upstream
tightens it. If a native remote-approval path ever lands, that is the moment to revisit.

## Why `PermissionRequest`, not `PreToolUse`

`PermissionRequest` (matcher = tool name) fires **only when a permission decision is
actually needed**. `PreToolUse` fires on every call and cannot tell a prompting call from
an auto-approved one — so it would hold plans that were never going to prompt. Its output
shape differs too:

```json
{ "hookSpecificOutput": { "hookEventName": "PermissionRequest",
                          "decision": { "behavior": "deny", "message": "…" } } }
```

Note `decision: {behavior}` — **not** `PreToolUse`'s flat `permissionDecision` string.
Getting this wrong fails silently: the hook's output is ignored and the card just appears. `test/hooks/hook-decisions.test.ts` pins this shape, the `rejected` status it is printed
for, and the hook's unreadable-idle-is-at-desk rule.

## The pieces

| Piece | What it does |
|---|---|
| `scripts/plan-remote-hook.sh` | `PermissionRequest[ExitPlanMode]` hook. Same three gates as `ask-remote-hook.sh`, plus its own `tool_name` re-check (a matcher is config; never trust it alone). Its POST body also carries `permissionMode`, unused here and read only by the [push notifier](push-notify.md)'s auto-mode layer |
| `POST /api/plans/wait` | `servePlanWait` — held open until a verdict, deadline, or supersede |
| `GET /api/sessions/:id/plan` | `serveSessionPlan` — what the browser polls, at the configured refresh rate (`usePendingPlan` reads `refreshMs` from `useSettings` through `usePendingReply`, the poll all three reply hooks share) |
| `POST /api/sessions/:id/plan-answer` | `serveSessionPlanAnswer` — `{planId, verdict: 'reject', feedback}` or `{planId, verdict: 'dismiss'}`. Behind the remote-answer switch and the write gate (a session write path) |
| `server/lib/plans.ts` | RAM-only store; same state machine as `pending.ts` with an injected `resolve` |
| `scan.ts` `ScanOptions.planIds` | sets `Session.remotePlan` and forces `status: 'question'` |
| chat button + `PlanPanel` | the row's chat button labelled `Plan?` and the pinned drawer panel |

## Why a separate store from `pending.ts`

Same state machine, different payload and different verdicts — a question resolves to
structured picks, a plan resolves to prose or nothing. Merging them would mean a
discriminated union threaded through every function of a module whose whole value is that
it is small and exhaustively tested. They stay parallel instead, and the one place they
join is the toggle: `POST /api/remote-answer` off calls **every** store's `dismissAll()` —
`dismissAll() + dismissAllPlans() + dismissAllMessages()`, once
[remote-message](remote-message.md) added a third — because a held plan is exactly as
remote as a held question.

## Invariants

- **Feedback is required for a reject.** A bare "no" gives the model nothing to revise
  against, and it is better said on the card. `answer()` returns `malformed` without it.
- **`accept` is not a verdict.** The store rejects it rather than silently mapping it to
  something else — see the guard above.
- **Supersede is the revise loop.** A rejected plan comes straight back as a new
  `ExitPlanMode` call; `register` supersedes the old entry and the panel resets on the new
  `planId`.
- **A cut plan says so.** `sanitizePlan` keeps the first 20,000 characters (`PLAN_CAP`) of the trimmed plan and reports the cut; `GET /plan` then carries
  `truncated: true` (absent for a whole plan), and `PlanPanel` shows, under the plan box, folded or open, "This plan is cut at 20,000 characters. The rest
  is on the plan card in the terminal." — with `read more` on the fold in place of `read all`. The text a store holds for the panel is cut only by
  `wait-store.ts`'s `cutText`, which says whether anything was lost; `test/guards/held-text-cuts.test.ts` fails on any other cut it does not list with a
  reason.
- **Route matching:** `/plan` and `/plan-answer` are `$`-anchored on the pathname in `index.ts`, like the `:id` detail route and the chat and
  question routes.
- **A verdict on the terminal card releases the hold.** The approval card renders
  *concurrently* with the hook, and when it wins the CLI abandons the hook without killing
  it — `curl` stays connected, so nothing closes the socket and no verdict arrives. Without
  a sweep the entry would hold its full deadline while the dashboard kept offering a
  send-back the model will never see. `plans.ts`'s `sweepDecided(movedOn)` — driven from
  `lib/scan-snapshot.ts`'s `sweepTerminalDecisions` off the scan tick, only while holds exist — settles it
  as `dismissed` once `lastMessageMs` shows the transcript has grown past its `askedAt`.
  Identical to the question store's sweep (see
  [remote-answer](remote-answer.md#state-machine) for why that test uses `lastMessageTs`).
- **Every settlement but `rejected` is a handoff to the terminal.** `rejected` is this
  store's "acted on remotely"; `dismissed`, `released`, a timeout and a supersede all give
  the plan back to its card, which then reports itself as a permission event. So `settle()`
  records `permissions.ts`'s `noteTerminalHandoff(sessionId)` for those — the same handoff
  the question store records — and the push layer reads it to avoid buzzing about a dialog
  the dashboard handed over itself.
- **So does coming back to the keyboard.** The same 5s reaper releases held plans and questions — one interval for all three stores, in
  `lib/wait-store.ts` — over the same shared `lib/idle.ts` `backAtDesk()` policy, settling held
  plans as `released` so the plan card appears within ~5s of your first keystroke. Read
  [the idle sweep](remote-answer.md#the-idle-sweep-coming-back-to-the-desk) for the
  reasoning and the fail directions. Plans have no headless exemption: a session the dashboard started has no plan tools
  ([spawn-options](spawn-options.md#the-question-tool)). Before this,
  a plan raised while you were away stayed parked for its whole `answerSecs` window and
  **decide on the card** was the only way out.
- **The plan text is also on disk**, unlike a permission dialog. So even with no hook
  installed, a trailing `ExitPlanMode` tool_use turns the row blue via
  `transcript.ts`'s `WAIT_TOOLS` — the hook only adds the panel and the lead time.
- **An `autopilot` run in progress steps the hook aside.** `plan-remote-hook.sh` exits 0 silently, ahead of the `/api/health` probe, when
  `~/.claude/autopilot/<session_id>.json` (written by the `autopilot` CLI) has `status` `running`; every other status, a missing file and a malformed one keep
  today's behaviour, and the hook never writes the file. This is belt-and-braces only: the hook runs on `PermissionRequest`, which never fires for a call a
  `PreToolUse` hook already denied, but it is kept in step with `ask-remote-hook.sh` and `stop-notify-hook.sh` so that all three parallel hooks agree about a
  run that must not ask. In plan mode (stdin `permission_mode` is `plan`) it does not opt out: the autopilot gate lets `ExitPlanMode` through, so the approval
  card still reaches the phone. A `session_id` outside `[A-Za-z0-9-]` skips the check. Deployment order: on each machine the dashboard checkout must be pulled
  together with the autopilot CLI (`sync.sh pull`), or a `running` run still idles on every denied question.
- **A routine step steps both hooks aside.** `plan-remote-hook.sh` and `remote-decision-hook.sh` exit 0 right after their `CLAUDECODE` check when
  `CLAUDE_DASHBOARD_ROUTINE` (or the pre-rename `CLAUDE_DASHBOARD_SCHEDULE`) is set: the [routine wrapper](routine-runs.md#the-wrapper) stamps it on an
  unattended child, so no plan is held and no away-mode instruction is injected (`test/hooks/hooks-routine-marker.test.ts`).

## The away-mode alternative: skip plan mode entirely

Reject-only is a ceiling on *plan cards*, not on remote-approving work. `AskUserQuestion`
**is** answerable from the phone — so a plan presented as a question ("proceed / revise…")
instead of an `ExitPlanMode` call is fully steerable remotely. The CLI's tool prompt tells
the model not to use `AskUserQuestion` for plan approval, which is right at the desk and
wrong when you're away.

`scripts/remote-decision-hook.sh` (a `UserPromptSubmit` hook, plus a `SessionStart` one — see
[once per session](#once-per-session)) flips that default exactly when it's wrong. On every
user prompt it checks three conditions and otherwise stays silent:

1. `permission_mode` (on every hook's stdin) is auto-ish — default set
   `auto bypassPermissions dontAsk`, override with `CLAUDE_DASHBOARD_DECISION_MODES`;
2. `GET /api/health` reports `remoteAnswer: true` — the same field, and so the same
   env-switch-AND-toggle, that gates `ask-remote-hook.sh`;
3. if that same probe reports `tokenRequired: true`, `~/.claude/hooks/dashboard-token`
   exists (`$CLAUDE_CONFIG_DIR/hooks/dashboard-token` when that variable is set).

Condition 3 exists because the banner was once the only visible signal and it was wrong.
`/api/health` is untokened, so it answers cheerfully while every *write* — the ask, plan
and stop POSTs the banner is a promise about — comes back 403 and is swallowed by
`curl -sf`. A session was told remote answering was armed for twelve hours in which no
question ever reached a phone (backlog bug-6). With the token file missing the hook now
prints a one-line notice naming the file and pointing at `pnpm hooks:install`, instead of
the banner. `tokenRequired` means *this caller* would need the token (`writeAccess ===
'token'`), so a hook on loopback, which is always trusted, never trips it. An older server
sends no `tokenRequired`, which reads as `false` and keeps the old behaviour rather than
warning wrongly. `test/hooks/hooks-token.test.ts` pins all three readings against the real script.

When all hold it injects an instruction, once per session: put each decision that is the user's through
`AskUserQuestion` (including skill-driven asks like the brainstorming skill's mode pick),
never end a turn on a prose question, don't enter plan mode — summarize the plan and ask
proceed/revise instead — and prefer already-allowed tools, since a permission dialog would
park the session. The rule changes how the session asks, not whether: a skill or task that says to proceed on stated
assumptions still does, rather than stopping to ask.
Two more rules follow. Starting a new session (`start_session`) needs the user's own typed words in chat: an
`AskUserQuestion` answer does not count, so when the user picks "start it" there the model asks once for the request to be typed and does not retry. And
to get the user's attention it ends the turn, so the Stop hook pushes, rather than calling `PushNotification`, which rides on Claude's Remote Control
and never reaches the phone (see [push-notify](push-notify.md#answering-is-it-working)).
The sixth is about approval: a [reply sent after the turn ended](remote-message.md) reaches the session as hook output, which auto mode does not count as the
user's word, so for a push, a PR, a merge or a deletion the session confirms with one question naming the exact action. It does the same once after an auto-mode
block, and stops if the action is blocked again.

That first rule is now explicitly conditional on the tool being available, **and** carries
a named fallback. Neither gate implies `AskUserQuestion` is in the session's tool list — a
headless `claude -p` started outside the dashboard matches both and has no such tool, so the old unconditional wording
handed those sessions a contradiction (route every decision through a tool you don't have,
and never end a turn on a prose question) and they resolved it by deciding silently and
saying so. The instruction now says: while the tool is unavailable the rule does not apply
— follow whatever the running skill says to do without a channel, and if it says nothing,
ask in prose rather than deciding silently. The fallback clause is as load-bearing as the
condition, because a session left with no instruction at all is the state that produced the
silent deciding.

### Once per session

The banner is ~2 KB and every copy stays in the transcript, so printing it on every prompt cost a 15-prompt session ~10k tokens of identical text
(context-floor audit, 2026-11-13). The hook keeps a per-session marker, `~/.claude/hooks/.remote-decision/<session_id>` (`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set), holding what the model was last
told — `ARMED`, `NOTARMED` or `OFF`, plus the permission mode — and prints only when that changes:

| Situation | Prints |
|---|---|
| First prompt with all three conditions true | the full banner |
| Later prompts, same state (a switch between two auto-ish modes included) | nothing |
| Armed → off: toggle off, health probe failing, or a non-auto mode | one `REMOTE DECISION MODE is OFF` line, so the earlier banner stops steering |
| Off → armed again | the full banner |
| `SessionStart` with source `compact`, `resume` or `clear` | whatever the current state calls for, even if unchanged |
| Token required but missing | the NOT armed notice, also once |

There is no per-prompt "still active" one-liner: the full copy is already in context, the one way it leaves is compaction, which the `SessionStart` entry
covers, and a reminder per prompt would rebuild the cost this removes. `SessionStart` may arrive without `permission_mode`, so it falls back to the mode
the marker recorded. A session that is never armed writes no marker. Markers untouched for 7 days are pruned whenever one is written. A marker that cannot
be read, parsed or written reads as "never told", so the full banner prints — the old behaviour, never nothing; a `session_id` outside `[A-Za-z0-9_-]` is
never used as a path and gets the same treatment. `test/hooks/remote-decision-once.test.ts` pins every row.

Approving work this way in auto mode grants nothing new — the session already edits and
runs without asking; the POST only picks *which* pre-authorized path it takes. The
perimeter question is the same one `remote-answer.md` documents (a trusted tailnet fine,
LAN and public tunnel need `ANSWER_TOKEN`). It is an **instruction, not a gate**: the model follows it
like any context, and the hard gates (the plan card, permission dialogs) sit exactly where
they did.

`PlanPanel` minimises to a one-line stub through the same shared chrome the question panel
uses (`PanelHead` / `MinimisedPanel`, text from `lib/panelCollapse.ts`) — see
[chat-panels](chat-panels.md#the-pinned-panels-own-shapes). Per-panel state, reset on a new `planId`, never
persisted: a re-proposed plan always arrives expanded.

Feedback typed for a plan that goes away unsent (decided on the card, expired, revised, or refused with 404 or 409) moves to a note above the panel with
**copy** and **discard**, the question panel's `UnsentNote` ([remote-answer](remote-answer.md)). The revised plan's own box starts empty (#889).

## Install

`pnpm hooks:install` covers this hook and the other six
([hooks-setup](../workflows/hooks-setup.md)); by hand it is:

```bash
ln -s "$PWD/scripts/plan-remote-hook.sh" ~/.claude/hooks/plan-remote.sh
```

then add to `~/.claude/settings.json` under a `PermissionRequest` matcher `ExitPlanMode`:

```json
{ "type": "command", "command": "bash \"$HOME/.claude/hooks/plan-remote.sh\"", "timeout": 630 }
```

The `timeout` must exceed the wait window (Settings → **Answer window**, or
`CLAUDE_DASHBOARD_ANSWER_TIMEOUT`; default 600s) or the CLI kills the hook first — same rule,
same failure mode, and the same one setting as
[remote-answer-setup](../workflows/remote-answer-setup.md).

<!-- docs-sync:
  sources:
    - server/lib/plans.ts
    - server/lib/wait-store.ts
    - server/api.ts
    - server/index.ts
    - server/lib/scan.ts
    - scripts/plan-remote-hook.sh
    - scripts/remote-decision-hook.sh
    - client/src/components/PlanPanel.tsx
    - client/src/hooks/usePendingPlan.ts
    - client/src/lib/holds.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
