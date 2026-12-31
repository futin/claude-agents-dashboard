# Permission prompts (the `Allow?` tab)

When the CLI shows its interactive permission dialog — *"Do you want to allow Bash:
`pnpm dev`?"* — the dashboard shows a blue dot, the row's chat tab reading `Allow?`, and a
banner in the chat drawer naming the command. **Display-only**: you still answer in that terminal.

The dialog is drawn by the UI and **never written to the transcript**, so nothing on disk tells a session parked on it from one whose tool is still running. A
hook has to say it.

## Two signals, and which one to install

| Event | When it fires | Use it? |
|---|---|---|
| `PermissionRequest` | on the ask path, immediately before the prompt is drawn; carries `tool_name` + `tool_input` | **Yes** — this is the one |
| `Notification` (`notification_type: permission_prompt`) | ~6s after the dialog opens, cancelled if you answer first | legacy fallback |

`PermissionRequest` (matcher = tool name) fires only when a decision is genuinely needed, so
the event itself is the signal — no filtering, no delay, and it works in the desktop app.

The legacy event is emitted by fewer engines than you'd expect. It sits on the SDK/control-protocol path only from **CLI 2.1.233**; older engines emit it from
the TUI dialog component, so a desktop-app session, which draws its own card, fires nothing. Confirmed empirically: with only the `Notification` hook installed,
desktop sessions never once invoked it.

`scripts/permission-notify-hook.sh` serves both events and is shell, so nothing type-checks its side. It posts `PermissionNotifyRequest` (`shared/types.ts`) to
`POST /api/permissions/notify`, ignores the answer, prints nothing and always exits 0: for `PermissionRequest`, empty stdout means "no decision", so the prompt
renders untouched.

## ⚠️ Why there is no answer button (and must not be one)

`PermissionRequest` *can* return a decision (`{decision:{behavior:"allow"|"deny"}}`), so the
mechanism exists. It stays unused deliberately:

- `behavior: "allow"` **bypasses the permission system entirely**. Wiring that to a LAN HTTP
  POST would turn the dashboard into a remote permission bypass — the exact thing the dialog
  exists to prevent. The transport here is HTTP plus an optional static token; that is a
  tripwire, not an authorization system.
- `deny`-with-reason can only *remove* an option. For a question that's a legitimate answer
  (see `remote-answer.md`); for a permission prompt it's just a rejection you could have made
  by ignoring it.

Hence `PermissionBanner` is a **sign, not a control** — no buttons, deliberately. Compare
[remote-plan](remote-plan.md), where the deny half *is* worth having because "send this plan
back with feedback" is a real instruction, not merely a refusal.

## Install (manual, user-consented)

`pnpm hooks:install` does both registrations below, plus the other seven hooks
([hooks-setup](../workflows/hooks-setup.md)). It is still user-consented: a command you run,
not something a clone wires for you. By hand:

```bash
ln -s "$PWD/scripts/permission-notify-hook.sh" ~/.claude/hooks/permission-notify.sh
```

then **append** to the `PermissionRequest` hooks array in `~/.claude/settings.json` — and, if
you also run older/terminal engines, to `Notification` alongside whatever is already there (an
osascript banner, ntfy, …), never replacing it:

```json
{ "type": "command", "command": "bash \"$HOME/.claude/hooks/permission-notify.sh\"", "timeout": 5 }
```

Registering both is safe: one entry per session, so whichever arrives first flips the tab and
the second just re-arms it.

## Gotchas

- **Two reports do not push.** The flag is idempotent, a push is not, so the route drops the push for the second report of one dialog
  (`PERMISSION_PUSH_DEDUPE_MS`), and for a dialog that follows a question or plan wait that was handed back to the terminal (`TERMINAL_HANDOFF_MS`): you asked
  for that one. Both reasons are at the constants in `server/lib/permissions.ts`.
- **`Notification` fires for more than permissions** (`idle_prompt`, auth, elicitation). Newer
  CLIs name the reason in `notification_type`; older payloads carry only `message`, so the hook
  takes `notification_type == "permission_prompt"`, **or** — when that field is absent
  entirely — a `message` containing `permission`. A *known* other type is never sniffed.
- **⚠️ `PermissionRequest` runs INLINE**, before the prompt is drawn — a slow hook delays the
  dialog you are about to look at. That is why the curl keeps its hard 1s cap and why this hook
  must never grow a wait (contrast `plan-remote-hook.sh`, which waits *on purpose*).
- **The flag has a 30-minute backstop.** The scan clears it when the transcript moves on. `PERMISSION_TTL_MS` is only for paths that never append a record, so a
  dialog left open longer than that loses its `Allow?`, though it still waits in the terminal.
- **Behind the write gate** like the other POSTs (this machine, a trusted tailnet peer, or
  `ANSWER_TOKEN`; a hook on loopback needs no token). It steers no agent, but without the gate
  anyone on the LAN could light up rows.

<!-- docs-sync:
  sources:
    - server/lib/permissions.ts
    - server/index.ts
    - server/lib/scan.ts
    - scripts/permission-notify-hook.sh
    - client/src/components/PermissionBanner.tsx
    - client/src/components/sessions/atoms.tsx
    - client/src/lib/holds.ts
  kind: subsystem
  verified: ecc8715bd13f0d75051afa114f75b44204c16785
-->
