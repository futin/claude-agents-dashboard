# Session scan

Which transcript files become rows, and the limits of the listing, stat and tail caches that keep a 3s poll cheap. The status a row then shows is in
[session-status.md](session-status.md).

**What Claude Code writes that is no session.** `/clear` (and opening a new session) starts a fresh UUID transcript holding only
`queue-operation`/`attachment`/meta records, and there's no on-disk link from the new session back to the cleared one to dedupe by, so a transcript with no
user/assistant message is dropped. A `/login` or `!ls` run in a fresh terminal writes user-role records and stops; `ParsedTranscript.commandOnly` says how it is
told from a real session that ends in the same command.

**The tail window grows until it is enough** (#854). One record can be larger than the 256 KB tail (566 user records here, over 3,944 transcripts, 2026-12-24:
screenshots, mostly), and a single look then holds no whole message: the row vanished while Claude worked on the picture. The last window, 4 MB, stands when
none was enough, so a session behind a record over 4 MB still has no row. A file that keeps growing under such a record is read again on each poll, at most
those three windows.

**The scan reads nothing on the user's own drives.** A synchronous call on a network drive that is mounted but dead never returns, and the whole server stops
with it. So `warmPoll` and `buildSessionRowAsync` ask ahead of the synchronous scan, through one queue (`server/lib/drive-queue.ts`). What was not heard has a
harmless answer until the drive is back:

| Read | Until it is heard |
| --- | --- |
| the folder (`lookAtFolders`) | no `folderGone` mark; only the resume refusal speaks |
| the launch folder's `.git` (`warmRepoNames`) | the repo's name off the path shape, else the folder's own; not remembered |
| the project's settings (`hearProject`, from `warmTranscripts`) | the compact window without the project's own settings; not pinned |

Because the queue is one, a dead drive also holds back what is new on a healthy one: a name or a mark already known stays only where it is remembered.

**Archived sessions.** "Delete" in the Claude Code desktop app's session list is an **archive**: it flips `isArchived` in the app's own record and never touches
the transcript. The store's shape, its cost and why the archived and the live verdict fail in opposite directions are in the header of `server/lib/archived.ts`.
A transcript with **no** app record — a terminal `claude` run, a dashboard spawn — is never filtered: the app's list never showed it, so there is nothing to
mirror.

Only the sessions list and the project lists filter. These readers deliberately keep seeing archived transcripts: `analytics.ts` (a kaizen entry must still
resolve its transcript), the id lookups behind the transcript and chat panels (a panel already open would 404 for no gain), links from a chat to another session
(archiving only takes it off the app's list), and the usage ledger (token history is not rewritten by a delete).

**Rows are ranked by newest message, not by file mtime** (#1084). Claude Code appends records with no time of their own (`cost-state`, `mode`,
`custom-title`) to idle transcripts, several in one second, and ranked by mtime those pushed a session waiting for an answer past `maxSessions`. A message is
written no later than the append that carries it, so the mtime is still the bound that ends the reading: newest mtime first, `candidateWalk` stops once the
pool is full and its oldest message is no older than the next file's mtime. Untouched, that reads about one tail per pool slot; each touched file costs one
more. `maxSessions` stays a hard cap: a session that waits while that many others had later messages has no row.

**The account filter reads tails, and the tail memo has room for them.** `?account=` narrows the pool before the row cap, as `?project=` does: of the 50 newest
rows here 43 were on one account and 7 on the other (2026-12-23). Only a parsed tail says [which account](accounts.md#which-account-a-session-belongs-to) a
transcript is on, so the walk above goes on past the other accounts' files until the pool is full, through the whole lookback when the account has too few
sessions. The memo holds more files than a week's lookback has here (1,024 against 220, 2026-12-23), so only the first such poll after a restart waits for
them. `projects` stays the whole lookback's, so the project facet offers the same names under every account.

**One row per session id, not per file.** Records are filed under the project dir derived from the cwd at write time, so a session that `cd`s into a git
worktree keeps its id and starts a *second* `.jsonl` in a second project dir. The row and every id lookup take the newest file (`newestPerId`); analytics and
the usage ledger need every half.

**Directory mtime cannot replace the per-file stat.** An append does not move it: in 87 of 92 project dirs the newest transcript was more than 1 s newer
than its dir (2026-11-03, WSL2). Knowing a file is still old takes a stat, because any old file can be appended to — so the held listing *tiers* its stats
instead of skipping them (#662). A directory's mtime does move when an entry is added, removed or renamed, which is what the readdir cache rests on
(`server/lib/dir-cache.ts`).

**What each cache bought**, warm medians on macOS:

| Cache | Before | After | Measured |
| --- | --- | --- | --- |
| readdirs by directory mtime (#541) | `listTranscripts` 52 ms, `findTranscript`'s name walk 35 ms | 16 ms, 1.2 ms | 2026-11-24, 367 project dirs, 3,480 transcripts |
| tail scans by size and mtime (#587) | 100 `readTranscript` calls 158.0 ms, against 13.8 ms for the walk | 0.6 ms with nothing appended | 2026-11-27, 3,483 transcripts |
| tiered stats (#662), at the poll's 1 s cadence | 3,538 stats, 13.3 ms | 419 stats (311 hot, 108 cold), 7.1 ms | 2026-12-01, 3,538 transcripts |

**Accepted limits of the caches:**

- A rewrite of a transcript to the same byte length that also restores the old mtime is not seen. Transcripts are append-only, so it does not happen in
  practice.
- An append to a transcript idle for more than 7 days reaches the listing up to 30 s late: a session resumed into one shows its row, and its new mtime, that
  much later. At a `LOOKBACK_HOURS` of 168 or more the board can show such a row, whose held size and mtime may then be a cycle old.
- **Every request path reads one held listing** (`server/lib/transcript-listing.ts`, #472), at most 3 s old. A split session whose second half starts in a new
  dir resolves to the old half until the next listing, and a project whose first transcript is newer than the listing is not yet pinnable (404).
- The usage ledger is the one reader that must not take the held listing: its window sum drops any event at or before the previous tick, so bytes a lagged
  listing hides past a tick are lost, not counted late ([usage rates](usage-rates.md#recording-files-and-the-opt-in)).

<!-- docs-sync:
  sources:
    - server/lib/scan.ts
    - server/lib/archived.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
