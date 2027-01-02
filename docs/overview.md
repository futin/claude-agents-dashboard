# Architecture overview

A **monolith split into three domains**: a Node backend (`server/`), a Vite + React +
TypeScript frontend (`client/`), and the shared API contract (`shared/`). One repo, one
deploy. The **only** data crossing the frontend/backend boundary is the typed JSON
payloads defined in `shared/types.ts` (the only code both sides run is `shared/frontmatter.ts`, `shared/gitUpstream.ts`, `shared/cron.ts`, `shared/routine-file.ts`
and `shared/markdown-fence.ts`) — when adding an API field, edit that file first,
then the server producer, then the client consumer.

The sessions the dashboard shows are read straight off disk from
`~/.claude/projects/*/*.jsonl` (the transcripts Claude Code already writes). Monitoring
needs no daemon, no hooks, and no config in Claude Code — hooks are installed only by the
opt-in features that need one ([remote answers](subsystems/remote-answer.md),
[remote plan verdicts](subsystems/remote-plan.md), the
[`Allow?` tab](subsystems/permission-notify.md), and the `Stop` hook that backs both the
finished-turn [push](subsystems/push-notify.md) and
[remote messages](subsystems/remote-message.md)). Two hooks ship alongside them but feed
nothing here: `kill-guard.sh`, a `PreToolUse`/`Bash` guard that refuses unanchored
`pkill`/`killall` and a `pgrep` feeding `kill`, and `merged-offer.sh`, which reads a session's PR state from the dashboard and has the session offer to
clean up once that PR is merged — see [hooks-setup](workflows/hooks-setup.md).

## Data flow

No database, no cache beyond in-memory maps, and no build step for the server: `tsx` runs it, in dev and prod alike. The client polls, and a row comes from
the tail of its transcript (256 KB, up to 4 MB when no turn fits), never a full parse per poll. What can sink below the tail (the title, the model identity,
the newest compaction) and the task list are looked for in the whole file once, and after that only in the appended bytes. Most of the rest is fetched when its
view opens.

## Principles

