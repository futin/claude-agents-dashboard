# Routine run log: design

Date: 2027-01-02. Mock: [`2027-01-02-routine-run-log-mockups.html`](2027-01-02-routine-run-log-mockups.html), section "Picked". The other sections are the
layout before this change and the options that were not picked. Where the mock and this text differ, this text wins; [Differences from the
mock](#differences-from-the-mock) lists the cases.

## Why

A row folded open on Routines › Jobs (`client/src/components/routines/JobFold.tsx`) does not answer "what ran when". The time is in the faintest text on screen,
the boldest text is a folder name that is the same on every run, each run takes two rows, and three runs cover only 40 minutes of a job that runs every 20.

## Goal

Reading down the fold gives, per run: when, what it did, how long it took. A failure stands out without opening anything.

Not in scope: the Runs page, the ledger row above the fold, the server and `shared/types.ts`, and the text a job prints. Failure if: folding ever hides a
failure, a cost or a session link.

## Approaches

| | What | Trade-off |
|---|---|---|
| A. Run log | one line per run, time first | simplest, same habit as the Runs page; repeats take a line each |
| B. Timeline | a vertical line, repeats folded into one stop | shows when something changed; taller per stop |
| C. Week grid | 7 days by 24 hours, one mark per run | best for gaps; most to build, one result at a time, near empty for a nightly job |

**Picked: A with B's folding.**

## The design

**A line**, left to right: status dot, time, what it did, then `by hand`, a one-step run's session link, cost, duration, and a chevron when it opens.

- Dot and text colour, first match wins: live while running, plain text; mustard (`--mustard-ink` text) when lost or refused; red (`--red` text) when a step
  failed or timed out or the run has its own error, a partial failure included (the ledger's amber is not used here); mustard when the run was stopped, which
  the log may record as `ok` or `failed`; grey (`off`), plain text, when it has steps and all were skipped; else green, plain text. There is no pill: the text
  itself names the state.
- Time: `12:47` under a day heading (`Today`, `Yesterday`, `Mon 28 Dec`). When no two of the loaded runs share a day, there are no headings and the day goes in
  the time column: `Yesterday 22:00`. The test reads all loaded runs but the running one, not only the drawn ones. All times are in the host's zone
  (`ctl.timeZone`) when the server names one. A late run keeps its `late` mark beside the time. A start time that cannot be read shows `—`, and such a run never
  folds.
- What it did. A run has *several steps* when `run.total` is over 1; only a `foreach` job has them, so the word is always `repos`. `failed` counts steps whose
  outcome is `failed` or `timeout`; names are `stepName`'s. First match wins:
  1. the run's own error or the reason it is lost or refused (`runErrLine`), after its state: `failed: <error>`, `lost: <why>`, `not run: <why>`;
     `lost` or `not run` alone when the log gives no reason
  2. several steps, some failed: `1 of 6 repos failed: memwatch`, the 6 being `run.total`; several names are joined with `, `; a stop after it adds `, then
     stopped`. A run whose state is `failed`, that was not stopped, has no error of its own and shows no failed or timed-out step (a `step-end` record is
     missing) reads `failed`, in red with a red dot, whatever its number of steps.
  3. several steps and the run was stopped: `stopped after 3 of 6 repos`, the 3 being the ok and skipped steps, so the one it was stopped in does not count
  4. no step at all: `stopped` when it was, else `no steps ran`
  5. several steps, none failed: `12 repos ok`, counting only the ok ones, so 12 ok and 2 skipped read `12 repos ok, 2 skipped`; 1 ok and 5 skipped `1 repo ok,
     5 skipped`; all skipped `12 repos skipped`
  6. one step, not ok: its word and its reason, `failed: <error>`, `timeout: <error>`, `stopped: <error>` or `skipped: <why>`. The reason is `stepErrText`, else
     `exit <n>` for a non-zero exit; the word stands alone when there is none or it is the same word. Unless it was skipped, the step's repo follows in muted
     text, since no step row names it
  7. one step, ok: its output line, else `<stepName> ok` with the model in muted text. A one-step run stopped after its step finished keeps its text, in
     mustard, with `stopped` in muted text instead of the model.
- Text wraps; it is never cut off with an ellipsis. A long URL may break anywhere.
- A running run is the first line, above the first day heading: `Now` in the time column, its text, and the time so far as its duration (`1m 20s so far`). The
  text is `running · 3 of 12` (finished steps of `run.total`), for one step `running · <repo>`, or `running` when the step names none. It carries `by hand` and
  `late` like any line, opens when it has several steps, never folds, and counts as one of the 16 runs and one of the 8 lines. Until the answer
  holds it too, it is added to `matched`.

**Folding repeats.** A run joins the line above it only when all of these hold for both runs: same calendar day; state ok and not stopped; at least one step,
and every step ok; no step has a session or a cost (a `costUsd` that is not null); and the steps match one to one on repo, folder (two pins can share a name)
and output (`tail`). The line keeps the newest run's time, `late` mark and duration and adds `3 runs since 10:44`. It says `by hand` only when every run in it
was. Opening it lists each run's time, `late`, `by hand` and duration, then, when the runs have several steps, the steps with their output once, since they are
the same in every run. A late run may fold. Output is compared exactly, so a counter in the text (`20 min`, `40 min`) keeps lines apart. That is accepted:
guessing which digits matter could hide a real change.

**Opening a line.** A line opens when it has folded runs, or several steps of which at least one is recorded. A run with a failed step among several starts open
and lists the steps that are not ok plus `5 more ok`; opened by hand, a line lists every step. That holds for a running or lost run too. Every other line starts
closed.

A step row has its dot (ok green; failed and timeout red; stopped mustard; skipped grey; no outcome yet live while its run is running, else mustard), its name
with the model in muted text, the session link, the cost and the duration, and under them its text: rule 6 for a step that is not ok, else its output, nothing
when it has none or is still running, and `lost` when its run was lost before it ended. `run again` follows the error where `canRunAgain` allows it; on a
one-step run, which has no step row, it sits under the line's text. On the phone the model is hidden and the session link follows the name; the cost stays.

What the user opened or closed holds across polls, also for a failed line that started open. The choice is stored for every run the line holds, and a line takes
the choice of its newest run that has one. So it survives a newer repeat joining the line, and the oldest loaded run dropping out of it.

**How many.** The fold asks for 16 runs and draws at most 8 lines. 16 and not more because the answer is fetched again on every poll: 40 runs of an hourly job
over 12 repos were 176 KB (2027-01-02), so 16 are about 70 KB, against 13 KB for the 3 runs asked for before. Day headings are not lines. When the last line
drawn reaches the oldest loaded run and older ones exist, its count reads `3+ runs since 10:44`, because the rest of the repeat was not loaded. "Older ones
exist" means `matched` is more than the number of runs in the answer. A line of a single run never shows a count.

**Around the lines.** The stats row loses the file path; the file name moves to the foot, its full path in the app's own tooltip (`useFloatingTip`), not
`title`. The foot link reads `All 19 runs →`, or `Open in Runs →` when every matching run is in a drawn line. The 19 is the answer's `matched`, what the Runs
page lists for the job; it counts refused runs, which the stats row's `runs` does not. The file name always shows; the link only when there are runs, as today.
The loading, failed-fetch, no-runs and file-error messages stay as they are. The phone's Run now and Edit buttons stay as they are.

**Phone.** Dot, time, text, duration. `by hand` and the session link (`session →`) follow the text instead of having columns. A line that opens shows its cost
only once open, on its step rows; a line that cannot open (one step) puts its cost after the text, or the phone would never show it.

## Differences from the mock

The mock draws these otherwise or not at all: the state words (`failed:`, `lost:`, `not run:`), `, 2 skipped`, mustard for lost, refused and stopped, the repo
after a one-step failure, the file name's tooltip, the running line, the `late` mark, `3+ runs`, the shared steps under a folded line's runs, the model and
session link on a step row, a one-step run's cost on the phone, and the session link's text (`session →`, as elsewhere in the app, not `session`). Everything
else follows the mock.

## Left to the builder

Class names for the new elements (`rtn-` prefix, tokens only, min-width queries only), where the line-building and folding helpers sit inside
`client/src/lib/routines.ts`, and removing `runKicker` (with its test cases) and `.rtn-kick` rules only where nothing else uses them (`RunNowPopover` does use
`.rtn-kick`).

## Checks

- Unit tests in `test/routines/`: each text rule above; the dot order, with a run stopped inside a step; both foot-link texts; each folding condition with a
  case that breaks it alone; a day boundary in a named zone; the `3+` count; 8 lines from 16 runs; a live run never folding; a stopped run never folding; the
  all-different-days switch; the open state across a poll that adds and drops a run.
- `/ui-verify` against the mock at 1280 and 375, in daylight and midnight. No visual baseline draws an open fold today, so add one for each width.
- Docs: a short paragraph on the folding rule in `docs/subsystems/routine-runs.md`.

## Calls made without asking

8 lines and 16 runs; folding stops at midnight; the file path moving to the foot; cost hidden on phone until opened; a skipped run never folds, so a gate that
skips every 20 minutes takes a line each time. Say so if any is wrong.
