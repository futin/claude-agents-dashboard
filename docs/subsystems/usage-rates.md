# Usage rates

What one percent of a usage window is worth in tokens, how the weekly projection learns when you work, and the files both are computed from. This doc holds the
decisions, the measurements behind the constants and the file formats; each rule is explained at the line that enforces it, in `server/lib/usage-ledger.ts`
(recording tokens), `server/lib/usage-rate.ts` (the rates), `server/lib/usage-boost.ts` (the off-peak detector), `server/lib/usage-forecast.ts` and
`server/lib/usage-history.ts` (the forecast). The bars themselves and token renewal are in [usage limits](usage-limits.md).

Two words are used throughout. A **point** is one percentage point of a window's utilization. An **interval** is a pair of utilization samples, with the tokens
spent between them. Rates are weighted tokens per 1%, so a *lower* figure means a more expensive model.

Every figure below was measured on the maintainer's own machine on the date beside it. The rates from before 2026-09-09 read too low: see
[Provisional](#provisional).

## Ratios, not dollars

Anthropic publishes neither the size of a usage window nor how it weighs models or token types against each other. The pricing page and the models overview
document API billing, a different mechanism (checked 2026-09-02). So a rate has to be measured: the history log says how many points moved, the ledger says how
many tokens this machine spent meanwhile. A fitted rate is therefore the measurement itself, not a check on a published number.

**List prices enter only as ratios between token types** (`TYPE_WEIGHTS`: input 1, output 5, cache write 2, cache read 0.1, or 0.025 for Fable 5.1 and Mythos
5.1), taken from [the pricing page](https://platform.claude.com/docs/en/about-claude/pricing) on 2026-09-02. They are a proxy for a weighting nobody outside
Anthropic has seen. Nothing here claims that the 5-hour window charges cache writes at 2×, cache reads at 0.1× or output at 5× at all. Dollar amounts were
rejected for two reasons: the difference in base price between models is exactly what each fitted rate absorbs, so an absolute price would count it twice, and
it would put a currency in a product that shows none.

**The cache-read weight is the largest unknown.** 97.2% of opus's raw tokens were cache reads (2026-09-03), so that one weight moves every rate more than any
other, and whether a cache read counts toward the limit at its billing ratio cannot be found out from here.

**The weights are not a setting.** They are a published fact with a source and a date. A knob would let an unchecked value replace a checked one, and the rates
that came out would say nothing about it. What can go stale without anyone noticing is which cache-write tier this machine uses, so `pnpm check:weights`
measures that from the transcripts and exits 1 when a model with at least 1M cache-write tokens is more than 0.05 off. A person still has to re-read the price
list.

**Why the weighted rate leads and the raw one is a courtesy.** The weighted rate does not move with the mix of token types: more thinking raises output tokens
and total cost together, and the weights absorb it. The raw figure moves with every change in caching, so it is only a translation at the recent mix, and a move
in raw alone is a mix shift, never drift. The weighted rate is still sensitive to two other things, and each has its own correction:

- **Which other models ran beside it.** Every 5-hour figure prices them out: see [The 5-hour rate](#the-5-hour-rate).
- **Which kind of session spent the tokens.** On 2026-09-09 opus ran at about 462k per 1% in interactive sessions and 260k in headless ones, with the same token
  composition. Inside one baseline window the effort level seemed to matter (299k at `high`, 491k at `xhigh`), but 71% of `high` was headless and 79% of `xhigh`
  interactive. A fortnight that moved from mostly interactive to mostly headless read −21.9%, a drift, while the two surfaces had moved −1.6% and −4.1%. So
  drift is judged on a deviation that holds the surface mix fixed (`mixAdjustedDeviation`), and a headline move that figure does not confirm is a
  `surface-shift`.

The surface is a billing class, not ownership of the session. Only `sdk-cli` is headless. A session this dashboard starts under its own label counts as
interactive although it is listed as the dashboard's, because anthropics/claude-code#97074 measures a tool's own label at the interactive rate
([spawn options](spawn-options.md)). The ledger keeps the raw label and the class is applied on reading, so the classes can change without the record becoming
wrong.

**Why a headless token costs more is not on disk.** `pnpm audit:rates -- gap`, 2026-09-23, over the 17-day baseline: opus-5 ran at 441k interactive (105 bins)
against 296k headless (95 bins), a gap of 1.49×. None of the covariates that a transcript records explains it: nested subagents account for 0.02 of the gap, the
utilization band for 0.01, API errors and concurrency for 0. Permission mode could not be tested, because most headless transcripts name no mode. opus-5-5 had
too few interactive bins for a verdict. What remains is spend that no transcript records: auto-mode classifier requests and SDK retries. Testing those means
counting requests, which itself spends window, so it waits for a person to schedule it (#157).

**No rate is comparable across models.** Each is fitted from this machine's own use, so a model's rate carries whatever else that model's work costs, and a
table of rates is not a price list. The opus to fable ratio measured 4.2–4.4× (2026-09-01) where the list prices differ by 2.00×. That is not a miss: 2.00× was
never a target, because the limit's own weighting is unpublished. Four explanations were tested and refuted:

- *Wrong type weights.* Moving the cache-write weight from 1.25 to 2.0 raised weighted totals by 10.7% (opus-5) to 14.9% (fable-5) and changed the ratio between
  the two models' totals from 10.184 to 9.816, or 3.6% (2026-09-03).
- *Too few samples*, and *the 90% rule for owned intervals.* Both were ruled out, and two estimators with different selection biases agreed on 4.2–4.4×
  (2026-09-01).
- *A cost per request.* The two-term fit found almost none ([The 5-hour rate](#the-5-hour-rate)), but on reconstructed request counts only. Confirm that on
  recorded counts before relying on it: see [Provisional](#provisional).

A controlled burn, one model alone in one window, is what would tell a defect from a finding.

**Every rate is a lower bound.** A window belongs to the account, so spend from another machine or from claude.ai raises utilization with no transcript here.
Intervals that moved on almost no local spend are recognised as `external` (1.7–4.8% of the points per period, 2026-09-23), but foreign spend inside an interval
that also holds local spend cannot be split out. It does not explain the headless gap either: those intervals sat near 8.6% of interactive bins and 7.4% of
headless ones.

## Which intervals count

An interval is classified once, in the order of this table, and every estimator then takes the kinds it can use. There is no single answer to "which intervals
are discarded".

| Kind | When | Pooled ratio | One-term fit, separated rate | Two-term fit | External share |
|---|---|---|---|---|---|
| `pre-ledger` | under 80% covered by ledger lines, and it ends at or before the provable start of recording | – | – | – | – |
| `gap` | under 80% covered, and nothing of it is | – | – | – | – |
| `partial` | under 80% covered, and some of it is | – | – | – | – |
| `idle` | moved 0.01 point or less | – | yes | yes | – |
| `external` | moved on under 5,000 weighted tokens (45,000 for a weekly interval) | – | – | – | counted, and in the denominator |
| a model's name | that model holds at least 90% of the weighted tokens | yes, for that model | yes | yes | in the denominator |
| `mixed` | anything else | – | yes | yes | in the denominator |

The two-term fit has one more condition: every ledger line behind the interval must have recorded its request counts. The other estimators do not ask for that.
A missing request count says nothing about the tokens, and asking for it would have thrown away 2,000 of 5,019 ledger lines (2026-09-05).

Why the sets differ:

- **The pooled ratio takes owned intervals only.** It divides tokens by points without solving for anything, so it has no way to share a point between two
  models.
- **The joint fits and the separated rate take `mixed` intervals,** because those hold most of what tells two models apart: 50 of 58 of them contained fable,
  which owned only 16 intervals (2026-09-02). A model that only ever runs beside another, a subagent for example, owns nothing and could have no rate at all
  without them.
- **They take `idle` intervals too.** Utilization is read in whole points, so tokens are often spent in one interval and the point shows in the next. Keeping
  only the intervals that moved would select on the result and inflate every price. An idle interval is a measured zero, not a hole.
- **Nobody fits `external` intervals.** They would price this machine's models for another device's turns.

**One interval is never split between its models.** With one equation and several unknowns, the split is undetermined exactly when it matters, for two models
that always run together, and a wrong split looks just like drift.

**Three kinds of missing data, not one.** They used to be a single `gap` kind, and almost all of what it reported was the recorder not having existed yet. Over
the 17-day baseline of 2026-09-03, 752 intervals (438.0 points) came before the ledger, 23 (32.0 points) were partly covered, and only 8 (2.0 points) fell while
the recorder was down. Only `gap` reports a fault; `pre-ledger` ages out by itself. An interval that straddles the start of recording is a `gap` or `partial`,
by its coverage. That overstates downtime by at most one interval per install, where the opposite rule could hide a real hole.

**The start of recording is read from the first ledger line, and is unknown once the ledger has been trimmed.** An explicit start marker was rejected: every
existing reader would have to skip it, and it would say nothing about the data already on disk, which is the data that raised the question. When the start
cannot be proven, the response says so (`startProvable: false`) and nothing is reported as `pre-ledger`.

**`externalSharePct` and `coverage.externalPct` differ, and that is not a defect.** `coverage` splits every point that moved in the 17 days into the six kinds
other than `idle`, and the six add up to the total. `externalSharePct` divides by owned, `mixed` and `external` points only, because a point with no ledger
behind it cannot be called foreign. On 2026-09-06 that was 183 of 1,506 points (12.15%) against 183 of 1,997 (9.2%). The Token value page prints only the
bucket, since only the bucket adds up with the coverage figures beside it. `externalSharePct` stays in the response: removing an API field is a separate
decision.

**Downtime in hours and downtime in points are two measures.** The server that writes the ledger also writes the history log, so most breaks in the ledger touch
no interval at all. On 2026-09-03 the ledger had about 12.4 hours of breaks in a baseline where downtime cost 2.0 points. The hours alone would read as 12.4
hours of lost spend.

## The 5-hour rate

Four estimators exist. What each is for:

| Estimator | Used for |
|---|---|
| separated rate (`separatedRate`) | the current rate, its baseline, the drift verdict, the surfaces and the day strip |
| one-term joint fit (`fitRates`) | the rate at which *other* models are priced out, and the fitted rate shown beside the separated one |
| pooled ratio (`rateFor`, `poolRate`) | the weekly rate, the off-peak boost, and the probe script |
| two-term joint fit (`fitSplits`) | nothing that is served; only `pnpm probe:usage-split` reads it |

**The separated rate** is a model's own tokens over the points that remain once every other model's spend in the same span is priced out at that model's own
horizon rate:

```
separated(M) = tokens(M) / ( points − Σ over other models m of tokens(m) / rate(m) )
```

`rate(m)` comes from one joint fit over the whole 17 days, so the current rate, the baseline and every day subtract the same way.

**Why the pooled ratio was replaced (2026-11-09).** That day Opus 5.5 read 268k per 1%, later 326k, against its ordinary 470–650k. Nothing had got more
expensive; Fable had run beside it as a reviewer. Three causes, the first the largest:

1. *Points carried over the tick.* Intervals last a minute or two and points are whole, so a point mostly earned by Fable in a `mixed` interval often appeared
   in the next one, which Opus owned. Five Opus-owned intervals recorded 5 points where their own tokens explain about 2.6.
2. *Owned intervals only.* 44 of the day's 61 points sat in `mixed` intervals, which left 5 points to price Opus from.
3. *Idle intervals dropped.* Their tokens vanished while the point they fed counted elsewhere. Adding them back raised Opus by 10–20% a day.

A stricter ownership rule than 90% was rejected as the fix. The leak inside owned intervals was only 2% over the 17 days (482k → 490k), and no rule inside one
interval can see a point carried between two. The pooled figure is never shown as a fallback for a separated one that is refused.

**Four guards refuse a separated rate,** and the row or day then names the reason: another model has no rate to subtract (`unpriced`), another model's own rate
moved this week (`repriced`), the result is too sensitive to the subtraction (`mixed`), or too little is left (`floor`). The first that applies in that order is
named. The middle two are judged by what they do to the result, 10% being the limit, not by how large the other models' share is. The first version did use flat
limits, a share of about 0.34 and any neighbour that moved by over 20%. At 13:42 UTC on 2026-11-09 noisy 3-day fits of Haiku 5.5 (−53%) and Sonnet 5.5 (−43%)
tripped `repriced` for every model, and the flat share would have refused every current row anyway.

**How uncertain a subtraction is gets measured, not assumed.** Whole days of the horizon are resampled 200 times, whole days because intervals within one day
share a workload, and the 5th to 95th percentile of the refitted rates is the model's error band. On 2026-11-09 (about 14:25 UTC, 12,437 intervals):

| Model | Under | Over |
|---|---|---|
| Fable | 3.5% | 4.4% |
| Opus | 15.5% | 20.1% |
| Sonnet | 16.0% | 23.8% |
| Haiku | 40.3% | 497% |

The flat 15% assumed before was about right for Opus and Sonnet, too wide for Fable and useless for Haiku. With the measured bands Opus 5.5 read `stable` at
595k against a 536k baseline (+11.0%), with 14 of 15 days rated, and 2026-11-09 itself at 546k with a share of 0.46 priced out to other models. The bands are
the expensive part, 773–849 ms against 4–5 ms from memory on the same day, so they are kept for an hour and computed in slices on the request path.

Two limits of the separated rate are accepted:

- **A model that is nearly always the minor partner reads `thin`.** What is left after the subtraction cannot price it to within 10%. Fable, Haiku and Sonnet
  had no rated day on 2026-11-09. The row still shows the jointly fitted rate.
- **After a neighbour is repriced, the baseline errs slightly the other way,** because the neighbour's 17-day rate is a blend of old and new. The baseline's 14
  days outweigh the 3 current ones, and `repriced` holds the verdict back while the move is fresh. Nothing corrects the baseline days.

**Drift** compares the last 3 days with the 14 before them. The limits rest on how much a rate varies from day to day. The pooled ratio varied by about 24%, and
with at least 7 baseline days and 2 current ones that gives an error of 19.2% at one standard deviation, just under the 20% that counts as drift. For the
separated rate the variation was 22.1% over Opus 5.5's 14 rated days (2026-11-09), which gives 17.7%; the error stays under 20% up to a variation of about
24.9%. So a crossing by chance is not rare, and the 3-day window is the largest source of noise whatever the baseline does. Changing `DRIFT_PCT` or the floors
is the maintainer's decision and waits for more data. Too little evidence outranks every other verdict: a rate from too little data can be off by any amount,
and calling that drift would make the badge fire most when it knows least.

**The one-term joint fit** solves for one price per model across all usable intervals at once, so it needs no ownership. On 2026-09-05, over the same 3 days, it
put `claude-opus-5` at 0.3160M per 1% where the pooled ratio said 0.2100M (+50.4%), and `claude-fable-5-1` at 0.0817M against 0.0451M (+81.0%). It is still not
what drift is judged on:

- The floors and the 20% were set from a measured variation from day to day. Nobody has measured the fitted rate's.
- Switching would silently rewrite every verdict.
- Pulling the fit toward the rate of the clean intervals, to steady it, was rejected. Both joint fits answer an unclear solution by refusing it, and a prior
  would make the fitted rate partly an echo of the rate it is shown beside.

Its floors do not guarantee a rate to every model that owns nothing. On 2026-09-05 `claude-opus-4-8` owned no interval in 17 days and appeared on one ledger
line, and the fit refused it for thin evidence, which is right.

**The two-term joint fit** gives each model a price per token and a price per request. It exists because a single ratio books any charge per request to the
tokens, and that could have explained the opus to fable ratio. On
reconstructed counts it does not ([Provisional](#provisional)). On 2026-09-02, over 407 usable intervals (`pnpm probe:usage-split --reconstruct
--days 3`), `claude-opus-5` came out at 2.198 points per million tokens plus 0.00586 points per request. The request term explains 6.6% of the 368 points, and
the token price fell only 11% from the 2.468 of a fit without it. `claude-fable-5` was refused, because the best solution has a negative price per request
(−0.0572) and pushes its token price up from 10.71 to 13.15. Accepting that solution would have widened the ratio to 5.98×. So nothing from this fit is
published. Its floors are twice the one-term fit's intervals and points, but they count every interval a model spent anything in, so they do not compare with a
count of owned ones: fable-5 had 86 intervals and 100.0 points against 16 and 17.0 owned.

**Both joint fits refuse rather than clamp.** A negative price is a refusal, since a clamped zero would publish "free" as a measurement. A model whose use
cannot be told apart from the others' is refused as well.

## The weekly rate

The 5-hour rate is not what limits a week of work, so a point of the weekly window has a rate of its own. It is the pooled ratio over owned weekly intervals,
with a one-term joint fit beside it, over the same 3 days as the 5-hour rate, because two figures over different spans must not stand side by side.

**The weekly reading is an optional field on the history line, not a second log.** A second file would need its own rotation and its own write path, and a join
in time between two files written at different moments. A line without the field is older than the field, or the endpoint reported no weekly window; it never
means 0%.

**Weekly intervals run from one change of the weekly counter to the next,** not from sample to sample as the 5-hour ones do. The log gets a line whenever the
5-hour counter moves, so several lines fall between two weekly points. Pairing neighbours would leave almost all tokens in intervals that did not move and
publish a rate 6.5 to 10.4 times too low, with every evidence counter looking healthy. No floor can catch that, so it is a pairing rule. The replay that
measured it is at `joinWeeklyIntervals`.

**A falling weekly counter ends the interval and is discarded.** This is not defensive code: the counter was zeroed twice inside one nominal week, on 2026-09-01
from about 50% and on 2026-09-04 from about 85%.

**The weekly constants come from two windows** (2026-09-06), the only ones the ledger covered in full:

| Window | Points | Weighted tokens | Per weekly point | Against a 5-hour point |
|---|---|---|---|---|
| Tue 09-01 08:00Z → Fri 09-04 08:00Z | 85 | 151.51M | 1.782M | 8.2× |
| Fri 09-04 08:00Z → 09-06 09:15Z | 44 | 123.16M | 2.799M | 14.4× |

They disagree by 57%, so a weekly point is worth somewhere between 1.8M and 2.8M, if the resets were read right as the ends of the windows.
`EXTERNAL_WEIGHTED_MAX_WEEKLY` (45,000) is about 2.6% of the lower figure, the share the 5-hour limit has of a 5-hour point, and the lower one on purpose: a
limit that is too high throws real weekly points away as another device's, and they are scarce. `WEEKLY_FLOORS` asks for 10 points where the 5-hour floor asks
for 5, which bounds the rounding error at 10%.

**Nothing here depends on how long the weekly window is.** The rate needs only to know whether two samples are in the same window, and that is a comparison of
their reset stamps. Keep it so: the pace strip already assumes a length that these resets put in doubt ([usage limits](usage-limits.md)). The stamp does move in
steps rather than sliding along with the clock: at 2026-09-06T09:03Z it read `2026-09-07T07:59:59`.

**Left out on purpose:**

- *No weekly drift verdict and no weekly baseline.* The 20% comes from the measured variation of the 5-hour rates, and there is no such measurement for the
  weekly ones.
- *No weekly two-term fit.* An interval of several hours holds so many requests that their ratio to the tokens hardly varies, so the fit would have nothing to
  tell the two apart by.

## Off-peak boost

Anthropic has raised limits by time of day once: from 2026-03-13 to 2026-03-27, outside weekday 08:00–14:00 ET and all weekend. The detector watches for the
next time. It only detects and says so: no advice on when to start work, no scheduling, no effect on the forecast.

**A boost must show in the weighted and the raw rate together.** A change of the limit moves both alike. A cache-heavy stretch moves mostly raw, and a wrong
weight only the weighted one, so a step in one alone is `inconclusive`.

**Weekdays and weekends are two verdicts, never merged.** A weekday is its own control: its off-peak hours against the peak hours of the same date, which
cancels any change of model or work from day to day. A weekend day has no unboosted hours, so its control is the weekday *peak*, pooled over the weekdays in the
14 days read that hold enough of it. Weekday off-peak hours cannot be that control, because during a boost they are boosted as well. The weekend verdict is the
weaker one and is labelled so wherever it appears. A comparison across days is defensible here only because it was measured: weekend work ran at 222.0k per 1%
against 218.7k in the weekday peak, or 1.015× (2026-09-23). That holds for this account in that period and is worth repeating as more weekends are recorded.

**Time of day does not move the rate by itself here.** Off-peak against peak was 1.01× over 1,166 priced intervals (2026-09-23), again for this account and
period only. The floors and run lengths follow from the 24% variation from day to day, worked out beside each constant in `server/lib/usage-boost.ts`.

**It is unproven that the counter shows a boost at all.** No promotion has run since the detector exists. If Anthropic rescales utilization so that a boost
cannot be seen in the percentage, the detector reads flat and says nothing. That is why the text claims only what was measured, more tokens per 1% than in the
account's own peak hours, and never that a limit doubled.

Accepted limits:

- Only one model is measured, the one with the most owned points, because pooling models would bring their mix back in. A boost for another model alone goes
  unseen.
- A change in the work that lasts a whole weekend can move the weekend verdict. The two ratios, the two days in a row and the pooled control reduce that; none
  of them removes it.
- A weekend boost that starts on a Sunday is claimed only the weekend after. A weekday boost needs three weekdays that agree.

## The forecast

Dividing the remaining percent by the current rate is wrong for the weekly window in one direction: a Friday evening's pace carried across the weekend predicts
a full window by Sunday. So the weekly projection walks forward hour by hour and weighs each hour by how much of that hour of the week was worked before.

**It learns from the 5-hour window and predicts the weekly one.** The 5-hour counter goes from 0 to about 50% in five hours where the weekly one creeps in steps
of 1%, so it is by far the better sensor. The learning must never read the weekly field. The 5-hour window's own projection stays a plain division: within five
hours one is working nearly all the time, and its 30-minute lookback limits what an idle stretch can dilute.

**A flat stretch is proof of idleness, not missing data.** Utilization only grows within a window, so the same value at both ends of a gap means that nothing
was spent in between, however long the gap. Treating silence as unknown would defeat the feature, since the laptop sleeps at night and the nights are what the
profile most needs to learn. A long *rising* stretch is the one that cannot be placed.

**A change of window hides one provable idle span:** from the moment the old window expired until the new one opened, no window was open, so nothing was spent.
That is credited as idle, and the rest of the interval is discarded. Over 915 samples and 140 hours (2026-08-31) this recovered 27 intervals and 151.5 minutes,
15.2% of all reset minutes, 70 of them from one night's sleep. It rests on one assumption, that the window called `five_hour` lasts five hours. If a real window
were longer, hours with a window open would be credited as idle. A shorter one would only credit less.

**The rate is per active hour, and it belongs together with the learned weights.** With recording on, samples arrive around the clock, so a plain slope is
already diluted by idle time, and weighing the hours afterwards would discount idleness twice. So the walk uses points per hour *worked*. That figure means
nothing without the weights, which say how many of the remaining hours will be worked. Until the profile has learned something every hour weighs 1, and on
2026-08-26 that turned 8.6% per active hour, against a real share of about 0.2, into a forecast of 39% growing to 100% that same evening, five days before the
reset. Both halves are therefore used together or not at all, and without them the projection is the plain division.

- A recording gap inside the lookback leaves the active time unmeasured, so the plain slope stands until the gap has passed (#763).
- Anything that shows the weekly rate per day has to multiply it by `dutyCycle` first, or it overstates the day by `1/dutyCycle` (`fmtRate`,
  `client/src/lib/pace.ts`).

**The projection ends at the weekly reset stamp,** so it is only as good as that stamp, and the resets described under [The weekly rate](#the-weekly-rate) came
inside a nominal week.

Accepted limit: the time zone offset is read once per walk, so for a window that contains a clock change the projection is an hour off, twice a year.

## Recording files and the opt-in

**Recording is off by default** (`recordUsageHistory`, Settings › Shared), because it makes the server call Anthropic about once a minute for as long as it
runs, with nobody necessarily watching. It needs its own timer: limits are otherwise read only when a page asks, and a history made that way would show when the
dashboard was watched, not when work happened. `SHOW_USAGE=false` stops recording as well, whatever the setting says. With recording off the weekly projection
is the plain division, the Token value page has no rates, and there are no [usage alerts](push-delivery.md#the-usage-events-usage-limit-and-usage-reset), since
the alerts ride on the recorder's readings. Files already written stay, and the history view still reads them.

Three files, all gitignored, lie in the account's folder, `accounts/<accountUuid>/` in the state folder, or in the state folder itself while no account is known
([accounts](accounts.md#limits-and-recording)). The state folder is the repo root, found by walking up for `package.json`, or `DASHBOARD_STATE_DIR` when that is
set. It is never the working directory: a history that starts again because the server was started elsewhere is weeks of learning lost without an error.

These formats are a contract with files that already exist. A reader must accept every line ever written, so a new field is optional, and a missing field means
*not recorded*, never zero.

**`.usage-history.jsonl`**: utilization, one sample per line.

```
{"t": <ms>, "utilization": <percent>, "resetsAt": <ISO or null>, "week": {"utilization": <percent>, "resetsAt": <ISO or null>}}
```

- The top-level pair is the 5-hour window. `week` is optional and its absence is its own version marker; there is no version key.
- A line is written when either window moves by more than 0.01 point or changes, and otherwise every 15 minutes. That heartbeat tells a quiet stretch from a
  server that was down.
- Past 32 MB the file is trimmed to its newest half. The trim parses each line and writes it back, so a field the parser does not know is lost for good. Teach
  `parseSample` a new field before anything writes it.

**`.usage-ledger.jsonl`**: tokens, one line per minute.

```
{"t": <ms>, "prevT": <ms>, "tok": {<model>: {"in", "out", "cc", "cr"}}, "req": {<model>: <count>}, "sur": {<model>: {<entrypoint>: {"in", "out", "cc", "cr"}}}}
```

- A line covers `(prevT, t]`. `prevT` is what makes a break visible: with `t` alone, downtime would be bridged silently.
- `"tok": {}` is a measured zero and is written every minute. It is what separates "another device spent this" from "nobody was recording". Only the ledger of
  tokens nobody here can place (`accounts/unknown/`) gets no such lines.
- `req` counts requests and `sur` splits the same tokens by the raw `entrypoint` label. Both are absent on older lines (`sur` before 2026-09-23). What `sur`
  leaves short of `tok` came from records without a label; it is not a third surface.
- Past 32 MB the file is trimmed to its newest half behind one `{"rotated": <ms>}` line, which means that the start of recording can no longer be proven. A
  ledger trimmed before that mark existed (#808) is recognised by its size alone, from half the limit upward.

**`.usage-profile.json`**: the learned week.

```
{"buckets": [168 × {"weight", "weekStamp", "observedMin", "activeMin", "lifetimeObservedMin"}], "observedWeeks": [<ISO week>, …]}
```

- Bucket 0 is Sunday 00:00 local time. At most 26 weeks are kept. A file with any other number of buckets is read as empty.
- **This file is the source of truth, and the history log cannot rebuild it.** Learning happens live, once a minute. The log keeps only changes, so in a replay
  a quiet stretch that ends in a rise would be one long unplaceable interval and be discarded.
- It is saved at most every 15 minutes, so a crash can lose that much learning.

**What one minute costs.** Every tick stats every transcript, 39.1 ms for 8,198 files (2026-11-27), and that stays. The change time of a folder does not show an
append to a file in it, and any old transcript can be resumed. Spreading the stats over several ticks would not reduce the work (#587), and the sessions list's
own file listing may be late: a record it hides past a tick would be lost, not counted late, because a tick drops whatever is older than its own window. Folder
listings are cached, which took the walk from 170 to 44 ms (2026-11-24), and the walk yields between files so that requests are still answered (#790).

**Switching recording off and on again loses about a minute.** The first tick after a start only notes how long each transcript is. The alternative, reading
what had piled up, would put a whole backlog into one interval. Off and on again within about a minute loses nothing.

`pnpm check:ledger` compares the ledger with the transcripts and exits 1 when a day and model with real volume was recorded more than 5% off. When the card says
`drift`, `pnpm audit:rates -- surfaces` is the first thing to run.

## Provisional

**Every rate measured before 2026-09-09 is too low.** Until then the ledger read only top-level transcripts and missed what subagents spent: 22–35% of the
tokens a day from 09-05 to 09-08, and up to 66% of opus on the worst day. A rebuild from disk put the pooled opus-5 rate about 38% higher. The old ledger lines
cannot be repaired, because what they missed cannot be placed minute by minute. The figures stand as a record of what could be measured at the time. Measure
again before acting on any of these:

- the opus to fable ratio of 4.2–4.4×, and the 5.98× of the two-term fit;
- `EXTERNAL_WEIGHTED_MAX` (5,000) and the weekly limit derived from it;
- the weekly table, and every fitted or pooled rate dated 2026-09-01 to 2026-09-06;
- the share of the 1-hour cache-write tier behind the weight of 2 (99.96%), which was read from top-level turns only.

**Drift detection is unproven.** A `drift` or `stable` verdict needs weeks of real recording to exist, and only that can show that it fires when it should and
stays quiet when it should not; the tests prove the arithmetic. It has misfired once. On 2026-09-03, three days into recording, `claude-opus-5` read `drift` at
+27.8% against a "14-day baseline" that was the recorder's first 10.8 hours. 60 intervals and 65 points cleared the floors of 30 and 15, which count evidence
and not how far apart it lies. The day floors are the fix: the daily rate ranged from 173k to 281k (2026-09-04), so one day on either side crosses the 20% by
itself.

**The forecast's accuracy is unproven.** Its functions are tested, but nothing compares a past projection with how the week ended, and `confidence` leaves
`thin` only after roughly two to three weeks of ordinary use.

Also open:

- **The refutation of a cost per request rests on reconstructed counts.** No run of the probe on recorded ones is on file. `--reconstruct` counts a turn once
  over all files, the recorder once per tick and per file, and 263 of 5,614 turns appeared in more than one file (2026-09-02), so it counts about 4.5% too few
  requests. Run `pnpm probe:usage-split` without the flag before building on that result (#114).
- **The weekly constants** should be derived again from a normal week of recorded weekly data, with `tsx scripts/probe-usage-split.ts --weekly`. If that week
  has an unscheduled reset too, leave the constants alone.
- **Whether a boost shows in the counter** ([Off-peak boost](#off-peak-boost)), and **why headless tokens cost more** (#157).

<!-- docs-sync:
  sources:
    - server/lib/usage-ledger.ts
    - scripts/check-token-weights.ts
    - server/lib/usage-rate.ts
    - scripts/probe-usage-split.ts
    - server/lib/usage.ts
    - server/lib/usage-history.ts
    - server/lib/usage-boost.ts
    - client/src/lib/usageRatesFormat.ts
    - server/lib/usage-forecast.ts
    - client/src/lib/pace.ts
  kind: subsystem
  verified: 010b97df46d0d48508e1a4fa9be26cdc034c17ad
-->
