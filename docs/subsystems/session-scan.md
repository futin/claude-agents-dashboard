# Session scan

Which transcript files become rows — the empty, slash-command-only and archived filters, the candidate pool against the row cap, one row per id — and the
listing, stat and tail caches that keep a 3s poll cheap. Part of [sessions.md](sessions.md); the status a row then shows is in
[session-status.md](session-status.md).

**Empty-session filter:** `/clear` (and opening a new session) starts a fresh UUID
transcript holding only `queue-operation`/`attachment`/meta records with no
user/assistant message yet. Its fresh mtime would read recent + `turnComplete`(default) =
`incomplete`, showing a phantom "pending" row beside the real session `/clear` abandoned —
and there's no on-disk link from the new session back to the cleared one to dedupe by. So
`scan.ts` drops any transcript whose `hasMessages` is false (`transcript.ts` =
`messageSeen`, true once a `message.role` user/assistant record appears in the
tail). Nothing to show → not shown. The old session ages to `idle` on its own once stale.

**The tail window grows until it is enough** (#854). One record can be larger than the 256 KB tail (566 user records here, over 3,944 transcripts, 2026-12-24:
screenshots, mostly), and a single look then holds no whole message: the row vanished while Claude worked on the picture. So every tail reader goes through
`readTailUntil` (`server/lib/transcript.ts`): 256 KB, then 1 MB, then 4 MB (`TAIL_MAX_BYTES`), stopping at the first window that answers its question. For
`readTranscript` that is the record that decides the turn ([session-status](session-status.md#the-echo-of-a-local-command-is-not-the-turn)), a usage
record and a `cwd`; for a resume's effort and permission mode, the value itself;
for a subagent's facts (from 64 KB), a tool call and a message; `readCwds`, the asynchronous twin, takes the same steps until it has a `cwd`. The last window's
answer stands when none was enough, so a session behind a record over 4 MB still has no row. A file that keeps growing under such a record is read again on
each poll, at most those three windows. `test/guards/transcript-windows.test.ts` pins that nothing calls `readTail` around it.

**Slash-command-only filter:** a `/login` (or a `!ls` bang command) run in a fresh terminal
writes a transcript of nothing but local plumbing — a `<local-command-caveat>`, the
`<command-name>` echo, a `<local-command-stdout>` — and stops. No assistant ever answers,
so there are no tokens, but those records *are* `message.role: user` records, so the
empty-session filter above waves them through: fresh mtime + a user newest record =
recent + turn-open = a 0% yellow "your turn" phantom. `transcript.ts` therefore also
exposes `commandOnly`, and `scan.ts` drops it on the same "nothing to show" policy.

It is decided from the newest conversational record (content text starts with
`<command-name|-message|-args>`, `<local-command-*>`, or `<bash-input|stdout|stderr>`)
**plus `tokens === 0`**. The token half is load-bearing in the honest direction: the same
command run at the *end* of a real session leaves usage on an older assistant record, so
that session keeps its row; and a fresh session where you typed a real prompt the assistant
hasn't answered yet also has zero tokens but real content, so it keeps its green row too.
What such a command does to the status of a real session is in [session-status](session-status.md#the-echo-of-a-local-command-is-not-the-turn).

The same "nothing to display" policy drops the dashboard's own token-renewal turns: a
transcript whose `projectPath` is `token-refresh.ts`'s `refreshCwd()`
(`~/.claude/dashboard-refresh`, the dedicated cwd those runs use) is skipped — see
[usage-limits](usage-limits.md). `scanCandidates` leaves them out by their launch cwd before it counts anything, so they take no slot in either candidate
pool (#854); the check on the parsed row covers a renewal whose head holds no cwd.

**A row whose folder is gone stays, and says so.** A transcript outlives the worktree it ran in, so `sessionFromRef` asks `folderGoneOf`
(`server/lib/session-folder.ts`) about the transcript's newest `cwd` on every poll, uncached, and sets `Session.folderGone` (`path`, and `worktree` for the
words) when it is no folder any more. The resume refusal asks the same module about the same path ([spawn-resume](spawn-resume.md)), pinned by
`test/guards/session-folder-one-check.test.ts`. A folder not heard about in time (below) reads as standing, so such a row has no mark and only the refusal
speaks. It is the newest `cwd` and not `projectPath`, because a session launched in the repo can move into a worktree and lose only that.
`worktree` is false when only a subfolder went and the worktree around it still stands: its branch is still there to work on.

**The scan reads nothing on the user's own drives.** A synchronous call on a network drive that is mounted but dead never returns, and the whole server stops
with it. So `warmPoll` and `buildSessionRowAsync` ask ahead of the synchronous scan, through one queue (`server/lib/drive-queue.ts`): one read at a time, because
each that hangs keeps a thread every other file read needs, and 500 ms per step. While a read is known to hang, later polls do not wait for it. What was not heard
has a harmless answer until the drive is back:

| Read | Until it is heard |
| --- | --- |
| the folder (`lookAtFolders`) | no mark |
| the launch folder's `.git` (`warmRepoNames`) | the repo's name off the path shape, else the folder's own; not remembered |
| the project's settings (`hearProject`, from `warmTranscripts`) | the compact window without the project's own settings; not pinned |

Because the queue is one, a dead drive also holds back what is new on a healthy one: a name or a mark already known stays only where it is remembered.

**Archived-session filter:** "delete" in the Claude Code desktop app's session list is an
**archive** — it flips `isArchived` in the app's own record and never touches the
transcript, so the row used to survive every 3s poll and only vanish once it aged out of
`lookbackHours`. `server/lib/archived.ts` reads the app's store
(`claude-code-sessions/<accountUuid>/<organizationUuid>/local_*.json` in each of the app's data folders: `~/Library/Application Support/Claude` and every
other `Claude*` folder beside it, since a second copy of the app keeps its own, `desktopDataDirs` in `server/lib/paths.ts`;
both segments wildcards — a second signed-in account adds a second first segment, and names the [account](accounts.md) of its sessions) and returns
the `cliSessionId` of every archived record, except one that another data folder still holds open: hiding a session somebody works in is the harmful
mistake. That id, not the app's own `local_<uuid>`
`sessionId`, is what the `.jsonl` is named after; a record without one never started a CLI
run. Un-archiving is free: reopening from the app's Archived list rewrites the record, so
the session comes back on the next poll.

Two properties make it affordable and safe:

- **mtime-keyed cache.** The records are ~200 KB each (they embed
  `remoteMcpServersConfig` with full tool descriptions); parsing all 669 on this machine
  (2026-09-01) costs 4.0s against a 3s poll, while stat-sweeping them costs 3ms. So the sweep re-reads
  only records whose mtime advanced — and archiving rewrites the record, so its mtime moves.
  A record whose mtime is unchanged is never re-read. Within a re-read, a prefix read
  (8 KB, where both top-level fields actually sit) is trusted only to say *"not archived"*;
  hiding a session always costs a real `JSON.parse`, so a false positive in the cheap path
  cannot reach the caller. One shared pass (`classifyRecord`) fills both the archive and the live verdict per record, from at most one prefix read
  and one parse, and the server warms that cache at startup (`warmDesktopStore`, one asynchronous open per record) so the first poll after a restart does
  not classify the whole store on the request path — measured 2026-11-25 at 1,646 records, 227 MB, a cold pass of both readers cost ~5.6 s.
  `scanSnapshot` awaits a warm still in flight (`desktopStoreReady`) before it reads the store, so a poll that lands during the warm answers late
  instead of sweeping the rest of the store inline; a second `warmDesktopStore` call while one runs shares it, and one after it settles starts a new pass.
  A poll then sweeps the store **once** (`desktopStoreIds`, #721), taking the archived set, the live set and each session's account from that one pass; before,
  each reader re-stat-ed every record.
  The two readers that run on a click wait for the same warm: the single-row read (`serveSessionRow` in `api.ts`) awaits `desktopStoreReady` itself, and the
  resume refusal (`resumeTarget` in `server/lib/resume-target.ts`) runs after `serveSpawn` has awaited `pinResolveOptions`, which waits for it through
  `pinWarmsReady` (`management.ts`).
- **Fail open.** Missing store (every non-macOS host), unreadable file, malformed JSON,
  absent flag → empty set, nothing hidden. Wrongly hiding a live session is the harmful
  direction. A transcript with **no** app record — a terminal `claude` run, a dashboard
  spawn — is never filtered: the app's list never showed it, so there is nothing to mirror.
  `desktopLiveSessionIds` reads the same records with the **inverse** fail direction — it names the sessions the app holds open (`Session.desktopOwned`),
  where a false "not owned" admits a second writer, so an absent or odd `isArchived` counts as live. See [session surfaces](session-surfaces.md).

The filter is applied at the **call sites**, not inside `listTranscripts()`: `scan-snapshot.ts` passes
`desktopStoreIds().archived` into `scanSessions`, and `management.ts` passes `archivedSessionIds()` into `listRecentProjects`
([configs](configs.md)), the same injected-Set pattern as `pendingIds`. Two other readers
deliberately keep seeing archived transcripts — `analytics.ts` `listReports` through
the held listing (`sharedListing`, each ref it uses stat-ed again; a kaizen entry must still resolve its transcript), and the `api.ts` id lookups
behind the transcript and chat panels through `resolveTranscript` (a panel already open would 404 for no gain).
`usage-ledger.ts` is unfiltered for the same kind of reason — token history is not rewritten
by a delete — but it no longer calls `listTranscripts` at all: it reads `scan.ts`
`listUsageTranscriptsInSlices` (the yielding form; the sync `listUsageTranscripts` is left to scripts), the top-level files *plus* each session's
`<sessionId>/subagents/*.jsonl`, which is where subagent spend now lives (see
[usage ledger](usage-ledger.md#the-ledger-libusage-ledgerts)). That enumeration walks the tree itself and takes no
`archivedIds` either.

**Candidate pool vs. row cap:** the empty and slash-command filters can only be decided *after* parsing, so
`scan.ts` over-fetches — the recency sort takes `maxSessions * 2` candidates and the build
loop breaks at `maxSessions`. Without that, a dropped transcript cost a display slot: two
`/login` phantoms on a `maxSessions: 5` config rendered 3 rows. With no phantoms present the
loop still breaks at the cap, so the common case parses exactly as many transcripts as before.
Archived ids are dropped before the sort, so a deleted session doesn't eat a pool slot either.

**Project filter before the cap.** `?project=` (repeatable; `projectParams` in `api.ts` → `ScanOptions.projects`) narrows the pool *before* the slice, so a
project with no session among the newest `maxSessions` overall still fills its rows; without it the toolbar's Project facet could only hide rows the
payload already had. The pre-filter cannot afford `readTranscript`'s 256 KB tail on every transcript in the lookback (226 at 7 days, 2026-10-21), so it
names each one's project from `launchCwd` — the 16 KB head read, cached per file in `originCache` alongside `resolveOrigin`'s launch cwd and owner
(an LRU of `ORIGIN_MAX`, 4096
files, that drops a transcript found gone, #721). A transcript whose head
holds no cwd yet stays a candidate, and every parsed row is checked against the set again, so the cheap name only decides what gets parsed, never what is
shown. Those still-unknown transcripts get a `maxSessions * 2` pool of their own beside the matching ones' (#481): sharing one pool, a run of recent
headless transcripts with no cwd yet could fill it ahead of every match and leave the filtered board short of rows. The same pass builds `SessionsResponse.projects` — every project in the lookback, plus the rows' own — which is what the picker offers.

**Account filter before the cap, too.** `?account=<accountUuid>` (`accountParam` → `ScanOptions.account`) is the [account picked in the
header](account-header.md#several-accounts-the-switcher), and narrows the pool for the same reason: of the 50 newest rows here 43 were on one account and 7 on
the other (2026-12-23). Only a parsed tail says [which account](accounts.md#which-account-a-session-belongs-to) a transcript is on, so there is no cheap name to
go by, and `scanCandidates` reads tails, newest first, until the pool is full. They come out of the tail memo, which holds more files than a week's lookback has
here (1,024 against 220, 2026-12-23), and `warmPoll` reads the whole lookback's into it in slices first, so only the first such poll after a restart waits for
them. A uuid this machine does not list is ignored rather than answered with an empty board: it is another machine's pick. `projects` stays the whole
lookback's, so the project facet offers the same names under every account.

**One row per session id, not per file.** An id does not name a file: records are filed under
the project dir derived from the cwd at write time, so a session that `cd`s into a git worktree
keeps its id and starts a *second* `.jsonl` in a second project dir. `scan.ts` `newestPerId`
collapses the candidates to one ref per id (newest file wins) **before** the slice — otherwise
one session spends two pool slots on itself and is pushed as two `Session`s with the same id,
each parsed from a different half, so it can read `working` and `idle` at once. `listTranscripts`
stays the raw per-file enumeration — `analytics.ts` needs every half, and so does the usage
ledger, which gets them through `listUsageTranscriptsInSlices` — and
`findTranscript` is the same reduction for the single-id lookups that resolve an id to a file to
read — a plain `find` would serve the abandoned half to the detail or [chat](chat.md) panel.
It walks the directory names and stats only the matches, because an id lookup needs no other file's mtime.

**Directory mtime cannot replace the per-file stat.** An append does not move it: in 87 of 92 project dirs the newest transcript was more than 1 s newer
than its dir (2026-11-03, WSL2). Knowing a file is still old takes a stat, because any old file can be appended to — so the held listing *tiers* its stats
instead of skipping them (below, #662).

**The readdirs are cached by directory mtime** (`server/lib/dir-cache.ts`, #541). Re-reading directories that had not changed, not the stats, was most of
the walk: on 2026-11-24 (macOS, 366 project dirs, 3,477 top-level transcripts) `listTranscripts` took 57 ms warm, 32 ms of it the `readdirSync` of every project
dir and 8.7 ms the stats. A directory's mtime does move when an entry is added, removed or renamed, so `cachedEntries(dir)` stats the dir and serves the held
entry list while its `mtimeMs` and `ino` are unchanged — and only when that list was read at least `RACY_MS` (2 s) after the mtime, git's "racily clean" rule,
so a coarse-mtime filesystem (1 s on HFS+ and some WSL or network mounts) cannot hide an entry created in the same tick as the read. Re-reading a dir drops
the held lists of every dir below a child it no longer names. A walk without tiers still stats every file, so there an append to an old file shows on the
next walk. After, on the same machine (2026-11-24, macOS, 367 project dirs, 3,480 top-level transcripts): `listTranscripts` 52 → 16 ms warm median, and
`findTranscript`'s no-refs name walk 35 → 1.2 ms. Two smaller per-poll costs went with it: `subagentRunning` keeps each subagent file's verdict against
its `mtimeMs` and `size` and re-parses only a file that changed, which the poll does in slices before the scan (`warmSubagentVerdicts`, #891; each scan starts
with `pruneSubagentVerdicts`, which drops every entry past `SUBAGENT_STALL_MS`, so a session that left the candidate pool does not
keep its entries, #790), and launch adoption's
`launchRowIds` takes the poll's own listing (`sharedListing`, required by its type) instead of walking the tree per launching id.

**The tail scans are memoised by size and mtime** (`readTranscript` in `server/lib/transcript.ts`, #587). After #541 the walk was no longer the cost: the
poll's `readTranscript` over the pool (`maxSessions * 2`, 100 at the default 50) re-read 26.2 MB of 256 KB tails and re-parsed them every 3 s, 158.0 ms warm
against 13.8 ms for the walk (2026-11-27, macOS, 3,481 top-level transcripts), though almost none had changed since the previous poll. `readTranscript` now
stats the file first and reuses the held tail scan when `size` and `mtimeMs` both match; otherwise it reads and replaces it. The entries are kept in
least-recently-used order and capped at `TRANSCRIPT_MEMO_MAX` (1024) — room for the pool, `management.ts`'s per-project-dir parse and the id lookups. Only
the scan is held: the context window and percent are recomputed on every call, because `resolveWindow` reads the env overrides and `frozenCompactWindow`
its own cache, and each call gets a new result object whose nested `activity` and `apiError` are frozen, so no caller can change what the next poll is
served. A call with a non-default `tailBytes` bypasses the memo, and a scan whose read below the tail failed (`partial`) is not held: the next poll reads again
(#949). The accepted blind spot is a rewrite to the same byte length that also restores the old
mtime; transcripts are append-only, so it does not happen in practice. After, on the same machine (2026-11-27, macOS, 3,483 top-level transcripts): the
same 100 reads 0.6 ms warm with nothing appended — every changed file still costs its full tail read.

**Every request path reads one held listing** (`server/lib/transcript-listing.ts`, #472). The module holds the newest listing of one root and the time it
was taken. `sharedListing(root, nowMs, maxAgeMs)` serves it while it is at most `maxAgeMs` old, otherwise walks once and holds that. `scanSnapshot` passes
`POLL_LISTING_MAX_AGE_MS` (1 s, #587) and reads the age off the probe's clock: under the 3 s poll, so one tab still lists fresh on every poll, while a
second tab and the hub's sessions tile polling inside the same second share one walk, as they share the process probe. Every other reader takes the
default `LISTING_MAX_AGE_MS` (3 s, the default poll interval). Its readers: the `api.ts` id lookups through
`resolveTranscript` (session detail, spend, chat, `sessionExists`, PR, the routine-run resolve, the row endpoint), and every pin and project list —
`readyPinListOptions` (`management.ts`) carries the listing, so a pin toggle's membership check, `pins.json` snapshot and reply share one walk, and
`git-stats.ts`, `git-fetch.ts` and `routine-store.ts` read their rows through it too (`readReadyPinRows`, which `git-stats.ts` calls through `readSpawnPinRows`, `pin-rows.ts`) — one option set, Claude
roots included, so a pin reads the same `listed` in all of them (#580). One pin toggle went from 43–55 ms warm to 7.5–14 ms
(2026-11-15, WSL2, 656 transcripts). `listTranscripts(root)` with no tier state stays the fresh walk (every file stat-ed, readdirs gated by `dir-cache.ts`); `test/guards/transcript-walks.test.ts` pins the few files that may walk the whole tree — a
`listTranscripts(`, `listUsageTranscripts(` or `listUsageTranscriptsInSlices(` call, or a `findTranscript(` given no refs.
`analytics.ts` reads the held listing and stats again only the
refs its reports use, so a report never keys its cache on a lagged size. The usage ledger is the one reader that must not take the held listing: its
window sum drops any event at or before the previous tick, so bytes a lagged listing hides past a tick are lost, not counted late — it keeps its own
untiered walk, once a tick ([usage ledger](usage-ledger.md#the-ledger-libusage-ledgerts)).

**The held listing tiers its stats** (`StatTiers` in `scan.ts`, owned by `transcript-listing.ts`, #662). A file never seen, or last seen with an mtime
within `HOT_AFTER_MS` (7 days) of the walk's clock, is stat-ed on every walk. The rest — the cold tier — is re-stat-ed round-robin: each walk stats
`ceil(cold × elapsed / COLD_CYCLE_MS)` of them, least recently stat-ed first, and the whole cold set once a `COLD_CYCLE_MS` (30 s) has passed since the
previous walk; every other cold file is answered from its remembered ref. A file the readdir no longer names leaves on that walk, and a stat that fails
drops it. Seven days is well above the poll's 48 h default lookback, so at any `LOOKBACK_HOURS` under 168 every row the poll shows is hot (a
longer lookback can show a cold row, whose held size and mtime may then be a cycle old). **Accepted lag:** an append to a transcript idle
for more than 7 days reaches the listing up to 30 s late — a session resumed into one shows its row (and its new mtime) that much later — and the re-stat
that sees it makes it hot again. Readers that go on to read the file (`resolveTranscript`, `readTranscript`, `analytics.ts`) stat it again themselves,
so they never see a lagged size. On 2026-12-01 (macOS, 3,538 top-level transcripts, 311 touched in 7 days) a walk at the poll's 1 s cadence went from
3,538 stats in 13.3 ms (median) to 419 stats — 311 hot plus a 108-file cold slice — in 7.1 ms. `resetListingCache` drops the tier state with the held
listing.

**A root's first walk is made in slices** (`warmListing`, #721). With no tier state yet every file is stat-ed, about 100 ms in one turn over 3,700
transcripts (2026-12-03), so `scanSnapshot`, `warmDefaultSessionTasks` and the startup cwd warm (`warmProjectCwds`) await `warmListing` before their
`sharedListing`: it walks through `listTranscriptsInSlices` (`scan.ts`), yielding between dirs and stats, seeds the tiers exactly as a synchronous first
walk would and holds the result, so the `sharedListing` after it serves that. Concurrent calls for one root share the walk; a held listing inside the max
age, or tiers already seeded, make it a no-op — a seeded walk stats only the hot and due files, which `sharedListing` does in one turn.

`resolveTranscript` takes the held refs for the id, stats each again so size and mtime are current, drops the gone ones and reduces with
`newestPerId`; an id the listing lacks falls back to `findTranscript`'s name walk, so a session created after the listing is found on its first
request. Two accepted lags, each at most 3 s: a split session whose second half starts in a new dir resolves to the old half until the next
listing, and a project whose first transcript is newer than the listing is not yet pinnable (404). `notify.ts` and `handover.ts` stay on
`findTranscript`: they run once per event, not per poll.

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/archived.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
