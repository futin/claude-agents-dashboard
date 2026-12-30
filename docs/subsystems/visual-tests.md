# Visual tests — the screenshot regression suite

`pnpm test:visual` renders every rail section of the built client in headless Chromium against fixed fixture data and compares each render, pixel for pixel,
with a committed PNG under `test/visual/__screenshots__/`. It also checks that no view overflows horizontally at any tier and that daylight text contrast has
not regressed. It exists so a CSS refactor (the CSS Modules migration first) can prove it changed nothing visible. It is on demand, macOS only, and not part
of `pnpm test`. Design and plan: [2026-10-01-visual-regression-design.md](../superpowers/specs/2026-10-01-visual-regression-design.md),
[2026-10-01-visual-regression.md](https://github.com/futin/claude-agents-dashboard/blob/85b39e0/docs/superpowers/plans/2026-10-01-visual-regression.md).

## What it covers

| Spec | Cases | What |
|---|---|---|
| `views.spec.ts` | 118 shots + 1 count check | each of the 7 `SECTIONS` views at 12 states, plus Sessions with the chat drawer open (`?session=`) at 375 and 1280 (each waits for `.chat-body`, since `isReady` can hold before the drawer has opened, #695) and in the Triage layout at 375 and 1280, two sessions whose folder is gone (List and Split at 1280, the drawer at 375 and 1280), Git's Matrix (1280), Inspector and Branches (375 and 1280), and Projects' Tiles, Columns (1280) and Lists (375) with a gone pin, Routines' Runs page at 375 and 1280, the What's new drawer opened from the version chip at 375 and 1280, and with several accounts: Settings' Shared page (375, 1024, 1280), Sessions (375), its Lists layout and the start panel (1280), and the header's account list open (375, 1280) and with one account picked (1280), and Usage: the comparison (375, 1280), Token value's *Pick an account* (1280), one account's forecast (1280) and a new account's (375) |
| `layout.spec.ts` | 128 overflow + 16 contrast | overflow: the 7 views, 8 several-accounts ones and the header's open account list (`STAGED`) × 8 daylight tiers, the list also against the edges of the page; contrast: the same 16, daylight, 1280, axe `color-contrast` |
| `stage.spec.ts` | 24 | the staging itself: seeded theme beats the default, clock, UTC, DPR 1, font loaded, deep link, every section reachable; the chat drawer's two-stage stop control in its sidecar at 1280 and 375 (armed and cancelled, never fired, since the mock serves no `/stop`), and no stop control on a session this dashboard did not spawn; the drawer head's desktop hand-over button at 1280 and 375 (an idle `dashboard` session under a long name, via a `/api/sessions` override: no overflow, no overlap, the title and pill give way) and its `Stop it first` note on the working session at 375; the launch form's Dashboard \| Desktop picker at 1280 and 375 (Desktop greys out the name and drops the permission-ceiling note) — the health fixture carries `desktopAvailable: true` so these render |
| `chat-tail.spec.ts` | 1 | the chat drawer at 375: its own tail write and the phone band growing in one task must still leave the transcript on its tail — the scroll event that write queues used to read the shrunk box as scrolled away (#695); non-pixel, the gap is polled below 1px |
| `chat-question.spec.ts` | 2 | the chat drawer at 375 and 1280 with a question form taller than its cap: the transcript stays inside its slot, the newest turn keeps 40px of air above the panel, and the foot is whole at 1280, hidden at 375 until the form is minimised; non-pixel |
| `task-list.spec.ts` | 2 | the chat drawer at 1280: the task list is centred on the running task again after each of `/api/spend` and the PR answer lands and shrinks it, in either order — that order used to decide the 1280 detail shot; non-pixel, the order is forced by holding both answers back |
| `scroll-hit.spec.ts` | 9 + 1 mirror | Management › Projects with 60 offered projects, Tiles / Columns / Lists at 1280, 1536 and 1921 (`full`): scrolled to the bottom, every on-screen Pin must take the hit — every row must render one and at least one must be on screen, so a selector matching nothing fails — and `.wrap` must hold the whole view (#194); the mirror checks Analytics stays pinned to the viewport |
| `mock-api.spec.ts` | 5 | the mock: 404 for no fixture, 405 for writes, query ignored, exact path beats `:param`, off-origin refused |

The 12 states per view are daylight at the six `fixed` tiers (375, 640, 768, 1024, 1280, 1536 — each tier's `min-width` from the ladder comment in `client/src/styles.css`,
375 for the phone base) and the two `full` tiers (1537, 1921), plus midnight, amber, graphite and nightshift at 1280. 12 × 7 + 2 + 2 + 4 + 5 + 3 + 2 + 2 + 14 = 118;
`views.spec.ts` asserts that number, so a new `SECTIONS` entry fails until the matrix and its baselines are reconsidered. Comparison is zero-tolerance:
`maxDiffPixels: 0`, `threshold: 0`, animations disabled, caret hidden, full page — except the two What's new shots,
the start panel's and the account list's three on Sessions, which are the viewport, since a drawer is `position: fixed` and the list opens over the page. The exceptions to
zero tolerance start with the two 1280 projects shots
(tiles, columns): they set
`threshold: 0.01`, because Chromium anti-aliases the filter input's rounded corner one of two ways at random (#235). `maxDiffPixels` stays `0` for them.
Every Routines shot takes the same `0.01`, for the same noise on the stats band's rounded corners, and the 375 Runs shot also masks the native job
`<select>` (`ShotCase.mask`), whose label Chromium draws a whole pixel lower in about half the runs — a shift no colour tolerance absorbs; the 1280 Runs shot
still pins it.
Every Analytics and Configs shot takes the `0.01` too, for the round refresh button in the page head (`.icon-refresh`).
The Git Matrix and Inspector shots at 1280, the Configs daylight 1921 shot and the start panel's at 1280 (`accounts-spawn`) take a wider `0.03`
(`AA_NOISE_WIDE`): their noise on rounded corners, status dots and the `↻` fallback-face glyph reaches a channel difference of 9, which `0.01` does not absorb
(#282).

The Sessions fixture's working session runs a 13-task plan (7 done, Task 8 running) under a basename long enough to ellipsise, and the idle one holds a
finished `TaskCreate` list, so the shots carry both task-pill states, the drawer card's `Plan · …` head and its phone fold. `StageOpts.layout` seeds the
Sessions layout (`board` when omitted); the two Triage shots use it, because Triage's Working and Idle rows render the pill outside `Tags`.
`StageOpts.managementTab` picks Management's sub-view (`git` when omitted), `StageOpts.routinesTab` Routines' (`jobs` when omitted), `StageOpts.settingsTab`
Settings', `StageOpts.usageTab` Usage's (`forecast` when omitted), `storage` seeds further localStorage keys as JSON, and `fixtures` overrides
entries of the fixture map for one test — `scroll-hit.spec.ts` uses `managementTab`, `storage` and `fixtures` to stage a long Projects list without touching the shared fixtures. The Git-only
`gitSessions` override (`fixtures/git-sessions.ts`, the sessions payload plus an idle session on `lumen-cli`, so the session join draws all three agent chips)
and `pinsWithGone` (`fixtures/pins.ts`, a pin whose folder is gone, for the `Folder gone` chip) ride in the same way, on the Git and Projects shots only.
`goneSessions` (`fixtures/gone-sessions.ts`) adds two sessions with a removed folder and a name too long for its row, for the four gone-folder shots.
`twoAccounts` (`fixtures/two-accounts.ts`) does so for the several-accounts cases: four accounts, one of them without a login, their token totals, and sessions that carry an account,
two of
them stopped at a limit. `newAccount`, beside it, is the same with a profile nothing was learned for. `longName` gives a removable account a name of 24 wide letters. The shared `/api/accounts` fixture has one account, so every other shot shows the dashboard without account badges.
`fixtures/routines.ts` answers `/api/routines` and `/api/routines/runs`: five job files, one per state the ledger tells apart (a file that does not parse, a
`claude` fan-out over the pins, a failed single-repo job, a paused `shell` job, one running now), and one run in each run
state, so both pages draw every chip without a per-test override.

## How it runs

`playwright.config.ts` builds the client and serves it with `vite preview` on 4373 (`--strictPort`, `reuseExistingServer: false` — a held port is an error,
never a stale server silently reused). **The Node server never runs.** Every `/api/*` request is answered in the browser by `mock-api.ts` from the typed
fixtures in `test/visual/fixtures/` (one module per endpoint, typed against `shared/types.ts`, invented data only), so a shot cannot depend on this
machine's transcripts. The mock matches on pathname only — the query string is ignored — and an exact path beats a `:param` pattern. A GET with no fixture
answers 404, any non-GET 405, and any off-origin request is aborted; all three are recorded, and `harness.ts`'s auto fixture fails the case afterwards, so a
case cannot pass on an error or empty state. Google Fonts are served from `test/visual/fonts/` (Hanken Grotesk, OFL — see its README).

A fixture body may be a function of the request URL. The chat transcript uses one: it returns no messages when `?after=` is present, because the drawer's
tail poll would otherwise append the whole transcript again on every tick. The function may return a promise, which holds the answer back until it resolves;
a case about the order answers land in opens that gate itself (`task-list.spec.ts`) instead of adding a delay.

`isReady` waits for every answer, not for a given order of them, so a view must settle on one layout whichever answer lands last. A shot that differs only
under load usually means the view measured something before a late answer moved it: fix the view, not the tolerance.

`stage.ts` puts a page into a known state: fixed clock at `EPOCH` (2026-09-30T14:00:00Z, `fixtures/epoch.ts`), UTC, `en-US`, DPR 1, sRGB, the viewport at
the case's width × 900, and the full `Settings` object seeded into `localStorage` (theme, landing section, content width, Sessions layout, Management
sub-view, Routines sub-view, Usage sub-view and Settings page; everything else at its default).
It then waits until the page is ready: `document.fonts.ready`, a Hanken Grotesk face with `status === 'loaded'`, no `/api` request in flight, and no text node
starting with "loading". Specs poll that predicate rather than reading it once, because a poll can be in flight right after staging.

## Re-baselining

```
pnpm test:visual --update-snapshots
```

No `--` before the flag: pnpm forwards a literal `--`, and Playwright ignores every argument after it — the run goes ahead as a plain comparison.

A re-baseline is always deliberate: run it only when a visible change is intended, then look at every changed PNG in the diff before committing. A refactor
that is meant to change nothing never re-baselines — a failing shot is the finding. `pnpm test:visual:report` opens the last run's HTML report with
expected / actual / diff images.

## macOS only

Chromium rasterises text differently per OS, so baselines from one platform fail everywhere else. `platform-guard.ts` refuses at config load, before anything
starts, on any platform but `darwin`:

```
visual baselines exist for macOS only (platform: linux); run pnpm test:visual on a Mac
```

That also covers `--update-snapshots`, which would otherwise overwrite every darwin baseline silently.

## Extending it

- **A view:** it appears in `SECTIONS` (`client/src/lib/sections.ts`), so the matrix picks it up — bump `EXPECTED_SHOTS`, add fixtures for whatever
  it fetches (the run names each missing one as `GET /api/...: no fixture`), and re-baseline.
- **A data state:** either a fixture variant (a function body, or a new case that installs a different `FixtureMap`) or a seeded settings key through
  `StageOpts` / `seededSettings` in `stage.ts`. Name the shot after the state.
- **An endpoint:** add a module under `fixtures/`, typed against the `shared/types.ts` response type, and register its path in `fixtures/index.ts`.

## Overflow

Each overflow case asserts `documentElement.scrollWidth <= innerWidth` (overflow in the shell or rail), and `.main`'s `scrollWidth <= clientWidth`: `.main`
has `overflow-x:clip`, so content wider than the content area is cut off without ever reaching the document's scroll width. There is no allowance list:
the three md clips the suite found when it landed (usage, analytics, settings at 768) were fixed by #180, so any clip in any view fails its case.

## Contrast

Axe's `color-contrast` rule runs per view at daylight / 1280. Every violation becomes an entry in `test/visual/contrast-known.json`, keyed by
`view|text|fg|bg` and never by selector (`contrast-known.ts`) — the CSS Modules migration renames classes, and a selector key would report every known
violation as new on each step. A case fails on any violation not in the file, listing text, selector, colours and ratio; a known one that no longer occurs
prints `contrast fixed: <key>`, and its entry should then be deleted. The file only shrinks by hand and only grows by deleting it: the next run re-records
every view and passes, so **a run right after deleting the file proves nothing about contrast**. Axe's per-view `incomplete` count (nodes it could not judge,
e.g. over images or gradients) is printed, not asserted.

The file is empty since #179 (2026-10-10) retuned the daylight tokens to clear 4.5:1, so any violation the suite reports is new. The same ratios are pinned
on every platform by `test/guards/daylight-contrast.test.ts` in `pnpm test`, which computes them from the `[data-theme="daylight"]` block: text tokens on their
surfaces, and every accent drawn as text on its own `color-mix` tint over `--strip`, `--strip-hi` and `--board`.

Dark-theme contrast is off: those themes are due for a redesign, and recording their current violations would only freeze them.

<!-- docs-sync:
  sources:
    - playwright.config.ts
    - test/visual/views.spec.ts
    - test/visual/layout.spec.ts
    - test/visual/scroll-hit.spec.ts
    - test/visual/chat-tail.spec.ts
    - test/visual/chat-question.spec.ts
    - test/visual/task-list.spec.ts
    - test/visual/stage.ts
    - test/visual/mock-api.ts
    - test/visual/harness.ts
    - test/visual/platform-guard.ts
    - test/visual/contrast-known.ts
    - test/visual/tiers.ts
    - test/visual/fixtures/index.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