- **Read-only charter.** The app never writes to the transcripts. Outside them and its own state it also reads these, and itself writes none of them:
  - for the config browser, the settings, skills, agents, commands, rules, hooks, plugins, memory and `CLAUDE.md` of the Claude home,
    and each project's `.claude/`, `CLAUDE.md` and `.mcp.json`; for [Analytics](subsystems/analytics.md), `~/.claude/session-analytics-log.md`;
  - of each [login folder](subsystems/accounts.md#login-folders), its `.claude.json` (`~/.claude.json` for the main one: `oauthAccount`, MCP servers), its
    token in the keychain or `.credentials.json` ([usage limits](subsystems/usage-limits.md)), and `sessions/<pid>.json`, Claude Code's running sessions;
  - the desktop app's [session store](subsystems/session-surfaces.md#the-desktop-registry-and-why-it-is-not-a-shortcut), and from `~/.backlog-manager/`
    `tick/*/last-decide.json` ([`tick-capped` push](subsystems/push-delivery.md#the-backlog-tick-event-tick-capped)) and `settings/headless.json` (plugin trim);
  - the markdown plan a session names in its commands, for the task list (`server/lib/tasks.ts`, `readPlanHeadings` in `server/lib/plan-progress.ts`).
    It can lie anywhere on disk;
  - the git state of each pinned repo, by running `git` ([git-stats](subsystems/git-stats.md)), the `.git` file of a session's folder, which names the
    repo behind a worktree (`server/lib/worktree-repo.ts`), and, for a [proposed task](subsystems/spawn.md#starting-a-proposed-task) from a worktree, whether
    that repo has a ref of `origin` (`server/lib/task-folder.ts`).

  The exceptions, where it does write:
  - the answer POST endpoints, into RAM-only stores ([remote answers](subsystems/remote-answer.md));
  - seven gitignored state files at the repo root, found by walking up for `package.json` (`dashboardStateDir()`; under `DASHBOARD_STATE_DIR` when set,
    [docker](workflows/docker.md)): `.remote-answer.json`, `.dashboard-settings.json` (`server/lib/settings.ts`), `.started-tasks.json`
    ([proposed tasks](subsystems/spawn.md#starting-a-proposed-task)), the three usage-recording files, in
    `accounts/<accountUuid>/` there once an [account](subsystems/accounts.md#limits-and-recording) is known (beside `accounts/taken-over.json`, the
    note that the older files moved), written only while recording is on (off by default,
    [usage rates](subsystems/usage-rates.md#recording-files-and-the-opt-in)), and `.plugin-trim/` ([spawn options](subsystems/spawn-options.md#plugin-trim-trimplugins));
  - [spawning a `claude -p` process](subsystems/spawn.md), off by default (empty `CLAUDE_BIN`): the first exception outside the dashboard's own state, since
    it writes a whole new session's transcript ([session surfaces](subsystems/session-surfaces.md) maps where that session can be continued), and for a
    proposed task that calls for one, a git worktree and its branch;
  - the empty `~/.claude/dashboard-refresh` working directory the [token refresh](subsystems/usage-limits.md#automatic-renewal-libtoken-refreshts) turn runs in;
  - [the Git fetch timer](subsystems/git-stats.md#the-fetch), off by default, only while Management › Git is open: remote-tracking refs and `FETCH_HEAD`,
    never a branch or a working tree;
  - the Sync menu's [Pull and Push](subsystems/git-stats.md#quick-pull-and-push--the-writer), one pinned repo at a time: `merge --ff-only` and `git push`,
    never forced;
  - [Routines](subsystems/routines.md): job files in `ROUTINES_DIR` (default `~/.claude/routines/jobs`), state under `~/.claude/routines/`, and the
    launchd jobs or crontab lines that install them;
  - the 5-hour [usage alerts](subsystems/push-delivery.md#the-usage-events-usage-limit-and-usage-reset)' claim in `~/.claude/dashboard/usage-alerts-by-account.json`;
  - [accounts](subsystems/accounts.md): `accounts.json` and `account-launches.jsonl` in `~/.claude/dashboard/`, and in other login folders the links to the main
    setup; a sign-in the user starts makes a new `~/.claude-account<N>`.
- **Zero runtime dependencies on the backend.** `server/` uses Node built-ins only, with two pinned exceptions, neither with deps of its own:
  `lookout-widgets` and `release-kit`, whose memoised `createReleasesReader` backs
  `GET /api/releases`; `test/guards/server-deps.test.ts` pins both. Keep new npm deps out of it.
- **Fail-open everywhere.** A missing token, an unreadable file, a failed probe — every
  auxiliary feature degrades to "not shown" rather than crashing the monitor.
  In the client, a lazy chunk that fails to load (a tab left open across a rebuild) draws a Reload notice instead of unmounting the root: `LoadBoundary`
  wraps every lazy chunk, and `test/guards/lazy-boundary.test.ts` pins it.
- **Path safety.** Endpoints never join request input into filesystem paths. IDs are
  validated and resolved against enumerated sets (`listTranscripts` and the shared listing, `findTranscript`'s directory names,
  `servablePathsFor`); anything else is a 400/404.

## Map

Every subsystem and workflow doc, one line each — read the relevant one before changing that area. An area with no doc is read from the code: each server
module's header comment says what it does and the rules it keeps, and most client modules carry one too. A doc holds contracts, decisions and operational facts.

- [session-status](subsystems/session-status.md) — the status machine: how a row's status is derived, and the signals it reads
- [session-scan](subsystems/session-scan.md) — which files become rows, and the listing, stat and tail caches behind the scan
- [chat](subsystems/chat.md) — the chat drawer + byte-offset transcript tail, and its suggested-task panel
- [remote-answer](subsystems/remote-answer.md) — answering `AskUserQuestion` remotely (the first session write path)
- [remote-plan](subsystems/remote-plan.md) — sending an `ExitPlanMode` plan back for revision (reject-only, by upstream design)
- [remote-message](subsystems/remote-message.md) — replying into a finished, away-from-keyboard turn (the third session write path)
- [dictation](subsystems/dictation.md) — the reply composer's mic: local whisper transcription, never auto-sent
- [spawn](subsystems/spawn.md) — starting a new headless session from the dashboard (the fourth session write path, and the first one it initiates), and stopping one from its row or its chat drawer
- [spawn-options](subsystems/spawn-options.md) — the launch options: Remote Control, close when done, the suggestion marker, plugin trim and the permission ladder
- [spawn-resume](subsystems/spawn-resume.md) — resuming an ended session, two writers on one transcript, and launching in the desktop app
- [spawn-lifecycle](subsystems/spawn-lifecycle.md) — the spawn store's charter, and stopping a spawned session
- [session-surfaces](subsystems/session-surfaces.md) — where a session lives, and where you can continue it (also where `Session.surface` is specified)
- [remote-access](subsystems/remote-access.md) — the ways in, who may write, the guards every request passes first, and the origin badge
- [git-stats](subsystems/git-stats.md) — `GET /api/git-stats`: read-only local git state of each pinned project — unmerged branches, ahead/behind the trunk, the merged proof, and the watched-only background fetch
- [analytics](subsystems/analytics.md) — kaizen-fed session post-mortems
- [accounts](subsystems/accounts.md) — several Claude logins: their folders, the shared setup, starting and continuing on one, and whose a session is
- [usage-limits](subsystems/usage-limits.md) — the rate-limit gauges the account chip draws, where their numbers come from, token renewal, pace and the time strip
- [usage-rates](subsystems/usage-rates.md) — what a percent of a usage limit is worth in tokens and how sure that is, the off-peak boost, the weekly forecast, and the recording files
- [permission-notify](subsystems/permission-notify.md) — the `Allow?` tab for terminal permission dialogs
- [push-notify](subsystems/push-notify.md) — server-sent ntfy pushes: the layered policy, and the one narrow browser layer that came back for headless sessions
- [push-delivery](subsystems/push-delivery.md) — what a push says, the server-side events, tapping one, and which desk device rings
- [routines](subsystems/routines.md) — the Routines section: per-machine job files, installed as launchd / cron jobs by reconcile, run by `plugin/lib/run-routine.mjs`, and the owning server
- [routine-runs](subsystems/routine-runs.md) — the routine wrapper, the run log, the `routine-failed` push and launching a job on demand
- [visual-tests](subsystems/visual-tests.md) — `pnpm test:visual`: Playwright screenshots of every view against fixture data, overflow and daylight contrast, macOS only
- [configuration](workflows/configuration.md) — the `.env` / hook-side variable reference
- [ci](workflows/ci.md) — the PR gate: `ci / checks`, `ci / pr-title`, `ci / skills` from release-kit's reusable workflow, and the `main-pr-only` ruleset
- [docker](workflows/docker.md) — running in containers, dev + prod
- [tailscale-setup](workflows/tailscale-setup.md) — publishing the dashboard to the tailnet with `tailscale serve`, phone use included
- [hooks-setup](workflows/hooks-setup.md) — `pnpm hooks:install`: all eight hooks (ten `settings.json` entries — permission-notify and remote-decision register twice), one command
- [remote-answer-setup](workflows/remote-answer-setup.md) — per-machine hook install
- [push-notify-setup](workflows/push-notify-setup.md) — ntfy topic, phone subscription, Stop hook
- [push-desk-setup](workflows/push-desk-setup.md) — ringing this Mac instead of the phone: the desk channel
- [dictation-setup](workflows/dictation-setup.md) — installing whisper.cpp and a model, and the HTTPS tunnel phone use needs

<!-- docs-sync:
  sources:
    - shared/types.ts
    - shared/gitUpstream.ts
    - server/lib/
    - client/src/
    - package.json
    - scripts/hook-common.sh
  kind: overview
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
