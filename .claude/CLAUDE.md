# Claude Agents Dashboard — working rules

Live monitor for parallel Claude Code sessions: reads `~/.claude/projects/*/*.jsonl` transcripts off disk — the monitor itself needs no daemon and
no hooks — and shows project, git branch, model, context usage and current tool activity per session. Polls every 3s. The hook scripts
`pnpm hooks:install` adds are optional: they power the push notifications, remote answers, the kill guard and the cleanup offer after a merged PR.

## Orientation

Monolith, three domains plus the plugin. The **only** things crossing the FE/BE boundary live in `shared/`:
the typed JSON in `shared/types.ts`, plus five zero-dep modules both sides run: `shared/frontmatter.ts`, `shared/gitUpstream.ts`, `shared/cron.ts`,
`shared/routine-file.ts` and `shared/markdown-fence.ts`.

- `server/` — Node + TypeScript, run via `tsx`, **zero runtime deps** (Node built-ins only) but two: `lookout-widgets`, `release-kit`.
- `client/` — Vite + React + TypeScript; side rail Sessions | Routines | Management | Usage |
  Claude Configs | Analytics | Settings, all lazy but Sessions.
- `shared/` — `types.ts` is the API contract and the single source of truth for it;
  `frontmatter.ts`, `gitUpstream.ts`, `cron.ts`, `routine-file.ts` and `markdown-fence.ts` are the only modules both sides run.
- `test/` — node-assert tests over backend + client domain logic, tmpdir JSONL fixtures. One level of feature folders (`test/usage/`, `test/routines/`, …)
  plus `test/guards/` for the source guards that read across the repo; helpers and the runners stay at `test/`. A new suite goes in its feature
  folder, and being a `*.test.ts` there is all it takes: `test/run-all.ts` finds every suite on disk (`listSuites`, `test/suites.ts`).
