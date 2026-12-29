# kaizen + the Analytics tab — a Node/React learning walkthrough

This guide teaches how the `/kaizen` skill turns a finished session into a
post-mortem, and how the dashboard's **Analytics** tab builds its per-session
metadata from what `/kaizen` leaves behind. It focuses on *why* each piece was
built the way it was, contrasting each choice with the naive alternative.

> Mental model up front: `/kaizen` is a **producer**, the Analytics tab is a
> **consumer**, and the only wire between them is one append-only text file —
> `~/.claude/session-analytics-log.md`. Work is split in two: a **deterministic
> analyzer** computes every number, and **the LLM** supplies the judgment. The
> dashboard never writes — it recomputes the numbers live and pairs them with the
> one thing it *can't* recompute: the human-written lesson.

---

## 1. The skill is two files with two responsibilities

`plugin/skills/kaizen/` is:

- **`SKILL.md`** — instructions *to Claude*: the 7-step loop, how to read the
  numbers honestly, when to promote a lesson to global config.
- **`kaizen.mjs`** — a zero-dependency Node script that emits a `SessionAnalysis`
  JSON. Pure arithmetic, no LLM.

**Why split them?** The naive alternative is to let the model eyeball the
transcript and estimate "this cost about a million tokens." That hallucinates
figures and is never reproducible run-to-run. Pushing all arithmetic into
`kaizen.mjs` makes the numbers exact and deterministic; the skill explicitly
forbids the model from inventing them (`plugin/skills/kaizen/SKILL.md`, intro: "Never invent figures"). The
model only does what math can't — judge whether the work was any good.

