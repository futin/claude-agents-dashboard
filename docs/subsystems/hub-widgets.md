# Hub widgets

The dashboard serves three tiles to **Lookout**, the sibling hub app that polls any app answering its widget catalog contract v1 at `GET /api/hub/widgets` and
draws one tile per widget. The contract is defined in Lookout's own design spec, §5 (`../lookout/docs/superpowers/specs/2026-10-07-lookout-design.md` in the
sibling checkout). The dashboard does not hand-build it: [`lookout-widgets`](https://github.com/futin/lookout-widgets) derives every path, stamps `updatedAt`,
parses params and validates every reply with Lookout's own validator before it leaves the server. The design record is
[the producer spec](../superpowers/specs/2026-10-08-lookout-widgets-producer-design.md).

Code: `server/lib/hub-widgets.ts` (declarations), `serveHub` in `server/api.ts` (one request), the `/api/hub/` mount at the top of `createRequestListener` in
`server/index.ts`.

## Routes

| Route | Answer |
|---|---|
| `GET /api/hub/widgets` | the catalog: `app.name` "Claude Agents Dashboard", no icon, and the widgets below |
| `GET /api/hub/widgets/:id` | one widget's data; 404 `{ error: 'unknown widget <id>' }` for an id not in the catalog |
| `GET /api/hub/widgets/:id/params/account/options` | the [account choice](#the-account-choice) of `usage` and `sessions`: `{ options: [{ value, label }] }` |
| `POST /api/hub/widgets/...` | action paths — the write gate first (a caller it refuses gets its 403, [who may write](remote-access.md#who-may-write)), then always 404, since no widget declares an action; a body over the 64 KB cap is a 400 that closes the connection, like every other bad-body route |

A path under `/api/hub/` that the package does not own (`/api/hub/other`, a `PUT`) falls through to the ordinary route table exactly as before: the listener
re-enters itself once with the request marked. Every POST under `/api/hub/` runs the write gate (`refuseWrite`) before its body is read, so a refused
caller never reaches the package or the fall-through. A POST body that is not JSON, or empty, reaches the package as `undefined`. A POST body over the 64 KiB
cap (or one the client aborted), anywhere under `/api/hub/`, is answered 400 with the connection closed before the package or the fall-through is reached.

## The widgets

**`usage`** — gauge, "Claude usage", refreshed every 60 s (the usage cache's own age). Declared only when `SHOW_USAGE` is on, so with it off the catalog
holds `sessions` and `git` alone and `/api/hub/widgets/usage` is 404.

| Source (`defaultUsage()`, the default [account](accounts.md)'s limits, or `accountUsage()` of the [chosen one](#the-account-choice)) | Served |
|---|---|
| `fiveHour.utilization`, `fiveHour.resetsAt` | bar "5-hour", `resetsAt` only when non-null |
| `sevenDay.utilization`, `sevenDay.resetsAt` | bar "Weekly", `resetsAt` only when non-null |
| a window with `utilization: null` | no bar for it |
| `usage: null`, or any status but `ok` | 500 `{ error: 'usage <status>' }` |
| `ok` with both windows null | 500 `{ error: 'usage has no windows' }` |

**`sessions`** — list, "Sessions", refreshed every 10 s, tile `open: "/"`. One row per session from `scanSnapshot(config)` (`lib/scan-snapshot.ts`), the same scan `/api/sessions`
serves, so the two routes cannot disagree about a row's status; the row count is that scan's `MAX_SESSIONS` cap, and no `total` is sent.

| Session field | Row field |
|---|---|
| `id` | `id` |
| `sessionName ?? project` | `title` |
| `accountUuid`, `gitBranch`, `model`, `contextPct` | `subtitle`: `<account> · <branch> · <model> · ctx <rounded>%`, a null branch or an empty model (`''` before the first assistant record) left out |
| `working` / `question` / `incomplete` / `idle` | `status`: `running` / `warn` / `error` / `idle` |
| `id` | `open`: `/?session=<encodeURIComponent(id)>`, the board's deep link |

The account's name leads the subtitle because Lookout cuts a long one at its end. It is "Unknown account" for a session no listed account claims, and is left out
of a tile set to one account and of a row without the field, which is every row on a machine that knows one account.

**`git`** — list, "Git pending", refreshed every 30 s, tile `open: "/?view=git"` (Management › Git). One row per pinned repo that has something
pending, from `readGitStats(config)` — the same single-flight, memoised read Management › Git draws, so the tile and the tab agree. A clean repo has no row,
an empty list draws Lookout's "Nothing here", and no `total` is sent. Every data read (not a catalog read) calls `markGitWatched()`, so a placed tile keeps
the background fetch running while `gitFetchSecs > 0` — see [git-stats](git-stats.md).

| Repo state | Row |
|---|---|
| `ok` with uncommitted files, or ahead, or behind | `title` the repo name, `subtitle` `<N> changed · ↑<ahead> · ↓<behind>`, each zero part left out |
| behind anything (`↓` > 0) | `status: warn` — a pull is due |
| changed or ahead only | `status: running` |
| `missing` / `not-git` / `error` | `status: error`, `subtitle` `folder missing` (`folder unknown` for a pin with no path) / `not a git repo` / `timed out` (a message matching "timed out") / `git error` |

Ahead and behind sum two comparisons: the local trunk against `origin/<trunk>`, and the current branch against its upstream. The upstream half is skipped when
that upstream *is* `origin/<trunk>` (it would count the same commits twice) and when it is gone (`counts: null`); a branch with no upstream adds nothing. Rows
are ordered pull, then push, then unreadable, each group in pin order, so a small tile's two rows show the most urgent first. `id` is the repo's `dirName`.

## The account choice

`usage` and `sessions` each declare one optional param, `account` ("Account", a `choice`), so Lookout's Tile settings can bind a tile to one of this machine's
[accounts](accounts.md); two usage tiles then show two accounts side by side. The options are `machineAccounts()` without the
[removed](accounts.md#removing) ones, in number order, `accountUuid` as the value, so a
rename does not break a tile, and the name as the label. They are loaded on request because the catalog is built once, at server start: an account added or
renamed later is offered without a restart. The choice is therefore declared on a machine with one account too, where leaving it empty is right.

| `account` | `usage` | `sessions` |
|---|---|---|
| absent or empty | the default account's limits | every account's sessions, each row naming its own where the machine knows several |
| a listed account | that account's limits; without a login here it is 500 `usage signed-out` | that account's sessions, filtered before the row limit |
| anything else | 500 `{ error: 'unknown account' }` | the same, before any scan |

`createDashboardHub` checks the value itself: the package lets any value of a loaded choice through, and `scanSnapshot` ignores an account it does not know and
returns every session, which would put other accounts' sessions under one account's title. The scan's filter is the only one on the rows. On a machine with one
account they carry no `accountUuid`, so a second filter here would empty the tile.

A [removed](accounts.md#removing) account passes the check, though it is no longer offered: a tile placed before the removal keeps showing its sessions, and its
usage reads signed out.

## Why a usage failure is a 500, not a 0 % bar

A fabricated 0 % would read as real data — "you have used nothing" — which is the one wrong answer a usage tile can give. A 500 is a poller error to Lookout:
a tile that already has a good gauge keeps drawing it and turns **Stale** with its age once three intervals pass without a success; a tile that never had one
shows "No data yet" with "Claude Agents Dashboard answered 500". The reason stays readable to anyone curling the route.

## The dependency exception

`server/` is otherwise Node built-ins only. `lookout-widgets` is one of two named exceptions (`.claude/CLAUDE.md`, "Keep new deps out of `server/`"; the
other is `release-kit`, see [releases](releases.md)): it has no runtime dependencies of its own and is pinned to a git tag,
`github:futin/lookout-widgets#v0.1.0`, with `dist/` committed so nothing builds at install. `test/guards/server-deps.test.ts` holds both ends: every bare import
under `server/` must be one of the named packages, and `package.json` must pin `lookout-widgets` to that literal tag and `release-kit` to any exact
`vX.Y.Z` tag (`isExactKitPin`). The package makes no network calls, so
`test/guards/outbound.test.ts` is unchanged.

## Adding a widget

1. Declare it in `createDashboardHub` (`server/lib/hub-widgets.ts`): an id, a title, a `render`, `refreshSeconds`, and a `load` that returns the render's
   shape — the package's README lists them. Feed it through an injectable getter, as `usage`, `sessions`, `git` and `accounts` are.
2. Add a mapping test to `test/infra/hub-widgets.test.ts` with fixture getters.
3. The `checkWidgets` case at the top of that file already fetches the catalog and every widget through the handler and validates them against the contract.
   A widget with a required param needs a case there.

The package also supports actions (a POST route per declared action, with confirm and text input). None are declared here on purpose: the tiles only read
data the dashboard already exposes. The write gate already sits in front of every hub POST (`serveHub`), so an action declared later is gated from the
day it lands; `test/api/api-write-trust.test.ts` sends one an untrusted caller.

<!-- docs-sync:
  sources:
    - server/lib/hub-widgets.ts
    - server/lib/scan-snapshot.ts
    - server/api.ts
    - server/index.ts
    - shared/gitUpstream.ts
    - test/infra/hub-widgets.test.ts
    - test/guards/server-deps.test.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
