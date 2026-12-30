# Spawn options

The flags and environment a launch can carry — the CLI mechanics they rest on, Remote Control, Close when done, the suggestion marker, the plugin trim and the
own entrypoint label, the question tool — and the permission ladder that bounds them all. Part of [spawn.md](spawn.md).

## Verified against the CLI (2.1.233)

Two mechanics this feature depends on were measured against the installed binary rather
than assumed from its docs:

- **`--session-id <uuid>` is honored end to end.** A minted uuid comes back as that exact `session_id` in the JSON result, and
  `~/.claude/projects/<dir>/<uuid>.jsonl` appears under that name. This is what lets `launch` (`server/lib/spawn.ts`) hand back a session id the instant the
  child is spawned, before any transcript exists.
- **A prompt on stdin is never parsed as a flag.** Piping the prompt `--version is not a flag here; just reply with the single word OK` to `claude -p …`
  produced the reply `OK`. In argv a value starting with `-` is a flag whatever it follows, so the prompt, untrusted free text, never goes there.

## Remote Control launches (opt-out)

> Where an RC session can and cannot be continued — including the verified fact that
> the desktop app shows it nowhere — is mapped in
> [session-surfaces](session-surfaces.md).

`remoteControl` adds `--remote-control`. Verified against the same CLI build as the mechanics above: the flag combines with `-p` cleanly, and the session then
*registers with the account* while still running on this machine: the Claude phone app can see and drive it, other local sessions can reach it by its `-n` name
over the messaging socket, and the turn-end reply window keeps working unchanged on top. What it does NOT do is put the session in any cloud sandbox: execution,
transcript, and hooks stay exactly as for a plain launch. Registration adds a remote *driving* surface, not a wider *permission* surface: the ceiling still
clamps the mode. An account or org that refuses the registration surfaces it as the CLI's own startup error, a `failed` launch.

## Close when done (`oneShot`)

