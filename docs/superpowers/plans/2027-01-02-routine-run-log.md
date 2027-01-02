# Routine Run Log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The opened row on Routines › Jobs reads as a log: one line per run with the time first, what it did and how long it took, with identical repeats
folded.

**Architecture:** Pure helpers in `client/src/lib/routines.ts` turn the loaded runs into lines (text, dot, heading, fold, count) and hold the open-state rule.
`JobFold.tsx` only draws them. New `rtn-` rules in `styles.css` lay a line out as a grid, compact below 1024 and with columns from 1024. No server change.

**Tech Stack:** React, TypeScript, node-assert suites with happy-dom (`test/client-dom.ts`), Playwright for the visual suite.

**Spec:** `docs/superpowers/specs/2027-01-02-routine-run-log-design.md`. Read it whole before any task: its rules hold the exact wording.

**Mock:** `docs/superpowers/specs/2027-01-02-routine-run-log-mockups.html`, section "Picked" only. Its renderer is the last `pick` function and its styles are
the `.rtn-log2`, `.rtn-lrow`, `.rtn-lday`, `.rtn-side`, `.rtn-steps` and `.rtn-foot` rules. Line 163 is one huge data line: never print it. Where the spec lists
a difference from the mock, the spec wins.

**This plan gives behaviour and exact test cases, never literal code. That overrides the writing-plans rule that a test step carries code.** Names and
signatures under *Interfaces* are fixed, because other tasks use them. The implementer writes every body and may disagree with a step, saying why in the report.

## Global Constraints

- No change under `server/` or `shared/`. No new dependency.
- No colour or shadow literal in `styles.css` below the token block. New classes start with `rtn-`. Only `min-width` media queries
  (`test/guards/breakpoints.test.ts`).
- The compact layout holds below 1024 and the columns from 1024, where `.rtn-hide` and `.rtn-phone` already swap. A `.rtn-hide` element whose own rule sets a
  display needs its pair in the 1024 list (comment above `.mgmt-title.rtn-title`).
