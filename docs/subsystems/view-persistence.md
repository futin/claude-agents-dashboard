# View persistence (Toolbar filters/sort)

The Toolbar's `view` object (`projects`, `statuses`, `window`, `sortKey`, `sortDir` — the
`View` interface in `client/src/lib/filterSort.ts`) is persisted to **localStorage** under key `dashboard.view` so filters/sort survive a page refresh and tab-close. Wired in
`SessionsView.tsx` via `usePersistedState<View>('dashboard.view', DEFAULT_VIEW)` instead of plain
`useState`; `AppShell` in `App.tsx` uses the same hook one level up to remember the open
section — though there it only *seeds* a plain `useState`, because the landing setting can
override it (see `dashboard.section` below).

- `hooks/usePersistedState.ts` — generic `useState` replacement: lazy init reads+parses the
  stored JSON on mount; an effect writes on every change. While mounted it also follows the `storage` event another tab of the same origin fires when it
  writes the key (or clears storage), re-reading through the same parse, so the last tab to write no longer undoes the others' changes — `SettingsProvider`'s
  `update` patches the other tab's latest blob, and a Reset in one tab reaches the rest (#520). An event carrying exactly the JSON this holder last wrote is
  ignored, and a value taken from another tab is never written back: it was merged over this build's fallback, so a tab on another build would read the
  reordered keys as a change and the two would trade writes forever. The storage half is the React-free `lib/persistedValue.ts`. **Fail-open** — missing/bad JSON or a
  throwing `localStorage` (private mode / quota) falls back to the passed default, never crashes
  render. Object values are shallow-merged over the default (`{ ...fallback, ...parsed }`) so a
  value stored by an older release still gains any newly-added `View` field's default.
  A stored view written before the shape moved out of `View` still carries a `layout` key;
  nothing reads it, and it is inert rather than worth a migration.
- **Stale project names self-heal** — the `projects` facet is the one field whose valid values
  are *data*, not a fixed enum, so a persisted selection can outlive the sessions it named
  (the project went quiet, or fell out of the `limit`/`lookback` window). Left alone every row
  fails the filter and the list empties with no sign that a filter did it.
  `pruneProjects(selected, available)` in `lib/filterSort.ts` (pure, unit-tested)
  drops selected names `availableProjects(data)` does not contain — the server's lookback-wide `projects`, not the rows, which `?project=` narrowed; an effect in `SessionsView.tsx` applies it
  on every poll, so losing the last surviving name lands back on "All projects". An **empty
  list prunes nothing** — no projects is no evidence, and the first poll of a mount arrives
  before any rows do. Since the project facet moved server-side, only falling out of the `lookback` window clears it; dropping out of the top-`limit`
  ranking no longer can.
- **The empty state names its own cause** — `sessions/EmptyState.tsx` has two empty branches, not one.
  `describeEmpty(sessions, view, nowMs)` in `lib/filterSort.ts` runs on the *unfiltered*
  payload and returns `{ payloadEmpty, total, culprits }`, where `culprits` lists which of
  the three facets (projects → statuses → window, fixed order) rejected at least one row.
  An empty payload keeps the original "No recent sessions in the lookback window." — the
  server's `lookbackHours`, true only there; anything else reads "All *n* sessions are hidden
  by the … filters." with a **Clear filters** button (`clearFilters(view)`, which resets the
  three facets and keeps the sort). `SessionsView` computes one `nowMs` for `applyView` and
  `describeEmpty` together, so the window predicate cannot disagree with its own explanation.
  An account picked in the header is a third cause, outside `View`: an empty payload under one names it and offers **Show all accounts**. With a
  project filter on as well, the answer cannot say which of the two emptied it, so the text names both and offers **Clear filters** too.
  This is the general case `pruneProjects` deliberately does not cover: a status filter, an
  activity window, or a selected project that still exists but has nothing inside the window
  — none of them stale, all of them able to empty the list.
