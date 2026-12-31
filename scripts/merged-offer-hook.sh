#!/bin/bash
# merged-offer-hook.sh — UserPromptSubmit hook: once the pull request this session created is merged, tell the model to offer the cleanup of its worktree
# and branch. The hook removes nothing itself: the model asks, and only on a yes runs `git-sync.mjs finish`, which proves the merge again before it deletes.
#
# It prints only when all of this holds, checked from cheap to dear: somebody can answer; the newest PR of the session is merged; this session was not told
# about that PR; a local branch of the PR's head name exists with no commit newer than the merge; no worktree of it is dirty; it is not the branch of the
# main checkout; git-sync.mjs is beside this script; and the session's own process is no `claude -p`. Anything that fails prints nothing and writes no
# marker, so a later prompt can still offer.
#
# Once per PR. A marker per session under <Claude root>/hooks/.merged-offer/ holds the last PR URL offered. It is written before the text is printed, and
# nothing is printed when it cannot be: the other way round, a marker that never lands asks again on every prompt. The text is whole before the write and
# printed right after it, so that the CLI's timeout has next to no room to spend the marker on nothing. It lives 90 days after its last use, because a
# shorter life would ask again about a branch the user chose to keep.
#
# A session that runs inside the worktree cannot remove it: `finish` finds the session's own process there. The session cwd does not tell this (a shell that
# moved into the worktree leaves the process where it was), so the hook reads the working directories of its ancestor processes, from the first one that is
# not a shell upwards: the shells below it are the hook's own, started in the session cwd.
#
# Install:
#   ln -s "$PWD/scripts/merged-offer-hook.sh" ~/.claude/hooks/merged-offer.sh
# then APPEND to the UserPromptSubmit hooks array in ~/.claude/settings.json (`pnpm hooks:install` does both):
#   { "type": "command", "command": "bash \"$HOME/.claude/hooks/merged-offer.sh\"", "timeout": 5 }
#
# Requires: curl, jq, git; lsof where there is no /proc.

INPUT=$(cat)

# Only inside Claude Code (mirrors the other hooks in ~/.claude/settings.json).
[ "$CLAUDECODE" = "1" ] || exit 0
# A routine run (plugin/lib/run-routine.mjs) stamps this on its child: unattended, so no hold, no push, no advice.
# `CLAUDE_DASHBOARD_SCHEDULE` is the same marker as stamped by a wrapper installed before Schedules became Routines.
[ -n "$CLAUDE_DASHBOARD_ROUTINE$CLAUDE_DASHBOARD_SCHEDULE" ] && exit 0
# Every `claude -p` stamps this, one started from a terminal too, and it has a TTY there, so no_dialog alone would let it through.
[ "$CLAUDE_CODE_ENTRYPOINT" = "sdk-cli" ] && exit 0
# An orchestrator run is unattended, and its `claude -p` can carry the entrypoint of the desktop session that started it.
[ -n "$BM_ORCH_RUN" ] && exit 0

