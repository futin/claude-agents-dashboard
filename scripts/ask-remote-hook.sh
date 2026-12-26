#!/bin/bash
# ask-remote-hook.sh — PreToolUse[AskUserQuestion] hook for remote answers.
#
# Offers the question to the dashboard and waits. If it is answered there, allow
# the tool call with the picks filled in (`updatedInput.answers`, Claude Code
# 2.1.85+), so the session records a normal answer from the user.
# ANY other outcome exits 0, which lets the normal terminal dialog appear — except
# in a session the dashboard started, which has none: see step 4.
#
# A question can't be live in the terminal AND answerable from the phone (the
# dialog only renders once this hook exits), so three gates decide who gets it:
#   1. REMOTE_ANSWER on the server — is the feature available at all?
#   2. the dashboard toggle        — am I accepting remote answers right now?
#   3. keyboard idle, below        — am I actually away from the desk?
# At the desk, gate 3 falls through instantly, so the terminal dialog behaves
# exactly as it did before this hook existed. A session with no terminal at all is
# offered anyway: the server holds it when it started that session itself.
#
# Install:
#   ln -s "$PWD/scripts/ask-remote-hook.sh" ~/.claude/hooks/ask-remote.sh
# then add to ~/.claude/settings.json under PreToolUse matcher AskUserQuestion:
#   { "type": "command", "command": "bash \"$HOME/.claude/hooks/ask-remote.sh\"",
#     "timeout": 630 }
# The timeout MUST exceed the wait window, or the CLI kills the hook first. The
# window is Settings → "Answer window" (600s default; it warns above 615 for this);
# raising it past ~615s means raising this number too.
#
# Requires: curl, jq. See docs/subsystems/remote-answer.md in the dashboard repo.

INPUT=$(cat)

# Only inside Claude Code (mirrors the other hooks in ~/.claude/settings.json).
[ "$CLAUDECODE" = "1" ] || exit 0
# A routine run (plugin/lib/run-routine.mjs) stamps this on its child: unattended, so no hold, no push, no advice.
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

command -v jq > /dev/null 2>&1 || exit 0

# The session id is parsed ahead of the probe so a `running` autopilot session costs no network call at all.
SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty')
autopilot_running "$SESSION_ID" && exit 0

# 1. Reachability probe, hard 1s cap. Dashboard down, REMOTE_ANSWER=false, or the
#    toggle switched off → fall straight through, no added latency.
HEALTH=$(curl -sf -m 1 "$DASH/api/health" 2>/dev/null) || exit 0
[ "$(printf '%s' "$HEALTH" | jq -r '.remoteAnswer // false')" = "true" ] || exit 0

# Seconds without keyboard/mouse input before you count as away. 0 disables the
# check (always wait — the pre-idle-arbiter behaviour). An explicitly exported
# env var wins; otherwise the dashboard's Settings page owns it, carried on the
# probe above so no extra round trip is needed. Anything non-numeric (old server,
# odd payload) falls back to 60 rather than being trusted blind.
IDLE_MIN_S=$(hook_idle_secs "$HEALTH")

# How long the question then stays answerable in the dashboard before we give up
# and let the terminal dialog appear. Resolved exactly like the idle threshold —
# env var, then the dashboard's Settings page (same probe), then 600. Keep the
# hook's own `timeout` in ~/.claude/settings.json above this + 15, or the CLI
# kills the hook mid-wait (which just degrades to the terminal dialog).
TIMEOUT_S=$(hook_answer_secs "$HEALTH")

# 2. Are you at the keyboard? If so the terminal dialog wins — remote answering
#    only kicks in once you've stepped away. If the idle time can't be read
#    (non-macOS, the reader missing) at_desk assumes you ARE at the desk: never
#    hide the dialog on a guess. With no dialog to hide, the server decides.
[ -n "$SESSION_ID" ] || exit 0
HEADLESS=false
no_dialog "$SESSION_ID" && HEADLESS=true
AT_DESK=false
[ "$IDLE_MIN_S" != "0" ] && at_desk "$IDLE_MIN_S" && AT_DESK=true
[ "$AT_DESK" = "true" ] && [ "$HEADLESS" != "true" ] && exit 0

TOOL_INPUT=$(printf '%s' "$INPUT" | jq -c '.tool_input // empty')
[ -n "$TOOL_INPUT" ] || exit 0

# Carried for the notifier's auto-mode layer (server/lib/notify.ts). Absent on
# older CLIs, which simply never satisfy that layer.
PERM_MODE=$(printf '%s' "$INPUT" | jq -r '.permission_mode // empty')

BODY=$(jq -cn \
  --arg sid "$SESSION_ID" \
  --arg pm "$PERM_MODE" \
  --argjson ti "$TOOL_INPUT" \
  --argjson t "$((TIMEOUT_S * 1000))" \
  --argjson hl "$HEADLESS" \
  --argjson ad "$AT_DESK" \
  '{sessionId: $sid, toolInput: $ti, timeoutMs: $t, permissionMode: $pm, headless: $hl, atDesk: $ad}') || exit 0

deny_with() {
  jq -cn --arg r "$1" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $r
    }
  }'
}

# 3. Register and wait. The server resolves this itself at the deadline, so
#    curl's own cap is only a backstop for a hung server. A non-2xx, a reset
#    (server restarted), or a timeout all mean: use the terminal dialog.
RESP=$(dash_curl -sf -m "$((TIMEOUT_S + 15))" -X POST \
  -H 'Content-Type: application/json' \
  -d "$BODY" "$DASH/api/questions/wait" 2>/dev/null) || exit 0

# 4. Nobody answered. The server sends words for the model only when no dialog can take over (pending.ts unansweredReason).
if [ "$(printf '%s' "$RESP" | jq -r '.status // empty')" != "answered" ]; then
  UNANSWERED=$(printf '%s' "$RESP" | jq -r '.unansweredReason // empty')
  [ -n "$UNANSWERED" ] && deny_with "$UNANSWERED"
  exit 0
fi
REASON=$(printf '%s' "$RESP" | jq -r '.reason // empty')
[ -n "$REASON" ] || exit 0

# 5. Answer the call natively: the original input plus `answers`, question text → pick (several picks comma-joined). Auto mode counts this as the user's
#    answer. A deny carrying the same words reads to it as a declined call, so the push or merge just approved was blocked (0 of 3 against 3 of 3,
#    2026-12-26). The server numbers the questions after dropping malformed ones, so a pick is only paired by index when the counts match and every
#    question text is its own key; anything else prints nothing here and takes the prose below, which names each question itself.
NATIVE=$(printf '%s' "$RESP" | jq -c --argjson ti "$TOOL_INPUT" '
  .answers as $a | $ti.questions as $q
  | select(($a | type) == "array" and ($q | type) == "array" and ($q | length) > 0)
  | select(($a | map(.index) | sort) == [range($q | length)])
  | select(($q | map(.question | strings | select(. != "")) | unique | length) == ($q | length))
  | { hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: ($ti + { answers: ($a | map({ key: $q[.index].question, value: (.selected | join(", ")) }) | from_entries) })
      } }' 2>/dev/null)
if [ -n "$NATIVE" ]; then
  printf '%s\n' "$NATIVE"
  exit 0
fi

# 6. Fallback: the prose, composed server-side (pending.ts composeReason), never here.
deny_with "$REASON"
exit 0
