# Git view — Management › Git

The client half of Git Stats: the poll, the layouts, the keys and Sync with Claude. The payload it draws, and the reader and writer behind it, are in
[git-stats.md](git-stats.md).

## Client

Management › Git (`client/src/components/management/GitView.tsx`) draws the payload. `ManagementView` mounts it only while `managementTab` is `git`, so
the Projects sub-view and every other section run no poll.

**The poll.** `useGitStats` fetches on mount, then every **30s** while the page is visible; a `visibilitychange` back to visible polls at once and restarts
the 30s, and going hidden drops the timer, so a backgrounded tab makes no requests. The schedule is `startGitPoll` in `client/src/lib/gitPoll.ts`, written
against injected timer and visibility functions so `test/git/git-stats-client.test.ts` drives it with fakes; the hook only hands it `document` and `window`.
`startGitPoll` also reports when it next fires, which the hook exposes as `nextPollAtMs` beside `polling`. A `refresh()` asked while a poll is out queues one
more poll after it, so a poll that predates a fetch is never the last word: `createPollGate`'s `end()` hands its gate straight to the queued poll, so no third
poll can start beside that one. A `refresh()` poll — Local sync `now`, the poll after a Fetch all or a quick pull/push, and the one it queues — asks for
`?fresh=1`, so it never gets the server's shared copy of a read that predates what the user just did; the timer's, the visibility and the follow-up polls do
not. The mount's poll asks for `?stale=ok`, and on a `stale` answer the hook shows it, leaves `updatedAt` alone and polls again at once. Which URL a poll asks
for and what its answer does are `gitStatsUrl` and `gitStatsAnswer` in `gitPoll.ts`, beside `isGitStatsBody`. A failed poll keeps the last payload and sets
`error`. Before the first payload the body reads a muted "Loading…", as Management › Projects does; a first poll that fails turns it into "Couldn't load git
stats. Retrying every 30s."
Each request carries `pollFetch`'s 30s bound (`client/src/lib/pollSeq.ts`), so a hung one fails as any failed poll does and frees `createPollGate` for the next.

