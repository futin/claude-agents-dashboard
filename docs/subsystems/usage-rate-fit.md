# Usage rate fit (the 5-hour fitter)

The fitter that turns ledger intervals into a tokens-per-point rate per model, its coverage breakdown, and the separated rate every drift figure reads. Part of
[usage-limits](usage-limits.md); its input is [usage-ledger](usage-ledger.md), and the joint fits it mentions are in [usage-rate-splits](usage-rate-splits.md).

## The fitter (`lib/usage-rate.ts`, pure)

`joinIntervals` pairs consecutive history samples — same window under the same
`sameWindow` slack, utilization not falling — and gathers the ledger's overlap
with each pair. On a ledger sorted by `t` — file order, which is sorted in production — the gather binary-searches the first line ending after the pair's
start and walks forward until a line ends at or past `toT + maxSpan` (`maxSpan` the longest line, so overlapping lines are never cut off); an unsorted
ledger gets the full scan. Same lines, same order, so the sums are bit-identical either way. The full scan per interval cost ~2.3 s per rates request on
this machine's 17,032 ledger lines (measured 2026-11-24, #540). Then each interval is classified:

| Condition | Kind | Used for |
|---|---|---|
| coverage < 80%, and the span ends at or before the provable start of recording | `pre-ledger` | nothing — but nothing is wrong: the ledger did not exist yet, and this ages out of every window on its own |
| coverage < 80% with **zero** milliseconds covered, after that start | `gap` | nothing — the recorder was down. The only one of the three that reports a fault |
| coverage < 80% with something covered | `partial` | nothing — the recorder ran but the tokens are incomplete, which is not the same as absent |
| `Δutil ≤ 0.01` | `idle` | both joint fits and the separated rate — its tokens feed a tick that lands elsewhere (a measurement, not a hole) |
| weighted tokens < 5 000 | `external` | the disclosed burn share only |
| one model holds ≥ 90% of weighted tokens | `{model}` | both joint fits and the separated rate, like any usable interval; ownership itself feeds only the pooled ratio (weekly, boost) |
| otherwise | `mixed` | both joint fits and the separated rate — never a pooled rate |

The first three used to be one kind called `gap`, and splitting them was worth
doing because **92% of what it reported was a startup artifact**: measured over
the 17-day baseline, 752 intervals carrying 438.0 utilization points provably
predate the ledger, 8 intervals carrying 2.0 points are the recorder actually
being down, and 23 intervals carrying 32.0 points are under-covered spans. The
card's scariest number — nearly half of everything the 5-hour counter moved is
unpriced — was mostly the recorder not having existed yet.

All three go through `isUnpriced`, and **every consumer asks through that
predicate rather than naming a kind**. This is not tidiness: the two sites that
compared against `'gap'` literally behaved differently under the split.
`externalShare` failed closed (it named what it skipped), but `usableForSplit`
failed *open* — it returned `kind !== 'gap' && kind !== 'external'`, so a kind
merely added beside `gap` would have walked straight into the two-term fit
carrying tokens that are missing by construction. Today `usableForSplit` returns
false without `reqUsable` (below), and otherwise admits every interval that is
neither `isUnpriced` nor `external`.

Every interval also carries `req` (requests per model) and `reqUsable`.
`reqUsable` is false when **any** contributing ledger line recorded no count
for a model it recorded spend for — one unrecorded line poisons the whole
interval's count, because a partial count fitted as if it were whole
understates the per-request term by an unknown amount. Token totals are
untouched either way, so an interval can be count-unusable and still fit the
pooled ratio exactly as it always did. A line with no `req` **and** no spend
poisons nothing: an event with no tokens is never recorded, so zero tokens is
zero requests.

### The coverage breakdown — two measures, and why they are two

The card discloses two different things about recording, and conflating them
would be the whole bug over again:

- **`coverageBreakdown(intervals, since, until)`** counts *utilization points*
  per kind over the horizon: `priced`, `mixed`, `external`, `preLedger`, `gap`,
  `partial`, and `moved` as the sum of every non-`idle` bucket. Idle is in no
  bucket and out of `moved` for the same reason `externalShare` excludes it —
  it measures nothing moving, and putting it in the denominator would shrink
  every share by however long the machine sat quiet. The other six sum to
  `moved` exactly, so a reader can check the split themselves.
