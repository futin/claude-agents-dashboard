# Remote answers — per-machine hook setup

Wires the [remote-answer](../subsystems/remote-answer.md) hook into Claude Code on one
machine. Four steps, ~2 minutes. Needs `curl` and `jq` on the PATH.

Steps 2 and 3 live in `~/.claude/`, outside this repo, so they're per-machine. Only
step 1 travels with a clone.

## Steps

**1. Run the dashboard.** `pnpm dev` (or `pnpm build && pnpm start`). No `.env` needed —
remote answers are on by default. To answer from a phone, open the dashboard from that
phone over LAN or Tailscale (see [remote-access](../subsystems/remote-access.md)).

**2. Link the hook**, from the repo root. A symlink rather than a copy, so `git pull`
keeps it current:

> `pnpm hooks:install` does this step and the next one for all eight hooks at once —
> see [hooks-setup](hooks-setup.md). The manual recipe below is what it automates.

```bash
mkdir -p ~/.claude/hooks && ln -s "$PWD/scripts/ask-remote-hook.sh" ~/.claude/hooks/ask-remote.sh
```

> The symlink matters more than it used to: the hook now reads **both** its idle threshold
> and its wait window off `/api/health` (`idleSecs` and `answerSecs`, on the probe it was
> already making) so the Settings tab can drive them. A hook
> you *copied* instead keeps the old hardcoded defaults until you re-copy it.
> A copy of today's script does nothing at all: it sources `scripts/hook-common.sh` from beside its own real path (one `readlink` of the link), and
> a copy that finds none exits 0.

**3. Register it** in `~/.claude/settings.json`. Create the `AskUserQuestion` matcher if
you don't have one; keep any existing entry — hooks under one matcher run in parallel:

```json
{ "matcher": "AskUserQuestion", "hooks": [
  { "type": "command", "command": "bash \"$HOME/.claude/hooks/ask-remote.sh\"", "timeout": 630 }
]}
```

> ⚠️ That `timeout` **must** exceed the wait window (Settings → **Answer window**, or
> `CLAUDE_DASHBOARD_ANSWER_TIMEOUT`; default 600s), or the CLI kills the hook first and the
> window silently shrinks. The hooks and the Settings warning both state the floor as
> `window + 15`; `630` covers windows up to 615s, which is why Settings warns above 615s.

**4. Verify the chain** without waiting for a real question:

```bash
curl -s localhost:4173/api/health
```

`{"ok":true,...,"remoteAnswer":true}` means the hook will engage — if `remoteAnswer` is
false, check the **remote answers** switch (the Board card of the Sessions aside, or the Settings tab) and `REMOTE_ANSWER` in your
config. The same probe carries `writeAccess` and `tokenRequired`, true when *this caller*
would need the token (a curl on this machine never does), so you can see that a token file
is expected without waiting for a 403.

Then set Settings → **Away after** to `0` for the length of the test. You are at the keyboard while you run it, and once the dashboard sees that it
[hands a held question back to the terminal](../subsystems/remote-answer.md#the-idle-sweep-coming-back-to-the-desk) within about 5s. The hook reads the same
setting, so `0` switches the check off on both sides. Now drive the hook itself, with a 20s window:

```bash
echo '{"session_id":"SID","tool_input":{"questions":[{"question":"Works?","header":"Test","options":[{"label":"Yes"},{"label":"No"}]}]}}' | CLAUDECODE=1 CLAUDE_DASHBOARD_ANSWER_TIMEOUT=20 bash ~/.claude/hooks/ask-remote.sh
```

Swap `SID` for a real id from `GET /api/sessions`. Open that session's chat drawer, tap
an option, and the command prints the `permissionDecision: "allow"` JSON with your pick
under `updatedInput.answers`. If it prints nothing, the time it took says why:

- **At once** — a gate stopped the hook before it asked the dashboard to hold the question. **Away after** still above `0` is one.
- **After about 5s** — the dashboard released the question, because **Away after** is not `0`. An exported `CLAUDE_DASHBOARD_IDLE_SECS` can still let the hook
  past its own check.
- **After the full 20s** — the question was held and nobody answered it.

Afterwards put **Away after** back to its earlier value (60 by default). Left at `0`, every question, plan and interactive turn end is held for the dashboard,
at the desk too.

## Verification

The end of step 4 **is** the verification: the health probe proves the server side, the
hook-drive test proves the whole chain (hook → held wait → drawer buttons → answer JSON)
without waiting for a real question.

## Failure modes

- **Nothing happens at all** — `jq` missing: **without `jq` the hook exits silently**,
  which looks exactly like "not installed". Check `jq --version` first. A hook copied rather than linked exits the same way (see step 2).
- **Remote answering never engages in a session with a terminal or an app** — you're not on macOS: gate 3 reads keyboard idle
  from `IOHIDSystem`; elsewhere that read fails, which counts as "at the desk". A session the dashboard started
  [has its question held anyway](../subsystems/remote-answer.md#sessions-with-no-dialog), so if one of those does not arrive, this is not the reason. Set the
  threshold to `0` (Settings → Away after) to skip the check — every question then
  waits for the dashboard until answered or timed out, and the panel's **answer in the
  terminal** button is your way back.
- **Changing "Away after" in Settings does nothing** — an exported
  `CLAUDE_DASHBOARD_IDLE_SECS` beats it, most often from the `env` block of
  `~/.claude/settings.json`, or of a second account's own `settings.json`. The Settings page detects this and names the file; remove it
  there. (Or you copied the hook instead of symlinking it — see step 2.)
- **Silent for one session only** — that session is an `autopilot` run whose `~/.claude/autopilot/<session_id>.json` says `status: "running"`: the hook
  exits before the health probe by design (see [remote-answer](../subsystems/remote-answer.md)). Any other status, or no file, routes as usual.
  A routine step (`CLAUDE_DASHBOARD_ROUTINE` set by the routine wrapper) is silent the same way, and on purpose.
- **The window feels shorter than configured** — the `settings.json` `timeout` is below
  the wait window; the CLI kills the hook first (see the warning in step 3).
- **403 from the POSTs** — the caller is not trusted (a LAN device, a container, or a
  tailnet device with tailnet trust off) and its token is missing or wrong in
  `~/.claude/hooks/dashboard-token` (`$CLAUDE_CONFIG_DIR/hooks/` when that is set) or the browser prompt; a body of `read-only from this
  network` means no token is set at all (see [remote-access](../subsystems/remote-access.md)).
  The hook swallows the 403, but the server no longer does: it prints `[dashboard] rejected
  write: POST /api/questions/wait from lan (bad or missing token)` on its own stderr — method, path and peer class only,
  never the token, and at most once a minute per path. If the token file *looks* right,
  check you didn't edit `ANSWER_TOKEN` in `.env` without restarting — the process still
  runs the value it read at startup, and `GET /api/settings` names such keys in
  `staleEnvKeys` (the Settings tab shows them).

<!-- docs-sync:
  sources:
    - scripts/ask-remote-hook.sh
    - server/api.ts
  kind: workflow
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->
