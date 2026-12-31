# Git Stats — read-only local git state per pinned project

`GET /api/git-stats` answers, for every **pinned** project (`getPinnedProjects`, in pin order — the order the user sets by dragging in Management › Projects), whether its repo has uncommitted work, which local branches carry
unmerged work and how far they are from the trunk, and when the remote-tracking refs were last refreshed. The Management tab's Git sub-view draws it. The
reader is `server/lib/git-stats.ts`; the payload, field by field, is in `shared/types.ts` (`RepoGitStats`, `GitBranch`, `GitStatsResponse`). Design record:
`docs/superpowers/specs/2026-10-01-git-stats-design.md`.

Git must be **2.31 or newer** (`rev-parse --path-format=absolute`).

## The reader stays read-only

The reader never fetches, pulls, pushes, calls `gh` or writes to a repo; `commit-tree` is out for the same reason. The fetch and the quick pull and push
are modules of their own, below, so that this stays true. The numbers are as fresh as the last fetch anybody ran, the server's own included, which is why
the payload carries `fetchedAtMs` and the client shows its age. Branches are **local only**: one pushed from another machine appears once it is checked out
here.

## The fetch

`server/lib/git-fetch.ts` fetches every pin's `origin`, on a timer and on `POST /api/git-fetch` (design record:
`docs/superpowers/specs/2026-10-02-git-fetch-design.md`, D1–D13). A fetch does write — refs, objects and `FETCH_HEAD` — but only remote-tracking refs and the tags origin sends, never a local branch, the index or the
working tree.

- **Off by default** (D3): `gitFetchSecs`, a Shared setting, `0` = off.
- **Watched-only** (D2). The timer fires only while somebody reads Git Stats: after the last tab closes the server runs at most two more fetches (three at
  30s), then none. Lookout's Git pending tile counts as a watcher as well: every `GET /api/hub/widgets/git` calls `markGitWatched()`, and Lookout polls
  a placed tile every 30 s whether or not anyone is looking, so with that tile on a board the timer keeps firing whenever `gitFetchSecs > 0`.
- **Never prompts** (D5): a fetch that would ask for a password or a passphrase fails instead. An ssh-agent's own confirmation dialog is not git's and may
  still appear.
- **Accepted limits.** A SIGKILL of the server runs none of its code, so a fetch that hangs then stays. The fetch can collide with your own git or with a Sync
  run's `fetch --prune origin` (D13), which then stops with `fetch-failed` and is pressed again; the window is one fetch (~0.5s) per repo per interval, accepted
  rather than detected.

## Quick pull and push — the writer

`server/lib/git-quick.ts` is the one place the server moves a local branch (design record: `docs/superpowers/specs/2026-10-19-quick-pull-push-design.md`).
It backs the Pull and Push items of the Sync key's menu, so a pull or push that needs no judgement does not cost a Claude session. Unlike the fetch, it
writes local refs and the working tree — but only by fast-forward.

- **Push** pushes the checked-out branch to its configured upstream, only when that upstream is on `origin` and is not `origin/<trunk>`. The trunk is never
  pushed: `main` is PR-only.
- **Pull** fast-forwards the checked-out branch, and the trunk too when it is checked out nowhere. A trunk checked out in another worktree is left alone.
- **Never forces.** No `--force`, `reset`, merge commit or rebase. A part git refuses comes back `ok: false` with git's reason in one line, and the copy says
  Use Sync. Secrets in that line are redacted, since a remote's address can hold a login (#1009).
- **Hooks run** (fetch-all turns them off): a `pre-push` or `post-merge` hook is the user's own gate, and has 60s before the part is reported as timed out.

## The merged proof, and its accepted error

A branch is hidden (counted in `mergedCount`) when it is an ancestor of the base, or when git-sync's merge proof, re-implemented here, holds: every commit
has a patch-equivalent one in the base, none is a merge, and the net change is already in the base, in its place.

**Accepted error:** a multi-commit branch that was squash-merged as one commit has no patch-equivalent per commit, so it is **shown** as unmerged. The proof
errs only toward showing a branch, never toward hiding one git-sync would keep. Besides the 100-file limit (`MAX_PLACE_FILES`), two such cases come from the
runner, which decodes output as UTF-8, where git-sync reads bytes and may prove the branch: a picked file with other bytes in it that the trunk edited again,
and a branch that changes a file with other bytes in its name.

## Launches per poll: the facts cache and the shared window (#747)

With only the merged-proof memo, on this Mac with Management › Git open in one tab plus Lookout's Git tile and 11 pins, the server launched **3,344 git
processes in 681 s, ≈ 4.9/s** (`eslogger`, 2026-12-04, #746). The facts cache and the shared window bring that down; the steady state with nothing changing
is **one `git status` per pin per 30 s** plus one warm full read (~9 launches) per pin per 15 min — 759 launches over a simulated 30 min with 11 pins
and three readers, 0.42/s (test case 21 in `test/api/api-git-stats.test.ts`, 2026-12-04). A live `eslogger` re-measure has not been run yet.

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
  verified: ecc8715bd13f0d75051afa114f75b44204c16785
-->