- **`ledgerBreakMs(ledger, since, until)`** sums the milliseconds between two
  consecutive ledger lines that do **not** abut. It takes the ledger rather
  than the intervals on purpose: the server that writes the ledger also writes
  the history log, so most of these breaks overlap no interval at all and the
  point buckets cannot see them. Live, the ledger has ~12.4 h of such breaks
  inside a baseline in which downtime cost 2.0 points — the hours say how much
  *time* went unrecorded, the points say what it *cost*. Publishing only the
  hours would read as 12.4 h of lost spend.

**The start of recording is the ledger's first line's `prevT`, guarded by a
rotation mark and by file size.** The first line covers `(prevT, t]`, so `prevT` is the instant before
which nothing was ever recorded — but only if no earlier line was ever trimmed
away. `rotateLedgerIfNeeded` trims to `floor(MAX_LEDGER_BYTES / 2)` and opens the
trimmed file with a `{"rotated": <ms>}` line. A ledger rotated before that mark
existed (#808) carries none, so size is the fallback: at or above
`LEDGER_UNROTATED_MAX_BYTES` (exactly half the maximum, and asserted equal to it)
it may have been trimmed and grown back. Under either sign `ledgerStartMs` returns
`null` and refuses to guess: the
`pre-ledger` kind then collapses into `gap`, the payload says
`startProvable: false`, and the card states outright that the start is unknown
rather than reporting downtime that never happened. An explicit *start* marker
line, as opposed to the rotation mark, was rejected — it would be unparseable to every existing reader and would
say nothing about the data already on disk, which is the data that raised the
question. At the current ~85 bytes a line that is ~287 days of continuous
recording away, but the guard is not decoration: a heavy multi-model line is
several hundred bytes.

**An interval that straddles the start of recording is `gap`, not
`pre-ledger`** — the test is on `toT`, not `fromT`. Such an interval is not
provably unrecorded, so it classifies on its actual coverage. That overstates
the recorder-down bucket by at most one interval per install; testing `fromT`
instead would swallow a genuine hole that happens to abut the boundary, which
is the direction that hides a fault.

**Request counts are pro-rated at the edges as a float, exactly like tokens.**
A count is an integer event stream, so half a tick's requests is not a thing
that happened — but attributing a straddling tick's count whole to one side
would make the two regressors disagree about the same two edge minutes, and it
is their *ratio* the split fit measures. The fraction is unbiased under the
same uniform-spend assumption the tokens already make, and bounded by the same
two ticks per interval.

**The join is overlap-weighted, and that was measured rather than chosen.** The
two logs sit on different grids: history samples are write-on-change, so an
interval starts and ends whenever utilization moved, while ledger ticks land
once a minute. Counting only the lines lying *wholly* inside an interval —
the obvious rule, and the one the plan specified — throws away up to a minute at
each edge, which is most of a short interval. Run against real logs it
classified **759 of 759** intervals as `gap`: the feature measured nothing at
all. Consecutive ticks tile the timeline, so summing *overlaps* instead recovers
the full duration whenever the recorder was up and falls short by exactly the
minutes it was not — which is what the coverage floor is meant to test. The two
edge ticks are split pro rata, which assumes uniform spend inside those two
minutes; that is the one approximation, it is bounded, and the alternative was
measuring nothing.

### The separated rate — every other model priced out

**Dominance, not decomposition — for ownership.** With a handful of models and one equation per interval, a least-squares split of *one* interval is
under-determined exactly when it matters (two models always used together), and a wrong split is indistinguishable from drift. So no interval is split.
`DOMINANCE` still names an interval's owner, and ownership still feeds `poolRate` / `rateFor` — Σ tokens / Σ dUtil over the intervals one model owns. That
pooled ratio now serves only the weekly figures (`ModelWeeklyRate`, over `joinWeeklyIntervals`), the off-peak boost detector (`lib/usage-boost.ts`) and
`scripts/probe-usage-split.ts`. **No 5-hour figure on the card reads it.**

**`mixed` is discarded by no 5-hour figure.** Both joint fits ([usage-rate-splits](usage-rate-splits.md)) and the separated rate read it;
that is where the information about telling two models
apart actually lives (on live logs, 50 of 58 `mixed` intervals contained fable, against its 16 owned ones). `DOMINANCE` is therefore load-bearing for the
pooled ratio and for a model's surface in an interval, and irrelevant to either joint fit and to the separated rate's span totals.

**Why the pooled ratio could not price a model that shares its sessions.** Measured 2026-11-09 over the live ledger, three things went wrong on mixed days,
the first being the big one:

1. **Carry-over across the whole-percent tick.** Utilization is read in whole points and intervals are 1–2 minutes long, so a point earned mostly by Fable in
   a `mixed` interval often ticks over in the *next* interval, which Opus happens to own. On 2026-11-09 the five Opus-owned intervals recorded 5 points while
   their own tokens, priced at the models' known rates, explain ~2.6. The two-term fit's own comment already said spend often lands in one interval and its
   visible rise in the next; the pooled ratio ignored it.
2. **Owned-only sampling.** On 2026-11-09, 44 of 61 points sat in `mixed` intervals the pooled ratio discards, leaving 5 points to price Opus from, every
   carried-over point counting in full.
3. **Idle intervals dropped.** An interval whose utilization did not move is `idle`, never owned, so its tokens vanished from the numerator while the tick
   they fed was counted elsewhere — selection on the dependent variable. Adding idle intervals back raised the separated Opus figure ~10–20% a day.

The in-interval leak through the 90% rule is small (pricing the minor models inside Opus-owned intervals moved the 17-day Opus pooled rate +2%, 482k → 490k,
2026-11-09), so the fix is not a tighter `DOMINANCE`: the rule works inside an interval and cannot see carry-over *between* intervals.

**The estimator** (`separatedRate`). For model M over a span S — a UTC day, the 3-day current window or the baseline range:

```
separatedPerPct(M, S) = W_M(S) / ( U(S) − Σ_{m ≠ M} W_m(S) / rate_m )
```

- `U(S)` is Σ dUtil over every interval in S that `usableForRate` admits — owned, `mixed` **and** `idle`, never `external` or anything `isUnpriced` names.
  It is the joint fit's interval set, and every usable interval counts, those where M spent nothing included: that is what cancels a point carried from one
  tick onto the next, whoever holds it.
- `W_x(S)` is model x's weighted tokens over those intervals (`weightedTokens` with the model id). `rawPerPct` is M's raw tokens over the same residual, so
  the `mix-shift` verdict compares raw and weighted on one estimator.
- `rate_m` is the other model's horizon rate from the shared `SeparationContext` (`separationContext`): **one** `fitRates` run over the full 17-day
  horizon `[now − BASELINE_MS, ∞)` — not `baselineRange()` — built once per request in `shapeUsageRates`, so the headline, the baseline and every day cell
  subtract identically. The joint fit already solves every model with mixed and idle intervals included, so the subtraction rates carry no carry-over bias of
  their own. The current window is in-sample for that fit; the repriced guard is what catches the case where that matters. The card's 3-day
  `fittedWeightedPerPct` is a separate figure and unchanged.

In a span where only M ran the subtraction is zero and the figure is the pooled ratio with idle intervals added back. The evidence counters move to the same
basis: `intervals` = usable intervals in S in which M spent anything, `days` = their distinct UTC dates, `utilSum` = the residual points.

**Four guards, and the reason each publishes.** A separated figure is only as good as the subtraction. When a guard fires the span is `thin` and carries a
`thinReason` (`ModelThinReason` on `ModelDayRate` and `ModelRateRow`, present exactly when the span is `thin`); when several fire the more specific wins,
`unpriced` > `repriced` > `mixed` > `floor`:

- **`unpriced` — a needed rate is missing.** Another model holds more than `UNPRICED_TRIVIAL_SHARE` (1%) of the span's weighted tokens and has no horizon
  rate (the joint fit refused it). At ~5× the Fable/Opus price ratio, 1% of tokens is ≈ 5% of points — under `DRIFT_PCT / 2` — so a model at or under that
  share is ignored, not subtracted, rather than refusing the span.
- **`repriced` — another model's rate moved, judged by what it does to M.** `rate_m` spans the whole horizon, so if a neighbour itself got pricier this week its
  extra points would be under-subtracted and M would read as drift — the failure this estimator exists to remove. For each m with both a horizon rate and a
  3-day joint-fit rate, the guard re-prices **that one** m at its 3-day rate (the others stay at horizon) and recomputes M's figure; if the swap moves it by more
  than `DRIFT_PCT / 2` (`limit`, 0.10) or leaves no positive residual, M's current-window side is `thin`, and so is every day cell reaching into the current
  window. There is no token-share gate: a neighbour with a trivial share cannot move M's figure 10%, and a noisy 3-day fit on a few points cannot either unless
  its spend matters — the repricing then shows on m's own row. An m the 3-day fit refuses does not trigger it: there is no evidence it repriced. It runs only on
  the current window (`checkRepriced`), never the baseline, and only when the span's own residual `R` is positive: with `R ≤ 0` the swap has no figure to move
  and `mixed` already holds the span, so such a span reads `mixed`, not `repriced`.
- **`mixed` — too sensitive to the subtraction, by each neighbour's measured error.** Every other model m carries an error band from a day-block bootstrap of the
  horizon fit (`bootstrapBands`): the horizon's UTC days are resampled with replacement (`SUB_BOOTSTRAP` = 200 resamples, whole days because intervals within a
  day share a workload; fixed seed `SUB_BOOTSTRAP_SEED`, so one ledger gives one band), `fitRates` is rerun on each, and `errorBand` takes the 5th and 95th
  percentile of `draw / point` by nearest rank: `under_m = max(0, 1 − p5)` (capped at 0.99), `over_m = max(0, p95 − 1)`. With `P_m = W_m(S) / rate_m` the
  points priced out for m and `R = U(S) − Σ P_m`, the one-sided moves combine root-sum-square across models, the errors being independent:
  `ΔU = √Σ (P_m · (1/(1 − under_m) − 1))²` (true rates lower, more priced out) and `ΔO = √Σ (P_m · (1 − 1/(1 + over_m)))²`. The span is `mixed` when
  `pricedOut > 0` and `R ≤ 0`, `R − ΔU ≤ 0`, `R / (R − ΔU) − 1 > limit` or `1 − R / (R + ΔO) > limit`; a span that subtracts nothing cannot be too sensitive
  to the subtraction, so `R ≤ 0` there is a `floor`. A model fitted in fewer than half the resamples has no measured band — its rate is not identified well
  enough to subtract — and takes `UNMEASURED_BAND` (`under` 0.99, `over` 9), so any real share of its points makes the span `mixed`. A `SeparationContext` built
  by hand (tests) may omit a model's band; it then falls back to `SUB_ERR` (15%) on both sides, and so does every model when the horizon holds fewer than 3 distinct
  UTC days: `bootstrapBands` returns no band at all then, because a 2-day resample is fittable only when it redraws both days, which makes it the original sample and
  every draw exactly 1.0 — a band of 0 whatever the noise. `s` is still published, as `pricedOutShare`, but no longer
  gates anything. Consequence, accepted: a model that is the minor partner in a span reads `thin` there — the residual cannot price it to ±10% — and its row
  still shows the joint-fit `fittedWeightedPerPct`.
  **The bands are memoized, and the bootstrap is the cost.** `separationContext` keys the memo on the UTC hour and the set of models with a horizon rate, not the
  interval count, because the recorder adds an interval a minute and a count key would miss on nearly every card open. One bootstrap is `SUB_BOOTSTRAP` full
  `fitRates` runs, ~6.8 ms each on the live 12,424-interval horizon (2026-11-09): `separationContext` measured 773–849 ms cold (bootstrap included) and 4–5 ms on
  a memo hit (2026-11-09, 12,437 intervals), paid once an hour plus once when a model enters the horizon. A hit pairs bands from earlier in the hour with the
  current point rates; bands are ratios, so that is second-order. `resetSeparationMemo` exists for tests, whose fixtures share a clock hour but not their data.
  **On the request path the bootstrap runs in slices** (#619): `GET /api/usage/rates` (`serveUsageRates`) joins the intervals once, awaits
  `separationBands` — the same key, held per account folder (two accounts share the hour and mostly the models, never the bands), backed by
  `bootstrapBandsAsync`, which draws in the same seeded order as `bootstrapBands` and yields to the event loop after
  every resample — and hands the bands to `shapeUsageRates`, whose `separationContext` then neither reads nor writes the sync memo. Two card opens while one
  bootstrap runs share its promise; a settled result also fills the sync memo, and a rejected one is dropped. The sync `separationContext` path stays for every
  other caller.
- **`floor` — too little left.** Under the span's own floors (`BASELINE_FLOORS` for the baseline, `CURRENT_FLOORS` for the current window, the current
  `minUtil` alone for a day cell), counted on the residual basis above, or a residual that is not positive.

