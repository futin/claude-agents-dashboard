# Usage limits (the account gauges)

The shell's account chip shows two progress bars — **5h** and **Week** — the same account
rate-limit utilization Claude Code's `/usage` reports: as micro-meters on the chip itself,
full size in its popover. Where that chip lives and how it is fed is
[account-header](account-header.md); everything below is where the numbers come from. Unlike everything else in the app,
these are **not on disk**: `lib/usage.ts` fetches them live from Anthropic using your
local credentials. Under each bar sits a **time strip** (`lib/usage-pace.ts` +
`client/src/lib/pace.ts`) that answers the question a bare percentage can't: *at this
pace, do I run dry before the window resets?*

## Mechanism

- **Endpoint:** `GET https://api.anthropic.com/api/oauth/usage`, headers
  `Authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`,
  `anthropic-version: 2023-06-01`. **Private/undocumented** — may change between CLI
  versions. **Always hits api.anthropic.com** — first-party account API; must NOT follow
  `ANTHROPIC_BASE_URL`/`CLAUDE_CODE_API_BASE_URL` (those aim model inference at a
  proxy/gateway — Bedrock/Vertex/Ollama/LiteLLM — with no such route; that misroute
  returned `null` bars in practice). `CLAUDE_USAGE_BASE_URL` overrides for tests only;
  the request is protocol-aware (http vs https). `test/usage/usage-cycle.test.ts` uses it to run the whole cycle (`refreshNow` / `fetchUsage`) against a
  local server, with `setUsageCycleDeps()` standing in for the keychain read, the renewal spawn and the four recorders the recording branch feeds, so no
  test touches the keychain, spawns a renewal or writes a history or ledger file.
- **Response shape:** windows are **top-level**
  (`{ five_hour:{utilization,resets_at}, seven_day:{…}, … }`), *not* wrapped in
  `rate_limits`. `mapUsage()` accepts both shapes defensively and is pure, unit-tested on
  its own (`test/usage/usage.test.ts`).
- **Token:** read from the macOS keychain
  (`security find-generic-password -s "Claude Code-credentials"`, an async `execFile` with a 5 s timeout, so a slow or prompting keychain no longer
  blocks the event loop — spec `2026-11-14-poll-path-probes-design.md` A2), falling back to
  `~/.claude/.credentials.json` (`$CLAUDE_CONFIG_DIR/.credentials.json` when that variable is set, `claudeHome()`) → `claudeAiOauth.accessToken`. Expired tokens are
  skipped. ⚠️ The first keychain read by the dashboard process triggers a macOS GUI
  prompt — approve once with **"Always Allow"**. In Docker the keychain isn't reachable;
  pass the blob in as `CLAUDE_CREDENTIALS_JSON` instead — see
  [docker](../workflows/docker.md).
- **Caching:** `getCachedUsageState()` is **synchronous** — it returns the last value and
  fires a **non-blocking** background refresh when older than 60s. So the 3s
  `/api/sessions` poll never blocks on the network, and Anthropic is hit at most
  ~once/min. First load shows no bars until the first fetch lands (next poll picks it up).
  One cycle at a time (`refreshing`), but that flight is **abandonable**: `shouldRefresh()`
  lets the next call start its own cycle once the current one is past `REFRESH_STALL_MS`
  (45s), and only the newest cycle may write the cache. Without that, a request that hangs
  without ever getting a socket — `https` can only time out a socket it *has* — latched the
  guard permanently and froze `usageStatus` (seen live: a stale `token-expired` served for
  hours against a valid token, curable only by restarting the server).
- **Wiring:** `SessionsResponse.usage?: UsageLimits | null` and the identical pair on
  `AccountResponse` (both in `shared/types.ts`); attached in `api.ts` — on the sessions
  snapshot's success *and* error branches, and on `GET /api/account` — only when
  `config.showUsage`. The chip reads the `/api/account` copy (30s); the sessions
  snapshot keeps its own because nothing else would make the 3s poll carry it.
  Still **zero npm deps** — `https` + `child_process` are Node built-ins.
- **Status:** `usageStatus`, on both bodies, says why bars are/aren't shown: `ok`,
  `token-expired` (stored token past expiresAt), `signed-out` (the credential is present
  but blank — `claude auth logout` leaves it that way), `unavailable` (any other fail-open
  cause, incl. the endpoint's own 429 rate limit). A failed fetch — non-2xx, timeout, bad body — keeps serving the last good reading as `ok` while it is
  younger than `STALE_MAX_MS` (10 min), and only past that turns `unavailable`; the token states blank at once. The client renders bars only on `ok`;
  `token-expired` and `signed-out` each swap the chip for an empty ring and put the
  remedy in the popover as visible text — `claude auth login` for the second, "it renews
  itself" for the first (no action button either way: the dashboard cannot drive an
  interactive OAuth login). See [account-header](account-header.md) §States. `unavailable` stays silent: most of what lands there
  (non-macOS host, denied keychain read, network) is not something the reader can act on.
  The mapping is `statusForToken()` in `lib/usage.ts`, and `pickTokenState()` resolves the
  three credential stores when they disagree (`ok` > `expired` > `signed-out` > `missing`;
  `expired` outranks `signed-out` so a blank blob in one store cannot suppress a token
  that renews itself in another).
- **Toggle:** `SHOW_USAGE=false` disables the feature entirely (no fetch, no keychain
  read). Default on.

### Automatic renewal (`lib/token-refresh.ts`)

A cycle that reads an **expired** token kicks off a background renewal and still returns
`token-expired` for that cycle; a later poll picks up the fresh token (the renewal zeroes
`cachedAt`, so the next poll refetches instead of serving a known-stale status for another
minute).

Two steps, cheapest first:

1. `claude auth status` — a local read, ~0.5s, costs nothing.
2. `claude -p ok --model haiku` — one cheap turn, only if step 1 did not renew.

**Success is a re-probe of the credential store, never an exit code.** `claude` exits 0 in
plenty of states that leave the token untouched — and `--bare` would exit 0 having never
read the keychain at all, so never add it here.

That rule also makes a hanging CLI harmless. Measured on macOS 2026-08-27: `claude -p`
*completed its turn* (the transcript shows the haiku reply) and then did not exit for 90s+
— identically with `--strict-mcp-config` and with `--no-session-persistence`, so it is not
MCP shutdown and no extra flag fixes it. Waiting on the **process** would therefore serve
`token-expired` for a minute after the **token** was already good, so `spawnWatching` polls
the credential store every `PROBE_POLL_MS` (2s) *while* the spawn runs and returns as soon
as it turns over, leaving the spawn to its own timeout. It races the spawn too, so a
fast, well-behaved CLI costs no extra wait.

The argv stays deliberately minimal — `-p ok --model haiku`, nothing newer. Flags that
buy nothing measurable would only add CLI-version coupling to the one path whose job is to
work when things are already broken.

`missing` and `signed-out` are deliberately not covered. No spawn conjures credentials
that were never stored, and a blanked-out one has no refresh token left to renew — both
need a login. That is also why `tokenFromCredsBlob` tests for a blank token *before* the
expiry test: `claude auth logout` zeroes `expiresAt` too, so an expiry-first read would
call a logout `expired` and spend a `claude -p` turn to learn otherwise.

**Backoff** (`shouldAutoRefresh`, pure): 5 min after the first failure, doubling, capped at
an hour. The common failure is *structural* — logged out, no `claude` on PATH under a
launchd PATH, subscription lapsed — not transient, so a fixed retry would spawn a process
a minute forever against it. `cliMissing` (ENOENT on **both** steps) disables renewal for
the process lifetime: that is the Docker case, and there is nothing to wait for.

**The turn's transcript is filtered out.** It runs in `~/.claude/dashboard-refresh` (under `$CLAUDE_CONFIG_DIR` when that variable is set), and
`scan.ts` drops any transcript whose cwd is that directory — otherwise the dashboard's own
plumbing shows up as a phantom session row.

