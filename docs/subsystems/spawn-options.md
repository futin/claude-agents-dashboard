# Spawn options

The flags and environment a launch can carry — the CLI mechanics they rest on, Remote Control, Close when done, the suggestion marker, the plugin trim and the
own entrypoint label, the question tool — and the permission ladder that bounds them all. Part of [spawn.md](spawn.md).

## Verified against the CLI (2.1.233)

Two mechanics this feature depends on were measured against the installed binary rather
than assumed from its docs:

- **`--session-id <uuid>` is honored end to end.** A minted uuid passed to `claude -p
  --session-id <uuid>` comes back as that exact `session_id` in the JSON result, and
  `~/.claude/projects/<dir>/<uuid>.jsonl` appears under that name. This is what lets
  `launch` (`server/lib/spawn.ts`) hand back a session id the instant the child is
  spawned — before any transcript exists — so the client can set its chat-drawer deep
  link to that id immediately (`SessionsView.tsx`'s `onLaunched` sets `chatId` right
  from the POST response). The drawer itself still waits: `chatSession`
  (`SessionsView.tsx`) resolves by finding that id in the next `/api/sessions` poll,
  so it opens once the transcript actually exists, not before — there's nothing to
  render before then, but the *id* is known and correct from the first response.
  When a payload newer than the launch still lacks the row — a project the saved filter hides, or a transcript not written yet — the drawer fetches
  `GET /api/sessions/:id/row` (`lib/chatRow.ts`): a `404` while that payload's `launching` lists the id waits for the next payload, and a `404` once it
  does not disarms `chatId` (#421). The payload on screen when `onLaunched` fires predates the launch, so it never triggers the fetch.
- **A prompt on stdin is never parsed as a flag.** `claude -p` reads argv the way
  nearly every CLI does: a value starting with `-`/`--` is a flag, never data,
  regardless of what it follows — a prompt beginning `--` passed *positionally* would be
  read as one. Measured directly: piping the prompt `--version is not a flag here; just
  reply with the single word OK` to `claude -p …` on stdin produced the reply `OK`, not
  a CLI-flag error. That's why `buildSpawnArgs` (`server/lib/spawn.ts`) never puts
  the prompt in argv at all — a prompt is untrusted free text a user typed, and
  `--dangerously-skip-permissions` is a perfectly ordinary-looking way to start a
  sentence — `launch` pipes it onto the child's stdin instead and ends the stream right
  after.

## Remote Control launches (opt-out)

> Where an RC session can and cannot be continued — including the verified fact that
> the desktop app shows it nowhere — is mapped in
> [session-surfaces](session-surfaces.md).

The form's **Remote control** switch (default on) adds `--remote-control` to the
argv. Verified against the same CLI build as the mechanics above: the flag combines
with `-p` cleanly, and the session then *registers with the account* while still
running on this machine — the Claude phone app can see and drive it, other local
sessions can reach it by its `-n` name over the messaging socket (`ListAgents` /
`SendMessage`), and the turn-end reply window keeps working unchanged on top. What it
does NOT do is put the session in any cloud sandbox — execution, transcript, and hooks
stay exactly as for a plain launch.

Parsing follows the fail-soft rule every optional field here obeys, with one
tightening: only a literal `true` turns it on (`b.remoteControl === true` in
`parseSpawnRequest`), so `"yes"`, `1`, or an absent field all mean off. The flag
follows `-n` in `buildSpawnArgs`, per that function's append-only ordering contract; only the `--append-system-prompt` and `--settings` pairs come after it.
Nothing else changes: the ceiling still clamps the permission mode
(registration adds a remote *driving* surface, not a wider *permission* surface), the
launch store watches the child the same way, and an account or org that refuses the
registration surfaces it as the CLI's own startup error through the ordinary
`failed`-entry path.

## Close when done (`oneShot`)

`SpawnRequest.oneShot: true` makes a launch end when its last turn does, instead of holding in the Stop hook's reply window for up to `answerSecs`. It is an
environment flag, not a CLI flag: `launch()` sets `CLAUDE_DASHBOARD_ONESHOT=1` in the child's env, `buildSpawnArgs` never sees it, and
`scripts/stop-notify-hook.sh` then takes `notify_fallback` (the "finished" push still goes out) where it would have held. Parsing is the same strict
`=== true` fail-soft rule as `remoteControl`.

- **The inherited value is always deleted first,** beside `CLAUDE_CODE_ENTRYPOINT` and for the same reason: a server started from inside a one-shot session's
  shell (one that ran `pnpm dev`) would otherwise hand the flag to every child it spawns and silently turn the hold off for launches that never asked.
- **Forced off on a resume.** Resuming is the act of wanting a conversation, so a resumed turn holds like any un-flagged launch.
- **The follow-up is Resume.** An ended one-shot session is still a `dashboard` row, so [§Resuming an ended session](spawn-resume.md#resuming-an-ended-session-resume) is the
  channel for anything asked after it closes.

The Git Sync button sends it on every launch (`syncRequest`); the launch form's **Close when done** row defaults off, because a free-typed prompt is the launch
most likely to want a follow-up. Only the Stop hold is skipped — `AskUserQuestion` ([§The question tool](#the-question-tool)) still reaches the dashboard, which git-sync's own decision
round relies on.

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

With the Shared `suggestionSource` setting on `marker` ([settings](settings.md)), `serveSpawn` sets `SpawnInput.suggestMarker` on the four headless
`launch()` calls it makes: the copy, the resume and both arms of the fresh one (trimmed and untrimmed). It reads the setting at launch time. The child
gets `--append-system-prompt SUGGEST_MARKER_PROMPT --system-prompt-snapshot off`, placed after every other flag and before the `--settings` pair, which stays
last. The prompt asks the session, when it ends a turn waiting on the user's decision or offering a next step, to make the last line its recommended reply
in the user's voice, 80 characters at most, as `<!-- suggest: … -->`, and never to mention it. `lib/suggest.ts` lifts it into the chat composer's Tab
suggestion ([chat](chat-panels.md#the-pinned-panels-own-shapes)). It is ignored with `kickoff` (a desktop launch moves to the app, which has wrap_up, so there is
never a second `--append-system-prompt`), and the desktop kickoff route and routine runs never set it.

`--system-prompt-snapshot off` is there for the same trap as the desktop kickoff's: without it the CLI records the appended prompt and a later resume would
inherit it after the setting changed back. Probed on claude 2.1.332 (2026-12-01, haiku): (a) a session started without the pair and resumed with it saw the
marker prompt (a test token was answered), and resumed again without it did not; (b) a session started with the pair and resumed without it did not see it.
So the marker reaches sessions launched or resumed after the setting switches to `marker`, and a resume after switching back carries no stale prompt.

## Plugin trim (`trimPlugins`)

A `POST /api/spawn` caller can ask for a **plugin-trimmed** headless session with `trimPlugins: true` (#586). `server/lib/plugin-trim.ts` writes a
settings file that switches off every enabled plugin not on backlog-manager's headless allowlist, plus the request's `keepPlugins`, and the child gets
`--settings <file>` as the last argv pair. A launch that does not ask is today's argv byte for byte. That covers every launch from the dashboard's own form
and every desktop launch, because `SpawnPanel` never sends the field. The callers meant to ask are backlog-manager's unattended dispatches. Sending the field
from them is backlog-manager's side of the work.

Why: every turn replays the plugin set's skill and agent descriptions. A probe on 2026-11-26 measured the per-turn preamble at ~50.1k input tokens
untrimmed against ~41.9k with only `backlog-manager`, `superpowers` and the `@builtin` plugins. On this machine on 2026-11-27, one `claude -p "reply ok"
--model haiku` turn in this repo read 54,384 tokens with 12 plugins and 102 skills untrimmed, and 51,561 tokens with 5 plugins and 68 skills trimmed.

**The file** is `<dashboardStateDir()>/.plugin-trim/<sessionId>.json` (`server/lib/paths.ts`, beside `.dashboard-settings.json`; gitignored). It holds
`{ "enabledPlugins": { "<id>": false, … } }` and nothing else. Only `false` entries are written, so an allowlisted plugin keeps whatever the other settings
sources say. It is **not merged with `settings.local.json`**: a dashboard spawn runs with `cwd = ref.path`, so the project's own local settings load
natively and flag settings layer on top. backlog-manager's orchestrator sessions run in a worktree and need that merge, and these do not. `--settings`
flags do not stack (only the last applies, futin/backlog-manager#625 probe 1), so argv carries exactly one. `buildSpawnArgs` takes the path as
`SpawnInput.settingsFile`, which only `serveSpawn` sets. `parseSpawnRequest` never carries a client-sent one.

**The deny map** (`denyMap`) switches off every inventory entry with `enabled: true` unless one of these holds:

- its id ends in `@builtin`. The match is by suffix, never by scope, so the desktop app's security and privacy plugins are never switched off;
- its bare name (before `@`) is `backlog-manager`, where the session's own skills live;
- an allowlist entry equals its full id or its bare name.

The allowlist is `headless.json`'s `plugins` plus the request's `keepPlugins`. An empty map writes no file and adds no flag.

**The inventory** is `claude plugin list --json` (`id`, `scope`, `enabled` per entry; 9 entries on this machine 2026-11-27, ~1 s). It is launched with
`config.claudeBin`, the project's path as cwd and `spawnEnv` — the env the child itself gets, whose `CLAUDE_CODE_PLUGIN_DIRS` decides the `@inline` entries.
The timeout is 5 s. The result is cached for 10 minutes per login folder and project path, because each account has its own plugins. The cache holds the
promise, so two launches racing on a cold entry share one
child. The 64 inventories used last are held (`INVENTORIES_MAX`, #948). A failure is not cached. A non-zero exit, a timeout, or output that is not a JSON array means no trim and one `console.warn`. The test seam is
`setPluginLister`.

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
   mtime (`existingTrimFile`). A resume without one is not trimmed, even if the request asks. Changing the plugin set mid-session changes the system
   prompt: the cached prefix is lost, and skills earlier turns used vanish. A copy gets the original's trim in a file of its own (`copyTrimFile`), or none when
   the original has none. Each write prunes trim files older than 30 days. A resume that late runs on a
   cold cache anyway, and simply goes untrimmed.
4. **No shared generator with backlog-manager.** backlog-manager's generator is a plain-JS `orchestrate.mjs` verb, and this server is zero-dep TypeScript
   that imports nothing from it. If #625's file shape changes, the validator rejects it and the dashboard stops trimming with a warn. That is the safe
   failure.

**Ordering in `serveSpawn`.** The inventory is the await only a trimmed fresh launch has. Every headless launch also awaits the pin warms and `probeSpawn`, and
a copy awaits the original's `sessionStatus`. All of them run **before the `MAX_LAUNCHING` check**, so the check and `launch()` stay one synchronous step. Two
concurrent trimmed POSTs therefore cannot both pass the rail while one waits on the inventory. The
trim file is named by the session id, so a trimmed fresh launch mints the id in `serveSpawn` and hands it to `launch()` as `freshId`. A resume's id is
untouched. The file is written after the cap passes, so a refused launch leaves none behind.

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
  ([usage-ledger](usage-ledger.md#the-ledger-libusage-ledgerts)).

Measured 2026-10-27 on CLI 2.1.303: a `claude -p` run with the variable set stamps `claude-agents-dashboard` on every transcript record. Takes effect for
new launches after a server restart (`Config` is read at boot); installed routine jobs pick it up at the next reconcile.

## The permission ladder, and where the ceiling lives

Four permission modes, lowest to highest:

```
plan  <  acceptEdits  <  auto  <  bypassPermissions
```

(`PERMISSION_MODES` in `server/lib/spawn.ts` — array-index order **is** the
ordering). `manual` and `dontAsk` aren't in the enum at all: `manual` stalls headless by
definition — there is no TTY for it to prompt into — and `dontAsk`'s headless behavior
was never verified. This is a **policy** ladder, not a claim that each mode is a strict
superset of the one below: `acceptEdits` auto-approves edits but still stalls headless
on the first Bash prompt, while `auto` classifies both. It's ordered by how much
unattended damage a launch under that mode can do.

Two independent inputs feed `clampPermission(requested, ceiling)` (`spawn.ts`): what
the launch form asked for, and `config.spawnMaxPermission` — the `SPAWN_MAX_PERMISSION`
env var, defaulting to `auto`. The function returns whichever is *lower* on the ladder,
and an unrecognized value on **either side** — including `undefined` — falls back to
`auto` rather than to the top, so a malformed value can only ever make the result less
permissive, never more. The ceiling is what actually bounds the feature's blast radius:
raise it to `bypassPermissions` and a launch runs fully unsandboxed with no prompts at
all; leave it at the default and the worst a browser can ask for is `auto`.

⚠️ **A typo here used to fail open.** `SPAWN_MAX_PERMISSION` is validated at
config-load time by `toPermissionMode` (`config.ts`), which sits beside the existing
`toPosInt`/`toBool` coercers but behaves differently on purpose: an unrecognized value
doesn't silently become the fallback the way a bad `MAX_SESSIONS` would — it still falls
back to `auto`, but it also `console.warn`s naming the bad value. This is the one knob
that bounds the whole feature's blast radius, and `SPAWN_MAX_PERMISSION=Plan` (capital
P, a plausible typo) used to reach a bare cast straight to `PermissionMode` — which
meant the ceiling *silently rose* from an intended `plan` to `auto`, two rungs up the
ladder, in the permissive direction, with nothing printed anywhere. An absent or empty
value is still the ordinary "unset" case and stays silent, the same "empty means
default" rule every other optional value in `config.ts` follows — the warning is only
for a value that's *present and wrong*.

The client never gets to discover the ceiling by trial and error: `HealthResponse`
carries both `spawnAvailable` (is the feature on at all) and `spawnMaxPermission` (the
ceiling itself — not a secret, a policy value), and `SpawnPanel`'s permission `<select>`
(`allowedPermissionModes` in `client/src/lib/spawnOptions.ts`) lists only modes at or
below it. The alternative — offering all four and letting the server silently downgrade
the choice — was tried and rejected during review: a user picking `bypass permissions`
and quietly getting `auto` back with no feedback is worse than not offering the choice
at all.

The client's `MODELS`/`EFFORTS`/`PERMISSION_MODES` (`client/src/lib/spawnOptions.ts`) are a copy, not an import, because the FE/BE boundary is `shared/types.ts`
alone; `test/spawn/spawn-options.test.ts` keeps them honest by asserting byte-for-byte equality against the server's arrays.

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
