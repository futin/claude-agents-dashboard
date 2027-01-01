# Visual tests — the screenshot regression suite

`pnpm test:visual` renders every rail section of the built client in headless Chromium against fixed fixture data and compares each render, pixel for pixel,
with a committed PNG under `test/visual/__screenshots__/`. It also checks that no view overflows horizontally at any tier and that daylight text contrast has
not regressed. It exists so a CSS refactor (the CSS Modules migration first) can prove it changed nothing visible. It is on demand, macOS only, and not part
of `pnpm test`.

Every `*.spec.ts` in `test/visual/` says in its header what it checks and why. `views.spec.ts` holds the screenshot matrix, and the reason for each case that is
allowed a colour tolerance or a mask.

## How it runs

`playwright.config.ts` builds the client and serves it on port 4373; a held port is an error, never a stale server silently reused. **The Node server never
runs.** `mock-api.ts` answers every `/api/*` request in the browser from the fixtures in `test/visual/fixtures/`, so a shot cannot depend on this machine's
transcripts. The fixtures hold invented data only. A request nothing answers fails its case.

Comparison is zero-tolerance. A shot that differs only under load usually means the view measured something before a late answer moved it, since the suite waits
for every answer but not for a given order of them: fix the view, not the tolerance.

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

There is no allowance list, so any overflow or clipped content in any view fails its case (#180).

## Contrast

Axe's `color-contrast` rule runs per view at daylight / 1280, and a case fails on any violation that is not in `test/visual/contrast-known.json`. A known one
that no longer occurs prints `contrast fixed: <key>`, and its entry should then be deleted. The file only shrinks by hand and only grows by deleting it: the
next run re-records every view and passes, so **a run right after deleting the file proves nothing about contrast**. Axe's per-view `incomplete` count (nodes it
could not judge, e.g. over images or gradients) is printed, not asserted.

The file is empty since #179 (2026-10-10) retuned the daylight tokens to clear 4.5:1, so any violation the suite reports is new.
`test/guards/daylight-contrast.test.ts` pins the same ratios on every platform in `pnpm test`.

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
    - test/visual/task-panel.spec.ts
    - test/visual/stage.ts
    - test/visual/mock-api.ts
    - test/visual/harness.ts
    - test/visual/platform-guard.ts
    - test/visual/contrast-known.ts
    - test/visual/tiers.ts
    - test/visual/fixtures/index.ts
  kind: subsystem
  verified: ecc8715bd13f0d75051afa114f75b44204c16785
-->