- Never a `title` attribute. Folding never hides a failure, a stop, a cost or a session link.
- Comments say why, not what. Authored text wraps at 160 columns. Invented names only in fixtures and tests (`api`, `web`, `docs`).
- Nothing starts, stops or writes to the dashboard on 4173 or 5174; `GET /api/routines/runs` on 4173 may be read. Kill only a pid you recorded.
- Run only the suites a task names, never the whole `pnpm test`. Commit by path on `feat/routine-run-log`, ending
  `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Never push.

## Review Focus

- A poll adds a newer repeat and drops the oldest loaded run while a line is open or closed by hand: it stays as the user left it. Task 1, Task 2.
- A run stopped between steps is logged with state `ok`: it says so and never folds. Task 1.
- The live run is in `row.running` before the runs answer has it, then in both: one line, and the totals stay right. Task 1.
- A session link whose transcript is gone answers in a narrow column: the message is readable and nothing overflows. Task 2, Task 4.
- An output line that is one long URL at 375: it wraps and the page does not scroll sideways. Task 3, Task 4.

---

### Task 1: Build the lines

**Files:**
- Modify: `client/src/lib/routines.ts` (next to `foldRuns`; `dayDiff`, `dayKey`, `wall`, `clock2`, `WEEKDAYS`, `MONTHS` are private there and stay so)
- Create: `test/routines/run-log.test.ts` (same shape as `test/routines/routines-view.test.ts`, main guard included; `test/run-all.ts` finds it by itself)

**Interfaces:**
- Consumes: `runErrLine`, `stepErrText`, `stepOutLine`, `stepName`, `formatStat` as they are.
- Produces:
  - `FOLD_RUNS = 16`, `FOLD_LINES = 8`
  - `type SaidTone = '' | 'bad' | 'warn'`; `interface Said { text: string; tone: SaidTone; aside: string | null }`, `aside` being the muted text after it: a
    model or a repo
  - `type LogDot = 'live' | 'lost' | 'bad' | 'off' | 'ok'` (the `.rtn-dot` modifiers)
  - `runSaid(run: RoutineRun): Said`, `runDot(run: RoutineRun): LogDot`
  - `stepSaid(step: RoutineStep, runState: RoutineRun['state']): Said | null`, `stepDot(step: RoutineStep, runState: RoutineRun['state']): LogDot`
  - `interface RunLine { runs: RoutineRun[]; heading: string | null; day: string | null; clock: string; took: string; cost: number | null; byHand: boolean;
    repeat: string | null; opens: boolean }` with `runs` newest first and `cost` the newest run's sum (`runCost`, private there), null when no step has one
  - `buildRunLines(runs: readonly RoutineRun[], opts: { now: Date; tz?: string; older: boolean }): { lines: RunLine[]; drawn: number }`, `drawn` counting runs
  - `runTotal(running: RoutineRun | null, fetched: readonly RoutineRun[] | undefined, matched: number): number`
  - `lineOpen(choices: ReadonlyMap<string, boolean>, line: RunLine): { open: boolean; chosen: boolean }`
  - `chooseLine(choices: ReadonlyMap<string, boolean>, line: RunLine, open: boolean): ReadonlyMap<string, boolean>`

Test values below use the clock of `routines-view.test.ts`: now is Sunday 2026-04-19 12:00 local.

- [ ] **Step 1: Write the failing tests**

  `runSaid`, one case per spec rule (text, tone, aside):
  - error `no pin ghost in this job`, state failed → `failed: no pin ghost in this job`, bad. Lost with why `wrapper not running` → `lost: wrapper not running`,
    warn. Refused with why `disabled` → `not run: disabled`, warn. Lost with no why and two ok steps of 3 → `lost`, warn. Refused with no why → `not run`, warn.
  - total 6, four steps recorded, one of them failed (`docs`) → `1 of 6 repos failed: docs`, bad. Total 6 with `docs` failed, `web` timeout and
    `api` stopped → `2 of 6 repos failed: docs, web, then stopped`, bad.
  - state ok, stopped, total 6, three ok steps → `stopped after 3 of 6 repos`, warn. State failed, stopped, total 6, two ok, one skipped and `api` stopped → the
    same. Total 6, stopped, no steps → `stopped after 0 of 6 repos`. Total 1, stopped, no steps → `stopped`, warn.
  - no steps, not stopped, total 0 and total 3 → `no steps ran`, plain.
  - 12 ok → `12 repos ok`. 12 ok and 2 skipped (total 14) → `12 repos ok, 2 skipped`. 1 ok and 5 skipped → `1 repo ok, 5 skipped`. 12 skipped → `12 repos
    skipped`.
  - one step failed with tail `boom` → `failed: boom`, bad; no tail or why, exit 1 → `failed: exit 1`; no tail, why or exit → `failed`. Timeout with why
    `timeout` → `timeout`, bad. Stopped with why `stopped` → `stopped`, warn. Skipped with why `remote run` and a JSON tail → `skipped: remote run`, plain; no
    why, no tail → `skipped`. With repo `api` the failed, timeout and stopped ones have `api` as aside, the skipped one null.
  - one step ok: a two-line tail gives its last line; no tail, repo null, cwd `/a/reports`, model `claude-opus-5-6` → `reports ok` with that model as aside;
    with a tail the aside is null.
  - running: total 12 with 3 finished → `running · 3 of 12`; one step with repo `api` → `running · api`; no repo, and no step yet → `running`.

  `runDot` and `stepDot`: running → live; lost and refused (no steps) → lost; lost with a failed step → lost; a partial failure → bad; stopped with state ok →
  lost; stopped inside a step with state failed → lost, but with a failed step beside it → bad; all skipped → off; no steps, ok → ok; mixed ok and skipped → ok.
  A step: ok → ok, failed and timeout → bad, stopped → lost, skipped → off, null outcome in a running run → live, in a lost run → lost.

  `stepSaid`: ok without output → null; null outcome in a running run → null; null outcome in a lost run → `lost`, warn; the rest as the one-step cases above.

  `buildRunLines`, folding. Base pair: two runs on 4/19 at 11:00 and 10:00, each two ok steps, `api` with tail `main at 1a` and `web` with tail `main at 2b`, 20
  s and 30 s long. They fold into one line: `repeat` `2 runs since 10:00`, `clock` `11:00`, `took` the newer run's `20s`. Then one case each that breaks exactly
  one condition and gives two lines: different day; one failed; one stopped with state ok and both steps ok; one with a skipped step; one with a `sessionId` (on
  both runs); one with `costUsd` 0 (on both runs); a different tail in the second step; the two repos swapped; one step fewer; no steps in either; the newer one
  running. A late run still folds. Three runs A, B, A do not fold.
  - `byHand` is true when both runs are manual, false when one is.
  - Day boundary in a zone: runs at `2026-11-30T14:30Z` and `2026-11-30T15:30Z` fold in `UTC` and not in `Asia/Tokyo`.
  - Eight lines from 16 distinct runs, `drawn` 8. Sixteen identical runs: one line, `drawn` 16; with `older` true `16+ runs since …`, with it false `16 runs
    since …`. With `older` true, a last line that does not hold the oldest loaded run has no `+`, and a last line of one run has `repeat` null.

  `buildRunLines`, time. Runs with different output on 4/19 11:00, 4/19 10:00, 4/18 22:00, 4/17 22:00 → headings `Today`, null, `Yesterday`, `Fri 17 Apr`, all
  `day` null. Without the second run → all headings null, days `Today`, `Yesterday`, `Fri 17 Apr`. The switch reads undrawn runs too: nine distinct runs on nine
  days plus a tenth on the ninth's day → headings. A running run on 4/19 beside one finished run on 4/19 → still day-in-column, and its line has `clock` `Now`,
  `day` and `heading` null, `took` `1m 20s so far` for a start 80 s ago. Under headings the line after it carries `Today`. An unreadable `startedAt` → `clock`
  `—`, `day` null, no heading of its own, never folds.
  - `took`: `ms` null on a lost run → empty. `cost`: steps of 0.3, 0.2 and null → 0.5; none with a cost → null.
  - `opens`: a fold, or several steps with at least one recorded; not a one-step run, not total 3 with no steps recorded.

  `runTotal`: matched 5, no live run → 5; live run among the fetched → 5; live run not among them → 6.

  `lineOpen` / `chooseLine`: no choice → a failed run with several steps is open and not chosen, a lost one, an ok one, one stopped inside a step, and a failed
  one with an error and no steps closed; a running one of 12 and a lost one of 6, each with a failed step, open and not chosen. The closed lost one has only ok
  steps. Closing the failed line holds. Open a line of runs `[c, b, a]`; the next poll's line `[d, c, b]` is open and chosen. When two runs of a line hold
  different choices, the newest one's counts. `chooseLine` does not change the map it was given. In each case a second line beside the chosen one (a failed one,
  and a closed fold) keeps its default.

- [ ] **Step 2: Run `npx tsx test/routines/run-log.test.ts`.** Expected: fails on the missing exports.
- [ ] **Step 3: Implement the helpers.** A line that is a fold compares `tail` exactly and `repo` with `===`.
- [ ] **Step 4: Run that suite, `npx tsx test/routines/routines-view.test.ts` and `pnpm typecheck`.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(routines): build the run log's lines`.

