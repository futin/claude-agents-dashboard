# hook-common.sh — the preamble the six dashboard hooks share. Sourced, never executed, and never linked by install-hooks.sh: each hook finds it beside
# its own real path. kill-guard-hook.sh does not source it on purpose — it is safety-critical and stays self-contained.
#
# Defines DASH, CLAUDE_DIR, TOKEN_FILE, dash_curl, autopilot_running, no_dialog and the at-desk gate (hook_idle_secs, hook_answer_secs, at_desk). The two exits
# every hook starts with (CLAUDECODE, the routine marker) stay literal lines in each hook, because a sourced file that exits is harder to follow than the
# one line it would save.

# The API port, not Vite's: in dev the page is on :5174 but /api lives here.
DASH="${CLAUDE_DASHBOARD_URL:-http://127.0.0.1:4173}"
# The Claude root the hooks write under: CLAUDE_CONFIG_DIR when set, as install-hooks.sh resolves it, so a hook's files land beside the linked hooks.
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
TOKEN_FILE="$CLAUDE_DIR/hooks/dashboard-token"

# curl, plus the dashboard token when there is one. The header goes in through a file descriptor (`-H @/dev/fd/N`), never argv, which any local `ps` can
# read for the whole hold. The substitution is expanded inside the curl command itself so its fd is still open when curl reads it, and `printf` is a
# builtin, so the token is no process's argv at all. No token file → no Authorization header, as before.
dash_curl() {
  if [ -f "$TOKEN_FILE" ]; then
    curl -H @<(printf 'Authorization: Bearer %s\n' "$(tr -d '\n' < "$TOKEN_FILE")") "$@"
  else
    curl "$@"
  fi
}

# autopilot_running <session_id> [--blocked-unasked]
#
# Autopilot opt-out. While an `autopilot` run is `running` (state file ~/.claude/autopilot/<session_id>.json, field `status`, written by the autopilot CLI)
# — always $HOME/.claude, never CLAUDE_DIR: the CLI (~/.claude/bin/autopilot) hardcodes that path, and the reader has to match its writer.
# the run must not ask, and the CLI applies a deny/block only after EVERY hook on the event has returned — so a hold would idle the run for up to
# `answerSecs` and push a question to the phone for a session that must not ask. Reads only `status` (and `blockPasses`); any other status, a missing or
# malformed file or a jq failure is "not running" and leaves the hook's behaviour untouched. Never writes the file. The id is checked against the CLI's own
# grammar first so a crafted session_id cannot walk the path out of the state directory.
#
# `--blocked-unasked` also counts `blocked` with `blockPasses == 0` as running, because the CLI's Stop guard blocks in that state too (a blocked run whose
# one question is already asked). Only stop-notify passes it: nothing writes state on Stop, so there is no race. The PreToolUse/PermissionRequest hooks must
# NOT: there it would race the gate's own blockPasses 1→0 write on the same event and could hide the one blocker question from the phone.
autopilot_running() {
  local LC_ALL=C sid="$1" test='.status == "running"'
  [ "$2" = "--blocked-unasked" ] && test='.status == "running" or (.status == "blocked" and .blockPasses == 0)'
  case "$sid" in ''|*[!A-Za-z0-9-]*) return 1 ;; esac
  local f="$HOME/.claude/autopilot/$sid.json"
  [ -f "$f" ] || return 1
  [ "$(jq -r "if $test then \"yes\" else \"no\" end" "$f" 2>/dev/null)" = "yes" ]
}