The `.mjs` is deliberately zero-dep pure Node (not `tsx`, no repo) so the *global*
skill runs in **any** project. Only part of it is hand-written now. The subagent parse (`readAgents`), the subagent totals helpers, the usage-line parse, the
spend reducers (`onMainRecord`, `onSubagentRecord`), the record filter (`isConversationRecord`), the Claude root (`claudeHome`, which honours
`CLAUDE_CONFIG_DIR`), `normCwd` and the transcript text helpers (`contentText`, `toolResultText`, `num`, `approxTokens`, `isErrorResult`, `userText`) and the
readers of a transcript's head (`headLines`, `sessionHead`, `firstRecordedCwd`) are **generated** from
`server/lib/{agents,subagent-usage,usage-line,spend-tally,transcript-record,paths,transcript-text,transcript-head}.ts`, and the fence reader from
`shared/markdown-fence.ts`, into `plugin/lib/*.mjs` by
`pnpm plugin:gen`, and `kaizen.mjs` imports them; `test/guards/plugin-manifest.test.ts` fails on a stale copy. The analysis fold (`analyze.ts`), the transcript
enumeration (`scan.ts`) and the walk over the subagent transcripts are still a hand-port, kept in sync by the parity cases in `test/analytics/analyze.test.ts`
(`plugin/skills/kaizen/kaizen.mjs`, the header's `PROVENANCE` line).

- **Bad alternative:** `import`-ing the repo's TypeScript directly. Con: the skill
  would only work inside this repo, with `tsx` installed. **Chosen:** duplicate the
  logic as vendored plain Node — costs a sync burden, buys "runs anywhere."

---

## 2. Reading tokens honestly — two totals, not one

`analyzeSession()` (`plugin/skills/kaizen/kaizen.mjs`) streams the `.jsonl`
line by line and, for each **assistant** message, sums
`usage.{input, output, cache_creation, cache_read}_tokens`. It derives two
headline totals (the `totals` object `analyzeSession` returns):

- `billableApprox` = `input + output + cacheCreation` — **real cost**; lead with it.
- `combined` = that **plus** `cacheRead`.

**Why two?** `cacheRead` is the cached prompt replayed on *every* turn, billed at
only ~10%. Reporting `combined` as "the cost" makes a long session look ~10× more
expensive than it was. So `combined` is only a *context-pressure* signal, never
"what this cost." The `notes[]` array bakes this caveat into the payload itself
(`analyzeSession`'s `notes` array) so no downstream consumer can forget it.

- **Bad alternative:** report a single `total = everything`. Con: conflates real
  spend with cheap replayed cache; every retrospective over-reports cost.

### `byTool` is honest about being approximate

The transcript has **no per-tool token field**. So the analyzer takes each turn's
total output tokens and splits it *evenly* across the tool calls in that turn
(the per-tool split loop in `analyzeSession`). That is why `approxOutputTokens` is labeled "approx"
everywhere. What *is* exact: `count`, `errors`, and `durationMs` — so firm claims
lean on those.

- **Bad alternative:** present a precise per-tool token cost. Con: it would be a
  fabrication — the data to compute it does not exist on disk.

### Subagents: counted separately, from their own transcripts

`subagentSpend()` (`kaizen.mjs`) sums each subagent's spend from its own transcript, `<sessionId>/subagents/agent-*.jsonl`, counting each
`message.id` once (`sumSubagentTranscript`). `readAgents()` still pairs launches with completions to list the subagents. The harness figure
(`toolUseResult.totalTokens`, or the `<subagent_tokens>` tag of an async `<task-notification>`) is the subagent's final context size, not its spend
(bug-27): it is used only as a lower-bound fallback, when the transcript is missing or sums below it, and counted in `subagentTotals.fallbackCount`; a
finished launch with neither figure, or one still running, counts in `unknownTokenCount`. These are kept **out** of `totals` and reported in
`subagentTotals` instead.

**Why separate?** This threads between two bad alternatives. Subagent turns used
to be replayed into the parent transcript carrying `isSidechain: true` (as of
2026-09-09 the CLI writes them to `<sessionId>/subagents/agent-*.jsonl` instead,
and the parent holds none — so the skip below is a guard for older transcripts,
and `subagentTotals` is the only path subagent tokens have into this report):

- Count them in the main totals → **double-count** (they are already summarized
  back into the parent turn).
- Drop them entirely → **undercount** the session's true work.

So the analyzer skips sidechain lines for the main total (the `rec.isSidechain` check in `analyzeSession`) *and*
re-adds subagent numbers as their own bucket. Hence the rule the skill
states: whole-session ≈ `combined` + `subagentTotals.tokens` (the subagent line of `analyzeSession`'s `notes`).

### Error signals are heuristics, and say so

`errorSignals` (in `analyzeSession`'s result) carries `toolErrors` (exact: `is_error` or
`<tool_use_error>`), `retries` (a tool re-run after it errored — a rework signal),
and `userCorrections` (a keyword regex like *no/wrong/actually/revert*). The last
is explicitly a noisy keyword count over human-typed turns, "not an accuracy score"
(it was called a "lower bound" until #505 found meta records, harness-written turns and system reminders inflating it). The skill therefore requires the
accuracy read to be a hedged verdict, never a fake percentage — there is no ground
truth on disk.

---

## 3. The 7-step loop and the global learning log

`SKILL.md` walks: (1) run the analyzer → (2) read tokens honestly → (3) find the
cost sinks → (4) hedged accuracy read → (5) concrete improvements → (6) **append
one lesson** → (7) offer to codify it.

Step 6 is the one that feeds Analytics. It appends exactly one line to
`~/.claude/session-analytics-log.md` in this **contract format**
(`plugin/skills/kaizen/SKILL.md` §6):

```
- 2026-07-12 [<project>] <session-id>: <billableApprox> billable (<combined> ctx), top cost <tool/subagent>. Lesson: <one concrete takeaway>. ‖ cue: <…> · component: <…> · evidence: <…> · confidence: <high|medium|low> (<why>)
```

The log is **global** (`~/.claude`, not per-project) on purpose: most habits —
verbose subagents, context bloat — recur regardless of repo, so one aggregation
layer beats scattered per-project notes. Step 6's "cross-project pattern watch"
counts *distinct `[project]` tags* expressing the same habit; at **≥ 4 distinct
projects** it flags the lesson for promotion to global `~/.claude/CLAUDE.md` (step
7) — but never silently; it is the user's call.

- **Bad alternative:** write the lesson into each project's `CLAUDE.md`. Con:
  cross-project habits fragment across five files and the recurrence is invisible.

### 3a. More line shapes, and why the log is append-only

A lesson alone can't say whether anyone *acted* on it, so step 7 appends a status
line once the user has decided, `/kaizen review` appends a verdict on a rule that was acted on, and each review sweep appends a marker. Four shapes, one
grammar (copied from `plugin/skills/kaizen/SKILL.md` §Log grammar, the contract):

```
- 2026-07-12 [dashboard] d04e9b52: 210k billable (1.4M ctx), top cost Explore. Lesson: <takeaway>. ‖ cue: <…> · component: <…> · evidence: <…> · confidence: high (<why>)
- 2026-07-12 [dashboard] 7f31c0aa: 95k billable (600k ctx), top cost Edit. Lesson: none — <one-line reason>.
- 2026-08-09 [dashboard] d04e9b52: status actioned — claude-md: project CLAUDE.md §Subagent rules, added "Explore returns a file:line table"
- 2026-09-02 [dashboard] d04e9b52: verdict helped — errorSignals.retries median 4 → 1 over 5 sessions (before 5)
- 2026-08-09 review: swept 12 lessons, promoted 1, pruned 2
```

The first two lines are both the lesson shape. A lesson may carry a tail after ` ‖ ` (`cue`, `component`, `evidence`, `confidence`), which lets the
next run find it again. A `Lesson: none — <reason>.` line records a session that taught nothing new; it is born closed and never gets a status line.
`docs/subsystems/analytics.md` §Log grammar holds the full grammar.

`status` is `actioned` | `promoted` | `dropped`, and its note starts with the home kind it was routed to (`memory:`, `claude-md:`, …); a lesson with
**no** status line is still open. Note what step 7 does *not* do: edit the original line to mark it done.

The `verdict` shape is written only by `/kaizen review`, for a lesson whose status is `actioned` or `promoted`: it records whether the rule helped
(`helped`, `hurt`, `no-effect` or `confounded`), with the before → after medians in its note. It never changes whether a lesson is open.

**Why append a second line instead of updating the first?** This machine runs many
sessions at once — that is the dashboard's whole reason to exist — and they share
this one file. A read-modify-write of a shared file races: the loser's entries
vanish with no error and no signal that anything was lost. Append-only makes
concurrent writers safe by construction, at the cost of a log that must be *read*
as an event stream rather than a table.

- **Bad alternative:** rewrite the lesson line to `[ACTIONED]`. Con: every status
  update becomes a whole-file rewrite that can silently eat a parallel session's
  freshly-logged lesson.

The third shape exists because per-session runs only ever see one session.
`/kaizen review` sweeps the whole log — grouping open lessons across projects,
promoting the recurring ones, pruning rules that never fire — and its `review:`
marker is how the next run (and the dashboard) knows when that last happened.

---

## 4. How the Analytics tab builds its metadata

The step-6 log line is the **sole trigger**. A session appears in the tab *only*
because `/kaizen` logged it. The pipeline is three small pure functions.

### 4a. Parse the log → lessons, statuses, review markers

`server/lib/sessionAnalyticsLog.ts` has one regex per line shape: `LINE_RE` pulls `{date, project, idPrefix, lesson}` out of a lesson line,
`STATUS_RE` a `{status, date, note}`, `VERDICT_RE` a `{verdict, date, note}`, `REVIEW_RE` a sweep marker. `FIELD_RE`, `CONFIDENCE_RE` and `NONE_RE` then
read a lesson's tail and its `none` form. `idPrefix` is a **short prefix** of the transcript UUID (`d04e9b52`),
not the full id. `recentLessons()` scans entries newest-first, dedupes by
`idPrefix` (a re-analyzed session keeps only its latest line), and caps at N.
Everything is **fail-open** — an unparseable line is skipped, a missing file yields
`[]`, it never throws.

`parseLogEvents()` reads all four shapes in one pass, and classifies each
line by the **first** pattern it matches: verdict → status → review → lesson. That ordering
is load-bearing — a status or verdict note that happens to contain the word `Lesson:` would
otherwise be parsed as a lesson and conjure a phantom card.

**Why keep the old single-shape parser too?** `parseSessionAnalyticsLog()` is still
what `scan.ts` reaches, through `readSessionAnalyticsLog()`, and the other three shapes have no `Lesson:` in them — so they
are *invisible* to it. Adding a line shape therefore can't disturb an existing
consumer, and that property is pinned by a test.

- **Bad alternative:** widen `LINE_RE` into one regex covering all four shapes.
  Con: every existing caller inherits the new shapes whether it wants them or not,
  and one regex serving four grammars is where the phantom-lesson bug lives.

`statusForSession()` then answers "what became of this session's lesson?"
— prefix match, newest wins, exactly mirroring `lessonForSession`.

### 4b. Resolve + re-analyze live

`server/lib/analytics.ts` `listReports()` is the heart. For
each recent lesson it:

1. Resolves `idPrefix` → a real transcript by **prefix-matching** the enumerated
   `listTranscripts()` list (`findTranscriptByPrefix`).
2. Runs `analyzeSession(ref.file, ref.id)` — the same analyzer — through `cachedAnalysis`, a memo keyed on the transcript's `mtimeMs`, `size`, id and
   its `subagents/` dir listing. The analyzer re-runs only when one of those changed; otherwise the memoised analysis is served. The memo is pruned to
   the paths the latest `listReports` call looked up, and a null result is never stored.
3. Assembles an `AnalyticsReport` = `{sessionId, project, cwd, models, loggedAt,
   analysis, lesson, lessonStatus, lessonVerdict, …}` (`shared/types.ts` `AnalyticsReport`).

If the transcript is gone, `analysis` is `null` and the card falls back to a
lesson-only view; `project` then falls back to the log's `[project]` tag.

`lessonStatus` is matched against the **resolved** full session id, not the logged
prefix — so a status line written months later, with a differently-truncated id,
still finds its lesson.

### 4c. The endpoint and the contract type

`serveAnalytics()` (`server/api.ts`) is `GET /api/analytics` →
`AnalyticsResponse {generatedAt, keep, reports, lastReviewAt, reviewDue}`. It is
**fail-open**: any throw logs and returns an empty list with `error: true`. It is
*not* polled (config changes only when `/kaizen` runs); it is fetched on section
mount + manual refresh. Config knobs: `ANALYTICS_KEEP=5`, `SHOW_ANALYTICS`
(`server/lib/config.ts` `DEFAULTS`). The whole FE/BE contract is `SessionAnalysis`,
`AnalyticsReport` and `LessonStatus` in `shared/types.ts` — the single source of
truth both sides import as `type`.

`reviewStatus()` (`analytics.ts`) computes `reviewDue`: lessons exist **and** no
`review:` marker within `REVIEW_INTERVAL_DAYS` (7). Two deliberate asymmetries — an
empty log is never "due" (nothing to sweep, so nagging a fresh install is noise),
while a log that has *never* been swept is due immediately. `now` is injectable, so
the 7-day boundary is unit-tested rather than waited out.

---

## 5. The key design decision: re-analyze live vs store the report

There was a *removed* alternative (`docs/subsystems/analytics.md`): an earlier version
had `/kaizen` **POST the full report JSON** and the dashboard persist it. It was
scrapped. The trade-off:

| Store report JSON (rejected)                       | Re-analyze live (chosen)                          |
| -------------------------------------------------- | ------------------------------------------------- |
| Two writers → dashboard loses its read-only invariant | Only `/kaizen` writes; dashboard is a pure reader |
| Numbers freeze at analysis time, go stale          | Numbers always reflect the current transcript     |
| Needs a write endpoint + schema + storage          | Log holds only the lesson; numbers are recomputed |

The insight: **the numbers are deterministically recomputable, but the lesson is
not.** So the log stores only the irreducible human judgment, and the
expensive-*looking* "re-run the analyzer" is actually the cheap, correct choice — and the memo makes it cheaper still: an unchanged transcript is
not re-read at all, while a changed one is re-analyzed on the next request, so the numbers still never go stale.

### Prefix-match, never path-join

`idPrefix` is validated by `isSafeSessionId` (`session-id.ts`) and used to `.find()`
within an *already-enumerated* transcript list — it is **never joined into a
filesystem path**. Same philosophy as `serveSessionDetail`.

- **Bad alternative:** `path.join(projectsRoot, idPrefix + '.jsonl')`. Con: a
  user-influenced string flowing into a path is a traversal waiting to happen.

---

## 6. FAQ: "How does the kaizen skill work?"

It runs a zero-dep Node analyzer (`kaizen.mjs`) over a session's transcript to get
*exact* token/tool/subagent numbers, then the LLM adds the judgment the numbers
can't: what the cost sinks were, an honest (hedged) accuracy read, and concrete
improvements. It closes by appending **one** dated lesson line to the global
`~/.claude/session-analytics-log.md`, and — if the same habit has now shown up in
≥ 4 projects — offers to promote it to global `CLAUDE.md`. Whatever the user decides
(including "no"), it appends a `status` line so the lesson is settled instead of
being re-proposed forever. The division of labor is the whole point:
**deterministic numbers, human judgment, never mixed.**

Two smaller modes hang off the same log. **Mid-session capture**: when the user
corrects course, the lesson is appended *then* — friction is most accurate at the
moment it happens, and reconstructing it later from a keyword count over the
transcript is guesswork. A later full run supersedes it automatically, since
consumers keep the newest line per session. **`/kaizen review`**: a whole-log sweep
that batches promotions and prunes rules that stopped earning their keep, because
config only ever grows unless something removes from it — and every line of a
`CLAUDE.md` is paid for in input tokens on every session.

## 7. FAQ: "How is the Analytics tab's metadata built?"

Entirely from that one log file, read-only. `sessionAnalyticsLog.ts` parses each
line into `{date, project, idPrefix, lesson}` and takes the newest N (deduped), and
in the same pass collects the `status` lines and the newest `review:` marker.
`analytics.ts` resolves each `idPrefix` to a transcript by prefix-match, runs the
*same* analyzer — memoised until the transcript or its subagent dir changes — and packages
`{analysis, lesson, lessonStatus, …}` into an `AnalyticsReport`. `serveAnalytics`
returns them at `GET /api/analytics`, along with `lastReviewAt` / `reviewDue`. The
lesson and its status are the only stored artifacts; every number on the card is
derived from the transcript (held in memory only, never written), so the dashboard stays read-only and never shows stale figures.

---

**Relevant files**

- `plugin/skills/kaizen/SKILL.md` — the LLM instructions: 7-step loop, token-honesty rules, promotion policy, the status/review/capture modes.
- `plugin/skills/kaizen/kaizen.mjs` — the zero-dep deterministic analyzer (`analyzeSession`); hand-port of `analyze.ts` and `scan.ts`, importing the
  generated `plugin/lib/{agents,subagent-usage,usage-line,spend-tally,transcript-record,paths,transcript-text,transcript-head,markdown-fence}.mjs`
  (`readAgents` lives in `agents.mjs`).
- `~/.claude/session-analytics-log.md` — the single append-only wire between producer and consumer (global; lesson, status, verdict and review lines).
- `server/lib/sessionAnalyticsLog.ts` — parses the log (the four line regexes, `parseLogEvents`, `recentLessons`, `statusForSession`); fail-open.
- `server/lib/analytics.ts` — `listReports`: prefix-resolve transcript, analyze through the `cachedAnalysis` memo, build `AnalyticsReport`;
  `reviewStatus`: the 7-day sweep clock.
- `server/lib/analyze.ts` — the in-repo source of truth for the analyzer (`kaizen.mjs` mirrors it).
- `server/api.ts` — `serveAnalytics` (`GET /api/analytics`), fail-open.
- `shared/types.ts` — `SessionAnalysis` / `AnalyticsReport` / `AnalyticsResponse`, the FE/BE contract.
- `server/lib/config.ts` — `ANALYTICS_KEEP`, `SHOW_ANALYTICS` toggles.
- `docs/subsystems/analytics.md` — the read-only invariant and the removed POST-report design.
