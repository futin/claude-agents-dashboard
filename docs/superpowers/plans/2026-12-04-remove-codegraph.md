# Remove CodeGraph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Override of the writing-plans template:** this plan names files, symbols, behaviours and exact test cases — never literal code. Write the code yourself;
> disagree with the plan where the code shows it is wrong, and say so in the commit body.

**Goal:** Delete the Management › CodeGraph view end to end — client view, `GET /api/codegraph` + `POST /api/codegraph/run`, the `codegraph` CLI runner,
their types, tests, visual baselines and docs — because the CodeGraph CLI is no longer used.

**Architecture:** Pure removal along the existing boundaries: client first (nothing else imports the view), then server + `shared/types.ts` (only the
server and the already-deleted client consumed them), then the visual suite, then docs and repo metadata. Nothing replaces it: Management becomes
Git | Projects, and the two routes fall through to the server's generic `/api` 404.

**Tech Stack:** Node + TypeScript (`tsx`), Vite + React, node-assert suites under `test/`, Playwright visual suite.

**Spec:** none — the user's request (2026-12-04): "we no longer use it, makes no sense to maintain it. remove docs and tests and anything related."

**Branch / worktree:** `remove-codegraph` at `.worktrees/remove-codegraph`, cut from `origin/main` 6dc4540. No in-flight worktree (`execute/507`,
`execute/628`, `execute/687`) touches a CodeGraph file (checked 2026-12-04).

## Global Constraints

- Delete, don't deprecate: no feature flag, no stub route, no "removed" placeholder tab.
- Records of a moment stay untouched: `audits/**`, `docs/superpowers/**` other than this plan, `docs/subsystems/spawn.md`'s 2026 SIGTERM measurement row.
- Never reflow prose you are not otherwise changing (blame). New prose wraps at 160 columns.
- `main` is PR-only. PR title: `feat(management)!: remove the CodeGraph view` (major is 0, so `!` cuts a minor; it is honest that two API routes went).
  The PR body needs a `What's new` line and an *Unproven* row (see Task 5).
- CI is the full-suite gate: locally run only the suites each task names, never the whole `pnpm test`.

## What stays on purpose (the final grep's allowlist)

`git grep -il codegraph` after Task 4 must list only these, each for the reason given:

| Path | Why it stays |
|------|--------------|
| `audits/**` | dated audit records and audit-manager's `coverage.json`; the tool re-reads disk, a stale row for a deleted file is its business |
| `docs/superpowers/**` | specs, decisions and this plan are records of a moment |
| `docs/guides/learning/hooks/**` | describes the user's global `codegraph-gate.sh` hook as it was in that session, not this repo's feature |
| `docs/subsystems/spawn.md` | the measured SIGTERM row names the processes that were running then |
| `test/sessions/management.test.ts`, `test/settings/configs-entries.test.ts` | `codegraph` is just the sample MCP server name in a Claude Configs fixture |
| `test/guards/outbound.test.ts` | only the synthetic-source example in the runner-parser case (`function r(bin = 'codegraph')`); the `COMMANDS` entry goes |
| `docs/subsystems/view-persistence.md` | names the two retired keys Reset still sweeps (Task 4) |
| `client/src/hooks/useSettings.tsx` | the two retired localStorage keys, kept in `OWNED_KEYS` so Reset sweeps them (Task 1) |
| `test/settings/client-settings.test.ts` | the case proving a stored `managementTab: 'codegraph'` falls back to `git` (Task 1) |

## Review Focus

1. **A browser whose stored `managementTab` is `'codegraph'`** — must land on Git, not a blank pane or a crash. Pinned by Task 1's clampSettings case.
2. **A device with `management.codegraphLayout` / `management.codegraphInboxFilter` left in localStorage** — Settings › Reset must still clear them. Pinned
   by Task 1's OWNED_KEYS case.
3. **An old tab or script still calling `GET /api/codegraph` or `POST /api/codegraph/run`** — must get the generic JSON 404, never a 500 or the SPA HTML.
   Pinned by Task 2's route cases.
4. **The Management rail tree in every visual baseline** — dropping the third sub-item may move pixels in shots beyond the four CodeGraph ones. Covered by
   Task 3's full `pnpm test:visual` run and a diff read of each re-baselined image.
5. **Coverage floors (`.c8rc.json`: 73 / 92 / 91 / 73)** — the deleted code was well covered, so totals may dip. Not run locally (~30 min); named as
   *Unproven* in the PR, tracked by #687's ratchet.

---

### Task 1: Client — drop the CodeGraph sub-view

