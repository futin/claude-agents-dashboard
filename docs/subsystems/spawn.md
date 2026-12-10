# Spawning a new session (the fourth session write path)

The Board card's **+ New session** button starts a brand-new Claude Code session from the
dashboard: pick a recent (or pinned) project, write or dictate a prompt, tap `Launch`. The server
spawns a detached, headless `claude -p` in that project's directory; the session
appears in the list a poll or two later (usually under 3s), and from then on it's an
ordinary row — you keep talking to it with the [reply window](remote-message.md) that
already exists for every session.

⚠️ **That last clause has a host-side prerequisite, and it is easy to miss.** The reply
window only holds if the `Stop` entry in `~/.claude/settings.json` carries a `timeout`
high enough to cover it — `"timeout": 630`, exactly as
[remote-message's install step](remote-message.md#install) specifies. The CLI kills a hook
when its `timeout` elapses, so a missing or too-low value ends the held turn mid-wait: the
session simply stops, and a reply that lands afterwards finds nothing (404 → the panel
says "gone"). Nothing about spawning changes that — it inherits the window as-is — but a
launch you intended to keep talking to degrades to one-shot, which is the difference
between this feature and half of it. **Check that entry before relying on the round
trip**; the ask (`PreToolUse`/`AskUserQuestion`) and plan hooks having `630` does not imply
`Stop` does. This is the design spec's Risk 4. Editing that file is a host-side step, on
purpose outside this repo.

The three earlier session write paths — [remote-answer](remote-answer.md),
[remote-plan](remote-plan.md), [remote-message](remote-message.md) — are all
**hook-held**: a session is already running, a hook blocks on something, the browser
resolves it. The dashboard has never *initiated* anything; it has only ever answered
what a session raised. Spawn inverts that, and that inversion is the whole security
story below — this turns a read-mostly monitor into a remote code-execution surface.
The mitigating argument is that remote-message already lets a phone hand a *running*
session brand-new instructions, so the marginal capability here is "without needing one
to already be running" rather than a wholly new class of power — but the feature still
ships off by default, and the ceiling on how much damage it can do lives on the host,
never in the browser.

## Why headless `-p`, not a terminal

`open -a Terminal`/`osascript` would give you a session you can walk up to and type
into. It also needs the Mac awake with a live GUI session — and away from the machine,
which is the only case this feature exists for, you cannot see or drive a TUI at all.
Headless `-p` runs anywhere the server itself runs, writes an ordinary transcript like
any other session, and — because it fires the same global hooks a terminal session
does — inherits remote `AskUserQuestion` and the `Stop` reply window for free. Neither
of those features had to be taught about spawned sessions; they just work, because a
headless run looks like any other run to the hooks that matter. One deliberate exception
since: the reply window's *at-desk* gates do not apply to headless runs — the hook skips
its idle check and the server's idle sweep skips their holds, because sitting down at the
keyboard gives you no terminal to continue this session in (see
[remote-message](remote-message.md#the-released-status-and-the-idle-sweep)). "For free" means
*inherited*, not *guaranteed*: whatever those hooks are (or aren't) configured to do on
this host is what a spawned session gets — see the `Stop` `timeout` warning at the top.

The cost: a headless run has no TTY, so a permission prompt has nowhere to go. That's
what forces a permission-mode *decision* on every launch (below), rather than leaving it
at whatever the CLI defaults to.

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

The form's **remote control** checkbox (default on) adds `--remote-control` to the
argv. Verified against the same CLI build as the mechanics above: the flag combines
with `-p` cleanly, and the session then *registers with the account* while still
running on this machine — the Claude phone app can see and drive it, other local
sessions can reach it by its `-n` name over the messaging socket (`ListAgents` /
`SendMessage`), and the turn-end reply window keeps working unchanged on top. What it
does NOT do is put the session in any cloud sandbox — execution, transcript, and hooks
stay exactly as for a plain launch.

Parsing follows the fail-soft rule every optional field here obeys, with one
tightening: only a literal `true` turns it on (`b.remoteControl === true` in
`parseSpawnRequest`), so `"yes"`, `1`, or an absent field all mean off. The flag is
appended last in `buildSpawnArgs`, after `-n`, per that function's append-only
ordering contract. Nothing else changes: the ceiling still clamps the permission mode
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
- **The follow-up is Resume.** An ended one-shot session is still a `dashboard` row, so [§Resuming an ended session](#resuming-an-ended-session-resume) is the
  channel for anything asked after it closes.

The Git Sync button sends it on every launch (`syncRequest`); the launch form's **Close when done** row defaults off, because a free-typed prompt is the launch
most likely to want a follow-up. Only the Stop hold is skipped — `AskUserQuestion` and permission prompts still reach the phone, which git-sync's own decision
round relies on.

## The suggestion marker (`suggestMarker`)

With the Shared `suggestionSource` setting on `marker` ([settings](settings.md)), `serveSpawn` sets `SpawnInput.suggestMarker` on the three `launch()` calls it
makes for the dashboard's own form: the resume call and both arms of the fresh one (trimmed and untrimmed). It reads the setting at launch time. The child
gets `--append-system-prompt SUGGEST_MARKER_PROMPT --system-prompt-snapshot off`, placed after every other flag and before the `--settings` pair, which stays
last. The prompt asks the session, when it ends a turn waiting on the user's decision or offering a next step, to make the last line its recommended reply
in the user's voice, 80 characters at most, as `<!-- suggest: … -->`, and never to mention it. `lib/suggest.ts` lifts it into the chat composer's Tab
suggestion ([chat](chat.md#the-pinned-panels-own-shapes)). It is ignored with `kickoff` (a desktop launch moves to the app, which has wrap_up, so there is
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
The timeout is 5 s. The result is cached per project path for 10 minutes. The cache holds the promise, so two launches racing on a cold entry share one
child. A failure is not cached. A non-zero exit, a timeout, or output that is not a JSON array means no trim and one `console.warn`. The test seam is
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
   prompt: the cached prefix is lost, and skills earlier turns used vanish. Each write prunes trim files older than 30 days. A resume that late runs on a
   cold cache anyway, and simply goes untrimmed.
4. **No shared generator with backlog-manager.** backlog-manager's generator is a plain-JS `orchestrate.mjs` verb, and this server is zero-dep TypeScript
   that imports nothing from it. If #625's file shape changes, the validator rejects it and the dashboard stops trimming with a warn. That is the safe
   failure.

**Ordering in `serveSpawn`.** The inventory is the one await past parse. It runs after `probeSpawn` and **before the `MAX_LAUNCHING` check**, so the
check and `launch()` stay one synchronous step. Two concurrent trimmed POSTs therefore cannot both pass the rail while one waits on the inventory. The
trim file is named by the session id, so a trimmed fresh launch mints the id in `serveSpawn` and hands it to `launch()` as `freshId`. A resume's id is
untouched. The file is written after the cap passes, so a refused launch leaves none behind.

## Two writers on one transcript (2.1.259)

Everything the resume guard above does rests on one measured fact: **the CLI has no lock of
its own.** Measured 2026-09-05 against 2.1.259, two probe sessions, same method as the
2.1.233 mechanics.

- A second `claude -p --resume <id>` against a *live* id starts normally, appends to the
  same `<id>.jsonl`, prints its result and exits 0. No refusal, no lock, no new transcript.
- **During the post-turn linger this is benign**: the second writer's records chain onto
  the first's last uuid, one valid linear chain, and the first writes nothing more.
- **Mid-turn it forks the chain.** With the first process running sequential tool calls,
  one record ends up with two `parentUuid` children and both processes keep appending to
  the one file in write order, so the branches physically interleave. The CLI also injects
  its own `"Continue from where you left off."` prompt when the transcript it loaded ends
  on a `tool_use` with no result.
- **No byte-level corruption.** Appends are whole-line; nothing is torn or overwritten.
- **The damage is silent branch loss.** A later `--resume` chains onto the last record in
  *file* order and loads only that branch: the other branch's whole exchange stays in the
  file and is gone from the conversation forever.
- **And the dashboard then disagrees with the CLI about what the conversation is.** No
  reader here follows `parentUuid` (`isSidechain` is the only chain field anything touches
  — `server/lib/analyze.ts`, `server/lib/chat.ts`), so the chat drawer renders both
  branches as one linear thread and the token figures sum two divergent contexts.

Fixing this is a guard, not a repair — there is nothing to un-fork afterwards.

## Resuming an ended session (`resume`)

The spawn path's first extension, and the one its own accepted-limits list predicted: a
dashboard session whose turn is over — the [reply window](remote-message.md) expired, was
released, or hit the CLI's 8-block cap — is not a dead end anymore. The chat drawer of an
ended `dashboard`-surface session offers a **resume composer** (`ResumePanel`): type a
follow-up, tap *resume session*, and `POST /api/spawn` relaunches the same session with
`SpawnRequest.resume: <sessionId>`.

Measured against the CLI (2.1.233), same method as the mechanics above:

- **Plain `--resume <id>` keeps the session id and appends to the same transcript.** The
  resumed run's JSON result reports the *original* `session_id`, the same `.jsonl` grows,
  and the model demonstrably recalls the earlier turns. That is what makes the feature
  cheap: the existing row wakes up on the next poll, the open drawer live-tails the
  continuation, and nothing downstream needed teaching.
- **`--session-id` must NOT accompany `--resume`** — the CLI refuses the pair outright
  unless `--fork-session` is added, and a fork (new id, new row) is exactly what resume
  must not do. `buildSpawnArgs` therefore swaps `--session-id <id>` for `--resume <id>`
  and changes nothing else.

The request reuses the launch machinery wholesale — same toggle/probe/token/cap gates,
same permission ladder and ceiling, prompt still stdin-only — with these differences:

- **`resume` rejects when present-but-malformed** (400 `bad resume id`), the opposite of
  the cosmetic fields' drop-don't-reject rule: silently ignoring it would start a fresh
  session somewhere the user never asked for.
- **Membership check against enumerated transcripts, never a path.** The id is matched
  through `resolveTranscript(projectsRoot(), rid)` (`server/lib/transcript-listing.ts` over the held listing, else `scan.ts` `findTranscript` — the enumerated file names
  compared with that id, newest file winning, so a session split across two project dirs
  resolves to the half it is actually writing); `unknown session` otherwise. The child's
  cwd is the *transcript's own* `cwd` — `body.project` is ignored.
- **`dashboard`-surface only** (`sessionSurface(entrypoint) === 'dashboard'`, i.e.
  `sdk-cli` or `claude-agents-dashboard`): a terminal session is terminal-owned, and resuming one here could race a
  still-open interactive session on the same transcript. 400 `only dashboard sessions can
  be resumed`.
- **The folder must still exist** (headless only). A recorded `cwd` that is no longer a directory — an `/improve` round's worktree, removed when its
  loop ends, is the common case — is 400 `FOLDER_GONE` up front. Without the check the child spawned into it and Node reported the missing cwd as
  `spawn claude ENOENT` on a red failed row. A hand-over carries no folder and skips it.
- **Alive sessions 409.** Three questions, because a held socket is only one way to be
  alive and none of the three answers the whole set (`session is still running` for all of
  them; a resume already in flight for that id is `already resuming` instead):
  1. a held question, plan, or reply window (`getPending*`);
  2. `hasLiveChild(rid)` — the launch store, **exact but scoped to children this process
     spawned**: a post-turn `claude -p` lingers (measured 90s+) holding no socket at all,
     and the store still knows it is up;
  3. `liveSessionIds()` (`server/lib/scan.ts`) — a `ps -Ao pid=,args=` scan for
     `--session-id <id>` / `--resume <id>`, **inexact but unscoped**: the fallback for a
     session started from a terminal, from a second dashboard, or before the last restart,
     none of which the store can see. It returns `null` when `ps` cannot run, and a `null`
     never refuses — the opposite direction from the live-cwd gate's fail-open, which only costs a
     badge colour. Neither check can see a session whose argv carries no id at all. It forks its own synchronous `ps` on each resume POST rather
     than read the poll's shared probe, which can be up to 1 s old and miss a session launched inside that second.

  The client-side gate (`resumeEligible`, `client/src/lib/resume.ts`) hides the composer
  while anything is held, while `working`, whenever `Session.stopState` is present
  (i.e. this server holds a live child), and whenever `Session.processLive` is (below) —
  but the server checks are the boundary, the gate is UX. `incomplete` stays eligible on purpose: it is the ordinary "your turn" state and
  the reason the feature exists.
- **`name` and `--remote-control` are forced off** on a resume: renaming or
  account-registering a *resumed* session are unverified CLI combos, so they are never
  sent. `oneShot` is forced off too, so a resumed turn holds for a reply ([§Close when done](#close-when-done-oneshot)).
  `model`/`effort`/`permissionMode` pass through as usual when the request names them.
- **An unnamed `effort` falls back to the session's own, not the CLI's.** `claude -p --resume` with no `--effort` runs at the CLI default, medium on
  2.1.295 and 2.1.303 (read off this machine's transcripts 2026-10-25: six sessions launched at high dropped to medium at the first resume). The
  composer sends no effort, so the server reads the newest main-chain assistant record's `effort` (`lastSessionEffort`, `server/lib/transcript.ts`)
  and passes it when it is one of `EFFORTS`. A request that names an effort wins; a transcript whose 256KB tail holds no such record gets no flag,
  as before. `model` gets no such fallback; whether a bare `--resume` keeps the session's model is unmeasured.
- **An unnamed `permissionMode` falls back to the session's own, under today's ceiling** (#674). Parse turns an absent mode into `auto`, so a session
  launched as `plan` or `acceptEdits` used to come back from a composer follow-up with more permissions, and a `bypassPermissions` one with fewer. The
  server reads the CLI's `permissionMode` off the newest top-level main-chain `user` record in the 256KB tail, else the first in the 16KB head (a long
  `-p` turn can push the launch prompt out of the tail) — `lastSessionPermissionMode`, `server/lib/transcript.ts` — and, when it is one of
  `PERMISSION_MODES`, passes `clampPermission(recorded, spawnMaxPermission)`: a session launched under a higher ceiling resumes at today's. A recorded
  `default` or `dontAsk` resumes at `plan` (#764): those sessions ran with a person approving each tool, or with no tool past the read-only ones, so
  parse's `auto` was an escalation, and `plan` is the one rung that grants nothing they lacked — the dashboard's plan approval still drives it. A request
  that names a mode wins; an unknown value or no record keeps parse's `auto`-or-ceiling, as before (`resumePermission`, `server/lib/spawn.ts`).

**The store treats a resume entry specially.** Its id names a transcript that already
exists, so `adoptLaunched` skips it — adoption-on-scan would delete the entry on the first
poll and swallow any failure before the UI could render it. A resume entry leaves the
store the ordinary ways instead: a clean (code 0) exit while still `launching` — its transcript was on disk before the child started, so nothing is left to
adopt (#675) — `LAUNCH_TTL_MS` (60s) while `launching`, `FAIL_TTL_MS`
after a failure, or `stopSession`. Two visible consequences: a `launching` resume whose child is still running holds one
of the `MAX_LAUNCHING` slots for its first `RESUME_RAIL_MS` (3s) only — it counts toward the accident rail, since it is a real process, for the same
window a fresh launch holds before adoption, then leaves the count while its entry lives on for the per-id 409 `already resuming` and the TTL (#764;
counting it for its whole `launching` life let a few long resumes a minute answer the next launch 429) — and the client (`SessionsView`, through `phantomRows` in `client/src/lib/filterSort.ts`) hides a
`launching` resume phantom — the real row is the progress indicator — while still
rendering a `failed` one, which is the only signal a broken resume gets
(`LaunchingSession.resume` carries the flag across the contract).

⚠️ **The transcript's `entrypoint` decides resumability, and the *child's environment*
decides the entrypoint** — so `launch()` strips `CLAUDE_CODE_ENTRYPOINT` from the env it
hands the child. A server started from inside another Claude Code context (a desktop-app
terminal, a Claude-driven shell) carries that marker, and a child that inherited it
stamped it into the transcript instead of `sdk-cli` — losing the `dashboard` pill and
refusing to resume. Observed directly during this feature's verification (with the
variable: `claude-desktop`; without: `sdk-cli`), then fixed at the spawn site rather than
left as a "run from a plain shell" footnote, because the wrong stamp is silent until the
day a resume fails. The strip covers only sessions this dashboard launches: transcripts
written *before* the fix by a marker-carrying server stay `local` and stay unresumable —
the stamp is in the file, not recomputed.

### Own entrypoint label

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
  ([usage-limits](usage-limits.md)).

Measured 2026-10-27 on CLI 2.1.303: a `claude -p` run with the variable set stamps `claude-agents-dashboard` on every transcript record. Takes effect for
new launches after a server restart (`Config` is read at boot); installed routine jobs pick it up at the next reconcile.

## A spawned row says `dashboard`

Once the launch is adopted it is an ordinary row — which was the problem: nothing on it
said that this session appears in **no other list**, not the desktop app's sidebar (RC or
not), not `claude.ai`. So `Session.surface`
(`local | dashboard | cloud`) carries that, and a `sdk-cli` transcript — what `-p` writes
— renders a cyan `dashboard` pill on the row and in the chat modal's sidecar facts, until the desktop app imports the session (`desktopOwned`).
A failed hand-over relabels it `hand-over failed` (`handOverFailed`).

It is derived from the transcript's `entrypoint` field, not from this module's store: the
store drops an entry at adoption by charter, and a mark that vanished three seconds after
launch (or on the next `tsx watch` restart) would be worse than none. The consequence is
that `dashboard` means *headless*, not *launched here* — any other SDK launcher on this
machine reads the same, and the pill's claim is still true for it. Full rules, including
why the newest record wins, are in [session-surfaces](session-surfaces.md#what-the-dashboard-says-about-it-the-dashboard-pill).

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

## Project selection is a membership check, never a path

`SpawnRequest.project` is a `dirName`, resolved through the same `resolveProject`
[configs](configs.md) already uses for its own `dirName` query param, against
`listRecentProjects`'s enumerated list (`server/lib/management.ts`) — never
joined into a filesystem path. That list includes every pinned project whatever its age (#161),
so a pin is what makes a project past `LOOKBACK_HOURS` launchable; the sheet's `Not listed? Show
older projects` disclosure pins one and selects it. A pin does not reach past the list's other filters, though: a cwd Claude made for itself (a
scratchpad, a scratch workspace, a dir under `~/.claude`; `pinResolveOptions` passes `defaultClaudeRoots()`) or one inside a `worktrees` / `.worktrees` dir
(`isListedProjectPath`) is on no list, pinned or not, so it cannot be launched into. An unknown name is a 400, not a lookup that might escape
somewhere unexpected. The project's `cwd` (read off its own most-recent transcript, not
user input — its launch cwd, not whatever that session later chdir'd into) becomes the
child's working directory; there is no free-text cwd field, on
purpose — it would violate this exact guarantee.

## The store's charter — deliberately narrow

`server/lib/spawn.ts` keeps a RAM-only map of launches still being watched. Its entire
job: **explain the first few seconds of a launch, and report ones that never became a
real session.** It is explicitly not a session registry — the transcript stays the
single source of truth, the same division that keeps `pending.ts`/`plans.ts`/
`messages.ts` small.

- **Two *public* states.** `LaunchingSession.state` is `'launching' | 'failed'` — there
  is still no `'adopted'` value on the wire. Internally the entry now has a third,
  `'running'`, which adoption transitions it *into* rather than deleting it (see
  [Stopping a spawned session](#stopping-a-spawned-session)); `listLaunching` skips those
  entirely and `toPublic` is never called for one, so the shared contract is unchanged.
  `serveSessions` calls `adoptLaunched(ids)` with the freshly-scanned session ids before
  it calls `listLaunching()`, so an id that just showed up on disk stops being reported as
  `launching` in the same response. A `launching` non-resume entry the filtered rows did not
  cover is checked against its own transcript (`launchRowIds`, `scan.ts`) and adopted when it
  makes a row, so a `?project=` filter that hides the project cannot hold it to the TTL (#471).
- **No reaper — unlike the other three stores.** `pending.ts`, `plans.ts`, and
  `messages.ts` each run their own timer, because something has to fire even when
  nobody is reading. This store has no timer at all: `listLaunching(now)`
  (`spawn.ts`) evaluates expiry lazily, on the same call the client already makes
  every 3 seconds. `LAUNCH_TTL_MS` (60s) ends a `launching` entry nothing ever adopted —
  *promoting* it to `running` if its child is still alive, deleting it only if the child
  is gone; `FAIL_TTL_MS` (5 min) drops a `failed` one so a phone that never looks doesn't
  accumulate them. Nothing needs to fire without a reader, so nothing does. The one
  exception is the SIGKILL escalation a stop arms — `unref()`ed, and cleared the moment
  the child exits on its own.
- **Failure is idempotent and can arrive from four places.** A synchronous throw from
  the spawner, the child's own `'error'` event (e.g. a typo'd `CLAUDE_BIN` — an async
  ENOENT the cached probe can't catch), an `'error'` on the `stdin`/`stderr` streams
  themselves (each stream is its own `EventEmitter`; an unhandled `'error'` there takes
  the whole dashboard process down independently of the child's own handler), and a
  nonzero or signal-killed `'exit'`. All four route through the same `fail()`
  (`spawn.ts`), which no-ops if the entry is already gone — so a failure event
  arriving after a stop can never resurrect a deleted entry. A `running` entry is
  **deleted before `fail()` is consulted at all**: a session that worked for an hour and
  then exited nonzero is over, not a launch that failed, and reporting it as one would put
  a red phantom row on the board for something that plainly worked.
- **A clean exit is left alone.** Exit code 0 before adoption doesn't mark the entry
  failed — a fast run (a one-line haiku prompt, say) can finish before the next scan
  ever sees it, and at that point the transcript is what matters, not the exit. The
  entry just sits `launching` until adoption or the TTL catches it — and both drop it
  rather than promote it, since its child is already dead: a `running` entry for a dead
  child was never removed, and kept the desktop hand-over waiting out `HANDOVER_MAX_MS` (#521).
- **`PROMPT_PREVIEW_CAP` (120 chars) and `STDERR_TAIL_CAP` (2048 chars) bound the
  store's memory** regardless of prompt length or how much a crashing process writes to
  stderr. The full, untruncated prompt still reaches the child's stdin — only the
  store's own display copy is cut.

## Stopping a spawned session

**A session this dashboard spawned can be stopped from its row, at any point in its life** —
not just during the ~3s pre-adoption window the original endpoint reached. Expand the row and
the control is under the panel: `Stop session`, then `Really stop?`. The chat drawer's sidecar carries the same control
(`sessions/SessionStopControl.tsx`, see [chat](chat.md)).

### The lifecycle: `launching → running → gone`

The store keeps the live `ChildProcess` handle for as long as the child lives. That is the
whole of the widening, and it is what makes a later stop possible at all.

| From | To | Trigger |
|---|---|---|
| `launching` | `running` | `adoptLaunched(ids)` sees the id on disk — **non-resume launches only**, **and the child is still alive** |
| `launching` | deleted | `adoptLaunched(ids)` sees the id on disk with the child already gone (#521) |
| `launching` | `running` | `listLaunching(now)` passes `LAUNCH_TTL_MS` **and the child is still alive** |
| `launching` | deleted | past `LAUNCH_TTL_MS` with the child already gone |
| `launching` | deleted | the child of a **resume** entry exits 0 (#675) — a fresh launch's clean exit waits for adoption or the TTL instead |
| `running` | deleted | the child's `'exit'`/`'close'`, whatever the code |

**Two routes in, and the split is load-bearing.** A resume's id names a transcript that
existed *before* its child did, so seeing it in a scan proves nothing about the process —
adopting on the first poll would swallow a launch failure the user never got to see. Resume
entries therefore keep their `adoptLaunched` skip and reach `running` from the TTL end
instead. **Consequence, accepted and stated: a resumed session is not stoppable for its
first `LAUNCH_TTL_MS` (60 s).** The TTL route also stops a non-resume launch the scan window
never happened to show from silently losing its handle.

A `running` entry is never reported by `listLaunching` (it already has a real row from the
scan — a second one would be a phantom) and is never TTL'd (its handle is the point; it
leaves when the child exits, not when a clock runs out).

**One id can name two children, so no handler trusts an id alone.** A resume reuses the
transcript's id on purpose, and the store is keyed by id — it cannot hold two entries for
one session. Every handler `launch` registers closes over the *id* and re-looks the entry up
when it fires, so a first child's late `'exit'` would otherwise reach whatever entry that id
names by then and delete it, taking a live, working session's handle with it. Two guards:

- `serveSpawn` refuses the second launch in the first place — `hasLiveChild(rid)` → 409
  `session is still running`. A held question/plan/reply socket was never the only way to be
  alive; a session mid-tool-call, or lingering after its turn, holds nothing at all.
- `dropIfRunning` and `fail` take the child they were registered for and no-op unless
  `entry.child === child`. Defence in depth, and it makes every handler immune to id reuse
  rather than only the path the guard covers.

What the CLI itself does with two writers on one transcript is measured above — it does
*not* refuse, so these guards are the only thing standing there
([two writers](#two-writers-on-one-transcript-21259)).

### One guarded helper does every signal

`signalGroup` is the only thing that signals a process *group*, and it refuses unless
**all four** hold. (It is not the only signal in the codebase: `stopSession`'s `launching`
branch kills the handle alone — see [The two routes](#the-two-routes).)

| Clause | Why |
|---|---|
| `typeof pid === 'number'` | an absent pid coerces to 0 — see the next row |
| **`pid > 1`** | POSIX `kill(0, sig)` signals **every process in the caller's own group** — with a pid of 0 that is this dashboard *and the terminal that started it*. `1` is init. |
| `exitCode === null` | the child has not already been reaped |
| `signalCode === null` | …nor already been killed; each code covers a different kind of death, so either alone misreads the other as still-alive |

The pid is negated in exactly one line, so `process.kill(-pid, …)` reaches the CLI *and*
everything it started. `test/spawn/spawn.test.ts` mutation-proves both the `pid > 1` clause and the
liveness clause: with `pid > 1` removed, the suite goes red showing the killer called with
`pid: -0`.

The rule the whole feature rests on: **only ever signal a process this server spawned and
still holds a handle to.** No pid from a request body, no `ps` scan.

### SIGTERM, then SIGKILL after `STOP_GRACE_MS`

`stopSession` records the request, SIGTERMs the group and arms a 5-second escalation to
SIGKILL. A second tap is idempotent — it re-signals nothing and does not push the deadline
back. `escalateStop` fires only if the entry still exists, is `running`, was actually asked
to stop, the grace has elapsed, and the child is still alive.

**The armed timer is never vetoed by the wall clock.** Its callback passes `escalateStop` the due time (`stopRequestedAtMs + STOP_GRACE_MS`) instead of
re-reading `Date.now()`: timers run on the loop's monotonic clock, and a wall clock read even a few ms ahead of it — an early fire, a WSL2 clock step — used to
fail the grace check, drop the SIGKILL, and leave a SIGTERM-ignoring CLI saying `stopping…` until Force stop (bug-28). As a backstop that does not depend on one
timer, `stopStates()` — run by every 3-second sessions poll — calls `escalateStop` for each `stopping` entry whose child is still alive, so any escalation lost
some other way finishes on the next poll. Both steps log one `[dashboard] stop:` line (the group SIGTERM with id and pid; the escalation's SIGKILL or its
refusal), so a repeat is decidable from the server output rather than transcript forensics.

`STOP_GRACE_MS` is an exported constant, not a config setting, for the reason `LAUNCH_TTL_MS`
and `MAX_LAUNCHING` are: an env var would drag `.env.example`, `README.md`,
`docs/workflows/configuration.md` and `config.ts` along for a number nobody tunes. 5 seconds,
not 30: the grace is not "let real work finish" — the user pressed Stop — it is only "let the
CLI flush and exit on SIGTERM before we SIGKILL it".

**Measured, not assumed** (2026-09-05, this machine, one real `claude -p` per run):

| Signal to `-pgid` | Group at signal time | Fully reaped in |
|---|---|---|
| `SIGTERM` | 6 processes — the CLI, Playwright MCP, 2 codegraph binaries, 2 node | **1101 ms** |
| `SIGKILL` | 6 processes, same shape | **585 ms** |

So the group negation does reach MCP servers and tool grandchildren, and the CLI honours
SIGTERM comfortably inside the 5-second grace — the escalation is cover for a hang, not the
normal path. This closes the "grandchildren survive a stop" gap the pre-adoption endpoint
documented as the spec's Risk 3.

### `stopState`, and why it is absent rather than false

`stopStates()` is injected into the scan the same way `messageSessionIds()` is, and
`Session.stopState` is set only for ids it holds. **Absent means not stoppable**, which is
the honest encoding for three real cases: a terminal-started session (nothing here ever had
its pid), a resume inside its 60-second window, and anything spawned before the last
dashboard restart. The UI renders no Stop control in any of them — offering one that could
not work would be worse than offering none.

### Stop marks: a stopped row reads dead even in a shared cwd

A Stop mid-turn leaves the transcript recent and unfinished, and the scan's liveness gate is per cwd ([sessions](sessions.md)), so when another `claude`
runs in the same folder the row read `working` until `ACTIVE_WINDOW_MIN` passed, and the drawer offers resume only to `idle`/`incomplete`. So the store
keeps `stopped: Map<sessionId, ms>`: `dropIfRunning` stamps the exit time when the entry had a graceful (`stopRequestedAtMs`) or force (`forceStopped`)
stop behind it, and a stop of a still-`launching` entry stamps the stop time, since no exit handler sees that entry again. `stoppedSessions(now, ttlMs)`
prunes marks older than the active window and hands the rest to the scan as `ScanOptions.stoppedAt`, from both `scanSnapshot` and the row-by-id route
(`serveSessionRow`, whose `liveCwds` is null so nothing else there could say the process is gone). A row is dead while its newest record is no newer than
its mark; a resume writes newer records, and `launch` drops the id's mark outright. A session that exits on its own gets no mark. RAM-only on purpose: a
restart drops the marks, and the row falls back to the per-cwd gate for at most the rest of one active window.

Note one poll of latency by construction: `serveSessions` scans *then* adopts, so a freshly
spawned row carries no `stopState` until the following poll. That ordering exists so a launch
is never reported as both a `launching` phantom and a real row in one response.

⚠️ **The restart hole stands, and is now surfaced instead of hidden.** The handle lives only
in this process's RAM. `detached: true` + `unref()` is deliberate — `pnpm dev` runs `tsx
watch` and restarts the API on every file save, and a long unattended run should survive
that — so there is **no shutdown reaper**, and killing spawned children on restart would be a
regression, not a fix. Persisting pids instead was refused: pids are reused, a stale record
is indistinguishable from a live one, and the failure mode is signalling an innocent process.
After a restart the row simply carries no `stopState` and shows no button; ending that
process is a terminal job (`kill <pid>`).

### `processLive`, the live process this server cannot signal

`stopState` covers exactly the children this process still holds a handle for. Any other live headless `claude -p` — an orchestrator or routine run, a second dashboard,
or **anything spawned before the last restart** (`tsx watch` restarts the dev API on every server-side edit) — carries no `stopState`, reads `idle`/`incomplete` once its
turn ends, and used to get the resume composer, whose POST then met the `ps` scan's 409. A pending background `Monitor` is the usual reason the process outlives its turn.

The poll's shared process probe (`probeProcesses`, [sessions](sessions.md)) therefore runs the same `ps -Ao pid=,args=` scan beside its other two children
(`skipProcScan` skips it, an injected `ScanOptions.liveSessionIds` replaces it) and `sessionFromRef` sets `Session.processLive` to `true` for a `dashboard` row with no `stopState` whose id is in it. Absent,
never `false`, like `stopState`, and absent on a `null` probe: that fails open, so the server-side 409 stays the safety net. `resumeEligible` returns `false` for it, and
`ChatDrawer` shows a `still running` note in the composer's place (`stillRunningNote`); the composer returns by itself on the first poll after the process exits. The
409 itself reaches the user as the same plain sentence (`resumeErrorText`), for the up-to-3s gap between a poll and a click. There is no Stop control for these rows:
signalling a pid read off `ps` is a new security surface (pid reuse, killing by pattern).

### The two routes

`POST /api/sessions/:id/stop` is what the button calls. `POST /api/spawn/:id/stop` keeps its
route and its documented behaviour but now delegates to the same `stopSession`, so there are
two endpoints and one behaviour.

- An **absent or empty body is normal**, not a 400 — the common request is a bare POST. Only
  a body that is present *and* unparseable is refused.
- `force` is honoured on a strict `=== true`, the same rule `remoteControl` and the dismiss
  flag follow. `{"force":"yes"}` takes the graceful path: a coerced truthy value is not
  evidence the caller meant to skip the grace and SIGKILL.
- `'not-found'` → 404, `'stopped'` → 200 `{stopped:true}`, `'stopping'` → 200 `{stopping:true}`.

Stopping a still-`launching` entry is unchanged: SIGTERM the *handle* (not the group) and
delete the entry immediately, so a launch the user stopped vanishes rather than lingering as
a `failed` row for `FAIL_TTL_MS`, labelled as an error they never actually hit.

## The launch form is a modal

It used to be a `.qpanel` pinned into the Sessions column, in the wait panels' chrome —
the same family as `QuestionPanel`/`MessagePanel`, tinted cyan instead of amber. That
family is for *holds*: things a session is waiting on you for. A launch is the opposite,
a compose surface opened on purpose, so it now floats like the chat modal
(`.claude/DESIGN.md` §8.7, mock `#spawn`): `.spawn-back` scrim, a 620 px `.spawn` sheet
with the shell's lift, full-screen below `md` (768 px — see [breakpoints](breakpoints.md)) where the sheet with
margins would not fit.

Inside it is one column read top to bottom — project, prompt (with its 4 000 counter),
name, then model / effort / permission as a triplet, then remote control — which is the
one shape that needed no second layout for a phone. Four others were drawn and dropped
in the mock: a sidecar with the project list in its own column, a composer with every
flag as a chip under the prompt, a Settings-row ledger, and a launchpad of pickable
tiles.

Nothing about *what* it does changed: same request, same defaults, same ceiling-aware
permission list. Two rules are worth stating because they are easy to break:

- **No exit unmounts a launch in flight, and no stray exit drops a typed prompt.** ✕ goes
  through `close()`, which refuses while `pending` — the same guard `Cancel` has always
  carried; without it a stray tap would unmount the component holding the in-flight
  request's own `pending` flag. Escape, the scrim and the browser's back go through
  `strayClose()`, which also refuses while the prompt holds non-whitespace text (#434), so only ✕ discards a typed
  prompt; the name field alone does not hold the panel open. A refused back re-arms through `useBackClose`'s `rearm`, since that press spent the
  history entry.
- **The boolean is the board's pill switch**, the `.set-seg` Off/On Settings already
  draws, not a second toggle shape invented for this modal. `remoteControl` still
  defaults ON: a launch from here is phone-first, which is exactly when account
  visibility is wanted. **Close when done** (`oneShot`) is a second row of the same shape, default off and
  not persisted; it is sent only when on, so an untouched form posts the same body as before.

The one thing the modal shows that the panel did not: when the host sets a ceiling, the
permission triplet carries a line under it naming that ceiling
(`host ceiling · <mode> or below (SPAWN_MAX_PERMISSION)`) instead of hiding the reason in
a `title` attribute.

## Launching in the desktop app

`SpawnRequest.surface` is `'dashboard'` (headless `claude -p`, everything above) or `'desktop'`: the same route ends with the work in the Claude desktop
app, through its `claude://resume` link, and `SpawnResponse` is the union `{surface:'dashboard'; sessionId} | {surface:'desktop'; sessionId?}`. Spec:
`docs/superpowers/specs/2026-10-29-desktop-launch-design.md`; the links themselves are mapped in
[session-surfaces](session-surfaces.md#the-desktop-apps-claude-links--the-way-in-that-does-exist).

- **Absent `surface` is `dashboard`, always.** The `launchSurfaceDefault` setting only preselects the launch form; the server never applies it to a
  request, so an API caller never inherits it. A present-but-unknown value is 400 `bad surface`, not a silent headless launch.
- **Two shapes.** A `resume` fires `claude://resume?session=<id>` (`resumeUrl`) — the **hand-over**, which carries no prompt and no folder, so `prompt`
  is ignored and the target's cwd is not required. `parseSpawnRequest` still validates the id (400 `bad resume id`). A fresh launch runs headless first,
  next.
- **A fresh launch runs its first turn here, then hands over** (`launchForDesktop` in `server/api.ts`, `server/lib/handover.ts`). The app's
  `claude://code/new?folder=&q=` link cannot start work unattended: on app 4.4212.0 it puts the prompt in the composer as an unsent draft, behind the app's
  own per-folder "Trust this workspace?" prompt, which is separate from the CLI's `hasTrustDialogAccepted` (measured 2026-10-30 in
  `~/Library/Logs/Claude/main.log`; the 2026-10-29 probe that saw it send was a folder the app already trusted). So the launch is an ordinary headless one
  — `probeSpawn` 404, `MAX_LAUNCHING` 429, `resolveSpawnProject` 400, `launch()` — with `oneShot` forced on and `remoteControl` forced off, while `name`,
  `model`, `effort` and `permissionMode` (under the ceiling) apply as they do headless. The 200 carries the `sessionId`, so the client opens the chat drawer
  on the first turn. `watchHandOver(id)` then polls every `HANDOVER_POLL_MS` (3000): once the transcript's newest message is an `end_turn`
  (`readTranscript().turnComplete`, `hasMessages`, no `apiError`: a server error's retry can land after the settle poll) and the file is unchanged on the next poll, it takes a rail slot and the hand-over mark
  (`reserveDesktopLaunch(id)`) and fires `claude://resume?session=<id>`, which the app imports with no trust prompt.
  - **The first turn is kept short** (`SpawnInput.kickoff`, set only by `launchForDesktop`; `parseSpawnRequest` never reads it from a body). Without it a
    long task ran its whole first turn headless and reached the app only when it finished. The child gets `--append-system-prompt
    DESKTOP_KICKOFF_PROMPT`: answer a quick question outright, otherwise reply with a short plan and end the turn, so the hand-over fires within seconds and
    the work starts when the user says go in the app. The resume link carries no prompt, so nothing can continue the work unattended once the turn ends.
    **`--system-prompt-snapshot off` goes with it, and is load-bearing:** by default the CLI records the rendered system prompt, appended text included,
    and replays it on every resume. Measured on 2.1.319 (2026-11-10): a session started with an appended marker and resumed without the flag still quoted
    the marker, and one started with the snapshot off answered `NONE`. Without `off`, every turn in the app would carry the "stop early" instruction. A CLI
    older than the snapshot flag refuses the unknown option, and the launch then fails like any other bad launch.
  - **The settle poll** is there for a Stop hook that blocks the stop: that starts another turn right after the `end_turn` record, and the link fired then
    would put the app's writer on a transcript mid-turn, which forks it ([§Two writers](#two-writers-on-one-transcript-21259)). After the settle, the child
    is in its post-turn linger, where the second writer is benign; the watch never signals it.
  - **It gives up**, leaving an ordinary dashboard session the drawer can hand over by hand, when: the launch entry is `failed`; the entry has left the
    store with no finished turn (stopped from the dashboard, or crashed — the store is read *before* the transcript, so a child that finished and exited
    still hands over); the mark is already held (the drawer's hand-over got there first); `open` fails (the mark is released); or `HANDOVER_MAX_MS` (2 h)
    passes. A full rail waits for the next poll instead. Three of those are failures the launch form's promise makes worth reporting, and mark the row
    `Session.handOverFailed` (an in-memory set, `handOverFailedIds()`): `open` failing, `HANDOVER_MAX_MS` passing, and the watch itself throwing. The other
    three mark nothing: a failed launch already shows on its row, no turn ended for a stopped or crashed session (the two cannot be told apart here), and a
    held mark means the drawer got there first. The mark goes on a 200 from the hand-over or on a headless resume, and a failed retry keeps it.
  - **In memory only.** A server restart drops every watch; the session then stays a dashboard one.
- **The link goes through `open` as one argv entry** (`execFile('open', [url])`, 5s timeout, no shell): these routes are reachable from LAN and the
  tailnet. This is a launched local program, not a new outbound kind (`.claude/CLAUDE.md` Code rules).
- **Check order** is `desktopAvailable` (501) first for both shapes. A hand-over then runs `resumeTarget` (`server/lib/resume-target.ts`) → rail; the slot is taken only after the request is
  known to be launchable, so a refused request never holds a place the next one needs. `resumeTarget` is the headless resume's check chain extracted and
  shared, plus one more 409 at its end (below); a hand-over additionally checks the mark, see next.
- **Availability.** `desktopAvailable()` is true on macOS (`process.platform === 'darwin'`) **and** a `stat` of `/Applications/Claude.app` succeeding,
  memoised for the process; it deliberately avoids `open -Ra`, so the probe launches nothing. Off macOS, or without the app, the route answers 501
  `desktop app unavailable`, and `HealthResponse.desktopAvailable` is false so the launch form never offers the surface. The probe is capability only,
  like `spawnAvailable`: the remote-answer toggle and the write gate cover a desktop launch too, because they decide who may make this Mac do things.
- **The rail** (`server/lib/desktop.ts`): at most `DESKTOP_RAIL_MAX` (4) `claude://` links inside `DESKTOP_WINDOW_MS` (5000), in memory, counting both
  hand-overs from the drawer and the watch's own. A fifth drawer hand-over is 429 `too many launches in flight`; a fifth watch waits a poll. It is a
  separate count from `MAX_LAUNCHING` because a link has no child to count: the app opens a window per link, so an unbounded burst would flood the screen,
  and a failed `open` gives its place back (`releaseDesktopLaunch`).
- **The hand-over mark.** Each hand-over also marks its session id for the same window (`handOverInFlight`), checked *before* the rail, so a second tap
  or a second device in the seconds before the app writes its registry record is 409 `already resuming` rather than a second `open`. Headless resume
  answers the same text from the launch store (`listLaunching`); a hand-over leaves nothing there, hence the mark. A failed `open` releases the mark too,
  so the retry the failure line invites is not refused.
- **409 `session is open in the desktop app`.** The last check in `resumeTarget`, and it therefore also refuses a *headless* resume: `desktopLiveSessionIds()`
  (`server/lib/archived.ts`) names the sessions the app holds in a non-archived registry record. The app's `claude` child carries no id in its argv, so
  the `ps` scan cannot see it, and a second writer on the transcript is what both paths must avoid ([session-surfaces](session-surfaces.md)). The client
  mirrors it: `resumeEligible` is false for `Session.desktopOwned`, and the drawer's hand-over button reads `Already open in the desktop app`.
- **500 `open failed`** when `open` rejects or times out; the client shows the fixed line `Couldn't open the desktop app.` (`handOverErrorText`).
  Any other throw before it (project resolution, transcript read) is 500 `spawn failed`, as headless.
- **The row is the headless one until the hand-over.** A fresh desktop launch is a launch-store entry and a `dashboard` row like any other; once the app
  imports it, the scan marks it `desktopOwned`. The `.spawn-done` line says where it is going. If the hand-over gives up on a failure, the row's pill reads
  `hand-over failed` and the drawer says so ([chat](chat.md)): the form has closed by then, so the row is the only place left to report it.

## Routine runs: the other detached launch

[Routines](routines.md)' **Run now** (`POST /api/routines/:name/run`, `server/lib/routine-run.ts`) is the second thing the dashboard initiates, and it is
not a session launch: it spawns the plugin's `run-routine.mjs` wrapper under `process.execPath`, detached with stdio ignored, `--trigger manual`, and the wrapper
is what launches `claude -p` for each step. It goes through `spawn.ts`'s exported `spawnProcess`, so `setSpawner` — the seam this file's tests use — is also the
one seam for it, and nothing about `launch`'s own contract changes. Three differences from a session launch matter here:

- **The environment is `routineEnv(config)` and nothing else** — `PATH`, `HOME`, `USER`, `LOGNAME`, `CLAUDE_BIN`, `SPAWN_MAX_PERMISSION`, `SYNC_PERMISSION_MODE`, `ROUTINE_MACHINE`,
  `ROUTINES_DIR`, and `CLAUDE_CODE_ENTRYPOINT` under `SPAWN_OWN_ENTRYPOINT` (below) — the same list an installed launchd/cron job bakes, so a manual run and a 22:00 run see one environment. The server's own env, which carries
  `CLAUDE_CODE_ENTRYPOINT` and the markers `launch` strips, never reaches the child.
- **The permission ceiling is the wrapper's, from the baked `SPAWN_MAX_PERMISSION`**, applied with the same clamp as `clampPermission` — except `bypassPermissions`
  is refused outright for a routine, never clamped down (the validator and the wrapper both say so).
- **The row is a normal one afterwards.** Each claude step runs with a `--session-id` the run log records, so its transcript opens in the chat drawer like any
  other; the run is not a `dashboard`-surface spawn and is not in `listLaunching`. The `CLAUDE_DASHBOARD_ROUTINE` marker keeps the [reply window](remote-message.md)
  and the other hooks off it.

## The pieces

| Piece | What it does |
|---|---|
| `server/lib/spawn.ts` | pure `buildSpawnArgs`/`clampPermission`/`parseSpawnRequest`, plus the impure `probeSpawn`/`launch`/`listLaunching`/`adoptLaunched`/`stopSession`/`forceStopSession`/`escalateStop`/`stopStates`/`hasLiveChild`/`ownsLiveChild` and the RAM-only store (`ownsLiveChild` also gates the Stop hook's headless hold, [remote-message](remote-message.md)) |
| `server/lib/plugin-trim.ts` | the [plugin trim](#plugin-trim-trimplugins): `readHeadlessConfig`/`parsePluginList` (the allowlist and its rule), `denyMap`, `trimMap` (the cached `claude plugin list --json` inventory, `setPluginLister` seam), `writeTrimFile` (write plus 30-day prune), `resolveTrimFile`, and `existingTrimFile` for a resume |
| `spawnEnv` (`server/lib/spawn.ts`) | the env a launched child runs with, shared with the plugin-trim inventory so it sees the child's `@inline` plugins |
| `spawnProcess` (`server/lib/spawn.ts`) | the `Spawner` seam as a function, exported for `routine-run.ts`'s wrapper launch; see [Routine runs](#routine-runs-the-other-detached-launch) |
| `POST /api/spawn` | `serveSpawn` — validates, then on `surface` absent or `dashboard` resolves the project, launches and returns `{surface:'dashboard', sessionId}` immediately; on `desktop` hands off to `spawnDesktop` ([§Launching in the desktop app](#launching-in-the-desktop-app)), which returns `{surface:'desktop', sessionId}` for a fresh launch (`launchForDesktop`) and `{surface:'desktop'}` for a hand-over |
| `server/lib/handover.ts` | the fresh desktop launch's watch: `watchHandOver` (an unref'd 3 s timer per id), `stepHandOver` (one poll: settle, rail slot and mark, `open claude://resume…`, or give up), the failed set behind `Session.handOverFailed` (`markHandOverFailed`, `clearHandOverFailed`, `handOverFailedIds`), `resetHandOvers` / `watchedHandOvers` test seams |
| `server/lib/desktop.ts` | the desktop half's link module: `resumeUrl`, the memoised `desktopAvailable` probe, `openDesktopUrl` (`open <url>` via `execFile`, no shell), the in-memory rail and per-id hand-over mark (`reserveDesktopLaunch`/`releaseDesktopLaunch`/`handOverInFlight`), and the `overrideDesktop` test seam |
| `POST /api/spawn/:id/stop` | `serveSpawnStop` — SIGTERM + delete for a `launching` entry; delegates to `stopSession` |
| `POST /api/sessions/:id/stop` | `serveSessionStop` — the row button's route; graceful by default, `{force:true}` for SIGKILL |
| `client/src/lib/stopControl.ts` | the pure decision function behind the Stop control: render or not, the label, and which POST it sends; and `stopOutcome`, what a stop POST's result means to `useStopSession` (no answer shows `NETWORK_TEXT` and leaves the token flag alone, any other non-2xx shows the server's own reason) |
| `client/src/components/sessions/SessionStopControl.tsx` | the Stop control itself, rendered by the expanded row and the chat drawer's sidecar |
| `client/src/hooks/useStopSession.ts` | POSTs the stop through `postWrite`, same bearer-token pattern as `useSpawn`, read-only 403 included (`READ_ONLY_TEXT`, no token prompt), and applies `stopOutcome` |
| `serveSessions` wiring | calls `adoptLaunched(ids)` — the served rows plus `launchRowIds` of the launches they missed — then `listLaunching()` before every `/api/sessions` response, so `launching` rides the poll the client already makes |
| `serveHealth` wiring | publishes `spawnAvailable` (`probeSpawn`), `desktopAvailable` (`desktopAvailable()`), `launchSurfaceDefault` (the [Shared setting](settings.md)) and `spawnMaxPermission` (`config.spawnMaxPermission`) |
| `client/src/components/SpawnPanel.tsx` | the launch form, as a **modal** (below; a launch error is the form's last line, so the body scrolls to it when it appears) — project picker, prompt textarea with the reply composer's own `MicButton` in the foot, name on its own line, then model/effort/permission as a triplet (model and effort start at the per-device Settings defaults, `spawnDefaultModel`/`spawnDefaultEffort` in `client/src/lib/settings.ts`, where `''` still means "send no flag and let the CLI decide"), and remote control and Close when done as the board's pill switch; a **Dashboard | Desktop** pick at the top when the host offers both (`offeredSurfaces`/`initialSurface`, `client/src/lib/launchSurface.ts`), which fixes the two toggles a desktop launch forces (remote control Off, Close when done On) under the note `A short first turn plans here, then the session moves to the desktop app.`; own lazy chunk, cyan chrome (a compose surface opened on purpose, not a hold waiting on you) |
| Management › Git's Sync button | a second launcher (`client/src/hooks/useGitSync.ts`): `useSpawn().launch` with no sheet, the body built by `syncRequest` (`client/src/lib/gitSync.ts`) from the Settings › Git Sync model and effort, the host's `SYNC_PERMISSION_MODE` (`HealthResponse.syncPermissionMode`, clamped to the ceiling) and Remote answers' state, always `oneShot`; `docs/subsystems/git-stats.md` §Client |
| `client/src/lib/spawnResponse.ts` | `parseSpawnResponse` — reads a 200 body into the `SpawnResponse` union, or `null`. A `{surface:'desktop'}` body keeps its id when it has one (a fresh launch) and is a success without one (a hand-over, or an older server); a bare `{sessionId}` (an older server) reads as `dashboard`. `spawnOutcome` — what `useSpawn.launch` applies for a `postWrite` result: the response, the error text and the two flags, a flag left out meaning "leave as is" (no answer leaves a token prompt on screen). A 200 whose body does not parse shows `The launch reply could not be read — check Sessions before trying again.`, never `Launch failed`: the server answers 200 only after the launch returned, so the session may be running |
| `client/src/lib/launchSurface.ts` | `offeredSurfaces` (a surface is offered only on a literal `true` from `/api/health`; desktop needs `spawnAvailable` too, since its first turn runs headless), `initialSurface`, `canOpenLaunchForm` (the two `New session` entry points hide when nothing is offered), and the fixed copy for the desktop success/failure/hand-over lines and the Settings hint |
| `.spawn-done` line (`client/src/components/SessionsView.tsx`) | the line over the session list after a launch-form desktop launch, `Planning here first — it moves to the desktop app in a moment.`, shown beside the chat drawer the launch opens |
| `client/src/hooks/useSpawn.ts` | POSTs the request through `postWrite` (`client/src/lib/postWrite.ts`), the same bearer-token pattern as `useRemoteAnswer`'s toggle, and applies `spawnOutcome`; a 403 `read-only from this network` (`refusalKind`, `client/src/lib/writeRefusal.ts`) sets `readOnly` and `READ_ONLY_TEXT` as the error instead of `needsToken`, and `spawnOutcome`'s 200-unreadable text (`UNREADABLE_LAUNCH_REPLY`) is one more `error`: the launch form, the resume composer and the hand-over show it as is, and Git Sync (`syncLaunchErrorText`) drops its `couldn't start` wording for it, since the sync may be running |
| `client/src/lib/spawnOptions.ts` | the client's copy of `MODELS`/`EFFORTS`/`PERMISSION_MODES` (duplicated, not imported — the FE/BE boundary is `shared/types.ts` alone — kept honest by `test/spawn/spawn-options.test.ts` asserting byte-for-byte equality against the server's arrays), `allowedPermissionModes`, `defaultPermissionMode` (the form's preselect) and `buildSpawnRequest` (the fresh-launch body, desktop's forced toggles included; `test/spawn/spawn-request.test.ts`) |
| The Board card's `+ New session` | rendered only when `spawnAvailable` is true on the one `/api/health` poll `SessionsView` already owns |
| each view's phantom row | renders each `launching` entry at the head of its list — project, truncated prompt, `starting…` or (for `failed`) the error — and disappears on its own once the real row adopts the id; never interactive |
| `sessionSurface` (`server/lib/scan.ts`) | maps the transcript's `entrypoint` → `Session.surface`; `sdk-cli` or `claude-agents-dashboard` ⇒ `dashboard`, everything else ⇒ `local` |
| `client/src/components/ResumePanel.tsx` | the resume composer pinned in an ended dashboard session's chat drawer — textarea + mic + *resume session*, POSTing `useSpawn().launch({prompt, resume: id})`; Enter sends and Tab takes the last turn's suggested reply (`ComposerSuggestion.tsx`, see [chat](chat.md)); unsent text reports through `onDraft`, which keeps the drawer open against Escape, a scrim tap and Back ([chat](chat.md)) |
| `client/src/lib/resume.ts` | `resumeEligible` — the pure gate deciding when the drawer offers that composer (dashboard surface, not `desktopOwned`, nothing pending, turn over, spawn available, no `stopState` or `processLive`); `handOverState`, `handOverErrorText` and `handOverFailedText` for the drawer's [hand-over button](chat.md), and `handOverNote`, the one line beside it (first match wins: stop-first, owned, token needed, spawn error, just handed over, last hand-over failed); `stillRunningNote` and `resumeErrorText` for the [still-running note](#processlive-the-live-process-this-server-cannot-signal); the two server errors it words, `open failed` and `session is still running`, are typed by `shared/types.ts`'s `SpawnError`, which `server/api.ts` sends through too, so rewording one on either side fails the typecheck; unit-tested like every other client lib |
| `client/src/lib/surface.ts` | the pill's label + tooltip, one copy shared by the session views (`sessions/atoms.tsx`) and the `ChatDrawer` sidecar's Surface fact |

## Endpoints

| Method | Path | Codes |
|---|---|---|
| `POST` | `/api/spawn` | Body is `SpawnRequest` (`project`, `prompt`, optional `name`/`model`/`effort`/`permissionMode`/`remoteControl`/`oneShot`/`resume`/`surface`/`trimPlugins`/`keepPlugins`; a malformed `trimPlugins` or `keepPlugins` turns the trim off, never a 400). 200 `{surface:'dashboard', sessionId}`, `{surface:'desktop', sessionId}` (fresh) or `{surface:'desktop'}` (hand-over) (`SpawnResponse`); 400 malformed body / `bad surface` / unknown project / empty or oversized prompt / bad or unknown `resume` id / non-dashboard resume target / resume target with no recorded cwd, or whose recorded cwd is gone from disk (headless resume only); 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* (headless, or a fresh desktop launch) feature off; 409 resume of a still-running, already-resuming or desktop-held session (`session is still running`, `already resuming`, `session is open in the desktop app`); 429 `MAX_LAUNCHING` launches already in flight (headless, or a fresh desktop launch) or the desktop rail full (hand-over); 500 spawn threw, or (desktop) `open failed`; 501 `desktop app unavailable` |
| `POST` | `/api/spawn/:id/stop` | 200 `{stopped: true}` for a still-`launching` entry, or `{stopping: true}` if that id has since become a running session (it delegates to `stopSession`); 400 bad id shape; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live launch for that id |
| `POST` | `/api/sessions/:id/stop` | 200 `{stopping: true}` (graceful) or `{stopped: true}` (`{"force": true}`); 400 bad id shape, bad path encoding, *or* a present-but-unparseable body — an absent/empty body is normal; 403 refused by the write gate (`bad token`, or `read-only from this network`); 404 remote answers off *or* no live session for that id; 405 + `Allow: POST` for any other method |

All three sit behind the same write gate, `refuseWrite` (`api.ts`), that every route behind the write gate
uses — this machine and a trusted tailnet pass with no token, anyone else needs
`ANSWER_TOKEN` (read-only when none is set) — and behind the same remote-answer toggle (below).

**The concurrency cap.** `MAX_LAUNCHING` (4, in `server/lib/spawn.ts` beside the other
caps, read through `launchRailFull()` there) is the headless rail, checked once the request is parsed and before any project or transcript work — a trimmed fresh launch alone resolves its project and plugin inventory first ([§Plugin trim](#plugin-trim-trimplugins)) — (it used to run before the body was read; the
`surface` in the body now decides which rail applies, so the body comes first). The desktop surface has its own rail,
[below](#launching-in-the-desktop-app). It is **not** a security boundary — a
caller with launch rights can simply prompt one session into spawning more — it is the
only rail against an *accident*: a retry loop, a flaky phone connection, a double-tap
that beats React's re-render. Each launch is a real `claude` process on the account's real
quota, and nothing else bounds the count: the store's only reaper is a client poll, and
the client's own guard is a `pending` flag in one browser tab.

What it counts is narrow on both axes, and both are deliberate:

- **`'launching'` rows only.** `listLaunching()` also returns `failed` ones — they linger
  for `FAIL_TTL_MS` (5 minutes) purely so the UI can explain itself, and they hold no
  process. Letting them hold a slot would lock a user out of launching for five minutes
  after four transient failures, behind a 429 that explains nothing. The rail bounds
  concurrent *processes*, so it counts those.
- **The pre-adoption window only** — the ~3s until `adoptLaunched` sees the id on disk. So
  it bounds **rapid-fire POSTs**, not live sessions: ten launches a minute apart all
  succeed, because each has left the store before the next arrives. Capping live sessions
  would need the session registry this store deliberately is not. A resume is never adopted, so it counts for its first `RESUME_RAIL_MS` (3s) instead
  (#764, [§Resuming](#resuming-an-ended-session-resume)).

`serveSpawn`'s check order: is the switch on (`getState`) → who's asking (`refuseWrite`) → read the body → is the request usable (`parseSpawnRequest`,
pure — it decides fresh-vs-resume *and* headless-vs-desktop) → then, per surface:

- **Headless:** is the feature configured (`probeSpawn`, 404 `spawn unavailable`) → for a trimmed fresh launch only, resolve the project and await the
  plugin inventory ([§Plugin trim](#plugin-trim-trimplugins)) → is anything already in flight (`MAX_LAUNCHING`, 429) → the filesystem
  step for the chosen shape: `resolveSpawnProject` (`resolveProject`) for a fresh launch, `resumeTarget` (the transcript hunt plus liveness checks) for a
  resume.
- **Desktop:** `spawnDesktop` — `desktopAvailable` (501) → for a fresh launch, the headless order above (`launchForDesktop`) and `watchHandOver`; for a
  hand-over, `resumeTarget` → the rail slot (`reserveDesktopLaunch`: 409 / 429) → `open`.

The write gate used to come *after* the probe, the opposite of `serveTranscribe`'s order; it now comes first, because which probe applies (and which rail)
is in the body. That moves precedence for a headless request, not its codes: a malformed body is 400 where 404 or 429 used to win, and an unauthenticated
caller gets 403 where 404 `spawn unavailable` used to answer. It reveals nothing: `GET /api/health` publishes `spawnAvailable` and `desktopAvailable`
unauthenticated from the same memoised probes, and the 64KB body cap bounds the buffering. Both handlers carry a comment saying so; read both before
reordering either. Parse still runs before any filesystem work (cheapest first), so a fresh request with both a bad prompt and an unknown project reports
the prompt.

Only the prompt can fail the request outright — non-blank after trimming, and at most
`PROMPT_CAP` (4000 characters, the same cap `messages.ts`'s `TEXT_CAP` sets for a reply).
An unrecognized `model`, `effort`, `name`, or `permissionMode` is dropped or clamped
rather than rejected, so a client sending a field this server version doesn't recognize —
an older build, or a newer one — still launches with the rest of the request honored. A
`name` must also *start* with a letter or digit, so a name can never itself look like a
flag (`-p` used to pass the charset and become the value of `-n`).
The launch sheet checks the same name rule through `nameProblem` (`client/src/lib/spawnOptions.ts`) and disables Launch with an inline note under
the field, so the server-side drop only bites a client that is not the form.

**Route matching.** `/api/spawn/:id/stop` is a `$`-anchored regex on the pathname, checked above the exact-string `/api/spawn` check in `index.ts`,
like every id-scoped route there.

## ⚠️ The `decodePath` fix reaches beyond this feature

`decodeURIComponent` throws a synchronous `URIError` on malformed percent-encoding (a
lone `%ZZ`) — and this process has no `uncaughtException` handler anywhere. Before this
branch, `POST /api/spawn/%ZZ/stop` (or the identical shape against any other `:id`
route) crashed the entire dashboard process, unauthenticated, before `refuseWrite` or any
handler ever ran.

The fix is a single `decodePath(raw): string | null` helper (`index.ts`, try/catch
around `decodeURIComponent`, `400 {error: 'bad path encoding'}` on failure) — but it was
applied at **every** site in `index.ts` that pulls an id out of a URL, not just the
one this feature added: `/api/spawn/:id/stop` plus the eight pre-existing
`question`/`answer`/`plan`/`plan-answer`/`message`/`message-answer`/`chat`/detail routes
under `/api/sessions/:id`. Eight of those predate this feature entirely (and the row
button's `/api/sessions/:id/stop` decodes through the same helper). Writing
the helper for the one route this branch added and leaving eight identical crash
vectors in place would not have been a defensible scope boundary — every one of them was
reachable by the same unauthenticated crash, so this branch carries a security fix
wider than its own feature.

## Known unknown: soft-denied tool calls with no TTY

`auto` mode was verified to complete headless without stalling — three probes (`git
push`, `sudo -n true`, an out-of-scope `/etc` write) all finished with
`permission_denials: []`, because every one of them was either allowed outright or
refused by the model itself before ever reaching the permission layer. What was **not**
observed, in this implementation or its verification: what happens when the permission
layer itself *denies* a tool call headless, with no TTY to fall back to. That's recorded
here rather than papered over. If a soft-denied call turns out to stall rather than let
the model continue, the practical effect is small — the session simply sits `idle`
instead of finishing, shows up as an ordinary idle row like any stuck session, and the
stop endpoint above ends it. Degrades, does not wedge.

## Security posture

This is the widest write surface in the app, in the same plain terms
[remote-message](remote-message.md#security-posture) uses for its own: with the feature
on, anyone the write gate trusts — every device on your tailnet while tailnet trust is on
(the default), or anyone holding a leaked `ANSWER_TOKEN` — can start a real Claude Code session — running real tools, in a real
project directory — on this machine. That is a materially different thing from the
other three session write paths, which can only ever act on a session that is already running
and already asked for something. It is the honest reading of what "spawn" means, not an
edge case of it.

Four things bound it, and none of them is new machinery — they're the same posture the
rest of the app already takes, aimed at a bigger target:

- **The remote-answer toggle covers it, like the other three session write paths.**
  `serveSpawn`, `serveSpawnStop` and `serveSessionStop` all answer
  `404 {error: 'remote answers disabled'}` when
  `getState(config).remoteAnswer` is false — flipping the status-plate switch off, or setting
  `REMOTE_ANSWER=false`, turns launching off with it. That is the app's only *runtime*
  kill switch (`CLAUDE_BIN` is restart-scoped), so a switch that excluded the widest write
  path would have been worse than none: the user reaches for the switch when the posture
  changes — leaving the house, joining a café network — and infers coverage. It also kept
  the new panel internally coherent, since the `MicButton` inside `SpawnPanel` POSTs
  `/api/transcribe`, which was already gated: with the pill off, the mic 404'd while the
  Launch button beside it still fired (its error now names the pill, `docs/subsystems/dictation.md`). Note what this is *not*: an auth boundary.
  `REMOTE_ANSWER` defaults to `true`, and anyone who can flip the pill off can flip it back
  on. `HealthResponse.spawnAvailable` stays a pure capability probe (`probeSpawn`,
  `CLAUDE_BIN` alone; an async `claude --version` child, SIGKILLed after 5 s, kicked at server start, #721) and is deliberately *not* ANDed with the toggle — same split
  `transcribe` uses on that same payload, where the mic hides on capability and 404s on
  policy.
  The probe follows `probeTranscribe`'s policy (#764): success is cached for the process, a timeout counts as present (a slow cold start is still a
  binary; one warning is logged), and a spawn error or non-zero exit is retried on the first call at least `PROBE_RETRY_MS` (60 s) later, so one slow
  `claude --version` at boot no longer answers 404 `spawn unavailable` until restart. Callers that arrive mid-probe share one run.
- **Off by default.** `CLAUDE_BIN` is empty out of the box — the same "unset means off"
  rule `NTFY_TOPIC` and `WHISPER_MODEL` already follow. A fresh clone cannot spawn
  anything until an operator deliberately names a binary.
- **The ceiling, not the request, decides how much damage a launch can do.**
  `SPAWN_MAX_PERMISSION` defaults to `auto` — real tool use, but not
  `bypassPermissions`. Reaching fully unsandboxed execution needs the host owner to
  raise the ceiling on purpose; the browser can never ask its way there.
- **The write gate, same as the other three.** This machine and a trusted tailnet pass;
  a LAN client needs `ANSWER_TOKEN`, and is read-only with none set. The tailnet remains the
  intended perimeter — if you share it, turn tailnet trust off and use the token, and treat
  the token as the minimum behind a public tunnel. See [remote-access](remote-access.md).

The [plugin trim](#plugin-trim-trimplugins) adds no reach. A request can only name plugins to keep, as charset-checked names, so a trim can only switch
plugins off. The `--settings` path is chosen by the server under its own state dir, and `parseSpawnRequest` drops a client-sent `settingsFile`.

## Accepted limits (deferred on purpose)

Each of the following was considered during design and deliberately left out of this
feature rather than overlooked — the next reader shouldn't re-litigate them without a
new reason:

- **No `--worktree` isolation.** Would keep a phone-launched session off your dirty
  tree; deferred so v1 has one spawn path, not two.
- **No budget cap (`--max-budget-usd`).** A real rail on an unattended run; not shipped
  unless a runaway actually happens.
- **No streamed output.** The transcript is the output, and the chat drawer already
  renders it — `--output-format stream-json` would be a second rendering path for the
  same bytes.
- **No *fresh* spawn from an existing session row.** The toolbar is still the only way to
  start a *new* session, and rows themselves stay read-only. Continuing an *ended*
  dashboard session from its chat drawer is a different thing, and it now exists — see
  [resume](#resuming-an-ended-session-resume).
- **A stopped launch and an orphaned one are not symmetric.** See [the stop endpoint's
  restart hole](#stopping-a-spawned-session) above — a detached child
  outlives a server restart by design, but the store that could `stop` it does not.

<!-- docs-sync:
  sources:
    - server/lib/spawn.ts
    - server/api.ts
    - server/index.ts
    - server/lib/config.ts
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - shared/types.ts
    - client/src/components/SpawnPanel.tsx
    - client/src/components/ResumePanel.tsx
    - client/src/components/ChatDrawer.tsx
    - client/src/components/SessionsView.tsx
    - client/src/components/sessions/atoms.tsx
    - client/src/components/sessions/SessionStopControl.tsx
    - client/src/hooks/useSpawn.ts
    - client/src/hooks/useStopSession.ts
    - client/src/lib/resume.ts
    - client/src/lib/stopControl.ts
    - client/src/lib/spawnOptions.ts
    - client/src/lib/surface.ts
  kind: subsystem
  verified: e003ef84946e1e1c3e7332db5db094b7a05b4b12
-->