---

### Task 2: Draw the log

**Files:**
- Modify: `client/src/components/routines/JobFold.tsx`, `client/src/styles.css` (the `rtn-` block), `client/src/lib/routines.ts` (remove `runKicker`)
- Modify: `test/routines/routines-view.test.ts` (the `runKicker` import, its case at 508, and its two lines in the named-zone case at 910; the `runClock` half
  stays)
- Modify: `test/routines/run-now-popover-components.test.ts` (the case that says the fold asks for `limit=3`: now 16, and its name)
- Create: `test/routines/job-fold-components.test.ts` (helpers as in `run-now-popover-components.test.ts`)
- Mock: `docs/superpowers/specs/2027-01-02-routine-run-log-mockups.html`, section "Picked"

**Interfaces:**
- Consumes: everything Task 1 produces; `splitSteps`, `foldRuns`, `canRunAgain`, `runAgainOnly`, `SessionLink`, `Chevron`, `useFloatingTip`.
- Produces class names Task 3 and 4 address: `.rtn-log` (with `.daily`), `.rtn-lday`, `.rtn-lrow`, `.rtn-time`, `.rtn-said`, `.rtn-side`, `.rtn-steps`,
  `.rtn-foot`.

Structure, top to bottom: the stats row without the file path; the messages as today; `.rtn-log`; `.rtn-foot`; the phone buttons.