**Row vs cell.** A row whose current or baseline side is `thin` publishes null `weightedPerPct` / `rawPerPct` / `deviationPct` for that side and carries its
evidence counters; its `thinReason` is the failing side's, current before baseline, and a side where M spent nothing counts as `floor`. A day cell that is
`thin` carries its figures, uncoloured and unjudged. The pooled figure is never the fallback.

**Accepted limitation — a repriced neighbour mis-subtracts the baseline slightly the other way.** After m reprices, its horizon `rate_m` is a blend of old and
new, so baseline-range days are priced out at a rate that is partly the new one. The 14 baseline days outweigh the 3 current ones, and the repriced guard
already stops a verdict while the move is fresh; nothing corrects the baseline days, and nothing tries to.

**Judging both guards by effect is what lets a current row be rated at all.** The first version capped the priced-out share `s` at a flat ≈ 0.34 (from an assumed
15% error) and tripped `repriced` on any non-trivial neighbour whose 3-day fit moved more than `DRIFT_PCT`. Measured 2026-11-09 13:42 UTC over the live ledger,
Haiku 5.5's 3-day fit (−53%, on a few of its own points) and Sonnet 5.5's (−43%) tripped `repriced` on every model, and the flat cap would have turned every
current row `mixed` anyway; Opus 5.5 had 7 of 15 days rated. Re-measured 2026-11-09 ~14:25 UTC over 12,437 intervals with the measured bands, the bootstrap's
5th–95th percentile spreads at `SUB_BOOTSTRAP` = 200 are Fable 3.5% under / 4.4% over, Opus 15.5% / 20.1%, Sonnet 16.0% / 23.8% and Haiku 40.3% / 497% — the
flat 15% was about right for Opus and Sonnet, too generous for Fable and hopeless for Haiku. Opus 5.5's current row then read `stable` at 595k against a 536k
baseline (+11.0%), 14 of 15 days were rated (one `repriced`), and 2026-11-09 was rated at 546k (priced-out share 0.46). Fable, Haiku and Sonnet had no rated
day: each is the minor partner nearly everywhere, which is the accepted consequence above, not a fault. The constants `DRIFT_PCT` and the floors were left alone
(spec §What changes).

