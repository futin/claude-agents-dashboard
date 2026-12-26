# Usage rates card (the Token value tab)

`GET /api/usage/rates` and the Token value sub-tab that renders it. Part of [usage-limits](usage-limits.md); its rates are fitted in
[usage-rate-fit](usage-rate-fit.md) and [usage-rate-splits](usage-rate-splits.md), and its boost line comes from [usage-boost](usage-boost.md).

## The endpoint and the card

The rates are those of one [account](accounts.md#the-usage-pages): `?account=` names it, the default one otherwise. With *All accounts* shown the tab asks for
one first ([usage-tab](usage-tab.md#several-accounts)), since one percent of two different limits is not the same number of tokens.

`GET /api/usage/rates` (`shapeUsageRates` in `server/lib/usage-shape.ts` is the pure part) returns one row per
model that either owns an attributable interval **or** is identified by the
one-term joint fit, richest evidence first, plus `externalSharePct`, a
`coverage` object and an always-present `boost` object (see the off-peak boost
detector, [usage-boost](usage-boost.md)). Read-only, unpolled — it reads two files and does
arithmetic, and the numbers move on a scale of days — and it fails open to an
honest empty body exactly like `serveUsageProfile` — both mark that fail-open body `error: true` (`blankUsageProfile(offset, true)`,
`emptyRates(now, false, true)`), and the client gates on it first (`client/src/lib/usageBody.ts`), so a failed read shows "could not be read" rather than
"Usage recording is off". A model with **neither**
still gets no row: a row of nulls reads as a broken fit rather than as an
absence of evidence.

A model that owns no interval — a subagent beside a driver model — still has a separated rate, because every usable interval counts. It is usually the minor
partner, so its row reads `thin` with `thinReason` `mixed` (or `repriced` / `unpriced`), null rates, its evidence counters carried, and
`fittedWeightedPerPct` as the only rate on it; a model that spent nothing in the current window reads `thin` / `floor` with the counters at zero. That is
honest and is not special-cased anywhere; `driftRow` produces it unaided. The sort key is unchanged (`utilSum` desc — now the residual points — then model
name), so a minor partner sorts below the model that drove the spend.

Each row also carries `fittedWeightedPerPct` and `fitDeviationPct` from the one-term fit. **The fit runs over the same `currentRange(nowMs)` window the row's
own separated rate describes**, so the two never describe different spans. A null fitted rate covers every refusal of the fit — the row does not say which, and
`scripts/probe-usage-split.ts` is where the reasons live. `fitDeviationPct` is computed on the server (`fitDeviation`) so the comparison lives in one place and
the card owns no threshold; it is null when either rate is null and null rather than `Infinity` when the row's rate is not positive. Every drift field on the
row is the separated rate, never the fit's figure: the fit's rates are what the separation subtracts, not what it publishes. The two-term split fit is not in
the response at all; only the probe reads it.

On the card the fitted rate is the Fitted column, a dash when there is none, with the deviation under the figure (`+6.0% vs weighted`) whenever both rates
exist. The badge is still the separated rate's verdict. The empty state names both routes onto the card, because 90% dominance is no longer the only one.

**A field is in this response because the page draws it.** `test/guards/usage-rate-fields.test.ts` fails on any field of the nine rate interfaces that no
client file names, and lists the four kept unread on purpose.

Every row also carries a `weekly` object (`ModelWeeklyRate`), **always present**
— a thin weekly reading is a `thin` verdict, null rates and zeroed counters, the
shape this file already uses for the 5-hour fit, not an absent key the card has
to null-check. A model priced only weekly gets a row on those terms, exactly as
a fitted-only model does, and still sorts on the **5-hour** `utilSum`, so it
lands last. Three top-level fields sit beside it: `weeklyCoverage` and
`weeklyExternalSharePct` over the weekly interval set on the same horizon as
their 5-hour counterparts, and `weeklyRecorded` — did *any* sample in the read
window carry a `week` field at all. That last one is what keeps the first
fortnight honest: it separates "the record predates the widening" from "the
weekly counter has not moved", two states that would otherwise render
identically as empty slots. The note saying which is shown whenever **no row carries
a weekly figure at all** rather than while `weeklyRecorded` is false — measured on
2026-09-06 the record carried a weekly reading within 90 seconds of the recorder
starting while every weekly slot stayed empty for the rest of the day, so gating
on the field alone would have shown the note for one tick and then left the card
looking broken. The field chooses *which* sentence — the record predates the
widening, or the counter has not ticked enough inside a recorded window — and
both end with roughly when to expect a first figure. The show rule is `weeklyPendingNote` (`client/src/lib/usageRatesFormat.ts`), whose tests pin the
2026-09-06 case.

`weeklyAsideText` renders the weekly figure as one line that closes the row's own reading in the evidence ledger (`ledgerReading`), on `thin` rows too: the
weekly rate has its own evidence, and on a new account it arrives days before the 5-hour verdict. It is not a column: the columns read as one comparable set
and this prices a different window. The line names the week explicitly: a weekly rate is 8–14× a 5-hour one,
so a line that did not say which window it priced would read as a tenfold drift
from the row's 5-hour figures. It makes **no comparison to the 5-hour rate**: the two are
different quantities, and the two clean measurements of the ratio between them
disagree by 57%, so a conversion factor would be a claim the data does not
carry. Expect roughly one `partial` weekly interval per night on a laptop that
sleeps, and more of them than at 5-hour grain — the intervals are ~10× longer
and so ~10× more likely to contain a recorder break. `LEDGER_COVERAGE_MIN`
stays at 0.8 and that is correct, not a false negative: a collapsed weekly
interval spanning an overnight sleep genuinely has no ledger for most of its
span, so we cannot know whether another device spent inside it. It is disclosed
through `weeklyCoverage` rather than hidden by loosening the floor: `weeklyCoverageLine` prints it as one note at the end of the evidence ledger, in the words
the 5-hour refusals use. It leads with the share of the points moved in windows one model owned and never says they reached a weekly rate: a rate also needs
`WEEKLY_FLOORS`, so on a new account every point can be owned while the pending note above the line says none is priced yet. It is
not in the sheet of refusals, which is not drawn at all when the 5-hour set has none.

Every row also carries **`daily`** (`ModelDayRate[]`): one cell per UTC date of
the 17-day horizon the verdict is fitted over, oldest first, from `dailyRates`
(pure). Each is `separatedRate` over that date **clipped to the horizon** — the first
date starts where the baseline range does, so the strip never counts an interval
the fit did not — with the figure carried whatever the evidence and a `state`
saying what the cell may claim: `pre-ledger` (the date ended before
`ledgerStartMs`; never with the start unprovable, the same rule the coverage
buckets follow), `none` (the model spent nothing that day), `thin` (a separation guard fired, or the residual is under
`CURRENT_FLOORS.minUtil`, 5 pts — with the ~1-point rounding in `Σ dUtil` a
3-point day is a ±33% number, and colouring it would put a rounding artefact on
the strip in the same red as a real move; `thinReason` says which), or `rated`. `deviationPct` is against
the row's own `baselineWeightedPerPct`, so the cells and the badge judge against
one figure; without a baseline every deviation is null. Always present, and no
new disk read: it is the same interval set the row is fitted from.

`coverage` (`UsageCoverage`) is the disclosure the three unpriced kinds exist
for: `movedPct` as the denominator, `pricedPct` for the points in intervals one model
owned, then `mixedPct`, `externalPct`, `preLedgerPct`, `missingPct` and `partialPct`, which
sum to `movedPct`. The wire name is `missingPct` rather than `gapPct` — the
field should say what the bucket *means* now that `gap` no longer means all
three. Two fields are not utilization points: `recorderBreakHours` is hours,
because it is read by a person, and `startProvable` is false when
`ledgerStartMs` came back null. Unlike the rates beside them these are
**counters, not fits** — there are no nulls, a zero is a measured zero, and
`emptyRates` therefore carries a fully zeroed instance so the field is never
absent. `coverage` is computed over `[now − BASELINE_MS, ∞)`, deliberately the
**same horizon `externalSharePct` uses**: two disclosure figures on one card
that quietly spanned different windows would be a defect, not a nuance.
The buckets are an *ownership* breakdown, not a map of what reached a rate: the
separated rate also reads `mixed` and `idle` intervals, so `mixedPct` is points
*shared between models*, which the card says once beside its refusal list
(`sharedLine`) rather than listing as refused. The Coverage headline is still
`pricedPct / movedPct`; whether it should count shared points too is the
maintainer's call.

`windows` (top level of `UsageRatesResponse`) is the distinct count of usable
intervals in the current window in which any row's model spent tokens
(`distinctWindows`). Each row's `intervals` counts an interval once per model that
spent in it, so a window two models share is in both rows; the Ledger tile and the
Windows total read `windows`, not a sum of the rows.

`UsageRates.tsx` is a **ledger**, in four sheets top to bottom (§8.4 of
`.claude/DESIGN.md`). It says what the 2026-09-06 status board said; the change is that
every figure on the page is now one model's value for a column every other model also has,
which is the definition of a table. The card stack that preceded it made five comparable
rates read as five independent findings and cost a scroll to compare any two of them.

The one-table shape was rejected once before, in the 2026-09-06 mockups
(`docs/superpowers/specs/2026-09-06-token-value-layout-mockups.html`), because at 375px a
720px table scrolls the verdict column off screen first. That objection is answered rather
than overruled: under `md` (768px) each `.dt` becomes its own `overflow-x` box, so the table
scrolls sideways *inside its sheet* and the page body does not (verified: `body.scrollWidth
=== window.innerWidth` at 375px). The verdict still leaves the viewport when you scroll the
table — but the strip above it has already said how many models are drifting, and that is
the figure the phone reader came for.

1. **A figure strip** (`ratesStats`): priced, drifting, collecting, coverage, ledger.
   Counts of *models* on the left, points and windows on the right, so the strip reads left
   to right as "what the fit concluded, then what it read". `Drifting` is the only tile
   that warns. **Mix shift is not drift** and is counted under `Priced`: it says the token
   mix moved and the price did not, which is the opposite of what a drift count watches
   for. `surface-shift` is counted there too, for the same reason about the headless/interactive
   mix (bug-23).
2. **Token value per model** — Model, Verdict, Weighted, Raw, Fitted, Δ baseline, Windows,
   Share, and a bar. **Weighted leads** because it is the only mix-invariant quantity on
   the row and the one the verdict judges: raw tokens per percent are dominated by how much
   context a model's sessions replay, so leading with raw invites a cross-model price
   reading the figure cannot support. **Fitted deliberately does not lead** even though it
   reads more of the evidence — it is measured jointly across windows where several models
   ran together, has no baseline history of its own, and so has no measured dispersion to
   set a drift threshold against. A model that owns no window shows `—` under Weighted
   beside a fitted figure, which is the whole reason that column exists.

   `collecting` is a **first-class row**, not an omission. The old board folded those rows
   onto a fold line; in a table a dash is a legible cell, and a model that has
   vanished is indistinguishable from a model that was never seen. The collecting *hint*
   is still hoisted to one note under the table — it is a fact about the measurement, and
   five identical sentences read as five findings.

   **Share is of the priced points** (`pricedShare`): `utilSum` over the sum of the rows'
   own `utilSum`, so the column sums to 100% and the bars read as one breakdown with the
   `Owned share` total row underneath them (the owned points, labelled "owned outright, of N pts moved" — not all that the
   rates read, and not a claim that any rate exists yet). Not of everything that moved — that would sum to the owned share and make each
   bar answer a question the column is not asking. Null, never 0, when nothing is priced.
3. **The evidence ledger** — what each rate was fitted on, and against what. Its `Reading` cell is `ledgerReading` and its `Span` cell `spanText`; their headers
   say what each prints and why the `collecting` hint is not repeated on every row.
4. **Where the unpriced points went** (`coverageRows`, `coverageCaveat`), and then the
   **Definitions sheet** over every `RATES_GLOSSARY` entry — printed, not folded, exactly
   as on the forecast page. The ⓘ panels read the *same* strings through `figureTip`, so
   the sheet and the panel cannot drift apart.

The refusals are a **table of reasons, not a six-hue bar**. The dataviz palette validator
was run on this board's own status hues (`#55d0dd,#ffb03a,#cf6f9e,#66738c,#e0533f` against
the midnight strip) and fails them on the lightness band, the chroma floor and
adjacent-pair CVD separation — and `styles.css` forbids a new colour literal below the
token block, so a six-hue categorical encoding could not be built honestly here. Text is
where identity does not depend on hue. The measured share leads, in the strip, and each
refusal that actually cost something follows, largest first — leading with the refusals
made a startup artifact read as a fault, which is exactly what the single `gap` counter
did.

A bucket worth zero points prints nothing: a row of zeroes reads as a broken
measurement. Shares under 1% keep one decimal (`formatShareOf`), so the genuinely
tiny recorder-down bucket cannot render as `0%`. Recorder downtime is listed
whenever *either* `missingPct` or `recorderBreakHours` is non-zero, so `0% ·
recorder down 2.0 h` can appear — the correct statement, not a rounding artifact:
most breaks overlap no interval at all, so time was lost and nothing was spent in
it. With `startProvable: false` the pre-ledger row is dropped and
`coverageCaveat` leads instead, because the caveat qualifies every row rather
than adding to them.

**The external row reads the bucket, not `externalSharePct`.** The card used to
print `12% external` from `externalSharePct` beside a `59% priced` pill computed
from the buckets, and the two disagreed: `externalSharePct` divides by the
*attributable* movement (183 / 1506 = 12.15%), the coverage buckets divide by
everything that moved (183 / 1997 = 9.2%). That was a different denominator and
never a defect, but only the bucket sums with the coverage figure in the strip above
it, so the list reads `coverage.externalPct`. `externalSharePct` stays in the
response — removing an API field is a separate decision — and the page stops
reading it.

## The day strip

The card said `drift −38%` and showed two numbers; nothing on it showed the days
those numbers were measured over, so a reader could not tell a fortnight moving
from one loud afternoon. Under each model's row in the table, spanning every
column, is one square per UTC day of the horizon (`DayStrip` in
`UsageRates.tsx`) — a series is one model's shape over time, which is the one
thing on the page that is not a value every other model also has, so it is a
sub-row and not a column. `tr.wdays` is the model row that owns one; it drops
its own rule so the pair reads as one block at both measures. The strip was
chosen from three mocked variants
against the 2026-09-10 live data
(`docs/superpowers/specs/2026-09-10-token-value-day-strip-mockups.html`).

**Colour is polarity, not magnitude.** A cell is that day's separated weighted rate
against *this model's* baseline, stepped at the verdict's own ±20% band and at
±40% (`dayStep`): fewer tokens per 1% — pricier — runs `--red`, more runs
`--cyan`, within the band is a neutral grey. A cell outside the band therefore
means "this day alone would have been called drift", and the boundaries fall
exactly as `driftRow`'s do (`|dev| > 20`, so exactly 20 is within). The literal
port of the desktop app's grid — one hue, darker = more tokens — was mocked and
rejected: that grid counts *how much* was used, a magnitude, while this card asks
*which side of the baseline* a day fell on, and a magnitude ramp needs the
baseline figure in the reader's head. The two poles were run through the dataviz
validator against both the midnight and daylight surfaces (pole separation
ΔE 14.5 protan / 24.5 normal; each arm lightness-monotonic), and every fill is a
`color-mix` over a token, so the five themes hold.

**Texture carries the three "no colour" states**, as the profile grid's does:
hatched with a dashed border is `thin`, a bare cell is `none`, a dotted border is
`pre-ledger`. A `thin` day still carries its figures in the panel, with the reason
it is not coloured.

**A cell is the separated rate for that day, so a day another model shared no longer reads as this one's.** `dailyRates` runs `separatedRate` over each
UTC date clipped to the horizon, with the same shared `SeparationContext` the row's headline and baseline use, so a cell and the badge cannot disagree about
what was subtracted. The only floor is `CURRENT_FLOORS.minUtil` on the residual points (`DAY_FLOOR_PTS`, 5); the `repriced` guard runs only on days that
reach into the current window. A thin cell's reason is its `thinReason`, and `dayTip` prints it from `THIN_DAY_REASON`: `floor` keeps "under 5 pts — not
coloured"; `mixed`, `repriced` and `unpriced` say the day can't be separated from another model's spend (mostly another model's spend / another model's rate
moved / another model has no rate yet). A thin day whose residual was not positive carries no figure, only its evidence line and that reason. On
2026-11-09 the Opus 5.5 cell read **546k**, rated, at a priced-out share of 0.46 (the measured bands let a share that high through where the flat 0.34 cap would
have read `mixed`), where the pooled cell had read 378k at 17 points at 13:42 UTC and 268k earlier that day.

**No strip without a baseline** (`showsDays`). Without one every rated cell
would be the same unjudged grey, and a row of grey under a `collecting` verdict
reads as a broken chart rather than one with nothing to say yet; the evidence
ledger already says the baseline is forming. A `collecting` model keeps its
table row — it is a first-class row here, not an omission — and simply carries
no strip under it.

The rate the cells are judged against is printed on the strip's
own header (`vs baseline …`), because the table's Δ column is the row's, not the
day's. The strip mirrors three server constants under the same rule as
`BASELINE_DAY_FLOOR` — `DRIFT_BAND_PCT` (20), `DAY_FLOOR_PTS` (5),
`CURRENT_DAYS` (3) — each naming the server constant it follows, all pinned to it by
`test/guards/client-server-caps.test.ts`. The legend
prints once under the table, from those constants, and a seventh glossary entry
(`daily`) defines the strip; the ⓘ on its label reads the same string.
Every other server rule the card's copy states is mirrored and pinned the same way and interpolated where the copy says it (#532): `DOMINANCE_PCT`,
`CURRENT_MIN_WINDOWS` and `BASELINE_DAYS` from `usage-rate.ts` (the empty card's `RATES_EMPTY_TEXT` names the first two), and the boost detector's peak hours, ratio,
run lengths and `BOOST_DAYS` from `usage-boost.ts` — so no sentence types a number the server decides.

Every string the page says is a pure function in
`client/src/lib/usageRatesFormat.ts`, so the statements are testable without a
browser (`test/usage/usage-rates-format.test.ts`; `pnpm test` prints the case count). The functions return
*parts* — a figure and its sub-line, a badge label and its hint —
rather than pre-joined sentences, so a component can set one apart from the
other; the copy still lives in the lib. The 7-day floor is a
named constant there and is deliberately **not** imported from
`BASELINE_FLOORS`: the only thing crossing the FE/BE boundary in this repo is the
typed JSON in `shared/types.ts`, and a client module importing server code would
be a runtime coupling for one integer. If the server moves off 7, that constant
is what has to follow.

The floating panel is `client/src/hooks/useFloatingTip.ts`, shared with the Forecast tab's heatmap and walk chart. Why it writes the DOM directly, locks its
width, divides by `--font-scale`, pins on click and lets a pin outrank hover is in its header and in `client/src/lib/floatingTip.ts` (`tipGesture`).

⚠️ **Drift detection itself is unproven.** Every pure function is tested and the
plumbing is verified end to end against live logs, but a `drift` or `stable`
verdict needs a 17-day baseline to exist at all, and nothing shorter than weeks
of real recording can confirm it fires when it should and stays quiet when it
should not. What *is* verified is that ledger lines accumulate once a minute,
that real intervals classify to a real model, and that every empty and thin
state is honest.

It has misfired once, and the day floors ([usage-rate-fit](usage-rate-fit.md)) are the fix. On 2026-09-03, three
days into recording, `claude-opus-5` was badged `drift` at +27.8% against a
"14-day baseline" that was in fact the recorder's first 10.8 hours: 60 intervals
and 65 points cleared the 30 / 15 floors easily, because those floors counted
how much evidence the pool held and never how far apart it was spread. Measured
per day, this machine's own weighted rate varies 173k → 281k (cv ≈ 24%), so a
one-day pool on **either** side of the comparison clears the 20% band by itself.
Two residuals are stated rather than fixed: at 7 / 2 the 1σ deviation error is
19.2% against a 20% band (on the pooled ratio; the separated rate measured 17.7% (cv 22.1%, 14 rated Opus 5.5 days, 2026-11-09 ~14:25 UTC) —
*The separated rate* in [usage-rate-fit](usage-rate-fit.md#the-separated-rate--every-other-model-priced-out) has the numbers),
so a crossing by chance alone is still not rare; and the current window is 3 days wide by construction, which makes it the dominant
noise term whatever the baseline does. Widening the band is a question for more
than four days of data.

<!-- docs-sync:
  sources:
    - server/lib/usage-shape.ts
    - server/api.ts
    - server/lib/usage-rate.ts
    - client/src/lib/usageRatesFormat.ts
    - client/src/components/usage/UsageRates.tsx
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