**The turn is never held and never pushed** (#178). The child runs with `CLAUDE_DASHBOARD_REFRESH=1` (`refreshEnv()`), and
`scripts/stop-notify-hook.sh` exits on it before anything else — no reply hold, no "finished" push, where `BM_ORCH_RUN` and `CLAUDE_DASHBOARD_ONESHOT`
still push. Before the marker every renewal (about every 8h) pushed "finished — reply window open" for a session nobody started. The server backstops a hook
installed before the marker: `isRefreshSession()` recognises a transcript in the refresh cwd's project dir, and `POST /api/messages/wait` answers it
`dismissed` without holding while `POST /api/notify/event` drops it.

**Kill switch:** `USAGE_AUTO_REFRESH=false` restores the old hint-only behaviour. It is a
kill switch rather than a feature flag because renewal spawns a process and may spend one
haiku turn; it is server-side, not a per-device UI toggle, for the same reason the usage
recorder is — the renewal happens inside the server's fetch cycle whether or not anyone
has the page open.

⚠️ **Unverified:** whether step 1 alone renews an expired token. It was measured fast and
harmless, but the token was valid at the time, so there was nothing to renew — step 2
exists precisely because that is unproven. Confirming it needs a genuinely expired token.

## Pace + the time strip

**What the 5h window actually is.** It is a **fixed session window**, not a sliding one:
it anchors on the first message after an idle gap and fully resets to 0% at
`resets_at`. Spend does *not* age out token-by-token. Verified empirically on
2026-08-24: `resets_at` stayed at 23:50:00Z across fetches while utilization climbed
32 → 35 → 51, and 23:50 − 5h = 18:50 is exactly when transcripts show the first message
after a 1.5h idle gap. A sliding window would have pushed `resets_at` forward on every
fetch. The richer `limits[]` array in the same payload names this window `kind: "session"`.
This matters because the natural reading of "5h limit" — that you get a fraction back
each hour — is wrong, and the strip exists to make the real shape visible.

- **Sampling:** `lib/usage-pace.ts` keeps a RAM-only ring of `{t, utilization}` per window
  (cap 720 ≈ half a day at one sample/min), appended by `refreshNow()` on each successful
  fetch. No persistence — after a restart the pace fields are null for a few minutes.
- **Slope:** `computePace` is pure: least-recent → most-recent over a lookback window
  (5h: 30 min lookback / 5 min min-span; weekly: 6h / 30 min, since the weekly number
  moves in ~1% integer steps). Under the min span → `null`, and the header renders
  exactly as it did before. A non-positive slope reports `ratePerHour: 0` and no projection.
- **Window rolls** are handled twice over: `prunedSamples` drops anything older than the
  anchor (`resetsAt − window length`), and any utilization *drop* clears the history —
  otherwise a pre-reset 90% would poison the post-reset slope.
- **Contract:** `RateLimit` gained optional `ratePerHour` and `projectedExhaustAt`
  (both `number | null` / `string | null`). Optional on purpose — every consumer must
  survive their absence.
- **The strip** (`client/src/lib/pace.ts`, pure + unit-tested): a second thin track under
  the token bar whose axis is the window's *clock* — elapsed fill, a cyan `now` tick, and
  a red tick where the current pace projects 100%. Verdict on the right: `wall 1:37am ▮
  reset 1:50am` (red) when the projection lands before the reset, `lasts → 1:50am` (green)
  otherwise. The title attribute states the mechanics in words: window start, "fully
  resets to 0%", current burn.
- **`User-Agent`:** `requestHeaders()` sends `claude-code/…`. Without a claude-code UA the
  endpoint routes to an aggressively rate-limited bucket and answers persistent 429s
  ([anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930)).

⚠️ **Unproven:** the *weekly* window's length is assumed to be exactly 7 days
(`SEVEN_DAY_MS`), which is what its elapsed fill is drawn against. Anthropic doesn't
document the weekly reset mechanism and community reports conflict (some observed
72-hour intervals). The weekly **verdict** doesn't depend on this — it only compares
`projectedExhaustAt` to `resetsAt` — but the weekly strip's *position* would be wrong if
the window isn't 7 days. The 5h window is the verified one.

**Those conflicting reports now have a first-hand observation on this account.**
2026-09-06, user-reported: Anthropic reset the weekly counter **twice inside one nominal
week** — Tuesday 2026-09-01 from ~50% to 0, and Friday 2026-09-04 from ~85% to 0 — and the
account consumed **over 200%** of a nominal week's allowance as a result. The live window
at 2026-09-06T09:03Z stood at 44% with a published `resetsAt` of
`2026-09-07T07:59:59.840279+00:00`, a Monday. Read as boundaries at 07:59:59Z on 09-01 /
09-04 / 09-07 that is a **72-hour** cadence, exactly what the community reports claim. The
window does **not slide** — the stamp was not `now + 7 d` — it steps, just not always on
the cadence its name implies. `scripts/probe-usage-split.ts --weekly` prints every
boundary the record saw and the gap between them, which is how to settle this from
recorded data rather than by report.

A third dependency on the assumption was **considered and deliberately not added**: the
weekly token rate below reads only the *stamp*, never a length. See *The weekly window:
what a point of the week costs*.

A **second** thing now depends on that assumption: the duty-cycle walk's horizon. It steps
from now to `resetsAt`, so if the weekly window is not 7 days the walk covers the wrong
span — too few hours (an over-pessimistic projection) or too many (an over-optimistic
one). It is also why the walk must tolerate a span of up to 168h slicing into **169**
entries, and why nothing may assume 168.

## Duty-cycle forecasting (the weekly window)

The strip above extrapolates one burn rate across every remaining hour. That is wrong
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
monotonic (see the ⚠️ below), and it sweeps 0 → ~50% in five hours where the weekly crawls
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
  when set, replaces the repo root for both and for the ledger below (the Docker image sets it — `/app` there is thrown away on a recreate); an explicit `dir` argument, the test seam, still wins.
- Recording is **opt-in, default off** (`recordUsageHistory`, see
  [settings](./settings.md)). Switching it on makes the server call Anthropic about once a
  minute for as long as the process lives, with nobody necessarily watching — that should
  be a choice, not a surprise. The timer exists because sampling is otherwise
  request-driven: `getCachedUsageState` is only called by the `/api/sessions` handler, so
  with no browser open the recorded history would describe when the dashboard was
  *watched* rather than when work happened. It re-reads the setting on every tick, is
  `unref()`'d, and forces the refresh rather than going through the 60s cache TTL (at the
  same 60s the two alternate, and the recorder measured out at ~120s).
