# Remote messages (the `Reply?` tab)

When a session's turn ends while you are away, the [chat drawer](chat.md) can hold that
turn open for a short window and let you send free text back from your phone — the model
reads it as your next instruction and continues, exactly as if you had typed a follow-up at
the terminal. No reply, and the session just stops, same as it always has.

Mechanically this is [remote-answer](remote-answer.md) with a different hook event: the hook holds the whole turn open rather than one tool call, and *blocks the
stop with your text as the reason* instead of filling in a call's answer. Read that doc first; only the differences are below.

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
model's next messages. The `hookSpecificOutput` shape for `Stop` exists too, but it only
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

`background_tasks`/`session_crons` in flight means the turn is not really "done," so the hook exits 0 before even probing the dashboard: no notify, no hold.

**`stop_hook_active` does not short-circuit the hold**: a phone conversation *is* a sequence of re-fired, blocked stops, so every one of them holds. The flag
rides in the wait body as `stopHookActive`, and only suppresses the push: you're already in the drawer replying.

**⚠️ The CLI caps consecutive blocks at 8** (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`,
env-raisable). Past the cap it force-ends the turn regardless of what the hook returns, so a
phone conversation tops out at 8 replies per stretch. Documented as an accepted limit, not
worked around — and no longer a dead end for dashboard-spawned sessions: once the window is
over (capped out, expired, or dismissed), the drawer offers the
[resume composer](spawn-resume.md#resuming-an-ended-session-resume) instead, which relaunches the
same session with your follow-up.

## The wait contract

`scripts/stop-notify-hook.sh` is shell, so nothing type-checks its side. It posts `MessageWaitRequest` (`shared/types.ts`) to `POST /api/messages/wait`, and
the response is held until the window ends:

| Response | What the hook does |
|---|---|
| 200, `status: "answered"` with a `reason` | prints the block above |
| 200, any other `status` (`timeout`, `superseded`, `dismissed`, `released`) | exits 0 silently, and the session stops |
| non-2xx (404 feature off, 403 write gate, 400 malformed), or no answer | on a turn's first stop, sends the plain `POST /api/notify/event`, so the "finished" push never regresses |

So a server that wants a hold refused quietly answers 200 `dismissed`, never an error.

## The `released` status and the idle sweep

Coming back to the keyboard ends every held turn within ~5s without you touching the drawer: walking away is what opened the window, so walking back should
close it. The policy and its fail directions are the shared ones in [the idle sweep](remote-answer.md#the-idle-sweep-coming-back-to-the-desk).

**Headless holds are exempt from the sweep.** "Back at the keyboard" ends a hold because
you can type the follow-up in the terminal instead — but a [dashboard-spawned](spawn.md)
`claude -p` session has no terminal, so the desk gives you no other channel and releasing
its window would orphan the session mid-conversation. The hook skips its at-desk gate for the
same reason, so the window *opens* at the desk too, and sends `headless: true`. Everything else still ends a headless hold, the remote-answer toggle included.

⚠️ **A missing TTY is not the same thing as a missing place to type.** The desktop app runs the CLI with no pty and still puts a composer in front of you. Read
as headless, every desktop turn parked on the dashboard whatever your idle time said, and the sweep had no way to let go of it. So `no_dialog`
(`scripts/hook-common.sh`) qualifies the TTY verdict by `CLAUDE_CODE_ENTRYPOINT`, against a list that holds only values measured to be interactive. A new
interactive front end with no pty belongs on that list.

**Markers that decide a hold.** Each is an environment variable the launching program sets on its child:

| Marker | Set by | The Stop hook |
|---|---|---|
| `BM_ORCH_RUN` | a backlog-manager orchestrator run | pushes "finished", no hold: the run is blocking on the exit, and nobody is going to reply |
| `CLAUDE_DASHBOARD_ONESHOT` | a [*Close when done*](spawn-options.md#close-when-done-oneshot) launch, the Git Sync button | the same |
| `CLAUDE_DASHBOARD_HANDOVER=<session id>` | a [desktop launch](spawn-resume.md#launching-in-the-desktop-app)'s first turn | overrides the one-shot: holds like a desktop turn, `headless: false` |
| `CLAUDE_DASHBOARD_REFRESH` | the [token-renewal turn](usage-limits.md) | no hold, no push |
| `CLAUDE_DASHBOARD_ROUTINE=<job>` | the [routine wrapper](routine-runs.md#the-wrapper) | no hold, no push |

**A headless hold opens only for a session this server spawned (#781).** Every marker above names one caller, and every new tool that runs `claude -p`
(audit-manager's `/improve` rounds were the fourth) held for the full `answerSecs` at every Stop until someone added its marker. An env var cannot carry
"the dashboard started me": children inherit it, so it leaks to every `claude -p` a dashboard child starts. The server can tell instead, through
`ownsLiveChild(sessionId)`: a `headless: true` wait that fails it gets the plain "finished" push and `dismissed` in one round trip. A terminal-backed wait is
unchanged, whoever started it. Trade-off: after a dashboard restart the handles are gone, so a still-running dashboard child stops normally at its next Stop
instead of holding; Resume from the drawer still works.

## Invariants

- **The wrapper's wording is frozen by the transcripts already on disk.** The CLI records your reply as an `isMeta` record, and
  `server/lib/remote-message-prose.ts` recovers your text by matching the exact prose around it, so a changed word makes every past follow-up vanish from the
  drawer. A change to it is a compatibility decision, not a copy edit; `test/chat/remote-message-prose.test.ts` pins the exact bytes.
- **An `autopilot` run in progress does not hold.** The first stop, which autopilot's own guard blocks, exits silently; the second, which ends the turn, still
  pushes, because a run that dies mid-way must reach the phone. The state file and the deployment order are in
  [hooks-setup](../workflows/hooks-setup.md#autopilot-runs).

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

`pnpm hooks:install` does it for you ([hooks-setup](../workflows/hooks-setup.md)); by hand:

```bash
ln -s "$PWD/scripts/stop-notify-hook.sh" ~/.claude/hooks/stop-notify.sh
```

and the `Stop` entry in `~/.claude/settings.json` needs a `timeout`:

```json
{ "type": "command", "command": "bash \"$HOME/.claude/hooks/stop-notify.sh\"", "timeout": 630 }
```

The hook can hold for up to the answer window (600s by default), and the CLI
kills a hook at its configured `timeout`, so `630` (window + margin) is required, same
number and same reasoning as the ask/plan hooks. Miss it and a held turn dies mid-wait: the
session stops early, exactly as if the gates had failed, and a Send that lands after that
finds nothing (404 → the panel shows "gone"). Degrades, never wedges.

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
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