**Pooled Σtokens / Σutil, not a mean of per-interval ratios** — on both bases. A mean lets a 0.02% interval with a noisy numerator count as much as an hour
of steady work; summing weights each interval by the movement it explains, and the floors keep it robust, which is why a median was not needed.

**Baseline** is `[now−17d, now−3d)`; **current** is `[now−3d, …)`, open at the
top so an interval stamped a moment ahead of the request clock is not dropped at
the very edge the window watches. Floors: 30 intervals **and** 15 cumulative
percentage points **and 7 distinct UTC dates** for the baseline, 10 / 5 / 2 for
the current window — all three, because each alone is fooled (200 intervals of
0.02% is a rounding error; one interval covering 20% is a single unrepeated
observation; 60 intervals from one morning are a single day's habit wearing a
fortnight's clothes). The day floor counts **distinct dates**, not
`max(toT) − min(toT)`: a span is cleared by two clusters at either end of the
window with nothing in between, which is the same lie one day tells in a
different shape. 7 and 2 are the cheapest pair putting the measured day-to-day
dispersion of this machine's own rates (cv ≈ 24%, so a 1σ deviation error of
`√(cv²/7 + cv²/2)` ≈ 19.2%) under the 20% band, and 7 is half the baseline
window's width, so a verdict needs a baseline at least half-populated. Both day
counts are reported on the row whatever the verdict — `days` and
`baselineDays` — since with every baseline rate null they are the only thing
separating "no baseline yet" from "still forming". Verdict order is
`thin` → `drift` (the mix-adjusted deviation > ±20%, or the weighted one when
there is no adjusted figure) → `surface-shift` (weighted > ±20%, adjusted not) →
`mix-shift` (raw > ±25%) → `stable`, and **thin outranks everything**: a rate fitted on too little data can
deviate by any amount, so calling that drift would make the badge fire hardest
exactly when it knows least.

**The separated rate's dispersion is measured on the rated days only, and the floors' inequality holds.** The cv ≈ 24% above was the pooled ratio's. Re-measured
2026-11-09 ~14:25 UTC over the live 17-day horizon, Opus 5.5 — the only model with rated days — had a separated cv of **22.1%** over its 14 rated days, giving
`√(cv²/7 + cv²/2)` = 17.7%, under `DRIFT_PCT` 20 (the inequality holds up to cv ≈ 24.9%). Before the guards were judged by effect (13:42 UTC the same day) only 7
days were rated and the cv was 27.0% (21.7, over 20): the rise then was the sample the guards left, not the subtraction. `DRIFT_PCT` (20) and the floors
(`BASELINE_FLOORS` 30 / 15 / 7, `CURRENT_FLOORS` 10 / 5 / 2) are unchanged by design (spec §What changes, last bullet); retuning them is a follow-up the
maintainer approves.

<!-- docs-sync:
  sources:
    - server/lib/usage-rate.ts
    - server/lib/usage-ledger.ts
    - scripts/probe-usage-split.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
