# Usage forecast (the duty-cycle walk)

How the weekly projection walks a learned duty cycle instead of dividing once: interval classification, the idle sub-span, the active-hour rate, and where
samples are stored. Part of [usage-limits](usage-limits.md); the profile it learns is drawn on the Forecast tab ([usage-tab](usage-tab.md)).

## Duty-cycle forecasting (the weekly window)

The time strip ([usage-limits](usage-limits.md#pace--the-time-strip)) extrapolates one burn rate across every remaining hour. That is wrong
for the *weekly* window in a specific direction: a Friday-evening rate carried across the
weekend makes the week look like it blows up on Sunday morning. So the weekly projection
is a **forward walk** over a learned duty cycle instead of one division.

Two modules, split at a pure seam:

- **`lib/usage-forecast.ts`** — pure. `walkForward` steps local-hour slices from now to
  the reset, adding `activeRatePerHour × weight(hourOfWeek)` per slice, and returns the
  interpolated crossing, the time-weighted `dutyCycle` over the remaining window, and one
  `{tMs, gain}` step per slice. A flat weight of `1.0` collapses it back to *exactly* the
  old closed form — that is the regression floor, and a test pins it. The timezone is an
  injected `offsetMinutes` (production passes `localOffsetMinutes(now)`; tests pass 0), so
  every calendar edge is testable with no ambient `TZ`. **Accepted limitation:** the offset
  is taken once at `nowMs`, so a DST transition inside the window shifts the projection by
  an hour twice a year.
- **`lib/usage-history.ts`** — the 168 weights, learned from persisted samples of the
  **5h** window, plus its own I/O shell.

**Learn from the 5h window, predict the weekly one.** Only the 5h window is verified
monotonic (see the ⚠️ in [usage-limits](usage-limits.md#pace--the-time-strip)), and it sweeps 0 → ~50% in five hours where the weekly crawls
in ~1% steps, so it is by far the better sensor. The 5h window's *own* projection is left
untouched: duty cycle inside five hours is ~1 by construction, and its 30-minute lookback
bounds any idle dilution to the first half hour after you resume work.

### Interval classification

Every consecutive pair of samples is classified, and the accounting follows from that:

| Condition | Kind | Accounting |
|---|---|---|
| `resetsAt` moved more than 2 min, or utilization fell by > 0.5 | `reset` | discarded, **except** its provably-idle sub-span (below) |
| utilization rose by > 0.5, interval ≤ 5 min | `active` | `observedMin += mins`, `activeMin += mins` |
| utilization rose by > 0.5, interval > 5 min | `ambiguous` | discarded |
| otherwise (flat, **any** duration) | `idle` | `observedMin += mins`, `activeMin += 0` |

Three things here are counter-intuitive and each was gotten backwards once:

1. **A flat interval is a *measurement* of idleness, not missing data.** Utilization is
   cumulative within a window, so two samples bracketing a gap with the same window and
   the same utilization *prove* nothing was spent. "No data means unknown" would defeat
   the feature: the laptop sleeps at night, night is what the profile most needs to learn,
   and those buckets would never collect evidence. **An overnight sleep is the single most
   valuable input this module gets** — it teaches eight buckets at once. Note it usually
   arrives as a window *change* rather than a flat interval, because any sleep past five
   hours outlasts the window; see the sub-span rule below for what survives of it.
2. **Ambiguity is a function of duration, not direction.** Two samples a minute apart with
   utilization rising pin that activity to that minute, and that is the only way
   `activeMin` ever grows. Only a *long* rising interval is unattributable.
3. **Window identity is a parsed comparison with 2 minutes of slack, not string
   equality.** The endpoint recomputes `resets_at` per request: four consecutive real
   fetches of one unchanged 5h window returned `21:19:59.657311`, `21:20:00.387292`,
   `21:20:00.404859`, `21:20:00.508567`. Comparing the strings makes *every* interval a
   `reset`, so the profile learns nothing at all, and write-on-change degrades to
   write-always. Two minutes is far above the observed jitter and far below a real window
   change (+5h, or +7d).

#### The provably-idle sub-span of a window change

A `reset` interval is not uniformly unattributable. Utilization is cumulative *within* one
window and says nothing across a boundary — but the **existence** of a window carries
across it: between the moment one window expires and the moment the next opens, no window
is open at all, and no window open means nothing was spent.

`provableIdleSpan(a, b)` returns that gap, and `accumulate` credits it as `idle`:

| Edge | Taken from |
|---|---|
| start | `a.resetsAt`, the old window's expiry — or `a.t` itself when `a.resetsAt` is null |
| end | `b.resetsAt − 5h`, the new window's derived opening — or `b.t` when `b.resetsAt` is null |

Both edges are then clamped into `[a.t, b.t]`, and nothing is credited unless the result
has positive length. That single clamp is what rejects clock skew, overlapping stamps, and
an unparseable stamp alike — `Math.max`/`Math.min` propagate `NaN` and every comparison
against it is false, so explicit NaN checks would be dead code.

Two things this deliberately does **not** do. A `resetsAt` of null alongside a non-zero
utilization is a sample contradicting itself, and a contradiction is not evidence — that
pair is discarded. And the remainder either side of the gap stays discarded: before the old
expiry tokens could have been spent and the counter that would have shown it has since
reset, and after the new window opened its own utilization is the only witness.

The 5h subtraction is the one assumption. The payload carries `resets_at` and nothing else,
so a window's *start* can only be derived — and the endpoint's own field name is
`five_hour`, which is what makes it safe. Watch one direction if that ever changes: a real
window **longer** than 5h puts the derived start too late and would credit idleness over a
stretch that did have a window open. A shorter one only under-credits, which is harmless.

Measured on the live log (915 samples, 140h) when this landed: 27 intervals and 151.5
minutes moved from `reset` to `idle`, 15.2% of all reset minutes. Most of it is short
window rollovers worth a minute each; the bulk of the value is the rarer overnight case,
where a single sleep contributed 70 minutes.

A cell is **one hour of the week** — Monday 09:00 and Tuesday 09:00 are different cells,
and nothing is averaged across days. What accumulates across *weeks* is the evidence: a
cell gathers at most 60 minutes per week, so UI copy states evidence in weeks. Weights
fold once a week through an EWMA (`α = 0.3`, ~2-week half-life), and a bucket that goes
quiet **decays** rather than freezing — `observedWeeks` counts only the weeks we were
actually recording, so server downtime ages nothing while ordinary use with that hour idle
ages it normally. The fold happens **before** the decay: the pending accumulators belong to
the bucket's stamped week and the skipped weeks came after it.

### The rate is per *active* hour

`RateLimit.ratePerHour` for the weekly window is the lookback's utilization delta over the
active time the recorder **measured** (`setActiveTimeSource` → `observedActiveMs`), not the
wall slope. This is not cosmetic: once the recording timer feeds the pace ring around the
clock, the raw endpoint slope is idle-diluted, and the walk would then discount idle a
*second* time through the weights — a double discount that reads as a systematically
optimistic forecast, worst in the first hours after you resume work. With recording off
there is no measurement, the raw slope stands, and `dutyCycle` is 1, so the numbers are
exactly today's. The same holds with recording on but the span not measured yet (switched on under a running server, the ring empty for up to the
6 h lookback, so the source answers `null`): the walk is shaped only when the active-rate correction actually ran, otherwise it is the flat one,
`dutyCycle` 1 and `forecastConfidence` `none`, even with a trusted profile on disk. A recording gap inside the lookback (an `ambiguous` interval, or a
`reset` one longer than `MAX_ATTRIBUTABLE_MS`) also makes the source answer `null`: the ring stays contiguous across the gap, but nothing measured the
active time inside it, so the raw slope stands until the gap leaves the lookback (#763). A rise the recorder saw no active time for is a recording gap, so rate
and projection both go `null` rather than inventing a number.

**The active basis and the learned weights are one unit — both are gated on
`confidenceOf(profile) !== 'none'`.** An active rate is a rate per hour *worked*, and only
the weights say how many of the remaining hours those are. `deriveProfile` weights every
hour `1.0` until a bucket clears the trust floor (the deliberate pessimistic default), so
pairing the two halves before the weights land projects an *always-on* week: observed on
2026-08-26 with 8.6 %/active-hour against a real duty cycle near 0.2 — 39% read as 100%
by that evening, five days before the reset. The wall slope needs no weights to be honest,
so at `none` it is what stands, `dutyCycle` is 1, and the strip is the documented
pre-forecast closed form for the whole first week. The recording-gap `null` above belongs
to the active basis too, and is gated with it.

Consequence for the client: `ratePerHour × 24` overstates the daily figure by
`1/dutyCycle`. `fmtRate` multiplies by `dutyCycle ?? 1` first.

### Storage, and the opt-in

Both files are per [account](accounts.md#limits-and-recording), in its folder under `accounts/` of the state folder.

- `.usage-history.jsonl` — append-only samples, write-on-change plus a 15-minute
  heartbeat (which doubles as the liveness marker separating downtime from quiet),
  trimmed to its newest half past 32 MB; the trimmed copy replaces the log by rename (`lib/atomic-write.ts`), so an interrupted
  rotation leaves the old log whole.
- `.usage-profile.json` — the learned profile, written atomically (tmp + rename, `lib/atomic-write.ts`) at most
  every 15 minutes. **This is the profile's source of truth, and the log is not a
  replayable substitute for it:** learning happens live at full one-minute resolution
  against the in-memory previous sample, whereas the sparser log would render a flat
  stretch ending in a rise as one long *ambiguous* interval and discard it.
- Both are gitignored, and both resolve from the **repo root, found by walking up for
  `package.json`** (`dashboardStateDir()`, `server/lib/paths.ts`), never the cwd: a history file that resets when you start the server elsewhere is
  weeks of learning silently replaced by an empty one, with no error. Every other state file resolves the same way since #643. `DASHBOARD_STATE_DIR`,
  when set, replaces the repo root for both and for the [ledger](usage-ledger.md) (the Docker image sets it — `/app` there is thrown away on a recreate);
  an explicit `dir` argument, the test seam, still wins.
- Recording is **opt-in, default off** (`recordUsageHistory`, see
  [settings](./settings.md)). Switching it on makes the server call Anthropic about once a
  minute for as long as the process lives, with nobody necessarily watching — that should
  be a choice, not a surprise. The timer exists because sampling is otherwise
  request-driven: the limits are only read when a handler asks for them (`defaultUsage`, `accountUsage`), so
  with no browser open the recorded history would describe when the dashboard was
  *watched* rather than when work happened. It re-reads the setting on every tick, is
  `unref()`'d, and forces the refresh rather than going through the 60s cache TTL (at the
  same 60s the two alternate, and the recorder measured out at ~120s).
- Each recorder fetch, of every login and failed ones included, also goes to the 5-hour limit alert detector (`onUsageReading`, `lib/usage-alerts.ts`), whose
  claims, one window per account, live in `~/.claude/dashboard/usage-alerts-by-account.json` — machine-wide, unlike the two files above. Recording off means no alerts. See
  [push-delivery](push-delivery.md#the-usage-events-usage-limit-and-usage-reset).

<!-- docs-sync:
  sources:
    - server/lib/usage-forecast.ts
    - server/lib/usage-history.ts
    - client/src/lib/pace.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