**Files:**
- Delete: `client/src/components/management/Codegraph{View,ClockChip,Inbox,Inspector,Matrix,Parts}.tsx`, `client/src/hooks/useCodegraph.ts`,
  `client/src/hooks/useCodegraphRun.ts`, `client/src/lib/codegraph{Clock,Layouts,Levels,MatrixCells,Poll,Text}.ts`
- Delete tests: `test/codegraph/codegraph-client.test.ts`, `codegraph-clock.test.ts`, `codegraph-hooks.test.ts`, `codegraph-key-kinds.test.ts`,
  `codegraph-matrix-cells.test.ts` (check each imports only client modules; any that also imports `server/lib/codegraph*` moves to Task 2)
- Modify: `client/src/components/management/ManagementView.tsx` (import, the `codegraph` branch, docblock → "two sub-views, Projects and Git")
- Modify: `client/src/components/SideRail.tsx:82,91` (comment and the `management` items: Git, Projects)
- Modify: `client/src/lib/settings.ts:49,259` (`ManagementTab = 'git' | 'projects'`; `MANAGEMENT_TABS` to match)
- Modify: `client/src/hooks/useSettings.tsx:33-36` — move `management.codegraphLayout` and `management.codegraphInboxFilter` out of the live groups into the
  "nothing writes them now, Reset still sweeps" group at the end; `management.gitInboxFilter` stays live
- Modify: `client/src/lib/writeRefusal.ts:6,12,15` — `NOT_PINNED` typed by `OpenFolderError` alone; comment names only `POST /api/open-folder`
- Modify: `client/src/styles.css` — delete the `── Management › CodeGraph ──` block (≈ lines 3299–3340, every `.cg-*` rule plus `.git-chip.cg-chip-run`,
  `.git-sync.cg-live`, `.git-mx tr.cg-mx-confirm`, `.git-mx .cg-num`); rewrite the Routines block comment (≈ line 3341) so it no longer cites the codegraph chip
- Modify comments only: `client/src/styles.css:1556` (the Analytics lesson-line comment names `.cg-facts`; describe the grid without that class),
  `client/src/lib/gitStatsText.ts:134` (drop "twin of `codegraphWhyLine`"), `client/src/lib/revealPane.ts:3` ("the Git inspector")