- A line that opens is one `<button>` with `aria-expanded`; one that does not is a `<div>`, because only such a line can hold the session link or `run again`.
- Cells: dot, time (with the day and `late`), text with its `aside` or `repeat` in muted text, side (`by hand`, session link, cost, duration, chevron). Below
  1024 `by hand`, the session link and, on a line that does not open, the cost follow the text.
- An open fold lists its runs (time, `late`, `by hand`, duration), then the newest run's steps once when they are several. Any other open line lists steps
  through `splitSteps`: all of them when `chosen`, else the not-ok ones and `5 more ok`.
- A step row: dot, name, model, session link, cost, duration (`stepTook`), then its `stepSaid` text with `run again` after it. Its name is already there, so it
  draws no `aside`. Below 1024 the model is hidden, the session link follows the name, and the cost stays.
- The foot: `All <total> runs →` while `drawn` is under `runTotal`, else `Open in Runs →`; the file name `<job>.md` with its full path through `useFloatingTip`,
  focusable.

- [ ] **Step 1: Write the failing component tests**, the API answered by a stub:
  - The fold asks for `/api/routines/runs?days=7&limit=16&job=j`.
  - A failed run of 6 starts open with one step row and `5 more ok`; a click closes it, another lists 6 rows and no `more ok`.
  - Three identical runs give one `.rtn-lrow` reading `3 runs since …`; opened, three run rows, then each repo's name and output once.
  - Open that fold, tick a poll whose answer adds a newer repeat and drops the oldest: still open. Close a failed line, tick: still closed. A second failed line
    and a second fold in the same answers keep their defaults throughout.
  - A one-step claude run: one `session →` per layout, its cost in the text cell inside `.rtn-phone`, the row a `div`; a click calls `openSession` with its id,
    and a failure's text shows.
  - An opened run of two claude steps: each row has its own session id and cost, the cost outside any `.rtn-hide` and the model inside one.
  - `run again` on a one-step failed run of a fan-out job calls `runNow('j', ['-o-api'])`, with the pins of the existing case for two steps
    (`run-now-popover-components.test.ts:199`).
  - Foot: matched 19 with 8 lines drawn → `All 19 runs →`, calling `allRuns('j')`; matched 2, both drawn → `Open in Runs →`; no runs → no link, `No runs in the
    last 7d.` and the file name. No element under the fold has a `title` attribute. The full path is in the tooltip after a focus on the file name.
  - A late run's line shows `late` by its time, and so does a late run inside an opened fold.
  - A 500 with no earlier answer → `Couldn’t load this job’s runs.`, and the file name.
- [ ] **Step 2: Run `npx tsx test/routines/job-fold-components.test.ts`.** Expected: fails.
- [ ] **Step 3: Draw it from the mock's "Picked" section.** Copy its grid sizes as the starting point; `session →` is wider than the mock's `session`, so size
  that column for it. The running line's `1m 20s so far` may not push the other rows' columns.
