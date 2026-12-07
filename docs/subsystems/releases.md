# Releases

The dashboard shows its own release history: a version chip at the foot of the side rail, and behind it a **What's new** drawer listing every release,
newest first. The record is the checkout's annotated `vX.Y.Z` tags, which the release workflow cuts once a night from every releasing PR merged into
`main` since the last one ([ci](../workflows/ci.md) §Releases). Design: [the release pipeline spec](../superpowers/specs/2026-10-15-release-pipeline-design.md) §App.

Code: `server/lib/releases.ts` (points release-kit's memoised reader at the checkout), `serveReleases` in `server/api.ts`, and on the client [ui-kit](https://github.com/futin/ui-kit)
(pinned to `v0.4.0` as of 2026-10-29): its `useWhatsNew` hook, `VersionChip` and `ReleasesDrawer` own the read, the dot, the chip and the drawer. What is
this app's own: `client/src/lib/releases.ts` (the storage key), `client/src/components/ReleasesDrawer.tsx` (the wrapper adding the back gesture and `narrow`;
the notes are ui-kit's own renderer), the chip's placement (the `.rel-chip` wrapper, and its `narrow`, in `SideRail.tsx`), the wiring in `AppShell`
(`App.tsx`), the `--uk-*` token mapping in `styles.css` and its import of `ui-kit/styles.css` in `main.tsx`.

## `GET /api/releases`

Answers `ReleasesResponse` (`shared/types.ts`): `current` is the newest release tag reachable from HEAD and how many commits HEAD is past it, `releases`
every release tag, newest first. The client never sees that type at run time — ui-kit's `useWhatsNew` fetches the route and reads ui-kit's own
`ReleasesResponse` — so `test/guards/contract-types.test.ts` checks the shared type is assignable to ui-kit's, and `pnpm typecheck` fails when they part.
Parsing the tag messages (subject, notes, `Release-Type` / `Release-Scope` / `Release-PR` / `Release-Breaking` /
`Release-Items` trailers) is [release-kit](https://github.com/futin/release-kit)'s `createReleasesReader`, pinned to an exact `vX.Y.Z` tag (`v1.6.0` as of 2026-12-03) — the second of the two packages `server/` may import
(`test/guards/server-deps.test.ts`). It runs `git` and reads nothing else, so it adds no outbound call. A tag with no `Release-Type` trailer is the **baseline**:
where numbering starts, not a release of anything.

**Items.** Each release carries `items`, the PRs it shipped: none for the baseline, one for a tag cut per PR (built from its own trailers), and one per
`Release-Items` entry for a nightly rollup, in body order, each with its own type, scope, breaking flag, title, notes and PR link. A rollup has no
release-level `pr`. The field is optional in `shared/types.ts` only so a client can talk to a server older than release-kit v1.4.0.

Lightweight tags and names that are not exactly `vX.Y.Z` are ignored.

**The empty shape.** A folder that is not a checkout, a checkout with no tags, or any git failure answers `{ current: null, releases: [] }`, with 200.
The reader never rejects, so the route has no error branch. The Docker images land here: they carry no `.git` and no `git` binary
([docker](../workflows/docker.md#container-specific-behavior)).

**The memo** is release-kit's, not this repo's. One read per change, not per request. The key is the root, HEAD, plus the mtimes of `packed-refs` and `refs/tags` under the **common** git dir
(`git rev-parse HEAD --git-common-dir`):

- HEAD alone is not enough: a tag fetched or cut by hand moves no HEAD, and the release workflow tags `main` after the merge you already pulled.
- The common dir, not `--git-dir`: in a linked worktree `.git` is a file and the worktree's own dir holds no tags, so a tag cut from the main checkout
  would never move the key.
- `refs/tags` changes when a loose tag is added or removed, `packed-refs` when `git pack-refs` or `git gc` moves tags into it.

A key git cannot produce is never memoised, and neither is an incomplete read, so a transient failure is not pinned. Concurrent requests under one key
share one read. `overrideReleasesRoot` (a fresh reader, count reset) and `releasesReadCount` (the tag-listing `for-each-ref` launches, counted through
the git port) are the test seams over it.
`test/api/api-releases.test.ts` covers each of these through the real route table.

## The chip

ui-kit's `VersionChip`, placed by a `.rel-chip` wrapper div (the chip takes no class; its look is ui-kit's, and the rail passes `narrow` from `useNarrow`): `v0.3.0`, or `v0.3.0+2` when HEAD is two commits past the tag (`chipLabel`). No chip at all when `current` is null. It is the rail's last element: under the
live line on Sessions, sunk to the rail's foot on every other section, and the last row of the phone menu, where tapping it closes the menu as every rail
entry does.

**The dot.** A cyan dot sits in the chip while the newest release (the baseline counts) is above the version stored under `localStorage`
`dashboard.releases.lastSeen` — a raw version string, not JSON. Opening the drawer stores the newest, but only when it is above what is stored: a
checkout behind the one last opened never writes its lower version back (release-kit spec D17), so the releases between the two are not flagged again
when the newer checkout returns. A first visit, or a stored value that is not a
version, seeds the newest without showing the dot, so a fresh browser never flags the whole history as new. Storage that throws (a private window,
blocked site data) means no dot, never a crash. It is a per-browser convenience, not a record, and Settings Reset clears it like any other view
state — the next load then reseeds it, still without a dot.

## The drawer

Opened from the chip, which refetches first; the list is also fetched once on load. There is no poll — a new release reaches the server only when someone
pulls or fetches tags, and the chip is rarely looked at. Each entry: version, type badge (Feature / Fix / Performance), a separate Breaking badge, date,
the title without its `type(scope)!: ` prefix (the badge already says it), the notes as markdown when there are any, and `PR #N` when the origin is on
GitHub. A rollup — more than one item, or one item with no release-level PR — renders grouped instead: the version's badges and date, then one
heading per scope with each item's notes (or its title when it has none) and its own `PR #N`. A release with a single per-PR item renders exactly as before.
The baseline renders as a divider with its date: `Versioning starts here · v0.1.0`.

Full screen below `md` (768px), like the chat drawer, with the back gesture closing it; a 400px right-hand panel over the scrim from `md` up. Escape, the ✕
and a scrim click close it. It is rendered in `AppShell`, outside `.nav`: the phone menu hides itself with a `transform`, which makes it the containing
block of any `position: fixed` child, so a drawer inside it would be clipped to the menu.

Structure and layout are ui-kit's (`ui-kit/styles.css`); this app themes it by mapping ui-kit's `--uk-*` properties onto its own tokens on the chip and
scrim roots in `styles.css`. Badge colours are each status token on its own tint. The Breaking tint is 14% — at 16% daylight red measured 4.42:1 over
`--strip-hi`. `test/infra/releases-client.test.ts` pins the app-side wiring; ui-kit's own suite tests the logic.

## What is not here

No `git fetch` (the server reads only what the checkout already has), no GitHub API call, no `package.json` version. The GitHub Release pages are written by
the release workflow and are not read back.

<!-- docs-sync:
  sources:
    - server/lib/releases.ts
    - server/api.ts
    - shared/types.ts
    - client/src/lib/releases.ts
    - client/src/components/ReleasesDrawer.tsx
    - client/src/components/SideRail.tsx
    - client/src/App.tsx
    - package.json
  kind: subsystem
  verified: 592df526902e99858824ce751ba5b776996036d9
-->
