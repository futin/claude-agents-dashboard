# Analytics — kaizen-fed session post-mortems

The **Analytics** section shows the last N (default 5, `ANALYTICS_KEEP`) sessions the **`/kaizen` skill has logged**.
`~/.claude/session-analytics-log.md` (one line per `/kaizen` run) is the **sole trigger** —
a session appears here only because `/kaizen` logged it. The dashboard never writes that
log; it only reads it. The `/kaizen` skill ships in this repo's plugin at `plugin/skills/kaizen/` (`README.md` §Install the skills), so
collaborators can populate the tab against their own global log.

## Mechanism

- **Read-only — no write path.** `/kaizen` is the only producer. (An earlier design had
  an Inspect button + a `POST /api/analytics/inspect` that generated and persisted report
  JSON; that was removed in favor of letting `/kaizen` own report creation, so the app
  keeps its read-only invariant.)
- **No LLM calls.** The lesson shown is the one line `/kaizen` wrote for that session. The server does **no** LLM calls and invents no advice; the
  qualitative judgment is entirely `/kaizen`'s.
- **The analysis exists twice.** The tab's figures come from `analyzeSession` (`server/lib/analyze.ts`), `/kaizen`'s from `kaizen.mjs`. The record, subagent
  and spend rules are shared, generated into `plugin/lib/*.mjs` by `pnpm plugin:gen`; the fold itself is a hand port, so a change to one side needs the same
  change to the other. `test/analytics/analyze.test.ts` runs both over the same fixtures.
- **Accepted limits.** The readers assume transcripts are append-only: a shrunk file is re-read from the start, a same-size rewrite is not seen.
  `errorSignals.userCorrections` is a keyword count over typed text, noisy both ways and never a lower bound: a follow-up sent from the chat drawer arrives
  as an `isMeta` record, so it is not counted.

## Invariants

- **The lesson line's figures are data, not only prose.** `kaizen.mjs --trend [log]` reads the `<billable> billable (<ctx> ctx` prefix back out of
  every lesson line (`k` / `M` / `B` suffixes, decimals, thousands commas; trailing `, 231 turns` and the like ignored). It keeps the newest line per
  `[project] id` in memory (newest-wins, as `lessonForSession` reads it) and never writes the log. Lines without both figures — status, review, prose,
  mid-session captures — are skipped; a line with `billable` but no `(N ctx)` counts in `withoutCtx` and nowhere else.
- **A cohort's lesson carries a tag in the project's place:** `[skill:<name>]` from `/kaizen skill`, `[skill-anywhere:<name>]` from its `--anywhere` form and
  `[subagent:<agentType>]` from `--subagent`. `--trend` follows each tag as its own group, so slice figures never join the first-prompt series, and
  `--compare` cannot judge such a lesson, because no project dir has that name.
- **⚠️ Log grammar (the contract with `/kaizen` — four line shapes, all append-only):**

  ```
  - 2026-07-12 [dashboard] d04e9b52: 210k billable (1.4M ctx), top cost Explore. Lesson: <takeaway>. ‖ cue: <…> · component: <…> · evidence: <…> · confidence: high (<why>)
  - 2026-07-12 [dashboard] 7f31c0aa: 95k billable (600k ctx), top cost Edit. Lesson: none — <reason>.
  - 2026-08-09 [dashboard] d04e9b52: status actioned — added to project CLAUDE.md
  - 2026-09-02 [dashboard] d04e9b52: verdict helped — errorSignals.retries median 4 → 1 over 5 sessions (before 5)
  - 2026-08-09 review: swept 12 lessons, promoted 1, pruned 2
  ```

  A lesson line may carry a **tail** after the first ` ‖ ` (space, U+2016, space). Both parsers cut the lesson text there, so `lesson`,
  `lessonForSession` (the Sessions view's `kaizenLesson`) and the collapsed tile never show it, and split it into `cue`, `component`, `evidence` and
  `confidence` — a field starts only where ` · ` (space, U+00B7, space) is followed by one of those keys and a colon, so a value may contain either
  separator. `confidence` must be `high|medium|low` (stored lower-case, an optional `(<why>)` kept as `confidenceReason`) or that one field is dropped;
  unknown text is never a field. `AnalyticsReport.lessonFields` carries what parsed. A lesson whose text is `none` then a dash is `lessonNone`: born
  closed, it takes no status line, draws as `none` rather than open, and `reviewStatus` does not count it as a lesson to sweep. Lines without a tail parse
  exactly as before. `kaizen.mjs --trend` reads only the billable/ctx prefix, so tailed and `none` lines are points like any other.

  A **verdict** line is `verdict` then `helped|hurt|no-effect|confounded` (case-insensitive, stored lower-case; the value must end at whitespace, so
  `helpedx` is no verdict) and an optional em-dash note. Only `/kaizen review` writes one, for an actioned/promoted lesson with ≥ 3 sessions after its
  status date; `parseLogEvents` returns them as `verdicts`, and `AnalyticsReport.lessonVerdict` is the newest one matching the session
  (`verdictForSession`: prefix + newest-wins). It never touches open/settled.

  `parseLogEvents` classifies each line by the **first** pattern it matches (verdict → status →
  review → lesson), so a verdict or status note containing `Lesson:` can't be mistaken for a lesson.
  The older `parseSessionAnalyticsLog` (still used by `scan.ts`) returns the same lesson shape and skips
  the three newer shapes — review lines lack `Lesson:`, and status and verdict lines are skipped by pattern first — so a log with
  status/verdict/review lines yields exactly the lessons it would without them. **Never add a line shape on one
  side only** (skill ↔ parser).
- **Status + review are why the log stays append-only.** A lesson's fate is recorded by
  appending a later `status` line, never by rewriting the original — the machine runs
  many sessions at once and a read-modify-write of a shared file loses concurrent entries
  silently. `AnalyticsReport.lessonStatus` is the newest status matching the session
  (prefix + newest-wins, mirroring `lessonForSession`); `null`/absent = still **open**, unless `lessonNone` is set.

## Live meter

The live session meter (status line, `/compact` nudge, tool and subagent pane) used to ship here as `plugin/hooks/`. It is now the standalone
`session-meter` mod in the user's `claude-global` repo and no longer depends on `/kaizen` or `kaizen.mjs`.

<!-- docs-sync:
  sources:
    - server/lib/analytics.ts
    - server/lib/analyze.ts
    - server/lib/subagent-usage.ts
    - server/lib/session-spend.ts
    - server/lib/sessionAnalyticsLog.ts
    - server/api.ts
    - client/src/components/analytics/
    - client/src/lib/analyticsFilterSort.ts
    - client/src/hooks/useSettings.tsx
    - plugin/skills/kaizen/
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
