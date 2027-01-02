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
Getting this wrong fails silently: the hook's output is ignored and the card just appears.

`scripts/plan-remote-hook.sh` is shell, so nothing type-checks its side. It posts `HookWaitRequest` (`shared/types.ts`) to `POST /api/plans/wait` and prints the
deny above only for a 200 with `status: "rejected"` and a `reason`. Every other status, a non-2xx and a dead server all exit 0, and the plan card appears.

An `autopilot` run in progress steps the hook aside, except in plan mode, where the approval card should still reach the phone
([hooks-setup](../workflows/hooks-setup.md#autopilot-runs)).

## The away-mode alternative: skip plan mode entirely

Reject-only is a ceiling on *plan cards*, not on remote-approving work. `AskUserQuestion`
**is** answerable from the phone — so a plan presented as a question ("proceed / revise…")
instead of an `ExitPlanMode` call is fully steerable remotely. The CLI's tool prompt tells
the model not to use `AskUserQuestion` for plan approval, which is right at the desk and
wrong when you're away.

`scripts/remote-decision-hook.sh` flips that default exactly when it's wrong. On every user prompt it checks three conditions and otherwise stays silent:

1. `permission_mode` (on every hook's stdin) is auto-ish — default set
   `auto bypassPermissions dontAsk`, override with `CLAUDE_DASHBOARD_DECISION_MODES`;
2. `GET /api/health` reports `remoteAnswer: true` — the same field, and so the same
   env-switch-AND-toggle, that gates `ask-remote-hook.sh`;
3. if that same probe reports `tokenRequired: true`, `~/.claude/hooks/dashboard-token`
   exists (`$CLAUDE_CONFIG_DIR/hooks/dashboard-token` when that variable is set).

Condition 3 exists because `/api/health` is untokened: the banner once promised remote answering for twelve hours in which every write came back 403. With the
token file missing the hook prints a short notice naming the file instead. `tokenRequired` means *this caller* would need the token, so a hook on loopback
never trips it; one that reaches a dashboard in Docker counts as LAN and can.

When all hold it injects six rules; the text is the heredoc at the end of the script, and the script's header says why rules 1, 5 and 6 exist. Rule 1, put each
decision that is the user's through `AskUserQuestion`, is conditional on the tool being available **and** carries a named fallback. Both halves are load-bearing:
a headless `claude -p` started outside the dashboard matches the gates and has no such tool, and without the fallback it resolved the contradiction by deciding
silently.

Approving work this way in auto mode grants nothing new — the session already edits and
runs without asking; the POST only picks *which* pre-authorized path it takes. The
perimeter question is the same one `remote-answer.md` documents (a trusted tailnet fine,
LAN and public tunnel need `ANSWER_TOKEN`). It is an **instruction, not a gate**: the model follows it
like any context, and the hard gates (the plan card, permission dialogs) sit exactly where
they did.

### Once per session

The banner is ~2 KB and every copy stays in the transcript, so printing it on every prompt cost a 15-prompt session ~10k tokens of identical text
(context-floor audit, 2026-11-13). The hook keeps a per-session marker, `~/.claude/hooks/.remote-decision/<session_id>` (`$CLAUDE_CONFIG_DIR/hooks/` when that
variable is set), holding what the model was last told, and prints only when that changes. Compaction, resume and `/clear` can drop the earlier copy, so the hook
is registered on `SessionStart` too and prints again there. A marker that cannot be read or written reads as "never told": the full banner, never nothing.

## Install

`pnpm hooks:install` covers this hook and the other seven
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
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
