# Sessions — live monitor, status machine, subagent detail

The default section: every Claude Code session, refreshed on the interval the Settings
page sets (3s by default), sorted most-recent-first. Everything is derived from the
transcript files on disk. `useSessions` also carries the per-device scan knobs as query
params, so a changed row count or window takes effect on the next tick. A tick that finds the previous scan still out is
skipped (`createPollSeq`, `client/src/lib/pollSeq.ts`), so a slow scan can never land after a newer one and step the board backwards. Only a request settling frees
that skip, so each one carries a 30s bound (`pollFetch`, the same file): a hung scan fails there, the rail's foot turns to `disconnected — server stopped?`, and the next
tick's success turns it back. The Routines polls, the PR card and the chat drawer use it as well.
The Sessions-side polls — `useSessions`, spend, and the drawer's chat, detail, PR, pending-reply and fallback-row (`useLiveSessionRow`) polls — pause while the tab is hidden and poll at once on
return (`startVisiblePoll`, `client/src/lib/visiblePoll.ts`), so a forgotten or backgrounded tab stops costing the server a scan every 3s. `useSessions` keeps
polling hidden only while Settings → Local › Notify this browser is on (`SessionsView` passes `whileHidden`): the browser banners ride that poll, and their
whole point is a tab you are not looking at (`docs/subsystems/push-notify.md`). GitView's `useSessions` and all the others pause unconditionally.

A time the server sent is compared with `serverNow()` (`client/src/lib/serverClock.ts`), never with `Date.now()`, so a phone whose clock is a minute off shows
the same ages, durations and resets as a laptop whose clock is right. The difference comes from the `Date` header every answer carries: `boundedFetch`, which every
read goes through, notes it on arrival. Under 2s counts as none, because the header has whole seconds only. `Date.now()` stays for timing the browser's own
events; `test/guards/server-clock.test.ts` lists the files that do, each with its reason, and fails on any other read. The Git page's fetch
countdown reads the same clock; only its 30s re-read, a timer of the browser's own, is read against `Date.now()` (`docs/subsystems/git-view.md`).

