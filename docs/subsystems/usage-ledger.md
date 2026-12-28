# Usage ledger (token value per model)

Why token value is a ratio of tokens to points rather than dollars, what the type weights are, and the ledger every rate is fitted from. Part of
[usage-limits](usage-limits.md); *The separated rate* it cites is in [usage-rate-fit](usage-rate-fit.md).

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
one's share of the gap (`--root` repeats, so another machine's transcripts can join). Each reads the default account's ledger and leaves out the records of
other accounts, except `offbook`, which covers every account and needs no ledger. The records of a root other than this machine's own count whole, and so does
everything when `--dir` is no account's folder; the header says when either was the case. `--dir` names another ledger: an account folder (`<state dir>/accounts/<uuid>`), or a state dir,
which stands for the default account's folder in it. Where that cannot be told, the script exits 2 and lists the folders (`scripts/lib/usage-dir.ts`).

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

**Both strata are on the separated basis** (*The separated rate* in [usage-rate-fit](usage-rate-fit.md#the-separated-rate--every-other-model-priced-out)),
with no owned-basis fallback. A model's surface in an interval is the
one holding ≥ 90% (`DOMINANCE`) of **that model's own** weighted tokens there — the ledger's per-model surface counts, `sur[model]`, which `joinIntervals`
reads into `modelSurfaces` — so a model has a surface in a `mixed` interval too, not only where it owns the tick. Each stratum is `separatedRate` with
`surface` set: M's tokens in that stratum against that stratum's residual points. An interval where M spent nothing still carries points that cancel carry-over,
so it joins every stratum at a share — M's stratum tokens over M's stratified tokens in the span — and the strata sum back to the span. An interval where M
spent but no surface reaches `DOMINANCE` stays in the span total and in no stratum. A current stratum that is `mixed`, `repriced` or `unpriced` drops out of
`mixAdjustedDeviation` and its points leave the coverage, so the adjusted figure goes null once coverage drops under `SURFACE_COVERAGE_MIN`; a stratum
merely under its floors still counts. `surfaceRates` publishes the same
per-stratum figures, so the breakdown under the model name and the adjustment the verdict uses are one set of numbers.
Why a headless token costs more window is not on disk: see *The headless gap is not on disk* below. The raw "1% ≈ N tokens" figure is a courtesy translation at the
model's recent mix, kept as its own column (Raw) beside the headline one
(Weighted), with a dash when `rawPerPct` is null; when raw moves and
weighted did not, the card says **mix shift**, never drift.

**Nor is a rate invariant to the other models that ran beside it — so every 5-hour figure prices them out.** The headline, its baseline, the deviation, the
surface strata and the day strip are all the **separated rate**: this model's weighted tokens against the points left once every other model's spend in the
same span is priced out at that model's own joint-fit rate. Until 2026-11-09 they were the pooled ratio over the intervals one model owned, and on that day
the card read Opus 5.5 at 268k per 1% (later 326k) against its ordinary ~470–650k: Fable 5.1 ran beside it as a reviewer, and Fable's points — mostly
carried across the whole-percent tick into intervals Opus happened to own — were booked to Opus. Opus had not got pricier; Fable had been used more. The
estimator, its four guards and why a span can read `thin` are under *The separated rate* in
[usage-rate-fit](usage-rate-fit.md#the-separated-rate--every-other-model-priced-out). Design record:
`docs/superpowers/specs/2026-11-09-usage-rate-model-separation-design.md`.

**No rate here is comparable across models.** Each is fitted from this machine's
own usage against a single ratio, so a model that fires more requests per token
carries that per-request window cost inside its token rate — the measured
opus:fable ratio of ~4.2x is that term plus whatever else, not a repricing
(`task-10` splits it out server-side). The *Across models* entry of
`RATES_GLOSSARY` (key `across`) says so on the card ("Not a price list. …"), in the
Definitions sheet and behind the ⓘ in the table's title row; leading with raw made
the number read as a price list, which is `bug-13`.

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

One line per tick and [account](accounts.md#limits-and-recording) to `.usage-ledger.jsonl` (`accounts/<accountUuid>/` under the repo root, or under
`DASHBOARD_STATE_DIR` when set; the folder itself with no known account; gitignored, sibling of the history log). The recorder's 60 s timer writes it right
after its fetches, at most 10 s later, so a ledger line and a history sample describe the same minute; it is written also when no login could be read.
Each tick reads only the bytes appended to each transcript since the last one
(a RAM map of per-file offsets over `listUsageTranscriptsInSlices`, the sliced form of `listUsageTranscripts`), sums `message.usage`
per model, and appends `{t, prevT, tok, req, sur}` — `tok` weighed in tokens, `req`
counted in requests, `sur` the same tokens split by the session surface that spent them.

Fifteen things are deliberate:

- **`prevT` is carried explicitly.** It is what makes a recording gap visible;
  a bare `t` could never show that two lines do not abut, and the fitter would
  bridge downtime silently.
- **A line is written every tick, even an empty one.** `tok: {}` is a *measured
  zero* — nothing was spent here this minute — and that is what separates "no
  local tokens" (another device burned the window) from "not recording".
- **Offsets only advance to a line boundary.** A transcript being written while
  we read it ends mid-line; re-reading that fragment next tick is the only way
  it is ever seen whole. A file shorter than its offset was rotated, so its
  cursor starts again at `firstOffset` (at most 8 MiB before its new end, byte 0 for a smaller file) and the window rule drops what it already covered.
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
  carries a copy of the same usage block. Within one tick they are also told apart across files, so a turn that a copied session brings along counts once.
- **The first tick after start writes nothing**, and switching recording off
  drops the offsets so switching it back on reseeds the same way. One lost
  minute, rather than a backlog dumped into a single interval. Two callers drop them, because neither runs in every case: the usage cycle's
  recording-off branch (`usage.ts`), and the sampling timer (`startUsageRecording`), which covers a toggle made just before the last tab closed or
  while the token is expired. Turned off and back on before either has run — within about a minute — the offsets survive and nothing is lost.
- **A rotation leaves a mark.** Past `MAX_LEDGER_BYTES` the ledger is trimmed to its newest half behind one `{"rotated": <ms>}` line, which every reader
  skips as junk except `ledgerStartMs`: there it means an earlier line is gone, so no start can be proven. Size cannot say it — a just-trimmed file is
  smaller than `LEDGER_UNROTATED_MAX_BYTES` — and stays only as the fallback for ledgers rotated before the mark existed (#808).
- **Seeding stats, it never reads.** Each offset starts at the transcript's current size, so a restart costs one `stat` per file. Reading to the end
  instead — which the seeding tick then discarded — blocked the event loop for ~4.5 min on every `tsx watch` restart (2026-10-15: 4,158 transcripts,
  2.7 GB). A file caught mid-line loses only that record, which predates the seed. The first window opens when the sliced walk ends, not when the tick
  started: a file stat-ed mid-walk holds bytes written after the tick began, and a window opened earlier would claim spend no cursor reads (#790).
- **A file first seen after the seed is read from at most its last 8 MiB** (`NEW_FILE_READ_CAP`, eight `FOLD_CHUNK_BYTES`). A transcript that big on
  arrival is a fork or a restore, whose old records `sumWindow` drops anyway; a real new session writes far less in its first minute. The start lands
  mid-line, and that fragment fails to parse like any junk line. The same cap holds for a followed file that shrank below its offset, by a restored copy or a
  cut in place (`firstOffset`, #948): it starts again at most 8 MiB before its new end, and at byte 0 only when it is smaller than that.
- **The listing reads each directory only when it changed.** `listUsageTranscripts` takes one pass per project dir through `dir-cache.ts`, whose held entry
  lists give both the top-level files and the session dirs, and lists each `<session>/subagents/` the same way; every file is still stat-ed. Warm median on
  this machine 170 ms → 44 ms (2026-11-24, macOS: 367 project dirs, 3,480 top-level transcripts, 464 `subagents/` dirs, 4,588 subagent files) — the old walk
  listed every project dir twice and every agent dir on every tick.
- **Every transcript is still stat-ed once a minute, and that stays.** The tick runs from the usage timer (`startUsageRecording`), never from a request,
  and its stat walk over every top-level and subagent transcript is its one corpus-sized cost: 39.1 ms warm for 8,198 files (2026-11-27, macOS). The stats
  cannot be skipped for the directory-mtime reason in [session-scan](session-scan.md) ("Directory mtime cannot replace the per-file stat": an append never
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

So the figures quoted here and in the docs split from this one — the ~4.2x opus:fable weighted ratio, the
`EXTERNAL_WEIGHTED_MAX` derivation, the 09-06 boost probe, and every published
rate level — are **biased low, not re-measured**. They stand as the record of
what was measurable when they were taken. Re-derive each one from ledger data
recorded after the fix; the old ledger cannot be repaired in place, because the
subagent tokens it never read are not recoverable per-tick. A rebuild from disk
puts the size of the miss at roughly +38% on the pooled opus-5 rate.

<!-- docs-sync:
  sources:
    - server/lib/usage-ledger.ts
    - scripts/check-token-weights.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