# hook_idle_secs <health-json> / hook_answer_secs <health-json>
#
# The idle threshold and the answer window, in seconds. An explicitly exported env var wins (CLAUDE_DASHBOARD_IDLE_SECS, CLAUDE_DASHBOARD_ANSWER_TIMEOUT);
# otherwise the dashboard's Settings page owns it, carried on the /api/health probe so no extra round trip is needed; otherwise 60 and 600. Anything not
# all digits (an old server, an odd payload, a typo in the env var) becomes that same fallback rather than being trusted blind. The value is printed as a
# plain decimal, leading zeros dropped (`0600` is 600, `00` is 0): the hooks do `$(( ))` on it, which reads a leading zero as octal. The two fallbacks equal
# DEFAULT_IDLE_SECS and DEFAULT_ANSWER_SECS in server/lib/settings.ts, so an unreachable server behaves the same; test/hooks/hook-at-desk.test.ts pins both.
hook_idle_secs() { _hook_secs "$CLAUDE_DASHBOARD_IDLE_SECS" "$1" idleSecs 60; }
hook_answer_secs() { _hook_secs "$CLAUDE_DASHBOARD_ANSWER_TIMEOUT" "$1" answerSecs 600; }
_hook_secs() {
  local LC_ALL=C v="$1"
  [ -n "$v" ] || v="$(printf '%s' "$2" | jq -r --arg k "$3" '.[$k] // empty' 2>/dev/null)"
  case "$v" in ''|*[!0-9]*) v="$4" ;; esac
  v="${v#"${v%%[!0]*}"}"
  printf '%s\n' "${v:-0}"
}

# at_desk <idle-threshold-secs>
#
# Returns 0 when the user is at the keyboard, 1 when away. A threshold of 0 disables the gate and reads as away (always hold). macOS reports keyboard/mouse
# idle in nanoseconds on IOHIDSystem (~40ms to read); only an exact `"HIDIdleTime" = <digits>` line counts, floored to the second — the same parse as
# parseIdleSecs in server/lib/idle.ts. An unreadable reading (non-macOS, the tool missing, no such line) counts as AT the desk: never hide the terminal
# dialog on a guess. Returns, never exits: each hook decides what being at the desk means for it.
at_desk() {
  local LC_ALL=C idle
  [ "$1" = "0" ] && return 1
  idle=$(ioreg -c IOHIDSystem 2>/dev/null | awk '!seen && match($0, /"HIDIdleTime"[ \t]*=[ \t]*[0-9]+/) {
    v = substr($0, RSTART, RLENGTH); sub(/^[^=]*=[ \t]*/, "", v); printf "%d\n", int(v / 1000000000); seen = 1 }')
  case "$idle" in
    ''|*[!0-9]*) return 0 ;;
    *) [ "$idle" -lt "$1" ] ;;
  esac
}

# no_dialog <session_id>
#
# Returns 0 when the session has no terminal or app to show a dialog in, 1 when it has one. A hook inherits the `claude` process's controlling terminal: a
# dashboard-spawned `claude -p` runs detached with none, so `ps -o tty=` prints `??` (macOS; `?` on Linux), while a terminal session prints its tty name
# (verified both ways). Unreadable output counts as a terminal: never exempt a session from the at-desk rule on a guess.
#
# A missing TTY is not the same thing as a missing place to type. The desktop app runs the CLI with no pty (measured: `??`,
# CLAUDE_CODE_ENTRYPOINT=claude-desktop, CLI 2.1.237) and still puts a composer in front of you, so the entrypoint separates the two: `sdk-cli` is what a
# dashboard-spawned `-p` child stamps (scan.ts; spawn.ts deletes the inherited value so it cannot stamp anything else but its own
# `claude-agents-dashboard` under SPAWN_OWN_ENTRYPOINT), while an interactive front end names itself. Only values measured to be interactive are listed, so
# an unfamiliar one leaves the TTY verdict standing; the server then holds only for a session it started itself.
#
# A desktop launch's first turn (CLAUDE_DASHBOARD_HANDOVER, its own session id) counts as having a dialog, since it moves to the app when it ends.
no_dialog() {
  [ -n "$CLAUDE_DASHBOARD_HANDOVER" ] && [ "$CLAUDE_DASHBOARD_HANDOVER" = "$1" ] && return 1
  case "$CLAUDE_CODE_ENTRYPOINT" in claude-desktop) return 1 ;; esac
  case "$(ps -o tty= -p $$ 2>/dev/null | tr -d '[:space:]')" in '??'|'?') return 0 ;; *) return 1 ;; esac
}