- Each recorder fetch, failed ones included, also goes to the 5-hour limit alert detector (`onUsageReading`, `lib/usage-alerts.ts`), whose one-window
  claim lives in `~/.claude/dashboard/usage-alerts.json` — machine-wide, unlike the two files above. Recording off means no alerts. See
  [push-notify](push-notify.md#the-usage-events-usage-limit-and-usage-reset).

### The inspector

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
  cannot pay for. Four things are load-bearing:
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
    which precondition failed — `recording-off`, `no-rate` (the RAM-only pace ring reads 0
    when idle, so this fires within minutes of going quiet), or `no-window` — and is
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
    out.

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
  the crossing tile warns whenever there is a crossing at all. Marking the measured figure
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

### The history view

Usage → **History** (`client/src/components/usage/UsageHistory.tsx`) answers "how full was the week last Tuesday": the weekly windows, each filled day by day, over the last 7d / 30d / 90d (persisted per device as `usage.historyDays`, default 7d — see [view-persistence](view-persistence.md)), read back from `.usage-history.jsonl`.

- **Endpoint.** `GET /api/usage/history?days=N` (`server/api.ts` `serveUsageHistory`; read-only, unpolled, no token). `days` is accepted only as digits, clamped
  to `[1, 365]`, and is 7 otherwise. The body is `UsageHistoryResponse` in `shared/types.ts`: downsampled utilization with ms-epoch times, never paths or token
  counts. A throw still answers 200 with empty series, one gap over the range and `error: true` — the same fail-open posture as `/api/usage/rates`.
  That body is `emptyHistory(days, since, now, true)` (`lib/usage-shape.ts`), and `usableHistory` (`client/src/lib/usageBody.ts`) refuses it, so the view
  shows only "The usage history could not be read." — never "Usage recording is off" beside it (#640).
- **Served with recording off.** Switching `recordUsageHistory` off stops new samples; it does not hide the past. The body carries `recording`, and the view
  says "Recording is off — the history ends at …" rather than going blank — the latest reading across the five-hour **and** weekly windows, so a range
  holding weekly readings only still gets the note (`recordingNotice`, `client/src/lib/usageHistory.ts`, #680). (`/api/usage/rates` does go empty with recording off, because its fit also needs the
  ledger; this view needs only the log.)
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

## Token value per model (the exchange rate, and its drift)

The bars say a percent was spent. Nothing said what a percent *is* — and the
planning question behind this feature is exactly that: "if 1% of Opus is ~900k
tokens for two weeks and suddenly becomes ~1.5M in week 3, I want to see it."
Anthropic never publishes the window budget, so the rate has to be **measured**,
and both halves are already on this machine: `.usage-history.jsonl` prices each
minute in percent, and the transcripts weigh it in tokens.

Design record: `docs/superpowers/specs/2026-08-28-model-token-rates-design.md`.

### No dollars, only ratios

API pricing survives here as **ratios between token types** and nothing else:
`in 1 · out 5 · cache-write 2.0 · cache-read 0.1` (`TYPE_WEIGHTS`). Per-model
base-price differences are exactly what the fitted per-model rate absorbs, so
carrying absolute prices would double-count them and put a currency in a
product that shows none.

Checked **2026-09-02** against
[the pricing page](https://platform.claude.com/docs/en/about-claude/pricing).
Two of those four numbers are not what a reader would assume:

- **Cache-write is the 1-hour tier (2.0x), not the 5-minute one (1.25x).** Both
  tiers exist; the ledger stores only the flat `cache_creation_input_tokens` and
  cannot tell them apart per line. Which one applies is therefore a measured
  fact about this machine, not a choice: over 7 days of transcripts, **99.96%**
  of cache-write tokens carried `cache_creation.ephemeral_1h_input_tokens`
  (100.00% for every model except `claude-opus-5` at 99.95%).
- **Cache-read is 0.1x for every model in play *except* Fable 5.1 and Mythos
  5.1, which price it at 0.025x** — a 4x difference the page states explicitly.
  That one exception is why the weights are no longer a single uniform set:
  `MODEL_TYPE_WEIGHT_OVERRIDES` in `usage-ledger.ts` carries per-model
  departures keyed by model-id **prefix**, matched longest-first so a dated
  snapshot id resolves to its own family and a shorter entry cannot swallow a
  longer one. `weightedTokens(tok, model)` applies them; called without a model
  it falls back to the uniform set, which is the unknown-model fallback and not
  a default any caller with an id in scope should take.

`in: 1` and `out: 5` were confirmed unchanged — every current model prices
output at exactly 5x its input.

**`pnpm check:weights` re-checks the part that can rot.** It re-reads the
transcripts, prints the 1h share and the blended cache-write multiplier per
model, and **exits 1** when any model with ≥ 1M cache-write tokens in the window
lands more than 0.05 away from the configured `cc`. It also warns for a model id
outside `CHECKED_MODEL_PREFIXES` — one whose ratios nobody has priced, being
weighted with the uniform set on assumption. The list price itself still has to
be re-read by a human; what the command removes is the need to re-derive the
*tier*.

**`pnpm check:ledger` audits the recorder the same way**, and `pnpm audit:rates -- surfaces` is the first thing to run when the badge says `drift`: both are
`scripts/rates-audit.ts`, which rebuilds the ledger from the transcripts on the real ledger's own tick boundaries — `ledger` exits 1 when a (day, model) with ≥ 5M
weighted on disk was recorded outside ±5%, `surfaces` splits each window's rate by the session surface that spent it, beside the card's own `driftRow`.
`gap` asks why a headless token spends more window than an interactive one: it stratifies the full baseline range by five on-disk covariates and gives each
one's share of the gap (`--root` repeats, so another machine's transcripts can join).

**Drift is judged on the weighted rate only, and the card leads with it.**
Weighted tokens per percent are invariant to the token-*type* mix — thinking
tokens are output tokens, so raising effort from `high` to `xhigh` raises token
consumption and output share together, and the weights absorb that. That is
why the headline figure, its baseline and the deviation chip are all the
weighted rate. **It is not invariant to which session spent the tokens**
(bug-23): on 2026-09-09 opus measured ~462k weighted/1% interactive against
~260k headless (`claude -p`) with identical token composition, and inside one
baseline window `high` (71% headless) ran at 299k while `xhigh` (79%
interactive) ran at 491k — effort was a proxy for surface. A fortnight that
moved from mostly-interactive to mostly-headless read **−21.9%, `drift`**
pooled while each surface moved −1.6% and −4.1%. So the verdict is judged on
the **mix-adjusted** deviation whenever there is one (`mixAdjustedDeviation`):
the current window's points against what the same tokens would have cost at
each surface's own baseline rate. A headline move past ±20% that the adjusted
figure does not confirm is **`surface-shift`**, never drift; an adjusted move
past ±20% the headline hides behind a move to the pricier surface *is* drift. The
adjusted figure is null — and the headline verdict stands, as before — until the
intervals that have a surface *and* that surface's baseline (the full baseline
floors, per stratum) carry ≥ 80% (`SURFACE_COVERAGE_MIN`) of the current
window's points: for the first two weeks after surfaces began to be recorded
the guard is simply not there. The row shows the
two surfaces' current rates under the model name (`interactive 455k · headless
249k`) and the adjusted figure under the headline chip, because a rate
over two goods priced ~1.8× apart is only readable with the two shown apart.

**Both strata are on the separated basis** (*The separated rate* under the fitter, below), with no owned-basis fallback. A model's surface in an interval is the
one holding ≥ 90% (`DOMINANCE`) of **that model's own** weighted tokens there — the ledger's per-model surface counts, `sur[model]`, which `joinIntervals`
reads into `modelSurfaces` — so a model has a surface in a `mixed` interval too, not only where it owns the tick. Each stratum is `separatedRate` with
`surface` set: M's tokens in that stratum against that stratum's residual points. An interval where M spent nothing still carries points that cancel carry-over,
so it joins every stratum at a share — M's stratum tokens over M's stratified tokens in the span — and the strata sum back to the span. An interval where M
spent but no surface reaches `DOMINANCE` stays in the span total and in no stratum. A current stratum that is `mixed`, `repriced` or `unpriced` drops out of
`mixAdjustedDeviation` and its points leave the coverage, so the adjusted figure goes null once coverage drops under `SURFACE_COVERAGE_MIN`; a stratum
merely under its floors still counts. `surfaceRates` publishes the same
per-stratum figures, so the breakdown under the model name and the adjustment the verdict uses are one set of numbers.
Why a headless token costs more window is not on disk: see *The headless gap is not on disk* below. The raw "1% ≈ N tokens" figure is a courtesy translation at the
model's recent mix, kept as its own labelled tile (`RAW TOKENS`) beside the
headline one, and omitted entirely when there is no raw rate; when raw moves and
weighted did not, the card says **mix shift**, never drift.

**Nor is a rate invariant to the other models that ran beside it — so every 5-hour figure prices them out.** The headline, its baseline, the deviation, the
surface strata and the day strip are all the **separated rate**: this model's weighted tokens against the points left once every other model's spend in the
same span is priced out at that model's own joint-fit rate. Until 2026-11-09 they were the pooled ratio over the intervals one model owned, and on that day
the card read Opus 5.5 at 268k per 1% (later 326k) against its ordinary ~470–650k: Fable 5.1 ran beside it as a reviewer, and Fable's points — mostly
carried across the whole-percent tick into intervals Opus happened to own — were booked to Opus. Opus had not got pricier; Fable had been used more. The
estimator, its four guards and why a span can read `thin` are under *The separated rate* in the fitter section below. Design record:
`docs/superpowers/specs/2026-11-09-usage-rate-model-separation-design.md`.

**No rate here is comparable across models.** Each is fitted from this machine's
own usage against a single ratio, so a model that fires more requests per token
carries that per-request window cost inside its token rate — the measured
opus:fable ratio of ~4.2x is that term plus whatever else, not a repricing
(`task-10` splits it out server-side). The card's subtitle says so in as many
words; leading with raw made the number read as a price list, which is `bug-13`.

**The ~4.2x is not a miss against a target.** The API list-price ratio between
fable-5 and opus-5 is exactly **2.00x** as of 2026-09-02 — on input, output,
both cache-write tiers and cache reads alike — but the 5-hour limit's own
per-model weighting is **not published anywhere**, so 2.00x was never something
the fit was obliged to reproduce. See *What the weights are, and are not* below.

#### The headless gap is not on disk

Measured 2026-09-23 on the Mac by `pnpm audit:rates -- gap --dir <main checkout>`. It covered this machine's `~/.claude/projects` only, over the 17-day
baseline range, with nested subagent transcripts included. On opus-5, interactive bins (`claude-desktop`, 105 bins) ran at **441k** weighted/1% and headless
bins (`sdk-cli`, 95 bins) at **296k**. That is a **1.49x** gap, under the ~1.8x of 2026-09-09 but still over the 1.3x line below which it would be an artefact.
opus-5-5 had too few interactive bins (under Σutil 3) for a verdict.

No on-disk covariate explains the gap. Each covariate's share prices headless tokens at the interactive rate of their own level. The shares were: nested-subagent
share 0.02, utilization band 0.01, API errors 0.00 and concurrency 0.00. Permission mode could not be computed at all. An orchestrator's
`claude -p --permission-mode auto` writes no `permissionMode` line, so most headless bins have no mode, and that level has no interactive counterpart. The
verdict is `not on disk (best: nestedShare 0.02)`.

**Every per-machine rate is a lower bound.** The window is account-wide, so spend from another machine or from claude.ai chat raises utilization with no local
transcript. Here `external` intervals were 1.7–4.8% of Σutil per period, and they sat near 8.6% of interactive bins and 7.4% of headless ones. That asymmetry is
too small to explain the gap. Foreign spend inside a priced bin still cannot be split out on one machine. What is left is spend that no transcript records:
auto-mode classifier requests and SDK retries. Only counting requests can test those, and that spends window, so it is an idea for a human to schedule
(#157).

### What the weights are, and are not

`TYPE_WEIGHTS` is an **API list-price proxy for an unknown weighting**. That
sentence is the whole of what this repo can honestly claim, and it settles the
questions `idea-17` opened:

- **Is the 5-hour window's per-model weighting published anywhere?** No. Neither
  the pricing page nor the models overview mentions subscription usage limits at
  all — they document API billing, which is a different mechanism. Fitting it
  from this machine's own logs is the only available source, so the fitted
  per-model rates are not a *check* on a published number; they are the
  measurement.
- **Is a measured 4.20 a defect or the answer?** With no published weighting to
  miss, it is the answer until something else explains it. Two candidate
  explanations have since been closed with numbers: a per-request term
  (`task-10`) and mis-set type weights (this doc, above). What would still
  distinguish a defect from a finding is a controlled single-model burn — one
  model, one window, nothing else running.
- **Do cache reads count toward the limit at the 0.1 ratio they are billed at?**
  Unknown, and unknowable from here for the same reason. 0.1 is the *billing*
  ratio, confirmed for opus-5, fable-5, sonnet-5 and haiku-4.5 — and 0.025 for
  Fable/Mythos 5.1. This is the single biggest lever on every number the Usage
  tab prints (97.2% of opus's raw tokens on live logs are cache reads), which
  is exactly why the constant is now sourced and dated rather than assumed.
  `bug-13`'s sensitivity sweep of that weight up to 1.0 was exploring a value no
  price list supports.
- **Should `TYPE_WEIGHTS` become a setting?** No. It is a published fact with a
  source and a date, not a preference — a knob would let an unchecked value
  silently override a checked one, and the resulting rates would carry no
  provenance at all. The mechanism a repricing needs is `pnpm check:weights`:
  re-verify the fact and edit the constant, rather than making it editable.

What is **not** claimed anywhere: that the 5-hour window charges cache writes at
2x, cache reads at 0.1x, or output at 5x *at all*. Those are API list prices
standing in for a weighting nobody outside Anthropic has seen. This makes the
proxy correct and traceable; it does not make it verified.

### The ledger (`lib/usage-ledger.ts`)

One line per tick to `.usage-ledger.jsonl` (repo root, or `DASHBOARD_STATE_DIR` when set; gitignored, sibling of
the history log), written from the same fetch-success path that calls
`recordTick`, so a ledger line and a history sample describe the same instant.
Each tick reads only the bytes appended to each transcript since the last one
(a RAM map of per-file offsets over `listUsageTranscriptsInSlices`, the sliced form of `listUsageTranscripts`), sums `message.usage`
per model, and appends `{t, prevT, tok, req, sur}` — `tok` weighed in tokens, `req`
counted in requests, `sur` the same tokens split by the session surface that spent them.

Fourteen things are deliberate:

- **`prevT` is carried explicitly.** It is what makes a recording gap visible;
  a bare `t` could never show that two lines do not abut, and the fitter would
  bridge downtime silently.
- **A line is written every tick, even an empty one.** `tok: {}` is a *measured
  zero* — nothing was spent here this minute — and that is what separates "no
  local tokens" (another device burned the window) from "not recording".
- **Offsets only advance to a line boundary.** A transcript being written while
  we read it ends mid-line; re-reading that fragment next tick is the only way
  it is ever seen whole. A file shorter than its offset was rotated, so its
  cursor restarts at 0 and the window rule drops what it already covered.
- **Subagent turns are counted**, unlike in `analyze.ts` — which reports them
  separately as `subagentTotals` so a session's main-agent totals don't double
  against `bySubagent`. This ledger asks what the *account* spent, and a subagent
  turn spends like any other. Reaching them is why the ledger reads
  `listUsageTranscriptsInSlices` rather than `listTranscripts`: the CLI writes each
  subagent to `<projectDir>/<sessionId>/subagents/agent-*.jsonl` and does **not**
  replay those turns into the parent transcript, so the top-level enumeration —
  the one every session-shaped consumer needs, since a subagent file must never
  become a session row — cannot see them. Turn ids are remembered per file (a
  bounded ring) because the records of one turn share a `message.id` and each
  carries a copy of the same usage block.
- **The first tick after start writes nothing**, and switching recording off
  drops the offsets so switching it back on reseeds the same way. One lost
  minute, rather than a backlog dumped into a single interval.
- **Seeding stats, it never reads.** Each offset starts at the transcript's current size, so a restart costs one `stat` per file. Reading to the end
  instead — which the seeding tick then discarded — blocked the event loop for ~4.5 min on every `tsx watch` restart (2026-10-15: 4,158 transcripts,
  2.7 GB). A file caught mid-line loses only that record, which predates the seed. The first window opens when the sliced walk ends, not when the tick
  started: a file stat-ed mid-walk holds bytes written after the tick began, and a window opened earlier would claim spend no cursor reads (#790).
- **A file first seen after the seed is read from at most its last 8 MiB** (`NEW_FILE_READ_CAP`, eight `FOLD_CHUNK_BYTES`). A transcript that big on
  arrival is a fork or a restore, whose old records `sumWindow` drops anyway; a real new session writes far less in its first minute. The start lands
  mid-line, and that fragment fails to parse like any junk line.
- **The listing reads each directory only when it changed.** `listUsageTranscripts` takes one pass per project dir through `dir-cache.ts`, whose held entry
  lists give both the top-level files and the session dirs, and lists each `<session>/subagents/` the same way; every file is still stat-ed. Warm median on
  this machine 170 ms → 44 ms (2026-11-24, macOS: 367 project dirs, 3,480 top-level transcripts, 464 `subagents/` dirs, 4,588 subagent files) — the old walk
  listed every project dir twice and every agent dir on every tick.
- **Every transcript is still stat-ed once a minute, and that stays.** The tick runs from the usage timer (`startUsageRecording`), never from a request,
  and its stat walk over every top-level and subagent transcript is its one corpus-sized cost: 39.1 ms warm for 8,198 files (2026-11-27, macOS). The stats
  cannot be skipped for the directory-mtime reason in [sessions.md](sessions.md) ("Directory mtime cannot replace the per-file stat": an append never
  moves a dir's mtime, and any old transcript can be resumed). Spreading them does not cut the work (#587), but it does stop the walk holding the loop:
  since #790 the tick walks through `listUsageTranscriptsInSlices`, which yields between project dirs and between stats, and `collectEvents` yields after
  each file it reads (~9,600 files on 2026-12-07). Every file is still stat-ed every tick — no tiers.
  Nor can the tick read the sessions' held listing, whose tiers save the poll most of its stats (#662): that listing may be 3 s old, and it sees an
  append to a transcript idle over 7 days up to 30 s late. `sumWindow` drops an event at or before `prevT`, so a record a lagged listing hides past a
  tick is never counted late — it is lost. A tick's own walk, after `nowMs`, is what makes every record at or before `nowMs` reach its own window.
- **One tick at a time.** `recordLedgerTick` is async now, and a call while a tick is still walking resolves at once and does nothing: that minute's
  bytes are read by the next tick, inside its window, so at worst one line spans two minutes, which its `prevT` records. A `resetLedgerRecorder`
  (a recording toggle) during a walk wins: the overtaken tick sees the bumped generation after its next await and writes no cursor, `pending` or line.
- **A transcript gone from the listing loses its cursor** on the same tick: `collectEvents` already holds the listing, so the prune costs no walk, and
  the cursor map no longer grows with every session the server has ever seen.
- **A record stamped after its tick is carried, not dropped.** `nowMs` is taken before the walk, so a record Claude Code appends while the walk runs
  is read with a timestamp past the tick, and the cursor has already moved past it. `pending` holds those events for the next tick, whose window
  covers them; a clock-backwards tick, which writes no line, keeps all its reads there too. Anything more than `PENDING_HORIZON_MS` (1 h) past the
  tick is a skewed clock rather than a late write, and is dropped so it cannot ride forever. Stamping `nowMs` after the walk would not fix it: a
  record written between the walk and the stamp is lost the same way.
- **`req` is a parallel map, and absent is not zero.** One assistant message is
  one request, so the count is free — it is what `sumWindow` already discards
  after summing. It lives beside `tok` rather than as a fifth key inside it
  because it is not a token type: `weightedTokens` and `scaleCounts` must never
  see it, and per-model absence has to survive a parse that coerces every
  missing token *type* to 0. So `parseLedgerLine` deliberately does **not** run
  it through `num()`: a count that coerced to 0 would claim a measured zero on
  every line written before counts existed. Absent means *not recorded*, `{}`
  on a line with spend means recorded and nothing attributable, and a junk or
  negative count drops that model's key rather than the line.
- **`sur` is a parallel map too, and it keeps the raw `entrypoint`** (bug-23). `model → entrypoint → counts`, from the `entrypoint` every assistant record
  carries (`sdk-cli`, `claude-desktop`, `cli`, …). A model's surfaces need not sum to its `tok`: a record with no `entrypoint` is counted in `tok` and in no
  surface, so the shortfall reads as unattributed rather than as a third surface. Absent on every line written before 2026-09-23, and absent stays absent
  exactly as for `req`. The raw value is recorded and the headless/interactive class is applied at read time (`rateSurface` in `usage-rate.ts`), so the
  classification can change without the record being wrong. The class is the **billing label**, not session ownership: only `sdk-cli` is headless, and
  `claude-agents-dashboard` (a dashboard spawn under `SPAWN_OWN_ENTRYPOINT`) is interactive although `sessionSurface` calls it `dashboard`, because
  anthropics/claude-code#97074 measures a tool's own label at the interactive rate. `pnpm audit:rates -- gap` sides bins the same way.

#### Every measured number in this document predates the nested-transcript fix

Until 2026-09-09 the ledger enumerated top-level transcripts only, so every tick
written before then undercounts the account's real spend by whatever share of it
ran in subagents (measured at 22–35% per day across 09-05..09-08, and up to 66%
of opus tokens on the noisiest day). Ticks written from the fix onward include
nested subagent transcripts.

So the figures quoted here — the ~4.2x opus:fable weighted ratio, the
`EXTERNAL_WEIGHTED_MAX` derivation, the 09-06 boost probe, and every published
rate level — are **biased low, not re-measured**. They stand as the record of
what was measurable when they were taken. Re-derive each one from ledger data
recorded after the fix; the old ledger cannot be repaired in place, because the
subagent tokens it never read are not recoverable per-tick. A rebuild from disk
puts the size of the miss at roughly +38% on the pooled opus-5 rate.

### The fitter (`lib/usage-rate.ts`, pure)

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
`externalShare` fails closed (it names what it skips), but `usableForSplit`
fails *open* — it returns `kind !== 'gap' && kind !== 'external'`, so a kind
merely added beside `gap` would have walked straight into the two-term fit
carrying tokens that are missing by construction.

Every interval also carries `req` (requests per model) and `reqUsable`.
`reqUsable` is false when **any** contributing ledger line recorded no count
for a model it recorded spend for — one unrecorded line poisons the whole
interval's count, because a partial count fitted as if it were whole
understates the per-request term by an unknown amount. Token totals are
untouched either way, so an interval can be count-unusable and still fit the
pooled ratio exactly as it always did. A line with no `req` **and** no spend
poisons nothing: an event with no tokens is never recorded, so zero tokens is
zero requests.

#### The coverage breakdown — two measures, and why they are two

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

**The start of recording is the ledger's first line's `prevT`, guarded by file
size.** The first line covers `(prevT, t]`, so `prevT` is the instant before
which nothing was ever recorded — but only if no earlier line was ever trimmed
away. `rotateLedgerIfNeeded` trims to `floor(MAX_LEDGER_BYTES / 2)` and the file
then grows back toward the maximum, so a file *under* `LEDGER_UNROTATED_MAX_BYTES`
(exactly half the maximum, and asserted equal to it) has provably never
rotated. At or above it `ledgerStartMs` returns `null` and refuses to guess: the
`pre-ledger` kind then collapses into `gap`, the payload says
`startProvable: false`, and the card states outright that the start is unknown
rather than reporting downtime that never happened. An explicit start *marker*
line was rejected — it would be unparseable to every existing reader and would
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

#### The separated rate — every other model priced out

**Dominance, not decomposition — for ownership.** With a handful of models and one equation per interval, a least-squares split of *one* interval is
under-determined exactly when it matters (two models always used together), and a wrong split is indistinguishable from drift. So no interval is split.
`DOMINANCE` still names an interval's owner, and ownership still feeds `poolRate` / `rateFor` — Σ tokens / Σ dUtil over the intervals one model owns. That
pooled ratio now serves only the weekly figures (`ModelWeeklyRate`, over `joinWeeklyIntervals`), the off-peak boost detector (`lib/usage-boost.ts`) and
`scripts/probe-usage-split.ts`. **No 5-hour figure on the card reads it.**

**`mixed` is discarded by no 5-hour figure.** Both joint fits below and the separated rate read it; that is where the information about telling two models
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
  `separationBands` — the same key, backed by `bootstrapBandsAsync`, which draws in the same seeded order as `bootstrapBands` and yields to the event loop after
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

### The two-term fit: tokens and requests, separated

The pooled ratio above is only a *price* if the 5-hour counter is charged purely
per token. It is not. Anything charged per request lands in the `dUtil`
denominator with no tokens beside it, so a single ratio has nowhere to put it
and hands all of it to the token term. Measured on live logs (2026-09-01), the
opus:fable cost per weighted token came out at 4.2-4.4x from two estimators with
different selection biases, where the API list-price ratio is 2.00x — `bug-13`
eliminated weighting, sample size and the `DOMINANCE` filter as explanations,
which left a missing term. The list price is a *reference point* for that gap,
not a target the fit is failing to hit: the limit's own weighting is unpublished
(below).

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
  someone else's turns). `mixed` is in, per above. **`idle` is in**, and that is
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
`pnpm probe:usage-split -- --reconstruct --days 3` (`--dir` now names a state dir; it defaults to `dashboardStateDir()`) — it replays the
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
per transcript from a byte cursor, and measured on the real transcripts 263 of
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

### The one-term joint fit: a rate for every model, mixed windows included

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
publishes — now the separated rate. `bug-13`'s limit — this card must not claim cross-model comparability — applies to the fitted rate exactly as it does to
the separated one. Regularising toward the clean-interval rate was also considered and rejected: this file answers ill-conditioning by refusing, and a prior
would make the fitted number partly an echo of the rate it exists to check independently.

### The weekly window: what a point of the *week* costs

The 5-hour rate is not the number that constrains a week of work. Until
`task-21` there was nothing to fit a weekly one from: `.usage-history.jsonl`
carried `{t, utilization, resetsAt}` for the **5-hour** window only, because
that window is the sensor the duty-cycle profile learns from, and `usage.ts`
dropped `limits.sevenDay` on the floor. Widening the record — not the fitting —
was the prerequisite.

**One log, one optional field.** `UsageSample` gained an optional
`week?: { utilization, resetsAt }`, written on the same line by the same
recorder. A second file would need a second rotation policy, a second write path
and a join by time between two files written on different grids. The field is
**optional, not nullable**: a line that lacks it is legitimately weekly-less
rather than corrupt, so its absence *is* the version marker and no `v:` key is
needed. A window the endpoint did not report is omitted for the same reason — it
is not a window at 0%.

`shouldWrite` now fires on either axis: a weekly utilization move past the same
0.01 epsilon, **or** a weekly window change. Without the first, a weekly tick
during a 5-hour-flat stretch is only captured at the 15-minute heartbeat and the
interval it lands in is scoped to whatever that heartbeat bracketed; without the
second, a weekly reset lands up to 15 minutes late. In practice this adds almost
no lines. `rotateIfNeeded` is the trap the round trip is pinned against: it
rewrites the file as `readRecentSamples(...).map(JSON.stringify)`, so anything
`parseSample` drops is destroyed at the next rotation, silently and for good.

**Profile learning stays 5-hour-only.** `classifyInterval`, `provableIdleSpan`,
`accumulate`, `foldBucket` and the classifier ring must never read `week`.

#### Tick-to-tick pairing, and the 6.5×–10.4× error it avoids

`joinWeeklyIntervals` pairs **tick to tick**, not sample to sample, and that is
the whole reason it exists rather than reusing `joinIntervals`. The log writes a
line whenever the *5-hour* counter moves — about one per 7 minutes overall, one
per ~3 minutes during active work — so several lines land between two weekly
ticks. Pairing consecutive samples hands almost every tick's tokens to intervals
with `dUtil = 0`, which classify `idle` and are excluded from the pool, leaving
the ticking interval holding a fraction of them.

**Measured, not argued.** Replaying this machine's real logs with a synthetic
weekly series at K = 8 / 10 / 14 five-hour points per weekly point, consecutive
pairing yields 0.265 / 0.241 / 0.296 M weighted per point where tick-to-tick
over identical input yields 1.726 / 2.153 / 3.092 M — the published rate reads
**6.5× to 10.4× too low**. Tick-to-tick recovers 235–240 M of the span's
weighted tokens; consecutive pairing captures 22–37 M.

**No evidence floor can catch this.** Both pairings produce the *same* number of
owned intervals (139 vs 139 at K = 8, 76 vs 73 at K = 14) and the same
cumulative points; only the token numerator differs. Every counter the card
shows as evidence would look healthy while the rate was an order of magnitude
wrong — which is why this is a pairing rule and not a threshold.

The walk's other three rules:

| situation | what happens | why |
|---|---|---|
| sample with no `week` | skipped entirely | it carries no weekly reading, so it can neither open, close nor split a run |
| weekly window change (`sameWindow` false) | run closes, nothing emitted | utilization is cumulative only *within* one window |
| weekly utilization **drop** | run closes, nothing emitted | the mid-window reset, below. Discarded, never clamped: a clamped interval contributes tokens with no price, and a negative `dUtil` poisons the pooled sum |
| trailing run with no tick yet | not emitted | censoring, not bias — one interval at the end of the window |

The drop rule is not defensive coding. This account saw the weekly counter
zeroed **twice inside one nominal week** — 2026-09-01 from ~50% and 2026-09-04
from ~85% — and consumed over 200% of a nominal week's allowance as a result. If
Anthropic republishes `resetsAt` with the reset, `sameWindow` catches it; if it
zeroes the counter and leaves the stamp alone, only the drop rule does.

#### The weekly constants, and what is still provisional

- **`EXTERNAL_WEIGHTED_MAX_WEEKLY = 45_000`** — `classify` takes the threshold
  as a parameter defaulted to the 5-hour `EXTERNAL_WEIGHTED_MAX`, so
  `joinIntervals` is behaviourally untouched. 45 000 holds the proportion the
  5-hour constant already has: 5 000 is 2.6% of this machine's measured 0.192 M
  weighted per 5-hour point, and 2.6% of 1.78 M is ~46 000. Derived from the
  **lower** end of the bracket on purpose — too high a threshold discards real
  intervals as another device's spend, and weekly points are scarce.
- **`WEEKLY_FLOORS = { minIntervals: 10, minUtil: 10, minDays: 2 }`** — a copy
  of `CURRENT_FLOORS` with one change, `minUtil` 5 → 10. Quantization is *not*
  what forces it: over one window instance the ~1-point rounding in `Σ dUtil`
  telescopes to `u_end − u_start`, a total error of ≤ 1 point however many
  intervals it spans. 10 points bounds that at ≤ 10% and is ~18–28 M weighted
  tokens — a measurement rather than a rounding artefact. `minDays` stays 2 and
  must never exceed the fit window's span in days.
- **The fit window is `currentRange` — the same 3 days the 5-hour column
  reports.** No new window constant. This card refuses to put two figures
  spanning different windows side by side, and 3 days carries ample weekly
  evidence: 40–85 points on recent use, and ~42 even at the ~14 points/day a
  7-day window capped at 100% allows.
- `explainRates` / `fitRates` take the floors as an optional trailing parameter
  defaulted to `CURRENT_FLOORS`; the weekly fit passes `WEEKLY_FLOORS`.

**The measured bracket, 2026-09-06 — provisional.** Only the two window
instances fully covered by the ledger are priced:

| window instance | span | weekly pts | weighted tokens | weighted / weekly pt | ratio to a 5h point |
|---|---|---|---|---|---|
| Tue 09-01 08:00Z → Fri 09-04 08:00Z | 3.00 d | 85 | 151.51 M | **1.782 M** | 8.2× |
| Fri 09-04 08:00Z → 09-06 09:15Z | 2.05 d | 44 | 123.16 M | **2.799 M** | 14.4× |

So a weekly point is worth somewhere between **~1.8 M and ~2.8 M** weighted
tokens, 8× to 14× a 5-hour point, and this week's data cannot narrow it further:
the two estimates disagree by 57%, under a boundary reading that may itself be
wrong. Every figure here is provisional and should be re-derived from the first
normal week of *recorded* weekly data via
`tsx scripts/probe-usage-split.ts --weekly` — which prints the sample coverage,
the interval tally, and every window boundary it saw with the wall time between
consecutive stamps. If that week is abnormal too, say so and leave the constants
alone rather than re-deriving from a second bad week.

**No third dependency on the weekly window's length was added, deliberately.**
The rate is weighted tokens per Δutil *inside* one window; the only thing it
needs from `resetsAt` is whether two samples sit in the same window, which
`sameWindow` answers by comparing stamps. `grep` for `SEVEN_DAY_MS` in
`usage-rate.ts` finds nothing, and nothing here may import or define a weekly
window length — the ⚠️ above already tracks two dependencies on that assumption.
The worry that a *sliding* window would advance `resetsAt` continuously and
classify every weekly interval as a reset is settled: at 2026-09-06T09:03Z the
published stamp was `2026-09-07T07:59:59`, not `now + 7 d`. It steps — just not
on the cadence the name implies.

**What is deliberately absent:** no weekly drift verdict and no weekly baseline
(`DRIFT_PCT` was set from a *measured* dispersion of the 5-hour rates; no such
measurement exists for the weekly series, and a week with two resets in it is
not the week to measure it in), and no weekly two-term split (a
one-to-several-hour interval carrying thousands of requests averages the
request:token variation away, so the design would be rank-deficient and
`explainRates`' independence gate would refuse it anyway).

### The endpoint and the card

`GET /api/usage/rates` (`shapeUsageRates` in `server/lib/usage-shape.ts` is the pure part) returns one row per
model that either owns an attributable interval **or** is identified by the
one-term joint fit, richest evidence first, plus `externalSharePct`, a
`coverage` object and an always-present `boost` object (see the off-peak boost
detector below). Read-only, unpolled — it reads two files and does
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

Each row also carries `pctPerMWeighted`, `pctPerRequest` and `splitVerdict`
from the two-term fit, and `fittedWeightedPerPct`, `fitVerdict` and
`fitDeviationPct` from the one-term fit. **Both fits run over the same
`currentRange(nowMs)` window the row's own separated rate describes**, so a row's
three numbers never describe different spans. `splitVerdict: 'thin'` and
`fitVerdict: 'thin'` each cover every refusal of their own fit — the row does
not say which, and `scripts/probe-usage-split.ts` is where the reasons live.
`fitDeviationPct` is computed on the server (`fitDeviation`) so the comparison
lives in one place and the card owns no threshold; it is null when either rate
is null and null rather than `Infinity` when the row's rate is not positive.
Every drift field on the row is the separated rate, never a fit's figure: both
fits are **additive** (the one-term fit's rates are what the separation subtracts, not what it publishes).

On the card the fitted rate is a third tile beside the raw one (omitted
entirely when there is no fitted rate — never a dash), and the badge above it is
still the separated rate's verdict. The empty state names both routes onto the card,
because 90% dominance is no longer the only one.

Every row also carries a `weekly` object (`ModelWeeklyRate`), **always present**
— a thin weekly reading is `thin` verdicts, null rates and zeroed counters, the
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

`weeklyAsideText` renders the weekly figure as one line under the tiles rather
than as a fourth tile — the tile row reads as one comparable set and this prices
a different window — naming the week explicitly — a weekly rate is 8–14× a 5-hour one,
so a line that did not say which window it priced would read as a tenfold drift
in the row above. It makes **no comparison to the 5-hour rate**: the two are
different quantities, and the two clean measurements of the ratio between them
disagree by 57%, so a conversion factor would be a claim the data does not
carry. Expect roughly one `partial` weekly interval per night on a laptop that
sleeps, and more of them than at 5-hour grain — the intervals are ~10× longer
and so ~10× more likely to contain a recorder break. `LEDGER_COVERAGE_MIN`
stays at 0.8 and that is correct, not a false negative: a collapsed weekly
interval spanning an overnight sleep genuinely has no ledger for most of its
span, so we cannot know whether another device spent inside it. It is disclosed
through `weeklyCoverage` rather than hidden by loosening the floor.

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

The **Usage** section is now three sub-tabs — `Forecast | Token value | History` — chosen from
the Usage tree in the side rail, persisted per device as `usageTab`.
Each tab runs to several sheets on its own, so stacking would bury whichever one you did
not come for; only the active sub-view mounts, which also means each one's fetch-per-mount
hook fires when its tab is opened rather than on every visit to the section.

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
   onto a `hasFigures` fold line; in a table a dash is a legible cell, and a model that has
   vanished is indistinguishable from a model that was never seen. The collecting *hint*
   is still hoisted to one note under the table — it is a fact about the measurement, and
   five identical sentences read as five findings.

   **Share is of the priced points** (`pricedShare`): `utilSum` over the sum of the rows'
   own `utilSum`, so the column sums to 100% and the bars read as one breakdown with the
   `Priced share` total row underneath them (its Priced cell is the owned points, labelled
   "owned outright, of N pts moved" — not all that the rates read). Not of everything that moved — that would sum
   to the priced share and make each bar answer a question the column is not asking. Null,
   never 0, when nothing is priced.
3. **The evidence ledger** — what each rate was fitted on, and against what. The `Reading`
   column is where the `thin` hint used to be repeated verbatim on every collecting row;
   `ledgerReading` prints the row's own distance from the gates instead (`waiting on 0 of 7
   baseline days and 1 of 2 current days`), and a met gate is not listed. Drift,
   surface-shift and mix-shift keep their hints, because those *are* facts about one model, and a row with a
   weekly figure carries `weeklyAsideText` after it. `spanText` drops the window count the
   cell beside it already shows.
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

### The day strip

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

**The dashed amber rule is the current window's true start** (`cutFraction`),
`CURRENT_DAYS` before `generatedAt`. It cuts *through* a day cell because the
window does — the day it cuts belongs to both windows, which is why the evidence
line can say `4 days` for a 3-day window, and the rule is where that sentence
becomes visible.

**No strip without a baseline** (`showsDays`). Without one every rated cell
would be the same unjudged grey, and a row of grey under a `collecting` verdict
reads as a broken chart rather than one with nothing to say yet; the evidence
ledger already says the baseline is forming. A `collecting` model keeps its
table row — it is a first-class row here, not an omission — and simply carries
no strip under it.

The cells spread `useFloatingTip`'s hover bundle (`tipHandlers`), with `tabIndex`
and an `aria-label` of the same text, exactly as the profile grid does; at ~17px
on a phone the panel is the readout, not the cell. `dayTip` writes it: the date
first (`(UTC)`, and `today so far` on the last cell), then the rate, the
comparison when there is a baseline, the evidence, and for a thin day why it is
not coloured. The rate the cells are judged against is printed on the strip's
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
*parts* — a headline and its counts, a current clause and a baseline clause —
rather than pre-joined sentences, so a component can set one clause apart from
another; the copy still lives in the lib. The 7-day floor is a
named constant there and is deliberately **not** imported from
`BASELINE_FLOORS`: the only thing crossing the FE/BE boundary in this repo is the
typed JSON in `shared/types.ts`, and a client module importing server code would
be a runtime coupling for one integer. If the server moves off 7, that constant
is what has to follow.

The floating panel itself is `client/src/hooks/useFloatingTip.ts`, shared with
the Forecast tab's heatmap and walk chart, which is why it moved out of
`UsageProfile.tsx`. It writes the panel's text and position **directly** — a
pointermove that re-rendered 168 heatmap cells to move one box would be absurd —
and **locks the panel's width to what it measured at the origin** before moving
it — a fixed box with `left` and no `right` shrink-wraps to the room left of the
viewport edge, so a panel measured at 149px and placed 160px from the edge
re-wrapped its longest line, which is exactly where the day strip's
current-window cells sit — and divides pointer coordinates by `--font-scale`, because `.shell{zoom}` puts a
`position:fixed` panel in a zoomed coordinate space while `clientX/Y` stays in
visual viewport pixels (at 100% the two coincide and the bug is invisible; at
125% the panel lands 25% down-right of the pointer). It exposes two bundles:
`tipHandlers` is hover-only, for a grid of marks a pointer sweeps across;
`pinHandlers` adds **click-to-pin** for the ⓘ, because on touch the sequence is
pointerenter → pointerleave → click, so hover alone shows the panel on
touch-down and hides it on lift, far too fast to read a definition. A pinned
panel follows its button on scroll rather than hiding (the same claim a
keyboard-focused mark has), ignores hover **from either bundle**, and closes on
a second click, `Escape`, a press outside it, or blur. That "either bundle" is
load-bearing on the Forecast tab, the first consumer to spread both onto one
panel: the ⓘ sit among 168 grid cells and 118 hit columns, so without the guard
the pointer on its way anywhere would overwrite a definition mid-sentence and
then hide it, leaving `aria-expanded="true"` on a button with no panel under it
and turning the next click on it into a no-op. That guard, gesture by gesture, is `tipGesture` in `client/src/lib/floatingTip.ts`, node-tested as a
table in `test/ui/floating-tip.test.ts`; the hook only runs the action it returns. `aria-expanded` is set on the DOM node by
hand: pinning must not re-render the rows.

⚠️ **Drift detection itself is unproven.** Every pure function is tested and the
plumbing is verified end to end against live logs, but a `drift` or `stable`
verdict needs a 17-day baseline to exist at all, and nothing shorter than weeks
of real recording can confirm it fires when it should and stays quiet when it
should not. What *is* verified is that ledger lines accumulate once a minute,
that real intervals classify to a real model, and that every empty and thin
state is honest.

It has misfired once, and the day floors above are the fix. On 2026-09-03, three
days into recording, `claude-opus-5` was badged `drift` at +27.8% against a
"14-day baseline" that was in fact the recorder's first 10.8 hours: 60 intervals
and 65 points cleared the 30 / 15 floors easily, because those floors counted
how much evidence the pool held and never how far apart it was spread. Measured
per day, this machine's own weighted rate varies 173k → 281k (cv ≈ 24%), so a
one-day pool on **either** side of the comparison clears the 20% band by itself.
Two residuals are stated rather than fixed: at 7 / 2 the 1σ deviation error is
19.2% against a 20% band (on the pooled ratio; the separated rate measured 17.7% (cv 22.1%, 14 rated Opus 5.5 days, 2026-11-09 ~14:25 UTC) —
*The separated rate* above has the numbers), so a crossing by chance alone is still not rare; and
the current window is 3 days wide by construction, which makes it the dominant
noise term whatever the baseline does. Widening the band is a question for more
than four days of data.

### The off-peak boost detector (`lib/usage-boost.ts`, pure)

Anthropic has run a time-of-day capacity promotion once: 2026-03-13 → 2026-03-27, limits raised outside weekday 08:00–14:00 ET and all weekend.
`detectBoost` watches for the next one and the card says so in one line when it fires, and **says nothing at all** when it does not — the null
case is the live case, and its only trace is the `Off-peak boost` entry in the `How to read this` drawer. Detection and display only: no
"best hour to start" advice, no scheduling, no forecast integration.

It is pure over the same 5-hour `Interval[]` `shapeUsageRates` already built — no second join, no second read — and every rate in it is
`poolRate` over a slice, so ownership and the pooled arithmetic stay in `usage-rate.ts`. It reads `[now − 14d, ∞)` (the observed promo ran
14 days) and measures **one model**, the one holding the most owned utilization: a boost is an account property, and pooling models would
reintroduce the mix confound. Intervals are bucketed by their midpoint's ET date and hour (`Intl.DateTimeFormat`, `America/New_York`,
`hourCycle: 'h23'` — `hour12: false` can yield `'24'`); one longer than an hour is **dropped**, never split, because a split invents a token
distribution nobody measured. The 08:00/14:00 partition is a hardcoded constant — the hypothesis under test, since one instance cannot
teach a change point — while the hours *reported* as carrying a boost are observed per ET hour across the run.

**Both ratios must move together.** A real limit boost halves the percentage charged for every token, so the weighted *and* the raw tokens per
point both double. A cache-heavy stretch moves raw far more than weighted; a weighting artifact moves weighted and not raw. A step in only one
is `inconclusive` / `mix-shift` — the same discriminator `driftRow` uses between drift and mix-shift, though its verdict is not reused: it
compares two windows of time, not two times of day.

#### Two controls, and why one is weaker

| | Weekday verdict | Weekend verdict |
|---|---|---|
| Numerator | one date's off-peak cell | one weekend date, whole day |
| Control | **the same date's** 08:00–14:00 ET cell | the weekday **peak** pooled over every weekday date in the horizon whose peak cell clears the cell floor |
| Cancels | day-to-day variation, model drift, workload drift | only what pooling averages out |
| Run required | 3 newest paired days (`BOOST_MIN_RUN_DAYS`) | 2 newest weekend days (`WEEKEND_MIN_RUN_DAYS`) |
| Control floor | each cell ≥ 5 intervals / 3 pts | ≥ 30 intervals / 15 pts / **5 weekday ET dates**, each a peak cell ≥ 5 intervals / 3 pts |

The noise arithmetic, from this machine's measured per-day rate dispersion of cv ≈ 24%:

- **Weekday.** A ratio of two daily cells sits near cv ≈ √2 · 24% ≈ 34%, so the 1.5× floor is ≈ +1.5σ and a true 2× is ≈ 3σ clear. Three
  consecutive days agreeing puts chance firing near 3 × 10⁻⁴.
- **Weekend.** Pooling the control over n weekday dates shrinks its own noise to 24% / √n: ≈ 7.6% at 10 dates, ≈ 10.7% at the floor of 5. The
  ratio then carries √(24² + 7.6²) ≈ 25.2% (≈ 26.3% at 5 dates), so 1.5× is ≈ 2.0σ (1.9σ) and a true 2× ≈ 4.0σ (3.8σ). Two consecutive
  weekend days put chance firing near 0.05% under independence — call it under 1% in practice, since one unusual weekend correlates its own
  two days. The `minDays: 5` floor is the load-bearing one: the whole case for a cross-day control is that pooling shrinks its noise.

The weekend control is **the weekday peak, never the off-peak**: during a live promotion the off-peak hours are the boosted ones, and an
off-peak control would divide a boost by a boost and read flat. What licenses a cross-day control at all is a measurement: on this machine's
baseline the weekend rate was 222.0k tokens per 1% against the weekday-peak 218.7k — **1.015×** — so weekend work was indistinguishable from
weekday-peak work here. That is a fact about this account over that period, not a general result, and worth re-checking as the record grows
more weekends. The weekend verdict is labelled the weaker reading in all three places it surfaces: its own `weekend` object on the wire
(never merged into the weekday counts), its own card sentence naming the control, and its own glossary entry.

A run that has started but not reached its length reads `none` / `thin-evidence`, not `flat` — a boost may be beginning, and "not enough yet"
is the honest answer. Only a record with no run at all reads `flat`. A boost's `ratio` is pooled over the run alone, so older unboosted days
neither dilute it nor count; outside a boost it is pooled over every compared day, so a flat reading still publishes its ~1.0.

⚠️ **Unproven: does the 5-hour `utilization` counter reflect a boost at all?** No promotion has been live since the detector existed, so it
cannot be probed. If Anthropic rescales utilization so a boost is invisible in the percentage, the detector reads flat and shows nothing —
the honest null. If a boost lands as half the percentage per token, it sees the step. So the copy claims only what was measured — more
tokens per 1% than in the account's own peak hours — never "your limit doubled".

Accepted limitations:

- A boost applying to only *one* model would be invisible — one model is measured. Limits do not work that way, but it is a real blind spot.
- The weekend verdict rests on a cross-day control: a weekend-long change in what the work *is* — another project, a long compacted session,
  a run of cache-heavy replays — moves it in a way the weekday verdict is immune to. Both ratios moving together, two consecutive days and a
  pooled control hold it down; none of them removes the confound.
- A weekend promotion is detectable **one weekend late at worst**: one starting on a Saturday is claimed on the Sunday at the earliest, one
  starting on a Sunday waits for the next weekend.
- A promotion that starts mid-horizon is handled by the trailing run, not by dilution. One that starts *today* reads as no boost until three
  paired days agree.
- The null baseline (idea-23: 1.01× off-peak/peak over 1166 priced intervals) is the evidence that time-of-day work patterns do not move this
  ratio by themselves — on this machine, over that period. It is not a general result.

## Invariants

- **Fail-open everywhere:** no token / expired / signed-out → `usage: null` at once → the header simply omits the bars. A network error, non-2xx
  (the 429s) or unparseable body keeps the last good reading as `ok` for up to `STALE_MAX_MS` (10 min), then `usage: null`. Never throws into
  `scanSessions` (which stays pure).
- **We never write credentials ourselves — we make the CLI do it.** Direct OAuth refresh
  is still rejected: undocumented endpoint, and taking a rotated refresh token and then
  dropping it can log the CLI out.
- **The token is renewed automatically** (see *Automatic renewal* above). What changed on
  2026-08-27 is the assumption the previous hint-only behaviour rested on — "the CLI
  renews its own token the next time it runs" — which is false in a desktop-only
  workflow. Measured that day: the keychain item had not been written for 10 hours while
  sessions ran all morning, `expiresAt` was 2h past, and the usage endpoint returned 401.
  Only a real `claude` CLI process writes `Claude Code-credentials`; Claude Code Desktop
  keeps its own store. Nothing renewed it, so "token expired" was permanent rather than
  self-healing, and the only cure was to run the CLI by hand. The earlier removal
  (task-1, now issue #82) also rejected
  *auto*-refresh, since it would burn turns silently; at one haiku turn per 8h, with a free
  `auth status` tried first, that cost is worth a header that heals itself.

<!-- docs-sync:
  sources:
    - server/lib/usage.ts
    - server/lib/usage-pace.ts
    - server/lib/usage-forecast.ts
    - server/lib/usage-history.ts
    - server/lib/usage-ledger.ts
    - server/lib/usage-rate.ts
    - server/lib/usage-shape.ts
    - server/lib/usage-boost.ts
    - server/lib/token-refresh.ts
    - client/src/lib/pace.ts
    - client/src/lib/usageProfile.ts
    - client/src/lib/walkChart.ts
    - client/src/lib/usageRatesFormat.ts
    - scripts/probe-usage-split.ts
    - scripts/check-token-weights.ts
    - server/api.ts
    - client/src/components/HeaderAccount.tsx
    - client/src/components/usage/
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->
