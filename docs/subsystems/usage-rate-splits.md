# Usage rate splits (the joint fits)

The two joint fits beside the pooled ratio: tokens and requests separated, and one rate for every model across mixed windows. Part of
[usage-limits](usage-limits.md); the pooled ratio and the separated rate they refer to are in [usage-rate-fit](usage-rate-fit.md).

## The two-term fit: tokens and requests, separated

The pooled ratio ([usage-rate-fit](usage-rate-fit.md#the-separated-rate--every-other-model-priced-out)) is only a *price* if the 5-hour counter is charged
purely per token. It is not. Anything charged per request lands in the `dUtil`
denominator with no tokens beside it, so a single ratio has nowhere to put it
and hands all of it to the token term. Measured on live logs (2026-09-01), the
opus:fable cost per weighted token came out at 4.2-4.4x from two estimators with
different selection biases, where the API list-price ratio is 2.00x — `bug-13`
eliminated weighting, sample size and the `DOMINANCE` filter as explanations,
which left a missing term. The list price is a *reference point* for that gap,
not a target the fit is failing to hit: the limit's own weighting is unpublished
([usage-ledger](usage-ledger.md#what-the-weights-are-and-are-not)).

Correcting `cc` from 1.25 to 2.0 did not close the gap either. Recomputed over
the same 7 days, weighted totals rise 10.7% (opus-5) to 14.9% (fable-5) and the
opus:fable ratio of weighted-token totals moves **10.184 → 9.816** — 3.6%. With
`task-10` having refuted the per-request hypothesis and this refuting the
weighting one, whatever the residual is, it is neither.

`explainSplits` fits `dUtil` against **two** regressors per model — weighted
tokens (in millions) and request count — jointly over every usable interval, no
intercept. `fitSplits` is the same thing keeping only the models it will stand
behind. Five decisions carry it:

- **Which intervals.** `gap` is out (minutes are missing, so the tokens are
  not all there) and `external` is out (utilization moved on almost no local
  spend, which is another device — fitting it would price our models for
  someone else's turns). `mixed` is in, as [usage-rate-fit](usage-rate-fit.md#the-separated-rate--every-other-model-priced-out) explains.
  **`idle` is in**, and that is
  the load-bearing one: utilization is read coarsely, so spend often lands in
  one interval and its visible rise in the next, and keeping only the intervals
  where utilization moved is selection on the dependent variable. It inflates
  every coefficient. The zeros are measurements — this document already says so
  — and including them is what makes the sum over intervals add back up.
- **Column order is load-bearing.** Every model's token column is offered to the
  solver first, then every model's request column. When the rank pass has to
  drop something it therefore drops a request column, so a model whose split
  cannot be identified still keeps a column with which to explain its own
  utilization instead of having that utilization pushed onto whichever models
  remain.
- **A rank-revealing solve, not normal equations.** Real designs here are
  *routinely* rank-deficient and it is not a pathology: a model used in a single
  interval contributes two columns spanning one dimension. Measured live, one
  such model (`claude-opus-4-8`, one interval) made the whole joint solve
  singular and every model reported no split. Modified Gram-Schmidt drops only
  the offending column — a column whose residual against the columns already
  accepted is under `SPLIT_RANK_TOL` (1e-3 of its own unit length) carries no
  information the fit does not already have — and every other model keeps its
  answer.
- **A cross-model conditioning floor, because neither other gate looks across
  models.** `SPLIT_MAX_R2` compares a model's own two columns and says nothing
  about model A's tokens against model B's; `SPLIT_RANK_TOL` is the *numerical*
  floor the solve needs, and a residual of 1e-3 is r² ≈ 0.999999, so it only
  fires on columns collinear to six decimal places. Between them lies a wide
  band where the solve is severely ill-conditioned, nothing fires, and every
  model is published `fitted`. Measured at r²(A_tok, B_tok) = 0.99998, two
  models generated from 0.500 and 1.200 pt/Mtok came back 0.66 and 1.00 — the
  cross-model ratio wrong by 1.6x, which is exactly the comparison this feature
  exists to make. So `SPLIT_MIN_INDEPENDENT_SHARE` (0.1, the same variance
  inflation of 100 the r² ceiling encodes) refuses any model whose least
  independent column survives less than a tenth of itself once **every other**
  column is projected out. Symmetric on purpose: measured only against the
  columns offered earlier, the *first* of a collinear pair is published while
  only the second is caught — and if the second is dropped from the solve
  instead, the first silently absorbs its utilization and is published further
  from the truth than before. `SplitDiagnostic.independentShare` reports it. On
  this machine's real data every model sits at 0.22-0.999, so the floor is not
  live today; it is the guard `DOMINANCE` provides for the pooled rate and the
  two-term fit otherwise had nothing in place of.
- **Floors and separability.** `SPLIT_FLOORS` is 20 intervals **and** 10
  cumulative percentage points, twice `CURRENT_FLOORS`' numbers for twice the
  parameters. Note it is **not** twice the evidence: these count every interval
  the model spent anything in, where `CURRENT_FLOORS` counts only intervals it
  *owns*, so the gate is looser than the doubling suggests (measured, fable-5
  clears it at 86 intervals / 100.0 points while its owned evidence is 16 /
  17.0). That is intended — a joint fit genuinely draws information from
  co-occurrence, which is the point of reading `mixed` at all — but the two
  numbers are not comparable. Separately, a model whose two regressors
  have uncentered r² above `SPLIT_MAX_R2` (0.99, a variance inflation of 100) is
  not offered a request column at all — uncentered because a fit with no
  intercept is collinear precisely when one column is a scalar multiple of the
  other. Past that ceiling the split is decided by the couple of intervals that
  happen to break the proportionality, which is a coin toss dressed as a
  measurement.
- **A negative coefficient is a refusal, not a clamp.** Both a per-token and a
  per-request cost are physically non-negative, so a negative one means this
  data cannot separate the terms. Clamping to 0 would publish "requests are
  free" as a measurement nobody made; refusing keeps the null meaning "not
  enough evidence to say", which is what every null here means. Models are
  refused one at a time and the fit is never re-run on a set chosen by its own
  output.

`SplitDiagnostic` reports the reasoning for every model whether it fitted or
not — `collinear`, `thin-evidence`, `unidentified` or `negative`, plus its
`independentShare` and the raw signed coefficients. `unidentified` covers both
an exactly dependent column and one merely too near the span of the others. The raw pair is diagnostic only and nothing surfaces it;
`scripts/probe-usage-split.ts` needs it to say *which* term came back
impossible, because that is the difference between "the model is missing a term"
and "this data cannot see the term".

⚠️ **On this machine's data, the per-request hypothesis is refuted.** Run
`pnpm probe:usage-split --reconstruct --days 3` (it reads the default account's folder; `--dir` names another, as [`check:ledger`'s](usage-ledger.md) does) —
it replays the
transcripts to synthesize counts for ledger lines written before counts existed,
so the fit can be exercised before a day of live recording exists. Measured
2026-09-02 over 407 usable intervals: `claude-opus-5` fits at 2.198 pt/Mtok +
0.00586 pt/request, with the request term explaining only **6.6%** of the 368
points it appears in and its per-token coefficient falling just 11% from the
one-term 2.468. `claude-fable-5` is **refused**: least squares wants
−0.0572 pt/request for it and pushes its per-token cost *up*, from 10.71 to
13.15. Lift the sign refusal and the opus:fable ratio goes to **5.98x** — the
gap widens rather than closing on the 2.00x list-price ratio. So the split fit is correct and honest,
and the thing it was built to explain is still unexplained; that finding belongs
to `bug-13`, not to a new number on the card. (The logs keep growing, so a
re-run moves these figures in the last digit or two; the direction is the
finding, not the decimals.)

⚠️ **But the probe has never seen a live-recorded count.** `--reconstruct`
dedups `message.id` globally over whole transcripts while the recorder dedups
within one tick and, per transcript, from a byte cursor, so a copy written in a later tick still counts there, and measured on the real transcripts 263 of
5614 assistant turn ids in the last four days appear in more than one file — so
the reconstruction under-counts requests by roughly 4.5%, unevenly across ticks.
Re-run `pnpm probe:usage-split` after a day of real recording and re-confirm the
refutation against recorded counts before acting on it. The full caveat list is
in task-10 (now issue #114) under *Not verified*.

⚠️ **And every figure in these two blocks was measured before `bug-22`.** The
probe's `--reconstruct` replay and `pnpm check:weights` both read the transcripts
through the ledger's enumerator, which until 2026-09-09 skipped every nested
subagent file — so the 2026-09-02 fit, the 5.98x lifted ratio, the 4.5%
request under-count and the cache-write tier verdict were all derived from
top-level turns only. Both commands now read `listUsageTranscripts`, so a re-run
sees the subagent turns too. Re-run before acting on any of these numbers.

## The one-term joint fit: a rate for every model, mixed windows included

`explainRates` / `fitRates` fit utilization against **one** regressor per model —
its weighted tokens in millions — jointly across every usable interval, with no
intercept, reusing the same `project` / `independentShares` / `leastSquares`
primitives as the two-term fit. `fitRates` is the filtered form; `explainRates`
reports one `RateDiagnostic` per model whatever the outcome.

Why it exists, and it is not the pooled rate's failure mode:

- The pooled rate needs one model to hold `DOMINANCE` of a window. A model used
  only as a **subagent beside a driver model** never holds it, owns nothing, and
  under the old rule got no row on the card at all. That was the concrete
  user-visible defect, not a theoretical gap.
- The two estimators disagree by far more than `DRIFT_PCT`. Measured over the
  17-day baseline on 2026-09-05, at the server's own 3-day fit window:
  `claude-opus-5` pooled 0.2100M weighted/pt against fitted 0.3160M
  (**+50.4%**), `claude-fable-5-1` pooled 0.0451M against fitted 0.0817M
  (**+81.0%**). Over the full 17-day span five models clear the gates:
  `claude-opus-5` 0.3558M, `claude-sonnet-5` 0.3933M, `claude-fable-5` 0.1219M,
  `claude-fable-5-1` 0.1163M and `claude-haiku-4-5-20251001` 0.3002M. All five
  own intervals over that span — 855, 5, 16, 28 and 2 respectively — so all five
  already had a pooled rate; what the fit changes for them is the *number*, not
  whether there is one.

**The headline case — a model that owns nothing — is on this machine and is
currently refused.** `claude-opus-4-8` owns **zero** intervals over the whole
17-day window, so `poolRate()` gives it nothing at any floor and it has never had a
row on the card. It also does not get one now: it appears on exactly **one**
ledger line, so `explainRates` refuses it `thin-evidence` (1 interval, 1.0 point,
1 day) at the 17-day horizon and it is outside the server's 3-day window
entirely. Its ungated coefficient is `raw = 4.1204 pt/Mtok` ≈ 0.243M
weighted/pt — the arithmetic works, and the floors correctly decline to publish
one interval as a measurement. That is the fit behaving as designed, not the
feature failing: the mechanism that would price a subagent-only model is in
place and gated, and the first such model to accumulate ten intervals over two
days will get a row. Do **not** cite any of the five fitted models above as the
zero-owned case; measured 2026-09-05, none of them is.

**Which intervals** — `usableForRate` admits `{model}`, `mixed` and `idle`, and
rejects `external` plus everything `isUnpriced` names, for the reasons
`usableForSplit` gives. It **does not test `reqUsable`**, and that difference is
deliberate: that flag is a two-term-only requirement, because the split's second
regressor *is* the request column. A missing request count says nothing about
the token totals. Copying `usableForSplit` wholesale would have thrown away the
2000 of 5019 live ledger lines written before the recorder produced counts —
~40% of the evidence — for nothing. `test/usage/usage-rate-fit.test.ts` names that
regression in a test title.

**Which gates** — `SPLIT_RANK_TOL` for the solve, and
`SPLIT_MIN_INDEPENDENT_SHARE` for the answer. The second is the one that
matters here: with one column per model, cross-model collinearity is the *entire*
risk, and `independentShares` is the only instrument that looks across models.
`SPLIT_MAX_R2` is **deliberately not applied** — it compares a model's own two
regressors against each other, and this fit gives a model one, so it has nothing
to say. A non-positive coefficient is a refusal, not a clamp, with one edge of
its own: the published rate is `1M / coefficient`, so a clamped zero would read
as an *infinite* price rather than a free one.

**Which floors** — `CURRENT_FLOORS` (10 / 5 / 2), not `SPLIT_FLOORS` (20 / 10 / 1).
`SPLIT_FLOORS` is doubled because the split fits two parameters per model; this
fits one, the same count the pooled ratio fits, so it earns the same floor. That
is a decision, and it is written down here because the next reader will
otherwise assume the higher floor was an oversight. The refusal vocabulary is
`RateRefusal`: `thin-evidence` → `unidentified` → `negative`, reported
most-informative first.

**Its rate is not the drift quantity — but it prices every other model out of it.** The headline, `verdict` and `deviationPct` are the separated rate, not
`fittedWeightedPerPct`. The original reasons still hold: `BASELINE_FLOORS` / `CURRENT_FLOORS` and `DRIFT_PCT` were tuned against the *measured* day-to-day
dispersion of the pooled ratio (cv ≈ 24%) and nothing has measured the fitted rate's; swapping the drift quantity would silently rewrite every verdict with no
way for a reader to see it happened; and the two-term fit's own cross-model ratio came back **refuted** on live data, so a fitted number is not automatically
the more trustworthy one. Since 2026-11-09 the fit has two further jobs inside the separated rate, both through `separationContext`: one run over the full
17-day horizon is the `rate_m` each other model's spend is subtracted at, and the 3-day run the card already publishes is what the `repriced` guard compares
it against. Neither makes the fitted figure the published rate, and `fitDeviationPct` still compares `fittedWeightedPerPct` against whatever the row
publishes — now the separated rate; the card prints it under the Fitted figure.
`bug-13`'s limit — this card must not claim cross-model comparability — applies to the fitted rate exactly as it does to
the separated one. Regularising toward the clean-interval rate was also considered and rejected: this file answers ill-conditioning by refusing, and a prior
would make the fitted number partly an echo of the rate it exists to check independently.

<!-- docs-sync:
  sources:
    - server/lib/usage-rate.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
