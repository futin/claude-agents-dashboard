# Git Stats — read-only local git state per pinned project

`GET /api/git-stats` answers, for every **pinned** project (`getPinnedProjects`, in pin order — the order the user sets by dragging in Management › Projects), whether its repo has uncommitted work, which local branches carry
unmerged work and how far they are from the trunk, and when the remote-tracking refs were last refreshed. The Management tab's Git sub-view draws it. The
reader is `server/lib/git-stats.ts`; the payload types (`RepoGitStats`, `GitBranch`, `GitStatsResponse`) are in `shared/types.ts`. Design record:
`docs/superpowers/specs/2026-10-01-git-stats-design.md`.

Repo paths come from `readSpawnPinRows` (`server/lib/pin-rows.ts`: the rows `GET /api/pins` serves, plus `spawnable`), never from the request: the route's only parameters
are `stale=ok` and `fresh=1` (below), and like the read routes beside it, it does not check the method. Git must be **2.31 or newer**
(`rev-parse --path-format=absolute`).

## The reader stays read-only

Every git call the reader makes runs against local refs and is an array-form `runChild` (never a shell) with a 5s timeout and `GIT_OPTIONAL_LOCKS=0` (so
`git status` never takes `index.lock` while you run git yourself), `GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`. The reader never fetches, pulls, pushes, calls `gh`
or writes to a repo; `commit-tree` is out for the same reason. Pull and Push live in the writer below, not here; the reader only adds
`trunkCheckedOutElsewhere` (the trunk's `%(worktreepath)` against this checkout, both through realpath) so the Sync menu can say why the trunk will not move. The numbers are as fresh as the last fetch anybody ran, the server's own included, which is why
the payload carries `fetchedAtMs` and the client shows its age. Branches are **local only**: one pushed from another machine appears once it is checked out
here.

The 5s timeout is a timer of the runner's own, not `execFile`'s `timeout` option. When the event loop stalls past the timeout, Node's option fires before the
already-exited child's exit is read, destroys stdout, and still reports success with empty output — an empty `for-each-ref` that reads as "no branches" (#168).
The runner (`runChild`, `server/lib/child-run.ts`) sends SIGTERM at 5s and lets the child's real exit decide the result, so a finished call keeps its output. Only
a child that died by the kill, or that is still there 1s later, rejects `GitTimeoutError`: that one gets SIGKILL and the call stops waiting for it, so a git that
ignores SIGTERM costs one read 6s and no more (#862).

The default runner launches the binary `git --exec-path` names (`gitBin()` in `lib/git-bin.ts`, asked once per process), falling back to plain `git`. A question that timed out is not remembered: that call uses plain `git` and
the next one asks again (#862).
The fetch runner (`makeFetchRunner`, and so every Sync-menu call through it) launches the same answer when no `bin` is given. On macOS
`/usr/bin/git` is an xcrun shim that looks the real binary up on every call, roughly tripling what starting one costs; one full read of 11 pins is ~90 calls, and
the shim took it from ~0.5s to ~1.2s (2026-11-10). Elsewhere `<exec-path>/git` is the binary `git` already resolves to.

## The fetch

`server/lib/git-fetch.ts` is the one place the server runs `git fetch` (design record: `docs/superpowers/specs/2026-10-02-git-fetch-design.md`, D1–D13). It
imports nothing from the reader and has its own runner. It is a module of its own so the reader above stays read-only; a fetch does write — refs, objects and
`FETCH_HEAD` — but only remote-tracking refs and the tags origin sends, never a local branch, the index or the working tree.

- **One timer per server process** (D1), started by `startGitFetchTimer` in `server/index.ts`'s main guard, never at module level, since the API test
  harness imports `index.ts`. A 1s unref'd tick reads `gitFetchSecs` from the settings cache (`getGitFetchSecs`), so a change in Settings needs no restart.
- **Off by default** (D3): `gitFetchSecs ∈ {0, 30, 60, 120, 300, 600}`, `0` = off, a Shared setting ([settings](settings.md)).
- **Watched-only** (D2). Every `GET /api/git-stats` answer calls `markGitWatched()`; the timer fires only while the last one is younger than
  `max(2 × interval, 90s)`. After the last tab closes the server runs at most two more fetches (three at 30s), then none. A hidden tab stops polling, so it
  stops watching too. Lookout's Git pending tile counts as a watcher as well: every `GET /api/hub/widgets/git` calls `markGitWatched()`, and Lookout polls
  a placed tile every 30 s whether or not anyone is looking, so with that tile on a board the timer keeps firing whenever `gitFetchSecs > 0` (see
  [hub-widgets](hub-widgets.md)).
- **Entering or changing the schedule fetches if stale** (D11): on the first watched read after an unwatched stretch, Off to a value, or one value to another,
  a last fetch older than the new interval (or none) runs at once; a fresh one keeps `lastEndedMs + interval`.
- **What runs** (D4): `git -c core.hooksPath=/dev/null fetch origin --quiet --no-prune --no-recurse-submodules --no-auto-maintenance`, once per **common dir**
  (two pins in one repo, a linked-worktree pin included, are one fetch; the common dir is realpathed by `repoIdentity`, `server/lib/git-identity.ts`, so
  a pin reached through a symlink lands in the same group), groups in parallel, 30s timeout, origin only, no pull. A repo with no `origin` is
  skipped, and a skipped repo's last verdict is cleared.
- **Never prompts** (D5): spawned `detached: true` with stdin ignored, env overlay `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`,
  `GIT_ASKPASS=''`, `SSH_ASKPASS=''`. ssh gets `GIT_SSH_COMMAND=ssh -o BatchMode=yes` unless the repo sets `core.sshCommand` or the environment sets
  `GIT_SSH_COMMAND` / `GIT_SSH`, which are left alone. A timeout stops the whole process group: SIGTERM, so git removes its ref locks, then
  SIGKILL if the child outlives a 3s grace (#824). That timer ends with the server, so an `exit` listener signals the group of every child still running when
  the server stops (`stop-signals.ts` turns SIGINT, SIGTERM and SIGHUP into an exit): SIGTERM, or SIGKILL for one already past its limit (#895). It covers
  every user of the runner, `gh` and the Sync menu's fetches and push included; only the Sync menu's `merge` is left to finish (`keepOnExit`), because
  stopping it half way leaves untracked files behind. It writes to unlinked temp files instead of pipes, so what it, a hook or a smudge filter prints after the
  server is gone does not end it, and its call answers when the merge itself exits. When no temp file can be made it gets pipes, like every other call: that
  protection is lost, and the call waits for a process a hook left in the background with the pipes open, so past the 60s limit a merge that succeeded is
  reported as timed out. A SIGKILL of the server runs none of its code, so a fetch that hangs then stays. An ssh-agent's own
  confirmation dialog is not git's and may still appear.
- **One fetch in flight** (D6): a call while one runs, timer or button, joins the same promise. `fetchAll` always resolves, and it owns the clock: it sets
  `runningSinceMs`, then `lastEndedMs` and the next `nextAtMs` when it ends.
- **Per-repo verdicts** (D10): `classifyFetchError` reads stderr into `auth`, `offline`, `timeout`, `lock` or `other`. All but `lock` show amber in the
  client; `lock` (a clash with another git process) shows nothing and the next scheduled fetch retries.
- **No memo work** (D12): a fetch that moves `origin/<trunk>` changes the base sha, so the reader's next read recounts on its own.

`POST /api/git-fetch` runs one now: behind the write gate `refuseWrite` like `POST /api/settings` (403 `bad token` or `read-only from this network`), marks the view watched, awaits
`fetchAll` and answers `200 { fetch }`; `500` only if `fetchAll` throws despite the above, `405` for any other method. A manual fetch resets the schedule.

## Quick pull and push — the writer

`server/lib/git-quick.ts` is the one place the server moves a local branch (design record: `docs/superpowers/specs/2026-10-19-quick-pull-push-design.md`).
It backs the Pull and Push items of the Sync key's menu, so a pull or push that needs no judgement does not cost a Claude session. It takes only `trunkOf` from
the reader; unlike the fetch, it writes local refs and the working tree — but only by fast-forward.

- **Route.** `POST /api/git-quick {dirName, op: 'pull' | 'push'}`, behind `refuseWrite` like `POST /api/git-fetch`. A body that is not that shape is 400,
  a `dirName` that names no pin with a path is 404 — any such pin, unlisted ones included (a linked-worktree pin with `listed: false`), because
  the Git view draws every pin with a path and the menu must reach git for the same set, `busy` and `fetch-running` refusals are 409, everything else answers 200 with a
  `GitQuickResponse` (`refusal` plus `parts`); a pin list that cannot be read is 500 `pins read failed`, a throw from the op is 500 `git quick failed` and closes the Git Stats window all the same,
  any other method 405.
- **One op per repo, never beside fetch-all.** `server/lib/git-locks.ts` holds one lock per git **common dir** (two pins in one repo, a linked worktree
  included, share it) — `repoIdentity`'s realpathed common dir, the same key fetch-all groups by. A quick op refuses `fetch-running` while fetch-all is in flight and `busy` while its repo's lock is held; both checks and the lock
  run with no await between them, so two requests cannot both pass and fetch-all cannot start in the gap. Fetch-all waits for every held lock inside its in-flight
  promise, so no new lock is taken while it waits, and the timer skips a tick while any lock is held.
- **Preconditions**, each a refusal with its own copy: a readable repo with an `origin` (`not-ok`, `no-origin`; a pin whose git cannot even spawn — the
  folder was deleted — is `not-ok` too, never a rejected request, and so is one whose git stops spawning once the lock is taken, unless a fast-forward
  already landed, which is then reported as its part; a push, pull fetch, fast-forward or trunk move that cannot spawn is `fetch-failed` or a failed part
  carrying the spawn error, like any other git failure); no merge, rebase, cherry-pick, revert
  or bisect in progress (`in-progress`); a checked-out branch (`detached`); something to do (`nothing`, which
  a repo with no trunk answers too: nobody can then say the branch is not the trunk, and the menu turns both items off). The server re-reads all of it; the client's menu
  rules (`client/src/lib/gitQuick.ts`) only decide what is offered.
- **Push** pushes the checked-out branch to its configured upstream, only when that upstream is on `origin` and is not `origin/<trunk>`, with an explicit
  `refs/heads/B:refs/heads/<upstream>` refspec so `push.default` cannot widen it. The trunk is never pushed: `main` is PR-only.
- **Pull** runs `git fetch origin`, then fast-forwards the checked-out branch with `merge --ff-only` (its upstream, or `origin/<trunk>` on the trunk), and
  moves a trunk checked out nowhere with `fetch origin refs/heads/<trunk>:refs/heads/<trunk>` — which git refuses unless it is a fast-forward (full refs, since
  a bare name fetches a tag called like the trunk when origin has one). A trunk checked out in another
  worktree is left alone; the reader's `trunkCheckedOutElsewhere` says so to the menu.
- **Never forces.** No `--force`, `reset`, merge commit or rebase. A part git refuses comes back `ok: false` with git's reason in one line, and the copy says
  Use Sync. The first stderr line is often not the reason: a refused push starts with `To <address>`, and a refused merge with a line that ends in a colon
  before the file names. `gitReason` picks the line by operation, and puts what the server itself said (`remote: …`) before git's bracketed reason. Secrets in it are
  redacted, since a remote's address can hold a login (#1009).
- **Hooks run** (fetch-all turns them off): a `pre-push` or `post-merge` hook is the user's own gate. So each git call gets 60s (`QUICK_TIMEOUT_MS`), and
  a timed-out part says so. Calls that talk to origin use the fetch's never-prompt env (`promptlessEnv`).

## What each number means

A branch or upstream name is never git's short form (`symbolic-ref --short`, `%(upstream:short)`, `rev-parse --abbrev-ref`): beside a tag `v2` git shortens the
branch `v2` to `heads/v2`, a name no other ref here matches, and the repo's counts and its Pull and Push go wrong. Readers ask for the full ref and cut the
prefix (`shortRefName`, `currentBranch` in `server/lib/git-identity.ts`); `test/guards/git-ref-names.test.ts` fails on a short form in `server/`, `scripts/` or
`plugin/`.

Every variant carries `dirName`, `name` and `path` (the pin's cwd). `state` is one of:

- `missing`: a dead pin (`path: null`) or a folder that is gone. `fs.stat` runs before any git call, so none is made.
- `not-git`: the folder exists but `rev-parse` says it is in no repo.
- `error`: a git call failed or timed out; `message` says which (`git status timed out after 5s`, `git not found`). Failure is **per repo**: the other repos
  and the response are unaffected.
- `ok`, with:

| Field           | Meaning                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `toplevel`      | `--show-toplevel`. A pin may be a subdirectory (a session cwd); every git call runs from here.                                                   |
| `branch`        | current branch, `null` when detached (`detachedSha` is then `rev-parse --short HEAD`). An unborn HEAD reports the name HEAD points at.          |
| `onTrunk`       | `branch === trunk`                                                                                                                               |
| `uncommitted`   | entries of `status --porcelain=v1 -z`, counted as `git status` lists them: a rename or copy is one entry, an untracked directory is one, ignored files none |
| `trunk`         | `origin/HEAD`'s branch, else `main`, else `master`, the remote-tracking ref checked before the local one (`trunkOf`, copied from git-sync, not imported). `null` = none |
| `hasOrigin`     | a remote named `origin` exists                                                                                                                   |
| `originUrl`     | `git remote get-url origin`, local config only (no network). URL-form userinfo is cleared and an scp-like `user@` is dropped (`stripUserinfo`), so no credential reaches the client; `null` without an origin or when unreadable. The client's compare link (`gitCompareUrl`) is built from it |
| `trunkVsOrigin` | local trunk ahead/behind `origin/<trunk>`; `null` with no origin, no trunk, no `origin/<trunk>` or no local trunk                                |
| `mainWorktree`  | the main worktree's root, symlinks resolved; differs from `toplevel` when the pin is a linked worktree. `null` when the main record is bare or git does not say where it is |
| `syncBlocked`   | why Sync with Claude cannot run on the pin: `worktree` (its git dir is not the common dir, git-sync's own refusal, true in a subfolder too), else `unlisted` (the pin row's `spawnable` is false: `POST /api/spawn` finds no project under the pin's own `dirName`), else `null`. `spawnable` is not the row's `listed`, which is also true when another project dir won the cwd dedupe and lists the same folder; spawn refuses that pin. Read off the pin row on every answer, never from the facts cache |
| `trunkRefs`     | `{ local, origin }` — whether the local `<trunk>` and `origin/<trunk>` exist; `null` exactly when `trunk` is `null`. It lets the client tell "not on origin" from "only on origin", which `trunkVsOrigin: null` cannot |
| `currentVsUpstream` | the current branch against its configured upstream (`%(upstream)`): `{ upstream, counts: { ahead, behind } }`, `upstream` the short name (`origin/feat/x`), same orientation as `GitBranch`. `counts: null` = the upstream is configured but its ref does not resolve (gone, e.g. after `fetch --prune`), never an `error`. The whole field is `null` when detached, on the trunk (`trunkVsOrigin` covers it), on an unborn branch, or with no upstream configured. An upstream on a remote other than `origin` is counted too, but is only as fresh as your own fetch of that remote: the timer fetches `origin` alone |
| `fetchedAtMs`   | newest mtime of `FETCH_HEAD` (see below); `null` = never fetched                                                                                 |
| `branches`      | unmerged local branches, trunk excluded, newest commit first (ties by name), at most **50**                                                      |
| `unmergedTotal` | all unmerged branches, before the 50 cap                                                                                                         |
| `mergedCount`   | branches proven merged, hidden behind this count                                                                                                 |
| `lastFetch`     | `{ atMs, error }` from this server process's own last fetch of the repo (`error` is `null` or a `FetchError`); `null` = never fetched by it. Not the same fact as `fetchedAtMs`, which counts any tool's fetch |

A `GitBranch` is `{ name, ahead, behind, lastCommitMs, worktreePath }`. `ahead` is commits only on the branch, `behind` is commits only on the base.

The response itself carries `fetch: FetchClock` beside `repos`: `intervalSecs` (the setting, `0` = off), `nextAtMs` (server clock of the next timer fetch,
`null` when off or unwatched), `runningSinceMs` (`null` when idle) and `lastEndedMs` (`null` before the first fetch). It also carries `canOpenFolder`, which
the route adds: whether this host has macOS `open`, the same answer `POST /api/open-folder` gives its `501` by.

## The base (D8)

Branches are compared against **`origin/<trunk>` when it exists**, else the local trunk, because a local trunk that has not been pulled would make every branch
that origin already merged look unmerged. Two corners follow:

- A trunk that exists only as `origin/<trunk>` (e.g. `origin/HEAD` points at `develop` and there is no local `develop`) is still `ok`: `trunkVsOrigin` is `null`,
  `onTrunk` is `false`, and branches are compared against `origin/<trunk>`. No call names `refs/heads/<trunk>`.
- A named trunk with **no base ref at all** (a dangling `origin/HEAD` and no local trunk) is different: nothing exists to compare against, so branches are
  listed with `ahead`/`behind` `null` and `mergedCount` is 0. A repo with no trunk (`trunk: null`) reads the same way.

## The merged proof, and its accepted error

A branch is hidden (counted in `mergedCount`) when either holds:

1. **ahead is 0**: it is an ancestor of the base. This includes a branch cut at the base's tip with no commits of its own; it has nothing to show yet.
2. **Patch-equivalent and contained** (git-sync's M2 test plus its containment gate, both re-implemented): `git cherry <base> <branch>` prints at least one
   line, **every line is `-`**, `git rev-list --merges <base>..<branch>` is empty, *and* the branch's net change since its merge-base is already in the
   base (the gate, below).

The no-merges rule is what makes the cherry test safe. `git cherry` skips merge commits, so a branch whose patches all appear on the base but which **also
carries a merge commit** would pass the cherry check while the merge may carry real work; a non-empty `rev-list --merges` refuses it, and it is shown. The
"at least one line" rule is belt and braces: cherry prints nothing only for a branch that is ahead by merge commits alone, which the no-merges rule already
refuses. Cherry runs first because an unmerged branch almost always fails it, which saves the merges walk and the gate.

**The containment gate** is git-sync's `netDiffContained`, which its `mergeProof` puts after every patch-id proof. Patch ids ignore whitespace (and, before git
2.39, file modes), so cherry alone would hide a branch whose behavioural whitespace edit — a Python re-indent — reached the trunk with different whitespace;
git-sync would refuse to call that branch merged, and the dashboard would still count it under Prune. The gate writes the branch's net patch
(`diff-tree -p --binary --full-index` from the merge-base to the branch) to a scratch file, reads the base's tree into a scratch index (`GIT_INDEX_FILE`, a
`mkdtemp` dir under `os.tmpdir()` removed afterwards), and runs `apply --cached --check -R` with `apply.ignoreWhitespace=no` forced, so the user's own apply
config cannot loosen it. The branch is proven only when the patch reverse-applies cleanly and no hunk reports a mode mismatch; an empty net patch is proven
outright. The repo is never written: before `read-tree` the gate asks `rev-parse --git-path index` and refuses unless git reports the scratch index, so a
runner that drops the per-call env (a test wrapper) costs a proof, never the repo's real index. Any non-zero exit in the gate means "not proven".

A clean reverse-apply is not enough, because `git apply` takes a hunk at any line where its context fits. A change that the trunk picked and then reverted
would pass when the file holds an identical block elsewhere (#936). So the gate also asks for its place, as git-sync does (`mergeAddsNothing` in both): for
each file the branch changed and the base does not hold as the branch has it, a three-way `git merge-file` of the branch's change into the base's file must
leave that file as it is. The three versions are written to the same scratch dir. That is four git calls per such file, so a branch with more than 100 of
them (`MAX_PLACE_FILES`) is "not proven".

**Accepted error:** a multi-commit branch that was squash-merged as one commit has no patch-equivalent per commit, so it is **shown** as unmerged. With the
gate, the proof errs only toward showing a branch, never toward hiding one git-sync would keep. Besides the 100-file limit, two such cases come from the
runner, which decodes output as UTF-8, where git-sync reads bytes and may prove the branch: a picked file with other bytes in it that the trunk edited again,
and a branch that changes a file with other bytes in its name.

A timeout inside the proof (the cherry, the merges walk or any gate call), or output over the runner's 16 MB, means "not proven", the same direction: the
branch is shown with its counts instead of the repo going to `error`, and that verdict is memoised like a computed one, while any other failure or a timeout elsewhere still errors the repo, keeping in the memo
the entries computed before the throw but pruning nothing until a read finishes.

## Worktrees and `FETCH_HEAD`

- `%(worktreepath)` is set for a branch checked out in *any* worktree, the main one included. `worktreePath` is that path only when it differs from the **main
  worktree**, compared by realpath; the main worktree is the first record of `git worktree list --porcelain` (`null` when that record is bare), not
  `--show-toplevel` and not the common dir's parent, which is wrong for a submodule or a `--separate-git-dir` repo; only a failed call falls back to that
  guess. For a pin that is itself a linked worktree the main worktree and the toplevel differ, so the pin's own branch gets the badge and the main
  worktree's branch does not. The main worktree itself is sent as `mainWorktree`, so the client can match an agent working there (`agentOn`).
- For a submodule and a `--separate-git-dir` repo that first record is the **git dir**, not the checkout. The badge compares git's own spelling, so it keeps it;
  the `mainWorktree` field does not (`mainCheckout`): from the main checkout it is the toplevel, from a linked worktree the common dir's `core.worktree`,
  which git sets for a submodule (in `config`, or in `config.worktree` once sparse checkout is on), else `null`.
- A pin whose cwd is a linked worktree is dropped from the Projects list (`unlistedReason`) but is still read here like any other.
- `FETCH_HEAD` is **per worktree**: a fetch run inside a linked worktree writes `<common-dir>/worktrees/<name>/FETCH_HEAD` and leaves `<common-dir>/FETCH_HEAD`
  alone. `fetchedAtMs` is the newest of all of them, since orchestrator runs fetch from linked worktrees and the main file alone would read "stale".

## The memo, and per-repo sequencing

Ahead/behind (`rev-list --left-right --count <base>...<branch>`, with full `refs/heads/...` names, never a bare name) and the merged proof are the expensive
calls, 2–3 per unmerged branch. They are **memoised by `(toplevel, branch sha, base sha)`**, so a poll in which no sha moved makes only the cheap per-poll
calls (`rev-parse`, `symbolic-ref`, `status`, `for-each-ref`, `remote`, `remote get-url origin`, the trunk probes). The current branch's count against its upstream is one more
memoised count, keyed the same way with the upstream's sha as the base; it adds one cheap `rev-parse --verify` per poll, and only when the checked-out branch
has an upstream. The upstream itself rides on the `for-each-ref` call already made (`%(upstream)`, never `%(upstream:track)`, which would walk every tracked
branch unmemoised). The memo is module-level and outlives a request:

- Each read of a repo **replaces** that repo's entries with the ones it touched, so a deleted branch's key is gone after the next poll.
- After a read in which no repo errored, keys of any toplevel that was not read are dropped too, so an **unpinned repo leaves nothing behind**. When a repo
  errored its toplevel is unknown, so that read prunes nothing and the next clean one does.
- Repos are read **in parallel**; within one repo calls run **strictly one at a time**, so a pinned repo never has more than one git process alive. (Two pins
  that resolve to the same toplevel are shown twice and read concurrently; deduping would hide one pin's name, and it is rare.)
- That rule is about the reader's own calls. The fetch is a second process per repo by design (D13): it can collide with your own git or with a Sync run's
  `fetch --prune origin`, which then stops with `fetch-failed` and is pressed again. The window is one fetch (~0.5s) per repo per interval, accepted rather
  than detected.
- A request that arrives while a read is in flight gets the **same promise**, `fresh` or not, so a second tab or the ↻ button never starts a second round.
- `?stale=ok` (`readGitStatsOrLast`) answers the last finished read at once, marked `stale: true` with the fetch clock as it is now, and starts a `fresh`
  read behind it. Only the view's first poll sends it: a reopened page paints without waiting for a full read, then polls again at once and joins the read
  that answer started. With no finished read yet it is the fresh read itself; `overrideGitRunner` clears the kept read.

## Launches per poll: the facts cache and the shared window (#747)

The memo alone left ~9.5 launches per repo per read, every read. On this Mac with Management › Git open in one tab plus Lookout's Git tile and 11 pins, the
server launched **3,344 git processes in 681 s, ≈ 4.9/s** (`eslogger`, 2026-12-04, #746). Two layers bring that down; the steady state with nothing changing
is **one `git status` per pin per 30 s** plus one warm full read (~9 launches) per pin per 15 min — 759 launches over a simulated 30 min with 11 pins
and three readers, 0.42/s (test case 21 in `test/api/api-git-stats.test.ts`, 2026-12-04). A live `eslogger` re-measure has not been run yet.

**The `.git` fingerprint** (`server/lib/git-fingerprint.ts`). `repoIdentity` asks for the toplevel, the common dir and the per-worktree git dir in one
`rev-parse`; `gitFingerprint` then `stat`s, without launching anything, everything under `.git` the view reads — the `.git` entry itself (a `.git` file whole,
a `.git` directory by inode only, because git creates `index.lock` and `FETCH_HEAD` in it), this checkout's `HEAD` and `index`, `packed-refs`, `config`,
`reftable/tables.list` (the common dir's and this checkout's own, where a reftable repo keeps a linked worktree's HEAD), every directory under `refs/heads` and `refs/remotes` recursively, and `worktrees/` plus each `worktrees/<name>/HEAD` and `worktrees/<name>/reftable/tables.list` — and hashes
the stamps. The refs walk is what sees a nested branch move: a loose ref is written by lockfile and rename, which bumps only its own directory's mtime
(`refs/heads/feat/` for `feat/x`). Working-tree edits touch none of it (the reader runs `status` with `GIT_OPTIONAL_LOCKS=0`), which is why `status` still
runs every poll.

**The facts cache** (`FactsCache`, keyed by pin path). A full read stores everything but `uncommitted`, `fetchedAtMs`, `lastFetch` and `syncBlocked` beside the identity
and the print it took right after `repoIdentity`. The next read of that pin re-takes the print; if it matches and the entry is younger than
`FACTS_MAX_AGE_MS` (**15 min**, a safety net for anything the print cannot see; at 5 min the age-outs alone put 11 pins over the budget), the read is **one launch**, `status --porcelain=v1 -z
--untracked-files=normal`, with `fetchedAtMs` and `lastFetch` re-read from disk and memory. Anything else is a full read, which replaces the entry. Taking the
print before the read's own calls means a ref that moves during a full read moves the print away from the stored one, so the next read is full again. A
read that errors, a pin that is gone or not a repo, and an unpinned path drop their entry; a skipped repo still answers `ok` with its toplevel, so the memo's
cross-repo prune keeps its keys.

**The shared window** (`readGitStats`, `GIT_SHARED_MS` = **25 s**, the client's 30 s poll minus 5 s). Within 25 s of the last finished read, over the same
pin list (each pin's `spawnable` included, since `syncBlocked` reads it) and with no fetch ended since (the fetch clock's `lastEndedMs` is compared), every reader gets that read again with the fetch clock as it is now
and no `stale` flag — a current read, shared. One tab still re-reads on every poll; a second tab, Lookout's tile (`hub-widgets.ts` calls `readGitStats`
like any reader) and follow-up polls in between share it. `?fresh=1` skips the window (it still joins a read in flight); any other value is ignored, like
`stale`. A `POST /api/git-quick` that got past the 409s closes the window (`invalidateGitStatsWindow`), since even a pull that found nothing ran a fetch.
The close bumps a generation: a read that was already in flight still answers its own callers but does not reopen the window, and a `fresh=1` that arrives
while it runs waits it out and reads again rather than joining it. The facts' age runs on the same clock as the window (`overrideGitStatsClock`).

## Tests

`overrideGitRunner(run | null)` swaps the runner behind the route process-wide (the `overrideClaudeRoots` pattern) and clears the kept read, the shared
window and the facts cache; `overrideGitStatsClock(now | null)` swaps the clock the window and `generatedAt` read; `gitStatsMemoKeys()` and
`gitStatsFactsKeys()` expose the memo and the facts cache to tests and nothing else. `test/git/git-stats.test.ts` drives `readRepo` over real repos built by
`test/git-fixture.ts`; `test/git/git-stats-facts.test.ts` drives it with a facts cache (`readRepo`'s `{ facts, now }` options) and a recording runner;
`test/git/git-fingerprint.test.ts` mutates real repos and checks the print; `test/api/api-git-stats.test.ts` drives the route, the window and the launch
budget.

The fetch has the same kind of seams: `overrideFetchRunner(run | null)` swaps its runner, `overrideFetchClock(now | null)` its clock, and `resetGitFetch()`
clears the clock, the in-flight promise, the verdicts and the watched stamp. `test/git/git-fetch.test.ts` runs real fetches against `GitFixture` bare origins (no
network) and pins the classifier table, the argv and env overlay, worktree dedupe, single flight, the timer rules and the process-group kill;
`test/api/api-git-fetch.test.ts` drives the POST and the payload fields. The client's clock logic (`client/src/lib/gitClock.ts`) is pure and tested in
`test/git/git-stats-client.test.ts`.

The client — Management › Git's poll, layouts, keys and Sync with Claude — is in [git-view.md](git-view.md).

<!-- docs-sync:
  sources:
    - server/lib/git-stats.ts
    - server/lib/git-fetch.ts
    - server/lib/git-quick.ts
    - server/lib/git-locks.ts
    - server/lib/git-identity.ts
    - client/src/lib/gitQuick.ts
    - client/src/lib/gitClock.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