- `plugin/` — the installable Claude Code plugin (the repo root's `.claude-plugin/marketplace.json` points at it): the skills the dashboard depends on, plain
  JS, never imported by server or client at runtime; `plugin/lib/` holds the Routines wrapper and the generated `.mjs` copies of the shared modules and of
  kaizen's eight server modules, `account-folders` and `read-fault`.
  `test/guards/plugin-manifest.test.ts` pins what may live in it.
- `scripts/` — the hook scripts `pnpm hooks:install` links, and the sources of the other `pnpm` scripts in `package.json`.

**`docs/overview.md` maps the domains and the docs; each module's header comment describes its file.** The overview is not auto-loaded —
read it *before* changing an area, plus the area's doc in `docs/subsystems/` where it has one. Every subsystem and workflow doc has its line in
`docs/overview.md` §Map.

## Commands

- `pnpm dev` — API + Vite together → http://localhost:5174 (HMR, proxies `/api`).
- `pnpm build` — bundles client → `client/dist`.
- `pnpm start` — prod: built client + API on http://localhost:4173 (`NODE_ENV=production`).
- `pnpm test` — `test/run-all.ts` via tsx (prints the case count), then kaizen's `node --test` suite.
- `pnpm test:skills` — git-sync's own `node --test` suite (~4 min, 2026-10-01), kept out of `pnpm test` for its length. **Required green for any change
  under `plugin/skills/git-sync/`.**
- `pnpm test:coverage` — `test/run-all.ts`, kaizen's and git-sync's `node --test` suites under one c8 process: one merged report (`coverage/`, gitignored)
  that exits non-zero when a suite fails, a total falls under its floor in `.c8rc.json`, or `scripts/coverage-transforms.ts` finds a file loaded under
  two transforms (c8 would merge those into wrong numbers — a child script written outside the repo is `.mts`, never `.ts`). `.c8rc.json`'s whole-repo
  floors are a ratchet (89 statements, 92 branches, 94 functions, 89 lines, measured 2026-12-14, rounded down); then `scripts/coverage-areas.ts` gates
  each area on its own floors: everything but the views at 90 on all four, and the views (`client/src/components/`, `App.tsx`, `main.tsx`, 53.3%
  statements on 2026-12-14) on a ratchet raised as component suites land (#744). Runs in CI on every push to `main` and on demand (`coverage.yml`), not on PRs:
  ~30 min on this machine (2026-12-01), git-sync alone ~12 of it.
- `pnpm test:visual` — Playwright screenshot, overflow and contrast suite over the built client with a mocked API (`docs/subsystems/visual-tests.md`).
  On demand, **macOS only**, not part of `pnpm test`; re-baseline with `pnpm test:visual --update-snapshots` (no `--`).
- `pnpm plugin:sync` — reinstall the plugin once a `plugin/` change is pushed to `main`; the installed copy is a snapshot, not a link, so until this
  runs the edit reaches no session. Refuses an unpushed tree (`scripts/sync-plugin.ts`).
- `pnpm plugin:gen` — regenerates `plugin/lib/*.mjs` from the sources `LIB_MODULES` lists in `scripts/gen-plugin-lib.ts`: `shared/{cron,frontmatter,
  markdown-fence,routine-file}.ts` and kaizen's `server/lib/{agents,subagent-usage,usage-line,spend-tally,transcript-record,paths,transcript-text,
  transcript-head}.ts`, and the routine wrapper's `server/lib/{read-fault,account-folders}.ts`. Run it after editing any of the fourteen, or
  `test/guards/plugin-manifest.test.ts` fails.
- `pnpm typecheck` — `tsc --noEmit`.
- CI (`.github/workflows/ci.yml`) runs `pnpm typecheck`, `pnpm build`, `pnpm test` on every PR into `main`, plus `pnpm test:skills` when the PR touches
  `plugin/skills/git-sync/**` (`docs/workflows/ci.md`). A docs-only PR runs only the suites that read the changed docs (`scripts/ci-scope.ts`,
  `docs/workflows/ci.md` §Scoped checks). **CI is the full-suite gate — never re-run the whole `pnpm test` locally just before a push.** Push
  and let CI run it; locally run only the suites the change (or a merge of `main`) touched. Why: `~/.claude/session-analytics-log.md`, 2026-10-15.
- `pnpm hooks:install` — symlinks the eight hook scripts into `~/.claude/hooks`, merges the
  ten `settings.json` entries. Idempotent; `--dry-run` / `--uninstall` / `--force`.
  Registration is user-global **on purpose** — project-scoped hooks would answer only
  sessions started in this repo, and `kill-guard.sh` would guard only the repo that isn't
  running the `pkill` (`docs/workflows/hooks-setup.md`).
- `pnpm tailnet` (`pnpm tunnel` is the same script) — publish to the tailnet via
  `tailscale serve`. HTTPS on 443 by default (dictation needs the secure context),
  `-- --http` for the matching-port shape; `pnpm tailnet:local` is that shape without
  the `--`, and subcommands compose (`pnpm tailnet:local down`). Always fronts
  `WEB_PORT`, read from `.env`
  through `loadConfig`: no second target to keep in sync. A plain-HTTP listener keeps its old number after a change of `WEB_PORT`; `up`, `down` and
  `status` name it, and never remove it. **No port
  literal belongs in `scripts/tailnet.ts`** — `test/infra/tailnet.test.ts` asserts that against
  the source text.

Both servers bind all interfaces, so localhost / LAN / Tailscale work with zero
config; a public tunnel's hostname needs `ALLOWED_HOSTS` (the DNS-rebinding guard, `server/lib/request-guard.ts`) — see
`docs/subsystems/remote-access.md` before touching any of it.

## Code rules

- **ESM everywhere** (`"type": "module"`). Server imports use the `.js` suffix (resolves to
  `.ts` under Bundler resolution + tsx). Cross-boundary imports use `import type` — no
  runtime coupling, `shared/frontmatter.ts`, `shared/gitUpstream.ts`, `shared/cron.ts`, `shared/routine-file.ts` and `shared/markdown-fence.ts` excepted.
  `test/guards/boundary-imports.test.ts` pins it.
- **Server is never compiled.** `tsx` in dev *and* prod. No `dist/` for the server.
- **Dev vs prod page:** in dev Vite serves the HTML and Node answers API only; in prod Node
  static-serves `client/dist` and auto-opens the browser.
- **Adding an API field:** `shared/types.ts` first, then the server producer (`scan.ts` etc),
  then the client consumer.
- **Keep CSS class names stable.** The visual suite (`test/visual/*.spec.ts`) and the subsystem docs address elements by them.
  React auto-escapes — no `esc()`.
- **Never hardcode a color or shadow in `styles.css`** below the theme-token block. The 5
  themes are pure `[data-theme]` token overrides; one literal breaks the light one.
- **`styles.css` only maps ui-kit's `--uk-*` tokens; it never restyles a `.uk-*` class.** The chip and drawer look the same in every app that ships them,
  and `test/guards/ui-kit-guard.test.ts` (ui-kit's `checkHostCss`) fails on any other rule. The chip's place is the `.rel-chip` wrapper, nothing more.
- **Keep new deps out of `server/`.** It reads disk and makes exactly two kinds of outbound call itself — the ntfy push in `lib/notify.ts` and the usage
  read in `lib/usage.ts`. A third needs a reason. Launching a local program is not a third kind, even when that program makes network calls of its own:
  `lib/token-refresh.ts` and `lib/spawn.ts` launch the configured `claude` (`CLAUDE_BIN`); `lib/account-login.ts` launches that one's `claude auth login` to sign in an account; `lib/account-remove.ts` launches that one's `claude auth logout` to remove one; `lib/plugin-trim.ts` launches `claude plugin list --json` for a trimmed spawn's inventory; `lib/git-fetch.ts` launches `git fetch`; `lib/pr-status.ts` launches `gh pr view` with `GH_NO_UPDATE_NOTIFIER=1` and
  `GH_PROMPT_DISABLED=1` set; `lib/git-quick.ts` launches `git fetch`,
  `git merge --ff-only` and `git push` for the Sync menu; `lib/routine-reconcile.ts` launches `launchctl`, `crontab` and
  `pgrep`; `lib/git-bin.ts` launches `git --exec-path` once per process (again only after a timeout) to name the binary `lib/git-stats.ts` and `lib/git-fetch.ts` both launch;
  `lib/routine-store.ts` launches `ps` and `sysctl`; `lib/open-folder.ts` launches `open` and `open -R`; `lib/desktop.ts` launches `open` with a `claude://` URL; `lib/routine-run.ts` spawns the
  plugin's `run-routine.mjs` through `spawn.ts`'s `spawnProcess`; `lib/scan.ts` launches `ps` and `lsof` for session liveness; `lib/git-stats.ts`
  launches `git` for the Git view; `lib/usage.ts` launches `security` to read the keychain token; `lib/idle.ts` launches `ioreg` for the idle reading;
  `lib/transcribe.ts` launches the configured `ffmpeg` and whisper binaries; `server/index.ts` launches `open`, `xdg-open` or `cmd /c start` to open the
  browser on `pnpm start`. `test/guards/outbound.test.ts` pins the list: every `server/` file that imports `node:child_process` or `lib/child-run.ts` must be named here, and
  every program a `server/` file launches by literal name is pinned per file there (`COMMANDS`) and must appear here in backticks.
  A bounded child goes through `lib/child-run.ts`, the only place that may wait for one: it settles from its own timer when the child will not end.
  `test/guards/exec-timeout.test.ts` lists the files that start one themselves, each with its reason (#862).
  Two npm packages are allowed, by name, each with zero runtime deps of its own and pinned to a git tag: `lookout-widgets`, the Lookout contract producer
  behind `/api/hub/widgets`, and `release-kit`, whose reader is the one reader of the tag-message contract its release workflow writes (spec
  `docs/superpowers/specs/2026-10-15-release-pipeline-design.md` D7) and, as `createReleasesReader`, backs `/api/releases`; it uses Node built-ins only and launches `git`, so it is no
  new outbound kind. `test/guards/server-deps.test.ts` pins both names, `lookout-widgets` to its literal tag and `release-kit` to any exact `vX.Y.Z` tag; any other bare import under `server/` fails it.
- `client/dist/` and `.env` are gitignored.
- `plugin/skills/kaizen/` is the only copy of `/kaizen`; its log path and line grammar are a
  contract with Analytics (`docs/subsystems/analytics.md`) — never change one side only.

## Subagent rules

- **Subagents return terse findings, not prose.** Instruct every Explore/Plan/Task subagent
  to answer with compact `file:line` tables + short conclusions, only as long as the findings need, with **no
  closing recap/summary section** — the table *is* the answer, and a restated summary doubles
  what replays through parent context every turn. For pure locate-code work prefer
  `caveman:cavecrew-investigator` (~60% smaller output than vanilla `Explore`).
- **Review subagents file their report and return only the verdict.** The plugin template
  says "your final message IS the report" — right for the reviewer, wrong for the controller.
  Whichever text sits in front of you while writing the dispatch is the one that wins, so
  **paste this into every review dispatch**:
  ```
  Write your full report to <path>. Then reply with ONLY: the spec-compliance verdict,
  the Critical and Important findings (file:line each), and the task-quality verdict.
  No Minor findings inline, no strengths section, no restated summary.
  ```
  Ignoring this cost one run ~1.89M tokens of replayed reviewer prose (48% of its subagent spend).
- **Reserve per-task review agents for logic-heavy tasks** — concurrency, subprocess handling,
  security surfaces, real design judgement. Pure transcription of a fully-specified brief gets
  self-review plus the final whole-branch review instead.

## Fixing a defect

A fix that lands only on the site its issue names leaves the siblings for the next audit. On 2026-12-23 `/recurring` found 14 causes that had come back after a
fix and were still in the code. For a bug with a backlog item, the search for siblings belongs to the `backlog-groom` skill (futin/backlog-manager#909) and is
not restated here. What this repo adds:

- **A defect fixed without an item gets the same search, before the first edit.** Search the repo for the call or pattern behind the cause, and the closed issues
  and merged PRs for an earlier fix. The PR body says what was searched, and which sites were fixed or filed.
- **A guard for a returning cause goes in `test/guards/`** and reads the source, so that it finds a new copy by itself.
- **A guard's exception list is for code that is right as it is.** An entry says why. A known defect gets an entry only with the number of the open issue that
  will remove it.

## PR rules

Bodies follow `.github/pull_request_template.md`: Conventional Commits title
(`feat(spawn):`, `fix(api):`, `docs:`), a lead in user terms, then *Why this shape* /
*What changed* grouped by boundary (Server / Client / Hook / Docs) / *Verification*.
Three rules are load-bearing:

- **State what you did NOT verify.** Every merged PR here carries a "not verified, needs a
  human" line or an explicit *Unproven* row.
- **Never claim green without the command output.**
- **The PR title must pass `ci / pr-title`** (it becomes the squash commit): `feat|fix|perf` (`!` allowed) or
  `docs|chore|test|refactor|ci|build`, optional lowercase `(scope)`, `: `, a description. `feat`/`fix`/`perf` cut a release (`docs/workflows/ci.md` §Releases).
- **`What's new` is written for the maintainer catching up** — a day or a week later, scanning what changed. It follows the guide in the template's
  `## What's new` comment, and it is required on `feat`/`fix`/`perf`: those lines are the release notes the drawer shows.
- **`main` is PR-only** (ruleset `main-pr-only`, `docs/workflows/ci.md`): every change reaches it through a PR, docs included. Specs, plans and notes go
  through a `docs:` PR, which passes CI and cuts no release. Never bypass the ruleset.

Optional template sections are commented out — delete the ones that don't apply rather than
filling them with nothing.

## Where things go

- **Bugs, ideas, tasks → `backlog/`**, filed with `/backlog-capture`. Never a hand-written doc
  under `docs/`.
- **Study guides and tutor decks → `docs/guides/`.** `/study` and `/tutor` ask for an output
  path (they default to `learning-docs/…`) — answer with `docs/guides/`. A guide only appears
  on the sibling **guide-manager** board once its `bin/register.js` has registered it; nothing
  in this repo indexes `docs/guides/`.
  A change that moves code a guide or deck quotes fails `test/guards/guide-tools.test.ts`; the fix is the guide's `tools/citations.mjs --fix` then
  `tools/build.mjs`, or a verbatim re-copy of the deck's excerpt — never a moved provenance stamp.
- A guide's `tools/*.mjs` must find the repo root by **walking up for `package.json`**, never a
  fixed `../..` hop count — a fixed count silently repoints the next time a guide moves and
  every citation reports as `gone`. This has bitten twice.
- Reference docs → `docs/subsystems/` + `docs/overview.md`. Records of a moment → `docs/superpowers/`: design specs (code comments cite them) and
  decision logs stay; a plan stays only while its PR is open, and review reports are gitignored ([README](../docs/superpowers/README.md)). Raw study
  notes → `docs/learning-notes/`.
- A reference doc holds only contracts, decisions and operational facts; anything with no doc is read from the code.
- A figure measured off this machine's own data (a count of transcripts, records or dirs, or a ratio over them) carries its
  measurement date inline beside the number, in docs and code comments alike — swap it for a command only when one in the repo prints it.

<!-- docs-sync:
  sources:
    - server/
    - client/src/
    - shared/types.ts
    - shared/gitUpstream.ts
    - package.json
  kind: index
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
