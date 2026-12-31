# Installing the hooks, all eight at once

`pnpm hooks:install` wires this repo's hooks into your own `~/.claude`. It replaces the
symlink-plus-settings-entry recipe that each of the five hook docs still carries, and it is
the recommended way in: those recipes are the explanation, this is the button.

```bash
pnpm hooks:install
```

Idempotent — re-run it after a `git pull`, after adding a hook, or when you are not sure
what state you are in. It prints one line per link and per settings entry, saying `ok` for
everything already correct.

```bash
pnpm hooks:install --dry-run     # print the plan, write nothing
pnpm hooks:install --uninstall   # remove this checkout's links and entries
pnpm hooks:install --force       # replace a real file sitting on a link path
```

pnpm passes the flags through to `scripts/install-hooks.sh`, and a `--` before them is accepted too.

## What it does

**Eight symlinks** into `~/.claude/hooks/` — links, never copies, so `git pull` updates the
hooks in place: each `scripts/<name>-hook.sh` is installed as `<name>.sh` (all eight are named in the table below).

`scripts/hook-common.sh` is not linked: every hook but `kill-guard-hook.sh` sources it from beside its own real path (one `readlink` of the installed link),
so it needs no link of its own and `--uninstall` has nothing more to remove. A checkout that predates it makes those seven exit 0, like a missing hook. `kill-guard-hook.sh`
does not use it and stays self-contained.

