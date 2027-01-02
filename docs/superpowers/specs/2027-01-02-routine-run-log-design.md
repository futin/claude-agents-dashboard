# Routine run log: design

Date: 2027-01-02. Mock: [`2027-01-02-routine-run-log-mockups.html`](2027-01-02-routine-run-log-mockups.html), section "Picked". The other sections are the layout
before this change and the options that were not picked.

## Why

A row folded open on Routines › Jobs (`client/src/components/routines/JobFold.tsx`) does not answer "what ran when". The time is in the faintest text on screen, the
boldest text is a folder name that is the same on every run, each run takes two rows, and three runs cover only 40 minutes of a job that runs every 20.

## Goal

Reading down the fold gives, per run: when, what it did, how long it took. A failure stands out without opening anything.

Not in scope: the Runs page, the ledger row above the fold, the server and `shared/types.ts`, and the text a job prints. Failure if: folding ever hides a failure, a
cost or a session link.

## Approaches

| | What | Trade-off |
|---|---|---|
| A. Run log | one line per run, time first | simplest, same habit as the Runs page; repeats take a line each |
| B. Timeline | a vertical line, repeats folded into one stop | shows when something changed; taller per stop |
| C. Week grid | 7 days by 24 hours, one mark per run | best for gaps; most to build, one result at a time, near empty for a nightly job |

**Picked: A with B's folding.**

## The design

**A line**, left to right: status dot, time, what it did, then `by hand`, session link, cost, duration, and a chevron when it opens.

- Dot: green ok, red failed, mustard lost or refused, live while running, grey (`off`) when every step was skipped. A green run has no pill. A failed, lost or refused
  one says so in coloured text.
- Time: `12:47` under a day heading (`Today`, `Yesterday`, `Mon 28 Dec`). When no two of the loaded runs share a day, there are no headings and the day goes in the time
  column: `Yesterday 22:00`. All times in the host's zone (`ctl.timeZone`). A late run keeps its `late` mark beside the time.
- What it did, first match wins:
  1. the run's own error, or why it is lost or refused (`runErrLine`)
  2. several steps, some failed: `1 of 6 repos failed: memwatch`
  3. several steps, none failed: `12 repos ok`, with `, 2 skipped` added when there are skips
  4. one step: its error, else `skipped: <why>`, else its output line, else `<repo> ok` with the model in muted text
- Text wraps; it is never cut off with an ellipsis. A long URL may break anywhere.
- A running run is the first line: `Now`, `running · 3 of 12`, and the time so far.

**Folding repeats.** A run joins the line above it only when all of these hold for both runs: same calendar day; state ok; every step ok; no step has a session or a
cost; and the steps match one to one on repo and output. The line keeps the newest run's time and duration and adds `3 runs since 10:44`. Opening it lists each run's
time, trigger and duration. Output is compared exactly, so a counter in the text (`20 min`, `40 min`) keeps lines apart. That is accepted: guessing which digits matter
could hide a real change.

**Opening a line.** A line opens when it has several steps or folded runs. A failed run with several steps starts open and lists the steps that are not ok plus
`5 more ok`; opened by hand, a line lists every step with its output. `run again` stays where `canRunAgain` allows it, and on a one-step run it sits under the error.
What the user opened stays open across polls, keyed by run id; for a folded line, the id of its oldest loaded run, since a newer repeat changes the newest one.

**How many.** The fold asks for 16 runs and draws at most 8 lines. 16 and not more because the answer is fetched again on every poll: 40 runs of an hourly job over 12
repos were 176 KB (2027-01-02), so 16 are about 70 KB, against 13 KB for the 3 runs asked for before. When the last line drawn reaches the oldest loaded run and older
ones exist, its count reads `3+ runs`, because the rest of the repeat was not loaded.

**Around the lines.** The stats row loses the file path; the file name moves to the foot, its full path in the app's own tooltip, not `title`. The foot link reads
`All 19 runs →`, or `Open in Runs →` when all are shown. The phone's Run now and Edit buttons stay as they are.

**Phone.** Dot, time, text, duration. `by hand` and the session link follow the text instead of having columns. Cost shows only once the line is open.

## Left to the builder

Class names for the new elements (`rtn-` prefix, tokens only, min-width queries only), where the line-building and folding helpers sit inside `client/src/lib/routines.ts`,
and removing `runKicker` and `.rtn-kick` rules only where nothing else uses them (`RunNowPopover` does use `.rtn-kick`).

## Checks

- Unit tests in `test/routines/`: each text rule above; each folding condition with a case that breaks it alone; a day boundary in a named zone; the `3+` count; 8 lines
  from 16 runs; a live run never folding; the all-different-days switch.
- `/ui-verify` against the mock at 1280 and 375, in daylight and one dark theme. No visual baseline draws an open fold today, so add one for each width.
- Docs: a short paragraph on the folding rule in `docs/subsystems/routine-runs.md`.

## Calls made without asking

8 lines and 16 runs; folding stops at midnight; the file path moving to the foot; cost hidden on phone until opened. Say so if any is wrong.
