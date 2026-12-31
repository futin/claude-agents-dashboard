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

**The weights are not a setting.** A knob would let an unchecked value replace a checked one, and the rates that came out would say nothing about it.
`pnpm check:weights` measures the one thing that can go stale unnoticed, which cache-write tier this machine uses. A person still has to re-read the price list.

**Why the weighted rate leads and the raw one is a courtesy.** The weighted rate does not move with the mix of token types: more thinking raises output tokens
and total cost together, and the weights absorb it. The raw figure moves with every change in caching, so it is only a translation at the recent mix, and a move
in raw alone is a mix shift, never drift. The weighted rate is still sensitive to two other things, and each has its own correction:

- **Which other models ran beside it.** Every 5-hour figure prices them out: see [The 5-hour rate](#the-5-hour-rate).
- **Which kind of session spent the tokens.** On 2026-09-09 opus ran at about 462k per 1% in interactive sessions and 260k in headless ones, with the same token
  composition. So drift is judged at a fixed surface mix, and a headline move which that figure does not confirm is a `surface-shift`; the fortnight that forced
  it is at `mixAdjustedDeviation`. The effort level is not a third correction: `high` read 299k and `xhigh` 491k, but 71% of `high` was headless and 79% of
  `xhigh` interactive.

The surface is a billing class, not ownership of the session (`rateSurface`), so a session this dashboard starts under its own label counts as interactive
([spawn options](spawn-options.md)).

**Why a headless token costs more is not on disk.** `pnpm audit:rates -- gap`, 2026-09-23, over the 17-day baseline: opus-5 ran at 441k interactive (105 bins)
against 296k headless (95 bins), a gap of 1.49×. None of the covariates that a transcript records explains it: nested subagents account for 0.02 of the gap, the
utilization band for 0.01, API errors and concurrency for 0. Permission mode could not be tested, because most headless transcripts name no mode. opus-5-5 had
too few interactive bins for a verdict. What remains is spend that no transcript records: auto-mode classifier requests and SDK retries. Testing those means
counting requests, which itself spends window, so it waits for a person to schedule it (#157).

**No rate is comparable across models.** Each is fitted from this machine's own use, so a model's rate carries whatever else that model's work costs, and a
table of rates is not a price list. The opus to fable ratio measured 4.2–4.4× (2026-09-01) where the list prices differ by 2.00×. That is not a miss: 2.00× was
never a target, because the limit's own weighting is unpublished. Other explanations were tested and refuted: wrong type weights (moving the cache-write weight
from 1.25 to 2.0 changed the ratio between the two models' totals by only 3.6%, 2026-09-03), too few samples, the 90% rule for owned intervals, and a cost per
request, the last on reconstructed counts only ([Provisional](#provisional)). A controlled burn, one model alone in one window, is what would tell a defect from
a finding.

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

The two-term fit also needs every ledger line behind the interval to have recorded its request counts. The reason for each set is at `usableForSplit`,
`usableForRate` and `dominantModel`. The one to keep in mind is `idle`: utilization is read in whole points, so tokens are often spent in one interval and the
point shows in the next. An idle interval is a measured zero, not a hole, and dropping it would select on the result and inflate every price.

**Three kinds of missing data, not one,** because only `gap` reports a fault. As a single kind, almost all of what it reported was the recorder not having
existed yet: of the 17-day baseline of 2026-09-03, 752 intervals (438.0 points) came before the ledger, 23 (32.0 points) were partly covered, and only 8 (2.0
points) fell while the recorder was down.

**The start of recording is read from the first ledger line, and is unknown once the ledger has been trimmed** (`startProvable: false`). An explicit start
marker was rejected: every existing reader would have to skip it, and it would say nothing about the data already on disk.

**`externalSharePct` and `coverage.externalPct` differ, and that is not a defect.** `coverage` splits every point that moved in the 17 days, while
`externalSharePct` leaves out the points with no ledger behind them, which cannot be called foreign: 183 of 1,506 points (12.15%) against 183 of 1,997 (9.2%) on
2026-09-06. The Token value page prints only the bucket, since only that adds up with the figures beside it. Downtime in hours is a third measure, of time and
not of spend (`ledgerBreakMs`).

## The 5-hour rate

| Estimator | Used for |
|---|---|
| separated rate (`separatedRate`) | the current rate, its baseline, the drift verdict, the surfaces and the day strip |
| one-term joint fit (`fitRates`) | the rate at which *other* models are priced out, and the fitted rate shown beside the separated one |
| pooled ratio (`rateFor`, `poolRate`) | the weekly rate, the off-peak boost, and the probe script |
| two-term joint fit (`explainSplits`) | nothing that is served; only `pnpm probe:usage-split` reads it |

**The separated rate** is a model's own tokens over the points that remain once every other model's spend in the same span is priced out at that model's own
17-day rate (the formula is at `separatedRate`). The current rate, the baseline and every day subtract the same way.

**Why the pooled ratio was replaced (2026-11-09).** That day Opus 5.5 read 268k per 1%, later 326k, against its ordinary 470–650k. Nothing had got more
expensive; Fable had run beside it as a reviewer. The largest cause was points carried over the tick: a point mostly earned by Fable in a `mixed` interval often
appeared in the next one, which Opus owned, so five Opus-owned intervals recorded 5 points where their own tokens explain about 2.6. Besides that, 44 of the
day's 61 points sat in `mixed` intervals the ratio cannot read, and dropping idle intervals lost tokens worth 10–20% a day. A stricter ownership rule than 90%
was rejected as the fix, since no rule inside one interval can see a point carried between two. The pooled figure is never shown as a fallback for a separated
one that is refused.

**Four guards refuse a separated rate,** and the row or day then names the first that applies: another model has no rate to subtract (`unpriced`), another
model's own rate moved this week (`repriced`), the result is too sensitive to the subtraction (`mixed`), or too little is left (`floor`). The middle two are
judged by what they do to the result, not by flat limits: those let noisy 3-day fits of Haiku 5.5 and Sonnet 5.5 trip `repriced` for every model on 2026-11-09.

**How uncertain a subtraction is gets measured, not assumed:** `bootstrapBands` refits over resampled days, and the 5th to 95th percentile is the model's error
band. On 2026-11-09 (about 14:25 UTC, 12,437 intervals) the bands, under and over, were 3.5% and 4.4% for Fable, 15.5% and 20.1% for Opus, 16.0% and 23.8% for
Sonnet, 40.3% and 497% for Haiku. The flat 15% assumed before was about right for Opus and Sonnet, too wide for Fable and useless for Haiku. With the measured
bands Opus 5.5 read `stable` at 595k against a 536k baseline (+11.0%), with 14 of 15 days rated.

Two limits of the separated rate are accepted. A model that is nearly always the minor partner reads `thin`, because what is left after the subtraction cannot
price it to within 10%; the row still shows the jointly fitted rate. And after a neighbour is repriced, the baseline errs slightly the other way, because the
neighbour's 17-day rate is a blend of old and new. The baseline's 14 days outweigh the 3 current ones, and `repriced` holds the verdict back while the move is
fresh.

**Drift** compares the last 3 days with the 14 before them. The 20% and the day floors rest on how much a rate varies from day to day (the arithmetic is at
`BASELINE_FLOORS`): about 24% for the pooled ratio, and 22.1% for the separated one over Opus 5.5's 14 rated days (2026-11-09), which puts one standard
deviation at 17.7%. So a crossing by chance is not rare, and the 3-day window is the largest source of noise whatever the baseline does. Changing `DRIFT_PCT` or
the floors is the maintainer's decision and waits for more data.

**The one-term joint fit** needs no ownership, so it can also price a model that only ever runs beside another. On 2026-09-05, over the same 3 days, it put
`claude-opus-5` 50.4% above the pooled ratio and `claude-fable-5-1` 81.0% above. Drift is still not judged on it: the floors and the 20% were set from a
measured variation from day to day, and nobody has measured the fitted rate's, so switching would silently rewrite every verdict. Pulling the fit toward the
rate of the clean intervals, to steady it, was rejected: a prior would make the fitted rate partly an echo of the rate it is shown beside.

**The two-term joint fit** gives each model a price per token and a price per request. It exists because a single ratio books any charge per request to the
tokens, and that could have explained the opus to fable ratio. On reconstructed counts it does not ([Provisional](#provisional)). On 2026-09-02, over 407 usable
intervals (`pnpm probe:usage-split --reconstruct --days 3`), the request term explained 6.6% of `claude-opus-5`'s 368 points, and its token price fell only 11%,
from 2.468 to 2.198 points per million tokens. `claude-fable-5` was refused for a negative price per request; accepting that solution would have widened the
ratio to 5.98×. So nothing from this fit is published. Why both joint fits refuse and never clamp is at `explainSplits`.

## The weekly rate

The 5-hour rate is not what limits a week of work, so a point of the weekly window has a rate of its own. It is the pooled ratio over owned weekly intervals,
with a one-term joint fit beside it, over the same 3 days as the 5-hour rate, because two figures over different spans must not stand side by side.

**The weekly reading is an optional field on the history line, not a second log.** A second file would need its own rotation and its own write path, and a join
in time between two files written at different moments.

**Weekly intervals run from one change of the weekly counter to the next,** not from sample to sample as the 5-hour ones do. Pairing neighbours would publish a
rate 6.5 to 10.4 times too low, with every evidence counter looking healthy, and a counter that falls ends the interval. The replay behind both rules is at
`joinWeeklyIntervals`.

**The weekly constants come from two windows** (2026-09-06), the only ones the ledger covered in full:

| Window | Points | Weighted tokens | Per weekly point | Against a 5-hour point |
|---|---|---|---|---|
| Tue 09-01 08:00Z → Fri 09-04 08:00Z | 85 | 151.51M | 1.782M | 8.2× |
| Fri 09-04 08:00Z → 09-06 09:15Z | 44 | 123.16M | 2.799M | 14.4× |

They disagree by 57%, so a weekly point is worth somewhere between 1.8M and 2.8M, if the resets were read right as the ends of the windows.
`EXTERNAL_WEIGHTED_MAX_WEEKLY` is derived from the lower figure, on purpose; why is at its definition.

**Nothing here depends on how long the weekly window is.** The rate needs only to know whether two samples are in the same window, and that is a comparison of
their reset stamps. Keep it so: the pace strip already assumes a length that these resets put in doubt ([usage limits](usage-limits.md)). The stamp does move in
steps rather than sliding along with the clock: at 2026-09-06T09:03Z it read `2026-09-07T07:59:59`.

**Left out on purpose:** a weekly drift verdict and baseline, because the 20% comes from the measured variation of the 5-hour rates and there is no such
measurement for the weekly ones; and a weekly two-term fit, because an interval of several hours holds so many requests that their ratio to the tokens hardly
varies.

## Off-peak boost

Anthropic has raised limits by time of day once: from 2026-03-13 to 2026-03-27, outside weekday 08:00–14:00 ET and all weekend. The detector watches for the
next time. It only detects and says so: no advice on when to start work, no scheduling, no effect on the forecast.

**A boost must show in the weighted and the raw rate together, and weekdays and weekends are two verdicts, never merged.** Both rules, and why the weekend is
compared with the weekday *peak*, are in the header of `server/lib/usage-boost.ts`. The weekend verdict is the weaker one, since it compares across days. That
is defensible here only because it was measured: weekend work ran at 222.0k per 1% against 218.7k in the weekday peak, or 1.015× (2026-09-23). It holds for this
account in that period and is worth repeating as more weekends are recorded.

**Time of day does not move the rate by itself here.** Off-peak against peak was 1.01× over 1,166 priced intervals (2026-09-23), again for this account and
period only.

**It is unproven that the counter shows a boost at all.** No promotion has run since the detector exists. If Anthropic rescales utilization so that a boost
cannot be seen in the percentage, the detector reads flat and says nothing. That is why the text claims only what was measured, more tokens per 1% than in the
account's own peak hours, and never that a limit doubled.

Accepted limits: only one model is measured, the one with the most owned points, because pooling models would bring their mix back in, so a boost for another
model alone goes unseen. A change in the work that lasts a whole weekend can move the weekend verdict. A weekend boost that starts on a Sunday is claimed only
the weekend after.

## The forecast

The weekly projection walks forward hour by hour and weighs each hour by how much of that hour of the week was worked before; the header of
`server/lib/usage-forecast.ts` says why a plain division misleads. The 5-hour window's own projection stays that division: within five hours one is working
nearly all the time, and its 30-minute lookback limits what an idle stretch can dilute.

**It learns from the 5-hour window and predicts the weekly one,** and the learning must never read the weekly field. A flat stretch is proof of idleness, not
missing data. Both rules are explained in the header of `server/lib/usage-history.ts`, and the idle span a change of window hides at `provableIdleSpan`: over
915 samples and 140 hours (2026-08-31) that recovered 27 intervals and 151.5 minutes, 15.2% of all reset minutes.

**The rate is per active hour, and it belongs together with the learned weights.** A plain slope is already diluted by idle time, so weighing the hours
afterwards would discount idleness twice, and a rate per hour worked means nothing without the weights. Both halves are used together or not at all; the
forecast that went wrong with only one is at `recordAndPace` in `server/lib/usage-pace.ts`. Without them, or with a recording gap inside the lookback (#763),
the projection is the plain division. Anything that shows the weekly rate per day has to multiply it by `dutyCycle` first (`fmtRate`, `client/src/lib/pace.ts`).

**The projection ends at the weekly reset stamp,** so it is only as good as that stamp, and the resets described under [The weekly rate](#the-weekly-rate) came
inside a nominal week.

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
- **This file is the source of truth, and the history log cannot rebuild it**; why is at the recorder in `server/lib/usage-history.ts`.
- It is saved at most every 15 minutes, so a crash can lose that much learning.

**What one minute costs.** Every tick stats every transcript, 39.1 ms for 8,198 files (2026-11-27), and that stays: the change time of a folder does not show an
append to a file in it, any old transcript can be resumed, and a record the sessions list's own listing hides past a tick would be lost, not counted late.
Spreading the stats over several ticks would not reduce the work (#587).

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

**Drift detection is unproven.** Only weeks of real recording can show that a verdict fires when it should and stays quiet when it should not; the tests prove
the arithmetic. It has misfired once: on 2026-09-03, three days into recording, `claude-opus-5` read `drift` at +27.8% against a "14-day baseline" that was the
recorder's first 10.8 hours. The day floors are the fix, since the daily rate ranged from 173k to 281k (2026-09-04) and one day on either side crosses the 20%
by itself.

**The forecast's accuracy is unproven.** Its functions are tested, but nothing compares a past projection with how the week ended, and `confidence` leaves
`thin` only after roughly two to three weeks of ordinary use.

Also open:

- **The refutation of a cost per request rests on reconstructed counts.** No run of the probe on recorded ones is on file. `--reconstruct` counts a turn once
  over all files, the recorder once per tick and per file, and 263 of 5,614 turns appeared in more than one file (2026-09-02), so it counts about 4.5% too few
  requests. Run `pnpm probe:usage-split` without the flag before building on that result (#114).
- **The weekly constants** should be derived again from a normal week of recorded weekly data, with `tsx scripts/probe-usage-split.ts --weekly`. If that week
  has an unscheduled reset too, leave the constants alone.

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
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->