- **Other persisted keys** — each owned by its own subsystem; indexed here, documented there:
  `dashboard.settings` (theme, density, text scale, refresh rate, scan knobs, landing tab
  — see [settings](settings.md); re-clamped on every read by `clampSettings`, and the
  one key an inline script in `index.html` also reads, pre-paint, to avoid a theme flash);
  `dashboard.section` (Sessions | Routines | Usage | Management | Claude Configs | Analytics | Settings —
  the `Section` union in `lib/sections.ts`, switched on in `App.tsx`) — always
  *written* on navigation, but only *read* on open when Settings → landing is `last`; any
  other value pins the opening section, resolved in the `useState` initializer so there's no
  flash of the previously-open one. Whichever of the two wins is passed through `isSection`
  first, so a value naming a section this build no longer has (the removed Guides tab) lands
  on `sessions` rather than falling through `App.tsx`'s chain to Settings. The id
  `management` is the Management tab (Git | Projects); before the Claude Configs rename it named what is now
  Claude Configs, and a stored one is not migrated — it opens the new tab. A stored `schedules`, the section's id before Schedules became Routines, is
  read as `routines` (`startSection` in `lib/deepLink.ts`, which `App.tsx` calls), so that device keeps its place.
  A `?session=` deep link outranks both and forces
  `sessions` (see the URL-param note below);
  `dashboard.account` (the account picked in the header, an `accountUuid` or null for all — see
  [account-header](account-header.md#several-accounts-the-switcher); one this machine does not list is ignored, not dropped);
  `dashboard.layout` (which of the five shapes the switcher was left on — the shape note
  below, and [settings](settings.md); guarded by `isLayout` inside `resolveLayout`, so a
  stale or hand-edited value falls back to `board`);
  `dashboard.chatFilter` (the chat drawer's all/text/you filter — see [chat](chat.md); validated
  with `isChatFilter` on read, so a stale value falls back to `all`);
  `dashboard.analyticsView` (the Analytics tab's own facets) and
  `dashboard.analyticsLayout` (which of that tab's two shapes the switcher was left on,
  a bare `AnLayout` string guarded by `isAnLayout` on read — both see
  [analytics](analytics.md));
  `dashboard.answerToken` (same JSON shape, but read through `useAnswerToken`'s shared store rather than `usePersistedState`, so every reader sees one
  write — see [remote-answer](remote-answer.md)); `configs.scope`,
  `configs.type` (which of the type column's rows the item column is showing),
  `configs.item` (the open item's entry key, so a reload reopens its file column) and
  `configs.collapsed` (see [configs](configs.md) — all four resolve during render,
  so a scope that aged out, a type the filter emptied, an item that no longer exists and a sub-group that no longer exists
  fall back rather than stranding the page; a stale `configs.item` opens nothing);
  `management.gitLayout` (which of Inbox | Matrix | Inspector | Branches the Git switcher was left on, a bare string read through `parseGitLayout`; a stored
  legacy `cards` / `table` / `triage` reads as `inbox` (the default) and the next pick overwrites it; a phone draws Inbox without overwriting a stored
  `matrix` — see [git-view](git-view.md));
  `management.projectsLayout` (which of Management › Projects' three shapes, Tiles | Columns | Lists, the switcher was left on, a bare `ProjectsLayout` string
  guarded by `isProjectsLayout` on read, default `tiles`; per device, an `OWNED_KEYS` entry so Reset sweeps it, no Settings picker; unlike Git's, it is never
  coerced on a narrow window — see [configs](configs.md));
  `management.gitInboxFilter` (which level tile the Git Inbox was left filtering on, read through `gitInboxFilter`, so anything but `all` or a level
  falls back to `all`; in `OWNED_KEYS` — see [git-view](git-view.md));
  `management.gitInspectorRepo` (which repo the Git Inspector was left on, its `dirName` string or `null`; one no longer listed falls back to the top-ranked
  repo during render without being overwritten, and the next pick replaces it; in `OWNED_KEYS` — see [git-view](git-view.md));
  `management.codegraphLayout` and `management.codegraphInboxFilter` (retired with the CodeGraph sub-view: nothing reads or writes them, but they stay in
  `OWNED_KEYS` so Reset clears what a device that used it kept);
  `usage.historyDays` (Usage › History's 7d / 30d / 90d range, read through `historyDays`, so any other value falls back to 7; in `OWNED_KEYS` — see
  [usage-tab](usage-tab.md#the-history-view));
  `management.syncRuns` (the Git Sync runs this device launched, keyed by repo — see [git-view](git-view.md); live state, so Reset leaves it);
  `dashboard.releases.lastSeen` (the newest release this browser has seen, a raw version string, not JSON, that ui-kit's `useWhatsNew` reads and writes
  under `LAST_SEEN_KEY` from `lib/releases.ts` rather than through `usePersistedState` — see [releases](releases.md); in `OWNED_KEYS`, so Reset clears it, and the next load reseeds the newest without a dot).
- **Client-only, zero deps** — no backend, and nothing here is shareable/bookmarkable by
  design. The URL params in the app are the opposite of persistence: `?session=<id>`, the
  deep link a tapped push notification opens (`lib/deepLink.ts`, put in ntfy's `Click` header
  by `server/lib/notify.ts` — see [push-notify](push-notify.md)). `deepLinkSession()` reads it
  once, memoises the answer for its two callers (`AppShell` picking the section,
  `SessionsView` opening the drawer), and strips it from the URL via `history.replaceState`,
  precisely so a refresh or a bookmark does *not* replay it. Its sibling `?view=git` is the same kind of one-shot: Lookout's Git pending tile opens it,
  `deepLinkView()` reads it from the same single memoised parse (so neither caller can strip the other's param first), and `App.tsx` forces the
  `management` section and sets `managementTab` to `git` — once per load (`takeDeepLinkTab`), and not at all when a `?session=` beside it wins.
  `?view=routines` is the third: it lands on the Routines section instead, on Jobs, or on Runs when the link carries a run (`routinesTab`). A failed
  routine run's push adds `&run=<id>` (`server/lib/notify.ts` `routineClickUrl`): `readRunParam` takes it in the same single parse, behind a
  `[A-Za-z0-9._-]{1,128}` shape check, `deepLinkRun()` keeps answering after the strip, and Routines › Runs opens with that run's fold open.
  See [routines](routine-runs.md#notifications). `?view=usage`, a usage-limit push (`server/lib/notify.ts` `usageClickUrl`), lands on the Usage section and
  has no sub-view to set.
- **Which of the five shapes draws the list is deliberately NOT in `dashboard.view`.** It
  used to be a `View` field, which made one click in the switcher the shape every future load
  opened in. The shape is not a filter, and it does not belong in the object the filters are
  persisted in. It now works exactly like the section does, one key over:
  `dashboard.layout` (a bare `Layout` string) is **always written** by the switcher, and
  `defaultLayout` in `dashboard.settings` (see [settings](settings.md)) decides whether a
  load reads it back. `resolveLayout(settings.defaultLayout, stored)` — pure, in
  `lib/settings.ts`, unit-tested — is the whole rule: a concrete shape wins outright and the
  stored value is not consulted; `last` (the default) replays it; `last` with nothing or junk
  stored lands on `DEFAULT_LAYOUT` (`board`), the fail-open `isLayout` gives it. Resolved in
  `SessionsView`'s `useState` initializer, so there is no flash of the wrong shape.
  Writing the key even while a concrete shape is pinned is deliberate: flipping the setting
  back to **Last used** then resumes from the shape you were actually using, not from a value
  frozen when you pinned one.
  ⚠️ `'last'` is a *setting* value only — it is **not** in `LAYOUTS`, which is the toolbar's
  own button list. The picker's options are the separate derived `LAYOUT_OPTIONS`
  (`'last'` prepended to `LAYOUTS`, the shape `LANDING_OPTIONS` has), so the switcher stays
  five buttons while the picker and the validator still cannot drift from it.
- **The phone draws three of the five.** List is a seven-column table and Split is a
  two-pane master/detail, and neither survives a 375px measure, so under `md` (768px)
  (`hooks/useNarrow.ts`, mirroring the narrow block in `styles.css`) the switcher offers
  board, tiles and triage only. Two *different* coercions, deliberately:
  - `drawableLayout(layout, narrow)` (`lib/filterSort.ts`) changes only what is **drawn**.
    `dashboard.layout` goes on saying `split` while a narrow window draws the board, so
    widening the window — or opening the same board on the laptop — comes straight back to
    the shape you were using, with nothing to re-pick.
  - `layoutForWidth(defaultLayout, narrow)` (`lib/settings.ts`) is **written back**, by an
    effect in `SettingsView`. The picker on a phone lists `layoutOptions(true)`, and a
    `<select>` holding a value none of its options carry renders blank — so a `list`/`split`
    default becomes `board` on that device. The setting is per-device already, which is what
    makes the rewrite affordable.
  Both are pure and unit-tested (`test/sessions/filter-sort.test.ts`, `test/settings/client-settings.test.ts`);
  `clampSettings` stays width-agnostic and keeps accepting all six picker values, so a blob
  written on a laptop still validates on a phone.
- **Analytics keeps the same split, one key over.** Its shape is `dashboard.analyticsLayout`,
  separate from `dashboard.analyticsView` for the reason `dashboard.layout` is separate from
  `dashboard.view`: a shape is not a filter. Two differences from the Sessions side, both
  because the section is smaller: there is **no `defaultLayout` setting** for it — a stored
  shape is always replayed, with `isAnLayout` failing open to `split` — and the width
  coercion has only the `drawableAnLayout` half. Nothing is written back, because nothing
  pins the tab's shape from Settings.
- **The phone draws one of Analytics' two shapes.** Split is a two-pane master/detail there
  too, so under `md` (768px) `anLayoutsFor(true)` is tiles alone and `drawableAnLayout('split',
  true)` draws tiles while the key goes on saying `split`. With one shape left, the switcher
  is **dropped from the markup entirely** rather than left as a lone tab that switches to
  itself — the row is then the count and the filter/sort track, which is what it was before
  the switcher existed.
- **Not persisted:** which cards are open (`SessionsView.tsx` `expanded`) and the split
  view's inspected session (`splitId`), the open chat drawer (`SessionsView.tsx` `chatId`, seeded from the deep link above), and the
  [launch panel](spawn.md) (`SessionsView.tsx` `spawnOpen` — a one-shot form, not a view
  setting), and on Analytics the inspected report and open tiles (`AnalyticsView.tsx`
  `selectedId` / `expanded`) stay ephemeral — session IDs churn, so restored expansions and
  drawers would mostly be stale.
- **Clearing them all** — Settings → Local › Reset this browser removes every key listed above
  (`OWNED_KEYS` in `hooks/useSettings.tsx`) **except `dashboard.answerToken`** and `management.syncRuns`, and restores the
  defaults — in a mounted `usePersistedState` holder too (`lib/persistedReset.ts`), so the always-mounted Configs scope reads Global at once rather than
  after a reload. The token is kept on purpose: it is a credential
  rather than view state, and Reset is not a sign-out, so clearing it would silently disarm every route behind the write gate for a browser that needs the token (see [remote-access](remote-access.md#who-may-write)). It
  touches nothing on the server and nothing in `~/.claude`. Add a view-state key here and it belongs in that list too; the test in
  `test/settings/client-settings.test.ts` fails if it is missing. It finds keys by scanning for `usePersistedState('<key>'` calls, and also the first argument of every
  `localStorage.setItem(` and every `storageKey:` handed to a ui-kit hook, a literal or a `const` it resolves — which is how it sees `dashboard.releases.lastSeen`.

<!-- docs-sync:
  sources:
    - client/src/hooks/usePersistedState.ts
    - client/src/lib/persistedValue.ts
    - client/src/App.tsx
    - client/src/components/SessionsView.tsx
    - client/src/components/Toolbar.tsx
    - client/src/components/settings/SettingsView.tsx
    - client/src/lib/filterSort.ts
    - client/src/lib/settings.ts
    - client/src/lib/analyticsFilterSort.ts
    - client/src/components/analytics/AnalyticsView.tsx
    - client/src/hooks/useSettings.tsx
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