`SpawnRequest.oneShot: true` makes a launch end when its last turn does, instead of holding in the Stop hook's reply window for up to `answerSecs`. It is a
contract between the server and `scripts/stop-notify-hook.sh`, not a CLI flag: the child's env carries `CLAUDE_DASHBOARD_ONESHOT=1`, and the hook then sends the
"finished" push and ends the turn. Only the Stop hold is skipped: `AskUserQuestion` ([§The question tool](#the-question-tool)) still reaches the dashboard,
which git-sync's own decision round relies on. A follow-up goes through [Resume](spawn-resume.md#resuming-an-ended-session-resume), whose turn holds as usual.

## The question tool

`claude -p` leaves `AskUserQuestion` out of the tool list unless something can answer a permission prompt. Without it a dashboard session could ask only in
prose, and the reply came back through the Stop hook, which auto mode does not count as the user's word: a push or a merge could not be approved from the
dashboard at all. So `buildSpawnArgs` adds, right after the permission mode:

```
--permission-prompt-tool stdio --disallowedTools EnterPlanMode,ExitPlanMode
```

Probed on claude 2.1.354 (2026-12-26, haiku):

- `--permission-prompt-tool stdio` puts the tool back. `--tools default`, `--allowedTools AskUserQuestion`, `--permission-prompts host` and stream-json input
  each do not, and `--permission-prompts none` takes it away again.
- The same flag brings the two plan tools back. Their card has nobody to approve it in this session, so `--disallowedTools` removes them.
- **Nothing answers on stdin.** The dashboard closes it once the prompt is written. The question is answered inside its `PreToolUse` hook
  ([remote-answer](remote-answer.md)), before the CLI would ask anyone. When the hook stays silent (remote answers off, dashboard down, an autopilot run) the CLI
  fails that one call with `Tool permission request failed: AbortError: Stream closed` and the session goes on; it does not hang.
- **Other permission prompts fail with the same text.** In a mode that would prompt, the refusal used to say that the command needs approval; now it is the
  "Stream closed" error. The action is still not performed.

Every launch and resume gets the pair, except a desktop kickoff: its first turn has to end quickly for the hand-over, so it asks in prose
([spawn-resume](spawn-resume.md#launching-in-the-desktop-app)). A routine run does not go through `buildSpawnArgs` and still has no such tool. A launch nobody is
watching can now ask and wait for the answer window; it is then told that nobody answered and goes on, so a session costs one window at most: its later
questions are not held ([remote-answer](remote-answer.md#sessions-with-no-dialog)).

## The suggestion marker (`suggestMarker`)

With the Shared `suggestionSource` setting on `marker`, every headless launch and resume from the dashboard gets `--append-system-prompt SUGGEST_MARKER_PROMPT
--system-prompt-snapshot off`, so a turn that waits on the user ends with an `<!-- suggest: … -->` line `server/lib/suggest.ts` lifts into the chat composer's
Tab suggestion. A desktop kickoff and routine runs never get it.

`--system-prompt-snapshot off` is there for the same trap as the desktop kickoff's: without it the CLI records the appended prompt and a later resume would
inherit it after the setting changed back. Probed on claude 2.1.332 (2026-12-01, haiku): (a) a session started without the pair and resumed with it saw the
marker prompt (a test token was answered), and resumed again without it did not; (b) a session started with the pair and resumed without it did not see it.
So the marker reaches sessions launched or resumed after the setting switches to `marker`, and a resume after switching back carries no stale prompt.

## Plugin trim (`trimPlugins`)

A `POST /api/spawn` caller can ask for a **plugin-trimmed** headless session with `trimPlugins: true` (#586): `server/lib/plugin-trim.ts` writes a settings file
that switches off every enabled plugin not on backlog-manager's headless allowlist or in the request's `keepPlugins`, and the child gets it as `--settings
<file>`. The callers meant to ask are backlog-manager's unattended dispatches; the dashboard's own form never does.

Why: every turn replays the plugin set's skill and agent descriptions. A probe on 2026-11-26 measured the per-turn preamble at ~50.1k input tokens
untrimmed against ~41.9k with only `backlog-manager`, `superpowers` and the `@builtin` plugins. On this machine on 2026-11-27, one `claude -p "reply ok"
--model haiku` turn in this repo read 54,384 tokens with 12 plugins and 102 skills untrimmed, and 51,561 tokens with 5 plugins and 68 skills trimmed.

The file is `<dashboardStateDir()>/.plugin-trim/<sessionId>.json`. It is **not merged with `settings.local.json`**: a dashboard spawn runs in the project's own
folder, so the project's local settings load natively and flag settings layer on top. backlog-manager's orchestrator sessions run in a worktree and need that
merge, and these do not. `--settings` flags do not stack (only the last applies, futin/backlog-manager#625 probe 1), so argv carries exactly one.

Four decisions, settled at groom time and kept by the implementation:

1. **The allowlist comes from `headless.json`, read directly, read-only.** The default path is `~/.backlog-manager/settings/headless.json`, and
   `$BM_HEADLESS_FILE` overrides it, read per call, the same override backlog-manager honours. The dashboard does not call backlog-manager's
   `GET /api/settings/headless`. That would be a new kind of outbound call, and a trim must not depend on backlog-manager being up. A copy of the list
   would drift, so there is none. backlog-manager stays the file's one writer. An absent file is `{ enabled: true, plugins: ["backlog-manager",
   "superpowers"] }`, #625's own default. The validation rule is #625's: `enabled` a boolean, and `plugins` an array of at most 32 names matching
   `^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$`, duplicates dropped. Anything else means no trim and one warn naming the file. `enabled: false` means no trim,
   whatever the request asked.
2. **Only callers that ask are trimmed, and only headless dashboard launches.** `trimPlugins` is on only for literal `true` (the `remoteControl` rule).
   `keepPlugins` follows the same list rule. A Jira run needs `timify-jira`, which the default list would switch off. A present but malformed
   `keepPlugins` turns the trim **off** for that launch and warns. It never 400s. A trim missing a needed plugin breaks the session, while a skipped trim
   only costs tokens. `surface: 'desktop'` ignores both fields, for the fresh launch and the hand-over: the person continues in the desktop app with its
   own plugin set.
3. **A resume never changes a session's plugin set.** A resume whose session has a trim file passes it again, whatever the request says, and refreshes its
   mtime. A resume without one is not trimmed, even if the request asks. Changing the plugin set mid-session changes the system
   prompt: the cached prefix is lost, and skills earlier turns used vanish. A copy gets the original's trim in a file of its own, or none when
   the original has none. Trim files older than 30 days are pruned: a resume that late runs on a cold cache anyway, and simply goes untrimmed.
4. **No shared generator with backlog-manager.** backlog-manager's generator is a plain-JS `orchestrate.mjs` verb, and this server is zero-dep TypeScript
   that imports nothing from it. If #625's file shape changes, the validator rejects it and the dashboard stops trimming with a warn. That is the safe
   failure.

## Own entrypoint label

`SPAWN_OWN_ENTRYPOINT=true` (off by default) sets one value back after the strip: `CLAUDE_CODE_ENTRYPOINT=claude-agents-dashboard`, on every session
launch and in `routineEnv`, so routine runs carry it too. The token-renewal turn (`token-refresh.ts`) does not; it is a few tokens.

Why it exists: anthropics/claude-code#97074 (opened 2026-09-25, no Anthropic reply as of 2026-10-27) measures `sdk-cli` and `sdk-ts` drawing on the
5-hour window ~1.7–2.9× faster per token than interactive labels, with the weekly limit reportedly unaffected, and a tool's *own* label measured at the
interactive rate. The variable is undocumented and Anthropic has not said whether the weighting is intended, so the switch is a deliberate, reversible
choice of the person running the server, not a default. What it will not do:

- **Name another client.** The label is a constant in `server/lib/entrypoint.ts`, not a `.env` value, so no setting can make a child report itself as
  `cli`, `claude-desktop` or `claude-vscode`.
- **Strand sessions.** `sessionSurface` reads `claude-agents-dashboard` as `dashboard` whatever the switch says now, so a session launched with it on keeps
  its pill and stays resumable after it is turned off.
- **Blend the window rates.** `rateSurface` keys on the billing label, not ownership, so these sessions count as interactive in the Usage rate split
  ([usage-rates](usage-rates.md#ratios-not-dollars)).

Measured 2026-10-27 on CLI 2.1.303: a `claude -p` run with the variable set stamps `claude-agents-dashboard` on every transcript record. Takes effect for
new launches after a server restart (`Config` is read at boot); installed routine jobs pick it up at the next reconcile.

## The permission ladder, and where the ceiling lives

Four permission modes, lowest to highest:

```
plan  <  acceptEdits  <  auto  <  bypassPermissions
```

(`PERMISSION_MODES` in `server/lib/spawn.ts`). `manual` and `dontAsk` aren't in the enum at all: `manual` has no TTY to prompt into, and `dontAsk`'s headless
behavior was never verified. This is a **policy** ladder, not a claim that each mode is a strict superset of the one below: `acceptEdits` auto-approves edits
but a Bash call that needs approval is refused headless ([§The question tool](#the-question-tool)), while `auto` classifies both. It's ordered by how much
unattended damage a launch under that mode can do.

A launch runs under the lower of what the request asked for and `SPAWN_MAX_PERMISSION`, which defaults to `auto`. A malformed value on either side ranks as
`auto`, never as the top. The ceiling is what actually bounds the feature's blast radius: raise it to `bypassPermissions` and a launch runs fully unsandboxed
with no prompts at all; leave it at the default and the worst a browser can ask for is `auto`.

⚠️ **A typo in the ceiling can still raise it.** `SPAWN_MAX_PERMISSION=Plan` (capital P) falls back to `auto`, two rungs above the intended `plan`. It is no
longer silent: the server warns at start and names the bad value (`toPermissionMode`, `server/lib/config.ts`), so read the log after changing it.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/lib/config.ts
    - client/src/components/SpawnPanel.tsx
    - client/src/components/SessionsView.tsx
    - client/src/lib/spawnOptions.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