- Modify tests: `test/settings/post-write.test.ts` (drop the `runNote` import and its one assertion at :128), `test/ui/persisted-value.test.ts` (drop the
  `codegraphInboxFilter` import and its case at :217–221), `test/git/poll-fetch.test.ts:80,92` (drop `useCodegraph` from the hook list, comment → "The Git
  view's gate"), `test/settings/client-settings.test.ts:124` (see Step 1)
- Modify: `test/visual/views.spec.ts` — the three `codegraph-*` members of the `kind` union (:19), the `CG` const (:66–71) and its four rows with their
  comment (:95–100), the shot-count docblock (drop "4 codegraph layouts") and `EXPECTED_SHOTS` 104 → 100. Here, not in Task 3: `tsconfig.json` includes
  `test`, and `test/visual/stage.ts:26` types the rows' `managementTab` as `ManagementTab`, so the `'codegraph'` rows break `pnpm typecheck` at Step 4
- Delete: `test/visual/__screenshots__/management-daylight-{1280-codegraph-inbox,1280-codegraph-inspector,1280-codegraph-matrix,375-codegraph-inbox}.png`
- Modify: `docs/subsystems/visual-tests.md:13,21,38` — 104 → 100 shots at :13 and delete that row's clause listing the four CodeGraph shots; drop the `+ 4` term from :21's sum (total 100); delete :38's
  CodeGraph-shots paragraph

**Interfaces:**
- Produces: `ManagementTab = 'git' | 'projects'`. Task 2 relies on no client file importing a `Codegraph*` type from `shared/types.ts` after this task.

- [ ] **Step 1: Write the failing tests** in `test/settings/client-settings.test.ts`, inside the Management sub-tab case (rename it "accepts projects and
  git, maps a stored pinned to projects and a stored codegraph to git"):
  - `clampSettings({ managementTab: 'codegraph' }).managementTab === 'git'`, message "the removed CodeGraph sub-view falls back to Git".
  
  And a new case in `client-settings.test.ts` (the only `OWNED_KEYS` case today is in `codegraph-client.test.ts:461`, which this task deletes):
  - `OWNED_KEYS` includes `'management.codegraphLayout'` and `'management.codegraphInboxFilter'` ("Reset still sweeps the retired CodeGraph keys").

- [ ] **Step 2: Run, expect the first to fail** — `pnpm tsx test/settings/client-settings.test.ts`: the codegraph case FAILS (it is still a valid tab);
  the OWNED_KEYS case passes already and is a guard against Step 3 dropping the keys outright.

- [ ] **Step 3: Delete and modify** the files above.

- [ ] **Step 4: Verify**
  - `pnpm typecheck` → clean.
  - `pnpm tsx test/settings/client-settings.test.ts`, `test/settings/post-write.test.ts`, `test/ui/persisted-value.test.ts`, `test/git/poll-fetch.test.ts`
    → all pass.
  - `git grep -n "cg-" client/src` → no hits.
  - `pnpm tsx test/guards/guide-tools.test.ts` → pass. Guides under `docs/guides/` quote `styles.css`, `shared/types.ts`, `server/api.ts` and others by line
    (2026-12-04); on a failure use the guide's `tools/citations.mjs --fix` then `tools/build.mjs`, never a moved stamp.

- [ ] **Step 5: Commit** — `feat(management)!: drop the CodeGraph sub-view from the client`.

### Task 2: Server and shared types — drop the routes and the CLI runner

**Files:**
- Delete: `server/lib/codegraph.ts`, `server/lib/codegraph-store.ts`, `test/codegraph/codegraph.test.ts`, `test/codegraph/codegraph-store.test.ts`,
  `test/api/api-codegraph.test.ts`, `test/fixtures/codegraph-status-1.6.2.json`; then the empty `test/codegraph/` folder
- Modify: `server/api.ts` — the `codegraph-store` import (:69), the `Codegraph*` type imports (:96), `serveCodegraph`, `CODEGRAPH_RUN_REFUSALS`,
  `serveCodegraphRun` (:1620–1660)
- Modify: `server/index.ts:47,351–357` — the import names and both route branches with their comment
- Modify comment: `server/lib/management.ts:978` (drop "the CodeGraph view" from the pin-row reader list)
- Modify: `shared/types.ts:2196–2268` — delete `CodegraphRunKind`, `CodegraphRun`, `CodegraphLastRun`, `CodegraphIndexState`, `CodegraphStats`,
  `CodegraphRepo`, `CodegraphResponse`, `CodegraphRunRequest`, `CodegraphRunRefusal`; `:1240` comment drops "a codegraph run"
- Modify tests/guards: `test/api/api-pin-warms.test.ts:65` (drop the row), `test/api/api-write-trust.test.ts:35` (drop `serveCodegraphRun`),
  `test/guards/write-paths.test.ts:40` (drop `'serveCodegraphRun'`), `test/guards/request-types.test.ts:66` (drop `'CodegraphRunRequest'`),
  `test/guards/outbound.test.ts:134` (drop the `server/lib/codegraph.ts` `COMMANDS` entry; keep the :210 parser example)
- Delete: `test/visual/fixtures/codegraph.ts`; Modify: `test/visual/fixtures/index.ts:6,56` (import and the `/api/codegraph` entry). Here, not in Task 3:
  the fixture imports `CodegraphRepo` / `CodegraphResponse` / `CodegraphStats` (:10), which this task deletes
- Modify: `.claude/CLAUDE.md:95–96` — delete the `lib/codegraph.ts` launches clause (the outbound guard reads this list; it must name no file that is gone)

**Interfaces:**
- Consumes: Task 1 — no client or test import of any `Codegraph*` type, the visual fixture aside (deleted here).
- Produces: none.

- [ ] **Step 1: Write the failing tests** in `test/api/api-management-analytics.test.ts`, next to the existing dropped-path case (`GET /api/management … is a 404 JSON`, :212):
  - `GET /api/codegraph` → status 404, JSON body `{ error: 'not found' }`.
  - `POST /api/codegraph/run` with body `{ dirName: 'x', kind: 'sync' }` → status 404, same body (not 403: no route claims it, so the write gate never runs).

- [ ] **Step 2: Run, expect FAIL** — `pnpm tsx test/api/api-management-analytics.test.ts`: GET answers 200, POST a non-404.

- [ ] **Step 3: Delete and modify** the files above.

- [ ] **Step 4: Verify**
  - `pnpm typecheck` → clean.
  - `pnpm tsx` each of: `test/api/api-management-analytics.test.ts`, `test/api/api-pin-warms.test.ts`, `test/api/api-write-trust.test.ts`,
    `test/guards/write-paths.test.ts`, `test/guards/request-types.test.ts`, `test/guards/outbound.test.ts`, `test/guards/boundary-imports.test.ts`, `test/guards/guide-tools.test.ts` → pass (same
    fix rule as Task 1).
  - `git grep -n "Codegraph" -- server shared client` → no hits.

- [ ] **Step 5: Commit** — `feat(api)!: remove GET /api/codegraph and POST /api/codegraph/run`.

### Task 3: Visual suite — run and re-baseline

The suite's file edits landed in Tasks 1–2 (typecheck needs them there); this task proves them.

- [ ] **Step 1: Run** `pnpm build && pnpm test:visual` (macOS). Expected: the count check passes at 100. If any other baseline fails, open its diff: a
  change confined to the Management rail tree (two sub-items instead of three) is expected — re-baseline with `pnpm test:visual --update-snapshots` and
  read each updated PNG before committing it. Any other diff is a bug in Task 1; stop and fix it there.
- [ ] **Step 2: Commit** any re-baselined PNGs — `test(visual): re-baseline after the CodeGraph removal`; nothing to commit if none changed.

### Task 4: Docs and repo metadata

**Files:**
- Delete: `docs/subsystems/codegraph.md`, `.codegraph/.gitignore`
- Modify: `docs/.docs-sync.yml:92–93` (the codegraph entry)
- Modify: `docs/overview.md` — :59–61 (the "third thing the server launches" paragraph; renumber the prose if it counts launches), :114–115 (both route
  rows), :268–269 (both lib rows), :382–389 (Management section: Git | Projects, drop the CodeGraph component list), :406 (both hooks), :443–446 (the
  codegraph lib entries and "codegraphClock (its CodeGraph twin …)"), :457 (`codegraph` in the subsystem list), :563 (the §Map line)
- Modify: `README.md:19,42,142,276` — drop "and CodeGraph index status", the table row, the Management bullet, and `codegraph` / "CodeGraph" from the
  launched-programs sentence
- Modify: `docs/subsystems/configs.md:78`, `remote-access.md:60,67`, `sessions.md:620`, `settings.md:54` (`managementTab` is `git` | `projects`),
  `docs/workflows/configuration.md:33` (drop "codegraph runs" from the `REMOTE_ANSWER` row's list of writes that keep working),
  `view-persistence.md:54,80–85` (Git | Projects; the two codegraph keys become "retired, Reset still sweeps them" in the same sentence that names the
  pre-rename keys)

- [ ] **Step 1: Edit** the files above. Leave every `<!-- docs-sync: … -->` provenance stamp as it is (`/docs-sync` re-baselines later).
- [ ] **Step 2: Verify**
  - `git grep -il codegraph` → exactly the allowlist table's paths, nothing else.
  - `git grep -n "subsystems/codegraph.md\|(codegraph.md)"` → no hits (no dead links).
  - `pnpm tsx test/guards/guide-tools.test.ts` and `pnpm tsx test/infra/ci-scope.test.ts` → pass; plus any suite `git grep -l "docs-sync.yml\|overview.md" test`
    names.
- [ ] **Step 3: Commit** — `docs: drop CodeGraph from the docs and repo metadata`.

### Task 5: Live check and PR

- [ ] **Step 1: Live check** — dev servers on 4273/5273 from the worktree (memory: worktree-dev-setup; kill only the pids you start). Open Management:
  the rail tree and the sub-tab switcher show Git and Projects only; set `localStorage` `managementTab`-bearing settings to `codegraph`, reload, land on
  Git; `curl -s -o /dev/null -w '%{http_code}' localhost:4273/api/codegraph` → `404`. Screenshot the Management view for the PR.
- [ ] **Step 2: PR** — title `feat(management)!: remove the CodeGraph view`, template sections Server / Client / Docs. *What's new*: "Management loses
  its CodeGraph tab; `/api/codegraph` is gone." *Unproven*: `pnpm test:coverage` floors not re-measured (Review Focus 5); `pnpm test:visual` ran on this
  machine only.
- [ ] **Step 3: After merge (user's call, not the implementer's)** — the main checkout's `.codegraph/` holds an untracked 60 MB `codegraph.db` and
  `daemon.log` (2026-12-04) that the deleted `.gitignore` was hiding; after the pull they show as untracked. `rm -rf .codegraph` there if the index is
  truly unused.

## Out of scope (user's own setup, not this repo)

- The global `codegraph-gate.sh` `UserPromptSubmit` hook and the "CodeGraph is opt-in" line in `~/.claude/CLAUDE.md` — they belong to
  `~/claude-global/`, changed through `settings/base.json` + `bootstrap.sh`, never by hand.
