#!/bin/bash
# stop-notify-hook.sh — Stop hook: report a finished turn, and, when you are
# away, hold the turn open so a follow-up typed in the dashboard can continue
# the model (docs/subsystems/remote-message.md).
#
# Two paths out of every run (the token-renewal turn, CLAUDE_DASHBOARD_REFRESH, takes neither — see below):
#   at the desk / feature off → POST /api/notify/event (the old fire-and-forget
#     push trigger) and exit 0 — byte-for-byte the pre-feature behaviour;
#     ("at the desk" is skipped for headless sessions — see HEADLESS below:
#     a dashboard-spawned `claude -p` has no terminal, so the desk gives you
#     no other way to reply and the hold must open regardless of idle; the
#     server declines a headless hold for a session it did not spawn, #781);
#   away + remote answers on  → POST /api/messages/wait, held. A reply becomes
#     {"decision":"block","reason":…} on stdout — the ONLY output shape the CLI
#     accepts for a Stop block (verified against 2.1.233; reason is fed to the
#     model). ANY other outcome exits 0 and the session stops normally.
#
# The CLI caps consecutive Stop blocks at 8 (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP),
# then force-ends the turn — so a phone conversation is at most 8 replies per
# stretch. stop_hook_active no longer short-circuits: mid-conversation stops
# must re-hold (that IS the chat loop); it rides in the POST body instead so the
# server skips the push you would not want mid-chat.
#
# Install:
#   ln -s "$PWD/scripts/stop-notify-hook.sh" ~/.claude/hooks/stop-notify.sh
# then in ~/.claude/settings.json under Stop:
#   { "type": "command", "command": "bash \"$HOME/.claude/hooks/stop-notify.sh\"",
#     "timeout": 630 }
# The timeout MUST exceed the wait window (Settings → Answer window, 600s default) or
# the CLI kills the hook mid-hold — which only degrades to a normal stop.
#
# Requires: curl, jq.

INPUT=$(cat)

# Only inside Claude Code (mirrors the other hooks in ~/.claude/settings.json).
[ "$CLAUDECODE" = "1" ] || exit 0
command -v jq > /dev/null 2>&1 || exit 0

# The dashboard's own token-renewal turn (`claude -p ok` in ~/.claude/dashboard-refresh, server/lib/token-refresh.ts) stamps this on its child. Nobody started
# that turn and nobody will reply to it, so it gets nothing: no hold and no push — unlike BM_ORCH_RUN and CLAUDE_DASHBOARD_ONESHOT below, which still push
# "finished" because a person is waiting on that work. Without it every renewal, about every 8h, pushed "finished — reply window open" (#178).
[ -n "$CLAUDE_DASHBOARD_REFRESH" ] && exit 0

# A routine step is never held for the answer window and never pushes "finished"; the routine's own failure push is the only one (plugin/lib/run-routine.mjs).
# `CLAUDE_DASHBOARD_SCHEDULE` is the same marker as stamped by a wrapper installed before Schedules became Routines.
[ -n "$CLAUDE_DASHBOARD_ROUTINE$CLAUDE_DASHBOARD_SCHEDULE" ] && exit 0