**The clock chip** (`GitClockChip.tsx`). The band has no right slot any more; at the right end of `.git-toolbar`, across from the layout switcher (under it on a
phone), sits one button holding two meters, SYNC (the 30s re-read) and FETCH (the server's timer), and a caret. Its readings are pure functions in
`client/src/lib/gitClock.ts`, and each takes the clock its times are in: SYNC runs on a timer of this browser, so it is read against `Date.now()`; the fetch
schedule is the server's, so FETCH and the early polls below are read against `serverNow()` (`client/src/lib/serverClock.ts`), as every age in the layouts is.
SYNC reads `syncing…`, `failed`, or the countdown; FETCH reads `fetching…` (payload running, or this tab's own POST out), `off`,
`…` (no schedule known), `overdue`, `0s`, or the countdown. When FETCH first reaches `0s` for a given `nextAtMs` the chip asks for one early poll 3s later, and
while a payload says a fetch is running it polls every 3s until it clears; both only while the tab is visible, since a hidden tab that kept polling would keep
the server watched forever. The chip opens a popover (`.git-pop`, dismissed by `useDismiss`, anchored to the chip's right edge and capped at `100vw - 32px`)
with two rows — **Local sync** (`now` = the old ↻) and **Fetch all** (`now` = `POST /api/git-fetch` through `useGitFetch`, then a poll) — and, under them, one
amber line per repo whose last fetch failed with anything but `lock`. The Fetch all key is disabled with a reason when the server wants an Answer token this
device has not stored, or after a token `403`, until the token or the write access changes. A refusal that lands after such a change, made while the POST was
out, is dropped, so it never blocks the new token.
A read-only network (`writeAccess: 'none'` from `GET /api/health`) outranks both: the key is disabled with `READ_ONLY_TEXT`, since no token could make the press
work (`fetchKeyState`). A press made before health answers can still meet that network: its `403 read-only from this network` reads as `failure: 'read-only'` (`fetchFailureOf`
through `refusalKind`) and shows the same `READ_ONLY_TEXT`, never the bad-token line, but leaves the key live: health is up to 15s old, so only another press
can tell that the network has become writable (`useGitFetch`).

**The layouts.** A `.seg` switcher offers `gitLayoutsFor(narrow)` and stores the pick per device in `management.gitLayout` (default `inbox`), read through
`parseGitLayout`; what is drawn is `drawableGitLayout`, so a phone draws Inbox while a stored Matrix waits for the next wide window
(`client/src/lib/gitLayouts.ts`). GitView hands every layout one `GitLayoutProps` (`gitLayoutProps.ts`: the repos in pin order, the sessions, the clock, the
Sync / Fetch / Quick pull and push /
Unpin / Open folder controls), so none fetches for itself, and they share `GitParts.tsx` (level dot, agent chip, `GitDv`, `GitDvBar`, `GitKeys`,
`gitTracked` re-exported from `shared/gitUpstream.ts`, `GitInBranchRow`):

| Layout    | Shape |
| --------- | ----- |
| Inbox     | the default. Four level tiles that filter on click (the pick kept per device in `management.gitInboxFilter`, swept by Settings › Reset; a stored value that is not a level reads as all, `gitInboxFilter`), then the loud repos (Needs you, Worth a look) as ranked panels with a verdict, the rest of the problems as steps and keys, and a closed-by-default branch list; All good and Can't read are one dashed box of lines |
| Matrix    | wide-only, and drawn in Sessions › List's table (a dot column, name over branch, hairline rules, `.cbtn`-shaped keys). One ranked row per repo against six columns from `client/src/lib/gitMatrixCells.ts` — Working tree · Push · Pull · Prune · Open branches · Fetched. Push and Pull name each branch with commits to move (trunk first, then the checked-out one), Prune counts `mergedCount`, Open branches is a `plain` count of unmerged ones with stale as a note; only `bad` and `meh` are pills, and any in the first four columns turns the row's Sync key primary (`matrixRowHasWork`), unless Sync is off for the repo. A header's second line counts repos with work in that column (`matrixHeaderCount`); a click, Enter or Space on the row opens that repo's branches as one expanded row; a dead repo is one `na` cell and Unpin |
| Inspector | the ranked repo list beside a pane for the picked one: four check tiles, Active and Stale branches, a footer of merged and stale counts, Open folder and the keys. The pick is kept per device in `management.gitInspectorRepo` (swept by Settings › Reset) and defaults to, or falls back to, the top repo; on a phone the pane stacks under the list and scrolls into view |
| Branches  | a board of every listed branch of every `ok` repo in four columns, first fit wins (`gitBranchColumn`): Agent on it, Stale, then a fifth No trunk column — drawn only when it holds a branch — for a repo with no trunk (`behind` null), Ready (0 behind), Drifting; non-`ok` pins fall into one note line with an Open Inbox link |

**The levels rule** (`client/src/lib/gitLevels.ts`, replacing the old triage grouping). Each repo is read into problems, each with a severity: **3** needs you
(a failed fetch other than `lock`, uncommitted work, the current branch behind its upstream), **2** worth a look (unpushed commits, a diverged trunk, a gone
folder), **1** a note (no remote, a detached HEAD, a gone upstream, stale branches, an unreadable or not-a-repo pin). The worst severity is the level: 3 is
`needs`, 2 is `look`, 1 or none is `quiet`, and any non-`ok` state is `dead`. The rank is `needs`, `look`, `quiet`, `dead`, then the summed severity
descending, then pin order, so a repo moves between levels but equal repos never reorder. A branch is **stale** at `behind >= 20` or untouched for 7 days.
**Calm:** uncommitted work under a session that the join below reads as `working`, on the repo's checked-out branch, is sev 1 with `calm: true` and adds no Sync
verb. Only a `working` agent calms it: a waiting or idle one does not. The Sync menu names that commit all the same (**The keys**, below).
**The stale count** (`gitStaleCount`) covers the branches the server cut too (it lists the newest 50). They are at least as old as the last listed one, so when
that one is untouched for 7 days they are all stale and the count is exact; otherwise nothing is known of them and it reads as a minimum, `5+` (`gitStaleText`).
The level's note, the Matrix cell and the Inspector's header and foot all print this one count.

**The session join** (`agentOn`). `GitView` reads `useSessions({limit: 50})`, the same cap Sync's run scan uses. A session sits on a branch when its
`projectPath` equals or lies under the repo's `toplevel`, its pin `path`, its `mainWorktree` (so a pin on a linked worktree finds the agent in the main
checkout, whose branch carries no `worktreePath`), or that branch's `worktreePath`, **and** its `gitBranch` is that branch. Status
`working` reads `working`, `question` reads `waiting` (`needs answer`), `idle` reads `idle <age>`. `incomplete` is no agent, with one exception: a row with
`turnOpen` and a live process (`stopState` or `processLive`) is an agent in one long command, silent for longer than the Active window
([session status](session-status.md#the-status-machine-the-left-dot)), and reads `working`. A terminal session carries neither process field, so a silent
one is still no agent. Several sessions on one branch pick working over waiting over idle, then the most recent.

**The keys** (`GitKeys`). What Sync would do is one list of steps, `gitSyncSteps` in `client/src/lib/gitLevels.ts`: commit, pull, push, prune, in the order
git-sync does them. **Sync** is labelled with them (`Sync · commit + pull + push + prune`, `gitSyncVerbs`; work on the trunk reads `update main`) and the menu
spells them out (`syncPlanText`), so the two cannot name different work. One step differs on purpose: a calm commit is not on the key, since nobody has to act
on it, but git-sync knows nothing of agents and commits those files too, so the menu says "commits 3 files an agent is working on".
The list holds what the payload tells of: uncommitted files, the trunk, the checked-out branch and merged local branches. git-sync also asks about other
unpushed branches and about branches left on origin, so a repo with no step keeps its plain Sync key, and the menu then reads the generic line.
In `GitKeys` and on a Branches card it is the left half of a split key (`.git-split`) whose caret (`.git-split-caret`) opens Pull · Push · Sync with Claude
(`GitQuickMenu`, each item's state from `quickMenu` in `client/src/lib/gitQuick.ts`; the Sync with Claude item's sub is `syncPlanText`, what Sync would do — "Pushes main, prunes 2 merged branches" — or a generic line when it has nothing to do). The split draws even where the host cannot spawn or Sync is off for the repo (**Sync**, below), with the Sync half
disabled, since Pull and Push need no session; while a quick op runs on the repo both halves are disabled. The Inspector pane's "Clean up via Sync" stays a
plain key, disabled during a quick op through `GitSyncButton`'s `blocked`. The last quick op's result is one line under the toolbar (`.git-quick-note`, or
`.git-sync-note` for a warning), cleared when a sync starts or by the first poll after it has stood 30s (`quickNoteExpired`). **Retry fetch**
shows
for a failed fetch and runs Fetch all, since no per-repo fetch route exists; it is disabled by the same `fetchKeyStateOf` gate as the chip's Fetch all key,
and `useGitFetch.start` refuses after a token refusal too (`fetchStartBlocked`), so these keys do not send a refused token again until the stored token
changes, the `writeAccess` that health reports changes (its first answer after the refusal included), or the Git view is opened anew, which forgets the
refusal (#436). Whether Retry shows and which key
leads is `gitKeyRoles` (`client/src/lib/gitLevels.ts`); the Sync key's disabled rule is `syncKeyDisabled` (`client/src/lib/gitSync.ts`), which keeps a running
repo's key live while another POST is out although the menu's Sync with Claude item is disabled then — a known difference, pinned by a test; the menu's
placement and arrow-key focus are `client/src/lib/gitQuickMenu.ts`. **Unpin** is the only key on a dead repo and goes through `usePins`. **Open PR**
is a link on a Ready card in Branches, from `gitCompareUrl` (`client/src/lib/gitLinks.ts`) over `originUrl`, for `github.com` and `gitlab.com` only: any other
host gets no key. **Open folder** is on the Inspector pane for an `ok` repo with a path, unless the payload's `canOpenFolder` is false (a host without macOS
`open`): `useOpenFolder` posts `POST /api/open-folder` `{path}` with the Answer token, and the server runs macOS `open` on it only when the path string-equals a
stored pin's, listed or not, the same set Pull
and Push reach (`server/lib/open-folder.ts`, argv through `runChildOk`, no
shell). The order of its answers is `405` for a non-POST, `403 bad token` or
`read-only from this network`, `400`, `501 open folder needs macOS`, `403 not a pinned project` for a path that is not absolute (a relative or `-`-prefixed
one, refused before the pin list is read), `500 pins read failed` when the pin list cannot be read, `403 not a pinned project` for an absolute path no stored
pin has, `500 open failed` (also for a path that is a file now, which `open` would launch in its default app),
then `200 {ok: true}`; the hook turns each into a note under the toolbar. It is not a third kind of outbound call: `open` makes none.

**A branch row** is the name (plus a "worktree" badge when `worktreePath` is set and the agent chip when a session sits on it), the divergence bar, `.git-dv`
(`↓ behind ↑ ahead`, a zero muted), and the last-commit age. The bar grows behind to the left and ahead to the right on one scale per repo: the largest count
among the repo's listed branches fills its 56px half, and a non-zero count never drops below 2px (`client/src/lib/gitBar.ts`). A branch whose
`ahead`/`behind` are null draws neither bar nor numbers; that is keyed on the branch's own counts (`gitBranchCounts`), not on `repo.trunk`, because a named
trunk with no base ref also yields null counts. Below `md` the bar drops and the numbers stay. Every listed branch shows. Inbox and Inspector add "N more not
shown (over 50)" when `unmergedTotal` is over 50, the server's cap; Matrix adds "N merged branches hidden" for a non-zero `mergedCount`; Inspector splits the
list into Active and Stale, and its foot line says how many merged ones can be deleted. A non-`ok` repo shows its one sentence instead of a body.

**The fetched text.** Each layout's "fetched" fact is `gitFetchedText(repo, clock)`: cyan `fetching…` while the payload says a fetch runs and the repo has an
origin; the verdict and the age in amber (`offline · fetched 2m ago`, `needs auth · never fetched`) when its last fetch failed; else the plain age. A line that
joins its facts into one plain string, such as an All good line, carries the words without the colour. The Inspector's list row says `gitWhyLine` (a quiet
repo's first note in short, else `clean · in step`; otherwise its worst problem) and a bare age, `gitInspectorAgoText`. A failed fetch other than `lock` is a sev 3 problem, so
it does raise the repo's level.

**The copy.** The spec'd strings are in `client/src/lib/gitStatsText.ts`, verbatim from the copy tables of the git-stats spec §6 and the git-fetch spec §4;
the exceptions are short labels and hints kept beside their one use, such as the Inspector's per-verdict fetch-failure hints (with its check tiles, in `client/src/lib/gitChecks.ts`) and its `Open folder` key. The empty state's "Projects" is a link that sets `managementTab: 'projects'`.

**Sync** (spec §9). Every `ok` repo with an origin gets a Sync button while `/api/health` reports `spawnAvailable` (`canSync` in `client/src/lib/gitSync.ts`):
drawn by `GitKeys` in every layout, beside the repo's verdict in Inbox, in the action column in Matrix, in the Inspector pane's head and footer, and on the
checked-out
branch's card in Branches. It is drawn as a raised key — `--strip-hi`
paper, 8px corners, a two-arrow glyph that turns while a run is live — where the fact chips are round and outlined, so the two never read alike
([mockups](../superpowers/specs/2026-10-01-git-sync-button-mockups.html)). A click launches at once, with no sheet: `POST /api/spawn` with the repo's
`dirName`, the prompt `/claude-agents-dashboard:git-sync`, the session name `git-sync <repo>` (characters
the server's `NAME_RE` would reject become `-`, cut at 60, because a bad name is dropped without a word), the Settings › Local › Git Sync model and effort,
the host's `SYNC_PERMISSION_MODE` (default `auto`, published on `/api/health` as `syncPermissionMode` already clamped to `SPAWN_MAX_PERMISSION`), and
remote control on exactly when Remote answers is (`remoteAnswer`, so the `REMOTE_ANSWER` kill switch turns it off too) (`syncRequest`). The session runs in the pin's path, the cwd the server resolves for that `dirName`.
Every sync is one-shot (`oneShot: true`, [spawn](spawn-options.md#close-when-done-oneshot)): the run closes when its last turn finishes instead of holding for a
reply, so its row ends and the button returns to Sync; a follow-up goes through Resume.

Sync can be off on a repo that has an origin, for the reason the payload's `syncBlocked` gives ([git-stats](git-stats.md#what-each-number-means)): the
pin is in a linked worktree, or the spawn route finds no project under the pin's own `dirName`. The split key still draws with its Sync half disabled and never primary, Pull and Push work
as before, and the menu's Sync with Claude item shows the reason (`syncOffText` in `client/src/lib/gitSync.ts`, the field's only reader). The Inspector's
"Clean up via Sync" does not draw, and `useGitSync.start` sends nothing.

`useGitSync` (`client/src/hooks/useGitSync.ts`) remembers each launch per device in `localStorage['management.syncRuns']`, keyed by the repo's toplevel, so
two pins on one repo share a run. `syncPhase` reads a run against the sessions payload: a `launching` entry, or a row not seen yet, is "Syncing…" and
disabled; a `working` or `question` row is "Syncing" (no "open" suffix: the cyan tint and the turning glyph say it is live), which opens that session's
`ChatDrawer` over Management. So is an `incomplete` row with `apiError` and a live process: a server error's retry can land seconds later
([sessions](sessions.md)), and forgetting the run would re-arm Sync beside a child still at work. The same holds for an `incomplete` row with `turnOpen` and a
live process: git-sync's `verify` is one command that installs dependencies and runs every check, and it can be silent for longer than the Active window
([session status](session-status.md#the-status-machine-the-left-dot)). Such a run lasts as long as its process, so a child that hangs keeps the key on
"Syncing", which opens the chat, where Stop is for a child this server started; once its row leaves the payload, the limits below apply. An ended row or a failed launch is
forgotten (`reconcileRuns` in `client/src/lib/gitSyncRuns.ts`), and each payload that forgets any run re-polls git stats once. A row missing from the
payload is not an end, since the scan caps rows by recency and a sync parked on its question writes nothing, so absence ends a run only 24h after launch
once its row has shown, or 10 min after launch if it never has: a launch that failed while no tab watched leaves no trace once the server drops it.
Sync reads the sessions payload `GitView` already polls for the session join (`useSessions({limit: 50})`, the server's maximum), so the view makes one
`/api/sessions` request per tick. A refused launch (no Answer
token), a launch error, or a launch the server reports failed leaves one amber line under the band, until the next launch starts. An answer that leaves open
whether the session runs drops that line's "couldn't start" and points at Sessions (`syncLaunchErrorText`): a reply that cannot be read
(`UNREADABLE_LAUNCH_REPLY`), no reply, or an error status without the server's own text (`SpawnOutcome.mayHaveRun`). One launch at a time: every pill disables while one is
in flight, and only the clicked one reads "Starting…". The launch belongs to `gitSyncRuns.ts`, not to the mounted page: when the answer comes the run is
written to storage at once, so a page left in between still has it on return, and a page opened again before the answer reads "Starting…" for that repo
and starts nothing until it lands. A refusal's amber line shows on that page too, or once on the next one opened when none was.

The run is stored before the POST goes out, with an empty `sessionId`, so a page reloaded before the answer, and another tab, read "Syncing…" instead of
offering a second sync. The answer gives it its id; only a definite refusal (the server's own error text or a 403) forgets it at once. When the answer is
lost or unreadable, or the page is reloaded before it, nothing names the session: the run matches no row and ends 10 min after launch
(`SYNC_NEVER_SEEN_TTL_MS`). Two limits follow: Sync and the quick Pull and Push stay disabled for those 10 min when the launch never happened, and are
offered again after them even if an unnamed sync still runs. The runs key is not a setting, so Settings › Reset leaves it alone.

<!-- docs-sync:
  sources:
    - client/src/lib/gitQuick.ts
    - client/src/lib/gitClock.ts
    - client/src/hooks/useGitFetch.ts
    - client/src/components/management/GitClockChip.tsx
    - client/src/hooks/useGitStats.ts
    - client/src/components/management/GitView.tsx
    - client/src/components/management/GitInbox.tsx
    - client/src/components/management/GitMatrix.tsx
    - client/src/components/management/GitInspector.tsx
    - client/src/components/management/GitBranches.tsx
    - client/src/components/management/gitLayoutProps.ts
    - client/src/components/management/GitParts.tsx
    - client/src/lib/gitLayouts.ts
    - client/src/lib/gitLevels.ts
    - client/src/lib/gitLinks.ts
    - client/src/lib/gitStatsText.ts
    - client/src/lib/gitBar.ts
    - client/src/lib/gitChecks.ts
    - client/src/lib/gitPoll.ts
    - client/src/lib/gitQuickMenu.ts
    - client/src/lib/gitSync.ts
    - client/src/lib/gitSyncRuns.ts
    - client/src/hooks/useGitSync.ts
    - client/src/hooks/useOpenFolder.ts
    - server/lib/open-folder.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