# The shared preamble (DASH, CLAUDE_DIR, dash_curl, autopilot_running, no_dialog) sits beside this script's real path, as git-sync.mjs does from there.
HOOK_SELF="$0"
if [ -L "$HOOK_SELF" ]; then
  HOOK_LINK="$(readlink "$HOOK_SELF")"
  case "$HOOK_LINK" in /*) HOOK_SELF="$HOOK_LINK" ;; *) HOOK_SELF="$(dirname "$HOOK_SELF")/$HOOK_LINK" ;; esac
fi
[ -r "$(dirname "$HOOK_SELF")/hook-common.sh" ] || exit 0
. "$(dirname "$HOOK_SELF")/hook-common.sh" || exit 0

command -v jq > /dev/null 2>&1 || exit 0
command -v git > /dev/null 2>&1 || exit 0

SID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2>/dev/null)
CWD=$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)
# The id becomes a path and a URL segment, so only a plain token is used.
case "$SID" in ''|*[!A-Za-z0-9_-]*) exit 0 ;; esac
[ -n "$CWD" ] || exit 0

autopilot_running "$SID" && exit 0
no_dialog "$SID" && exit 0

# jq turns the merge time into epoch seconds, because BSD and GNU `date` parse dates with different flags. It takes no fraction of a second.
PR=$(dash_curl -sf -m 3 "$DASH/api/sessions/$SID/pr" 2>/dev/null | jq -r '
  .pr | select(.live.state == "merged")
  | [.url, .number, .live.head, (.live.endedAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)]
  | select(all(. != null and . != "")) | .[]' 2>/dev/null)
[ -n "$PR" ] || exit 0
{ IFS= read -r URL; IFS= read -r NUMBER; IFS= read -r BRANCH; IFS= read -r MERGED_AT; } <<< "$PR"
[ -n "$MERGED_AT" ] || exit 0

MARK_DIR="$CLAUDE_DIR/hooks/.merged-offer"
MARK="$MARK_DIR/$SID"
LAST=""
[ -r "$MARK" ] && IFS= read -r LAST < "$MARK"
if [ "$LAST" = "$URL" ]; then
  touch "$MARK" 2>/dev/null
  exit 0
fi

COMMITTED_AT=$(git -C "$CWD" log -1 --format=%ct "refs/heads/$BRANCH" -- 2>/dev/null)
[ -n "$COMMITTED_AT" ] || exit 0
[ "$COMMITTED_AT" -le "$MERGED_AT" ] || exit 0

# The first entry is the main checkout. Every other worktree of the branch must be clean; one whose folder is gone holds nothing to lose.
LIST=$(git -C "$CWD" worktree list --porcelain 2>/dev/null) || exit 0
MAIN=""
TREE=""
TREES=""
while IFS= read -r line; do
  case "$line" in
    'worktree '*)
      TREE="${line#worktree }"
      [ -n "$MAIN" ] || MAIN="$TREE" ;;
    "branch refs/heads/$BRANCH")
      [ "$TREE" != "$MAIN" ] || exit 0
      [ -d "$TREE" ] || continue
      # Untracked files are asked for by name, since a repo can switch them off; no optional lock, so a commit running there is not disturbed.
      DIRTY=$(git --no-optional-locks -C "$TREE" status --porcelain --untracked-files=normal 2>/dev/null) || exit 0
      [ -z "$DIRTY" ] || exit 0
      TREES="$TREES$TREE
" ;;
  esac
done <<< "$LIST"
[ -n "$MAIN" ] || exit 0

# The copy of git-sync in this checkout is as new as the hook, so it has `finish`; the installed plugin is a snapshot and may not.
SCRIPTS_DIR=$(cd "$(dirname "$HOOK_SELF")" 2>/dev/null && pwd -P) || exit 0
GIT_SYNC="${SCRIPTS_DIR%/*}/plugin/skills/git-sync/tools/git-sync.mjs"
[ -f "$GIT_SYNC" ] || exit 0

# The pids above this hook, from the first that is no shell. A login shell is listed as `-zsh`, and macOS lists a whole path.
ancestors() {
  ps -A -o pid=,ppid=,comm= 2>/dev/null | awk -v pid="$PPID" '
    { id = $1; parent[id] = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); name[id] = $0 }
    END {
      for (i = 0; i < 30 && pid > 1 && (pid in parent); i++) {
        comm = name[pid]; sub(/.*\//, "", comm); sub(/^-/, "", comm)
        if (found || comm !~ /^(sh|bash|zsh|dash)$/) { found = 1; print pid }
        pid = parent[pid]
      }
    }'
}

# `<pid> <working directory>` for each of the given pids that can be read; another user's process, such as `login`, cannot.
cwds() {
  if [ -e "/proc/$$/cwd" ]; then
    for p in "$@"; do
      dir=$(readlink "/proc/$p/cwd" 2>/dev/null) && printf '%s %s\n' "$p" "$dir"
    done
  else
    # macOS keeps lsof in /usr/sbin, which a hook's PATH may not hold. Without a UTF-8 locale it escapes every byte of a path outside ASCII.
    lsof_bin=$(command -v lsof || echo /usr/sbin/lsof)
    LC_ALL=en_US.UTF-8 "$lsof_bin" -a -n -P -w -d cwd -Fpn -p "$(IFS=,; echo "$*")" 2>/dev/null |
      awk '/^p/ { p = substr($0, 2) } /^n/ { print p " " substr($0, 2) }'
  fi
}

# Is folder $1 (a real path) one of the branch's worktrees, or below one? The slashes keep `/x/feat` from matching `/x/feat-2`.
in_trees() {
  local tree real
  while IFS= read -r tree; do
    [ -n "$tree" ] || continue
    real=$(cd "$tree" 2>/dev/null && pwd -P) || continue
    case "$1/" in "$real/"*) return 0 ;; esac
  done <<< "$TREES"
  return 1
}

PIDS=$(ancestors)

# A `claude -p` started from a desktop session's shell inherits `claude-desktop`, so the gates above take it for that session. Its own command line tells:
# the nearest of these processes is the session's. Arguments that cannot be read say nothing, and the offer goes on.
ARGS=""
[ -n "$PIDS" ] && ARGS=$(ps -ww -o args= -p "${PIDS%%[!0-9]*}" 2>/dev/null)
case " $ARGS " in *' -p '*|*' --print '*) exit 0 ;; esac

INSIDE=""
if [ -n "$TREES" ]; then
  # shellcheck disable=SC2086 # one word per pid
  FOUND=$([ -n "$PIDS" ] && cwds $PIDS)
  NEAREST=""
  while IFS=' ' read -r pid dir; do
    [ -n "$dir" ] || continue
    [ "$pid" = "${PIDS%%[!0-9]*}" ] && NEAREST=1
    in_trees "$dir" && INSIDE=1
  done <<< "$FOUND"
  # Without the nearest one, which is the session's own process, the others say nothing about where it runs: the session cwd is the next best sign.
  if [ -z "$NEAREST" ]; then
    in_trees "$(cd "$CWD" 2>/dev/null && pwd -P)" && INSIDE=1
  fi
fi

# One single-quoted shell word: a branch name may hold `$(…)`, and a path may hold spaces and quotes.
quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

COMMAND="cd $(quoted "$MAIN") && node $(quoted "$GIT_SYNC") finish $(quoted "$BRANCH")"
NAMED="the PR and the branch"
FACTS="PR #$NUMBER is merged: $URL
Branch: $BRANCH"
if [ -n "$TREES" ]; then
  NAMED="the PR, the branch and the worktree path"
  FACTS="$FACTS
Worktree: ${TREES%
}"
fi
ASK="ask one question with AskUserQuestion (in prose without that tool), naming $NAMED: \"Remove them\" or \"Keep them\"."
YES="Only a yes allows the cleanup; a no, a skip or silence means keep."
CARRY="Do not ask if this message carries on work on that branch."
# These sessions do not load git-sync's SKILL.md, so the rule against removing by hand what `finish` kept has to stand here.
REPORT="Then give the user any recovery commands. If something was kept or the command stopped, say why (kept.detail, or stop and detail) and leave it: never remove it another way (git branch -D, --force, rm)."

# `read` and no `$(cat …)`: bash 3.2 misreads some text in a here-document inside `$(…)`. It ends non-zero at the end of its input, which is expected.
if [ -z "$INSIDE" ]; then
  IFS= read -r -d '' TEXT <<EOF
MERGED PR: CLEANUP OFFER
$FACTS
First do what the user asked. Then $ASK $CARRY
$YES On a yes, run exactly:
$COMMAND
$REPORT Never archive the session.
EOF
else
  IFS= read -r -d '' TEXT <<EOF
MERGED PR: THIS SESSION IS IN THE WORKTREE
$FACTS
First do what the user asked. Then:
- If you entered the worktree with EnterWorktree: $ASK $CARRY $YES On a yes, call ExitWorktree with "keep", then run exactly:
$COMMAND
$REPORT
- Otherwise ask nothing: say in one sentence that the PR is merged, the folder stays until this session is closed, and the nightly /git-sync takes it.
Never archive the session.
EOF
fi

mkdir -p "$MARK_DIR" 2>/dev/null || exit 0
if ! { printf '%s\n' "$URL" > "$MARK.$$" && mv -f "$MARK.$$" "$MARK"; } 2>/dev/null; then
  rm -f "$MARK.$$" 2>/dev/null
  exit 0
fi
printf '%s' "$TEXT"
# Last, since it walks the whole folder and nothing waits for it.
find "$MARK_DIR" -type f -mtime +90 -delete 2>/dev/null
exit 0