# The shared preamble (DASH, TOKEN_FILE, dash_curl, autopilot_running) sits beside this script's real path. The installer links ~/.claude/hooks/<name>.sh
# to it with an absolute source, so one readlink (no -f: not every macOS has it) finds the scripts dir; run directly, $0 is already there. A checkout
# that predates the file exits 0 — the same fail-open as a missing hook.
HOOK_SELF="$0"
if [ -L "$HOOK_SELF" ]; then
  HOOK_LINK="$(readlink "$HOOK_SELF")"
  case "$HOOK_LINK" in /*) HOOK_SELF="$HOOK_LINK" ;; *) HOOK_SELF="$(dirname "$HOOK_SELF")/$HOOK_LINK" ;; esac
fi
[ -r "$(dirname "$HOOK_SELF")/hook-common.sh" ] || exit 0
. "$(dirname "$HOOK_SELF")/hook-common.sh" || exit 0

SHA=$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false')

# Count in-flight background work. Missing keys -> [] -> 0 (safe fallback).
# Only the hook payload carries this, which is why the guard stays here.
bg=$(printf '%s' "$INPUT" | jq '((.background_tasks // []) | length) + ((.session_crons // []) | length)' 2>/dev/null || echo 0)
[ "${bg:-0}" -gt 0 ] 2>/dev/null && exit 0

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty')
[ -n "$SESSION_ID" ] || exit 0

# Autopilot opt-out (hook-common.sh). `--blocked-unasked`: a blocked run whose one question is already asked counts as running here,
# because the CLI's Stop guard blocks in that state too.

# `running`: the turn autopilot's guard blocks (stop_hook_active exactly false) exits silently — no hold, no "finished" push. A MISSING flag is not false: the
# guard does not block then, so the turn ends here and must reach the phone like any other stop (SHA above defaults it to false, so it just falls through).
# The second Stop (stop_hook_active true) is the one that ends the turn, so it is treated as a FIRST stop: SHA=false makes both notify_fallback and the hold
# body (`stopHookActive`) behave as on a first stop, because the server only pushes when that field is not true. A run that dies mid-way must still reach
# the phone.
if autopilot_running "$SESSION_ID" --blocked-unasked; then
  RAW_SHA=$(printf '%s' "$INPUT" | jq -r '.stop_hook_active | tostring')
  [ "$RAW_SHA" = "false" ] && exit 0
  SHA=false
fi
PERM_MODE=$(printf '%s' "$INPUT" | jq -r '.permission_mode // empty')

# Headless detection. This hook inherits the `claude` process's controlling
# terminal: a dashboard-spawned `claude -p` runs detached with none, so
# `ps -o tty=` prints `??` (macOS; `?` on Linux), while a terminal session
# prints its tty name. Verified both ways against this host's `ps`. Unreadable
# output fails to "terminal" — never exempt a session on a guess; the worst
# case is today's behaviour (the desk gate closes the window).
TTY_NAME=$(ps -o tty= -p $$ 2>/dev/null | tr -d '[:space:]')
HEADLESS=false
case "$TTY_NAME" in '??'|'?') HEADLESS=true ;; esac

# ...but a missing TTY is not the same thing as a missing place to type. The
# desktop app runs the CLI with no pty (measured: `ps -o tty=` prints `??`,
# CLAUDE_CODE_ENTRYPOINT=claude-desktop, CLI 2.1.237) and still puts a composer
# in front of you — so on the TTY test alone every desktop turn parks on the
# dashboard, ignores your idle time, and is then skipped by the idle sweep,
# which exempts headless holds by design. The entrypoint separates the two
# cases: `sdk-cli` is what a dashboard-spawned `-p` child stamps (scan.ts:77;
# spawn.ts deletes the inherited value so it cannot stamp anything else but its
# own `claude-agents-dashboard` under SPAWN_OWN_ENTRYPOINT), while
# an interactive front-end names itself. Only values measured to be interactive
# are listed, so an unfamiliar entrypoint leaves the TTY verdict standing and a
# new headless front-end still fails closed.
case "$CLAUDE_CODE_ENTRYPOINT" in claude-desktop) HEADLESS=false ;; esac

# A desktop launch's first turn runs as a dashboard `claude -p` child (no TTY), then moves to the desktop app once it ends. The dashboard stamps
# CLAUDE_DASHBOARD_HANDOVER=<its session id> on it (spawn.ts spawnEnv). It is treated like a desktop turn, not a headless one: at the desk there is no
# hold, so the hand-over fires within seconds; away, the turn holds for a phone reply, and the idle sweep releases it when you come back, which a headless
# hold is exempt from. The hand-over waits while the hold is open (server/lib/handover.ts). Only the id match counts: a `claude -p` the session starts
# inherits the variable, and must not be held on it.
HANDOVER=false
[ -n "$CLAUDE_DASHBOARD_HANDOVER" ] && [ "$CLAUDE_DASHBOARD_HANDOVER" = "$SESSION_ID" ] && HANDOVER=true
[ "$HANDOVER" = "true" ] && HEADLESS=false

# The pre-feature behaviour: tell the dashboard a turn finished (it decides
# whether that is worth a push) and end the turn. Mid-conversation stops
# (SHA=true) skip it — the old script exited before notifying there too.
notify_fallback() {
  [ "$SHA" = "true" ] && exit 0
  BODY=$(jq -cn --arg sid "$SESSION_ID" --arg pm "$PERM_MODE" \
    '{sessionId: $sid, event: "stop", permissionMode: $pm}') || exit 0
  dash_curl -sf -m 1 -X POST -H 'Content-Type: application/json' \
    -d "$BODY" "$DASH/api/notify/event" > /dev/null 2>&1 || true
  exit 0
}

# Reachability probe, hard 1s cap. Dashboard down → nothing to notify or hold.
HEALTH=$(curl -sf -m 1 "$DASH/api/health" 2>/dev/null) || exit 0
[ "$(printf '%s' "$HEALTH" | jq -r '.remoteAnswer // false')" = "true" ] || notify_fallback

# A session an orchestrator run owns never holds. The marker is an env var the
# run sets on the process it spawns (`BM_ORCH_RUN=<runId>`, backlog-manager
# bug-20), and it is the one thing that separates these sessions from every
# other headless one — which is exactly the distinction this hook could not
# previously draw, because everything it inspects (tty, entrypoint) describes
# the FRONT END and run-ownership is a property of the CALLER.
#
# Two reasons to skip, and either alone would be enough. Nobody is going to
# reply: the run spawned this process to work one item unattended and is
# blocking on its exit, so the hold is a pure tax — up to the answer window (600s by
# default) per item, on top of a `watch` budget of 540s that then needs a whole
# extra round-trip to catch an exit that had already happened. And the session
# must not act on a reply even if one came: backlog-manager bug-18 makes
# "never treat the user as your escalation channel" a hard limit for a
# dispatched session, so waiting ten minutes to receive an instruction it is
# required to ignore is waste twice over.
#
# `notify_fallback`, deliberately, not a bare `exit 0`: the "this finished"
# push is still worth sending, and that function is the existing path that
# sends it. Placed after the remoteAnswer gate so a session that would not have
# held anyway takes the same route it always did.
#
# The headless rule as a whole lives on the server (#781): `serveMessageWait`
# declines a `headless: true` hold for any session `spawn.ts` does not hold a
# live child for, and pushes "finished" itself. A `claude -p` typed in a
# terminal has that terminal as its tty, so it is not headless here at all;
# only a program-launched detached process is, and only the dashboard's own
# children can be answered. This marker, and the one-shot one below, stay as
# early exits so their callers skip the hold round trip.
if [ -n "$BM_ORCH_RUN" ]; then
  notify_fallback
fi

# A one-shot launch never holds either. The dashboard sets this on a child it
# spawns with `oneShot` (the Git Sync button, or the spawn form's "Close when
# done"; spawn.ts deletes any inherited value first). A separate marker from
# BM_ORCH_RUN because the owner differs: the person at the launch form, not an
# orchestrator run. Follow-ups go through Resume. The server would decline its
# hold anyway only if it had lost the handle; a live one-shot child is still
# this server's, so the marker is what keeps it from holding.
# The desktop launch is one-shot too, but its first turn is the only place a question asked while you are away can reach you, so the hand-over
# marker above overrides this exit.
if [ -n "$CLAUDE_DASHBOARD_ONESHOT" ] && [ "$HANDOVER" != "true" ]; then
  notify_fallback
fi

# Same three-way resolution as ask-remote-hook.sh: explicit env var wins, then
# the dashboard's Settings (carried on the probe), then the default.
IDLE_MIN_S=$(hook_idle_secs "$HEALTH")

# At the keyboard → no hold (you can just type in the terminal). Unreadable
# idle counts as at-desk — never park a session on a guess. Headless sessions
# skip this gate entirely: there is no terminal to type into, so the dashboard
# window is the only channel whether you are at the desk or not.
if [ "$HEADLESS" != "true" ] && [ "$IDLE_MIN_S" != "0" ] && at_desk "$IDLE_MIN_S"; then
  notify_fallback
fi

TIMEOUT_S=$(hook_answer_secs "$HEALTH")

BODY=$(jq -cn \
  --arg sid "$SESSION_ID" \
  --arg pm "$PERM_MODE" \
  --argjson sha "$SHA" \
  --argjson hl "$HEADLESS" \
  --argjson t "$((TIMEOUT_S * 1000))" \
  '{sessionId: $sid, timeoutMs: $t, permissionMode: $pm, stopHookActive: $sha, headless: $hl}') || notify_fallback

# Register and hold. The server resolves this at the deadline (or the moment
# you touch the keyboard — the idle sweep); curl's cap is only a backstop. A
# non-2xx (feature flipped off mid-flight, restart) falls back to the plain
# notify so the "task finished" push never regresses.
RESP=$(dash_curl -sf -m "$((TIMEOUT_S + 15))" -X POST \
  -H 'Content-Type: application/json' \
  -d "$BODY" "$DASH/api/messages/wait" 2>/dev/null) || notify_fallback

[ "$(printf '%s' "$RESP" | jq -r '.status // empty')" = "answered" ] || exit 0
REASON=$(printf '%s' "$RESP" | jq -r '.reason // empty')
[ -n "$REASON" ] || exit 0

# Block the stop. Top-level decision/reason — the one shape the CLI parses for
# Stop hooks; the reason is composed server-side (messages.ts composeReason).
jq -cn --arg r "$REASON" '{decision: "block", reason: $r}'
exit 0
