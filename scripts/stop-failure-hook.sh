#!/bin/bash
# stop-failure-hook.sh — StopFailure hook: push "Turn failed — <kind>" when an API error (rate limit, overload, auth, billing, a 5xx) ends a turn
# (docs/subsystems/push-notify.md). The CLI fires StopFailure INSTEAD of Stop then, so without this hook such a turn sends no push at all and the phone
# cannot tell a dead session from a working one.
#
# Fire-and-forget: the CLI ignores this hook's output and exit code, so there is no hold, no health probe and no autopilot check — the autopilot Stop
# guard cannot block a StopFailure, so the run really ended. Only the `error` enum is sent; `last_assistant_message` and `error_details` carry the CLI's
# error text (the API host included) and are never read.
#
# Install:
#   ln -s "$PWD/scripts/stop-failure-hook.sh" ~/.claude/hooks/stop-failure.sh
# then in ~/.claude/settings.json under StopFailure:
#   { "type": "command", "command": "bash \"$HOME/.claude/hooks/stop-failure.sh\"", "timeout": 10 }
#
# Requires: curl, jq.

INPUT=$(cat)

# Only inside Claude Code (mirrors the other hooks in ~/.claude/settings.json).
[ "$CLAUDECODE" = "1" ] || exit 0
command -v jq > /dev/null 2>&1 || exit 0

# The token-renewal turn: nobody started it and nobody waits on it (#178).
[ -n "$CLAUDE_DASHBOARD_REFRESH" ] && exit 0

# A routine step's failure is already the routine's own failure push (plugin/lib/run-routine.mjs marks an is_error step failed).
[ -n "$CLAUDE_DASHBOARD_ROUTINE$CLAUDE_DASHBOARD_SCHEDULE" ] && exit 0

# The shared preamble (DASH, TOKEN_FILE, dash_curl), found beside this script's real path the way stop-notify-hook.sh finds it.
HOOK_SELF="$0"
if [ -L "$HOOK_SELF" ]; then
  HOOK_LINK="$(readlink "$HOOK_SELF")"
  case "$HOOK_LINK" in /*) HOOK_SELF="$HOOK_LINK" ;; *) HOOK_SELF="$(dirname "$HOOK_SELF")/$HOOK_LINK" ;; esac
fi
[ -r "$(dirname "$HOOK_SELF")/hook-common.sh" ] || exit 0
. "$(dirname "$HOOK_SELF")/hook-common.sh" || exit 0

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty')
[ -n "$SESSION_ID" ] || exit 0

# Only [a-z_] survives, capped at the route's 64: the server maps the enum to a fixed phrase and never echoes it, and this keeps anything else off the wire.
FAILURE=$(printf '%s' "$INPUT" | jq -r '.error // "unknown" | tostring' | tr -cd 'a-z_' | cut -c1-64)
[ -n "$FAILURE" ] || FAILURE=unknown

BODY=$(jq -cn --arg sid "$SESSION_ID" --arg f "$FAILURE" '{sessionId: $sid, event: "stop", failure: $f}') || exit 0
dash_curl -sf -m 2 -X POST -H 'Content-Type: application/json' -d "$BODY" "$DASH/api/notify/event" > /dev/null 2>&1 || true
exit 0