A scan that throws on the server answers 200 with `error: true` and no rows; `useSessions` keeps the last good rows instead (`acceptSessions`,
`client/src/lib/sessionsPoll.ts`), takes only `launching`, `usage` and `usageStatus` from the new body, and the rail's foot reads `scan failed — showing the last
good snapshot`. With no good snapshot yet the board says the scan failed instead of "Loading…", and GitView's Sync tracking never sees the empty list.

## The page

Two columns on the broad wrap (`SessionsView.tsx`): the list, in one of five **views**, and
a 320px **aside** carrying the Board card. Below `2xl` (1536px, the lock) the aside moves
above the list; **below `md` (768px) the card is replaced outright** by one pinned bar —
see §The phone strip.

The aside carried an **Account** card above it until the rate windows moved into the
shell's header chip: they are true of the account wherever you are standing, not of this
board, and reading them should not mean being on Sessions. See
[account-header](account-header.md).
- **Aside · Board** (`AsideBoard.tsx`) — the clock, the [origin badge](remote-access.md), the counts (active, need you, rows shown, `claude` processes), the
  [remote-answers switch](remote-answer.md), and the one write action, **New session** ([spawn](spawn.md)). "Active" and "Need you" cover the polled rows: the
  picked projects and the picked account, up to the row limit, which the card says under its title. The toolbar's Status and Active filters do not change them.
  "Claude processes" alone is the whole machine. Nothing here filters or orders the list — that is the toolbar's job, which is the whole point of the split.
- **Aside · the phone strip** (`sessions/AsideStrip.tsx`) — the same card below `md`
  (768px), collapsed into one bar. See §The phone strip.
- **Toolbar** (`Toolbar.tsx`) — one row: the labelled view switcher on the left; on the
  right one shared track with the filter button, the `Sort: <key> (asc|desc)` label and the
  sort button. Both buttons open a popover (`Popover.tsx`: outside click and Escape close
  it, only one open at a time). The filter button is raised only while a filter is set, and
  then carries a count badge — the raised state means "something is hidden", not "this is a
  button". See §Filter + sort toolbar.
- **The five views** (`components/sessions/`) draw the same filtered, sorted array:
  - **Board** — three columns by what the session wants from you, *Needs you* · *Working*
    · *Quiet*, from `lib/triage.ts`'s `triageGroups`: a hold (or a terminal question)
    outranks the status, so a working session with a permission dialog open sits under
    *Needs you*. A card per session; the open one shows the expanded body inline.
  - **List** — one table; the open row expands underneath itself across every column. Columns: Session (title and pills) · **Project** (`repo ??
    project`, branch under it) · **Model** (`modelLabel`: `claude-opus-5-5` → `Opus 5.5`, date stamp and `[1m]` dropped, an unparsed id shown as is) ·
    Context · Spent · State · Activity · Last · Chat. Widths key on the table, not the viewport (container queries on `.s-card.ledger` — the aside and the Width
    setting decide the table's width). Under 950px the Project column collapses to 0px (not `display:none` — an open row's
    `colSpan={10}` would revive it as an unsized phantom) and the Session cell's `.repo-sub` line carries repo and branch, since
    the fixed columns alone sum to ~715px. From 1200px the text columns take percentage widths and
    Session, the one unsized column, takes what is left; before that it took every spare pixel and a wide table drew the rest as a clump on the right.
  - **Split** — a compact list and one inspector (title, meta, Context and Now tiles, then
    the expanded body). The first row is inspected until one is clicked.
  - **Tiles** — every session a metric card with its context percentage as the figure; the
    open tile spans two columns.
  - **Triage** — *Needs you* as hero cards with the hold named and one action (the chat
    drawer), then compact *Working* and *Idle* lists. Nothing expands here.

  Which of the five is showing is **not** persisted: `SessionsView` seeds a plain
  `useState` from Settings › Local › Display → **Default session view**
  (`defaultLayout`, default `board`), and the switcher changes it for as long as the page
  is open. A reload lands back on the setting — trying a shape out costs nothing and never
  silently becomes what every future load opens in. Which cards are open is not persisted
  either (see [view-persistence](view-persistence.md)).

## What a session shows

The atoms in `sessions/atoms.tsx`, in every view that has room for them:

- **Status dot** — one of four states ([session-status](session-status.md#the-status-machine-the-left-dot)).
- **Name + git branch** — a named session leads with its custom title and demotes the
  project to a pill; an unnamed one leads with the project itself (basename of the
  transcript's *first* `cwd` — where the session was launched, not where its shell has
  since wandered). Either way the row also carries its `gitBranch`. A session launched in a linked git worktree also carries `repo`, the main
  checkout's name (`server/lib/worktree-repo.ts`: the worktree's `.git` file, whose `gitdir:` must sit in a dir named `worktrees` — the same rule
  `unlistedReason` hides worktrees by — so a bare `proj.git` or a `--separate-git-dir` `/gitdirs/proj` names `proj` too; else the
  `.claude/worktrees/<n>` / `.worktrees/<n>` path shape once the worktree is deleted). `project` stays the worktree folder — pins key on it, and it is the title of a session
  without a name, which tells two worktree sessions of one repo apart. The Project filter files the row under
  `pickerProject` instead, the server's `pickerProjectOf` answer per row (the repo for a worktree, `null` for a dir Claude made for itself);
  `filterProjectOf` reads it and falls back to `repo ?? project` only for an older server. Everywhere else a session's project is named — the pill in every view
  and in the chat drawer, the drawer's Project fact (its tooltip is the full path), the List view's Project column and the sort by name — it is the repo, through
  `projectName` (`client/src/lib/projectName.ts`); `test/guards/project-label.test.ts` fails on a bare `.project` there.
- **Model + CLI version** — what the session is running. Every view shows the model through `lib/modelLabel.ts` (`Opus 5.5`); only the chat drawer's
  facts panel keeps the full id, the one place with room for it.
- **Surface pill** — where the session lives, when that isn't the obvious answer. A headless
  spawn appears in no other list, which is worth saying on the row rather than leaving to be
  rediscovered. `scan.ts`'s `sessionSurface` reads the transcript's own `entrypoint`: only
  `sdk-cli` (a headless `-p` run, which is what a [dashboard spawn](spawn.md) is) and
  `claude-agents-dashboard` (the same spawn under `SPAWN_OWN_ENTRYPOINT`) earn a
  `dashboard` pill, and everything else — an unrecognized or absent value included — is
  `local` and prints nothing at all. The fail direction is deliberate: under-claiming loses a
  pill, while a wrong `dashboard` would say a session is invisible to the desktop app when it
  is sitting in its sidebar. Two flags on a `dashboard` row change what it prints (`surfacePill` takes the whole session, so no render site can forget
  them): a `desktopOwned` row — imported into the desktop app, not yet continued there — prints nothing, since the pill's claim that no other list has the
  session stopped being true at the import, and a `handOverFailed` row reads `hand-over failed` instead.
  `lib/surface.ts` supplies the label and tooltip, and the pill has
  no handler of its own — clicking it toggles the row like the rest of `.r1`. Which surface
  can continue what is mapped in [session surfaces](session-surfaces.md). A row whose folder was removed reads `worktree gone` or `folder gone` in its place
  ([§What the dashboard says about it](session-surfaces.md#what-the-dashboard-says-about-it-the-dashboard-pill)). Triage's Working and Idle rows and Split's list
  print no surface, but they do print this one (`GonePill`).
- **Context bar + %** — current context tokens ([an estimate right after a compaction](session-status.md#the-context-figure-after-a-compaction-is-an-estimate)) vs. the session's window. No record on disk names that window, so it is inferred (#159). The model
  maximum is 1M once context has passed 200k — live, or at the session's newest compaction, whose `compact_boundary` `preTokens` `compact-history.ts`
  finds as it finds [the title](session-detail.md#custom-session-titles) — or when the model id carries `[1m]`. Otherwise it is the model's native window: 1M
  for Opus, Sonnet, Fable and Mythos from 4.6 on, 200k for Haiku, anything older and any id that doesn't parse. The id is the session's own model attachment
  (`{"type":"attachment","attachment":{"type":"model","identity":{"modelId":"claude-opus-5-5"}}}`, newest wins, found by `model-identity.ts`), else
  `message.model`. That maximum is then capped at the session's own `autoCompactWindow` — an `env` `CLAUDE_CODE_AUTO_COMPACT_WINDOW` first, then
  `modelSettings[<model id>].autoCompactWindow` (tried as given, then without `[1m]`), then the top-level setting — read by `compact-window.ts` from its
  user, project, local and managed settings files, as Claude Code caps it (the user file is the `settings.json` of the session's own
  [login folder](accounts.md#login-folders): the account of its newest dashboard launch, else the owner its transcript names, else the folder the
  server reads, #890) — unless context has already passed the cap, which proves it is not in force.
  Missing the per-model entry is what put an Opus 5.5 session at 201k on a 1M gauge: the top-level 200k was the only cap read, and 201k "proved" it gone.
  The settings are pinned per transcript the first time they are resolved, because a session loads its settings once, at start: a later edit moves only
  sessions first seen after it. Nothing is pinned, and a pin there is stays, while one of the files, a login folder, the launch log or the transcript could not be read (#949).
  What the server has no permission to read does not hold the pin up, because waiting does not help there: a settings file counts as empty, and without the launch
  log the pin goes by the transcript's owner until the log can be read. Only a login folder it may not read, or one whose `.claude.json` is no JSON (half-written, or
  damaged), still stops the pin of an account found in no other folder. A session that moves to an account in another login folder is pinned again, because that took a new start there. The pins are bounded: a transcript `readTranscript` finds gone drops its pin, and past `FROZEN_MAX` (4096) the least
  recently read pin is evicted, so that transcript re-resolves on its next read as one first seen after a restart does. The parsed settings files are bounded the same way (`SETTINGS_FILES_MAX`, 4096, #948): one that was evicted is read again. The model is not pinned, so a `/model` switch moves the cap with it. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the dashboard's own env overrides all of it. Turns orange/red as it
  fills.
- **Spent** — the tokens the session has used, the same figure as the drawer's [Tokens spent](chat.md#tokens-spent) card; `—` until the first answer.
- **Activity line** — the most recent tool call (e.g. `Edit server.ts`,
  `Task Explore: map the codebase`).
- **Task pill** — `7/13` with a mini bar, when the session has built a task list (`TaskCreate` / `TaskUpdate`); a finished list reads `13/13 ✓`, dimmed.
  `TaskPill` renders at **three** sites: last inside `Tags` (Board, Split, Tiles, and Triage's *Needs you* cards), last in `ListView`'s `.name` cell, and
  after the name/branch in Triage's Working and Idle rows (`QRow`) — the last two draw their pieces themselves and never use `Tags`. `QRow` keeps the pill at
  every width, while it drops the branch, gauge and age on a phone, because progress is what a working row is scanned for. It carries no handler, like the other pills, and nothing at all for a session without tasks. The list is in
  [session-detail](session-detail.md#the-task-list-and-why-it-folds-the-whole-file).
- **Relative time** — since the last conversational message.
- **Chat button** — the one way into this session's [chat drawer](chat.md), and the place
  it names a hold. It stops the click from reaching the card it sits in, so opening the
  drawer never also toggles the row.
- **Continue on …** — on a session its account cannot carry on: [another account takes over](accounts.md#starting-and-continuing), or gets a copy.
- **Stop control** — a `stopping…` badge beside the activity line, plus a two-stage
  `Stop session` → `Really stop?` pair (and `Force stop` once stopping) in the expanded
  body (`sessions/Expanded.tsx`, shared by every view that opens a session) and in the
  [chat drawer](chat.md)'s sidecar — both render `sessions/SessionStopControl.tsx`. It renders
  only for a session carrying `Session.stopState`, i.e. one this server still holds a
  child handle for; `lib/stopControl.ts` decides every branch. Absent for every other
  row, deliberately — see
  [spawn](spawn-lifecycle.md#stopstate-and-why-it-is-absent-rather-than-false). A live process this
  server holds no handle for (a restart, another launcher) carries `Session.processLive`
  instead and gets no Stop control — see [spawn](spawn-lifecycle.md#processlive-the-live-process-this-server-cannot-signal).

### The chat button is also where a session says it needs a human

Every hold routes to the same place — the drawer — so they share the one control rather
than competing as separate pills among the printed fields. `chatTab()` in `lib/holds.ts`
maps `holdKind` to a label, so the nearest thing to a blocked session wins — and that
precedence lives in one place, shared with the triage piles (*Needs you* is
the Board card's "Need you" count) and the browser notifications instead of being restated per reader:

| `Session` flag | Label | Tone |
| --- | --- | --- |
| `remoteQuestion` | `Answer` | amber, pulsing |
| `remotePlan` | `Plan?` | amber, pulsing |
| `remoteReply` | `Reply?` | amber, pulsing |
| `permissionWait` | `Allow?` | mustard, pulsing — answerable only in that terminal |
| none | `Chat` | outlined, no tint |

Mustard rather than amber for the last one keeps the "needs you, but not here" case visually
apart from the three you can act on from the phone.

### Phantom rows: a session that doesn't exist yet

Every view also renders `SessionsResponse.launching` — sessions [spawn](spawn.md) has
started but whose transcript hasn't appeared on disk yet — at the head of its list (the
Working column, on the board). They are a different kind of thing from every other row
here: nothing about them comes from a transcript, because there isn't one. Each carries
only what the launch request knew — project name, a 120-character prompt preview — plus a
state word: an ink `starting…` (the dot pulses in ink, since green already means working),
or red `failed` with the child's stderr tail, secrets redacted (or a synthesized reason) as the activity line.
Where the view draws cards, a phantom is a dashed one — the design's drop-target outline,
for a session that does not exist yet.

Three properties keep them from complicating the rest of this document:

- **Never interactive.** No chat tab, no expand, no hover lift — there is nothing to open.
  A row you cannot click needs none of the [status machine](session-status.md).
- **They disappear by themselves, with no client-side reconciliation.** `serveSessions`
  calls `adoptLaunched(ids)` with the freshly-scanned session ids *before* it calls
  `listLaunching()`, so the poll that first sees the real transcript is the same poll that
  stops sending the phantom. Those ids have passed the `?project=` filter, so a launch into a
  project the filter hides is asked about directly — `launchRowIds` (`scan.ts`) reads its
  transcript under the list's own skips — or it would sit `launching` until the 60s TTL (#471). The row is never rendered twice, and the client never has to
  match one against the other. **One exception, and it is why `LaunchingSession.resume`
  exists:** a [resume](spawn-resume.md#resuming-an-ended-session-resume) launch reuses an existing
  session id, so its transcript is already on disk and seeing it in a scan proves nothing —
  `adoptLaunched` skips those entries deliberately, or the first poll would delete them and
  swallow a failure before it could be rendered. They leave the store by TTL, `stopSession`,
  or a failure instead, and `SessionsView` drops a `launching` resume phantom (the real row
  *is* the progress indicator) while still rendering a `failed` one — `phantomRows` in `client/src/lib/filterSort.ts`.
- **They can outnumber the real rows only briefly.** A `launching` entry that nothing
  adopts is dropped after 60s; a `failed` one after 5 minutes. Both live in RAM only (the
  store in `server/lib/spawn.ts`), so a server restart clears them.

A launching entry also renders when the filtered session list is empty — a fresh dashboard,
or filters that exclude every real row, must still show the launch you just started, which
is why the empty state checks both lists.

Custom session titles and the expandable subagent detail are in [session-detail.md](session-detail.md). The status machine behind the left dot — the 2×2, its
overrides, the process-liveness gate and the signals — is in [session-status.md](session-status.md); which files become rows, and the listing, stat and tail
caches, are in [session-scan.md](session-scan.md).

## One account

With several [accounts](accounts.md), every row carries its account's badge, and an account [picked in the
header](account-header.md#several-accounts-the-switcher) leaves only its sessions. The poll asks for them (`?account=`, see
[session-scan](session-scan.md)), so the Board card's counts are that account's as well, and `onAccount` in `client/src/lib/accounts.ts` drops the others from the answer still on screen,
so they go at the click. While that answer holds only other accounts' rows the list reads *Loading…*, as it cannot say yet whether the picked account has any.
An account with none is named in the empty state, with a **Show all accounts** button. Launches still starting show under every pick, as they do under every
project filter, and an open chat stays open.

## Filter + sort toolbar

Controls above the list. All client-side but the Project facet, which also rides the poll as `?project=` (see [session-scan](session-scan.md)). The filter and sort halves write the one persisted
`View` (`dashboard.view` — see [view-persistence](view-persistence.md)); the switcher does
not, and is the one control here that survives nothing:

- **View switcher** — Board · List · Split · Tiles · Triage. Owned by `SessionsView` as
  ephemeral state (`layout` / `onLayout` props), seeded from the `defaultLayout` setting.
- **Filter popover** — *Project* (pills from `availableProjects`, the server's lookback-wide `projects`; "All projects" clears. A linked worktree has no
  pill of its own: it files under its repo's (`filterProjectOf`), and a scratchpad or scratch workspace has none at all), *Status* (multi-pick
  pills with the status dot; none picked = all), *Active in the last* (the
  `ACTIVITY_WINDOWS` pill switch), and **Clear all**, disabled when nothing is set.
  `filterCount` counts a facet once however many values it holds, and is the badge on
  the raised filter button.
- **Sort popover** — the four keys (recency / tokens / name / status) with a tick on the
  current one and a one-line hint (`SORT_HINT`), then Ascending / Descending. The track's
  label reads `Sort: Recency (desc)`.

Which cards are open is deliberately not persisted (session IDs churn).

## The phone strip

Below `md` (768px) the aside card costs most of a screen before the first session row — so
`AsideStrip.tsx` replaces it with one 48px bar that pins under the nav. The list then
starts roughly a thumb from the top.

The bar is one tap and a button:

| Part | Collapsed | Open |
|---|---|---|
| the tap | the *needs you* count as an amber pill, and the clock | `BoardBody` — the Board card's facts and the remote-answers switch, under a **Board** title |
| — | the square **+**, always on the bar | opens the [spawn](spawn.md) panel |

It had a second half — the rate-window percentages, opening onto the gauges — until the
account moved to the shell. Those are in the phone nav bar's chip now, readable from every
section rather than only from this list; see [account-header](account-header.md).

Two things are deliberate:

- **The panel is the card's own body**, not a second drawing of it. `AsideBoard.tsx`
  exports `BoardBody` (plus `hasBoard`, so neither shape frames an empty box on a cold
  load); the desktop card is a title and a wrapper around the same element. A field added
  to the card is on the phone for free.
- **`BoardBody` takes `launch={false}` here.** The strip's square **+** never scrolls away,
  so repeating **New session** inside the panel would be one action with two controls.

### Pinned: full-bleed, and travelling with the nav

Pinned, the bar goes edge to edge — `--body-pad` cancelled by a negative margin, radius to
0, the card's lift down to a hairline — so it reads as part of the nav rather than as a card
floating over the list. At rest it is an ordinary card on the board.

Where it pins never moves: `top: var(--mnav-h)`, the bar's resting height. When the bar
auto-hides, `.nav.hid ~ .maincol .s-strip.stuck` lifts the strip by exactly that much, so the
two are always edge to edge. `--mnav-h` is why the phone bar has an explicit height rather
than a padding sum — the pin, the lift and `useStuckStrip`'s threshold all resolve through
that one token.

**The lift is a `transform`, not a moving `top`.** Animating `top` matched the bar frame for
frame under scripted scrolling (`60/60 · 44/44 · 25/25 · 0/0`) and still lagged it visibly
in the hand: the bar animates a transform, which the compositor runs off the main thread,
while `top` is a layout property needing a layout and a paint every frame — and the main
thread is the busy one during a scroll. Same curve on paper, a gap under the bar in
practice.

That fixed pin is also what keeps the *pinned/not* test simple: `lib/stickyStrip.ts` reads a
zero-height **sentinel** parked at the strip's unpinned position and compares it against
`--mnav-h`, with a 2px hysteresis band so a sub-pixel layout cannot flip the class on a
motionless page. `useStuckStrip.ts` wires that to a frame-coalesced `scroll` listener on
`window` — below `xl` (1280px) nothing in the app is a scroll container, so the document is what
moves.

### Why the nav bar waits for `--body-pad`

The two events have to coincide. The strip pins once its own inset above the bar has
scrolled away — `--body-pad`, so **24px** of scroll (14 on compact density). If the bar left
earlier it would be gone while the strip was still flowing, leaving a band of empty board
where the bar had been, and the strip would only snap up and go full-bleed once you scrolled
the rest of the inset. So `useHideOnScroll` now holds the bar until `--body-pad` has actually
passed under it, which is also the more defensible rule on its own terms: before that, no
*content* has gone under the bar for it to be in the way of. Coming back has no floor — up
is always immediate.

Measured at the same scroll position in all three configurations: default `24 / 24`, compact
`14 / 14`, and 125% text scale `24 CSS px = 30 scroll px / 30`.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/transcript.ts
    - server/lib/model-identity.ts
    - server/lib/compact-history.ts
    - server/lib/compact-window.ts
    - client/src/components/SessionsView.tsx
    - client/src/components/Toolbar.tsx
    - client/src/components/AsideBoard.tsx
    - client/src/components/sessions/AsideStrip.tsx
    - client/src/lib/stickyStrip.ts
    - client/src/hooks/useStuckStrip.ts
    - client/src/hooks/useHideOnScroll.ts
    - client/src/lib/hideOnScroll.ts
    - client/src/lib/contextWarn.ts
    - client/src/components/sessions/atoms.tsx
    - client/src/components/sessions/BoardView.tsx
    - client/src/components/sessions/TriageView.tsx
    - client/src/lib/triage.ts
    - client/src/lib/holds.ts
    - client/src/hooks/useSessions.ts
    - client/src/lib/filterSort.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