- [ ] **Step 4: Remove what is dead.** `runKicker`, and the rules `.rtn-run` (the one inside the 1024 query too), `.rtn-wide`, `.rtn-kick.rtn-gap` and
  `.rtn-kick+.rtn-run,.rtn-err+.rtn-run` once a grep over `client/src` shows no other user. `.rtn-kick`, `.rtn-links`, `.rtn-err` and `.rtn-out` stay: other
  views use them. Reword the `chipClass` case title in `routines-view.test.ts:600`, which names `.rtn-run`.
- [ ] **Step 5: Run every `test/routines/*-components.test.ts`, `routines-view.test.ts`, `run-log.test.ts`, every suite in `test/guards/`, `pnpm typecheck` and
  `pnpm build`.** Expected: all pass.
- [ ] **Step 6: Commit** `feat(routines): show a job's runs as a log`.

---

### Task 3: Baselines and docs

**Files:**
- Modify: `test/visual/fixtures/routines.ts` (a second runs answer, exported as `foldedRuns`), `test/visual/views.spec.ts` (kind `routines-fold`, two cases,
  `EXPECTED_SHOTS` 118 → 120, its comment)
- Create: `test/visual/__screenshots__/routines-daylight-1280-routines-fold.png` and `routines-daylight-375-routines-fold.png`
- Modify: `docs/subsystems/routine-runs.md` (a short section after "The run log"; `client/src/components/routines/JobFold.tsx` added to its `sources`)
- Mock: `docs/superpowers/specs/2027-01-02-routine-run-log-mockups.html`, section "Picked"

- [ ] **Step 1: Add the fixture.** `foldedRuns` answers `/api/routines/runs` for the `nightly-sync` row, all times through `agoIso` (check each run's day
  against `EPOCH` in the suite's zone). At least two runs share a day, so it draws headings. It holds: a late run; three identical shell runs of several repos;
  a failed run of 6 with one failure; a skipped one-step run; a paid one-step claude run with a session and no output; a lost run; a one-step run whose output
  is one URL of over 120 characters with no space. `matched` is above the runs it holds.
- [ ] **Step 2: Add the two shots**, daylight at 375 and 1280, `AA_NOISE`, opening the row through its `.rtn-name` button and waiting for `.rtn-log`. Before the
  shot assert that neither the document nor `.main` scrolls sideways.
- [ ] **Step 3: Run `pnpm build`, then `pnpm test:visual --update-snapshots -g routines-fold`, then `pnpm test:visual -g "routines|matrix"`.** Expected: two new
  files, no changed one, all pass. Look at both images against the mock.
- [ ] **Step 4: Write the docs paragraph**: what folds and what never does, why 16 runs and 8 lines (the spec's measured figures with their date), and that a
  line's open state is kept per run id. Cite no file under `docs/superpowers/`.
- [ ] **Step 5: Run the doc guards in `test/guards/` and `pnpm typecheck`. Commit** `test(routines): pin the open run log` and the doc together.

---

### Task 4: Check it against the mock

**Files:** whatever its defects need among the files of Tasks 1 to 3; commit `fix(routines): match the run log to its mock`.

- [ ] **Step 1: Invoke `/ui-verify`** for the opened row on Routines › Jobs against `docs/superpowers/specs/2027-01-02-routine-run-log-mockups.html`, section
  "Picked", and the spec's *Differences from the mock*: 1280 and 375, daylight and midnight. Drive it with real runs read from `GET
  http://localhost:4173/api/routines/runs?days=7&job=<name>&limit=16` for `pr-merge`, `daily-git-sync`, `backlog-manager-tick` and `pull-all`, plus fixtures for
  what the live log lacks: a running run, a lost and a refused run, a stop between steps, a session link that fails.
- [ ] **Step 2: Fix its defects on the branch**, re-run the suites each fix touches, and re-baseline the two shots when a fix changes them.
- [ ] **Step 3: Run the affected `test/routines/` suites, `pnpm typecheck` and `pnpm build` once more** and keep the output for the report. Commit.
