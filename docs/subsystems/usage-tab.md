# Usage tab (Forecast and History)

The Usage tab's Forecast inspector and History view. Part of [usage-limits](usage-limits.md); the forecast it inspects is [usage-forecast](usage-forecast.md),
and the Token value sub-tab is [usage-rates-card](usage-rates-card.md).

The **Usage** section is now three sub-tabs — `Forecast | Token value | History` — chosen from
the Usage tree in the side rail, persisted per device as `usageTab`.
Each tab runs to several sheets on its own, so stacking would bury whichever one you did
not come for; only the active sub-view mounts, which also means each one's fetch-per-mount
hook fires when its tab is opened rather than on every visit to the section.

## Several accounts

Where the header has [the switcher](account-header.md#several-accounts-the-switcher), the section follows its pick. `UsageView` decides which of these to draw:

| Header | Forecast | Token value, History |
|---|---|---|
| no switcher | the page below, of the default account | the same |
| *All accounts* | *Limits by account* and the tokens of the last 7 days by account | *Pick an account*, with the same rows |
| one account | the page below for that account, its name in the title | the same |

- **No combined percentage.** Every account has its own limit, so a sum or an average of percentages would say nothing. Tokens can be added up, and are.
- **A row's forecast** (`forecastOf`, `client/src/lib/usageAccounts.ts`) reads the weekly window through the same `paceView` as the header's strip. A window
  whose reset has passed counts as empty without a pace, so an old 100% never reads as *Used up*. A click on the row picks the account, as in the header.
- **The token split** (`useUsageByAccount`) is `GET /api/usage/accounts` ([accounts](accounts.md#the-usage-pages)). *Unknown* is listed only when it has
  tokens. The bar is decoration; the key under it carries every number.
- **A [removed](accounts.md#removing) account** has no row, but keeps a *<name> (removed)* share while it has tokens. With one account left listed there is no
  switcher, so its tokens are shown nowhere.
- **Nothing is asked for until the list of accounts has been read** (`asked` in `useAccounts`), or a stored pick would show the default account's page first. A
  list that cannot be read counts as no switcher.
- **A switch starts from nothing.** The views are keyed by account and an answer for the account before is dropped, so a read that fails after a switch shows
  *could not be read*, never the old account's numbers under the new name.
- **A new account** has limits before it has a learned hour. Its walk then reads *Not enough history yet*; without a switcher the page keeps its older sentence
  about the burn rate.

## The inspector

`GET /api/usage/profile` (read-only; `server/lib/usage-shape.ts`'s `shapeUsageProfile` is the pure
part) returns the 168 cells, the fallback mean, the confidence, and the walk behind the
current projection — **never raw samples and never file paths**, the same posture as
`NTFY_TOPIC` never leaving the server. That still holds after the history view landed: the recorded series
has its own endpoint, `GET /api/usage/history`, so this body never grows samples. It re-runs the *same* `walkForward` that produced
the projection, with the profile the projection chose: when the weekly limit's `forecastConfidence` is `'none'` — the rate is a raw wall slope
not yet corrected to an active rate — it walks flat, as the header did, and marks no step measured; otherwise it walks the learned profile. So the
inspector cannot drift from what it discloses. A flat walk then reports `confidence: 'none'`, the value the header strip reads for the same window,
while the cells still show the learned grid — `confidence` always describes the forecast the body walks, as it does with recording off.
Since the re-skin pass it also carries the window's **own** two facts — `utilizationPct` and
`resetsAt` — and the walk's `dutyCycle`. All three were already in scope at the call site
or already returned by `walkForward`, and all three are stated by the page before any
projection, so they follow the *limits* being readable rather than the profile being
usable: `utilizationPct` and `resetsAt` survive every reason the walk is absent, and
`dutyCycle` is null (never 0, which would read as a measured "never active") when there is
no walk. The client could recover the first from `walk[0].cum - walk[0].gain`, but only
while there *is* a walk; the third would mean re-deriving every slice's length from
timestamp deltas, and the final slice is short by however much the reset is not on the
hour.

`client/src/components/usage/UsageProfile.tsx` renders it in its own **Usage** rail
section (`UsageView.tsx`, own lazy chunk), laid out as §8.4 of `.claude/DESIGN.md`
describes: a figure strip, then the walk as a picture *and* as rows, then the learned week,
then every definition the page used.

The week is **drawn twice and shown once**. Wide it is 7 rows of 24 hours, which reads
across a sheet; under `md` (768px) the transpose swaps back, because 24 columns in a thumb's
width is not a grid anyone can read and the axis needing 24 slots should run the direction
a phone has. Both grids are in the markup and one `display` rule picks between them, so
neither can be the one that silently broke — and `display:none` takes the hidden grid's
168 cells out of the tab order (measured: 336 cells with `tabindex=0`, 168 reachable).
Days are Monday-first via `DAY_ORDER` over Sunday-indexed buckets (`hourOfWeek` is
`getDay() * 24 + hour`, so the permutation is display-only and `cellTitle` still takes the
data index — Monday-first is the week the ISO fold and the weekly reset both use). The
ramp is a sequential one-hue scale derived with `color-mix` so all five themes hold,
texture rather than a sixth colour step for no-evidence cells, and a bare cell for a
*measured* zero — never working an hour is a different statement from working 15% of it.

The cell tooltip (`cellTitle`) says "never active" only for a weight of exactly 0. The fold decays geometrically and never reaches zero, so a bare
cell whose weight is above 0 but at most 0.02 states its share instead ("1% active — quota rarely rises at this hour"): live Thu 08:00 sat at
0.013 on 2026-12-14 with the quota rising in 3 of 13 recorded weeks, and "never active" beside "12 weeks of evidence" read as a broken model.
"Active" is the model's sense — the 5-hour quota rose — which an open but light session can leave flat. The evidence line counts hours watched
("12 weeks recorded · recent weeks count most"), and each cell carries its unfolded week (`pendingObservedMin`/`pendingActiveMin`, the bucket's
pending accumulators): a week joins the weight only when the hour comes round in a later week, so the tooltip's "last week: quota rose 8 of 45
min — not in the % yet" line is the one place a busy last Thursday shows.

The numbers view is **required, not a nicety**: the two lowest ramp steps fall under 3:1
against the sheet, which obligates a non-colour path to the same weights. The mock has no
such control, and it is kept anyway — as a chip in the sheet's row-head, the slot the
design puts a filter chip in (§7).

Two things the grid alone cannot do:

- **Per-cell evidence rides on a real tooltip element, never the `title` attribute.**
  `title` needs a dwell, is drawn by browser chrome, and — the part that settles it — never
  fires on touch, so on the phone this dashboard is mostly read from it put the evidence
  out of reach entirely. The floating panel answers hover, press (`pointerenter` fires on
  touch-down, so press-and-hold inspects a cell) and keyboard focus; it is written with
  `textContent` plus `white-space: pre-line`, never `innerHTML`, and positioned by writing
  to the node directly rather than through state — re-rendering 168 cells to move one box
  would be absurd. It rides beside the pointer at a *constant* offset — clamped against
  the side edges, but deliberately not vertically: a vertical clamp has an engage point,
  and crossing it reads as the panel drifting around the pointer mid-sweep (near the
  bottom edge the panel may instead lose its last lines, which is the accepted side of
  that trade). One coordinate trap: `.shell{zoom:var(--font-scale)}` means the panel's
  `position:fixed` left/top are *multiplied by the text scale*, while `clientX/Y` and
  `getBoundingClientRect` stay in visual viewport px — at scale 100% the spaces coincide
  and the bug is invisible, at 125% the panel lands 25% down-right of the pointer, an
  error that grows with page position. `placeTip` divides the visual coords by
  `--font-scale` before writing them (the maths is `tipPosition`, `lib/floatingTip.ts`). It hides on scroll when pointer-shown, and *follows* its mark when
  keyboard-shown, since tabbing to an off-screen cell scrolls it into view and hiding then
  would blank the tooltip the focus had just opened.
- **The forward walk is drawn as headroom, draining to empty and then past it**
  (`HeadroomChart` in the same file, over the pure geometry in
  `client/src/lib/walkChart.ts`). The walk carries four numbers per hour — the slice, the
  weight, the per-hour gain, and the running total — and the chart plots `100 − cum`: what
  is *left* of the weekly window rather than what is spent. The question the panel exists
  to answer is "when does the window run out", and a draining line puts that answer where
  the curve meets a rule at zero rather than at an intersection with a ceiling drawn
  somewhere up in the box. It also makes the area past the crossing a quantity in its own
  right instead of dead space: the gap between the rule and the line is work the window
  cannot pay for. Five things are load-bearing:
  - **`x = i` is the start of slice `i`, for the curve and the day ticks alike.** `n` slices span `0 … n`: the curve starts at `now` on the headroom you have,
    the point at `i + 1` is the headroom after slice `i`, and the stretch between them wears slice `i`'s ink. `crossingX` returns `i + frac` for a crossing
    inside slice `i`, so the marker falls on the same side of a midnight tick as the time in its tag (#1014). Slices are drawn equally wide, the part-hours at both ends
    included. A week already spent at `now` has no crossing ahead: the chart draws neither dot nor tag.
  - **Ink says evidence; position says quantity.** Solid is a measured weight, dashed is
    the weekly mean standing in — above the rule and below it alike. Not a reversal of the
    encoding, a split of it: the forecast genuinely counts an unlearned hour at
    `globalMean`, and that pessimistic edge is deliberate; only the ink says which hours
    are a measurement. The one exception is the flat walk of an uncorrected rate (§The inspector): every step is unlearned at weight 1, not
    `globalMean`, so the walk table names those hours "assumed 1.00" rather than "weekly mean". This needs a per-step bit the walk did not carry, so `ForecastStep`
    gained `cum`, `weight` and `learned` — `learned` separately from `weight` because a
    measured `1.0` and a fallback `1.0` are the same number and different statements, and
    `cum` server-side because the response has no `utilization` to seed a client
    running-sum from and `exhaustAt` comes off the same partial sums. It also carries
    `hourOfWeek`, the host-local bucket the step was walked with: the walk tooltip looks
    its cell up by that index, because recomputing it from `t` in the browser's zone picks
    the wrong cell whenever the browser and the host disagree on the zone. With
    `confidence: none` the whole line is dashed, which is the honest picture. Below the
    rule the same split colours the *fill*: red under a measured run, amber under one
    walked at the mean — the deficit you can predict and the deficit that is a guess.
  - **One `<polyline>` cannot be half dashed, and `headSegments` is why.** It cuts the
    walk into runs of constant (side of zero, evidence state), with **adjacent runs
    sharing their boundary point** — otherwise the line has a one-hour hole at every
    change. It also inserts a synthetic point at `crossingX`, classified `below`, so the
    run above the rule *ends* exactly on the rule and every millimetre under it is drawn
    in the deficit's ink. The rule, the dot, the tag and the fill boundary then sit on one
    x by construction rather than by three agreeing calculations. The headroom fill is one
    shape (`joinPoints`) rather than one per evidence run — `cum` never decreases, so the
    above-zero part is always a prefix — because abutting fills leave a hairline seam at
    every flip, and only the *line* changes ink there.
  - **One `viewBox`, `preserveAspectRatio="none"`, `vector-effect: non-scaling-stroke`.**
    The chart used to be 118 flex children with fractional CSS widths, and the compositor
    rounded each one's two painted edges to device pixels independently — a ±1px swing
    between neighbours (25% of the bar width at 640px) that no CSS tuning can remove,
    because the rounding is per element. One coordinate space scaled uniformly removes it
    structurally. Labels are HTML overlays positioned by percentage, since
    `preserveAspectRatio="none"` stretches glyphs too.
  - **The y domain is derived, not fixed, and the debt band is capped.** The top is the
    headroom at `now` plus 6% of air, so the curve starts just under the top edge in every
    week rather than at a height that varies with how much is already gone — which is
    *more* comparable across weeks than the old fixed `0 … 130%`, not less. The bottom is
    the deficit, floored at 12% of the headroom so a one-point overrun is still visible and
    capped at 100% of it so a week ending 195 points short cannot squash the drain into a
    sliver. Past the cap `headroomScale` returns `clamped: true` and the sheet prints a
    sentence saying the line is sitting on the floor, rather than flattening quietly.
  - **"Nothing to draw" is a sentence, not an unmounted section.** `walkAbsent` names
    which precondition failed, in this order — `usage-off` (`SHOW_USAGE=false`, so neither
    the limits nor the recorder run, whatever the setting says); `recording-off`; `no-window` when the limits
    were not read, asked before the rate because unread limits never have one; `measuring`
    when the rate is `null` (the RAM-only pace ring is still filling, right after a server
    start) and `no-rate` when it is 0 (idle, so this fires within minutes of going
    quiet); `no-window` again when they were read but carry no reset time — and is
    `null` whenever the walk is non-empty. A `walk.length > 0` render gate would make the
    whole panel appear and disappear with no text saying why, which reads as a broken
    feature rather than as an idle account.
- **The same walk is printed as rows, off the same array** (`client/src/lib/walkRows.ts`,
  under the chart behind a `sheet-div`). One local day per row: hours, the hours the
  profile expects to be *active* (Σ weight × hours — the duty cycle's own unit), where the
  weights came from, points spent, points left, a bar that drains against the starting
  headroom, and a note. The picture and the rows cannot disagree because there is no second
  derivation and no second fetch. Two details are arithmetic, not formatting:
  - **Slices, not hours.** The walk's first entry covers only the rest of the current clock
    hour and its last only the part of an hour before the reset, so a row's `hours` is the
    summed slice length rather than a count of entries. That is why `resetsAt` is a
    parameter — without it the final slice has no end and the last day's duty cycle would
    be computed over a full hour that does not exist.
  - **The crossing hour is not itself called unpayable.** `unpayableHours` counts the
    hours that fall *wholly* after the crossing: part of the crossing hour is paid for, and
    the crossing time printed beside it already says where inside that hour the window ran
    out. A week already spent at `now` has no crossing hour: no row is stamped and every hour counts.

  Rows are grouped by the host's local *date* when the response carries `offsetMinutes` (the host's UTC offset, the same one the
  walk's `hourOfWeek` buckets use), else by the browser's: the chart's day ticks, the tooltip hours, the forecast's dates and the
  "next Mon 00:00" all read that same clock, and a note under the heat grid names the host's zone when it differs from the
  browser's (#510). Grouping by date means a DST day is still exactly one row and
  no hour is lost or double-counted (pinned in `test/usage/walk-rows.test.ts` across a 23-hour
  and a 25-hour day). A day past the crossing that spends nothing prints no deficit figure:
  repeating the number above it would read as a second finding. Both note columns are `walkRowNote` and `walkTotalsNote` in the same module,
  node-tested there; the totals note keys off `crossed`, never off the unpayable counter.
- **Five figures before any picture** (`forecastStats` in
  `client/src/lib/usageProfile.ts`, drawn by `StatStrip` in `usage/Sheet.tsx`). Where the
  window stands and when it resets; when it is projected to run out and how far off that
  is; how hard the rest of the week is expected to be worked; how much of the week has been
  observed; and whether to believe any of it. Data, not JSX, so both tabs' strips are
  testable and both are drawn by one component; a tile naming a glossary `term` gets that
  term's ⓘ beside its label, and the strip never writes a definition of its own.

  Two rules the tiles follow. A missing input is a **dash**, never a fabricated zero — but
  a counted zero (`0` hours observed) is a real zero and prints as one. And the *measured*
  figure and the *forecast* figure warn separately: the window tile warns from 80 points,
  the crossing tile warns whenever there is a crossing at all. At 100% there is nothing left to project, so that tile reads *Weekly limit · Used up* until
  the reset, with or without a walk. Marking the measured figure
  with the projection's verdict would make a quiet week look spent.

  The strip is one card the ground divides into five, not five cards with gaps: the five
  figures are one reading, and five surfaces invite five unrelated ones.
- **Every definition the tab makes lives in one glossary** (`profileGlossary` in the same
  module — a *builder*, not a constant, because two of its seven terms quote the live
  weekly mean, and the sheet and the legend must not print two different means). Seven
  terms: hour of the week, weight, evidence, confidence, solid vs dashed, empty and what is
  borrowed past it, the walk. `TRUST_FLOOR_MIN` and the `TRUSTED_OK` gate are read from the
  constants that own them rather than re-typed. The `ceiling` term keeps its key and lost
  its figure: the plot's floor is a *ratio* now, so a number there would name a scale the
  chart never draws — `test/usage/usage-profile-view.test.ts` asserts that text carries no
  percentage at all.

  They are printed twice, from one string: once in a **Definitions sheet** at the foot of
  the page, and once per ⓘ (`profileTip`) beside each heading, the strip's confidence tile,
  the legend's ramp and hatched swatch, and the walk's two ink keys. The sheet replaced a
  closed-by-default `<details>` drawer: this is a disclosure view, and a reader who has
  just met six ⓘ glyphs is exactly the reader who should not have to find a fold to read
  them all.

  The ⓘ itself is `client/src/components/usage/ReadingAids.tsx` — `InfoDot`, shared with
  the token-value tab, extracted at the second consumer exactly as `useFloatingTip` was.
  Not for the JSX: it renders `aria-expanded="false"` **once** and the hook thereafter
  mutates it on the DOM node by hand (pinning must not re-render the rows), so a
  hand-copied button that gets that attribute wrong breaks pinning silently.

It is a section of its own rather than a block inside Analytics: that tab is about
*sessions* (the `/kaizen` report cards) and this is about the *account* — they share no
data, no endpoint and no cadence. Its third tenant is the utilization-over-time history
(§The history view below), which reads the same log this profile is learned from.

Confidence is `none` (no trusted buckets — the projection is the flat one) / `thin` /
`ok` (≥ 120 of 168 trusted, roughly two to three weeks of ordinary use). Below `ok` the
strip draws a **band** between the profile projection and the flat-1.0 pessimistic edge; a
single tick would claim precision the data does not have.

⚠️ **The forecast's accuracy is unproven.** Every pure function is tested and the
plumbing is verified, but the profile needs roughly two to three weeks of real samples
before `confidence` leaves `thin`, and no test substitutes for that.

## The history view

Usage → **History** (`client/src/components/usage/UsageHistory.tsx`) answers "how full was the week last Tuesday": the weekly windows, each filled day by day, over the last 7d / 30d / 90d (persisted per device as `usage.historyDays`, default 7d — see [view-persistence](view-persistence.md)), read back from `.usage-history.jsonl`.

- **Endpoint.** `GET /api/usage/history?days=N[&account=<accountUuid>]` (`server/api.ts` `serveUsageHistory`; read-only, unpolled, no token). `days` is accepted only as digits, clamped
  to `[1, 365]`, and is 7 otherwise. The body is `UsageHistoryResponse` in `shared/types.ts`: downsampled utilization with ms-epoch times, never paths or token
  counts. A throw still answers 200 with empty series, one gap over the range and `error: true` — the same fail-open posture as `/api/usage/rates`.
  That body is `emptyHistory(days, since, now, true)` (`lib/usage-shape.ts`), and `usableHistory` (`client/src/lib/usageBody.ts`) refuses it, so the view
  shows only "The usage history could not be read." — never "Usage recording is off" beside it (#640).
- **Served with recording off.** Switching `recordUsageHistory` off stops new samples; it does not hide the past. The body carries `recording`, and the view
  says "Recording is off — the history ends at …" rather than going blank — the latest reading across the five-hour **and** weekly windows, so a range
  holding weekly readings only still gets the note (`recordingNotice`, `client/src/lib/usageHistory.ts`, #680). When the range holds no reading but the log
  holds an older one, the body carries that reading's time as `lastT`, and the note gives it and points to a longer range when one on the switch reaches back that far;
  "nothing has been recorded" is left for a log with no reading at all. A log that is there and cannot be read (`EACCES`, `EIO`) is neither: `readSamplesSince`
  throws and the route answers its `error` body (#1014). (`/api/usage/rates` does go empty with recording off, because its fit also needs the
  ledger; this view needs only the log.)
- **`recording` needs both gates.** Every body that carries it (profile, rates, history, account tokens) takes it from `recordingState` in
  `lib/settings.ts`: the `recordUsageHistory` setting **and** `SHOW_USAGE`. With `SHOW_USAGE=false` the body also carries `usageOff: true`, and the pages
  say usage is turned off on this server instead of advising a setting that would change nothing (`client/src/lib/usageRecording.ts`).
  `test/guards/recording-gate.test.ts` refuses a new reader of the setting alone.
- **Reading.** `readSamplesSince` in `lib/usage-history.ts` reads backwards from the end in 256 KB chunks, each byte read and parsed once, and stops after
  the first chunk holding a sample older than the range, at the top of the file, or at the 32 MB cap (#540). Measured on this machine 2026-10-01: about
  18 KB/day, so a 90-day view reads roughly 1.6 MB.
- **Series** (`lib/usage-history-series.ts`, pure). The 5-hour series is every sample; the weekly series is only the samples that carry `week` — absent is not 0%.
  A window's identity is its **observed `resetsAt`** only, split wherever `classifyInterval` says `reset` (a stamp change beyond `sameWindow`'s 2-minute slack, or
  a drop of more than 0.5 points). No 5-hour or 7-day length is assumed, because weekly resets have not always been 7 days apart.
- **Gaps, and why 20 minutes.** `GAP_MS` is the 15-minute heartbeat plus 5 minutes of slack: a live recorder writes at least every 15 minutes even when nothing
  changes, so a longer silence means nothing was recording — server down, token expired, or recording off. Inside a window a longer silence starts a new
  segment, so the line is never bridged; recording gaps (leading, interior, trailing) are computed once, from the 5-hour list, because every line carries a 5-hour
  reading. The chart marks them only as the hatch on a day that spans one.
- **Held readings.** `weekRows` (`client/src/lib/usageHistory.ts`) holds the last reading at each local-midnight day boundary, for the same write-on-change reason:
  between two lines the value stayed at the earlier reading, and interpolating across a quiet heartbeat stretch would draw a ramp that never happened.
- **Downsampling.** `bucketMs = max(1 min, ceil(range / 1440 points) rounded up to whole minutes)`. Each segment keeps its first and last sample plus, per bucket,
  the highest reading (ties to the latest), so a thinned line never loses a peak. `peakPct` is taken before downsampling.

The page is a range switch, a figure strip (Recorded %, 5h windows, Hit 100%, Weekly peak — `—`, never 0, with no weekly reading), the weekly-fill chart, and a
weekly-windows table newest first. The chart is hand-drawn SVG at the measured pixel width (so it stays usable at 390 px, where the label columns slim down):
one bar per weekly window, newest first, whose right edge is the weekly limit, so a full bar is a week you ran out. Each bar is filled day by day — a segment per
local day, as long as the share of the week that day spent, days under 0.3 points left undrawn. A week the range opens on (or recording picked up late) starts
with a grey pre segment for what it had already spent, never credited to its first visible day. A day whose reading rose across a gap of at least an hour
wears a hatch, and its tooltip says how many hours its jump covers; a gap the reading did not rise across is just the server being off and is not marked. A row starts at the previous weekly window's observed reset, never at
`resetsAt` minus 7 days; the oldest window and an unscoped one (no `resetsAt`, labelled `Unscoped`) have no known start, so the oldest is labelled
`from <date>` — where its record starts — rather than a date that would read as its start. Every segment has a real tooltip through
`useFloatingTip`, never a `title` attribute.

<!-- docs-sync:
  sources:
    - server/lib/usage-shape.ts
    - server/lib/usage-history.ts
    - server/api.ts
    - client/src/lib/walkChart.ts
    - client/src/lib/usageProfile.ts
    - client/src/components/usage/UsageView.tsx
    - client/src/components/usage/UsageAccounts.tsx
    - client/src/lib/usageAccounts.ts
    - client/src/hooks/useUsageByAccount.ts
    - client/src/components/usage/UsageProfile.tsx
    - client/src/components/usage/UsageHistory.tsx
    - client/src/components/usage/ReadingAids.tsx
    - client/src/components/usage/Sheet.tsx
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