**Ten entries** in `~/.claude/settings.json` (why the 630s timeouts are load-bearing: [remote-answer](../subsystems/remote-answer.md#invariants)):

| Event | Matcher | Hook | Timeout |
|---|---|---|---|
| `PreToolUse` | `AskUserQuestion` | `ask-remote.sh` | 630 |
| `PreToolUse` | `Bash` | `kill-guard.sh` | 5 |
| `PermissionRequest` | `ExitPlanMode` | `plan-remote.sh` | 630 |
| `PermissionRequest` | — | `permission-notify.sh` | 5 |
| `Notification` | — | `permission-notify.sh` | 5 |
| `Stop` | — | `stop-notify.sh` | 630 |
| `StopFailure` | — | `stop-failure.sh` | 10 |
| `UserPromptSubmit` | — | `remote-decision.sh` | 5 |
| `SessionStart` | `compact\|resume\|clear` | `remote-decision.sh` | 5 |
| `UserPromptSubmit` | — | `merged-offer.sh` | 5 |

Ten entries, eight scripts: `permission-notify.sh` is registered twice on purpose —
`PermissionRequest` is the live signal, `Notification` the legacy fallback
([permission-notify](../subsystems/permission-notify.md)) — and so is `remote-decision.sh`, which prints its banner once per session on
`UserPromptSubmit` and re-prints it on `SessionStart` after compaction, resume or `/clear`
([remote-plan](../subsystems/remote-plan.md#once-per-session)). An install from before that second row needs one re-run of `pnpm hooks:install` to add
it; without it the banner still prints on the first prompt, but a compacted session loses it until the mode flips.

`stop-failure.sh` answers `StopFailure`, which the CLI fires **instead of** `Stop` when an API error ends a turn: it posts the error kind so the phone gets
`Turn failed — <kind>` rather than silence ([push-delivery](../subsystems/push-delivery.md#what-a-push-contains)). The CLI ignores its output, so 10 s covers its
one capped POST. A CLI older than 2.1.308 has no `StopFailure` event and ignores the entry.

### The odd one out: `kill-guard.sh`

Most other hooks here exist to get something to your phone. This one exists to keep the
dashboard alive. It refuses a Bash call that runs `pkill` or `killall` — unless it is a
`pkill` whose every pattern is anchored to an absolute path inside the session's own
directory, the one shape that cannot match a process outside this working tree. The
exemption is `pkill`-only; `killall` is refused in every form, since it kills every
process of that name by definition. Its refusal names the two shapes that are allowed
instead — a pid you recorded, or `pkill -f "$PWD/…"`. `$PWD` counts as the session's directory only when no `cd`, `pushd` or `popd` comes earlier in the
same command (a literal path under it is allowed either way), and a pattern with a `|` inside it is refused, since `-f` reads an extended regex and
`"$PWD/x|vite"` matches every vite on the machine. The name is judged as the shell resolves it — `/usr/bin/pkill`, `\pkill` and `'pkill'` are all `pkill` —
and behind any wrapper that runs it, the wrapper's own options included (`sudo -u root`, `timeout -s KILL 5`, `nice -n 5`, `env -i`, `xargs -r`, `sh -c '…'`
and the rest the script's header lists); `… | xargs pkill -f` is refused with or without a pattern written, anchored or not, since `xargs` appends its
own. A `pgrep` in a command that also runs `kill` — `kill $(pgrep -f vite)`, `pgrep -f vite | xargs kill` — is the same match one step removed, so it is
judged by `pkill`'s rules: refused unless anchored. The check is per command, not per pipe, so a `pgrep` beside a `kill` it does not feed is refused too. What still gets through by design — a command held in a variable, a script file, `find … -exec`, a wrapper option it does not list — is in that
header's *Known limits*.

It is in this installer because of 2026-09-06: an unattended session in a sibling repo ended its own preview servers by pattern, and the pattern took this
dashboard down with them for 6.5 hours. backlog-manager's watchdog resumes a dead run through `POST /api/spawn`, so it needs the dashboard that was down.
The same session killed its own API by pid one line later, so a written rule was not what was missing; a refusal was.

`CLAUDE_KILL_GUARD=off` in a session's environment disables it — an env var rather than a
flag file, so that switching it off stays something a human did on purpose rather than
something a session can arrange for itself and forget to undo. Without `jq` it exits
silently and allows the call, like every other hook here.

## The merged-PR cleanup offer: `merged-offer.sh`

Once the pull request a session created is merged, the session offers to remove its worktree and branch. The offer comes with your next message. The session
does what you asked, then asks **Remove them** or **Keep them**. Only a yes runs `git-sync.mjs finish <branch>`, which proves the merge again before it
deletes anything ([its rules](../../plugin/skills/git-sync/references/design.md#17-finish-one-merged-branch-outside-a-run)). The session is never archived.

- **Which PR.** Only GitHub PRs, and only the newest one the session created. The hook asks the dashboard for its state, so the dashboard has to be running.
- **When it stays quiet.** There is no local branch of that name, the branch has a commit newer than the merge, one of its worktrees is dirty, or the main
  checkout is on it. It can still offer on a later message.
- **Once per PR per session.** The marker is `<Claude root>/hooks/.merged-offer/<session id>` (the root is `~/.claude`, or `$CLAUDE_CONFIG_DIR`). It is
  removed 90 days after its last use.
- **Never where nobody can answer:** headless runs (`claude -p`, which covers sessions started from the dashboard), routine runs, orchestrator runs and a
  running `autopilot` run.
- **A session started inside the worktree** cannot remove the folder it runs in. It is told that the folder stays until the session is closed, and is asked
  nothing; a later `/git-sync` takes the branch. A session that entered the worktree with `EnterWorktree` is asked, and leaves it before the cleanup.
- **The desktop app's move tool does not help** (probed 2026-12-31). It moves the session's process, but the helper process that started it keeps its folder.
  For a worktree the app made itself, the app refuses the move.
- **Which `git-sync.mjs`.** The one in the checkout the hook is linked from, not the installed plugin's: the installed copy is a snapshot and may not have
  `finish` yet.

**To switch it off,** delete the `merged-offer.sh` entry from the `UserPromptSubmit` hooks in `settings.json`. The next `pnpm hooks:install` adds it back.
It has no setting or variable of its own, and the **remote answers** switch does not affect it. `--uninstall` removes all of this checkout's hooks, not this
one alone.

## Why an installer and not a checked-in `.claude/settings.json`

A project `settings.json` would wire itself on clone, which sounds strictly better and
isn't. **Registration has to be user-global for the feature to mean anything:** the
dashboard scans every project under `~/.claude/projects`, so a session in *any* repo
deserves a reply window. Project-scoped hooks fire only for sessions started in this repo
and silently drop every other one — the dashboard would keep listing those sessions while
quietly being unable to answer them.

It also keeps consent explicit. These hooks make network calls and one of them *blocks the
Stop event*; that belongs behind a command someone chose to run, not behind `git clone`.

## What it will not touch

- **A real file where a symlink should go.** Someone who copied and edited a hook keeps
  their copy; the installer says `SKIPPED` and tells you about `--force`.
- **A hook that is not this checkout's, on `--uninstall`.** The settings command is the same string for every checkout, so what sits in `~/.claude/hooks/`
  decides, once per hook, and the link and its entries go or stay together. Both go when the link reaches this checkout's script (however the path is
  spelled) or when its target no longer exists, as after a deleted worktree; with nothing there at all, the entries go. Both stay when the link reaches
  another existing file — the run names it and tells you to run `--uninstall` from that checkout — and when a real file is there. `--force` changes none of this.
- **An entry that already exists.** Including a timeout you have tuned by hand — presence
  is keyed on the command string, and a match is left exactly as it is.
- **Anything else in `settings.json`.** Other people's hooks, your `permissions`, your
  `model`. The previous file is copied to `settings.json.bak.<stamp>` before any write, and
  the new one must be exactly one JSON object before it replaces anything. The rewrite keeps the file's mode, so a `settings.json` you locked to 0600
  stays 0600, and one the installer creates starts at 0600.
- **A `settings.json` symlink.** When yours is a link into a dotfiles checkout, install and `--uninstall` write the file it points at and keep the link; the
  run prints `write    <link> -> <target>`. The `settings.json.bak.<stamp>` copy still lands in `~/.claude`. A link that loops or points at a missing file is
  refused like a file it cannot merge into (next item), and so is one into a directory you cannot write (a read-only mount, a Nix store path) when there is
  an entry to add or remove.
- **A `settings.json` it cannot merge into.** A file that is not exactly one JSON object — a trailing comma from a hand edit, a snippet pasted after the
  original, a whitespace-only file — or a `hooks` block jq cannot walk (`"Stop": "oops"`, a string where a hook object belongs) is refused with a
  `REFUSED` line and exit 1, in every mode (`--dry-run` and `--uninstall` included). The check runs before any link is made or removed, so a refused run
  changes nothing: no link, no entry, no backup. Fix the file (`jq . ~/.claude/settings.json` shows where it breaks) and re-run.
- **Your token.** `~/.claude/hooks/dashboard-token` (`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set — the hooks read the same path) is written
  only if it does not exist
  *and* this checkout's `.env` has an `ANSWER_TOKEN` to copy. With no token anywhere it says
  `no token file needed`: the hooks reach the dashboard on loopback, which the write gate
  always trusts. It is never read from or written to the repo. It is written `0600` from birth — into a temp file beside it, then renamed over the
  target, so an older `0644` file is replaced rather than refilled — and a write that cannot finish private stops the run with a `FAILED` line and
  leaves no new token file behind (an existing one stays as it was). A token file that is a symlink — one whose target is missing included — is never replaced, `--force` or not.

  A token file that already exists is now *compared* to `.env` rather than assumed correct:
  identical is `ok`, different is a `warn` that leaves the file alone and points at
  `--force`, and an `.env` with no token leaves it alone as before. Neither value is
  printed, not even a prefix. A per-machine token that deliberately differs is legitimate,
  so nothing is overwritten without `--force`; before this, presence alone reported `ok`
  forever and a wrong token file was never questioned by a re-run.

  `.env` is read by `scripts/env-value.ts`, which calls the server's own `parseEnv` — so the
  installer and the server can no longer disagree about what the token is. That needs
  `node_modules/.bin/tsx`, so run `pnpm install` first; without it the installer says so
  outright instead of reporting "no ANSWER_TOKEN" for a token that exists. Same for a reader
  that runs but fails: node exits `1` for a crash and `env-value.ts` exits `1` for "unset", so
  the installer requires the `unset` line on stderr before it will say there is no token, and
  reports anything else as a read failure that judges nothing.

  It also mirrors `loadConfig`'s **precedence**: an `ANSWER_TOKEN` exported in your shell beats
  the one in `.env`, exactly as it would for the server. Every line the installer prints names
  whichever source actually won — "the ANSWER_TOKEN exported in this shell" or "this checkout's
  `.env` ANSWER_TOKEN" — so a `warn` never sends you to edit a `.env` that already matches.

## Autopilot runs

Four of the eight hooks, `ask-remote.sh`, `plan-remote.sh`, `stop-notify.sh` and `merged-offer.sh`, step aside while an
`autopilot` run is in progress: each reads
`~/.claude/autopilot/<session_id>.json` (written by the `autopilot` CLI in claude-global) and does nothing when its `status` is `running` (`stop-notify.sh`
still reports the turn that actually ends the run). Hooks on one event run in parallel and the CLI applies a deny or block only after every one has returned, so
without this each autopilot gate deny and guard block would idle for the answer window and push to the phone for a run that must not ask. Every other status, a
missing file and a malformed one leave the hooks as they were, and none of them writes the file. Nothing to configure, but deployment order: on each machine the
dashboard checkout must be pulled together with the autopilot CLI (`sync.sh pull`), or a `running` run still idles on every denied question. Per-hook detail:
[remote-answer](../subsystems/remote-answer.md), [remote-plan](../subsystems/remote-plan.md), [remote-message](../subsystems/remote-message.md).

Two per-hook exceptions to "does nothing when `running`": `plan-remote.sh` does not step aside in plan mode (`permission_mode` `plan`), where the autopilot
gate lets `ExitPlanMode` through and the approval card should still reach the phone; and `stop-notify.sh` also counts `blocked` with `blockPasses == 0` as
running, because the CLI's Stop guard blocks in that state too. `stop-failure.sh` has no autopilot check at all: the Stop guard cannot block a
`StopFailure`, so the run really ended and its failure must reach the phone.

## Routine runs

Seven of the eight hooks, `ask-remote.sh`, `plan-remote.sh`, `permission-notify.sh`, `stop-notify.sh`, `stop-failure.sh`, `remote-decision.sh` and
`merged-offer.sh`, exit at once, before any health probe
or POST, when `CLAUDE_DASHBOARD_ROUTINE` is set in the environment. `plugin/lib/run-routine.mjs` stamps `CLAUDE_DASHBOARD_ROUTINE=<job>` on every step it
launches, and the claude steps also run with `AskUserQuestion` disallowed. An unattended step must never be held for `answerSecs`, never push "finished" (the
routine's own failure push is the only one), and never be told by `remote-decision.sh` to "ask in prose" and end its turn doing nothing. The guard sits right after
the `CLAUDECODE` check (in `stop-notify.sh`, beside the `CLAUDE_DASHBOARD_REFRESH` exit), and an empty value does not trip it. Nothing to configure. `test/hooks/hooks-routine-marker.test.ts` pins it; the design is in
[routines](../subsystems/routines.md).
The same guard also honours `CLAUDE_DASHBOARD_SCHEDULE`, the marker a wrapper installed before Schedules became Routines still stamps.

## After installing

Three things the installer cannot do for you:

1. **Set `ANSWER_TOKEN`** in `.env` (and in the token file) — only if a hook runs in a
   container or points at a non-loopback `CLAUDE_DASHBOARD_URL`, or a LAN client must write.
   See [remote-access](../subsystems/remote-access.md).
2. **Check remote answering is on** in the dashboard. It is on by default (`REMOTE_ANSWER` defaults to `true`); `REMOTE_ANSWER=false` in `.env`, or the
   **remote answers** switch (the Board card of the Sessions aside, or the Settings tab), switches it off, and every hook checks it before doing anything ([remote-answer](../subsystems/remote-answer.md)).
3. **Point the hooks at the right port** if you are not serving on `127.0.0.1:4173` —
   export `CLAUDE_DASHBOARD_URL`. A hook that cannot reach the dashboard exits 0 within its
   1s probe, so the failure mode is "nothing happens", which is hard to tell from "not
   installed".

## Not macOS?

The hooks install and run, but the **at-desk gate does not work**: it reads keyboard idle
time via `ioreg`, which is macOS-only. Unreadable idle counts as "at the desk". What that means depends on the session:

- **A session with a terminal or an app:** `ask-remote.sh` and `plan-remote.sh` exit 0 before the dashboard POST, so its questions and plans stay there and
  never reach your phone. `stop-notify.sh` falls back to a plain push, so the turn-end reply window ([remote-message](../subsystems/remote-message.md)) stays
  shut.
- **A session started from the dashboard** [has no dialog](../subsystems/remote-answer.md#sessions-with-no-dialog), so its questions and finished turns are
  held for you whatever the idle reading says (a *Close when done* launch holds no finished turn). If that is all you want, leave the threshold alone. Plans
  have no such exception.

For the first kind, the way out is a threshold of `0`: set Settings › Away after to `0` (or export
`CLAUDE_DASHBOARD_IDLE_SECS=0`) to skip the idle check, and every question and plan then waits for the dashboard — even while you are at the keyboard. It
costs something: with the check skipped, every interactive turn end is also held in the reply window until you answer from the dashboard or the Answer window
(600 s by default) runs out, and returning to the keyboard does not release it early. The gate itself is described in
[remote-answer](../subsystems/remote-answer.md). The installer prints this warning on any non-Darwin host rather than letting
you discover it as silence.

<!-- docs-sync:
  sources:
    - scripts/install-hooks.sh
    - scripts/hook-common.sh
    - scripts/stop-notify-hook.sh
    - scripts/ask-remote-hook.sh
    - scripts/plan-remote-hook.sh
    - scripts/permission-notify-hook.sh
    - scripts/remote-decision-hook.sh
    - scripts/kill-guard-hook.sh
    - scripts/merged-offer-hook.sh
    - package.json
  kind: workflow
  verified: c0c2e1f437daec630b4a2e5bf457372e380224be
-->
